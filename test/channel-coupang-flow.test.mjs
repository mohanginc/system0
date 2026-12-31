import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as XLSX from 'xlsx';
import { store, labels, date } from './fixtures/channel-coupang.mjs';
import { createApp } from '../server.mjs';
import { orderStatusHistory } from '../lib/order-status-history.mjs';
import { salesSettlement } from '../lib/settlement.mjs';
import { encryptedTestDatabase } from './fixtures/encrypted-test-db.mjs';
import { setupCode, staffRequest } from './fixtures/staff-request.mjs';

async function setup(t, client) {
  const adminSetupToken = setupCode();
  const storage = process.env.SYSTEM0_TEST_ENCRYPTED === '1' ? encryptedTestDatabase() : { databasePath: ':memory:' };
  const app = createApp({ ...storage, adminSetupToken, publicOrigin: '', naver: {}, apiKey: '', client: null,
    discordConfig: null, model: 'local-mock',
    channelAccounts: [{ provider: 'coupang', store: 'default', label: '쿠팡', client, canConfirm: true, canDispatch: true, nightly: true }] });
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); app.locals.db.close(); storage.dispose?.(); });
  const request = await staffRequest('http://127.0.0.1:' + server.address().port, adminSetupToken);
  const read = async (route, payload, errorStatus, method = 'POST') => {
    const options = payload instanceof FormData ? { method: 'POST', body: payload }
      : payload ? { method, body: JSON.stringify(payload), headers: { 'Content-Type': 'application/json' } } : {};
    const response = await request(route, options);
    if (errorStatus) {
      assert.equal(response.status, errorStatus, route);
      return response.json();
    }
    if (!response.ok) assert.fail(route + ' ' + response.status + ' ' + await response.text());
    if (route.includes('/logen-export')) {
      const book = XLSX.read(Buffer.from(await response.arrayBuffer()), { type: 'buffer' });
      return XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1, raw: true });
    }
    return response.json();
  };
  return Object.assign(read, { nightly: app.locals.runNaverDispatchSchedule, db: app.locals.db });
}

async function prepare(t, options) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T02:00:00Z') });
  const { client, acknowledged, sent, sheets } = store(options);
  const read = await setup(t, client);
  await read('/api/order-intake/collections', {
    accountIds: ['coupang:default'], lookbackDays: 7, confirm: true, requestId: randomUUID(),
  });
  assert.deepEqual(acknowledged.sort(), [1001, 1002]);
  const packing = await read('/api/order-intake/packing');
  assert.equal(packing.orders.length, 2);
  const result = await read('/api/order-intake/dispatch', {
    expectedVersion: packing.version, boxIds: [], orderItemIds: packing.orders.map(order => order.id),
  });
  assert.equal(result.dispatchBoxes.length, 2);
  const [headers, ...boxes] = await read('/api/shipping/logen-export?date=' + date);
  assert.equal(boxes.length, 2);
  const invoice = await read('/api/invoices/import', labels(headers, boxes));
  const route = '/api/invoice-groups/' + invoice.run.id;
  const check = await read(route + '/check', {});
  assert.equal(check.units.length, 2);
  assert.ok(check.units.every(unit => unit.eligible && unit.state === 'unregistered'), JSON.stringify(check.units));
  return { read, route, check, sent, sheets };
}

test('쿠팡 API 발주·출고·로젠 매칭 후 선택한 주문만 등록하고 확인된 상자만 이월을 끝낸다', async t => {
  const { read, route, check, sent } = await prepare(t);
  const first = check.units.find(unit => unit.orderId === '1001');
  const selected = await read(route + '/dispatch-preview', { version: check.version, unitIds: [first.id] });
  assert.equal(sent.length, 0);
  const body = { approvalId: selected.approvalId, requestId: randomUUID(), confirmed: true };
  const dispatch = await read(route + '/dispatch', body);
  assert.deepEqual(dispatch.results.map(r => [r.unitId, r.state]), [[first.id, 'registered']]);
  assert.deepEqual(sent.map(row => [row.orderId, row.invoiceNumber]), [[1001, '45680000001']]);
  const after = await read(route + '/check', {});
  assert.equal(after.units.find(unit => unit.id === first.id).state, 'registered');
  assert.equal(after.units.find(unit => unit.id !== first.id).eligible, true);
  t.mock.timers.setTime(Date.parse('2026-12-29T02:00:00Z'));
  const board = await read('/api/shipping/board?date=2026-12-29');
  assert.deepEqual(board.fulfillment.boxes.map(box => [box.carriedOver, box.tracking?.number]), [[true, '45680000002']]);
  assert.equal(sent.length, 1);
});

