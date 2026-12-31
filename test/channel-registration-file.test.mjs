import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as XLSX from 'xlsx';
import { date, labels, store } from './fixtures/channel-coupang.mjs';
import { destination, json, naverOrder, workbook, workbookRows } from './fixtures/dispatch-carryover.mjs';
import { encryptedTestDatabase } from './fixtures/encrypted-test-db.mjs';
import { setupCode, staffRequest } from './fixtures/staff-request.mjs';
import { createApp } from '../server.mjs';

const accountId = 'coupang:default';

async function matched(t, { mixed = false, combined = false, timeout = false, bothEnabled = false, delayDays } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T02:00:00Z') });
  const cp = store({ invoiceResponse() { if (timeout) throw new DOMException('가상 응답 지연', 'TimeoutError'); } });
  cp.sheets[0].ableSplitShipping = true;
  if (combined) {
    const [cover] = cp.sheets.pop().orderItems;
    cp.sheets[0].orderItems.push({ ...cover, sellerProductName: '가상 커버', shippingCount: 2, orderPrice: 20000 });
  }
  const orders = delayDays == null ? [naverOrder(1, { date })] : [naverOrder(1, { date }), naverOrder(2, { date })];
  const naverSent = [];
  const naver = {
    async listNewOrders() { return { orders }; },
    async confirmProductOrders(ids) { return { confirmedIds: ids, failed: [], addressChangedIds: [] }; },
    async queryProductOrders(ids) {
      return orders.filter(order => ids.includes(order.productOrderId)).map(order => {
        const sent = naverSent.find(u => u.productOrderId === order.productOrderId);
        return { ...order, placeOrderStatus: 'OK', remainQuantity: 1, trackingNumber: sent?.trackingNumber || '',
          deliveryCompanyCode: sent ? 'KGB' : '', ...(sent ? { status: 'DELIVERING' } : {}),
          recipient: destination.name, phone: destination.tel1, address: destination.baseAddress, detailAddress: destination.detailedAddress };
      });
    },
    async registerInvoices(units) {
      naverSent.push(...units);
      return new Map(units.map(u => [u.productOrderId, 'accepted']));
    },
  };
  const accounts = [{ provider: 'coupang', store: 'default', client: cp.client, canConfirm: true, canDispatch: timeout || bothEnabled },
    { provider: 'coupang', store: 'private', client: cp.client, staffIds: [1] }];
  if (mixed) accounts.push({ provider: 'naver', store: 'default', client: naver, canConfirm: true, canDispatch: bothEnabled });
  const db = encryptedTestDatabase(), adminSetupToken = setupCode();
  const app = createApp({ ...db, adminSetupToken, publicOrigin: '', apiKey: '', client: null, discordConfig: null,
    naver, channelAccounts: accounts });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); app.locals.db.close(); db.dispose(); });
  const request = await staffRequest('http://127.0.0.1:' + server.address().port, adminSetupToken);
  const api = async (path, data, method = 'POST') => {
    const res = await request(path, data instanceof FormData ? { method, body: data } : data && json(method, data));
    if (!res.ok) assert.fail(path + ' ' + res.status + ' ' + await res.text());
    return res.json();
  };
  const accountIds = mixed ? [accountId, 'naver:default'] : [accountId];
  const { results } = await api('/api/order-intake/collections', { accountIds, requestId: randomUUID(), confirm: true });
  assert.ok(results.every(row => row.newCount > 0), JSON.stringify(results));
  const plan = await api('/api/order-intake/packing');
  const packed = combined ? await api('/api/order-intake/packing', { expectedVersion: plan.version, removeBoxIds: [],
    boxes: [{ items: plan.orders.map(o => ({ orderItemId: o.id, quantity: o.quantity })) }] }, 'PATCH') : plan;
  await api('/api/order-intake/dispatch', { expectedVersion: packed.version,
    boxIds: combined ? packed.boxes.map(b => b.id) : [], orderItemIds: combined ? [] : plan.orders.map(o => o.id) });
  const logen = await request('/api/shipping/logen-export?date=' + date);
  const [header, ...rows] = workbookRows(await logen.arrayBuffer());
  assert.equal(rows.length, combined ? 1 : mixed ? orders.length + 2 : 2);
  const naverRows = rows.filter(row => row.includes(destination.name));
  const form = labels(header, rows.filter(row => !naverRows.includes(row)));
  let previous;
  if (mixed) {
    const carrier = workbookRows(await form.get('courierFiles').arrayBuffer());
    naverRows.forEach((row, i) => carrier.push([String(45680000003 + i), row[header.indexOf('주문번호')], 1, '', 1, '16:00:00',
      destination.name, destination.tel1, destination.baseAddress + ' ' + destination.detailedAddress]));
    if (delayDays != null) {
      const first = [carrier[0], carrier.splice(1, 1)[0], carrier.splice(2, 1)[0]];
      form.set('courierFiles', new Blob([workbook('앞작업.xlsx', first).buffer]), '앞작업.xlsx');
      previous = (await api('/api/invoices/import', form)).run.id;
      t.mock.timers.setTime(Date.now() + delayDays * 86400000 + 60000);
      form.set('sourceDate', new Date().toISOString().slice(0, 10));
    }
    form.set('courierFiles', new Blob([workbook('혼합.xlsx', carrier).buffer]), '혼합.xlsx');
  }
  const { run } = await api('/api/invoices/import', form);
  const route = '/api/invoice-groups/' + run.id;
  const calls = [t.mock.method(cp.client, 'getOrderDetails'), t.mock.method(cp.client, 'registerInvoices'),
    t.mock.method(naver, 'queryProductOrders'), t.mock.method(naver, 'registerInvoices')];
  async function file(group, unitIds, status = 200, account = accountId) {
    const before = calls.map(fn => fn.mock.callCount());
    const res = await request(route + '/registration-file', json('POST', { accountId: account, unitIds, version: group.version }));
    assert.deepEqual(calls.map(fn => fn.mock.callCount()), before, '다운로드로 판매처를 재조회하거나 등록하지 않는다.');
    assert.equal(res.status, status);
    if (status !== 200) {
      assert.ok((await res.json()).error);
      return;
    }
    assert.match(res.headers.get('content-disposition'), /attachment.*\.xlsx/i);
    const bytes = Buffer.from(await res.arrayBuffer());
    const book = XLSX.read(bytes, { type: 'buffer' });
    const sheet = book.Sheets.Delivery;
    assert.ok(sheet);
    assert.equal(XLSX.utils.decode_range(sheet['!ref']).e.c + 1, 41);
    const [columns, ...lines] = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true });
    assert.deepEqual(columns.slice(0, 6), ['번호', '묶음배송번호', '주문번호', '택배사', '운송장번호', '분리배송 Y/N']);
    assert.equal(columns[14], '옵션ID');
    assert.equal(columns[22], '구매수(수량)');
    assert.ok(lines.every(line => line.slice(24, 33).every(value => !value)), '개인정보와 배송 메모를 내보내지 않는다.');
    return { lines, bytes };
  }
  const archived = async id => {
    const before = calls.map(fn => fn.mock.callCount());
    const res = await request(route + '/registration-files/' + id);
    assert.equal(res.status, 200);
    assert.deepEqual(calls.map(fn => fn.mock.callCount()), before);
    return Buffer.from(await res.arrayBuffer());
  };
  return { api, route, cp, naver, naverSent, file, archived, previous, request, check: () => api(route + '/check', {}) };
}

