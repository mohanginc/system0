import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { createApp } from './fixtures/business-app.mjs';
import { dispatchReference } from '../lib/dispatch-reference.mjs';

const date = '2026-12-03';
const shipping = { recipient: '가상 교환 수취인', phone: '010-0000-0003', baseAddress: '서울 가상구 가상로 12', detailedAddress: '302호' };
const headers = ['운송장번호', '주문번호', '수하인', '전화번호', '주소', '원송장번호', '차수', '발행횟수', '출력시간'];
const oldNumber = '45600000010', newNumber = '45600000020';
const json = (method, value) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });

function carrierFile(rows) {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([headers, ...rows]), '출력완료');
  const data = new FormData();
  data.append('file', new Blob([XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' })]), '가상 로젠 출력완료.xlsx');
  return { body: data, method: 'POST' };
}

test('교환 상자의 로젠 출력 송장과 재출력 이력을 보존하고 다른 상자의 송장 혼입을 거부한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T02:00:00Z') });
  const app = createApp({ databasePath: ':memory:', naver: {}, apiKey: '', discordConfig: null, publicOrigin: '' });
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  const db = app.locals.db;
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close(); });
  const base = `http://127.0.0.1:${server.address().port}/api/order-intake`;
  const call = async (route, options, status = 200) => {
    const response = await fetch(base + route, options);
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  };
  const dispatch = async orderItemId => {
    const { version } = await call('/packing');
    await call('/dispatch', json('POST', { expectedVersion: version, boxIds: [], orderItemIds: [orderItemId] }));
    return db.prepare('SELECT dispatch_box_id FROM order_dispatch_items WHERE order_item_id = ?').get(orderItemId).dispatch_box_id;
  };
  const { order } = await call('/manual', json('POST', { requestId: randomUUID(), shipping,
    product: { name: '가상 판매 상품', quantity: 1 }, paymentAmount: 53000 }));
  const originalBox = await dispatch(order.id);
  const { exchange } = await call('/exchanges', json('POST', { requestId: randomUUID(), originalItemId: order.id, originalBoxId: originalBox,
    product: { name: '가상 교환 상품', quantity: 1 }, releaseMode: 'ship_first', reason: '크기 교환' }));
  const upload = (rows, status) => call(`/exchanges/${exchange.id}/tracking`, carrierFile(rows), status);
  const row = (number, boxRef, original = '', count = 1, printTime = `${date}T02:20:00Z`, recipient = shipping.recipient) =>
    [number, boxRef, recipient, shipping.phone, `${shipping.baseAddress} ${shipping.detailedAddress}`, original, 1, count, printTime];
  const sale = row('45600000999', dispatchReference(date, originalBox));
  await upload([sale], 409);
  const replacementBox = await dispatch(exchange.orderItemId);
  const reference = dispatchReference(date, replacementBox), oldPrint = row(oldNumber, reference);
  await upload([sale], 409);
  await upload([row(oldNumber, reference, '', 1, `${date}T02:20:00Z`, '다른 수취인')], 409);
  await upload([oldPrint, row(oldNumber, dispatchReference(date, originalBox))], 409);
  await upload([oldPrint, row(newNumber, reference)], 409);
  const record = await upload([sale, oldPrint]);
  assert.deepEqual([record.attached, record.unchanged, record.boxIds], [1, 0, [replacementBox]]);
  assert.equal(record.exchange.dispatchBoxes[0].trackingNumber, oldNumber);
  assert.equal((await upload([sale, oldPrint])).unchanged, 1);

  const newPrint = row(newNumber, reference, oldNumber, 2, `${date}T02:21:00Z`);
  assert.equal((await upload([sale, newPrint])).exchange.dispatchBoxes[0].trackingNumber, newNumber);
  assert.equal((await upload([sale, newPrint])).unchanged, 1);
  const { orders: [replacement] } = await call(`?view=management&orderNumber=${encodeURIComponent(exchange.orderId)}`);
  await call(`/orders/${exchange.orderItemId}/cancellation`, json('PATCH', { expected: replacement.reviewVersion, canceled: true }));
  await upload([sale, newPrint], 409);
  const saved = db.prepare('SELECT dispatch_box_id, tracking_number, evidence_json FROM order_exchange_tracking').all();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].dispatch_box_id, replacementBox);
  assert.equal(saved[0].tracking_number, newNumber);
  const evidence = JSON.parse(saved[0].evidence_json);
  assert.deepEqual(evidence.shipments.map(({ trackingNumber, valid, replacedBy, issueCount }) => [trackingNumber, valid, replacedBy, issueCount]), [
    [oldNumber, false, newNumber, 1], [newNumber, true, null, 2],
  ]);
  assert.doesNotMatch(saved[0].evidence_json, /가상 교환 수취인|010-0000-0003/);
});
