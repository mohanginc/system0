import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as XLSX from 'xlsx';
import { createApp } from '../server.mjs';
import { createNaverClient } from '../lib/naver.mjs';
import { channelAccounts } from '../lib/channels/accounts.mjs';
import { encryptedTestDatabase } from './fixtures/encrypted-test-db.mjs';
import { setupCode, staffRequest } from './fixtures/staff-request.mjs';
import { store, date } from './fixtures/channel-coupang.mjs';

test('네이버 발송 요청은 로젠 대표 송장만 전송하고 누락·거절·성공 및 5xx를 구분한다', async () => {
  const requests = [];
  const client = createNaverClient({ clientId: 'mock', clientSecret: '$2b$04$abcdefghijklmnopqrstuu',
    now: () => Date.parse('2026-12-28T01:00:00Z'), wait: async () => {},
    fetchImpl: async (url, options) => {
      if (url.endsWith('/oauth2/token')) return Response.json({ access_token: 'mock' });
      requests.push({ url, ...options });
      if (requests.length > 1) return new Response(null, { status: 502 });
      return Response.json({ data: { successProductOrderIds: ['1'], failProductOrderInfos: [{ productOrderId: '2' }] } });
    } });
  const rows = ['1','2','3'].map(productOrderId => ({ productOrderId, trackingNumber: '4567000000' + productOrderId,
    deliveryCompanyCode: 'KGB', recipient: '가상 수취인' }));
  assert.deepEqual([...await client.registerInvoices(rows)], [['1','accepted'],['2','rejected'],['3','unknown']]);
  assert.ok(requests[0].url.endsWith('/pay-order/seller/product-orders/dispatch'));
  assert.equal(requests[0].method, 'POST');
  const body = JSON.parse(requests[0].body);
  assert.deepEqual(body.dispatchProductOrders[0], { productOrderId: '1', trackingNumber: rows[0].trackingNumber,
    deliveryCompanyCode: 'KGB', deliveryMethod: 'DELIVERY', dispatchDate: '2026-12-28T10:00:00.000+09:00' });
  await assert.rejects(client.registerInvoices(rows), /502/);
  await assert.rejects(client.registerInvoices([...rows, rows[0]]));
  assert.equal(requests.length, 2);
});