for (const delayDays of [0, 1, 9]) test('앞 작업 미등록분과 새 작업을 선택해 한 파일로 받고 채널별로 전송 · 경과 ' + delayDays + '일', async t => {
  const { api, route, cp, naverSent, request, file, archived, previous } = await matched(t, { mixed: true, bothEnabled: true, delayDays });
  assert.equal((await api('/api/invoice-groups')).boxCount, 4);
  const check = () => api(route + '/check', { includeCarryover: true });
  const group = await check();
  assert.equal(group.units.length, 4);
  assert.equal(group.units.filter(u => u.originRunId === previous).length, 2);
  const ids = (g, provider) => g.units.filter(u => u.provider === provider).map(u => u.id);
  assert.ok(group.units.every(u => u.eligible && u.excelEligible), JSON.stringify(group.units.map(u => u.reason)));
  const cpIds = ids(group, 'coupang'), navIds = ids(group, 'naver');
  const cpRows = (await file(group, cpIds)).lines;
  assert.deepEqual(cpRows.map(r => r[4]).sort(), ['45680000001','45680000002']);
  const naver = await request(route + '/registration-file', json('POST', { accountId: 'naver:default', unitIds: navIds, version: group.version }));
  assert.equal(naver.status, 200);
  const bytes = Buffer.from(await naver.arrayBuffer());
  assert.deepEqual(workbookRows(bytes, '발송처리').slice(1).map(r => r[3]).sort(), ['45680000003','45680000004']);
  const saved = (await api(route)).registrationFiles.find(f => f.accountId === 'naver:default');
  assert.ok((await archived(saved.id)).equals(bytes));
  assert.equal(naverSent.length + cp.sent.length, 0);
  const send = async (state, unitIds) => {
    const { approvalId } = await api(route + '/dispatch-preview', { unitIds, version: state.version });
    const body = { approvalId, requestId: randomUUID(), confirmed: true };
    const result = await api(route + '/dispatch', body);
    assert.equal(result.status, 'completed');
    assert.deepEqual(await api(route + '/dispatch', body), result);
  };
  await send(group, navIds);
  assert.equal(cp.sent.length, 0);
  assert.deepEqual(naverSent.map(u => u.trackingNumber).sort(), ['45680000003','45680000004']);
  assert.equal((await api('/api/invoice-groups')).boxCount, 2);
  const next = await check();
  assert.equal(next.units.filter(u => u.carriedOver).length, 1);
  await file(group, cpIds, 409);
  await send(next, cpIds);
  assert.deepEqual(cp.sent.map(o => o.invoiceNumber).sort(), ['45680000001','45680000002']);
  assert.equal((await api('/api/invoice-groups')).boxCount, 0);
  assert.equal((await check()).units.some(u => u.eligible || u.carriedOver), false);
});

