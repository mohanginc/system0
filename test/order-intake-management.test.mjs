import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { createApp } from './fixtures/business-app.mjs';

const workDate = '2026-11-27', otherDate = '2026-11-28';
const paidAt = '2026-11-26T03:00:00.000Z';
const originalAddress = { name: 'Olivia Kim', tel1: '010-1234-5101', baseAddress: '서울 강남구 가상로 11',
  detailedAddress: '101호', zipCode: '01234' };
const editedShipping = { recipient: 'Olivia Park', phone: '010-1234-5102', baseAddress: '서울 서초구 가상로 12',
  detailedAddress: '202호', postalCode: '02345', memo: '경비실에 맡겨 주세요' };
const route = '/api/order-intake';
const packingRoute = route + '/packing';
const json = (method, value) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });

function naverOrder(suffix, quantity = 1, { address = originalAddress, memo = '기존 배송 메모', price = 10000 } = {}) {
  const orderId = `2026112710000${suffix}`;
  return { orderId, productOrderId: `2026112720000${suffix}`, status: 'PAYED', placeOrderStatus: 'NOT_YET',
    productName: `가상 상품 ${suffix}`, orderedAt: paidAt, paidAt, quantity, financial: { orderedQuantity: quantity, paymentAmount: price * quantity },
    sourcePayload: { content: { order: { orderId, paymentDate: paidAt }, productOrder: { shippingAddress: address,
      shippingMemo: memo, remainQuantity: quantity, remainProductAmount: price * quantity } } } };
}

function coupangFile(date) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['주문번호', '묶음배송번호', '옵션ID', '등록상품명', '구매수(수량)', '수취인이름', '수취인주소', '수취인전화번호',
      '운송장번호', '출고일(발송일)', '주문일', '결제액'],
    ['21112700001', '21112700002', '21112700003', '가상 커버', 1, 'Oliver', '서울 중구 가상길 1', '010-1234-5110',
      '', '', '2026-11-26', 20000],
  ]), '쿠팡 주문');
  const form = new FormData();
  form.set('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), '가상 쿠팡 주문.xlsx');
  form.set('workDate', date);
  return { method: 'POST', body: form };
}

async function setup(t, naver) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(workDate + 'T03:00:00.000Z') });
  const app = createApp({ databasePath: ':memory:', naver, client: null, apiKey: '', discordConfig: null });
  const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const db = app.locals.db;
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close(); });
  const fetchRoute = (path, options) => fetch(base + path, options);
  const request = async (path, options, status = 200) => {
    const response = await fetchRoute(path, options);
    assert.equal(response.status, status, response.ok ? undefined : await response.clone().text());
    return response.json();
  };
  const management = (filters = {}, status) => request(route + '?' + new URLSearchParams({ view: 'management', ...filters }), undefined, status);
  const collect = (date, status) => request(route + '/collect', json('POST', date === undefined ? {} : { workDate: date }), status);
  return { db, request, fetchRoute, collect, management };
}

test('상세주소의 출입 안내를 배송 메모로 옮기면 등록 가능해지고 로젠 엑셀에 구분해 출력한다', async t => {
  const instruction = '출입 안내 1234*';
  const address = { ...originalAddress, detailedAddress: `101호 ${instruction}` };
  const incoming = naverOrder(9, 1, { address });
  const { db, request, fetchRoute, collect, management } = await setup(t, {
    listNewOrders: async () => ({ orders: [incoming] }), queryProductOrders: async () => [],
  });
  await collect(workDate);
  const [order] = (await management({ workDate })).orders;
  const before = await request(packingRoute);
  assert.equal(before.orders[0].destinationReady, false);
  const dispatch = packing => request(route + '/dispatch', json('POST', {
    expectedVersion: packing.version, boxIds: [], orderItemIds: [order.id],
  }));
  await request(route + '/dispatch', json('POST', {
    expectedVersion: before.version, boxIds: [], orderItemIds: [order.id],
  }), 400);
  const memo = `기존 배송 메모 / ${instruction}`;
  await request(`${route}/orders/${order.id}/delivery`, json('PATCH', {
    expected: order.reviewVersion, shipping: { detailedAddress: '101호', memo },
  }));
  const after = await request(packingRoute);
  assert.equal(after.orders[0].destinationReady, true);
  assert.equal(after.orders[0].destinationIssue, '');
  const { date } = await dispatch(after);
  const response = await fetchRoute('/api/shipping/logen-export?date=' + date);
  assert.equal(response.status, 200);
  const workbook = XLSX.read(Buffer.from(await response.arrayBuffer()), { type: 'buffer' });
  const [, row] = XLSX.utils.sheet_to_json(workbook.Sheets.rus00, { header: 1, raw: true });
  assert.equal(row[3], `${originalAddress.baseAddress} 101호`);
  assert.equal(row[6], memo);
  const firstSnapshot = db.prepare('SELECT source_json FROM order_intake_snapshots WHERE item_id = ? ORDER BY id LIMIT 1').get(order.id);
  assert.equal(JSON.parse(firstSnapshot.source_json).content.productOrder.shippingAddress.detailedAddress, address.detailedAddress);
});

