import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { createApp } from '../server.mjs';

const intake = '/api/order-intake', day = '2026-12-01';
const report = '/api/settlement?startDate=' + day + '&endDate=' + day;
const shipping = { recipient: '가상 수취인', phone: '010-0000-0002', baseAddress: '서울특별시 가상구 가상로 24' };
const sourcePayload = { productOrder: { shippingAddress: { name: shipping.recipient, tel1: shipping.phone, baseAddress: shipping.baseAddress } } };
const json = (data, method = 'POST') => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

async function start(t, orders = [], queryProductOrders, time = '00:00:00') {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(day + 'T' + time + '+09:00') });
  const adminSetupToken = randomUUID();
  const app = createApp({ databasePath: ':memory:', adminSetupToken, naver: { queryProductOrders, listNewOrders: async () => ({ orders }) },
    apiKey: '', discordConfig: null, publicOrigin: '' });
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); app.locals.db.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const setup = json({ token: adminSetupToken, name: '가상 관리자', username: 'owner', password: randomUUID() });
  const created = await fetch(origin + '/api/auth/setup', { ...setup, headers: { ...setup.headers, origin } });
  assert.equal(created.status, 200);
  assert.equal((await created.json()).user.role, 'admin');
  const cookie = created.headers.get('set-cookie').split(';')[0];
  return async (path, options, status = 200) => {
    const response = await fetch(origin + path, { ...options, headers: { ...options?.headers, origin, cookie } });
    const data = await response.json();
    assert.equal(response.status, status, path + ' ' + (data.error || ''));
    return data;
  };
}

async function dispatch(request, select = () => true) {
  const { version, orders } = await request(intake + '/packing');
  const orderItemIds = orders.filter(select).map(order => order.id);
  return request(intake + '/dispatch', json({ expectedVersion: version, boxIds: [], orderItemIds }));
}

test('세 채널 모두 한국 시간 출고일로 조회하고 묶음배송비는 한 번만 집계한다', async t => {
  const naver = id => ({
    productOrderId: 'item-' + id, orderId: '1000', shippingGroupId: '100', productName: '테스트 상품 ' + id,
    orderedAt: '2026-11-29T00:00:00Z', paidAt: '2026-11-30T00:00:00Z', quantity: 1,
    financial: { orderedQuantity: 2, initialPaymentAmount: 40000, paymentAmount: 20000, productAmount: 21000,
      productDiscountAmount: 1000, sellerDiscountAmount: 700, paymentCommissionAmount: 500, expectedSettlementAmount: 19200,
      shippingFeeAmount: 3500, shippingExtraAmount: 0, shippingDiscountAmount: 0 },
    sourcePayload: { productOrder: { ...sourcePayload.productOrder, knowledgeShoppingSellingInterlockCommission: 600 } },
  });
  const request = await start(t, [naver(1), naver(2), naver(3)]);
  await request(intake + '/collect', json({ workDate: '2026-11-30' }));
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['묶음배송번호', '주문번호', '운송장번호', '출고일(발송일)', '주문일', '등록상품명', '옵션ID', '결제액',
      '배송비', '도서산간 추가배송비', '구매수(수량)', '옵션판매가(판매단가)', '수취인이름', '수취인 주소', '수취인전화번호'],
    ['100', '1000', '', '', '2026-11-28 00:00:00', '가상 쿠팡', '7', 24000, 2500, 0, 3, 8000, shipping.recipient, shipping.baseAddress, shipping.phone],
  ]), 'Delivery');
  const form = new FormData();
  form.append('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), 'DeliveryList.xlsx');
  form.append('workDate', '2026-11-30');
  await request(intake + '/coupang', { method: 'POST', body: form });
  assert.equal((await request(report)).total.quantity, 0);
  await dispatch(request, order => order.productOrderId !== 'item-3');
  const { channels, total } = await request(report);
  assert.partialDeepStrictEqual(channels.naver, { orderCount: 1, quantity: 2, productAmount: 42000, paymentAmount: 40000,
    discountAmount: 2000, sellerDiscountAmount: 1400, commission: 2200, expectedSettlementAmount: 38400,
    shippingIncome: 3500, salesAmount: 43500, excludedCount: 0 });
  assert.partialDeepStrictEqual(channels.coupang, { orderCount: 1, quantity: 3, productAmount: 24000, paymentAmount: 24000,
    shippingIncome: 2500, salesAmount: 26500 });
  assert.partialDeepStrictEqual(total, { orderCount: 2, quantity: 5, paymentAmount: 64000, shippingIncome: 6000, salesAmount: 70000 });
  assert.equal(channels.coupang.expectedSettlementAmount, null);
  assert.equal(total.expectedSettlementAmount, null);

  await request(intake + '/manual', json({ requestId: randomUUID(), workDate: '2026-11-29', shipping,
    product: { name: '가상 수동 상품', quantity: 2 }, paymentAmount: 18000 }));
  await dispatch(request, order => order.provider === 'manual');
  await request('/api/settlement/coupang-commission', json({ rate: 10.82, expected: null }, 'PUT'));
  const calculated = await request(report);
  assert.equal(calculated.coupangCommissionRate, 10.82);
  assert.deepEqual(calculated.channels.naver, channels.naver);
  assert.partialDeepStrictEqual(calculated.channels.coupang, { commission: 2597, expectedSettlementAmount: 21403, salesAmount: 26500 });
  assert.partialDeepStrictEqual(calculated.channels.manual, { commission: 0, expectedSettlementAmount: 18000 });
  assert.partialDeepStrictEqual(calculated.total, { commission: 4797, expectedSettlementAmount: 77803, salesAmount: 88000 });
});

