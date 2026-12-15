import test from 'node:test';
import assert from 'node:assert/strict';
import { checkDispatchCancellations } from '../lib/dispatch-cancellations.mjs';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { shippingDayRange } from '../lib/shipping.mjs';
import { normalizeNaverOrderStatus, readOrderChannelHistory, readOrderChannelStatuses,
  recordNaverOrderStatuses, refreshOrderChannelStatus } from '../lib/order-channel-status.mjs';
import { days, destination, json, launchScenario, multipart, naverOrder, workbook } from './fixtures/dispatch-carryover.mjs';

const date = days.d;
const intake = '/api/order-intake';
const observed = clock => `${date}T${clock}.000Z`;

test('네이버 상품주문의 반품 진행·철회·부분 완료를 일반 배송과 구분한다', () => {
  const status = (claimStatus, extra) => normalizeNaverOrderStatus({ status: 'DELIVERED', claimStatus, ...extra });
  assert.equal(status('RETURN_REQUEST').code, 'return_requested');
  assert.equal(status('COLLECTING', { claimType: 'RETURN' }).code, 'return_collecting');
  assert.equal(status('COLLECTING', { claimType: 'EXCHANGE' }).highlight, false);
  assert.equal(status('RETURN_HOLD').code, 'return_held');
  assert.equal(status('RETURN_REJECT').label, '반품 철회');
  assert.equal(status('RETURN_DONE', { remainQuantity: 1 }).code, 'return_partial_completed');
  assert.equal(status('RETURN_DONE', { status: 'RETURNED', remainQuantity: 0 }).code, 'return_completed');
  assert.equal(status('').highlight, false);
});

test('정확히 선택한 네이버 상품주문 상태만 조회하고 신뢰할 수 있는 반품 상태 변경을 한 번씩 쌓는다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(observed('03:00:00')) });
  const target = naverOrder(1, { date, store: 'test-store' });
  const sibling = naverOrder(2, { date, orderId: target.orderId, store: 'test-store' });
  let remote = { status: 'DELIVERED', claimType: 'RETURN', claimStatus: 'RETURN_REQUEST', claimId: 'first',
    productOrderId: target.productOrderId, orderId: target.orderId, store: 'test-store',
    changedAt: observed('01:00:00'), remainQuantity: 1 };
  const calls = [];
  const naver = { listNewOrders: async () => ({ orders: [target, sibling] }), queryProductOrders: async ids => {
    calls.push(ids);
    return [remote];
  } };
  const { app, read } = await launchScenario(t, { naver });
  const db = app.locals.db;
  await read(intake + '/collect', json('POST', { workDate: date, lookbackDays: 7 }));
  const orders = (await read(intake + '/packing')).orders;
  const itemId = orders.find(order => order.productOrderId === target.productOrderId).id;
  const siblingId = orders.find(order => order.productOrderId === sibling.productOrderId).id;
  const lookup = () => refreshOrderChannelStatus(db, itemId, naver);
  let state = await lookup();
  assert.equal(state.status.code, 'return_requested');
  assert.deepEqual(calls, [[target.productOrderId]]);
  assert.equal(readOrderChannelStatuses(db, [siblingId]).size, 0);

  t.mock.timers.setTime(Date.parse(observed('04:00:00')));
  state = await lookup();
  assert.equal(state.history.length, 1);
  assert.equal(state.status.observedAt, observed('04:00:00'));
  assert.equal(state.status.changedAt, observed('01:00:00'));
  assert.equal(state.history[0].observedAt, observed('03:00:00'));

  const record = (rows, time) => recordNaverOrderStatuses(db, rows, { store: 'test-store', observedAt: observed(time) });
  const siblingState = { ...remote, productOrderId: sibling.productOrderId, claimId: 'different', claimStatus: 'RETURN_REJECT' };
  assert.equal(record([siblingState], '04:01:00').get(siblingId).label, '반품 철회');
  assert.equal(record([{ ...remote, orderId: 'wrong' }], '04:02:00').size, 0);
  assert.equal(record([{ ...remote, store: 'wrong' }], '04:02:00').size, 0);
  assert.equal(record([remote, remote], '04:02:00').size, 0);
  assert.equal(record([{ ...remote, claimStatus: '', claimType: '', changedAt: observed('02:00:00') }], '04:03:00')
    .get(itemId).code, 'return_requested');

  const done = { ...remote, claimStatus: 'RETURN_DONE', changedAt: observed('02:10:00') };
  assert.equal(record([done], '04:04:00').get(itemId).code, 'return_partial_completed');
  assert.equal(record([{ ...remote, changedAt: observed('02:11:00') }], '04:05:00').get(itemId).code, 'return_partial_completed');
  const newClaim = { ...remote, claimId: 'second', changedAt: observed('02:12:00') };
  assert.equal(record([newClaim], '04:06:00').get(itemId).code, 'return_requested');
  assert.equal(record([done], '04:07:00').get(itemId).code, 'return_requested');
  assert.deepEqual(readOrderChannelHistory(db, itemId).map(({ code, claimId }) => [code, claimId]), [
    ['return_requested', 'second'], ['return_partial_completed', 'first'], ['return_requested', 'first'],
  ]);

  remote = { ...newClaim, orderId: 'wrong' };
  await assert.rejects(lookup(), { status: 409 });
});