test('주소 확인은 온전한 호수 뒤의 출입 안내만 분리하고 가려진 호수는 계속 제외한다', async t => {
  const detail = '101호 (공동 출입 1234*)';
  const { request, collect, management } = await setup(t, {
    listNewOrders: async () => ({ orders: [
      naverOrder(8, 1, { address: { ...originalAddress, detailedAddress: detail } }),
      naverOrder(9, 1, { address: { ...originalAddress, detailedAddress: '10*호' } }),
    ] }), queryProductOrders: async () => [],
  });
  await collect(workDate);
  const allOrders = (await management({ workDate })).orders;
  const candidate = allOrders.find(order => order.productOrderId.endsWith('8'));
  const masked = allOrders.find(order => order.productOrderId.endsWith('9'));
  assert.deepEqual(candidate.doorEntrySuggestion, { detailedAddress: '101호', memo: '기존 배송 메모\n(공동 출입 1234*)' });
  assert.equal(masked.doorEntrySuggestion, undefined);
  const patch = (order, fields, status) => request(`${route}/orders/${order.id}/delivery`,
    json('PATCH', { expected: order.reviewVersion, ...fields }), status);
  await patch(masked, { confirmDoorEntry: true }, 409);
  await patch(candidate, { confirmDoorEntry: true, shipping: { detailedAddress: '202호' } }, 400);
  const { order: confirmed } = await patch(candidate, { confirmDoorEntry: true }, 200);
  assert.deepEqual({ detailedAddress: confirmed.shipping.detailedAddress, memo: confirmed.shipping.memo }, candidate.doorEntrySuggestion);
  await patch(candidate, { confirmDoorEntry: true }, 409);
  const packing = await request(packingRoute);
  assert.equal(packing.orders.find(order => order.id === candidate.id).destinationReady, true);
  assert.equal(packing.orders.find(order => order.id === masked.id).destinationReady, false);
});

test('작업일로 네이버와 쿠팡 주문을 검색하며 재수집은 기존 작업일을 바꾸지 않는다', async t => {
  const original = naverOrder(1), fresh = naverOrder(2);
  let orders = [original], details = [], naverCalls = 0;
  const { db, request, collect, management } = await setup(t, {
    listNewOrders: async () => { naverCalls++; return { orders }; },
    queryProductOrders: async () => details,
  });
  const empty = await management({ workDate });
  assert.deepEqual(empty.orders, []);
  await collect('2026-11-31', 400);
  assert.equal(naverCalls, 0);

  await collect(workDate);
  await request(route + '/coupang', coupangFile(workDate));
  orders = [original, fresh];
  await collect(otherDate);
  await request(route + '/coupang', coupangFile(otherDate));

  const found = await management({ workDate, recipient: '  olIv  ' });
  assert.deepEqual(found.orders.map(order => [order.provider, order.workDate, order.recipient]).sort(),
    [['coupang', workDate, 'Oliver'], ['naver', workDate, 'Olivia Kim']]);
  assert.equal(found.orders.find(order => order.provider === 'naver').paidAt, paidAt);
  assert.equal((await management({ workDate: otherDate, recipient: 'OLIVIA' })).orders[0].productOrderId, fresh.productOrderId);
  assert.deepEqual((await management({ workDate: otherDate, recipient: 'Oliver' })).orders, []);
  await management({ workDate: '2026-11-31' }, 400);
  assert.ok((await request(route)).orders.every(order => !order.shipping));

  const defaultDated = naverOrder(3);
  orders = [original, fresh, defaultDated];
  await collect();
  assert.ok((await management({ workDate })).orders.some(order => order.productOrderId === defaultDated.productOrderId));

  db.prepare('UPDATE order_intake_items SET work_date = NULL WHERE product_order_id = ?').run(original.productOrderId);
  orders = [fresh, defaultDated];
  details = [{ ...original, status: 'CANCELED', quantity: 0 }];
  await collect(otherDate);
  const canceled = (await management({ workDate })).orders.find(order => order.productOrderId === original.productOrderId);
  assert.equal(canceled.canceled, true);
  assert.equal(canceled.dispatchHeld, false);
  assert.equal(canceled.canEditDelivery, false);
  assert.ok(!(await request(route)).orders.some(order => order.id === canceled.id));
});