test('쿠팡 수수료율은 소수 둘째 자리까지 저장하고 0%와 미설정을 구분한다', async t => {
  const request = await start(t), path = '/api/settlement/coupang-commission';
  const save = (rate, expected, status) => request(path, json({ rate, expected }, 'PUT'), status);
  assert.deepEqual(await request(path), { rate: null });
  for (const invalid of [-1, 100.01, 10.001, '5', false, undefined]) await save(invalid, null, 400);
  await save(10, undefined, 400);
  assert.deepEqual(await save(0, null), { rate: 0, changed: true });
  assert.deepEqual(await save(0, 0), { rate: 0, changed: false });
  await save(100, 0);
  await save(11, 0, 409);
  assert.equal((await request(report)).coupangCommissionRate, 100);
  await save(null, 100);
  assert.equal((await request(report)).coupangCommissionRate, null);
});

test('수동 주문은 출고 뒤에만 집계하고 입금액 정정을 반영한다', async t => {
  const request = await start(t), barcode = '8809538930184';
  await request('/api/products/' + barcode + '/costs', json({ unitCostKrw: 8000, effectiveDate: day }), 201);
  const input = { requestId: randomUUID(), workDate: day, product: { name: '가상 세트', quantity: 1 }, paymentAmount: 16000, shipping };
  const { order } = await request(intake + '/manual', json(input));
  const edit = (prior, changes, status) => request(intake + '/orders/' + prior.id + '/manual',
    json({ expected: prior.reviewVersion, ...changes }, 'PATCH'), status);
  const list = async () => (await request(intake + '?view=management&workDate=' + day)).orders;
  for (const paymentAmount of [-1, null, 1.5, '500']) await edit(order, { paymentAmount }, 400);
  await edit(order, { workDate: '2026-12-02', paymentAmount: 999 }, 400);
  await edit(order, { shipping: { phone: '잘못된 번호' }, paymentAmount: 999 }, 400);
  await edit(order, { product: { quantity: 0 }, paymentAmount: 999 }, 400);
  assert.equal((await list())[0].financial.paymentAmount, 16000);
  const { order: revised } = await edit(order, { product: { barcode, quantity: 2 }, paymentAmount: 37000,
    shipping: { recipient: '변경 수취인', detailedAddress: '201호', memo: '경비실' } });
  assert.equal(revised.orderId, order.orderId);
  assert.equal(revised.skuBarcode, barcode);
  assert.equal(revised.shipping.phone, shipping.phone);
  assert.equal(revised.shipping.memo, '경비실');
  assert.equal(revised.financial.orderedQuantity, 2);
  assert.equal((await request(intake + '/manual', json(input))).created, false);
  await edit(order, { paymentAmount: 999 }, 409);
  assert.partialDeepStrictEqual((await request(report)).channels.manual,
    { orderCount: 0, quantity: 0, paymentAmount: 0, productCost: 0 });
  const packing = () => request(intake + '/packing');
  const packed = await request(intake + '/packing', json({ expectedVersion: (await packing()).version, removeBoxIds: [],
    boxes: [{ items: [{ orderItemId: order.id, quantity: 2 }] }] }, 'PATCH'));
  await edit(revised, { product: { quantity: 1 }, paymentAmount: 999 }, 409);
  await edit(revised, { shipping: { baseAddress: '가상구 임시로 3' }, paymentAmount: 999 }, 409);
  assert.equal((await packing()).version, packed.version);
  await request(intake + '/dispatch', json({ expectedVersion: packed.version, boxIds: [packed.boxes[0].id], orderItemIds: [] }));
  const [sent] = await list();
  await edit(sent, { product: { name: '교체' }, paymentAmount: 999 }, 409);
  await edit(sent, { shipping: { recipient: '다른 수취인' } }, 409);
  assert.equal((await list())[0].financial.paymentAmount, 37000);
  const { order: free } = await edit(sent, { paymentAmount: 0 });
  assert.equal(free.registeredQuantity, 2);
  assert.equal(free.skuBarcode, barcode);
  assert.equal(free.shipping.detailedAddress, '201호');
  assert.partialDeepStrictEqual((await request(report)).channels.manual,
    { orderCount: 1, quantity: 2, paymentAmount: 0, expectedSettlementAmount: 0, productCost: 16000, boxCount: 1 });
  await edit(free, { paymentAmount: 41000 });
  assert.equal((await list()).length, 1);
  assert.partialDeepStrictEqual((await request(report)).channels.manual,
    { orderCount: 1, quantity: 2, paymentAmount: 41000, expectedSettlementAmount: 41000, boxCount: 1 });
});