async function setup(t, mixed = false, split = false) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T02:00:00Z') });
  const adminSetupToken = setupCode(), storage = encryptedTestDatabase();
  const shippingAddress = { name: '가상 네이버', tel1: '010-0000-0001', baseAddress: '서울 강남구 가상로 100', detailedAddress: '101호', zipCode: '01234' };
  const product = { orderId: '2026122800000001', productOrderId: '2026122800000002', quantity: split ? 2 : 1,
    productName: '가상 네이버 상품', status: 'PAYED', placeOrderStatus: 'NOT_YET',
    sourcePayload: { content: { productOrder: { shippingAddress } } } };
  const row = { ...product, placeOrderStatus: 'OK', recipient: shippingAddress.name, phone: shippingAddress.tel1,
    address: shippingAddress.baseAddress, detailAddress: shippingAddress.detailedAddress,
    remainQuantity: product.quantity, deliveryCompanyCode: '', trackingNumber: '' };
  const calls = [], naver = {
    async listNewOrders() { return { orders: [product] }; },
    async confirmProductOrders(ids) { return { confirmedIds: ids, failed: [], addressChangedIds: [] }; },
    async queryProductOrders() { return [{ ...row }]; },
    async registerInvoices(units) {
      calls.push(units);
      Object.assign(row, { status: 'DELIVERING', trackingNumber: units[0].trackingNumber, deliveryCompanyCode: 'KGB' });
      return new Map([[row.productOrderId, 'accepted']]);
    },
  };
  const coupang = store();
  const accounts = [{ provider: 'naver', store: 'default', label: '네이버', client: naver, canDispatch: true, canConfirm: true }];
  if (mixed) accounts.push({ provider: 'coupang', store: 'default', label: '쿠팡', client: coupang.client, canConfirm: true, canDispatch: true });
  const app = createApp({ ...storage, adminSetupToken, publicOrigin: '', naver, apiKey: '', client: null,
    discordConfig: null, channelAccounts: accounts });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); app.locals.db.close(); storage.dispose(); });
  const request = await staffRequest('http://127.0.0.1:' + server.address().port, adminSetupToken);
  async function api(path, payload, expected = 200) {
    const result = await request(path, !payload ? {} : payload instanceof FormData ? { method: 'POST', body: payload } :
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const data = await result.json();
    assert.equal(result.status, expected, path + ' ' + JSON.stringify(data).slice(0,300));
    return data;
  }
  const accountIds = (await api('/api/sales-channels')).accounts.map(a => a.id);
  const input = { accountIds, lookbackDays: 7, confirm: true, requestId: randomUUID() };
  await api('/api/order-intake/collect', { lookbackDays: 7 }, 409);
  const first = await api('/api/order-intake/collections', input);
  assert.deepEqual(await api('/api/order-intake/collections', input), first);
  assert.ok(first.results.every(r => r.newCount > 0), JSON.stringify(first));
  const plan = await api('/api/order-intake/packing');
  const packed = split ? await (await request('/api/order-intake/packing', { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedVersion: plan.version, removeBoxIds: [],
      boxes: [1,2].map(() => ({ items: [{ orderItemId: plan.orders[0].id, quantity: 1 }] })) }) })).json() : plan;
  const dispatch = await api('/api/order-intake/dispatch', { expectedVersion: packed.version,
    boxIds: split ? packed.boxes.map(b => b.id) : [], orderItemIds: split ? [] : plan.orders.map(o => o.id) });
  assert.equal(dispatch.dispatchBoxes.length, mixed ? 3 : product.quantity);
  const book = XLSX.utils.book_new();
  const logen = await request('/api/shipping/logen-export?date=' + date);
  const exported = XLSX.read(Buffer.from(await logen.arrayBuffer()), { type: 'buffer' });
  const [headers, ...boxes] = XLSX.utils.sheet_to_json(exported.Sheets[exported.SheetNames[0]], { header: 1 });
  const rows = boxes.map((box, i) => {
    const name = box[headers.indexOf('송화주')];
    const cp = name.match(/고객 (\d)/)?.[1];
    return ['4567000000' + i, box[headers.indexOf('주문번호')], 1, '', 1, '16:00:00', name,
      cp ? '0502-1234-567' + cp : row.phone, '서울 강남구 가상로 100 10' + (cp || '1') + '호'];
  });
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'], ...rows]), '주문');
  const file = new FormData();
  file.append('courierFiles', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), '로젠.xlsx');
  file.append('sourceDate', date);
  file.append('deliveryCompanyCode', 'KGB');
  const match = await api('/api/invoices/import', file, 201);
  const route = '/api/invoice-groups/' + match.run.id;
  const initial = await api(route);
  assert.ok(initial.units.every(u => !u.eligible));
  const checked = await api(route + '/check', {});
  assert.equal(checked.units.length, split ? 1 : rows.length);
  assert.ok(checked.units.every(u => u.eligible), JSON.stringify(checked.units));
  const data = { version: checked.version, unitIds: checked.units.map(u => u.id) };
  const preview = await api(route + '/dispatch-preview', data);
  const send = { requestId: randomUUID(), approvalId: preview.approvalId, confirmed: true };
  return { api, row, calls, naver, coupang, route, send, checked, data, preview };
}

test('네이버와 쿠팡을 한 로젠 파일에서 조회하고 명시 승인한 실제 상자만 발송한 뒤 이력에 남긴다', async t => {
  const { api, calls, coupang, route, send, checked, preview } = await setup(t, true);
  assert.equal(preview.summary.length, 2);
  assert.equal(calls.length + coupang.sent.length, 0);
  await api(route + '/dispatch', { ...send, confirmed: false }, 400);
  const result = await api(route + '/dispatch', send);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.deepEqual(await api(route + '/dispatch', send), result);
  await api(route + '/dispatch', { ...send, requestId: randomUUID() }, 409);
  assert.equal(calls.length, 1);
  assert.equal(coupang.sent.length, 2);
  const history = await api('/api/order-intake/orders/' + checked.units[0].id + '/status-history');
  assert.ok(history.entries.some(e => e.submissionId === result.id && e.state === 'registered'));
  const cards = await api('/api/invoices?date=' + date + '&view=cards');
  assert.equal(cards.runs.length, 1);
  assert.equal(cards.runs[0].apiSubmitted, true);
  assert.ok((await api(route)).units.every(u => !u.eligible && u.state === 'registered'));
});

