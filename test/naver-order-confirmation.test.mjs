import assert from 'node:assert/strict';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { createApp } from '../server.mjs';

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