test('쿠팡 발주서가 사라진 전량 반품은 송장 등록 증거 없이 주문 이력·정산에만 반영하며 다른 상자는 유지한다', async t => {
  let completed = false;
  const { read, route, sent, sheets } = await prepare(t, {
    claimResponse: query => completed && query.get('status') === 'CC' ? Response.json({ code: 200, data: [{
      orderId: 1001, receiptType: 'RETURN', receiptStatus: 'RETURNS_COMPLETED', receiptId: 555,
      returnItems: [{ shipmentBoxId: '110011001100110001', vendorItemId: 2001, purchaseCount: 1, cancelCount: 1 }],
    }] }) : null,
  });
  completed = true;
  sheets.shift();
  const checked = await read(route + '/check', {});
  const closed = checked.units.find(u => u.orderId === '1001');
  assert.equal(closed.state, 'returned');
  assert.match(closed.reason, /전량 반품 완료/);
  assert.equal(checked.units.find(u => u.orderId === '1002').eligible, true);
  await read(route + '/check', {});
  const { entries, channelStatus } = orderStatusHistory(read.db, Number(closed.id));
  assert.equal(channelStatus.label, '반품 완료');
  assert.equal(entries.filter(entry => entry.label === '반품 완료' && entry.source === 'coupang').length, 1);
  assert.equal(salesSettlement(read.db, { startDate: date, endDate: date }).channels.coupang.excludedCount, 1);
  assert.equal(read.db.prepare('SELECT count(*) AS n FROM channel_box_proofs').get().n, 0);
  assert.equal(read.db.prepare('SELECT count(*) AS n FROM order_dispatch_completions WHERE completed_at IS NOT NULL').get().n, 0);
  t.mock.timers.setTime(Date.parse('2026-12-29T02:00:00Z'));
  const board = await read('/api/shipping/board?date=2026-12-29');
  assert.deepEqual(board.fulfillment.boxes.map(box => box.tracking?.number), ['45680000002']);
  assert.equal(sent.length, 0);
});

test('쿠팡 야간 확인은 한국 시간 23:55 한 번만 조회하고 미등록 상자를 이월한다', async t => {
  const { read, route, sent, sheets } = await prepare(t);
  Object.assign(sheets[0], { status: 'DEPARTURE', deliveryCompanyName: '로젠택배', invoiceNumber: '45680000001' });
  t.mock.timers.setTime(Date.parse('2026-12-28T14:54:00Z'));
  assert.equal(await read.nightly(), null);
  t.mock.timers.tick(60000);
  assert.ok(await read.nightly());
  Object.assign(sheets[1], { status: 'DEPARTURE', deliveryCompanyName: '로젠택배', invoiceNumber: '45680000002' });
  assert.equal(await read.nightly(), null);
  assert.deepEqual((await read(route)).units.map(u => u.state).sort(), ['registered', 'unregistered']);
  t.mock.timers.setTime(Date.parse('2026-12-29T02:00:00Z'));
  const board = await read('/api/shipping/board?date=2026-12-29');
  assert.deepEqual(board.fulfillment.boxes.map(box => [box.carriedOver, box.tracking?.number]), [[true, '45680000002']]);
  assert.equal(sent.length, 0);
});

test('쿠팡 등록 확인 후 새 로젠 번호가 들어오면 해당 상자만 다시 확인한다', async t => {
  const { read, route, check, sent } = await prepare(t);
  const [headers, ...boxes] = await read('/api/shipping/logen-export?date=' + date);
  const { approvalId } = await read(route + '/dispatch-preview', { version: check.version, unitIds: check.units.map(u => u.id) });
  const before = await read(route + '/dispatch', { approvalId, requestId: randomUUID(), confirmed: true });
  assert.equal(before.status, 'completed');
  const upload = labels(headers, boxes);
  const book = XLSX.read(Buffer.from(await upload.get('courierFiles').arrayBuffer()));
  book.Sheets[book.SheetNames[0]].A2.v = '45680000009';
  upload.set('courierFiles', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), '로젠 재발행.xlsx');
  const invoice = await read('/api/invoices/import', upload);
  const now = await read('/api/invoice-groups/' + invoice.run.id + '/check', {});
  assert.deepEqual(now.units.map(u => u.state).sort(), ['mismatch', 'registered']);
  const actual = await read('/api/dispatch-completion?date=' + date);
  assert.equal(actual.boxes.filter(b => b.completedAt).length, 1);
  assert.equal(sent.length, 2);
});