test('수동 취소·복원, 합포장·분리포장, 교환과 출고 되돌리기에서 입금액·원가·상자 운임을 보존한다', async t => {
  const request = await start(t), standard = '8809538930184', lounge = '8809538930177';
  const addCost = (barcode, unitCostKrw, effectiveDate) => request('/api/products/' + barcode + '/costs', json({ unitCostKrw, effectiveDate }), 201);
  await addCost(standard, 8000, '2026-11-01');
  await addCost(lounge, 12000, day);
  const create = async (barcode, quantity, paymentAmount) => (await request(intake + '/manual', json({
    requestId: randomUUID(), workDate: day, product: { barcode, quantity }, paymentAmount, shipping,
  }))).order;
  const first = await create(standard, 2, 40000), second = await create(lounge, 1, 30000);
  const cancelPath = intake + '/orders/' + second.id + '/cancellation';
  const canceled = await request(cancelPath, json({ expected: second.reviewVersion, canceled: true }, 'PATCH'));
  await request(intake + '/orders/' + second.id + '/manual', json({ expected: canceled.order.reviewVersion, paymentAmount: 0 }, 'PATCH'), 409);
  const sales = async () => (await request(report)).channels.manual;
  assert.partialDeepStrictEqual(await sales(), { orderCount: 0, quantity: 0, paymentAmount: 0, productCost: 0, excludedCount: 0 });
  await request(cancelPath, json({ expected: canceled.order.reviewVersion, canceled: false }, 'PATCH'));
  await addCost(standard, 9000, day);
  const packing = intake + '/packing', member = order => ({ orderItemId: order.id, quantity: 1 });
  const packed = await request(packing, json({ expectedVersion: (await request(packing)).version, removeBoxIds: [],
    boxes: [{ items: [member(first), member(second)] }, { items: [member(first)] }] }, 'PATCH'));
  const { dispatchBoxes } = await request(intake + '/dispatch', json({ expectedVersion: packed.version,
    boxIds: packed.boxes.map(box => box.id), orderItemIds: [] }));
  const { exchange } = await request(intake + '/exchanges', json({ requestId: randomUUID(), originalItemId: second.id, workDate: day,
    product: { barcode: standard, quantity: 1 }, reason: '가상 교환', releaseMode: 'ship_first' }));
  await request(intake + '/orders/' + exchange.orderItemId + '/manual', json({ expected: '0', paymentAmount: 900 }, 'PATCH'), 404);
  const { products } = await request(report);
  assert.partialDeepStrictEqual(products.find(item => item.barcode === standard), { quantity: 2, paymentAmount: 40000, productCost: 16000 });
  assert.partialDeepStrictEqual(await sales(), { orderCount: 2, quantity: 3, paymentAmount: 70000, salesAmount: 70000, expectedSettlementAmount: 70000,
    productCost: 28000, boxCount: 2, shippingCost: 8300, missingPaymentCount: 0 });
  const split = dispatchBoxes.find(box => box.packingBoxId === packed.boxes[1].id);
  await request(intake + '/dispatch/revert', json({ boxId: split.id }));
  assert.partialDeepStrictEqual(await sales(), { quantity: 2, salesAmount: 50000, productCost: 20000, boxCount: 1, shippingCost: 4500 });
});