test('승인 직전 네이버 변경·미확인·취소에 발송하지 않고 만료 승인을 거부한다', async t => {
  const { api, row, calls, route, send, data } = await setup(t);
  await api(route + '/dispatch-preview', { ...data, unitIds: ['999'] }, 409);
  const second = await api(route + '/dispatch-preview', data);
  Object.assign(row, { status: 'CANCELED', remainQuantity: 0 });
  const result = await api(route + '/dispatch', send);
  assert.equal(result.results[0].state, 'excluded');
  assert.equal(calls.length, 0);
  t.mock.timers.tick(310000);
  await api(route + '/dispatch', { ...send, requestId: randomUUID(), approvalId: second.approvalId }, 409);
});

test('네이버 응답 유실 뒤 승인·재조회에서 발송을 반복하지 않고 나중에 확인한다', async t => {
  const { api, row, naver, route, send, checked } = await setup(t);
  let count = 0;
  naver.registerInvoices = async () => { count++; throw new Error('가상 통신 장애'); };
  const result = await api(route + '/dispatch', send);
  assert.equal(result.status, 'pending');
  const advice = result.results[0].reason;
  assert.match(advice, /판매자센터.*등록 여부와 송장번호.*미등록이 확실할 때만 동일 송장을 수동 등록.*미확정 건 다시 조회/);
  assert.equal((await api(route)).units[0].reason, advice);
  const path = '/api/dispatch-submissions/' + result.id + '/reconcile';
  assert.equal((await api(path, {})).status, 'pending');
  assert.equal((await api(route)).lastSubmission.results[0].reason, advice);
  const detail = await api('/api/invoices/' + checked.id);
  assert.equal(detail.fileActions.create, false);
  assert.equal(detail.items[0].apiRegistrationPending, true);
  assert.equal((await api(route + '/check', {})).units[0].eligible, false);
  Object.assign(row, { status: 'DELIVERING', trackingNumber: checked.units[0].trackingNumber, deliveryCompanyCode: 'KGB' });
  assert.equal((await api(path, {})).status, 'completed');
  assert.equal(count, 1);
});

test('분리배송 보조 상자는 대표 등록 후 실제 인계 확인을 별도로 받아야 완료된다', async t => {
  const { api, route, send, checked } = await setup(t, false, true);
  const list = '/api/channel-auxiliary?date=' + date;
  assert.equal((await api(list)).boxes.length, 0);
  const sent = await api(route + '/dispatch', send);
  assert.equal(sent.status, 'completed', JSON.stringify(sent));
  const { boxes } = await api(list);
  assert.equal(boxes.length, 1);
  const [other] = boxes;
  assert.notEqual(other.trackingNumber, checked.units[0].trackingNumber);
  const path = '/api/channel-auxiliary/' + other.boxId;
  await api(path, { version: other.version, confirmed: false }, 400);
  await api(path, { version: 'bad', confirmed: true }, 409);
  await api(path, { version: other.version, confirmed: true });
  assert.equal((await api(list)).boxes.length, 0);
  const history = await api('/api/order-intake/orders/' + checked.units[0].id + '/status-history');
  assert.ok(history.entries.some(e => e.label === '보조 상자 출고 확인'));
});

test('중복 판매계정과 명시 계정에 겹치는 기본 네이버 계정은 설정할 수 없다', () => {
  const config = { provider: 'naver', store: 'first', client: {} };
  for (const store of ['default','first']) assert.throws(() => channelAccounts([config, { ...config, store }]));
});