test('승인 후 취소와 주소 변경이 발생한 상자는 전송 직전 상세 조회로 제외한다', async t => {
  const { read, route, check, sent, sheets } = await prepare(t);
  const unitIds = check.units.map(unit => unit.id);
  const { approvalId } = await read(route + '/dispatch-preview', { version: check.version, unitIds });
  sheets[0].orderItems[0].cancelCount = 1;
  const before = sheets[1].receiver.addr2;
  sheets[1].receiver.addr2 = '301호';
  const outcome = await read(route + '/dispatch', { approvalId, requestId: randomUUID(), confirmed: true });
  assert.deepEqual(outcome.results.map(row => row.state), ['excluded', 'excluded']);
  assert.equal(sent.length, 0);
  const after = await read(route + '/check', {});
  assert.equal(after.units.find(unit => unit.orderId === '1001').state, 'cancelled');
  assert.match(after.units.find(unit => unit.orderId === '1002').reason, /배송지 변경/);
  assert.equal(after.units.find(unit => unit.orderId === '1002').trackingNumber, '45680000002');
  assert.equal(after.units.some(unit => unit.eligible), false);
  sheets[1].receiver.addr2 = before;
  const resolved = await read(route + '/check', {});
  assert.deepEqual(resolved.units.filter(unit => unit.eligible).map(row => row.orderId), ['1002']);
  const selected = resolved.units.find(unit => unit.eligible);
  const preview = await read(route + '/dispatch-preview', { version: resolved.version, unitIds: [selected.id] });
  assert.equal(preview.summary[0].units, 1);
});

test('전송 직전 WING에서 등록된 동일 송장과 다른 송장을 구분하고 둘 다 덮어쓰지 않는다', async t => {
  const { read, route, check, sent, sheets } = await prepare(t);
  const { approvalId } = await read(route + '/dispatch-preview', { version: check.version, unitIds: check.units.map(u => u.id) });
  for (const sheet of sheets) {
    Object.assign(sheet, { status: 'DEPARTURE', deliveryCompanyName: '로젠택배',
      invoiceNumber: sheet.orderId === 1001 ? '45680000001' : '45680111111' });
  }
  const outcome = await read(route + '/dispatch', { approvalId, requestId: randomUUID(), confirmed: true });
  assert.deepEqual(outcome.results.map(row => row.state).sort(), ['excluded', 'existing']);
  const after = await read(route + '/check', {});
  assert.deepEqual(after.units.map(unit => unit.state).sort(), ['mismatch', 'registered']);
  sheets.find(s => s.orderId === 1002).invoiceNumber = '45680000002';
  t.mock.timers.setTime(Date.parse('2026-12-29T02:00:00Z'));
  const fixed = await read(route + '/check', {});
  assert.ok(fixed.units.every(u => u.state === 'registered'));
  const board = await read('/api/dispatch-completion?date=2026-12-29');
  assert.ok(board.boxes.every(box => box.completedAt));
  assert.equal(sent.length, 0);
});

test('출고중지 조회 누락 시 발송을 멈추고 정상 응답에서 남은 미등록 건만 선택할 수 있다', async t => {
  let failure = false;
  const { read, route, check, sent } = await prepare(t, {
    claimResponse: query => failure && query.get('status') === 'RU' && Response.json({ code: 200 }),
  });
  const { approvalId } = await read(route + '/dispatch-preview', { version: check.version, unitIds: check.units.map(u => u.id) });
  failure = true;
  const outcome = await read(route + '/dispatch', { approvalId, requestId: randomUUID(), confirmed: true });
  assert.deepEqual(outcome.results.map(row => row.state), ['excluded', 'excluded']);
  const during = await read(route + '/check', {});
  assert.ok(during.units.every(unit => unit.state === 'unknown' && !unit.eligible));
  failure = false;
  const after = await read(route + '/check', {});
  assert.equal(after.units.filter(unit => unit.eligible).length, 2);
  assert.equal(sent.length, 0);
});

