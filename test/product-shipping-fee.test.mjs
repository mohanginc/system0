import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { createApp } from './fixtures/business-app.mjs';
import { initializeSkuCatalog } from '../lib/sku.mjs';
import { listWorkAuditByRequest } from '../lib/work-audit.mjs';

const workDate = '2026-12-02', loungeBarcode = '8809538930177', defaultBarcode = '8809538930184';
const loungeAlias = '분유전용 바닥용 수유쿠션 라운지 역류방지 21도';
const shipping = { recipient: '가상 수취인', phone: '0500-0000-0042', baseAddress: '서울특별시 가상구 가상로 24' };
const json = (method, data) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

test('로젠 택배비는 상자 기준으로 적용되며 출고 뒤 연결한 라운지 SKU와 기존 원가를 보존한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(workDate + 'T02:00:00Z') });
  const product = (digit, productName) => ({ productOrderId: '202612020000010' + digit, orderId: '202612020000020' + digit, productName,
    quantity: 1, status: 'PAYED', placeOrderStatus: 'NOT_YET', sourcePayload: { content: { productOrder: {
      shippingAddress: { name: shipping.recipient, tel1: shipping.phone, baseAddress: shipping.baseAddress, detailedAddress: '' },
    } } } });
  const [first, second, normal] = [product(1, loungeAlias), product(2, loungeAlias), product(3, '가상 기본 배송 상품')];
  const app = createApp({ databasePath: ':memory:', naver: { listNewOrders: async () => ({ orders: [first, second, normal] }) },
    apiKey: '', discordConfig: null, publicOrigin: '' });
  const db = app.locals.db;
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close(); });
  const request = async (path, options, status = 200) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, options);
    assert.equal(response.status, status, path);
    return response;
  };
  const read = async (...args) => (await request(...args)).json();
  const intake = '/api/order-intake', catalog = '/api/products';
  const orders = async () => (await read(intake + '?view=management')).orders;
  const packing = () => read(intake + '/packing');
  const fees = async () => {
    const response = await request('/api/shipping/logen-export?date=' + workDate);
    const book = XLSX.read(Buffer.from(await response.arrayBuffer()), { type: 'buffer' });
    const [headers, ...rows] = XLSX.utils.sheet_to_json(book.Sheets.rus00, { header: 1, raw: true });
    return rows.map(row => row[headers.indexOf('택배비')]);
  };

  const initial = (await read(catalog)).products;
  assert.equal(initial.find(product => product.barcode === loungeBarcode).shippingFeeKrw, 4500);
  assert.equal(initial.find(product => product.barcode === defaultBarcode).shippingFeeKrw, 3800);
  const costs = `${catalog}/${loungeBarcode}/costs`, feePath = `${catalog}/${loungeBarcode}/shipping-fee`;
  await read(costs, json('POST', { effectiveDate: workDate, unitCostKrw: 20000 }), 201);
  assert.equal((await read(costs)).product.shippingFeeKrw, 4500);

  await read(intake + '/collect', json('POST', { workDate }));
  const loaded = await orders();
  for (const item of loaded) {
    await read(`${intake}/orders/${item.id}`, json('PATCH', { expected: item.reviewVersion, cleanedName: item.productName }));
  }
  const { order: freeName } = await read(intake + '/manual', json('POST', { requestId: randomUUID(), workDate, shipping,
    product: { name: loungeAlias, quantity: 1 }, paymentAmount: 0 }));
  const byProduct = new Map((await orders()).map(item => [item.productOrderId, item]));
  const firstItem = byProduct.get(first.productOrderId);
  assert.equal(firstItem.skuBarcode, null);
  const packed = await read(intake + '/packing', json('PATCH', { expectedVersion: (await packing()).version, removeBoxIds: [],
    boxes: [{ items: [second, normal].map(product => ({ orderItemId: byProduct.get(product.productOrderId).id, quantity: 1 })) }],
  }));
  await read(intake + '/dispatch', json('POST', { expectedVersion: packed.version, boxIds: packed.boxes.map(box => box.id),
    orderItemIds: [firstItem.id, freeName.id] }));
  assert.deepEqual(await fees(), ['3800', '3800', '3800']);
  assert.equal((await read(catalog + '/aliases', json('POST', { name: loungeAlias, barcode: loungeBarcode }))).linkedRows, 2);
  assert.equal((await orders()).find(item => item.id === firstItem.id).skuBarcode, loungeBarcode);
  assert.equal((await orders()).find(item => item.id === freeName.id).skuBarcode, null);
  assert.equal(db.prepare('SELECT sku_barcode FROM order_dispatch_items WHERE order_item_id=?').get(firstItem.id).sku_barcode, null);
  assert.deepEqual(await fees(), ['4500', '4500', '3800']);

  const changed = await request(feePath, json('PUT', { shippingFeeKrw: 5000, expected: 4500 }));
  assert.equal((await changed.json()).product.shippingFeeKrw, 5000);
  assert.equal(listWorkAuditByRequest(db, changed.headers.get('X-Request-Id'))[0].action, 'product.shipping_fee.update');
  await request(feePath, json('PUT', { shippingFeeKrw: 3000, expected: 4500 }), 409);
  await request(feePath, json('PUT', { shippingFeeKrw: -1, expected: 5000 }), 400);
  initializeSkuCatalog(db);
  assert.deepEqual(await fees(), ['5000', '5000', '3800']);
  const detail = await read(costs);
  assert.equal(detail.product.shippingFeeKrw, 5000);
  assert.equal(detail.costs[0].unitCostKrw, 20000);
});