test('송장 등록 확인과 출고보드 조회가 기존 출고 완료 증거를 보존하며 이후 반품 이력을 쌓는다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(observed('03:00:00')) });
  const product = naverOrder(1, { date });
  const trackingNumber = '45684000001';
  const identity = { productOrderId: product.productOrderId, orderId: product.orderId };
  let remote = { ...identity, status: 'DELIVERING', trackingNumber, remainQuantity: 1,
    deliveryCompanyCode: 'KGB', deliveryMethod: 'DELIVERY',
    recipient: destination.name, phone: destination.tel1, address: destination.baseAddress, detailAddress: destination.detailedAddress };
  const naver = { listNewOrders: async () => ({ orders: [product] }), confirmProductOrders: async ids => ({ confirmedIds: ids }),
    queryProductOrders: async ids => ids.includes(product.productOrderId) ? [remote] : [] };
  const { app, read } = await launchScenario(t, { naver });
  const db = app.locals.db;
  await read(intake + '/collect', json('POST', { workDate: date, lookbackDays: 7 }));
  const packing = await read(intake + '/packing');
  const itemId = packing.orders.find(order => order.productOrderId === product.productOrderId).id;
  const dispatch = await read(intake + '/dispatch', json('POST', { expectedVersion: packing.version, boxIds: [], orderItemIds: [itemId] }));
  const [box] = dispatch.dispatchBoxes;
  const label = workbook('로젠-출력완료.xlsx', [
    ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'],
    [trackingNumber, dispatchReference(date, box.id), 1, '', 1, '12:00:00', destination.name, destination.tel1,
      destination.baseAddress + ' ' + destination.detailedAddress],
  ]);
  const imported = await read('/api/invoices/import',
    multipart({ sourceDate: date, deliveryCompanyCode: 'KGB' }, [['courierFiles', label]]), 201);
  const invoiceCheck = () => read(`/api/invoices/${imported.run.id}/check`, json('POST', {}));
  await invoiceCheck();

  const completion = () => db.prepare('SELECT completed_at, source, naver_proof_json FROM order_dispatch_completions WHERE dispatch_box_id=?').get(box.id);
  const outbound = completion();
  assert.ok(outbound?.completed_at);
  assert.equal(outbound.source, 'naver');
  assert.ok(outbound.naver_proof_json);
  assert.equal(readOrderChannelStatuses(db, [itemId]).get(itemId).code, 'delivering');

  t.mock.timers.setTime(Date.parse(observed('04:00:00')));
  remote = { ...identity, status: 'DELIVERED', claimStatus: 'RETURN_REQUEST', claimId: 'return-1', trackingNumber };
  await invoiceCheck();
  assert.equal(readOrderChannelStatuses(db, [itemId]).get(itemId).code, 'return_requested');
  assert.deepEqual(completion(), outbound);

  t.mock.timers.setTime(Date.parse(observed('05:00:00')));
  remote = { ...remote, status: 'RETURNED', claimStatus: 'RETURN_DONE', remainQuantity: 0 };
  await checkDispatchCancellations(db, ...shippingDayRange(date), naver);
  assert.deepEqual(readOrderChannelHistory(db, itemId).map(event => event.code), ['return_completed', 'return_requested', 'delivering']);
  assert.deepEqual(completion(), outbound);
});