test('쿠팡 부분 실패는 거절한 행만 재선택할 수 있고 같은 승인 재사용으로 재전송되지 않는다', async t => {
  const { read, route, check, sent } = await prepare(t, {
    invoiceResponse: sheet => sheet.orderId === 1001 && Response.json({ code: 200, data: {
      responseCode: 99, responseList: [{ shipmentBoxId: sheet.shipmentBoxId, succeed: false, resultCode: 'INVALID_STATUS' }],
    } }),
  });
  const { approvalId } = await read(route + '/dispatch-preview', { version: check.version, unitIds: check.units.map(u => u.id) });
  const body = { approvalId, requestId: randomUUID(), confirmed: true };
  const outcome = await read(route + '/dispatch', body);
  assert.equal(outcome.status, 'partial');
  assert.deepEqual(outcome.results.map(row => row.state).sort(), ['failed', 'registered']);
  assert.deepEqual(await read(route + '/dispatch', body), outcome);
  await read(route + '/dispatch', { ...body, requestId: randomUUID() }, 409);
  const after = await read(route + '/check', {});
  assert.deepEqual(after.units.filter(unit => unit.eligible).map(row => row.orderId), ['1001']);
  assert.equal(sent.length, 2);
});

test('송장 등록 타임아웃 후 미확정은 재전송을 금지하고 지연 반영을 상세 조회로만 확정한다', async t => {
  const { read, route, check, sent, sheets } = await prepare(t, {
    invoiceResponse() { throw new DOMException('판매처 응답 시간 초과', 'TimeoutError'); },
  });
  const first = check.units.find(unit => unit.orderId === '1001');
  const { approvalId } = await read(route + '/dispatch-preview', { version: check.version, unitIds: [first.id] });
  const body = { approvalId, requestId: randomUUID(), confirmed: true };
  const outcome = await read(route + '/dispatch', body);
  assert.equal(outcome.status, 'pending');
  const pending = await read(route + '/check', {});
  assert.equal(pending.units.find(unit => unit.id === first.id).eligible, false);
  await read(route + '/dispatch-preview', { version: pending.version, unitIds: [first.id] }, 409);
  const [headers, ...boxes] = await read('/api/shipping/logen-export?date=' + date);
  const repeat = await read('/api/invoices/import', labels(headers, boxes.slice(0,1)), 409);
  assert.match(repeat.error, /재조회/);
  const reconcile = '/api/dispatch-submissions/' + outcome.id + '/reconcile';
  assert.equal((await read(reconcile, {})).status, 'pending');
  Object.assign(sheets[0], { status: 'DEPARTURE', deliveryCompanyName: '로젠택배', invoiceNumber: sent[0].invoiceNumber });
  assert.equal((await read(reconcile, {})).status, 'completed');
  assert.equal((await read(route + '/dispatch', body)).status, 'completed');
  assert.equal(sent.length, 1);
});

test('쿠팡 재수집 배송지 보류는 단순 미등록 확인으로 풀리지 않고 동일 송장 등록·전량 취소로 해소된다', async t => {
  const { read, route, check, sheets, sent } = await prepare(t);
  const first = check.units.find(u => u.orderId === '1001');
  const previous = sheets.map(s => s.receiver.addr2);
  t.mock.timers.tick(1000);
  for (const sheet of sheets) sheet.receiver.addr2 = '301호';
  await read('/api/order-intake/collections', {
    accountIds: ['coupang:default'], lookbackDays: 7, confirm: true, requestId: randomUUID(),
  });
  const states = () => read.db.prepare('SELECT order_item_id,dispatch_state,reason FROM order_dispatch_cancellations').all();
  assert.equal(states().filter(r => r.reason.startsWith('쿠팡 수집 · ')).length, 2);
  sheets.forEach((sheet, i) => { sheet.receiver.addr2 = previous[i]; });
  assert.ok((await read(route + '/check', {})).units.every(u => !u.eligible));
  assert.equal(states().filter(r => r.reason.startsWith('쿠팡 수집 · ')).length, 2);
  Object.assign(sheets[0], { status: 'DEPARTURE', deliveryCompanyName: '로젠택배', invoiceNumber: first.trackingNumber });
  sheets[1].orderItems[0].cancelCount = 1;
  const after = await read(route + '/check', {});
  assert.equal(after.units.find(u => u.id === first.id).state, 'registered');
  assert.equal(after.units.find(u => u.id !== first.id).state, 'cancelled');
  assert.deepEqual(states().map(r => r.dispatch_state), ['canceled']);
  assert.match(read.db.prepare("SELECT reason FROM channel_events WHERE state='registered' AND item_id=? ORDER BY id DESC LIMIT 1")
    .get(Number(first.id)).reason, /수집 보류 해제/);
  const board = await read('/api/dispatch-completion?date=' + date);
  assert.equal(board.boxes.filter(b => b.completedAt).length, 1);
  assert.equal(sent.length, 0);
});

