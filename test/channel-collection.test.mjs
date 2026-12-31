import assert from 'node:assert/strict';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { openDatabase } from '../lib/database.mjs';
import { collectChannelOrders, initChannelCollection, recheckChannelPacking } from '../lib/channels/collection.mjs';
import { createCoupangClient } from '../lib/channels/coupang.mjs';
import { getOrderManagement, importCoupangOrders, reviseOrderDelivery } from '../lib/order-intake.mjs';
import { getOrderPacking, registerOrderDispatch } from '../lib/order-packing.mjs';
import { salesSettlement } from '../lib/settlement.mjs';
import { encryptedTestDatabase } from './fixtures/encrypted-test-db.mjs';

const date = '2026-12-28';
const options = { workDate: date, from: '2026-12-22', to: date };
const orderId = '00012345', shippingGroupId = '123456789123456781', externalOptionId = '088';
const shippingAddress = { name: '가상 주문', tel1: '010-0000-0001', baseAddress: '가상시 실습로 1', detailedAddress: '101호' };
const row = (overrides = {}) => ({
  productOrderId: 'cp-trial', orderId, shippingGroupId, externalOptionId, productName: '가상 쿠션', originalName: '가상 쿠션',
  optionName: '가상 옵션', orderedAt: '2026-12-24T01:00:00Z',
  status: 'INSTRUCT', state: 'pending', placeOrderStatus: 'OK', shippingCount: 5, cancelCount: 0, holdCountForCancel: 0,
  quantity: 5, sourcePayload: { shippingAddress }, financial: { paymentAmount: 5000, unitPrice: 1000, shippingFeeAmount: 2000 },
  ...overrides,
});
const accept = () => row({ status: 'ACCEPT', state: 'hold', placeOrderStatus: 'NOT_YET', canConfirm: true });
const orders = db => getOrderManagement(db, { orderNumber: orderId }).orders;
const setup = (t, methods = {}) => {
  const cipher = process.env.SYSTEM0_TEST_ENCRYPTED === '1' && encryptedTestDatabase();
  const db = openDatabase(cipher.databasePath || ':memory:', cipher.databaseKey);
  t.after(() => { db.close(); if (cipher) cipher.dispose(); });
  initChannelCollection(db);
  const account = { provider: 'coupang', store: 'default', canConfirm: true, client: {
    collectOrders: async () => [row()], getOrderDetails: async () => [row()], ...methods,
  } };
  const collect = args => collectChannelOrders(db, { account, ...options, ...args });
  return { db, account, collect };
};

function settlementSetup(t) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T02:00:00Z') });
  return setup(t);
}

function dispatchCoupang(db, count) {
  const plan = getOrderPacking(db);
  const orderItemIds = plan.orders.filter(o => o.provider === 'coupang').map(o => o.id);
  assert.equal(orderItemIds.length, count);
  const result = registerOrderDispatch(db, { expectedVersion: plan.version, orderItemIds, boxIds: [] });
  assert.equal(result.registeredCount, count);
  assert.equal(result.date, date);
}

function file(group = shippingGroupId) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['상품주문번호','주문번호','묶음배송번호','옵션ID','등록상품명','등록옵션명','구매수(수량)','수취인이름','수취인주소',
      '운송장번호','출고일(발송일)','주문일','결제액','배송비','수취인전화번호','도서산간추가배송비'],
    ['native-01',orderId,group,externalOptionId,'가상 쿠션','가상 옵션',5,'가상 주문','가상시 실습로 1',
      '','','2026-12-24 10:00:00',5000,2000,'010-0000-0001',0],
  ]), 'Delivery');
  return { originalname: '가상.xlsx', buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) };
}