test('첫 네이버 확인이 발송 후 반품인 상자는 원송장과 반품 이력을 보존하며 오늘 출고 목록에서 빠진다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(days.d1 + 'T03:00:00.000Z') });
  const product = naverOrder(1, { date: days.d1 });
  const trackingNumber = '45684000001';
  const contact = { recipient: destination.name, phone: destination.tel1, address: destination.baseAddress,
    detailAddress: destination.detailedAddress };
  const sameOutbound = { productOrderId: product.productOrderId, orderId: product.orderId, status: 'DELIVERING',
    trackingNumber, remainQuantity: 1, deliveryCompanyCode: 'KGB', deliveryMethod: 'DELIVERY', ...contact };
  const claim = { claimStatus: 'RETURN_REQUEST', claimType: 'RETURN', claimId: 'return-1' };
  let remote = { ...sameOutbound, status: 'PAYED' };
  const naver = { listNewOrders: async () => ({ orders: [product] }),
    confirmProductOrders: async ids => ({ confirmedIds: ids }), queryProductOrders: async () => [remote] };
  const { read, bot } = await launchScenario(t, { naver });
  await read(intake + '/collect', json('POST', { workDate: days.d1, lookbackDays: 7 }));
  const packing = await read(intake + '/packing');
  const [{ id: itemId }] = packing.orders;
  const { dispatchBoxes: [box] } = await read(intake + '/dispatch', json('POST', { expectedVersion: packing.version, boxIds: [], orderItemIds: [itemId] }));
  const label = workbook('로젠-출력완료.xlsx', [
    ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'],
    [trackingNumber, dispatchReference(days.d1, box.id), 1, '', 1, '12:00:00', destination.name, destination.tel1,
      destination.baseAddress + ' ' + destination.detailedAddress],
  ]);
  await read('/api/invoices/import', multipart({ sourceDate: days.d1, deliveryCompanyCode: 'KGB' }, [['courierFiles', label]]), 201);
  const board = async date => (await read('/api/shipping/board?date=' + date)).fulfillment.boxes;
  const check = () => read('/api/dispatch-completion/' + box.id + '/naver-check', json('POST', {}));
  t.mock.timers.setTime(Date.parse(observed('03:00:00')));
  remote = { ...sameOutbound, ...claim };
  await read('/api/shipping/cancellations/check', json('POST', { date }));
  const before = (await board(date)).find(row => row.id === box.id);
  assert.equal(before.dispatchState, 'hold');
  assert.equal(before.canCheckNaver, true);
  for (const mismatch of [{ status: 'PAYED' }, { trackingNumber: '45684000002' },
    { deliveryCompanyCode: 'CJGLS' }, { deliveryStatus: 'COLLECT_REQUEST' },
    { deliveryMethod: 'RETURN_DELIVERY', deliveryStatus: 'DELIVERING' }, { isWrongTrackingNumber: true }]) {
    remote = { ...sameOutbound, ...claim, ...mismatch };
    assert.equal((await check()).completed, false);
    assert.equal((await board(date)).find(row => row.id === box.id).dispatchState, 'hold');
  }
  remote = { ...sameOutbound, ...claim, claimStatus: 'COLLECTING', status: 'DELIVERED',
    deliveryStatus: 'DELIVERY_COMPLETION', claimRequestQuantity: 1, remainQuantity: 0, address: '다른 배송지' };
  await bot('등록 확인이 필요한 이월 상자를 확인해줘.', [
    ['read_dispatch_boxes', { date: days.d1, query: null, offset: 0 }],
    result => { assert.equal(result.boxes[0].canCheckNaver, true); return ['check_dispatch_naver', { boxId: box.id }]; },
    result => { assert.equal(result.completed, true); assert.equal(result.status, 'complete'); return '확인했습니다.'; },
  ]);
  assert.equal((await board(date)).some(row => row.id === box.id), false);
  const original = (await board(days.d1)).find(row => row.id === box.id);
  assert.equal(original.dispatchState, 'ready');
  assert.equal(original.outboundReturn, true);
  assert.equal(original.tracking.number, trackingNumber);
  assert.equal((await check()).completed, true);
  const history = await read(intake + '/orders/' + itemId + '/status-history');
  assert.equal(history.channelStatus.code, 'return_collecting');
  assert.ok(history.entries.some(entry => entry.label === '반품 요청'));
  assert.ok(history.entries.some(entry => entry.label === '반품 수거 중'));
  assert.equal(history.entries.filter(entry => entry.label === '판매채널 송장 등록 완료').length, 1);
  await read('/api/shipping/cancellations/check', json('POST', { date: days.d1 }));
  assert.equal((await board(days.d1)).find(row => row.id === box.id).dispatchState, 'ready');
});