test('쿠팡 기존 수동 보류와 전량취소는 동일 송장이 뒤늦게 조회되어도 복원하지 않는다', async t => {
  const { read, route, check, sheets } = await prepare(t);
  const now = new Date().toISOString();
  for (const u of check.units) {
    const manual = u.orderId === '1001';
    read.db.prepare(`INSERT OR REPLACE INTO order_dispatch_cancellations
      (dispatch_box_id,order_item_id,dispatch_state,reason,checked_at,query_started_at,evidence_changed_at)
      VALUES (?,?,?,?,?,?,?)`).run(u.boxIds[0], Number(u.id), manual ? 'hold' : 'canceled',
        manual ? '담당자 확인 보류' : '쿠팡 API · 쿠팡 취소 완료', now, now, now);
    Object.assign(sheets.find(s => String(s.orderId) === u.orderId),
      { status: 'DEPARTURE', deliveryCompanyName: '로젠택배', invoiceNumber: u.trackingNumber });
  }
  await read(route + '/check', {});
  const remaining = read.db.prepare('SELECT reason FROM order_dispatch_cancellations ORDER BY dispatch_state').all();
  assert.deepEqual(remaining.map(r => r.reason), ['쿠팡 API · 쿠팡 취소 완료', '담당자 확인 보류']);
  const board = await read('/api/dispatch-completion?date=' + date);
  assert.equal(board.boxes.filter(b => b.completedAt).length, 0);
});

test('출고 당시 주소 원본이 없는 쿠팡 주문만 보류하고 원본 확인 후 재조회로 다시 선택한다', async t => {
  const { read, route, check } = await prepare(t);
  const [first, second] = check.units;
  // 직원이 입력한 주소만 남고 판매처 원본이 확인되지 않는 경우를 재현한다.
  const original = read.db.prepare('SELECT id,source_method FROM order_intake_snapshots WHERE item_id=?').all(Number(first.id));
  read.db.prepare("UPDATE order_intake_snapshots SET source_method='manual' WHERE item_id=?").run(Number(first.id));
  const held = await read(route + '/check', {});
  assert.match(held.units.find(u => u.id === first.id).reason, /배송지 원본/);
  assert.deepEqual(held.units.filter(u => u.eligible).map(u => u.id), [second.id]);
  const restore = read.db.prepare('UPDATE order_intake_snapshots SET source_method=? WHERE id=?');
  for (const row of original) restore.run(row.source_method, row.id);
  assert.equal((await read(route + '/check', {})).units.filter(u => u.eligible).length, 2);
});

async function preparePacking(t, { split = true, combined = false, sameGroup = false, invoiceResponse } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T02:00:00Z') });
  const { client, sent, sheets } = store({ invoiceResponse });
  sheets[1].orderId = sheets[0].orderId;
  if (split) Object.assign(sheets[0].orderItems[0], { shippingCount: 2, orderPrice: 20000 });
  if (combined) Object.assign(sheets[1].orderItems[0], { shippingCount: 2, orderPrice: 20000, sellerProductName: '가상 커버' });
  if (sameGroup) sheets[0].orderItems.push(...sheets[1].orderItems);
  if (!combined || sameGroup) sheets.splice(1);
  const read = await setup(t, client);
  await read('/api/order-intake/collections', { accountIds: ['coupang:default'], lookbackDays: 7, confirm: true, requestId: randomUUID() });
  const plan = await read('/api/order-intake/packing');
  const [main, cover] = plan.orders.toSorted((a,b) => a.id - b.id);
  const mainItem = { orderItemId: main.id, quantity: 1 };
  const packing = split ? [{ items: [mainItem] }, { items: [mainItem] }] : [{ items: [mainItem] }];
  if (combined) packing.at(-1).items.push({ orderItemId: cover.id, quantity: 2 });
  const packed = await read('/api/order-intake/packing', { expectedVersion: plan.version, removeBoxIds: [],
    boxes: packing }, undefined, 'PATCH');
  await read('/api/order-intake/dispatch', { expectedVersion: packed.version, boxIds: packed.boxes.map(b => b.id), orderItemIds: [] });
  const [headers, ...boxes] = await read('/api/shipping/logen-export?date=' + date);
  const data = labels(headers, boxes);
  const book = XLSX.read(Buffer.from(await data.get('courierFiles').arrayBuffer()));
  const sheet = book.Sheets[book.SheetNames[0]];
  if (split) sheet.A3.v = '45680000008';
  data.set('courierFiles', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), '분리배송.xlsx');
  const invoice = await read('/api/invoices/import', data);
  const route = '/api/invoice-groups/' + invoice.run.id;
  const check = await read(route + '/check', {});
  assert.equal(check.units.length, combined ? 2 : 1);
  if (split || !sameGroup) {
    assert.equal(check.units.some(u => u.eligible), false);
    await read(route + '/dispatch-preview', { version: check.version, unitIds: check.units.map(u => u.id) }, 409);
  }
  const list = '/api/channel-auxiliary?date=' + date;
  return { sheets, sent, read, route, check, list };
}