test('기간 검색은 양쪽 날짜를 포함하고 하나의 검색어로 수취인과 상품명을 찾는다', async t => {
  let orders = [];
  const { collect, management, request } = await setup(t, {
    listNewOrders: async () => ({ orders }), queryProductOrders: async () => [],
  });
  const ids = response => response.orders.map(order => order.productOrderId).sort();
  const matchingName = suffix => naverOrder(suffix, 1, { address: { ...originalAddress, name: 'NFC 아라' } });
  const titleMatch = { ...naverOrder(62), productName: '아라 쿠션' };
  const first = matchingName(61);
  for (const [date, incoming] of [['2026-11-26', matchingName(60)], [workDate, first],
    [otherDate, titleMatch], ['2026-11-29', matchingName(63)]]) {
    orders.push(incoming);
    await collect(date);
  }
  const filter = { startDate: workDate, endDate: otherDate, keyword: '  아라  ' };
  assert.deepEqual(ids(await management(filter)), [first.productOrderId, titleMatch.productOrderId].sort());
  assert.deepEqual(ids(await management({ ...filter, startDate: otherDate })), [titleMatch.productOrderId]);
  assert.deepEqual(ids(await management({ startDate: workDate, keyword: '아라' })), [first.productOrderId]);
  assert.equal(ids(await management({ ...filter, keyword: '없는 상품' })).length, 0);
  await management({ ...filter, startDate: '2026-11-29' }, 400);
  await management({ dispatch: 'pending', endDate: '2026-11-31' }, 400);

  const dispatchDate = '2026-11-30';
  t.mock.timers.setTime(Date.parse(dispatchDate + 'T03:00:00.000Z'));
  const packing = await request(packingRoute);
  const saved = (await management(filter)).orders.find(order => order.productOrderId === titleMatch.productOrderId);
  await request(route + '/dispatch', json('POST', { expectedVersion: packing.version, boxIds: [], orderItemIds: [saved.id] }));
  const dispatchOnWorkDay = await management({ dispatch: '1', startDate: dispatchDate, endDate: dispatchDate, keyword: '아라' });
  assert.deepEqual(ids(dispatchOnWorkDay), [titleMatch.productOrderId]);
  assert.equal(dispatchOnWorkDay.dispatchBoxes.length, 1);
  assert.deepEqual(ids(await management({ ...filter, dispatch: '1', startDate: otherDate })), []);
  const december = { dispatch: '1', endDate: '2026-12-29', keyword: '아라' };
  assert.deepEqual(ids(await management(december)), [titleMatch.productOrderId]);
  assert.deepEqual(ids(await management({ ...december, endDate: '2026-12-30' })), []);
  assert.deepEqual(ids(await management({ ...december, startDate: dispatchDate, endDate: '2026-12-30' })), [titleMatch.productOrderId]);
});

test('시작일을 비운 주문 검색은 종료일을 포함한 최근 30일을 조회한다', async t => {
  const orders = [];
  const { collect, management } = await setup(t, {
    listNewOrders: async () => ({ orders }), queryProductOrders: async () => [],
  });
  const older = { ...naverOrder(65), productName: '가상 기간 쿠션' };
  const first = naverOrder(66, 1, { address: { ...originalAddress, name: '가상 기간' } });
  const last = { ...naverOrder(67), productName: '가상 기간 커버' };
  const later = naverOrder(68, 1, { address: { ...originalAddress, name: '가상 기간' } });
  for (const [date, incoming] of [['2026-10-28', older], ['2026-10-29', first], [workDate, last], [otherDate, later]]) {
    orders.push(incoming);
    await collect(date);
  }
  const ids = response => response.orders.map(order => order.productOrderId).sort();
  const filter = { keyword: '가상 기간', endDate: workDate };
  const recent = [first.productOrderId, last.productOrderId];
  assert.deepEqual(ids(await management(filter)), recent);
  assert.deepEqual(ids(await management({ ...filter, startDate: '' })), recent);
  assert.deepEqual(ids(await management({ keyword: filter.keyword })), recent);
  assert.deepEqual(ids(await management({ ...filter, startDate: '2026-10-28' })), [older.productOrderId, ...recent]);
  assert.deepEqual(ids(await management({ keyword: filter.keyword, workDate: '2026-10-28' })), [older.productOrderId]);
});

