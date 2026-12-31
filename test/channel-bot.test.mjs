import assert from 'node:assert/strict';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { createApp } from '../server.mjs';
import { createDiscordHandler } from '../lib/discord-bot.mjs';
import { channelApprovalButton, verifyChannelApproval } from '../lib/discord-channel-approval.mjs';
import { store, labels, date } from './fixtures/channel-coupang.mjs';
import { encryptedTestDatabase } from './fixtures/encrypted-test-db.mjs';
import { setupCode, staffRequest } from './fixtures/staff-request.mjs';

const scope = { userId: '111111111111111111', guildId: '222222222222222222', channelId: '333333333333333333' };
const colleague = '444444444444444444';
const post = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('승인은 채널·서버·담당자·송장 작업·승인 ID에 모두 귀속된다', () => {
  const config = { secret: setupCode() };
  const id = 'e1ae01a7-af2a-4191-9105-4a49b2e19a3e';
  const button = channelApprovalButton(config, scope, 1, id);
  assert.ok(button.length <= 100);
  assert.ok(verifyChannelApproval(config, scope, button, 1, id));
  for (const key of ['userId','guildId','channelId']) {
    assert.equal(verifyChannelApproval(config, { ...scope, [key]: colleague }, button, 1, id), false);
  }
  assert.equal(verifyChannelApproval(config, scope, button, 2, id), false);
  assert.equal(verifyChannelApproval(config, scope, button, 1, id.replace('e1a','a1e')), false);
  assert.equal(verifyChannelApproval(config, scope, '', 1, id), false);
});

async function channelScenario(t, canDispatch) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T02:00:00Z') });
  const { client, sent, acknowledged, sheets } = store({ invoiceResponse(sheet) {
    if (sheet.orderId === 1002) throw new DOMException('가상 응답 유실', 'TimeoutError');
  } });
  const secret = setupCode(), token = setupCode();
  const config = { guildId: scope.guildId, userIds: [scope.userId, colleague], channelIds: [scope.channelId], secret };
  let steps = [], index = 0;
  const prompts = [];
  const model = { responses: { async create(request) {
    const format = request.text?.format.name;
    if (format === 'product_names') return { output_text: JSON.stringify({ items: JSON.parse(request.input).map(({ id, originalName }) =>
      ({ id, cleanedName: originalName, needsAttention: false, note: '' })) }) };
    if (['dispatch_addresses', 'invoice_addresses'].includes(format)) return { output_text: JSON.stringify({
      items: JSON.parse(request.input).map(({ id }) => ({ id, verdict: format === 'dispatch_addresses' ? 'pass' : 'same' })),
    }) };
    prompts.push(request);
    const step = steps.shift();
    if (typeof step === 'string') return { output_text: step };
    const [name, args] = step;
    const call_id = 'call_' + ++index;
    return { output: [{ type: 'function_call', id: 'fc_' + index, call_id, name, arguments: JSON.stringify(args) }] };
  } } };
  const storage = process.env.SYSTEM0_TEST_ENCRYPTED === '1' ? encryptedTestDatabase() : { databasePath: ':memory:' };
  const app = createApp({ ...storage, adminSetupToken: token, publicOrigin: '', discordConfig: config, naver: {},
    client: model, model: 'mock', apiKey: '', channelAccounts: [
      { provider: 'coupang', store: 'default', label: '쿠팡 테스트', client, canConfirm: true, canDispatch },
      { provider: 'coupang', store: 'hidden', label: '권한 없는 판매처', client, staffIds: ['1'] },
    ] });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); app.locals.db.close(); storage.dispose?.(); });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const staff = await staffRequest(baseUrl, token, scope.userId);
  const web = async (url, options) => {
    const response = await staff(url, options);
    if (!response.ok) assert.fail(url + ' ' + response.status + ' ' + await response.text());
    return response.json();
  };
  const trace = [];
  const bot = createDiscordHandler({ config: { ...config, baseUrl, publicOrigin: baseUrl }, trace: event => trace.push(event),
    fetcher(url, options) { assert.equal(new URL(url).origin, baseUrl); return fetch(url, options); } });
  let counter = 555555555555555555n;
  const nextId = () => String(counter++);
  const message = (text, actions) => {
    steps = actions;
    return bot({ ...scope, id: nextId(), kind: 'message', text });
  };
  const result = await message('쿠팡 최근 일주일 주문 수집하고 발주 확인까지 해줘', [
    ['list_sales_channels', {}], ['collect_channel_orders', { accountIds: ['coupang:default'], lookbackDays: 7, confirm: true }], '수집했습니다.',
  ]);
  assert.match(result.content, /발주 확인 2건/);
  assert.deepEqual(acknowledged.sort(), [1001, 1002]);
  const packing = await web('/api/order-intake/packing');
  assert.equal(packing.orders.length, 2);
  await web('/api/order-intake/dispatch', post({ expectedVersion: packing.version, boxIds: [], orderItemIds: packing.orders.map(order => order.id) }));
  const file = await staff('/api/shipping/logen-export?date=' + date);
  const book = XLSX.read(Buffer.from(await file.arrayBuffer()), { type: 'buffer' });
  const [header, ...boxes] = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1 });
  const invoice = await web('/api/invoices/import', { method: 'POST', body: labels(header, boxes) });
  const runId = invoice.run.id, path = '/api/invoice-groups/' + runId;
  return { runId, path, web, staff, message, bot, nextId, client, sent, sheets, trace, prompts, secret, baseUrl };
}