test('쿠팡 합포장 송장 등록 중 B 전량 취소 시 A의 실제 등록을 대조하고 출고보드에서 한 번만 확인한다', async t => {
  const { sent, read, route, check } = await preparePacking(t, {
    split: false, combined: true, sameGroup: true,
    invoiceResponse(sheet) {
      sheet.orderItems[1].cancelCount = sheet.orderItems[1].shippingCount;
    },
  });
  const [a,b] = check.units.toSorted((x,y) => x.externalOptionId.localeCompare(y.externalOptionId));
  await read(route + '/dispatch-preview', { version: check.version, unitIds: [a.id] }, 409);
  const { approvalId } = await read(route + '/dispatch-preview', { version: check.version, unitIds: [a.id,b.id] });
  const result = await read(route + '/dispatch', { approvalId, requestId: randomUUID(), confirmed: true });
  assert.deepEqual(sent.map(row => row.invoiceNumber), [a.trackingNumber, a.trackingNumber]);
  assert.equal(result.results.find(row => row.unitId === a.id).state, 'registered');
  assert.equal(result.results.find(row => row.unitId === b.id).state, 'excluded');
  const after = await read(route + '/check', {});
  assert.equal(after.units.find(u => u.id === b.id).state, 'cancelled');
  const board = async () => (await read('/api/shipping/board?date=' + date)).fulfillment;
  const before = await board();
  assert.equal(before.heldBoxCount, 1);
  const review = before.boxes[0].partialCancellation;
  assert.ok(review, '쿠팡 합배송 부분 취소 확인이 표시되어야 합니다.');
  assert.deepEqual(review.items.filter(i => i.canceled).map(i => i.productOrderId), [b.productOrderId]);
  const url = '/api/dispatch-completion/' + a.boxIds[0] + '/partial-cancellation';
  const decision = { reviewKey: review.key, confirmed: true };
  await read(url, { ...decision, reviewKey: '0'.repeat(64) }, 409);
  const confirmed = await read(url, decision);
  assert.equal(confirmed.completed, true);
  assert.deepEqual(confirmed.shippedProductOrderIds, [a.productOrderId]);
  assert.deepEqual(confirmed.canceledProductOrderIds, [b.productOrderId]);
  await read(url, decision, 409);
  assert.equal((await board()).completedBoxCount, 1);
  assert.equal(sent.length, 2);
});

test('쿠팡 단일 옵션 2상자 분리 배송은 API 등록 없이 WING 대표 송장과 각 실물 인계 확인을 요구한다', async t => {
  const { sheets, sent, read, check, list, route } = await preparePacking(t);
  const targets = (await read(list)).boxes;
  assert.equal(targets.length, 2, JSON.stringify(check.units));
  assert.ok(targets.every(x => x.manualSplit));
  const first = targets[0], path = '/api/channel-auxiliary/' + first.boxId;
  await read(path, { version: first.version, confirmed: true }, 409);
  Object.assign(sheets[0], { status: 'DEPARTURE', deliveryCompanyName: '로젠택배', invoiceNumber: targets[1].trackingNumber });
  await read(path, { version: first.version, confirmed: true });
  assert.match((await read(route)).units[0].reason, /1상자 인계 확인 필요/);
  const left = (await read(list)).boxes;
  assert.equal(left.length, 1);
  await read('/api/channel-auxiliary/' + left[0].boxId, { version: left[0].version, confirmed: true });
  assert.equal((await read(list)).boxes.length, 0);
  assert.equal((await read(route)).units[0].state, 'registered');
  assert.equal(sent.length, 0);
});