test('이전 작업의 확인이 실패하면 과거 미등록 판정으로 전송하거나 내보낼 수 없다', async t => {
  const { api, route, naver, naverSent, file } = await matched(t, { mixed: true, bothEnabled: true, delayDays: 1 });
  const check = () => api(route + '/check', { includeCarryover: true });
  const before = await check();
  const unit = before.units.find(u => u.carriedOver && u.provider === 'naver');
  assert.ok(unit.eligible);
  naver.queryProductOrders = async () => { throw new Error('가상 조회 실패'); };
  const failed = await check();
  const after = failed.units.find(u => u.id === unit.id);
  assert.equal(after.state, 'unknown');
  assert.equal(after.eligible || after.excelEligible, false);
  for (const group of [before, failed]) await file(group, [unit.id], 409, unit.accountId);
  assert.equal(naverSent.length, 0);
});

test('이월 송장의 전송 결과가 불명확하면 원 작업에서도 재조회만 허용하고 중복 등록하지 않는다', async t => {
  const { api, route, cp, previous } = await matched(t, { mixed: true, bothEnabled: true, timeout: true, delayDays: 1 });
  const group = await api(route + '/check', { includeCarryover: true });
  const unit = group.units.find(u => u.carriedOver && u.provider === 'coupang');
  const { approvalId } = await api(route + '/dispatch-preview', { version: group.version, unitIds: [unit.id] });
  const result = await api(route + '/dispatch', { approvalId, requestId: randomUUID(), confirmed: true });
  assert.equal(result.status, 'pending');
  const prior = '/api/invoice-groups/' + previous;
  const pending = await api(prior);
  assert.deepEqual(pending.pendingSubmissions.map(s => s.id), [result.id]);
  assert.equal(pending.units.find(u => u.id === unit.id).eligible, false);
  Object.assign(cp.sheets.find(s => String(s.orderId) === unit.orderId),
    { status: 'DEPARTURE', deliveryCompanyName: '로젠택배', invoiceNumber: unit.trackingNumber });
  assert.equal((await api('/api/dispatch-submissions/' + result.id + '/reconcile', {})).status, 'completed');
  assert.equal((await api(prior)).units.find(u => u.id === unit.id).state, 'registered');
  assert.equal(cp.sent.length, 1);
});

test('양쪽 API 허용 상태에서 네이버만 승인 전송한 뒤 쿠팡은 엑셀만 받는다', async t => {
  const { api, route, cp, naverSent, file, check } = await matched(t, { mixed: true, bothEnabled: true });
  const group = await check();
  const naver = group.units.find(u => u.provider === 'naver');
  assert.ok(group.units.every(u => u.eligible));
  const preview = await api(route + '/dispatch-preview', { unitIds: [naver.id], version: group.version });
  assert.equal(naverSent.length + cp.sent.length, 0);
  await api(route + '/dispatch', { approvalId: preview.approvalId, requestId: randomUUID(), confirmed: true });
  const after = await api(route);
  assert.equal(after.units.find(u => u.id === naver.id).state, 'registered');
  const selected = after.units.filter(u => u.accountId === accountId && u.excelEligible);
  assert.equal(selected.length, 2);
  const { lines } = await file(after, selected.map(u => u.id));
  assert.deepEqual(lines.map(r => r[4]).sort(), ['45680000001', '45680000002']);
  assert.deepEqual(naverSent.map(u => u.trackingNumber), ['45680000003']);
  assert.equal(cp.sent.length, 0);
  assert.ok((await api(route)).units.filter(u => u.accountId === accountId).every(u => u.eligible && u.state === 'unregistered'));
});

