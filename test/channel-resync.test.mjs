import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as XLSX from 'xlsx';
import { createApp } from '../server.mjs';
import { encryptedTestDatabase } from './fixtures/encrypted-test-db.mjs';
import { setupCode, staffRequest } from './fixtures/staff-request.mjs';
import { store, date } from './fixtures/channel-coupang.mjs';
import { recheckChannelPacking } from '../lib/channels/collection.mjs';
import { checkChannelBox } from '../lib/channels/routes.mjs';
import { setDispatchCompletion } from '../lib/dispatch-completion.mjs';

const intake = '/api/order-intake';
const dateFrom = date + 'T02:00:00Z';
async function start(t, prepare, extraAccounts = []) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(dateFrom) });
  const { client, sheets } = store();
  prepare?.(sheets);
  const storage = encryptedTestDatabase(), adminSetupToken = setupCode();
  const app = createApp({ ...storage, adminSetupToken, publicOrigin: '', apiKey: '', client: null, discordConfig: null,
    naver: {}, channelAccounts: [{ provider: 'coupang', store: 'default', client, canConfirm: true }, ...extraAccounts] });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); app.locals.db.close(); storage.dispose(); });
  const staff = await staffRequest('http://127.0.0.1:' + server.address().port, adminSetupToken);
  const request = async (route, data, method = 'POST', status = 200) => {
    const res = await staff(route, data && { method, headers: { 'Content-Type':'application/json' }, body: JSON.stringify(data) });
    if (res.status !== status) assert.fail(route + ' ' + res.status + ' ' + await res.text());
    return res.headers.get('Content-Type').includes('application/json') ? res.json() : Buffer.from(await res.arrayBuffer());
  };
  const collect = async (confirm = false) => {
    t.mock.timers.tick(1000);
    const { results: [result] } = await request(intake + '/collections',
      { accountIds: ['coupang:default'], lookbackDays: 7, requestId: randomUUID(), confirm });
    assert.equal(result.error, undefined, JSON.stringify(result));
    return result;
  };
  const orders = async () => (await request(intake + '?view=management')).orders;
  const dispatch = async () => {
    t.mock.timers.tick(1000);
    const plan = await request(intake + '/packing');
    const input = { expectedVersion: plan.version, boxIds: [], orderItemIds: plan.orders.map(row => row.id) };
    return request(intake + '/dispatch', input);
  };
  const board = () => request('/api/shipping/board?date=' + date);
  const labels = async () => {
    const sheet = XLSX.read(await request('/api/shipping/logen-export?date=' + date)).Sheets.rus00;
    return XLSX.utils.sheet_to_json(sheet, { header: 1 }).slice(1);
  };
  return { sheets, account: client, collect, request, staff, orders, dispatch, board, labels, db: app.locals.db };
}

async function setup(t, prepare, extraAccounts) {
  const state = await start(t, prepare, extraAccounts);
  assert.equal((await state.collect(true)).confirmed, 2);
  return state;
}

async function legacyOrders(t) {
  const state = await start(t);
  const { staff, sheets } = state;
  const book = XLSX.utils.book_new();
  const rows = [['주문번호', '묶음배송번호', '옵션ID', '등록상품명', '등록옵션명', '구매수(수량)',
    '수취인이름', '수취인전화번호', '수취인주소', '우편번호', '운송장번호', '출고일(발송일)']];
  sheets.push({ ...sheets[0], orderId: 1003, orderItems: [{ ...sheets[0].orderItems[0] }] });
  for (const sheet of sheets) {
    const [item] = sheet.orderItems;
    const receiver = { name: '가상 고객 ' + sheet.orderId, safeNumber: '0502-1234-5678',
      addr1: '서울 강남구 가상로 100', addr2: sheet.orderId + '호 (주) 가상 상사', postCode: '01234' };
    Object.assign(sheet, { status: 'INSTRUCT', shipmentBoxId: sheet.orderId + 10, receiver });
    item.sellerProductItemName = '';
    rows.push([sheet.orderId, sheet.shipmentBoxId, item.vendorItemId, ' ' + item.sellerProductName, null, '1',
      receiver.name, receiver.safeNumber, receiver.addr1 + '  ' + receiver.addr2.replace('가상 상사', '가상   상사'), receiver.postCode, '', '']);
  }
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), '주문');
  const upload = new FormData();
  upload.append('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), '가상 주문.xlsx');
  const response = await staff(intake + '/coupang', { method: 'POST', body: upload });
  assert.equal(response.status, 200, await response.text());
  return state;
}

