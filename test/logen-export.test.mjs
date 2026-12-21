import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { collectOrderIntake, importCoupangOrders } from '../lib/order-intake.mjs';
import { getOrderPacking, registerOrderDispatch, reviseOrderPacking } from '../lib/order-packing.mjs';
import { listWorkAuditByRequest } from '../lib/work-audit.mjs';
import { createApp } from './fixtures/business-app.mjs';

const headings = ['송화주', '핸드폰', '전화번호', '주소', '선착불', '원상품명', '비고', '우편번호', '수량',
  '택배비', '비고', '가격', '쇼핑몰', '주문번호', '공급처', '체결번호', '맞춤여부', '상담메모'];
const address = { name: '가상 수취인', tel1: '0500-0000-0011', tel2: '010-0000-0012',
  zipCode: '01234', baseAddress: '서울 강남구 가상로 100', detailedAddress: '101호' };
const orderId = '2026112712345000';

function order(item, productName, quantity, { shippingAddress = address, memo = '', price = 8000 } = {}) {
  return { productOrderId: '202611271234500' + item, orderId, productName, quantity,
    sourcePayload: { content: { order: { orderId },
      productOrder: { shippingAddress, shippingMemo: memo, remainQuantity: quantity, remainProductAmount: price } } } };
}

test('동일 SKU의 로젠 품명은 상자별 상품과 실제 쿠팡 표기를 유지한다', async t => {
  const name = '완전밀착 새싹(면100수) D타입 High(13cm)', markedName = '[coupang] ' + name;
  const shared = { ...address, name: '합포장 수취인', baseAddress: address.baseAddress + ' ' + address.detailedAddress, detailedAddress: '', zipCode: '' };
  const separate = { ...address, name: '네이버 수취인' }, unmarked = { ...address, name: '원본에 쿠팡 표기가 섞인 네이버 수취인' };
  const orders = [order(1, name, 1, { shippingAddress: separate }), order(2, name, 2, { shippingAddress: shared }),
    order(3, markedName, 1, { shippingAddress: unmarked })];
  const naver = { listNewOrders: async () => ({ orders }) };
  const client = { responses: { async create(request) {
    return { output_text: JSON.stringify({ items: JSON.parse(request.input).map(({ id, productName }) => ({
      id, cleanedName: productName, needsAttention: false, note: '',
    })) }) };
  } } };
  const app = createApp({ databasePath: ':memory:', naver, apiKey: '', client, discordConfig: null });
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  const db = app.locals.db;
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close(); });

  const file = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(file, XLSX.utils.aoa_to_sheet([
    ['주문번호', '묶음배송번호', '옵션ID', '등록상품명', '구매수(수량)', '수취인이름', '수취인주소', '수취인전화번호', '운송장번호', '출고일(발송일)'],
    ...['쿠팡 수취인 1', '쿠팡 수취인 2', '쿠팡 수취인 3', shared.name].map((recipient, index) =>
      [`100${index}`, `200${index}`, '3000', markedName, 1, recipient, shared.baseAddress, shared.tel1, '', '']),
  ]), '가상 쿠팡');
  await collectOrderIntake(db, { naver, client, model: 'mock-model' });
  await importCoupangOrders(db, { client, model: 'mock-model',
    file: { originalname: '쿠팡.xlsx', buffer: XLSX.write(file, { type: 'buffer', bookType: 'xlsx' }) } });
  const initial = getOrderPacking(db);
  assert.equal(new Set(initial.orders.map(item => item.skuBarcode)).size, 1);
  assert.ok(initial.orders[0].skuBarcode);
  const mixed = initial.orders.filter(item => item.recipient === shared.name);
  assert.deepEqual(mixed.map(item => item.provider).sort(), ['coupang', 'naver']);
  const remaining = initial.orders.filter(item => !mixed.includes(item));
  const packed = reviseOrderPacking(db, { expectedVersion: initial.version, removeBoxIds: [],
    boxes: [{ items: mixed.map(item => ({ orderItemId: item.id, quantity: item.quantity })) }] });
  const { date } = registerOrderDispatch(db, { expectedVersion: packed.version, boxIds: [packed.boxes[0].id], orderItemIds: remaining.map(item => item.id) });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/shipping/logen-export?date=${date}`);
  assert.equal(response.status, 200);
  const workbook = XLSX.read(Buffer.from(await response.arrayBuffer()), { type: 'buffer' });
  const [header, ...rows] = XLSX.utils.sheet_to_json(workbook.Sheets.rus00, { header: 1, raw: true });
  const names = new Map(rows.map(row => [row[0], row[header.indexOf('원상품명')]]));
  assert.equal(names.get(separate.name), name);
  assert.equal(names.get(unmarked.name), name);
  assert.deepEqual([...names].filter(([recipient]) => recipient.startsWith('쿠팡 수취인')).map(([, itemName]) => itemName),
    [markedName, markedName, markedName]);
  assert.deepEqual(names.get(shared.name).split(' + ').sort(), [markedName, name + ' ×2'].sort());
});

test('로젠 다운로드는 rus00 시트 형식으로 확정 상자만 출력하고 작업 상태와 주문 원본을 보존한다', async t => {
  const orders = [order(1, '쿠션', 3, { memo: '문 앞에 놓아 주세요', price: 24000 }),
    order(2, '손수건', 1, { memo: '문 앞에 놓아 주세요', price: 1000 }), order(3, '미등록 커버', 1)];
  const naver = { listNewOrders: async () => ({ orders }) };
  const app = createApp({ databasePath: ':memory:', naver, apiKey: '', client: null, discordConfig: null });
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  const db = app.locals.db;
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close(); });
  const api = 'http://127.0.0.1:' + server.address().port;

  await collectOrderIntake(db, { naver });
  const initial = getOrderPacking(db);
  const [cushion, cloth] = initial.orders.map(line => line.id);
  const planned = reviseOrderPacking(db, { expectedVersion: initial.version, removeBoxIds: [],
    boxes: [{ items: [{ orderItemId: cushion, quantity: 2 }, { orderItemId: cloth, quantity: 1 }] }] });
  const { date } = registerOrderDispatch(db, { expectedVersion: planned.version, boxIds: [planned.boxes[0].id], orderItemIds: [cushion] });

  // Re-collection after dispatch cannot change the address, delivery memo, or price on a past box.
  const original = db.prepare('SELECT * FROM order_intake_snapshots WHERE item_id = ? ORDER BY id').get(cushion);
  const registeredAt = db.prepare('SELECT MAX(registered_at) AS value FROM order_dispatch_boxes').get().value;
  const replacement = order(1, '쿠션', 3, { shippingAddress: { ...address, baseAddress: '다른시 가상로 99' }, memo: '새 배송 요청', price: 30000 });
  db.prepare('INSERT INTO order_intake_snapshots (item_id, source_method, source_json, recorded_at) VALUES (?, ?, ?, ?)')
    .run(cushion, original.source_method, JSON.stringify(replacement.sourcePayload), new Date(Date.parse(registeredAt) + 1000).toISOString());

  const before = db.prepare('SELECT * FROM order_dispatch_boxes ORDER BY id').all();
  const snapshots = db.prepare('SELECT * FROM order_intake_snapshots ORDER BY id').all();
  const url = api + '/api/shipping/logen-export?date=' + date;
  const summary = await fetch(url + '&format=summary');
  assert.equal(summary.status, 200);
  assert.deepEqual(await summary.json(), { date, boxCount: 2, filename: '로젠_업로드_' + date + '.xlsx' });
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /attachment/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const book = XLSX.read(Buffer.from(await response.arrayBuffer()), { type: 'buffer', cellNF: true });
  assert.deepEqual(book.SheetNames, ['rus00']);
  const sheet = book.Sheets.rus00;
  const [header, combined, single] = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true });
  assert.deepEqual(header, headings);
  assert.equal(sheet['!ref'], 'A1:R3');
  assert.ok(Object.entries(sheet).filter(([key]) => !key.startsWith('!')).every(([, cell]) => cell.t === 's' && !cell.f));
  assert.deepEqual(combined.slice(0, 5), [address.name, address.tel2, address.tel1, address.baseAddress + ' ' + address.detailedAddress, '신용']);
  assert.match(combined[5], /쿠션 ×2/);
  assert.match(combined[5], /손수건/);
  assert.deepEqual(combined.slice(6, 13), ['문 앞에 놓아 주세요', '01234', '1', '3800', '', '17000', '베이비스텔라']);
  assert.equal(single[5], '쿠션');
  assert.equal(single[11], '8000');
  for (const row of [combined, single]) {
    assert.match(row[13], /^[0-9]{18}$/);
    assert.deepEqual(row.slice(14), ['rus00', orderId, '0', '']);
  }
  assert.notEqual(combined[13], single[13]);
  assert.deepEqual(db.prepare('SELECT * FROM order_dispatch_boxes ORDER BY id').all(), before);
  assert.deepEqual(db.prepare('SELECT * FROM order_intake_snapshots ORDER BY id').all(), snapshots);

  const empty = await fetch(api + '/api/shipping/logen-export?date=2000-01-01');
  assert.equal(empty.status, 404);
  const invalid = await fetch(api + '/api/shipping/logen-export?date=2026-02-30');
  assert.equal(invalid.status, 400);
  // Clearing both saved and as-of contact under test blocks the entire download, including a valid sibling box.
  db.prepare('UPDATE order_dispatch_boxes SET contact_phone = NULL WHERE id = ?').run(before[0].id);
  db.prepare('UPDATE order_intake_snapshots SET source_json = ? WHERE id = ?')
    .run(JSON.stringify(order(1, '쿠션', 3, { shippingAddress: { ...address, tel1: '', tel2: '' } }).sourcePayload), original.id);
  const blocked = await fetch(url);
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json()).error, /전화번호/);
});

test('같은 날 오전·오후 작업의 로젠 엑셀은 각각 출고 가능한 상자만 담고 날짜 전체 파일도 유지한다', async t => {
  const date = '2026-12-01', morning = date + 'T00:27:00.000Z', afternoon = date + 'T06:02:01.123Z';
  t.mock.timers.enable({ apis: ['Date'], now: new Date(morning) });
  const names = ['오전 정상', '오전 취소', '오후 정상 A', '오후 정상 B'];
  const orders = names.map((name, index) => order(index + 1, name, 1, { shippingAddress: { ...address, name } }));
  const canceledId = orders[1].productOrderId;
  const naver = {
    listNewOrders: async () => ({ orders }),
    queryProductOrders: async ids => ids.map(productOrderId => productOrderId === canceledId
      ? { productOrderId, orderId, status: 'CANCELED', claimStatus: 'CANCEL_DONE', remainQuantity: 0 }
      : { productOrderId, orderId, status: 'PAYED', remainQuantity: 1 }),
  };
  const app = createApp({ databasePath: ':memory:', naver, apiKey: '', client: null, discordConfig: null });
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  const db = app.locals.db;
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close(); });
  const shipping = 'http://127.0.0.1:' + server.address().port + '/api/shipping/';

  await collectOrderIntake(db, { naver });
  function register(selected) {
    const packing = getOrderPacking(db), ids = new Set(selected.map(item => item.productOrderId));
    registerOrderDispatch(db, { expectedVersion: packing.version, boxIds: [],
      orderItemIds: packing.orders.filter(item => ids.has(item.productOrderId)).map(item => item.id) });
  }
  register(orders.slice(0, 2));
  t.mock.timers.setTime(Date.parse(afternoon));
  register(orders.slice(2));
  const check = await fetch(shipping + 'cancellations/check', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date }),
  });
  assert.equal(check.status, 200);
  const { board } = await check.json();
  assert.deepEqual(board.dispatchJobs, [{ registeredAt: afternoon, boxCount: 2 }, { registeredAt: morning, boxCount: 2 }]);
  assert.equal(board.registered.canceledBoxCount, 1);

  const url = shipping + 'logen-export?date=' + date;
  const references = new Map();
  for (const [registeredAt, expected, suffix] of [
    [morning, [names[0]], '_092700-000'],
    [afternoon, names.slice(2), '_150201-123'],
    [null, [names[0], ...names.slice(2)], ''],
  ]) {
    const exportUrl = registeredAt ? url + '&registeredAt=' + encodeURIComponent(registeredAt) : url;
    const filename = '로젠_업로드_' + date + suffix + '.xlsx';
    const summary = await fetch(exportUrl + '&format=summary');
    assert.equal(summary.status, 200);
    assert.deepEqual(await summary.json(), { date, boxCount: expected.length, filename });
    const response = await fetch(exportUrl);
    assert.equal(response.status, 200);
    assert.equal(decodeURIComponent(response.headers.get('content-disposition').split("filename*=UTF-8''")[1]), filename);
    const workbook = XLSX.read(Buffer.from(await response.arrayBuffer()), { type: 'buffer' });
    const [header, ...rows] = XLSX.utils.sheet_to_json(workbook.Sheets.rus00, { header: 1, raw: true });
    assert.deepEqual(header, headings);
    assert.deepEqual(rows.map(row => row[0]).sort(), expected);
    const [event] = listWorkAuditByRequest(db, response.headers.get('x-request-id'));
    assert.equal(event.details.registeredAt ?? null, registeredAt);
    assert.deepEqual(event.targets.map(target => target.productOrderId).sort(),
      orders.filter(item => expected.includes(item.sourcePayload.content.productOrder.shippingAddress.name))
        .map(item => item.productOrderId).sort());
    for (const row of rows) {
      if (registeredAt) references.set(row[0], row[13]);
      else assert.equal(row[13], references.get(row[0]), '같은 상자는 전체 파일에서도 같은 주문번호를 사용합니다.');
    }
  }

  for (const invalid of ['bad', '2026-12-02T00:27:00.000Z', date + 'T00:27:00.001Z']) {
    const response = await fetch(url + '&registeredAt=' + encodeURIComponent(invalid));
    assert.equal(response.status, 400);
    const [event] = listWorkAuditByRequest(db, response.headers.get('x-request-id'));
    assert.deepEqual(event.targets, []);
  }
});
