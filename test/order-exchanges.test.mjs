import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { createApp } from './fixtures/business-app.mjs';
import { listWorkAuditByOrder } from '../lib/work-audit.mjs';

const oldDate = '2026-11-30', date = '2026-12-02';
const buyer = { name: '가상 수취인', tel1: '0500-0000-0042', baseAddress: '서울특별시 가상구 가상로 24', detailedAddress: '101호' };
const address = `${buyer.baseAddress} ${buyer.detailedAddress}`;
const json = (method, data) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

function workbook(rows) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), '주문');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
}

function rowsFrom(bytes) {
  const book = XLSX.read(bytes, { type: 'buffer' });
  return XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1, raw: true });
}

test('직접 교환은 원주문과 연결되고 회수·정산·출고를 독립 처리하며 네이버 엑셀에서 제외된다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(oldDate + 'T01:00:00Z') });
  const product = (digit, name, quantity, paymentAmount) => ({
    productOrderId: '202611300000010' + digit, orderId: '202611300000020' + digit, productName: name,
    quantity, status: 'PAYED', placeOrderStatus: 'NOT_YET', financial: { paymentAmount },
    sourcePayload: { content: { productOrder: { shippingAddress: buyer } } },
  });
  const originalOrder = product(1, '가상 원판매', 2, 50000), currentOrder = product(2, '가상 신규 판매', 1, 35000);
  const naver = { listNewOrders: async () => ({ orders: [originalOrder, currentOrder] }), queryProductOrders: async ids => {
    assert.deepEqual(ids, [currentOrder.productOrderId]);
    return [{ productOrderId: currentOrder.productOrderId, orderId: currentOrder.orderId, status: 'PAYED', remainQuantity: 1,
      recipient: buyer.name, phone: buyer.tel1, address: buyer.baseAddress, detailAddress: buyer.detailedAddress,
      trackingNumber: '', deliveryCompanyCode: '' }];
  } };
  const app = createApp({ databasePath: ':memory:', naver, apiKey: '', discordConfig: null, publicOrigin: '' });
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  const db = app.locals.db;
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close(); });
  const request = async (path, options, status = 200) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, options);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, status, path + '\n' + (response.ok ? '' : bytes.toString()));
    return bytes;
  };
  const read = async (...args) => JSON.parse(await request(...args));
  const intake = '/api/order-intake', exchanges = intake + '/exchanges';
  const write = (path, data, status) => read(path, json('POST', data), status);
  const pack = () => read(intake + '/packing');
  const dispatch = async (orderItemIds, boxIds = [], status = 200) => write(intake + '/dispatch', {
    orderItemIds, boxIds, expectedVersion: (await pack()).version,
  }, status);
  const getOrders = workDate => read(`${intake}?view=management&workDate=${workDate}`);
  await write(intake + '/collect', { workDate: oldDate });
  const { orders } = await getOrders(oldDate);
  const original = orders.find(order => order.productOrderId === originalOrder.productOrderId);
  const sale = orders.find(order => order.productOrderId === currentOrder.productOrderId);
  const originalRow = () => db.prepare('SELECT * FROM order_intake_items WHERE id = ?').get(original.id);
  const before = originalRow();
  const input = { requestId: randomUUID(), originalItemId: original.id, workDate: date,
    product: { barcode: '8809538930184', quantity: 1 }, reason: '가상 높이 변경', releaseMode: 'after_return' };
  await write(exchanges, input, 409);
  const packed = await read(intake + '/packing', json('PATCH', { expectedVersion: (await pack()).version, removeBoxIds: [],
    boxes: Array.from({ length: 2 }, () => ({ items: [{ orderItemId: original.id, quantity: 1 }] })) }));
  const [firstBox, secondBox] = packed.boxes;
  await read(`${intake}/packing/boxes/${secondBox.id}/delivery`, json('PATCH', {
    expectedVersion: packed.version, shipping: { detailedAddress: '202호' },
  }));
  await dispatch([], [firstBox.id, secondBox.id]);
  const history = await getOrders(oldDate);
  const [firstShipment, secondShipment] = history.dispatchBoxes;
  assert.equal(history.orders.find(item => item.id === original.id).exchangeEligible, true);
  // 교환 전 원상자 두 개에도 실제 로젠 출력 내역을 연결한다. 송장이 없으면 오늘 엑셀에 이월된다.
  const originalLabels = new FormData();
  originalLabels.append('sourceDate', oldDate);
  originalLabels.append('deliveryCompanyCode', 'KGB');
  const [, ...oldBoxes] = rowsFrom(await request('/api/shipping/logen-export?date=' + oldDate));
  assert.equal(oldBoxes.length, 2);
  originalLabels.append('courierFiles', new Blob([workbook([
    ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'],
    ...oldBoxes.map((row, i) => [String(45670000101 + i), row[13], 1, '', 1, '10:00:00', row[0], row[2], row[3]]),
  ])]), '원판매 로젠 출력완료.xlsx');
  await read('/api/invoices/import', { method: 'POST', body: originalLabels }, 201);
  t.mock.timers.setTime(Date.parse(date + 'T01:00:00Z'));
  await write(exchanges, input, 409);
  const selected = { ...input, originalBoxId: secondShipment.id, shipping: { memo: '가상 교환품 문 앞' } };
  const replies = await Promise.all([write(exchanges, selected), write(exchanges, selected)]);
  assert.deepEqual(replies.map(row => row.created).sort(), [false, true]);
  const { exchange } = replies[0];
  assert.equal(replies[1].exchange.id, exchange.id);
  assert.equal(exchange.originalOrderId, originalOrder.orderId);
  assert.notEqual(exchange.orderId, originalOrder.orderId);
  await write(exchanges, { ...selected, requestId: randomUUID() }, 409);
  const { exchange: shipFirst } = await write(exchanges, { ...input, requestId: randomUUID(), originalBoxId: firstShipment.id,
    product: { name: '가상 교환 세트', quantity: 1 }, releaseMode: 'ship_first' });
  assert.equal((await pack()).orders.find(order => order.id === shipFirst.orderItemId).availableQuantity, 1);
  const child = (await getOrders(date)).orders.find(order => order.id === exchange.orderItemId);
  assert.equal(child.exchangeAwaitingReturn, true);
  assert.equal(child.shipping.detailedAddress, '202호');
  assert.equal(child.financial.paymentAmount, null);
  assert.equal(child.exchangeOriginalProductOrderId, original.productOrderId);
  await dispatch([child.id], [], 409);
  const childUrl = `${exchanges}/${exchange.id}`;
  await read(childUrl + '/recovery', json('PATCH', { expectedVersion: exchange.version, recovery: 'received' }));
  await read(childUrl + '/recovery', json('PATCH', { expectedVersion: exchange.version, recovery: 'pending' }), 409);
  const movements = childUrl + '/movements';
  const record = (kind, agreedAmount, settledAmount = null, settledDate = null) =>
    write(movements, { requestId: randomUUID(), kind, agreedAmount, settledAmount, settledDate });
  const planned = await record('price_received', 5000);
  const settlement = () => read(`${exchanges}/settlement?month=2026-12`);
  assert.equal((await settlement()).productSalesAdjustment, 0);
  const movement = planned.exchange.movements[0];
  await read(`${movements}/${movement.id}`, json('PATCH', { expectedVersion: movement.version, settledAmount: 5000, settledDate: date }));
  await record('price_refunded', 1000, 1000, date);
  await record('shipping_received', 2000, 2000, date);
  await record('outbound_shipping_cost', 3000, 3000, date);
  await record('return_shipping_cost', 3000, 3000, date);
  assert.deepEqual(await settlement(), { month: '2026-12', productSalesAdjustment: 4000, shippingIncome: 2000, shippingExpense: 6000, movementCount: 5 });

  await dispatch([exchange.orderItemId, shipFirst.orderItemId, sale.id]);
  const board = await read('/api/shipping/board?date=' + date);
  assert.equal(board.registered.boxCount, 3);
  assert.equal(board.registered.naverBoxCount, 1);
  assert.equal(board.registered.groups.filter(group => group.directExchange).length, 2);
  const [headers, ...rows] = rowsFrom(await request('/api/shipping/logen-export?date=' + date));
  const logen = rows.map(row => Object.fromEntries(headers.map((header, index) => [header, row[index]])));
  assert.equal(logen.length, 3);
  assert.ok(logen.every(row => row['체결번호'] !== originalOrder.orderId));
  const replacement = logen.find(row => row['체결번호'] === exchange.orderId);
  assert.equal(replacement['주소'], `${buyer.baseAddress} 202호`);
  assert.equal(rows.find(row => row[15] === exchange.orderId)[6], '가상 교환품 문 앞');
  assert.equal(replacement['가격'], '');
  const tracking = ['45670000201', '45670000202', '45670000203'];
  const printed = workbook([['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'],
    ...logen.map((row, i) => [tracking[i], row['주문번호'], 1, '', 1, '11:00:00', row['송화주'], row['전화번호'], row['주소']])]);
  const trackingForm = new FormData();
  trackingForm.append('file', new Blob([printed]), '로젠 출력완료.xlsx');
  const attached = await read(childUrl + '/tracking', { method: 'POST', body: trackingForm });
  assert.equal(attached.attached, 1);
  assert.equal(attached.exchange.dispatchBoxes[0].trackingNumber, tracking[logen.indexOf(replacement)]);
  const form = new FormData();
  form.append('naverFiles', new Blob([workbook([['상품주문번호', '주문번호', '상품명', '수량', '수취인명', '수취인연락처1', '통합배송지', '주문상태'],
    [currentOrder.productOrderId, currentOrder.orderId, currentOrder.productName, 1, buyer.name, buyer.tel1, address, 'PAYED']])]), '네이버 발송 대기.xlsx');
  form.append('courierFiles', new Blob([printed]), '로젠 출력완료.xlsx');
  form.append('sourceDate', date);
  form.append('deliveryCompanyCode', 'KGB');
  const matched = await read('/api/invoices/import', { method: 'POST', body: form }, 201);
  assert.ok(matched.unmatchedCouriers.filter(parcel => /직접 교환/.test(parcel.reason)).length === 2);
  const { viewVersion } = await read(`/api/invoices/${matched.run.id}/check`, json('POST', {}));
  const excel = rowsFrom(await request(`/api/invoices/${matched.run.id}/file`, json('POST', { expectedVersion: viewVersion, mode: 'auto' })));
  assert.deepEqual(excel.slice(1).map(row => [row[0], row[3]]), [[currentOrder.productOrderId,
    tracking[logen.findIndex(row => row['체결번호'] === currentOrder.orderId)]]]);
  assert.deepEqual(originalRow(), before);
  const audit = listWorkAuditByOrder(db, originalOrder.orderId);
  for (const action of ['exchange.create', 'exchange.recovery', 'exchange.movement.create', 'exchange.movement.settle', 'exchange.tracking']) {
    assert.ok(audit.some(event => event.action === action && event.outcome === 'success' && event.targets.some(order => order.orderId === exchange.orderId)), action);
  }
  assert.ok(!JSON.stringify(audit).includes(buyer.tel1));
});
