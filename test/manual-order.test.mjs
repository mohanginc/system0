import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { createApp } from './fixtures/business-app.mjs';
import { skuNameKey } from '../lib/sku.mjs';
import { listWorkAuditByOrder } from '../lib/work-audit.mjs';

const date = '2026-12-02', workDate = '2026-11-30';
const skuBarcode = '8809538930993', skuName = '가상 등록 쿠션', setName = '가상 쿠션과 손수건 세트';
const shipping = { recipient: '가상 수취인', phone: '010-0000-0002', baseAddress: '서울 강남구 가상로 11',
  detailedAddress: '101호', postalCode: '01234', memo: '문 앞에 두어 주세요' };

const json = (method, value) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
const address = ({ baseAddress, detailedAddress }) => `${baseAddress} ${detailedAddress}`;

function workbook(rows) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), '주문');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
}

function readWorkbook(bytes) {
  const book = XLSX.read(bytes, { type: 'buffer' });
  return XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1, raw: true });
}

test('수동 주문의 바코드 상품과 임의 세트를 포장·출고하고 네이버 등록 엑셀에는 네이버 주문만 담는다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T03:00:00.000Z') });
  const naverOrder = { productOrderId: '2026120200100001', orderId: '2026120200200001', productName: '가상 네이버 상품',
    quantity: 1, status: 'PAYED', placeOrderStatus: 'NOT_YET', sourcePayload: { content: { productOrder: {
      shippingAddress: { name: shipping.recipient, tel1: shipping.phone, baseAddress: shipping.baseAddress,
        detailedAddress: shipping.detailedAddress, zipCode: shipping.postalCode },
    } } } };
  const naver = { listNewOrders: async () => ({ orders: [naverOrder] }), queryProductOrders: async ids => {
    assert.deepEqual(ids, [naverOrder.productOrderId]);
    return [{ productOrderId: naverOrder.productOrderId, orderId: naverOrder.orderId, status: 'PAYED', remainQuantity: 1,
      recipient: shipping.recipient, phone: shipping.phone, address: shipping.baseAddress, detailAddress: shipping.detailedAddress,
      trackingNumber: '', deliveryCompanyCode: '' }];
  } };
  const app = createApp({ databasePath: ':memory:', naver, apiKey: '', discordConfig: null, publicOrigin: '' });
  const db = app.locals.db;
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close(); });
  const request = async (path, options, status = 200) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, options);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, status, path + '\n' + (response.ok ? '' : bytes.toString('utf8')));
    return bytes;
  };
  const read = async (...args) => JSON.parse(await request(...args));
  const intake = '/api/order-intake', packingPath = intake + '/packing';
  const list = () => read(intake + '?view=management&workDate=' + workDate);
  const create = (input, status) => read(intake + '/manual', json('POST', input), status);

  await read('/api/products', json('POST', { barcode: skuBarcode, name: skuName }), 201);
  db.prepare('INSERT INTO sku_aliases (name_key, name, barcode) VALUES (?, ?, ?)').run(skuNameKey(setName), setName, skuBarcode);
  await read(intake + '/collect', json('POST', { workDate }));
  const skuInput = { requestId: randomUUID(), shipping, workDate, product: { barcode: skuBarcode, quantity: 2 }, paymentAmount: 40000 };
  await create({ ...skuInput, product: { barcode: '8809538930161', quantity: 2 } }, 400);
  await create({ ...skuInput, paymentAmount: -1 }, 400);
  assert.equal((await list()).orders.length, 1);
  const [firstSave, secondSave] = await Promise.all([create(skuInput), create(skuInput)]);
  assert.deepEqual([firstSave.created, secondSave.created].sort(), [false, true]);
  assert.equal(firstSave.order.id, secondSave.order.id);
  await create({ ...skuInput, paymentAmount: 41000 }, 409);
  const sku = firstSave.order;
  assert.deepEqual([sku.provider, sku.workDate, sku.cleanedName, sku.skuBarcode, sku.quantity], ['manual', workDate, skuName, skuBarcode, 2]);
  const { order: set } = await create({ requestId: randomUUID(), shipping, workDate,
    product: { name: setName, quantity: 1 }, paymentAmount: 15000 });
  assert.notEqual(set.orderId, sku.orderId);
  await read(`/api/products/${skuBarcode}/costs`, json('POST', { unitCostKrw: 8000, effectiveDate: workDate }), 201);
  const collected = (await list()).orders;
  assert.equal(collected.length, 3);
  const savedSku = collected.find(item => item.id === sku.id);
  assert.deepEqual(savedSku.cost, { unitCost: 8000, effectiveDate: workDate, totalCost: 16000 });
  const savedSet = collected.find(item => item.id === set.id);
  assert.deepEqual([savedSet.skuBarcode, savedSet.cleanedName, savedSet.cost.unitCost], [null, setName, null]);

  const editedShipping = { ...shipping, memo: '가상 경비실에 맡겨 주세요' };
  const { order: edited } = await read(`${intake}/orders/${sku.id}/delivery`, json('PATCH', {
    expected: savedSku.reviewVersion, shipping: { memo: editedShipping.memo },
  }));
  assert.deepEqual(edited.shipping, editedShipping);
  const snapshots = db.prepare('SELECT source_method, source_json FROM order_intake_snapshots WHERE item_id = ? ORDER BY id').all(sku.id);
  assert.deepEqual(snapshots.map(row => row.source_method), ['manual_entry', 'manual']);
  assert.ok(snapshots[0].source_json.includes(shipping.memo));

  const naverItem = collected.find(item => item.productOrderId === naverOrder.productOrderId);
  await read(`${intake}/orders/${naverItem.id}/manual`, json('PATCH', { expected: naverItem.reviewVersion, paymentAmount: 1 }), 404);
  const member = item => ({ orderItemId: item.id, quantity: 1 });
  const packing = () => read(packingPath);
  const packed = await read(packingPath, json('PATCH', { expectedVersion: (await packing()).version, removeBoxIds: [], boxes: [
    { items: [member(naverItem), member(set)] }, { items: [member(sku)] }, { items: [member(sku)] },
  ] }));
  const [shared, splitFirst, splitSecond] = packed.boxes;
  const alternate = { recipient: '가상 분리 수취인', phone: '010-0000-0003', baseAddress: '경기 성남시 가상로 22', detailedAddress: '202호',
    memo: '분리 상자 배송 메모' };
  await read(`${packingPath}/boxes/${splitSecond.id}/delivery`, json('PATCH', { expectedVersion: packed.version, shipping: alternate }));
  const boxIds = [shared.id, splitFirst.id, splitSecond.id];
  const dispatch = async () => read(intake + '/dispatch', json('POST', { expectedVersion: (await packing()).version, boxIds, orderItemIds: [] }));
  const dispatched = await dispatch();
  assert.deepEqual([dispatched.date, dispatched.registeredCount, dispatched.registeredQuantity], [date, 3, 4]);

  const board = () => read('/api/shipping/board?date=' + date).then(result => result.registered);
  const logen = async () => {
    const [headers, ...rows] = readWorkbook(await request('/api/shipping/logen-export?date=' + date));
    return rows.map(row => Object.fromEntries(['송화주', '전화번호', '주소', '원상품명', '비고', '가격', '주문번호', '체결번호']
      .map(header => [header, row[headers.indexOf(header)]])));
  };
  assert.equal((await board()).boxCount, 3);
  const sharedGroup = (await board()).groups.find(group => group.name.includes(naverOrder.productName));
  assert.deepEqual(new Set(sharedGroup.shipments[0].channels), new Set(['네이버', '수동 주문']));

  const toggle = (item, canceled) => read(`${intake}/orders/${item.id}/cancellation`, json('PATCH', { expected: item.reviewVersion, canceled }));
  const { order: canceled } = await toggle(savedSet, true);
  assert.equal(canceled.manuallyCanceled, true);
  assert.equal((await board()).heldBoxCount, 1);
  assert.equal((await logen()).length, 2);
  assert.equal((await toggle(canceled, false)).order.manuallyCanceled, false);

  const exported = await logen();
  assert.equal(exported.length, 3);
  const sharedRow = exported.find(row => row['원상품명'].includes(naverOrder.productName));
  assert.ok(sharedRow['원상품명'].includes(setName));
  const splitRows = exported.filter(row => row['체결번호'] === sku.orderId);
  const fields = row => [row['송화주'], row['전화번호'], row['주소'], row['비고'], row['가격']];
  assert.deepEqual(splitRows.map(fields), [editedShipping, alternate].map(contact =>
    [contact.recipient, contact.phone, address(contact), contact.memo, '']));
  const paid = (await list()).orders.find(item => item.id === sku.id).financial;
  assert.deepEqual([paid.paymentAmount, paid.settlementAmount, paid.expectedSettlementAmount], [40000, null, null]);

  const label = (tracking, row) => [tracking, row['주문번호'], 1, '', 1, '16:00:00', row['송화주'], row['전화번호'], row['주소']];
  const sharedTracking = '45670000101', splitTrackingNumbers = ['45670000102', '45670000103'];
  const form = new FormData();
  form.append('naverFiles', new Blob([workbook([
    ['상품주문번호', '주문번호', '상품명', '수량', '수취인명', '수취인연락처1', '통합배송지', '주문상태'],
    [naverOrder.productOrderId, naverOrder.orderId, naverOrder.productName, 1, shipping.recipient, shipping.phone, address(shipping), 'PAYED'],
  ])]), '네이버 발송대기.xlsx');
  form.append('courierFiles', new Blob([workbook([
    ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'],
    label(sharedTracking, sharedRow), ...splitRows.map((row, index) => label(splitTrackingNumbers[index], row)),
  ])]), '로젠 출력완료.xlsx');
  form.append('sourceDate', date);
  form.append('deliveryCompanyCode', 'KGB');
  const matched = await read('/api/invoices/import', { method: 'POST', body: form }, 201);
  assert.deepEqual(matched.items.map(item => [item.productOrderId, item.trackingNumber]), [[naverOrder.productOrderId, sharedTracking]]);
  assert.deepEqual(matched.unmatchedCouriers.map(item => [item.trackingNumber, item.state, item.providers]).sort(),
    splitTrackingNumbers.map(number => [number, 'unsupported_mall', ['manual']]));
  const { viewVersion } = await read(`/api/invoices/${matched.run.id}/check`, json('POST', {}));
  const naverExcel = readWorkbook(await request(`/api/invoices/${matched.run.id}/file`,
    json('POST', { expectedVersion: viewVersion, mode: 'auto' })));
  assert.deepEqual(naverExcel.slice(1).map(row => [row[0], row[3]]), [[naverOrder.productOrderId, sharedTracking]]);

  const audit = listWorkAuditByOrder(db, sku.orderId);
  assert.ok(audit.some(event => event.action === 'order.create.manual' && event.source === 'web' && event.outcome === 'success'));
  assert.ok(audit.some(event => event.action === 'order.create.manual' && event.outcome === 'unchanged'));
  assert.ok(audit.some(event => event.action === 'order.delivery.edit'));
  assert.ok(audit.some(event => event.action === 'dispatch.register'));
  assert.ok(!JSON.stringify(audit).includes(shipping.phone));
});