test('합포장 상자는 같은 원송장이 확인된 반품이 있어도 미발송 상품이 남으면 출고 보류를 유지한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(days.d1 + 'T03:00:00.000Z') });
  const first = naverOrder(1, { date: days.d1 });
  const second = naverOrder(2, { date: days.d1, orderId: first.orderId });
  const trackingNumber = '45684000001';
  const contact = { recipient: destination.name, phone: destination.tel1, address: destination.baseAddress,
    detailAddress: destination.detailedAddress };
  const remote = new Map([first, second].map(product => [product.productOrderId, {
    productOrderId: product.productOrderId, orderId: product.orderId, status: 'PAYED', remainQuantity: 1,
    trackingNumber: '', deliveryCompanyCode: '', ...contact,
  }]));
  const naver = { listNewOrders: async () => ({ orders: [first, second] }),
    confirmProductOrders: async ids => ({ confirmedIds: ids }), queryProductOrders: async ids => ids.map(id => remote.get(id)) };
  const { read } = await launchScenario(t, { naver });
  await read(intake + '/collect', json('POST', { workDate: days.d1, lookbackDays: 7 }));
  const packing = await read(intake + '/packing');
  const packed = await read(intake + '/packing', json('PATCH', { expectedVersion: packing.version, removeBoxIds: [],
    boxes: [{ items: packing.orders.map(order => ({ orderItemId: order.id, quantity: 1 })) }] }));
  const { dispatchBoxes: [box] } = await read(intake + '/dispatch',
    json('POST', { expectedVersion: packed.version, boxIds: [packed.boxes[0].id], orderItemIds: [] }));
  const label = workbook('로젠-출력완료.xlsx', [
    ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'],
    [trackingNumber, dispatchReference(days.d1, box.id), 1, '', 1, '12:00:00', destination.name, destination.tel1,
      destination.baseAddress + ' ' + destination.detailedAddress],
  ]);
  const invoice = await read('/api/invoices/import', multipart({ sourceDate: days.d1, deliveryCompanyCode: 'KGB' }, [['courierFiles', label]]), 201);
  t.mock.timers.setTime(Date.parse(observed('03:00:00')));
  const shipped = { status: 'DELIVERING', deliveryCompanyCode: 'KGB', trackingNumber, deliveryStatus: 'DELIVERING' };
  Object.assign(remote.get(first.productOrderId), shipped, { claimStatus: 'RETURN_REQUEST', claimType: 'RETURN', claimId: 'return-1' });
  await read('/api/shipping/cancellations/check', json('POST', { date }));
  const check = () => read('/api/invoices/' + invoice.run.id + '/check', json('POST', {}));
  const findBox = async () => (await read('/api/shipping/board?date=' + date)).fulfillment.boxes.find(row => row.id === box.id);
  let reviewed = await check();
  assert.equal(reviewed.items.find(item => item.productOrderId === first.productOrderId).registrationState, 'complete');
  assert.equal(reviewed.items.find(item => item.productOrderId === second.productOrderId).registrationState, 'pending');
  assert.equal((await findBox()).dispatchState, 'hold');
  assert.equal((await findBox()).completedAt, null);

  Object.assign(remote.get(second.productOrderId), shipped);
  reviewed = await check();
  assert.ok(reviewed.items.every(item => item.registrationState === 'complete'));
  assert.equal(await findBox(), undefined);
});
