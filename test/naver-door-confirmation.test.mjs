import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from './fixtures/business-app.mjs';
import { collectOrderIntake, getOrderManagement, reviseOrderDelivery } from '../lib/order-intake.mjs';
import { getOrderPacking, registerOrderDispatch } from '../lib/order-packing.mjs';

function setup(t, naver = null) {
  const app = createApp({ databasePath: ':memory:', naver, client: null, apiKey: '', discordConfig: null });
  const { db } = app.locals;
  t.after(() => db.close());
  const listed = {
    productOrderId: '2026122810000001', orderId: '2026122820000001', status: 'PAYED', placeOrderStatus: 'NOT_YET',
    quantity: 1, productName: '가상 상품', changedAt: '2026-12-28T01:10:00.000Z', sourcePayload: { productOrder: { shippingAddress: {
      name: '가상 수취인', tel1: '010-0000-1111', baseAddress: '서울 가상구 이전로 1', detailedAddress: '101호 (출입 1234*)',
    } } },
  };
  const detail = (detailedAddress, placeOrderStatus = 'OK') => ({ ...listed, placeOrderStatus, sourcePayload: {
    productOrder: { placeOrderStatus, shippingMemo: '기존 메모', shippingAddress: {
      ...listed.sourcePayload.productOrder.shippingAddress, baseAddress: '서울 가상구 새길 2', detailedAddress,
    } },
  } });
  const collect = (latest, orders = [listed]) => collectOrderIntake(db, { naver: {
    listNewOrders: async () => ({ orders }),
    confirmProductOrders: async ids => ({ confirmedIds: ids, addressChangedIds: ids, failed: [] }),
    queryProductOrders: async () => latest ? [latest] : [],
  } });
  const current = () => getOrderManagement(db, { orderNumber: listed.productOrderId }).orders[0];
  const confirm = order => reviseOrderDelivery(db, order.id, { expected: order.reviewVersion, confirmDoorEntry: true });
  const dispatch = order => registerOrderDispatch(db, {
    expectedVersion: getOrderPacking(db).version, orderItemIds: [order.id], boxIds: [],
  });
  return { app, db, collect, detail, current, confirm, dispatch };
}

test('네이버 변경 배송지의 층 뒤 출입 안내는 담당자 확인 후에만 배송 메모로 옮겨 출고한다', async t => {
  const { db, collect, detail, current, confirm, dispatch } = setup(t);
  await collect(detail('3층 (출입 안내 5678*)'));
  const order = current();
  assert.equal(order.shipping.baseAddress, '서울 가상구 새길 2');
  assert.equal(order.shipping.detailedAddress, '3층 (출입 안내 5678*)');
  assert.deepEqual(order.doorEntrySuggestion, { detailedAddress: '3층', memo: '기존 메모\n(출입 안내 5678*)' });
  assert.equal(getOrderPacking(db).orders[0].destinationReady, false);
  assert.throws(() => dispatch(order), /배송지/);
  const confirmed = confirm(order);
  assert.equal(confirmed.shipping.detailedAddress, '3층');
  assert.equal(confirmed.shipping.memo, '기존 메모\n(출입 안내 5678*)');
  assert.throws(() => confirm(order), { status: 409 });
  assert.equal(dispatch(confirmed).registeredCount, 1);
  assert.equal(current().registeredQuantity, 1);
});

test('변경 배송지 누락·지연·가려진 동호수는 승인할 수 없고 최신 정보가 오면 다시 확인할 수 있다', async t => {
  const { collect, detail, current, confirm, dispatch } = setup(t);
  const valid = '3층 (출입 안내 5678*)';
  await collect(null);
  const first = current();
  const stale = { ...detail(valid), changedAt: '2026-12-28T01:09:00.000Z' };
  for (const latest of [null, stale, detail(valid, 'NOT_YET'), detail('1*층 (출입 안내 5678*)'), detail('3층 10*호 (출입 안내 5678*)')]) {
    if (latest) await collect(latest, []);
    const order = current();
    assert.equal(order.doorEntrySuggestion, undefined);
    assert.throws(() => confirm(order), { status: 409 });
    assert.throws(() => dispatch(order), /배송지|잔여 수량/);
  }
  const { collection } = await collect(detail(valid));
  assert.equal(collection.unverified, 0);
  assert.equal(collection.updated, 1);
  assert.throws(() => confirm(first), { status: 409 });
  assert.equal(dispatch(confirm(current())).registeredCount, 1);
});

test('기존 보류 주문의 배송지 재조회는 선택한 주문의 최신 상세만 표시하고 이전 화면에서의 확인은 거부한다', async t => {
  const calls = [];
  let latest = [];
  const { app, collect, detail, current, confirm, dispatch } = setup(t, {
    queryProductOrders: async (ids, options) => { calls.push({ ids, options }); return latest; },
  });
  await collect(null);
  const pending = current();
  assert.equal(pending.naverAddressRefreshPending, true);
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const refresh = () => fetch(`http://127.0.0.1:${server.address().port}/api/order-intake/orders/${pending.id}/delivery/refresh`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expected: pending.reviewVersion }),
  });
  assert.equal((await refresh()).status, 409);
  assert.throws(() => confirm(current()), { status: 409 });
  latest = [detail('2층 (공동 출입 3456*)')];
  const response = await refresh();
  assert.equal(response.status, 200);
  const { order } = await response.json();
  assert.equal(order.shipping.baseAddress, '서울 가상구 새길 2');
  assert.deepEqual(order.doorEntrySuggestion, { detailedAddress: '2층', memo: '기존 메모\n(공동 출입 3456*)' });
  assert.throws(() => dispatch(order), /배송지/);
  assert.throws(() => confirm(pending), { status: 409 });
  assert.equal((await refresh()).status, 409);
  assert.deepEqual(calls, Array(2).fill({ ids: [pending.productOrderId], options: { includeIntake: true, allowMissing: true } }));
  assert.equal(dispatch(confirm(order)).registeredCount, 1);
});
