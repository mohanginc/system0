import assert from 'node:assert/strict';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { openDatabase } from '../lib/database.mjs';
import { importCoupangOrders } from '../lib/order-intake.mjs';
import { getOrderPacking, registerOrderDispatch, reviseOrderPacking, revertOrderDispatch } from '../lib/order-packing.mjs';
import { collectChannelOrders, initChannelCollection } from '../lib/channels/collection.mjs';
import { checkCoupangCancellations } from '../lib/channels/coupang-cancellations.mjs';
import { date, store } from './fixtures/channel-coupang.mjs';
import { encryptedTestDatabase } from './fixtures/encrypted-test-db.mjs';

async function prepare(t, combined = false) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T01:00:00Z') });
  const cipher = encryptedTestDatabase();
  const db = openDatabase(cipher.databasePath, cipher.databaseKey);
  t.after(() => { db.close(); cipher.dispose(); });
  initChannelCollection(db);
  const { client, sheets, sent, acknowledged } = store();
  const account = { provider: 'coupang', store: 'default', client, canConfirm: true };
  sheets[0].orderItems[0].shippingCount = 2;
  if (combined) sheets[0].orderItems.push(...sheets.pop().orderItems);
  await collectChannelOrders(db, { account, workDate: date, from: '2026-12-27', to: date, confirm: true });
  const plan = getOrderPacking(db);
  assert.equal(plan.orders.length, 2);
  const sorted = plan.orders.toSorted((a, b) => a.id - b.id);
  const boxes = combined ? [{ items: sorted.map(o => ({ orderItemId: o.id, quantity: o.quantity })) }]
    : [{ items: [{ orderItemId: sorted[0].id, quantity: 1 }] }, { items: [{ orderItemId: sorted[0].id, quantity: 1 }] },
      { items: [{ orderItemId: sorted[1].id, quantity: 1 }] }];
  const packing = reviseOrderPacking(db, { expectedVersion: plan.version, removeBoxIds: [], boxes });
  const ids = registerOrderDispatch(db, { expectedVersion: packing.version, boxIds: packing.boxes.map(box => box.id),
    orderItemIds: [] }).dispatchBoxes.map(box => box.id);
  const writes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const check = async () => {
    const before = writes(), confirmed = acknowledged.length;
    const result = await checkCoupangCancellations(db, account, ids);
    assert.equal(writes(), before);
    assert.equal(acknowledged.length, confirmed);
    assert.equal(sent.length, 0);
    return result;
  };
  return { db, ids, sheets, client, account, check };
}

test('쿠팡 이월 분리 상자는 한 번에 조회하고 취소·철회·부분 취소를 업무 변경 없이 알린다', async t => {
  const { sheets, ids, check, client } = await prepare(t);
  t.mock.timers.tick(86400000);
  const lookup = t.mock.method(client, 'getOrderDetails');
  const item = sheets[0].orderItems[0];
  item.holdCountForCancel = 1;
  Object.assign(sheets[1], { status: 'DEPARTURE', invoiceNumber: '45680000002', deliveryCompanyName: '로젠택배' });
  const first = await check();
  assert.deepEqual(first.alerts.map(row => row.boxId), ids.slice(0, 2));
  assert.ok(first.alerts.every(row => row.orderNumber === '1001' && row.state === 'hold' && row.reason.includes('요청')));
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(lookup.mock.calls[0].arguments[0].length, 2);
  item.holdCountForCancel = 0;
  assert.deepEqual(await check(), { alerts: [], unverifiedCount: 0 });
  item.cancelCount = 1;
  assert.match((await check()).alerts[0].reason, /일부 취소/);
  item.cancelCount = 2;
  assert.deepEqual((await check()).alerts.map(row => row.state), ['canceled', 'canceled']);
});