for (const first of ['파일','API']) test('쿠팡 ' + first + '부터 수집해도 내부 ID·작업일·직원 수정과 정산을 한 번만 보존한다', async t => {
  const { db, collect } = settlementSetup(t);
  const upload = () => importCoupangOrders(db, { file: file(), workDate: '2026-12-27' });
  if (first === '파일') await upload();
  else await collect();
  const [prior] = orders(db);
  reviseOrderDelivery(db, prior.id, { expected: prior.reviewVersion, shipping: { memo: '직원 메모' } });
  await collect();
  await upload();
  await collect();
  assert.deepEqual(orders(db).map(o => [o.id, o.workDate, o.shipping.memo, o.shippingGroupId, o.sourceMethod]),
    [[prior.id, prior.workDate, '직원 메모', shippingGroupId, 'api']]);
  dispatchCoupang(db, 1);
  const report = salesSettlement(db, { startDate: '2026-12-24', endDate: date }).channels.coupang;
  assert.deepEqual([report.orderCount, report.paymentAmount, report.shippingIncome], [1,5000,2000]);
  assert.equal(salesSettlement(db, { startDate: '2026-12-29', endDate: '2026-12-29' }).total.orderCount, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('엑셀 출고 후 쿠팡 부담 쿠폰 재수집과 상세 400 전량 반품은 원본을 보존하고 재출고에서 제외한다', async t => {
  const { db, account, collect } = settlementSetup(t);
  await importCoupangOrders(db, { file: file(), workDate: '2026-12-27' });
  dispatchCoupang(db, 1);
  const report = () => salesSettlement(db, { startDate: date, endDate: date }).channels.coupang;
  const excel = report();
  const before = orders(db)[0];
  let returned = false;
  account.client = createCoupangClient({ vendorId: 'A00001', accessKey: 'test', secretKey: 'test',
    request: async (url, options) => {
      assert.equal(options.method, 'GET');
      const { pathname, searchParams } = new URL(url);
      const status = searchParams.get('status');
      if (returned && pathname.endsWith('/' + orderId + '/ordersheets')) return new Response(null, { status: 400 });
      const sheet = { orderId, shipmentBoxId: shippingGroupId, orderedAt: '2026-12-24T10:00:00', status: 'INSTRUCT',
        receiver: { name: '가상 주문', addr1: '가상시 실습로 1', safeNumber: '010-0000-0001' },
        shippingPrice: 2000, remotePrice: 0, orderItems: [{ vendorItemId: externalOptionId,
          sellerProductName: '가상 쿠션', sellerProductItemName: '가상 옵션', shippingCount: 5, cancelCount: 0,
          holdCountForCancel: 0, orderPrice: 5000, salesPrice: 1000, discountPrice: 500, coupangDiscount: 500 }] };
      const claim = { orderId, receiptId: 7, receiptStatus: 'RETURNS_COMPLETED', receiptType: 'RETURN',
        returnItems: [{ shipmentBoxId: shippingGroupId, vendorItemId: externalOptionId, purchaseCount: 5, cancelCount: 5 }] };
      return Response.json({ code: 200, data: returned && status === 'CC' ? [claim] : !returned && status === 'INSTRUCT' ? [sheet] : [] });
    } });
  await collect();
  for (const k of ['paymentAmount','commission','expectedSettlementAmount','shippingIncome','orderCount']) {
    assert.equal(report()[k], excel[k], k);
  }
  assert.equal(report().paymentAmount, 5000);
  returned = true;
  const result = await collect();
  assert.equal(result.failed, 0);
  const [after] = orders(db);
  assert.equal(after.id, before.id);
  assert.equal(after.claimStatus, 'RETURN_DONE');
  assert.equal(after.shipping.recipient, '가상 주문');
  assert.equal(after.state, 'closed');
  assert.equal(report().excludedCount, 1);
  assert.equal(getOrderPacking(db).orders.length, 0);
  assert.match(db.prepare("SELECT reason FROM order_dispatch_cancellations WHERE dispatch_state='canceled'").get().reason, /반품 완료/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM order_dispatch_completions WHERE completed_at IS NOT NULL').get().n, 0);
});

test('수집 도중 직원 세션이 끝나면 발주하지 않고 주문은 보류한 채 다음 발주를 허용한다', async t => {
  let writes = 0, loggedIn = true;
  const { db, collect } = setup(t, {
    collectOrders: async () => { loggedIn = false; return [accept()]; },
    confirmOrders: async () => { writes++; },
  });
  await assert.rejects(collect({ confirm: true, actorActive: () => loggedIn }), { status: 403 });
  assert.equal(writes, 0);
  assert.equal(orders(db).length, 1);
  assert.equal(getOrderPacking(db).orders.length, 0);
  assert.equal((await collect({ confirm: true, actorActive: () => true })).confirmed, 1);
  assert.equal(writes, 1);
});

test('쿠팡 조회만 하면 발주 0회, 저장 후 응답 유실은 상세로 확인하고 이중 발주하지 않는다', async t => {
  let writes = 0, received = false;
  const { db, collect } = setup(t, {
    collectOrders: async () => [accept()],
    confirmOrders: async items => {
      writes++;
      assert.deepEqual(items.map(o => o.orderId), [orderId]);
      assert.equal(orders(db).length, 1);
      throw new Error('가상 타임아웃');
    },
    getOrderDetails: async () => received ? [row()] : [],
  });
  await collect();
  assert.equal(writes, 0);
  assert.equal((await collect({ confirm: true })).failed, 1);
  assert.equal(writes, 1);
  assert.equal(getOrderPacking(db).orders.length, 0);
  received = true;
  assert.equal((await collect({ confirm: true })).confirmed, 1);
  assert.equal(writes, 1);
  assert.equal(getOrderPacking(db).orders.length, 1);
  assert.equal(db.prepare('SELECT result FROM channel_confirmation_attempts').get().result, 'confirmed');
  assert.equal((await collect({ confirm: true })).confirmed, 1);
  assert.equal(writes, 1);
});

test('쿠팡 51묶음 중 첫 발주 응답이 끊기면 51번째는 미시도로 두고 새 요청 때 그 묶음만 발주한다', async t => {
  const batch = Array.from({ length: 51 }, (_, i) => ({ ...accept(),
    orderId: String(1000 + i), productOrderId: 'cp-' + i, shippingGroupId: String(2000 + i) }));
  const calls = [];
  let delayed = true;
  const { confirmOrders } = createCoupangClient({ vendorId: 'A00001', accessKey: 'test', secretKey: 'test',
    request: async (_, { body }) => {
      const { shipmentBoxIds } = JSON.parse(body);
      calls.push(shipmentBoxIds.map(String));
      if (calls.length === 1) throw new Error('가상 응답 유실');
      return Response.json({ code: 200, data: { responseCode: 0,
        responseList: shipmentBoxIds.map(shipmentBoxId => ({ shipmentBoxId, succeed: true, resultCode: 'OK' })) } });
    } });
  const { db, collect } = setup(t, {
    collectOrders: async () => batch, confirmOrders,
    getOrderDetails: async items => items.map(item => delayed && item.shippingGroupId === '2000'
      ? item : { ...item, canConfirm: false, status: 'INSTRUCT', state: 'pending', placeOrderStatus: 'OK' }),
  });
  const first = await collect({ confirm: true });
  assert.deepEqual(calls, [batch.slice(0, 50).map(o => o.shippingGroupId)]);
  assert.deepEqual([first.confirmed, first.failed, first.notAttempted, first.held], [49, 1, 1, 2]);
  assert.match(first.error, /미시도/);
  assert.match(first.notice, /미확정.*2000.*WING.*상품준비중.*수집/);
  assert.equal(db.prepare("SELECT count(*) n FROM channel_confirmation_attempts WHERE ref='2050'").get().n, 0);
  delayed = false;
  const second = await collect({ confirm: true });
  assert.equal(second.failed, 0);
  assert.deepEqual(calls.slice(1), [['2050']]);
  assert.equal(getOrderPacking(db).orders.length, 51);
});

test('기간 밖 ACCEPT는 재조회해 안내만 하고 주문일이 포함된 기간에 명시 요청한 경우에만 발주한다', async t => {
  let listed = [accept()], writes = 0;
  const unrelated = { ...accept(), orderId: '0099', productOrderId: 'cp-extra', shippingGroupId: '42' };
  const { db, collect } = setup(t, {
    collectOrders: async () => listed,
    getOrderDetails: async () => [writes ? row() : accept(), unrelated],
    confirmOrders: async () => { writes++; },
  });
  await collect();
  listed = [unrelated];
  const outside = await collect({ from: '2026-12-25', confirm: true });
  assert.equal(writes, 0);
  assert.equal(outside.deferredCount, 1);
  assert.match(outside.notice, /기간.*발주/);
  assert.equal(outside.held, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM order_intake_items').get().n, 1);
  listed = [];
  await collect();
  assert.equal(writes, 0);
  const result = await collect({ confirm: true });
  assert.equal(result.confirmed, 1);
  assert.equal(writes, 1);
  assert.equal(getOrderPacking(db).orders.length, 1);
});

test('같은 주문·옵션·수량의 서로 다른 배송번호는 개별 대조하고 누락한 배송번호만 보류한다', async t => {
  const a = row({ splitShipping: true });
  const b = row({ splitShipping: true, shippingGroupId: '123456789123456782', productOrderId: 'cp-second' });
  let listed = [a,b], detail = [b,a];
  const { db, collect, account } = setup(t, { collectOrders: async () => listed, getOrderDetails: async () => detail });
  await collect();
  const check = () => recheckChannelPacking(db, { accounts: [account], orderItemIds: orders(db).map(item => item.id) });
  await check();
  listed = detail = [b];
  const missing = await collect();
  assert.equal(missing.failed, 1);
  assert.deepEqual(orders(db).map(item => [item.shippingGroupId, item.state]).sort(),
    [[a.shippingGroupId, 'unverified'], [b.shippingGroupId, 'pending']]);
  await assert.rejects(check(), { status: 409 });
  detail = [a,b];
  assert.equal((await collect()).failed, 0);
  await check();
  assert.equal(getOrderPacking(db).orders.length, 2);
});

test('기존 ACCEPT의 상세에 같은 배송번호로 저장하지 않은 다른 상품이 있으면 묶음 발주를 막는다', async t => {
  let writes = 0;
  const { db, account, collect } = setup(t, {
    collectOrders: async () => [accept()],
    getOrderDetails: async () => [accept(), { ...accept(), externalOptionId: '099', productOrderId: 'cp-extra' }],
    confirmOrders: async () => { writes++; },
  });
  await collect();
  account.client.collectOrders = async () => [];
  const result = await collect({ confirm: true });
  assert.equal(result.held, 1);
  assert.match(result.notice, /묶음 구성.*WING.*수집/);
  assert.equal(writes, 0);
  assert.equal(orders(db).length, 1);
});

test('쿠팡 원본의 상세주소가 직원 편집과 충돌하면 편집을 보존하고 배송 정보 확인 뒤에만 포장한다', async t => {
  const { db, account, collect } = setup(t);
  await collect();
  const [before] = orders(db);
  reviseOrderDelivery(db, before.id, { expected: before.reviewVersion, shipping: { detailedAddress: '201호' } });
  account.client.collectOrders = async () => [row({ sourcePayload: { shippingAddress: { ...shippingAddress, detailedAddress: '301호' } } })];
  assert.equal((await collect()).held, 1);
  const [held] = orders(db);
  assert.equal(held.state, 'hold');
  assert.match(held.holdReason, /배송지/);
  assert.equal(held.shipping.detailedAddress, '201호');
  reviseOrderDelivery(db, held.id, { expected: held.reviewVersion, dispatchHeld: false });
  assert.equal((await collect()).held, 0);
  assert.equal(orders(db)[0].state, 'pending');
});

test('쿠팡 엑셀의 16자리 이상 숫자 셀과 기존 한 옵션에 대한 모호한 분할은 부분 저장하지 않는다', async t => {
  const { db, account, collect } = setup(t);
  await assert.rejects(importCoupangOrders(db, { file: file(1234567890123456), workDate: date }), /텍스트/);
  assert.equal(orders(db).length, 0);
  await collect();
  account.client.collectOrders = async () => ['123456789123456782','123456789123456783']
    .map(group => row({ shippingGroupId: group, productOrderId: 'cp-' + group, splitShipping: true }));
  await assert.rejects(collect(), /대조/);
  assert.deepEqual(orders(db).map(o => o.shippingGroupId), [shippingGroupId]);
});

test('네이버 다중채널 수집은 조회 전용과 결과 미확정 발주를 보류하고 상세 확인 성공 후 포장한다', async t => {
  const { db, collect } = setup(t);
  const source = row({ store: 'shop', status: 'PAYED', placeOrderStatus: 'NOT_YET' });
  let writes = 0, confirmed = false;
  const account = { provider: 'naver', store: 'shop', canConfirm: true, client: {
    listNewOrders: async () => ({ orders: [source] }),
    confirmProductOrders: async () => { writes++; throw new Error('응답 유실'); },
    queryProductOrders: async () => confirmed ? [{ ...source, placeOrderStatus: 'OK' }] : [],
  } };
  assert.equal((await collect({ account })).held, 1);
  assert.equal(writes, 0);
  assert.equal(getOrderPacking(db).orders.length, 0);
  assert.equal((await collect({ account, confirm: true })).failed, 1);
  assert.equal(getOrderPacking(db).orders.length, 0);
  confirmed = true;
  assert.equal((await collect({ account, confirm: true })).confirmed, 1);
  assert.equal(getOrderPacking(db).orders.length, 1);
  assert.equal(writes, 1);
});

test('쿠팡 발송 후 반품 완료와 수량 모순은 정산에서 구분한다', async t => {
  const { db, collect, account } = settlementSetup(t);
  account.client.collectOrders = async () => [row(), row({ productOrderId: 'cp-bad', externalOptionId: '089' })];
  await collect();
  dispatchCoupang(db, 2);
  account.client.collectOrders = async () => [row({ status: 'DEPARTURE', claimStatus: 'RETURN_DONE', state: 'closed' }),
    row({ productOrderId: 'cp-bad', externalOptionId: '089', state: 'hold', quantity: 0, validQuantity: false })];
  await collect();
  const result = salesSettlement(db, { startDate: '2026-12-24', endDate: date }).channels.coupang;
  assert.deepEqual([result.orderCount, result.reviewCount, result.excludedCount], [0,1,1]);
});

test('수동 취소·삭제·배송지 보류가 있는 쿠팡 묶음은 일부만 발주하지 않는다', async t => {
  let writes = 0;
  const { db, collect } = setup(t, {
    collectOrders: async () => [accept(), { ...accept(), externalOptionId: '099', productOrderId: 'cp-second' }],
    confirmOrders: async () => { writes++; },
  });
  await collect();
  for (const column of ['manual_canceled','is_deleted','dispatch_hold']) {
    db.exec('UPDATE order_intake_items SET ' + column + " = 1 WHERE product_order_id = 'cp-second'");
    await collect({ confirm: true });
    assert.equal(writes, 0);
    db.exec('UPDATE order_intake_items SET ' + column + ' = 0');
  }
});

test('쿠팡 배송번호 변경 후 예전 파일 재업로드는 새 상자나 중복 배송비를 만들지 않는다', async t => {
  const { db, collect, account } = setup(t);
  await collect();
  const [before] = orders(db);
  const moved = row({ productOrderId: 'cp-moved', shippingGroupId: '123456789123456782', splitShipping: true });
  account.client.collectOrders = async () => [moved];
  await collect();
  await importCoupangOrders(db, { file: file() });
  assert.deepEqual(orders(db).map(o => [o.id, o.shippingGroupId, o.billingGroupId]), [[before.id, moved.shippingGroupId, shippingGroupId]]);
  const refs = db.prepare('SELECT * FROM channel_order_refs ORDER BY shipping_group_id').all();
  assert.deepEqual(refs.map(r => [r.shipping_group_id, Boolean(r.retired_at)]), [[shippingGroupId,true],[moved.shippingGroupId,false]]);
});

test('쿠팡 출고 직전 잔량·클레임 변경 시 해당 상품만 보류하고 원래 수량과 차감 사유를 보존한다', async t => {
  let fresh = row();
  const { db, collect, account } = setup(t, { getOrderDetails: async () => [fresh] });
  await collect();
  const [before] = orders(db);
  const check = () => recheckChannelPacking(db, { accounts: [account], orderItemIds: [before.id] });
  await check();
  fresh = row({ quantity: 2, cancelCount: 2, holdCountForCancel: 1, state: 'hold', claimStatus: 'CANCEL_REQUEST' });
  await assert.rejects(check(), { status: 409 });
  assert.deepEqual(orders(db).map(o => [o.shippingCount, o.holdCountForCancel, o.cancelCount, o.quantity, o.state]),
    [[5,1,2,2,'hold']]);
  assert.equal(getOrderPacking(db).orders.length, 0);
});

test('서로 다른 스토어는 같은 상품주문번호라도 분리하고 요청 밖의 응답은 저장하지 않는다', async t => {
  const { db, collect, account } = settlementSetup(t);
  await collect();
  await collect({ account: { ...account, store: 'two' } });
  for (const store of ['a','b']) {
    const naver = { provider: 'naver', store, canConfirm: true, client: {
      listNewOrders: async () => ({ orders: [row({ store, status: 'PAYED', placeOrderStatus: 'NOT_YET' })] }),
      confirmProductOrders: async ids => ({ confirmedIds: ids }),
    } };
    assert.equal((await collect({ account: naver, confirm: true })).confirmed, 1);
  }
  assert.equal(orders(db).length, 4);
  dispatchCoupang(db, 2);
  assert.equal(salesSettlement(db, { startDate: '2026-12-24', endDate: date }).channels.coupang.paymentAmount, 10000);
  account.client.collectOrders = async () => [row({ store: 'two' })];
  await assert.rejects(collect(), /스토어/);
});

test('기간 밖 미처리 주문은 목록에서 사라져도 취소 근거가 있을 때만 종료한다', async t => {
  const { db, account, collect } = setup(t);
  await collect();
  account.client.collectOrders = async () => [];
  account.client.getOrderDetails = async () => [];
  assert.equal((await collect()).failed, 1);
  assert.equal(orders(db)[0].state, 'unverified');
  account.client.getOrderDetails = async () => [row({ claimStatus: 'CANCEL_DONE', cancelCount: 5, quantity: 0, state: 'closed' })];
  await collect();
  assert.equal(orders(db)[0].canceled, true);
});

test('기능이 없는 계정은 발주를 차단하고 가상 제3채널은 같은 저장 경로로 조회한다', async t => {
  const { db, account, collect } = setup(t);
  const third = { ...account, provider: 'mockshop', store: 'unit', canConfirm: false };
  await assert.rejects(collect({ account: third, confirm: true }), { status: 403 });
  await collect({ account: third });
  assert.deepEqual(orders(db).map(o => o.provider), ['mockshop']);
  assert.equal(salesSettlement(db, { startDate: '2026-12-24', endDate: date }).channels.manual.orderCount, 0);
});

test('소유자가 불명확한 기존 파일과 새 스토어가 겹치면 중복 생성·발주를 막고 독립 주문은 수집한다', async t => {
  let writes = 0;
  const { db, collect, account } = setup(t, {
    collectOrders: async () => [accept(), row({ orderId: '00012346', productOrderId: 'cp-new', shippingGroupId: '9988' })],
    confirmOrders: async () => { writes++; },
  });
  await importCoupangOrders(db, { file: file(), workDate: date });
  const result = await collect({ account: { ...account, store: 'new' }, confirm: true });
  assert.match(result.error, /판매처/);
  assert.equal(result.newCount, 1);
  assert.equal(result.held, 1);
  assert.equal(writes, 0);
  assert.deepEqual(orders(db).map(o => [o.store,o.sourceMethod]), [['default','file']]);
});