test('여러 배송번호를 합포장하면 API는 발송하지 않고 전부 같은 WING 송장으로 확인된 뒤 상자를 완료한다', async t => {
  const { sheets, sent, read, route, check } = await preparePacking(t, { split: false, combined: true });
  assert.ok(check.units.every(u => u.reason.includes('WING')), JSON.stringify(check.units));
  const shipping = { status: 'DEPARTURE', deliveryCompanyName: '로젠택배', invoiceNumber: check.units[0].trackingNumber };
  const boxes = async () => (await read('/api/dispatch-completion?date=' + date)).boxes;
  Object.assign(sheets[0], shipping);
  const partial = await read(route + '/check', {});
  assert.equal(partial.units.some(u => u.eligible), false);
  assert.equal((await boxes())[0].completedAt, null);
  Object.assign(sheets[1], shipping);
  const complete = await read(route + '/check', {});
  assert.ok(complete.units.every(u => u.state === 'registered'));
  assert.deepEqual((await boxes()).map(box => box.completionSource), ['channel']);
  assert.equal(sent.length, 0);
});

test('단일 옵션 분리 후 출고중지와 전량 취소를 두 상자에 반영하고 WING 인계를 차단한다', async t => {
  const { sheets, sent, read, route, list } = await preparePacking(t);
  const item = sheets[0].orderItems[0];
  const [first] = (await read(list)).boxes;
  item.holdCountForCancel = 1;
  const hold = await read(route + '/check', {});
  assert.match(hold.units[0].reason, /취소|환불/);
  assert.equal((await read(list)).boxes.length, 0);
  await read('/api/channel-auxiliary/' + first.boxId, { confirmed: true, version: first.version }, 409);
  item.holdCountForCancel = 0;
  await read(route + '/check', {});
  assert.equal((await read(list)).boxes.length, 2);
  item.cancelCount = 2;
  const cancel = await read(route + '/check', {});
  assert.equal(cancel.units[0].state, 'cancelled');
  assert.equal((await read(list)).boxes.length, 0);
  t.mock.timers.setTime(Date.parse('2026-12-29T02:00:00Z'));
  const board = await read('/api/shipping/board?date=2026-12-29');
  assert.equal(board.fulfillment.boxes.length, 0);
  assert.equal(sent.length, 0);
});

for (const sameGroup of [true, false]) test('본품 분리 후 커버 합포장 · WING ' + (sameGroup ? '동일' : '서로 다른') + ' 배송번호를 대조하고 상자별로 인계한다', async t => {
  const { sheets, sent, read, route, check, list } = await preparePacking(t, { combined: true, sameGroup });
  const targets = (await read(list)).boxes;
  assert.equal(targets.length, 2, JSON.stringify(check.units));
  const shared = check.units.find(u => u.boxIds.length === 1);
  const alone = targets.find(b => b.boxId !== shared.boxIds[0]);
  const handover = b => read('/api/channel-auxiliary/' + b.boxId, { confirmed: true, version: b.version });
  const shipping = { status: 'DEPARTURE', deliveryCompanyName: '로젠택배', invoiceNumber: shared.trackingNumber };
  Object.assign(sheets[0], shipping);
  if (!sameGroup) {
    await read('/api/channel-auxiliary/' + alone.boxId, { confirmed: true, version: alone.version }, 409);
    Object.assign(sheets[1], shipping);
  }
  const verified = await read(route + '/check', {});
  const main = verified.units.find(u => u.boxIds.length > 1);
  assert.ok(main.reason.includes(shared.trackingNumber));
  assert.match(main.reason, /2상자 인계 확인 필요/);
  assert.equal((await read(list)).boxes.length, 2);
  await handover(alone);
  const left = (await read(list)).boxes;
  assert.deepEqual(left.map(b => b.boxId), shared.boxIds);
  await handover(left[0]);
  assert.equal((await read(list)).boxes.length, 0);
  assert.equal(sent.length, 0);
});