test('디스코드에서 API 발송이 꺼진 판매처의 미등록 송장을 선택해 웹과 같은 엑셀을 받는다', async t => {
  const { runId, path, web, staff, message, client, sent, trace } = await channelScenario(t, false);
  const initial = await web(path);
  const first = initial.units.find(row => row.orderId === '1001');
  const read = ['read_channel_invoices', { runId, includeCarryover: false }];
  const attach = (unitIds = [first.id], accountId = first.accountId) =>
    ['attach_channel_registration_file', { runId, accountId, unitIds }];
  const request = '쿠팡 주문 1001만 등록용 엑셀로 보내줘';
  const details = t.mock.method(client, 'getOrderDetails');
  const unchecked = await message(request, [read, attach(), '등록 확인이 필요합니다.']);
  assert.equal(unchecked.files?.length || 0, 0);
  assert.equal(details.mock.callCount(), 0);

  const result = await message('쿠팡 등록 확인하고 1001만 엑셀로 보내줘', [
    ['check_channel_invoices', { runId, includeCarryover: true }], attach(), '첨부했습니다.',
  ]);
  assert.equal(details.mock.callCount(), 1);
  assert.equal(result.files?.length, 1, result.content);
  const rows = data => XLSX.utils.sheet_to_json(XLSX.read(data, { type: 'buffer' }).Sheets.Delivery);
  const exported = rows(result.files[0].attachment);
  assert.equal(exported.length, 1);
  assert.equal(exported[0]['주문번호'], '1001');
  assert.equal(exported[0]['운송장번호'], '45680000001');
  const group = await web(path);
  assert.ok(group.units.every(unit => unit.excelEligible && !unit.eligible && unit.state === 'unregistered'));
  assert.deepEqual(group.units.filter(unit => unit.lastDownloadedAt).map(unit => unit.id), [first.id]);
  assert.equal(group.registrationFiles.length, 1);
  const saved = (accountId = first.accountId) => ['attach_saved_channel_registration_file',
    { runId, accountId, fileId: group.registrationFiles[0].id }];
  const archived = await message('방금 받은 쿠팡 보관 엑셀 그대로 다시 줘', [read, saved(), '보관본입니다.']);
  assert.ok(archived.files[0].attachment.equals(result.files[0].attachment));
  const response = await staff(path + '/registration-file', post({ accountId: first.accountId, unitIds: [first.id], version: group.version }));
  assert.equal(response.status, 200);
  assert.deepEqual(rows(Buffer.from(await response.arrayBuffer())), exported);
  const repeated = await message(request, [read, attach(), '다시 첨부했습니다.']);
  assert.deepEqual(rows(repeated.files[0].attachment), exported);
  for (const steps of [[attach()], [saved()], [read, saved('coupang:hidden')], [read, attach([])], [read, attach([first.id, first.id])],
    [read, attach(group.units.map(unit => unit.id))], [read, attach([first.id], 'coupang:hidden')]]) {
    const rejected = await message(request, [...steps, '대상을 다시 확인해 주세요.']);
    assert.equal(rejected.files?.length || 0, 0);
  }
  assert.equal(trace.filter(event => event.stage === 'api.start' && event.endpoint === path + '/registration-file').length, 2);
  assert.equal(trace.filter(event => event.stage === 'api.start' && event.endpoint.startsWith(path + '/registration-files/')).length, 1);
  assert.equal(details.mock.callCount(), 1);
  assert.deepEqual(sent, []);
});