test('엑셀 선등록 후 목록에서 빠진 미완료 상자만 대조하고 같은 주소·수량이 확인되면 보류를 해제한다', async t => {
  const { sheets, account, orders, dispatch, collect, board, labels, db } = await legacyOrders(t);
  const { dispatchBoxes } = await dispatch();
  assert.equal(dispatchBoxes.length, 3);
  assert.deepEqual((await orders()).map(row => row.sourceMethod), ['file', 'file', 'file']);
  const completed = dispatchBoxes[2].id;
  setDispatchCompletion(db, { boxIds: [completed], completed: true }, {
    readTracking: () => new Map([[completed, { number: '45680000003' }]]),
  });
  const lookup = t.mock.method(account, 'getOrderDetails');
  sheets.pop();
  const missing = sheets.shift();
  sheets[0].status = 'CANCELED';
  sheets[0].orderItems[0].cancelCount = 1;
  const result = await collect();
  assert.equal(result.failed, 1);
  assert.deepEqual(lookup.mock.calls[0].arguments[0].map(row => row.orderId).sort(), ['1001', '1002']);
  const held = await board();
  assert.equal(held.fulfillment.canceledBoxCount, 1);
  assert.equal(held.fulfillment.heldBoxCount, 1);
  assert.equal(held.logenExportableCount, 0);
  sheets.push(missing);
  assert.equal((await collect()).failed, 0);
  assert.deepEqual((await labels()).map(row => row[3]), ['서울 강남구 가상로 100  1001호 (주) 가상   상사']);
  const original = missing.receiver.addr2;
  missing.receiver.addr2 = original.replace('1001호', '1002호');
  await collect();
  assert.equal((await board()).logenExportableCount, 0);
  missing.receiver.addr2 = original;
  await collect();
  assert.equal((await labels()).length, 1);
  assert.equal((await orders()).length, 3);
});

test('쿠팡 송장 확인에서 엑셀 주소의 연속 공백과 메모 차이만 허용하고 숫자 사이의 공백은 구분한다', async t => {
  const { staff, sheets, request, dispatch } = await legacyOrders(t);
  await dispatch();
  const exported = XLSX.read(await request('/api/shipping/logen-export?date=' + date)).Sheets.rus00;
  const [headers, ...boxes] = XLSX.utils.sheet_to_json(exported, { header: 1 });
  const box = boxes.find(row => row[0] === sheets[0].receiver.name);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'],
    ['45680000001', box[headers.indexOf('주문번호')], 1, '', 1, '16:00:00', box[0], box[2], box[3]],
  ]), '주문');
  const upload = new FormData();
  upload.append('courierFiles', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), '로젠 출력완료.xlsx');
  upload.append('sourceDate', date);
  upload.append('deliveryCompanyCode', 'KGB');
  const response = await staff('/api/invoices/import', { method: 'POST', body: upload });
  assert.equal(response.status, 201);
  const { run } = await response.json();
  const check = async () => (await request('/api/invoice-groups/' + run.id + '/check', {})).units.find(u => u.orderId === '1001');
  sheets[0].parcelPrintMessage = '경비실에 맡겨 주세요';
  assert.equal((await check()).state, 'unregistered');
  sheets[0].receiver.addr2 = '10 01호 (주) 가상 상사';
  assert.match((await check()).reason, /배송지 변경/);
  sheets[0].receiver.addr2 = '1001호 (주)  가상 상사';
  assert.equal((await check()).state, 'unregistered');
});

test('쿠팡 담당자는 접근할 수 없는 네이버 통합 계정의 기존 등록 확인 경로도 사용할 수 없다', async t => {
  const { request } = await setup(t, null, [{ provider: 'naver', store: 'default', client: {}, staffIds: ['99'] }]);
  assert.deepEqual((await request('/api/sales-channels')).accounts.map(a => a.provider), ['coupang']);
  await request('/api/invoices/check-date', { date }, 'POST', 403);
  await request('/api/invoices/1/check', { includeCarryover: true }, 'POST', 403);
});