test('주문 관리 첫 화면은 한국시간 오늘 주문과 이전 미처리 주문만 표시하고 검색으로 이력을 보여준다', async t => {
  const pastDone = naverOrder(40, 1, { address: { ...originalAddress, name: '완료 Older' } });
  const [pastPartial, pastOpen, pastHold, pastUnverified, pastClosed, pastManual] =
    [naverOrder(41, 2), ...[42, 43, 44, 45, 46].map(suffix => naverOrder(suffix))];
  const todayDone = naverOrder(47, 1, { address: { ...originalAddress, name: '완료 Today' } });
  const [todayOpen, todayClosed, todayManual, future] = [48, 49, 50, 51].map(suffix => naverOrder(suffix));
  const pastOrders = [pastDone, pastPartial, pastOpen, pastHold, pastUnverified, pastClosed, pastManual];
  let orders = pastOrders, details = [];
  const { request, collect, management } = await setup(t, {
    listNewOrders: async () => ({ orders }), queryProductOrders: async () => details,
  });
  const key = item => item.productOrderId;
  const asIds = data => data.orders.map(key).sort();
  const saved = async (item, date) => (await management({ workDate: date })).orders.find(value => key(value) === key(item));
  const edit = (order, action, values) => request(`${route}/orders/${order.id}/${action}`,
    json('PATCH', { expected: order.reviewVersion, ...values }));
  const dispatch = async (boxIds, orderItemIds) => request(route + '/dispatch', json('POST', {
    expectedVersion: (await request(packingRoute)).version, boxIds, orderItemIds,
  }));

  await collect(workDate);
  const initial = await request(packingRoute);
  const partialId = initial.orders.find(item => key(item) === key(pastPartial)).id;
  const completeId = initial.orders.find(item => key(item) === key(pastDone)).id;
  const packed = await request(packingRoute, json('PATCH', { expectedVersion: initial.version, removeBoxIds: [],
    boxes: [{ items: [{ orderItemId: partialId, quantity: 1 }] }] }));
  await dispatch([packed.boxes[0].id], [completeId]);
  await edit(await saved(pastHold, workDate), 'delivery', { dispatchHeld: true });
  await edit(await saved(pastManual, workDate), 'cancellation', { canceled: true });

  t.mock.timers.tick(12 * 60 * 60 * 1000);
  assert.equal(new Date().toISOString().slice(0, 10), workDate);
  const stillListed = [pastDone, pastPartial, pastOpen, pastHold, pastManual];
  orders = [...stillListed, todayDone, todayOpen, todayClosed, todayManual];
  const cancel = product => ({ ...product, status: 'CANCELED', quantity: 0 });
  details = [cancel(pastClosed)];
  await collect();
  const todayDoneId = (await saved(todayDone, otherDate)).id;
  await dispatch([], [todayDoneId]);
  await edit(await saved(todayManual, otherDate), 'cancellation', { canceled: true });
  const futureDate = '2026-11-29';
  orders = [...stillListed, todayDone, todayOpen, todayManual, future];
  details = [cancel(todayClosed)];
  await collect(futureDate);

  const firstPage = await management();
  assert.deepEqual(asIds(firstPage), [pastPartial, pastOpen, pastHold, pastUnverified, todayDone, todayOpen, todayClosed, todayManual].map(key).sort());
  const listed = item => firstPage.orders.find(order => key(order) === key(item));
  assert.deepEqual([listed(pastPartial).registeredQuantity, listed(pastPartial).quantity], [1, 1]);
  assert.equal(listed(pastHold).state, 'hold');
  assert.equal(listed(pastUnverified).state, 'unverified');
  assert.equal(listed(todayClosed).canceled, true);
  assert.equal(listed(todayManual).manuallyCanceled, true);
  assert.deepEqual(firstPage.dispatchBoxes.flatMap(box => box.items.map(item => item.orderItemId)).sort(), [partialId, todayDoneId].sort());

  const past = await management({ workDate });
  assert.deepEqual(asIds(past), pastOrders.map(key).sort());
  assert.equal(past.dispatchBoxes.length, 2);
  const searched = await management({ recipient: '  완료 OLDER  ' });
  assert.deepEqual(asIds(searched), [key(pastDone)]);
  assert.equal(searched.orders[0].registeredQuantity, 1);
  assert.deepEqual(searched.dispatchBoxes[0].items, [{ orderItemId: completeId, quantity: 1 }]);
  assert.deepEqual(asIds(await management({ workDate, recipient: '완료' })), [key(pastDone)]);
  assert.deepEqual(asIds(await management({ workDate: otherDate, recipient: '완료' })), [key(todayDone)]);
  assert.deepEqual(asIds(await management({ orderNumber: pastDone.orderId })), [key(pastDone)]);
  assert.deepEqual(asIds(await management({ workDate, recipient: 'Older', orderNumber: key(pastDone) })), [key(pastDone)]);
  assert.deepEqual(asIds(await management({ workDate: otherDate, orderNumber: key(pastDone) })), []);
  assert.deepEqual(asIds(await management({ orderNumber: pastDone.orderId.slice(0, -1) })), []);
  assert.deepEqual(asIds(await management({ workDate: futureDate })), [key(future)]);
});