test('잘못된 기간을 거부하고 결제액 누락과 0원을 구분하며 확인된 소계만 제공한다', async t => {
  const request = await start(t, [12000, null, 0].map((paymentAmount, index) => ({
    productOrderId: 'item-' + index, orderId: 'order-' + index, quantity: 1, paidAt: day + 'T02:00:00Z',
    productName: '가상 품목', sourcePayload, financial: { initialPaymentAmount: 15000, paymentAmount, shippingFeeAmount: 0 },
  })));
  for (const query of ['', 'startDate=' + day, 'endDate=' + day, 'startDate=2026-11-31&endDate=' + day,
    'startDate=2026-12-02&endDate=' + day]) await request('/api/settlement?' + query, undefined, 400);
  await request(intake + '/collect', json({ workDate: day }));
  await dispatch(request);
  const { channels, total } = await request(report);
  for (const value of [channels.naver, total]) {
    assert.partialDeepStrictEqual(value, { orderCount: 3, quantity: 3, knownPaymentAmount: 12000, missingPaymentCount: 1,
      paymentAmount: null, salesAmount: null, productCost: null });
  }
});

test('자정을 넘긴 분리 출고는 수량과 금액을 나누고 같은 배송비를 다음 날 다시 더하지 않는다', async t => {
  const request = await start(t, [1, 2].map(index => ({
    orderId: 'same-order', productOrderId: 'part-' + index, shippingGroupId: 'shared',
    productName: '분리 ' + index, quantity: index === 1 ? 2 : 1, paidAt: '2026-11-30T04:00:00Z', sourcePayload,
    financial: { paymentAmount: index === 1 ? 20001 : 9000, shippingFeeAmount: 3500, expectedSettlementAmount: index === 1 ? 18001 : 8000 },
  })), undefined, '23:59:59.999');
  await request(intake + '/collect', json({ workDate: '2026-11-30' }));
  const packing = await request(intake + '/packing');
  const firstId = packing.orders.find(order => order.productOrderId === 'part-1').id;
  const packed = await request(intake + '/packing', json({ expectedVersion: packing.version, removeBoxIds: [],
    boxes: [{ items: [{ orderItemId: firstId, quantity: 1 }] }] }, 'PATCH'));
  await request(intake + '/dispatch', json({ expectedVersion: packed.version, boxIds: [packed.boxes[0].id], orderItemIds: [] }));
  t.mock.timers.tick(1);
  await dispatch(request);
  const first = await request(report);
  assert.partialDeepStrictEqual(first.total, { quantity: 1, paymentAmount: 10001, expectedSettlementAmount: 9001, shippingIncome: 3500, boxCount: 1 });
  assert.partialDeepStrictEqual(first.products[0], { quantity: 1, paymentAmount: 10001 });
  const next = await request('/api/settlement?startDate=2026-12-02&endDate=2026-12-02');
  assert.partialDeepStrictEqual(next.total, { quantity: 2, paymentAmount: 19000, expectedSettlementAmount: 17000, shippingIncome: 0, boxCount: 2 });
  const both = await request('/api/settlement?startDate=2026-12-01&endDate=2026-12-02');
  assert.partialDeepStrictEqual(both.total, { orderCount: 1, quantity: 3, paymentAmount: 29001, expectedSettlementAmount: 26001,
    shippingIncome: 3500, boxCount: 3 });
});