test('네이버와 쿠팡 혼합 작업에서 API 전송을 끈 상태로 확인된 쿠팡 선택 건만 반복 다운로드한다', async t => {
  const { api, route, check, file, cp, archived } = await matched(t, { mixed: true });
  const initial = await api(route);
  const id = initial.units.find(u => u.orderId === '1001').id;
  await file(initial, [id], 409);
  const ready = await check();
  assert.equal(ready.units.length, 3);
  assert.equal(ready.units.some(u => u.eligible), false);
  assert.equal(ready.units.filter(u => u.accountId === accountId && u.excelEligible).length, 2);
  const other = ready.units.find(u => u.provider === 'naver');
  for (const ids of [[], [id, id]]) await file(ready, ids, 400);
  for (const ids of [['999999'], [id, other.id]]) await file(ready, ids, 409);
  await file(ready, [id], 403, 'coupang:private');
  await file(initial, [id], 409);
  assert.deepEqual((await api(route)).registrationFiles, []);
  const { lines: rows, bytes } = await file(ready, [id]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].slice(0, 6), ['1', '110011001100110001', '1001', '로젠택배', '45680000001', 'N']);
  assert.equal(rows[0][14], '2001');
  assert.equal(rows[0][22], '1');
  const after = await api(route);
  assert.deepEqual(after.registrationFiles.map(f => [f.accountId, f.count]), [[accountId, 1]]);
  assert.ok((await archived(after.registrationFiles[0].id)).equals(bytes));
  assert.deepEqual(after.units.filter(u => u.lastDownloadedAt).map(u => u.id), [id]);
  const selected = after.units.find(u => u.id === id);
  assert.equal(selected.state, 'unregistered');
  assert.equal(selected.excelEligible, true);
  assert.deepEqual((await file(after, [id])).lines, rows);
  assert.equal(cp.sent.length, 0);
});

test('동일 쿠팡 묶음의 일부 선택은 거부하고 합포장한 두 옵션의 송장과 수량을 보존한다', async t => {
  const { check, file } = await matched(t, { combined: true });
  const group = await check(), ids = group.units.map(u => u.id);
  assert.equal(ids.length, 2);
  assert.ok(group.units.every(u => u.excelEligible));
  await file(group, ids.slice(0, 1), 409);
  const { lines: rows } = await file(group, ids);
  assert.deepEqual(rows.map(r => [r[1], r[4], r[5], r[14], r[22]]).sort(), [
    ['110011001100110001', '45680000001', 'N', '2001', '1'],
    ['110011001100110001', '45680000001', 'N', '2002', '2'],
  ]);
});

test('재조회한 쿠팡 등록 완료와 취소 대기 상품은 이전 선택 또는 최신 버전으로도 받지 못한다', async t => {
  const { cp, check, file } = await matched(t);
  const ready = await check();
  Object.assign(cp.sheets[0], { status: 'DEPARTURE', deliveryCompanyName: '로젠택배', invoiceNumber: '45680000001' });
  cp.sheets[1].orderItems[0].holdCountForCancel = 1;
  const updated = await check();
  assert.deepEqual(updated.units.map(u => u.state).sort(), ['hold', 'registered']);
  for (const unit of updated.units) {
    assert.equal(unit.excelEligible, false);
    await file(updated, [unit.id], 409);
    await file(ready, [unit.id], 409);
  }
});

test('API 송장 전송 미확정은 엑셀에서도 잠그고 별개 주문은 다운로드한다', async t => {
  const { api, route, cp, check, file } = await matched(t, { timeout: true });
  const ready = await check(), [a, b] = ready.units;
  const { approvalId } = await api(route + '/dispatch-preview', { version: ready.version, unitIds: [a.id] });
  const result = await api(route + '/dispatch', { approvalId, requestId: randomUUID(), confirmed: true });
  assert.equal(result.status, 'pending');
  const pending = await check();
  const locked = pending.units.find(u => u.id === a.id);
  assert.equal(locked.state, 'pending');
  assert.equal(locked.excelEligible, false);
  await file(pending, [a.id, b.id], 409);
  assert.deepEqual((await file(pending, [b.id])).lines.map(row => row[4]), [b.trackingNumber]);
  assert.equal(cp.sent.length, 1);
});