test('배송정보 변경과 보류가 포장과 로젠 출력에 반영되고 출고 등록 주문과 원본은 보존된다', async t => {
  const initialOrder = naverOrder(4, 2), sibling = naverOrder(5);
  let orders = [initialOrder, sibling];
  const { db, request, fetchRoute, collect, management } = await setup(t, { listNewOrders: async () => ({ orders }) });
  await collect(workDate);
  const readEdited = async () => (await management({ workDate })).orders.find(order => order.productOrderId === initialOrder.productOrderId);
  const beforeEdit = await readEdited();
  const { id } = beforeEdit;
  const siblingId = (await management({ workDate })).orders.find(order => order.productOrderId === sibling.productOrderId).id;
  const snapshot = db.prepare('SELECT * FROM order_intake_snapshots WHERE item_id = ? ORDER BY id');
  const [original] = snapshot.all(id);
  const save = (expected, changes, status) => request(route + '/orders/' + id + '/delivery', json('PATCH', { expected, ...changes }), status);
  const setPacking = (packing, removeBoxIds, boxes = []) => request(packingRoute, json('PATCH', {
    expectedVersion: packing.version, removeBoxIds, boxes,
  }));
  const dispatch = (packing, boxIds, orderItemIds, status) => request(route + '/dispatch', json('POST', {
    expectedVersion: packing.version, boxIds, orderItemIds,
  }), status);

  const packed = await setPacking(await request(packingRoute), [], [{ items: [
    { orderItemId: id, quantity: 1 }, { orderItemId: siblingId, quantity: 1 },
  ] }]);
  t.mock.timers.tick(1000);
  await save(beforeEdit.reviewVersion, { shipping: editedShipping });
  assert.deepEqual((await readEdited()).shipping, editedShipping);
  assert.deepEqual(snapshot.all(id)[0], original);
  assert.equal((await management({ workDate, recipient: 'Park' })).orders[0].id, id);
  await save(beforeEdit.reviewVersion, { shipping: { ...editedShipping, recipient: '다른 이름' } }, 409);
  const reviewPacking = await request(packingRoute);
  assert.notEqual(reviewPacking.version, packed.version);
  assert.equal(reviewPacking.boxes[0].needsReview, true);
  await dispatch(reviewPacking, [packed.boxes[0].id], [], 400);
  await setPacking(reviewPacking, [packed.boxes[0].id]);

  await save((await readEdited()).reviewVersion, { dispatchHeld: true });
  assert.equal((await readEdited()).dispatchHeld, true);
  await dispatch(await request(packingRoute), [], [id], 409);
  const sellerUpdate = { ...originalAddress, baseAddress: '서울 강남구 가상로 22' };
  orders = [naverOrder(4, 2, { address: sellerUpdate, memo: '판매채널 주소 메모', price: 12000 }), sibling];
  t.mock.timers.tick(1000);
  await collect(otherDate);
  const held = await readEdited();
  assert.equal(held.dispatchHeld, true);
  assert.equal(held.status, 'PAYED');
  assert.equal(held.financial.paymentAmount, 24000);
  assert.deepEqual(held.shipping, editedShipping);
  assert.ok(snapshot.all(id).some(row => JSON.parse(row.source_json).content?.productOrder?.shippingAddress?.baseAddress === sellerUpdate.baseAddress));

  await save(held.reviewVersion, { dispatchHeld: false });
  const split = await setPacking(await request(packingRoute), [], [{ items: [{ orderItemId: id, quantity: 1 }] }]);
  const partial = await dispatch(split, [split.boxes[0].id], []);
  assert.equal(partial.date, workDate);
  const partiallyRegistered = await readEdited();
  assert.deepEqual([partiallyRegistered.registeredQuantity, partiallyRegistered.quantity], [1, 1]);
  assert.equal(partiallyRegistered.canEditDelivery, false);
  await save(partiallyRegistered.reviewVersion, { shipping: editedShipping }, 409);

  const finalDispatch = await dispatch(await request(packingRoute), [], [id]);
  const registered = await readEdited();
  assert.deepEqual([registered.registeredQuantity, registered.quantity, registered.canEditDelivery], [2, 0, false]);
  assert.ok(!(await request(route)).orders.some(order => order.id === id));
  await dispatch(await request(packingRoute), [], [id], 409);

  const exportResponse = await fetchRoute('/api/shipping/logen-export?date=' + finalDispatch.date);
  assert.equal(exportResponse.status, 200);
  const book = XLSX.read(Buffer.from(await exportResponse.arrayBuffer()), { type: 'buffer' });
  const [header, ...rows] = XLSX.utils.sheet_to_json(book.Sheets.rus00, { header: 1, raw: true });
  assert.deepEqual(header.slice(0, 8), ['송화주', '핸드폰', '전화번호', '주소', '선착불', '원상품명', '비고', '우편번호']);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.deepEqual([row[0], row[2], row[3], row[6], row[7]], [editedShipping.recipient, editedShipping.phone,
      `${editedShipping.baseAddress} ${editedShipping.detailedAddress}`, editedShipping.memo, editedShipping.postalCode]);
    assert.equal(row[11], '12000');
  }
  assert.deepEqual(snapshot.all(id)[0], original);
  assert.ok(db.prepare('SELECT count(*) AS n FROM order_intake_reviews WHERE item_id = ?').get(id).n >= 1);
});