test('합포장 첫 상품의 채널 반품이 완료돼도 나머지 판매와 그 상품의 상자 운임은 남는다', async t => {
  const orders = ['8809538930177', '8809538930184'].map((barcode, index) => ({
    orderId: 'same-order', productOrderId: 'item-' + index, shippingGroupId: 'same-shipping',
    sellerProductCode: barcode, productName: '가상 상품 ' + index, quantity: index === 0 ? 2 : 1, paidAt: day + 'T04:00:00Z',
    financial: { paymentAmount: index === 0 ? 30000 : 20000, shippingFeeAmount: 3500 },
    sourcePayload,
  }));
  const remote = { orderId: 'same-order', productOrderId: 'item-0', status: 'DELIVERED', claimStatus: 'RETURN_REQUEST', remainQuantity: 2 };
  const request = await start(t, orders, async () => [remote]);
  await request(intake + '/collect', json({ workDate: day }));
  const packing = await request(intake + '/packing');
  const items = packing.orders.map(order => ({ orderItemId: order.id, quantity: order.quantity }));
  const packed = await request(intake + '/packing', json({ expectedVersion: packing.version, removeBoxIds: [], boxes: [{ items }] }, 'PATCH'));
  await request(intake + '/dispatch', json({ expectedVersion: packed.version, boxIds: [packed.boxes[0].id], orderItemIds: [] }));
  const firstId = packing.orders.find(order => order.productOrderId === remote.productOrderId).id;
  const check = () => request(intake + '/orders/' + firstId + '/channel-status/check', json({}));
  await check();
  const reviewed = await request(report);
  assert.partialDeepStrictEqual(reviewed.total, { quantity: 3, paymentAmount: 50000, boxCount: 1, shippingCost: 4500, reviewCount: 1 });
  assert.deepEqual(reviewed.reviews.map(item => item.productOrderId), [remote.productOrderId]);
  const lookup = new URLSearchParams({ view: 'management', orderNumber: reviewed.reviews[0].productOrderId });
  const target = await request(intake + '?' + lookup);
  assert.deepEqual(target.orders.map(order => order.id), [firstId]);
  Object.assign(remote, { claimStatus: 'RETURN_DONE', remainQuantity: 1 });
  await check();
  assert.partialDeepStrictEqual((await request(report)).total, { quantity: 1, paymentAmount: 20000, reviewCount: 1 });
  Object.assign(remote, { status: 'RETURNED', claimStatus: 'RETURN_DONE', remainQuantity: 0 });
  await check();
  assert.partialDeepStrictEqual((await request(report)).total, { quantity: 1, paymentAmount: 20000, shippingIncome: 3500,
    boxCount: 1, shippingCost: 3800, reviewCount: 0, excludedCount: 1 });
});