test('쿠팡 합포장 일부 취소와 전체 취소를 구분하고 응답 누락을 취소로 오인하지 않는다', async t => {
  const { sheets, check } = await prepare(t, true);
  sheets[0].orderItems[1].cancelCount = 1;
  const partial = await check();
  assert.equal(partial.alerts.length, 1);
  assert.equal(partial.alerts[0].state, 'hold');
  assert.match(partial.alerts[0].reason, /합배송 일부/);
  sheets[0].orderItems[0].cancelCount = 2;
  assert.equal((await check()).alerts[0].state, 'canceled');
  sheets.pop();
  const missing = await check();
  assert.equal(missing.unverifiedCount, 1);
  assert.equal(missing.alerts[0].state, 'hold');
  assert.equal(missing.alerts[0].unverified, true);
});

test('조회 중 출고를 되돌린 상자는 경고에서 제외하고 대상이 없으면 외부 요청하지 않는다', async t => {
  const { db, account, ids, sheets, client } = await prepare(t, true);
  sheets[0].orderItems[0].cancelCount = 2;
  const lookup = t.mock.method(client, 'getOrderDetails');
  const response = checkCoupangCancellations(db, account, ids);
  revertOrderDispatch(db, { boxId: ids[0] });
  assert.deepEqual((await response).alerts, []);
  assert.deepEqual((await checkCoupangCancellations(db, account, ids)).alerts, []);
  assert.equal(lookup.mock.callCount(), 1);
});

test('쿠팡 완료 상자는 미포장 표시가 유효한 동안만 확인한다', async t => {
  const { db, ids, sheets, client, check } = await prepare(t, true);
  const lookup = t.mock.method(client, 'getOrderDetails');
  sheets[0].orderItems[0].cancelCount = 2;
  db.prepare("UPDATE order_dispatch_completions SET completed_at=?, source='manual' WHERE dispatch_box_id=?")
    .run(new Date().toISOString(), ids[0]);
  assert.deepEqual((await check()).alerts, []);
  const { lastInsertRowid } = db.prepare(`INSERT INTO invoice_runs
    (mall,store,carrier_name,carrier_code,fingerprint,legacy_signature) VALUES ('coupang','default','로젠택배','KGB','sample','')`).run();
  db.prepare(`INSERT INTO invoice_unpacked_history (box_id,run_id,tracking_number,set_at,expires_at)
    VALUES (?,?,'45680000001',?,?)`).run(ids[0], lastInsertRowid, new Date().toISOString(), new Date(Date.now() + 1000).toISOString());
  assert.match((await check()).alerts[0].reason, /일부 상품 취소/);
  t.mock.timers.tick(1000);
  assert.deepEqual((await check()).alerts, []);
  assert.equal(lookup.mock.callCount(), 1);
});

test('쿠팡 엑셀 주문은 발주서가 없으면 완료 내역의 주문·배송·옵션·수량까지 맞을 때에만 취소로 알린다', async t => {
  const cipher = encryptedTestDatabase();
  const db = openDatabase(cipher.databasePath, cipher.databaseKey);
  t.after(() => { db.close(); cipher.dispose(); });
  initChannelCollection(db);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['주문번호','묶음배송번호','옵션ID','등록상품명','구매수(수량)','수취인이름','수취인전화번호','수취인주소','운송장번호','출고일(발송일)'],
    ['1003','3003','2003','가상 쿠션',1,'가상 고객','010-0000-0003','서울 강남구 가상로 100 103호','',''],
  ]), '쿠팡');
  await importCoupangOrders(db, { file: { originalname: '쿠팡.xlsx', buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) } });
  const plan = getOrderPacking(db);
  const { dispatchBoxes } = registerOrderDispatch(db, { expectedVersion: plan.version, boxIds: [], orderItemIds: [plan.orders[0].id] });
  const item = { shipmentBoxId: 3003, vendorItemId: 2003, purchaseCount: 2, cancelCount: 2 };
  const { client } = store({ claimResponse: query => query.get('status') === 'CC' && Response.json({ code: 200, data: [{
    receiptType: 'CANCEL', receiptStatus: 'RETURNS_COMPLETED', orderId: 1003, returnItems: [item],
  }] }) || undefined });
  const check = () => checkCoupangCancellations(db, { provider: 'coupang', store: 'default', client }, [dispatchBoxes[0].id]);
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  assert.equal((await check()).alerts[0].unverified, true);
  item.purchaseCount = item.cancelCount = 1;
  assert.equal((await check()).alerts[0].state, 'canceled');
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, before);
});
