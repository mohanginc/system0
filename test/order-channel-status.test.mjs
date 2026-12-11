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