test('주문 관리에서 등록한 합배송·분리배송 상자와 배송지 이력을 다시 볼 수 있다', async t => {
  const combined = [naverOrder(6), naverOrder(7)], split = naverOrder(8, 4);
  let orders = [...combined, split];
  const { request, collect, management } = await setup(t, { listNewOrders: async () => ({ orders }) });
  await collect(workDate);
  const initial = await request(packingRoute);
  const byProduct = new Map(initial.orders.map(order => [order.productOrderId, order.id]));
  const member = product => ({ orderItemId: byProduct.get(product.productOrderId), quantity: 1 });
  const packed = await request(packingRoute, json('PATCH', { expectedVersion: initial.version, removeBoxIds: [], boxes: [
    { items: combined.map(member) }, ...Array.from({ length: 3 }, () => ({ items: [member(split)] })),
  ] }));
  const [shared, first, second, active] = packed.boxes;
  const delivery = (id, version, shipping, status) => request(`${packingRoute}/boxes/${id}/delivery`,
    json('PATCH', { expectedVersion: version, shipping }), status);
  const changed = await delivery(second.id, packed.version, editedShipping);
  t.mock.timers.tick(1000);
  await request(route + '/dispatch', json('POST', { expectedVersion: changed.version,
    boxIds: [second.id, shared.id, first.id], orderItemIds: [] }));

  const expectedDefault = { recipient: originalAddress.name, phone: originalAddress.tel1, baseAddress: originalAddress.baseAddress,
    detailedAddress: originalAddress.detailedAddress, postalCode: originalAddress.zipCode, memo: '기존 배송 메모' };
  const view = await management({ workDate });
  assert.deepEqual((await management({ workDate: otherDate })).dispatchBoxes, []);
  const registered = new Map(view.dispatchBoxes.map(box => [box.packingBoxId, box]));
  assert.equal(registered.size, 3);
  assert.deepEqual(registered.get(shared.id).items.sort((a, b) => a.orderItemId - b.orderItemId),
    combined.map(member).sort((a, b) => a.orderItemId - b.orderItemId));
  assert.deepEqual(registered.get(shared.id).shipping, expectedDefault);
  assert.deepEqual(registered.get(first.id).items, [member(split)]);
  assert.deepEqual(registered.get(first.id).shipping, expectedDefault);
  assert.deepEqual(registered.get(second.id).items, [member(split)]);
  assert.deepEqual(registered.get(second.id).shipping, editedShipping);
  assert.equal(registered.get(second.id).hasDeliveryOverride, true);

  const remaining = view.orders.find(order => order.productOrderId === split.productOrderId);
  assert.deepEqual([remaining.registeredQuantity, remaining.quantity], [2, 2]);
  const current = await request(packingRoute);
  assert.deepEqual(current.boxes.map(box => box.id), [active.id]);
  const remainingPacking = current.orders.find(order => order.id === remaining.id);
  assert.deepEqual([remainingPacking.allocatedQuantity, remainingPacking.availableQuantity], [1, 1]);
  await delivery(second.id, current.version, { phone: '010-0000-0009' }, 404);
  const revised = await delivery(active.id, current.version, { phone: '010-0000-0009' });
  assert.equal(revised.boxes[0].shipping.phone, '010-0000-0009');

  const refreshedAddress = { ...originalAddress, baseAddress: '서울 중구 바뀐길 9' };
  orders = [...combined, naverOrder(8, 4, { address: refreshedAddress, memo: '새 배송 메모' })];
  t.mock.timers.tick(1000);
  await collect(workDate);
  const reloaded = await management({ workDate });
  assert.deepEqual(reloaded.dispatchBoxes, view.dispatchBoxes);
  assert.equal(reloaded.orders.find(order => order.productOrderId === split.productOrderId).shipping.baseAddress, refreshedAddress.baseAddress);
});

