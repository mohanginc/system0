import assert from 'node:assert/strict';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { createApp } from './fixtures/business-app.mjs';
import { collectOrderIntake } from '../lib/order-intake.mjs';

const order = (suffix, fields = {}) => ({
  productOrderId: '202612040000000' + suffix, orderId: '202612041000000' + suffix, store: 'test-store',
  status: 'PAYED', placeOrderStatus: 'NOT_YET', quantity: 1, productName: '가상 상품 ' + suffix,
  sourcePayload: { productOrder: { placeOrderStatus: 'NOT_YET', shippingAddress: {
    name: '가상 수취인 ' + suffix, tel1: '010-0000-0001', baseAddress: '서울 가상구 가상로 3', detailedAddress: '1층',
  } } },
  ...fields,
});

async function start(t, naver) {
  const app = createApp({ databasePath: ':memory:', naver, client: null, apiKey: '', discordConfig: null, publicOrigin: '' });
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); app.locals.db.close(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const request = async (route, method = 'GET', status = 200, body) => {
    const response = await fetch(url + route, { method, ...(body && {
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }) });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  return { db: app.locals.db, request, url };
}

test('발주확인 직후 변경 배송지를 저장하고 상세 조회에서 빠진 주문만 출고 대기에서 제외한다', async t => {
  const [ready, retry, moved, claim, missing] = [order(1), order(2), order(3), order(4, { claimStatus: 'CANCEL_REQUEST' }), order(5)];
  const listed = [ready, retry, moved, claim, missing];
  const confirmationCalls = [];
  const latest = (item, baseAddress) => ({ ...item, placeOrderStatus: 'OK', sourcePayload: { productOrder: {
    placeOrderStatus: 'OK', shippingAddress: { name: item.sourcePayload.productOrder.shippingAddress.name, tel1: '010-0000-0001', baseAddress },
  } } });
  const newAddress = '서울 가상구 새배송로 12';
  let secondCollection = false, laterClaim = false;
  const rejection = { productOrderId: retry.productOrderId, code: '104443', message: '가상 발주 상태 확인 필요' };
  const naver = {
    listNewOrders: async () => ({ orders: secondCollection
      ? [laterClaim ? { ...ready, claimStatus: 'CANCEL_REQUEST' } : ready, retry, claim] : listed }),
    queryProductOrders: async (ids, options) => {
      assert.deepEqual(new Set(ids), new Set([moved.productOrderId, missing.productOrderId]));
      assert.deepEqual(options, { includeIntake: true, allowMissing: true });
      return [latest(moved, newAddress), ...(secondCollection ? [latest(missing, '서울 가상구 새배송로 22')] : [])];
    },
    confirmProductOrders: async ids => {
      confirmationCalls.push(ids);
      assert.equal(db.prepare('SELECT count(*) AS count FROM order_intake_items').get().count, 5);
      if (secondCollection) return { confirmedIds: [retry.productOrderId], failed: [] };
      return { confirmedIds: [ready.productOrderId, moved.productOrderId, missing.productOrderId],
        addressChangedIds: [moved.productOrderId, missing.productOrderId], failed: [rejection] };
    },
  };
  const { db, request, url } = await start(t, naver);
  const collect = '/api/order-intake/collect';
  const first = await request(collect, 'POST');
  assert.equal(first.collection.added, 5);
  assert.deepEqual(first.confirmation, { requestedCount: 4, confirmedCount: 3, failedCount: 1, skippedCount: 1,
    addressChangedCount: 2, addressUpdatedCount: 1, addressPendingCount: 1,
    addressPendingProductOrderIds: [missing.productOrderId], failures: [rejection] });
  assert.match(first.namingError, /OPENAI_API_KEY/, '상품명 정리 실패와 발주확인 결과를 별도로 반환합니다.');
  const statusByProduct = result => Object.fromEntries(result.orders.map(row => [row.productOrderId, [row.state, row.placeOrderStatus]]));
  assert.deepEqual(statusByProduct(first), {
    [ready.productOrderId]: ['pending', 'OK'],
    [retry.productOrderId]: ['pending', 'NOT_YET'],
    [moved.productOrderId]: ['pending', 'OK'],
    [claim.productOrderId]: ['hold', 'NOT_YET'],
    [missing.productOrderId]: ['unverified', 'OK'],
  });
  const firstPacking = await request('/api/order-intake/packing');
  const updated = firstPacking.orders.find(row => row.productOrderId === moved.productOrderId);
  assert.equal(updated.destinationReady, true);
  assert.ok(!firstPacking.orders.some(row => row.productOrderId === missing.productOrderId));
  const dispatched = await request('/api/order-intake/dispatch', 'POST', 200, {
    expectedVersion: firstPacking.version, orderItemIds: [updated.id], boxIds: [],
  });
  const exportFile = await fetch(url + '/api/shipping/logen-export?date=' + dispatched.date);
  assert.equal(exportFile.status, 200);
  const file = XLSX.read(Buffer.from(await exportFile.arrayBuffer()), { type: 'buffer' });
  const [row] = XLSX.utils.sheet_to_json(file.Sheets.rus00);
  assert.equal(row.주소, newAddress);

  secondCollection = true;
  const second = await request(collect, 'POST');
  assert.deepEqual(confirmationCalls, [[ready.productOrderId, retry.productOrderId, moved.productOrderId, missing.productOrderId], [retry.productOrderId]]);
  assert.equal(second.confirmation.confirmedCount, 1);
  assert.deepEqual(statusByProduct(second), {
    [ready.productOrderId]: ['pending', 'OK'],
    [retry.productOrderId]: ['pending', 'OK'],
    [claim.productOrderId]: ['hold', 'NOT_YET'],
    [missing.productOrderId]: ['pending', 'OK'],
  });
  const managed = await request('/api/order-intake?view=management');
  const saved = managed.orders.find(row => row.productOrderId === moved.productOrderId);
  assert.deepEqual([saved?.shipping.baseAddress, saved?.registeredQuantity], [newAddress, 1]);
  const original = db.prepare(`SELECT s.source_json FROM order_intake_snapshots s JOIN order_intake_items i ON i.id=s.item_id
    WHERE i.product_order_id=? ORDER BY s.id LIMIT 1`).get(moved.productOrderId);
  assert.deepEqual(JSON.parse(original.source_json), moved.sourcePayload);

  laterClaim = true;
  const third = await request(collect, 'POST');
  assert.deepEqual(statusByProduct(third)[ready.productOrderId], ['hold', 'OK']);
  assert.equal(confirmationCalls.length, 2);
});

test('수집 저장을 거절한 주문과 읽기 전용 조회는 네이버 발주확인을 호출하지 않는다', async t => {
  const source = order(1);
  let valid = true, attempted = 0;
  const naver = {
    listNewOrders: async () => ({ orders: valid ? [] : [source, source] }),
    confirmProductOrders: async () => { attempted++; },
  };
  const { db, request } = await start(t, naver);
  await request('/api/shipping/preview', 'POST');
  valid = false;
  await request('/api/order-intake/collect', 'POST', 400);
  assert.equal(attempted, 0);
  assert.equal(db.prepare('SELECT count(*) AS count FROM order_intake_items').get().count, 0);
});

test('선물 수락 대기는 저장하거나 발주확인하지 않고 수락되면 같은 상품주문을 정상 처리한다', async t => {
  const gift = suffix => order(suffix, { giftReceivingStatus: 'WAIT_FOR_RECEIVING', paidAt: '2026-12-01T02:00:00.000Z' });
  const first = gift(1), legacy = gift(2);
  const confirmationCalls = [];
  let listed = [{ ...legacy, giftReceivingStatus: '', claimStatus: 'CANCEL_REQUEST' }];
  const { db, request } = await start(t, {
    listNewOrders: async ({ lookbackDays }) => {
      assert.equal(lookbackDays, 30);
      return { orders: listed };
    },
    queryProductOrders: async ids => {
      assert.deepEqual(ids, [legacy.productOrderId]);
      return [legacy];
    },
    confirmProductOrders: async ids => {
      confirmationCalls.push(ids);
      return { confirmedIds: ids, failed: [] };
    },
  });
  const collect = () => request('/api/order-intake/collect', 'POST', 200, { lookbackDays: 30 });
  await collect();
  // 기존 버전에서 이미 저장한 선물 수락 대기 주문을 재현합니다.
  db.prepare(`UPDATE order_intake_items SET order_json = json_set(order_json, '$.giftReceivingStatus', ?, '$.claimStatus', '')
    WHERE product_order_id = ?`).run(legacy.giftReceivingStatus, legacy.productOrderId);
  const savedOrders = () => db.prepare('SELECT id, product_order_id, state, order_json, source_hash FROM order_intake_items ORDER BY id').all();
  const before = savedOrders();
  listed = [first];
  const awaiting = await collect();
  assert.deepEqual(awaiting.collection, { added: 0, updated: 0, unchanged: 0, unverified: 0 });
  assert.deepEqual(savedOrders(), before);
  assert.equal(db.prepare('SELECT count(*) AS count FROM order_intake_snapshots').get().count, 1);
  assert.deepEqual(confirmationCalls, []);

  listed = [first, legacy].map(item => ({ ...item, giftReceivingStatus: 'RECEIVED' }));
  const accepted = await collect();
  assert.equal(accepted.collection.added, 1);
  assert.equal(accepted.collection.updated, 1);
  assert.equal(accepted.confirmation.confirmedCount, 2);
  assert.deepEqual(confirmationCalls, [[first.productOrderId, legacy.productOrderId]]);
  assert.equal(savedOrders()[0].id, before[0].id);
  assert.deepEqual(accepted.orders.map(item => [item.giftReceivingStatus, item.placeOrderStatus, item.paidAt]),
    [['RECEIVED', 'OK', first.paidAt], ['RECEIVED', 'OK', legacy.paidAt]]);
});

test('수집 감사 근거에 실제 주문별 저장 결과와 발주확인 결과를 남긴다', async t => {
  const [same, changed, missing, added, gift] = [order(1), order(2), order(3), order(4),
    order(5, { giftReceivingStatus: 'WAIT_FOR_RECEIVING' })];
  const from = '2026-12-01T00:00:00.000Z', to = '2026-12-07T01:00:00.000Z';
  let listed = [same, changed, missing];
  const naver = {
    listNewOrders: async () => ({ from, to, orders: listed }),
    queryProductOrders: async ids => {
      if (ids.includes(missing.productOrderId)) throw new Error('비공개 네이버 오류 원문');
      assert.deepEqual(ids, [added.productOrderId]);
      return [];
    },
  };
  const { db } = await start(t, naver);
  await collectOrderIntake(db, { naver });
  listed = [same, { ...changed, quantity: 2 }, added, gift];
  naver.confirmProductOrders = async ids => ({
    confirmedIds: ids.filter(id => id !== changed.productOrderId), addressChangedIds: [added.productOrderId],
    failed: [{ productOrderId: changed.productOrderId, code: '1234', message: '비공개 발주 오류 원문' }],
  });
  const snapshots = [];
  const result = await collectOrderIntake(db, { naver, workDate: '2026-12-07', onCollectionAudit: value => snapshots.push(value) });
  assert.deepEqual(result.collection, { added: 1, updated: 1, unchanged: 1, unverified: 1 });
  assert.equal(snapshots.length, 2);
  assert.deepEqual([snapshots[1].date, snapshots[1].from, snapshots[1].to], ['2026-12-07', from, to]);
  const byId = new Map(snapshots[1].orders.map(entry => [entry.productOrderId, entry]));
  assert.deepEqual([...byId.values()].map(entry => [entry.disposition, entry.reasonCode, entry.confirmation, entry.address]), [
    ['unchanged', undefined, 'confirmed', undefined], ['updated', undefined, 'failed', undefined],
    ['added', undefined, 'confirmed', 'unverified'], ['excluded', 'gift_acceptance_pending', undefined, undefined],
    ['unverified', 'detail_lookup_failed', undefined, undefined],
  ]);
  assert.equal(byId.get(changed.productOrderId).confirmationReasonCode, '1234');
  assert.equal(byId.get(changed.productOrderId).externalRemainQuantity, 2);
  assert.equal(byId.get(gift.productOrderId).externalGiftReceivingStatus, 'WAIT_FOR_RECEIVING');
  assert.equal(byId.get(gift.productOrderId).orderItemId, undefined);
  assert.ok(snapshots[0].orders.every(entry => !entry.confirmation));
  assert.doesNotMatch(JSON.stringify(snapshots), /비공개|가상 수취인|010-0000|가상로|sourcePayload/);
});