test('등록 뒤 쿠팡 전량 취소·배송지 변경은 송장이 없어도 보드와 로젠 엑셀에 반영한다', async t => {
  const { dispatch, sheets, collect, board, request, labels } = await setup(t);
  await dispatch();
  assert.equal((await labels()).length, 2);
  sheets[0].orderItems[0].cancelCount = 1;
  sheets[1].receiver.addr1 = '서울 가상구 변경로 2';
  await collect();
  await collect();
  const view = await board();
  assert.equal(view.fulfillment.canceledBoxCount, 1);
  assert.equal(view.fulfillment.heldBoxCount, 1);
  assert.equal(view.logenExportableCount, 0);
  assert.match(view.fulfillment.boxes.find(b => b.dispatchState === 'canceled').dispatchReason, /쿠팡/);
  const held = view.fulfillment.boxes.find(b => b.dispatchState === 'hold');
  assert.match(held.dispatchReason, /배송지/);
  assert.equal(held.canRevertDispatch, true);
  await request('/api/shipping/logen-export?date=' + date, undefined, 'GET', 409);
  await request(intake + '/dispatch/revert', { boxId: held.id });
  await dispatch();
  const rows = await labels();
  assert.equal(rows.length, 1);
  assert.match(rows[0][3], /변경로 2/);
});

test('직원이 고친 상세주소와 새 쿠팡 기본주소를 혼합하지 않고 원본 적용 후 수정을 해제한다', async t => {
  const { collect, orders, sheets, request, db } = await setup(t);
  const lookup = async () => (await orders()).find(o => o.orderId === '1001');
  const old = await lookup();
  const url = intake + '/orders/' + old.id + '/delivery';
  await request(url, { expected: old.reviewVersion, shipping: { detailedAddress: '999호' } }, 'PATCH');
  sheets[0].receiver.addr1 = '서울 가상구 변경로 22';
  await collect();
  const held = await lookup();
  assert.ok(held.dispatchHeld);
  assert.equal(held.shipping.baseAddress, old.shipping.baseAddress);
  assert.equal(held.shipping.detailedAddress, '999호');
  assert.equal(held.channelShipping.baseAddress, sheets[0].receiver.addr1);
  assert.equal(held.channelShipping.detailedAddress, sheets[0].receiver.addr2);
  await request(url, { expected: held.reviewVersion, shipping: held.channelShipping, dispatchHeld: false }, 'PATCH');
  assert.equal(db.prepare('SELECT shipping_override_json FROM order_intake_items WHERE id=?').get(old.id).shipping_override_json, null);
  sheets[0].receiver.addr1 = '서울 가상구 변경로 55';
  await collect();
  assert.equal((await lookup()).shipping.baseAddress, sheets[0].receiver.addr1);
  assert.equal((await lookup()).state, 'pending');
});

test('등록 뒤 직원 수정 배송지와 쿠팡 주소가 충돌하면 되돌린 주문에서 원본을 적용해 다시 출고한다', async t => {
  const { collect, orders, dispatch, sheets, request, board, labels } = await setup(t);
  const lookup = async () => (await orders()).find(o => o.orderId === '1001');
  const old = await lookup(), url = intake + '/orders/' + old.id + '/delivery';
  await request(url, { expected: old.reviewVersion, shipping: { detailedAddress: '999호' } }, 'PATCH');
  await dispatch();
  sheets[0].receiver.addr1 = '서울 가상구 변경로 22';
  await collect();
  const held = (await board()).fulfillment.boxes.find(b => b.dispatchState === 'hold');
  assert.equal((await lookup()).dispatchHeld, false);
  assert.equal(held.canRevertDispatch, true);
  assert.equal((await labels()).length, 1);
  await request(intake + '/dispatch/revert', { boxId: held.id });
  const edit = await lookup();
  assert.ok(edit.dispatchHeld && edit.canEditDelivery);
  await request(url, { expected: edit.reviewVersion, shipping: edit.channelShipping, dispatchHeld: false }, 'PATCH');
  await dispatch();
  const rows = await labels();
  assert.equal(rows.length, 2);
  assert.ok(rows.some(row => row[3].includes('변경로 22') && !row[3].includes('999호')));
});