test('수동 취소와 해제가 출고보드·로젠에 반영되고 네이버의 취소·보류 이력은 유지된다', async t => {
  const single = naverOrder(21, 1, { address: { ...originalAddress, name: '가상 단독' } });
  const combined = [naverOrder(22), naverOrder(23)];
  const safe = naverOrder(24, 1, { address: { ...originalAddress, name: '가상 정상' } });
  const products = [single, ...combined, safe];
  let channelChecks = 0;
  const { db, request, fetchRoute, collect, management } = await setup(t, {
    listNewOrders: async () => ({ orders: products }),
    queryProductOrders: async ids => {
      channelChecks++;
      assert.deepEqual(ids.slice().sort(), products.map(product => product.productOrderId).sort());
      return products.map(product => ({ productOrderId: product.productOrderId, orderId: product.orderId,
        status: product === single ? 'CANCELED' : 'PAYED', remainQuantity: product === single ? 0 : 1,
        claimStatus: product === single ? 'CANCEL_DONE' : product === combined[0] ? 'CANCEL_REQUEST' : '' }));
    },
  });
  await collect(workDate);
  await request(route + '/coupang', coupangFile(workDate));
  const initial = await request(packingRoute);
  const id = product => initial.orders.find(order => order.productOrderId === product.productOrderId).id;
  const coupang = initial.orders.find(order => order.provider === 'coupang');
  const managed = async product => (await management({ workDate })).orders.find(order => order.id === (product.id ?? id(product)));
  const toggle = (order, canceled, status) => request(`${route}/orders/${order.id}/cancellation`,
    json('PATCH', { expected: order.reviewVersion, canceled }), status);
  const packed = await request(packingRoute, json('PATCH', { expectedVersion: initial.version, removeBoxIds: [],
    boxes: [{ items: combined.map(product => ({ orderItemId: id(product), quantity: 1 })) }] }));
  const { date } = await request(route + '/dispatch', json('POST', { expectedVersion: packed.version,
    boxIds: [packed.boxes[0].id], orderItemIds: [id(single), id(safe), coupang.id] }));
  const board = () => request('/api/shipping/board?date=' + date);
  const shippedNames = async () => {
    const response = await fetchRoute('/api/shipping/logen-export?date=' + date);
    assert.equal(response.status, 200);
    const book = XLSX.read(Buffer.from(await response.arrayBuffer()), { type: 'buffer' });
    const [, ...rows] = XLSX.utils.sheet_to_json(book.Sheets.rus00, { header: 1, raw: true });
    return rows.map(row => row[0]).sort();
  };
  const snapshot = () => ['order_dispatch_boxes', 'order_dispatch_items', 'order_intake_snapshots']
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all());
  const before = snapshot();
  assert.equal((await board()).registered.boxCount, 4);
  assert.deepEqual(await shippedNames(), ['Oliver', originalAddress.name, '가상 단독', '가상 정상']);

  const priorSingle = await managed(single);
  assert.equal(priorSingle.canManuallyCancel, true);
  const canceledSingle = (await toggle(priorSingle, true)).order;
  assert.equal(canceledSingle.manuallyCanceled, true);
  await toggle(priorSingle, false, 409);
  const canceledShared = (await toggle(await managed(combined[0]), true)).order;
  assert.equal(canceledShared.manuallyCanceled, true);
  assert.equal((await managed(combined[1])).manuallyCanceled, false);
  const states = data => Object.fromEntries(data.registered.groups.flatMap(group => group.shipments)
    .map(row => [row.recipient, row.dispatchState]));
  const after = await board();
  assert.deepEqual([after.registered.totalBoxCount, after.registered.boxCount, after.registered.canceledBoxCount, after.registered.heldBoxCount], [4, 2, 1, 1]);
  assert.deepEqual(states(after), { [originalAddress.name]: 'hold', '가상 단독': 'canceled', '가상 정상': 'ready', Oliver: 'ready' });
  assert.deepEqual(await shippedNames(), ['Oliver', '가상 정상']);

  const restored = (await toggle(canceledSingle, false)).order;
  assert.equal(restored.manuallyCanceled, false);
  assert.equal(states(await board())['가상 단독'], 'ready');
  assert.deepEqual(await shippedNames(), ['Oliver', '가상 단독', '가상 정상']);
  await toggle(restored, true);
  assert.equal(channelChecks, 0);

  await request('/api/shipping/cancellations/check', json('POST', { date }));
  assert.equal(channelChecks, 1);
  for (const product of [single, combined[0]]) {
    assert.equal((await toggle(await managed(product), false)).order.manuallyCanceled, false);
  }
  assert.deepEqual(states(await board()), states(after));
  assert.deepEqual(await shippedNames(), ['Oliver', '가상 정상']);

  const { order: canceledCoupang } = await toggle(await managed(coupang), true);
  assert.equal(states(await board()).Oliver, 'canceled');
  assert.deepEqual(await shippedNames(), ['가상 정상']);
  await toggle(canceledCoupang, false);
  assert.equal(states(await board()).Oliver, 'ready');
  assert.equal(channelChecks, 1);
  assert.deepEqual(snapshot(), before);
});

test('출고 전 수동 취소는 등록을 막고 취소 해제는 기존 보류를 유지한다', async t => {
  const product = naverOrder(25);
  const { request, collect, management } = await setup(t, { listNewOrders: async () => ({ orders: [product] }) });
  await collect(workDate);
  const [order] = (await management({ workDate })).orders;
  const orderPath = `${route}/orders/${order.id}`;
  await request(orderPath + '/delivery', json('PATCH', { expected: order.reviewVersion, dispatchHeld: true }));
  const [held] = (await management({ workDate })).orders;
  const toggle = (current, canceled) => request(orderPath + '/cancellation',
    json('PATCH', { expected: current.reviewVersion, canceled }));
  const { order: canceled } = await toggle(held, true);
  assert.equal(canceled.manuallyCanceled, true);
  const { order: restored } = await toggle(canceled, false);
  assert.equal(restored.manuallyCanceled, false);
  assert.equal(restored.dispatchHeld, true);
  const dispatch = async status => {
    const packing = await request(packingRoute);
    return request(route + '/dispatch', json('POST', { expectedVersion: packing.version, boxIds: [], orderItemIds: [order.id] }), status);
  };
  await dispatch(409);

  await request(orderPath + '/delivery', json('PATCH', { expected: restored.reviewVersion, dispatchHeld: false }));
  const [active] = (await management({ workDate })).orders;
  const { order: suspended } = await toggle(active, true);
  await dispatch(409);
  await toggle(suspended, false);
  assert.equal((await dispatch()).registeredQuantity, 1);
});