test('공용 디스코드 수집 → 웹 출고·매칭 → 봇 선택 미리보기 → 실제 담당자 승인만 1회 전송 → 웹·봇 재조회', async t => {
  const { runId, path, web, message, bot, nextId, sent, sheets, trace, prompts, secret, baseUrl } = await channelScenario(t, true);
  const selected = (await web(path)).units.find(row => row.orderId === '1001');
  const preview = await message('등록 상태 확인하고 첫 주문 1001만 쿠팡 송장 등록 준비해줘', [
    ['check_channel_invoices', { runId, includeCarryover: true }], ['preview_channel_dispatch', { runId, unitIds: [selected.id] }],
  ]);
  assert.match(preview.content, /가상 고객 1\(1001\)/);
  assert.match(preview.content, /45680000001/);
  assert.doesNotMatch(preview.content, /45680000002/);
  const buttonId = preview.components[0].components[0].custom_id;
  const approvalId = buttonId.split(':')[3];
  assert.equal(sent.length, 0);
  const component = (userId = scope.userId, id = buttonId) => bot({ ...scope, userId, buttonId: id, kind: 'component', id: nextId(), sourceMessageId: '555555555555555559' });
  assert.match((await component(colleague)).content, /담당자/);
  const unsigned = post({ approvalId, requestId: approvalId, confirmed: true });
  Object.assign(unsigned.headers, { 'X-System0-Discord-Key': secret, 'X-System0-Discord-Guild': scope.guildId,
    'X-System0-Discord-Channel': scope.channelId, 'X-System0-Discord-Actor': scope.userId, 'X-System0-Discord-Trace': nextId() });
  assert.equal((await fetch(baseUrl + path + '/dispatch', unsigned)).status, 403);
  assert.equal(sent.length, 0);
  const received = await component();
  assert.match(received.content, /등록 확인 1건/);
  await component();
  assert.deepEqual(sent.map(row => row.orderId), [1001]);
  const group = await web(path);
  assert.equal(group.units.find(row => row.id === selected.id).state, 'registered');
  const second = group.units.find(row => row.id !== selected.id);
  assert.equal(second.eligible, true);
  const next = async () => {
    const output = await message('두 번째 주문 1002번도 등록 준비해줘', [
      ['read_channel_invoices', { runId, includeCarryover: false }], ['preview_channel_dispatch', { runId, unitIds: [second.id] }],
    ]);
    return output.components[0].components[0].custom_id;
  };
  const expired = await next();
  t.mock.timers.tick(6 * 60000);
  assert.match((await component(scope.userId, expired)).content, /다시 확인/);
  assert.equal(sent.length, 1);
  const fresh = await next();
  assert.match((await component(scope.userId, fresh)).content, /결과 확인 중/);
  assert.equal((await web(path)).pendingSubmissions.length, 1);
  Object.assign(sheets[1], { status: 'DEPARTURE', deliveryCompanyName: '로젠택배', invoiceNumber: sent[1].invoiceNumber });
  await message('방금 등록 결과만 다시 확인해줘', [
    ['read_channel_invoices', { runId, includeCarryover: true }], ['reconcile_channel_dispatch', { runId }], '재조회했습니다.',
  ]);
  assert.ok(trace.some(event => event.stage === 'agent.tool.result' && event.tool === 'reconcile_channel_dispatch' && event.outcome === 'succeeded'));
  assert.equal((await web(path)).pendingSubmissions.length, 0);
  assert.equal(sent.length, 2);
  const inputs = JSON.stringify(prompts);
  for (const value of [approvalId, secret, buttonId, '권한 없는 판매처', '0502-1234', '가상로 100']) assert.equal(inputs.includes(value), false);
  assert.ok(prompts.every(request => request.store === false && !request.tools.some(tool => tool.name === 'dispatch' || tool.name === 'read_sales_settlement')));
  assert.equal(JSON.stringify(trace).includes(buttonId), false);
});