test('전량 취소 대기로 잔량이 0인 주문은 다음 날도 확인 목록에 남고 확정 취소 후 사라진다', async t => {
  const { collect, orders, sheets } = await setup(t);
  sheets[0].orderItems[0].holdCountForCancel = 1;
  await collect();
  t.mock.timers.tick(86400000);
  const pending = (await orders()).find(o => o.orderId === '1001');
  assert.equal(pending.state, 'hold');
  assert.equal(pending.quantity, 0);
  Object.assign(sheets[0].orderItems[0], { holdCountForCancel: 0, cancelCount: 1 });
  await collect();
  assert.ok(!(await orders()).some(o => o.orderId === '1001'));
});

test('등록된 쿠팡 상자 재조회 누락은 출고 보류하며 정상 재조회하면 해제한다', async t => {
  const { dispatch, sheets, collect, board, labels } = await setup(t);
  await dispatch();
  const first = sheets.shift();
  const missed = await collect();
  assert.equal(missed.failed, 1);
  assert.equal((await board()).fulfillment.heldBoxCount, 1);
  assert.equal((await labels()).length, 1);
  sheets.push(first);
  await collect();
  assert.equal((await board()).fulfillment.heldBoxCount, 0);
  assert.equal((await labels()).length, 2);
});

test('쿠팡 취소 요청 철회 시 원상복귀한 상자만 재개하고 대기 중 바뀐 배송지는 계속 차단한다', async t => {
  const { dispatch, sheets, collect, board, labels } = await setup(t);
  await dispatch();
  const original = sheets[0].receiver.addr1;
  for (const sheet of sheets) sheet.orderItems[0].holdCountForCancel = 1;
  sheets[0].receiver.addr1 = '서울 가상구 변경로 3';
  await collect();
  assert.equal((await board()).fulfillment.heldBoxCount, 2);
  for (const sheet of sheets) sheet.orderItems[0].holdCountForCancel = 0;
  await collect();
  const rows = (await board()).fulfillment.boxes;
  assert.equal(rows.filter(b => b.dispatchState === 'ready').length, 1);
  assert.match(rows.find(b => b.dispatchState === 'hold').dispatchReason, /배송지 변경/);
  assert.equal((await labels()).length, 1);
  sheets[0].receiver.addr1 = original;
  await collect();
  assert.equal((await labels()).length, 2);
});

test('채널 연동 해제 후 쿠팡 API 주문은 기존 수동 출고·완료로 우회하지 않는다', async t => {
  const { dispatch, db, orders } = await setup(t);
  const orderItemIds = (await orders()).map(o => o.id);
  await assert.rejects(recheckChannelPacking(db, { accounts: [], orderItemIds }), /쿠팡 API 연결/);
  const { dispatchBoxes } = await dispatch();
  const req = { body: { boxIds: [dispatchBoxes[0].id], completed: true } };
  await assert.rejects(checkChannelBox(db, req, []), /쿠팡 API 연결/);
});

test('송장 연결 전 쿠팡 합배송 일부 취소는 되돌리면 남은 상품만 다시 출고할 수 있다', async t => {
  const { request, sheets, collect, board, labels, dispatch } = await setup(t, sheets => {
    sheets[0].orderItems.push(...sheets.pop().orderItems);
  });
  const plan = await request(intake + '/packing');
  const items = plan.orders.map(row => ({ orderItemId: row.id, quantity: 1 }));
  const packed = await request(intake + '/packing', { expectedVersion: plan.version, removeBoxIds: [], boxes: [{ items }] }, 'PATCH');
  await request(intake + '/dispatch', { expectedVersion: packed.version, boxIds: packed.boxes.map(b => b.id), orderItemIds: [] });
  sheets[0].orderItems[1].cancelCount = 1;
  await collect();
  const [box] = (await board()).fulfillment.boxes;
  assert.equal(box.dispatchState, 'hold');
  assert.equal(box.canRevertDispatch, true);
  const result = await request(intake + '/dispatch/revert', { boxId: box.id });
  assert.equal(result.restoredQuantity, 1);
  const current = await request(intake + '/packing');
  assert.equal(current.boxes.length, 0);
  assert.equal(current.orders.length, 1);
  await dispatch();
  assert.equal((await labels()).length, 1);
});