test('주문 삭제는 합배송을 풀고 목록에서 숨기며 출고에 사용한 원본과 기록을 보존한다', async t => {
  const [removed, sibling, unaffected] = [61, 62, 63].map(suffix => naverOrder(suffix));
  const done = naverOrder(64, 1, { address: { ...originalAddress, name: '가상 등록 완료' } });
  let orders = [removed, sibling, unaffected, done];
  const { db, request, collect, management, fetchRoute } = await setup(t, { listNewOrders: async () => ({ orders }) });
  await collect(workDate);
  const initial = await request(packingRoute);
  const item = product => initial.orders.find(order => order.productOrderId === product.productOrderId);
  const member = product => ({ orderItemId: item(product).id, quantity: 1 });
  const packed = await request(packingRoute, json('PATCH', { expectedVersion: initial.version, removeBoxIds: [], boxes: [
    { items: [removed, sibling].map(member) }, { items: [member(unaffected)] },
  ] }));
  const shipment = await request(route + '/dispatch', json('POST', { expectedVersion: packed.version,
    boxIds: [], orderItemIds: [item(done).id] }));
  const packing = await request(packingRoute);
  const orderPath = value => `${route}/orders/${value.id}`;
  const saved = async product => (await management({ workDate })).orders.find(order => order.id === item(product).id);
  const remove = (value, status) => request(orderPath(value), json('DELETE', { expected: value.reviewVersion }), status);
  const board = () => request('/api/shipping/board?date=' + shipment.date);
  const logen = async () => {
    const response = await fetchRoute('/api/shipping/logen-export?date=' + shipment.date);
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  };

  const old = await saved(removed);
  await request(orderPath(old) + '/delivery', json('PATCH', { expected: old.reviewVersion, shipping: { memo: '가상 검수' } }));
  await remove(old, 409);
  const beforeDelete = await request(packingRoute);
  assert.deepEqual(beforeDelete.boxes.map(box => box.id), packing.boxes.map(box => box.id));
  const history = orderId => db.prepare('SELECT * FROM order_intake_snapshots WHERE item_id = ? ORDER BY id').all(orderId);
  const reviews = () => db.prepare('SELECT * FROM order_intake_reviews WHERE item_id = ? ORDER BY id').all(old.id);
  const savedReviews = reviews();
  const original = history(old.id), registeredSource = history(item(done).id);
  const dispatchRecords = () => ['order_dispatch_boxes', 'order_dispatch_items']
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all());
  const shipped = dispatchRecords(), originalBoard = (await board()).registered, originalLogen = await logen();
  assert.equal(originalBoard.boxCount, 1);
  assert.equal(originalBoard.boxes[0].canRevertDispatch, true);

  assert.deepEqual(await remove(await saved(removed)), { deleted: true, releasedBoxCount: 1 });
  const remaining = await request(packingRoute);
  assert.notEqual(remaining.version, beforeDelete.version);
  assert.deepEqual(remaining.boxes.map(box => box.id), [packed.boxes[1].id]);
  assert.equal(remaining.orders.find(order => order.id === item(sibling).id).availableQuantity, 1);
  assert.ok(!remaining.orders.some(order => order.id === old.id));
  await request(route + '/dispatch', json('POST', { expectedVersion: beforeDelete.version,
    boxIds: [], orderItemIds: [item(sibling).id] }), 409);

  assert.deepEqual(await remove(await saved(done)), { deleted: true, releasedBoxCount: 0 });
  for (const filters of [{}, { workDate }, { recipient: originalAddress.name }, { orderNumber: removed.productOrderId },
    { orderNumber: done.orderId }]) {
    const view = await management(filters);
    assert.ok(view.orders.every(order => order.id !== item(done).id && order.id !== old.id));
  }
  assert.ok((await request(route)).orders.every(order => order.id !== old.id));
  orders = [{ ...removed, productName: '다시 받은 가상 주문' }, sibling, unaffected, done];
  await collect(otherDate);
  assert.deepEqual((await management({ orderNumber: removed.productOrderId })).orders, []);
  assert.deepEqual((await management({ orderNumber: done.productOrderId })).orders, []);
  const findDeleted = db.prepare('SELECT id, is_deleted FROM order_intake_items WHERE product_order_id = ?');
  assert.deepEqual(findDeleted.all(removed.productOrderId).map(row => [row.id, row.is_deleted]), [[old.id, 1]]);
  assert.deepEqual(findDeleted.all(done.productOrderId).map(row => [row.id, row.is_deleted]), [[item(done).id, 1]]);
  assert.deepEqual(history(old.id).slice(0, original.length), original);
  assert.deepEqual(history(item(done).id).slice(0, registeredSource.length), registeredSource);
  assert.deepEqual(reviews().slice(0, savedReviews.length), savedReviews);
  assert.deepEqual(dispatchRecords(), shipped);
  assert.deepEqual((await board()).registered, {
    ...originalBoard,
    boxes: originalBoard.boxes.map(box => ({ ...box, canRevertDispatch: false })),
    groups: originalBoard.groups.map(group => ({ ...group,
      shipments: group.shipments.map(box => ({ ...box, canRevertDispatch: false })),
    })),
  });
  await request(route + '/dispatch/revert', json('POST', { boxId: shipment.dispatchBoxes[0].id }), 409);
  assert.ok((await logen()).equals(originalLogen));
});
