import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import * as XLSX from 'xlsx';
import { createDiscordHandler } from '../lib/discord-bot.mjs';
import { sourceFile, naverFile, courierFile, registeredOrder } from './fixtures/weekend-invoices.mjs';

process.env.SYSTEM0_ENV_FILE = path.join(os.tmpdir(), `absent-${randomUUID()}.env`);
process.env.DISCORD_ENV_FILE = path.join(os.tmpdir(), `absent-${randomUUID()}.env`);
const { createApp } = await import('./fixtures/business-app.mjs');
const scope = { guildId: '111111111111111111', channelId: '222222222222222222', userId: '333333333333333333' };
const first = '45500000001', second = '45500000002', date = '2026-11-13';
const orderId = '202611130000000099', productIds = ['202611130000000001', '202611130000000002'];
const customer = ['가상 수취인', '010-0000-0000', '서울 검증로 1'];
const config = { secret: 'tracking-end-to-end-isolated-secret', guildId: scope.guildId, channelIds: [scope.channelId],
  userIds: [scope.userId], publicOrigin: 'https://system0.example' };
function workbook(rows) {
  const b = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(b, XLSX.utils.aoa_to_sheet(rows), '주문');
  return XLSX.write(b, { type: 'buffer', bookType: 'xlsx' });
}
const naver = workbook([['상품주문번호', '주문번호', '상품명', '수량', '수취인명', '수취인연락처1', '통합배송지', '주문상태'],
  ...productIds.map(id => [id, orderId, '가상 쿠션', 1, ...customer, '발송대기'])]);
const courier = numbers => workbook([['주문번호', '운송장번호', '차수', '발행횟수', '출력시간', '물품명', '이름', '전화', '주소'],
  ...numbers.map(number => ['000001', number, number === first ? 1 : 2, 1,
    number === first ? '10:11:28' : '10:28:07', '가상 쿠션', ...customer])]);
const components = output => (output.components || []).flatMap(row => row.components || []);
const rows = bytes => { const b = XLSX.read(bytes, { type: 'buffer' }); return XLSX.utils.sheet_to_json(b.Sheets['발송처리'], { header: 1 }); };

test('채팅 첨부→직원 분할선택→실제 엑셀→정정파일 일괄교체가 공통 HTTP API와 웹 상태에 이어진다', async t => {
  let outsideCalls = 0;
  const app = createApp({ databasePath: ':memory:', apiKey: '', client: null, discordConfig: config,
    naver: { queryProductOrders: async ids => {
      outsideCalls++;
      return ids.map(productOrderId => ({ productOrderId, orderId, status: 'PAYED', remainQuantity: 1,
        recipient: customer[0], phone: customer[1], address: customer[2], detailAddress: '', trackingNumber: '', deliveryCompanyCode: '' }));
    } } });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); app.locals.db.close(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const source = workbook([['원상품명', '주문번호', '체결번호', '송화주', '전화번호', '주소', '수량', '쇼핑몰'],
    ['가상 쿠션', '000001', orderId, ...customer, 1, '네이버']]);
  const form = new FormData(); form.append('files', new Blob([source]), '가상원본.xlsx');
  assert.equal((await fetch(baseUrl + '/api/import', { method: 'POST', body: form })).status, 201);
  let courierBytes = courier([first, second]);
  const handle = createDiscordHandler({ config: { ...config, baseUrl }, fetcher: (url, options) =>
    String(url).startsWith(baseUrl) ? fetch(url, options) : Promise.resolve(new Response(String(url).includes('naver') ? naver : courierBytes)) });
  let sequence = 555555555555555555n;
  const event = extra => ({ ...scope, id: String(sequence++), ...extra });
  const attachments = [
    { name: 'naver.xlsx', url: 'https://cdn.discordapp.com/attachments/1/2/naver.xlsx', size: naver.length },
    { name: 'courier.xlsx', url: 'https://cdn.discordapp.com/attachments/1/2/courier.xlsx', size: courierBytes.length },
  ];
  const initial = await handle(event({ action: 'create_invoice', date, attachments }));
  assert.equal(initial.files, undefined, initial.content);
  const menu = components(initial).find(c => c.type === 3); assert.ok(menu, initial.content);
  assert.ok(!components(initial).some(c => /엑셀/.test(c.label || '')));
  assert.equal(app.locals.db.prepare('SELECT count(*) n FROM invoice_runs WHERE generated_at IS NOT NULL').get().n, 0);
  const sourceMessageId = '900000000000000001';
  const selected = await handle(event({ sourceMessageId, buttonId: menu.custom_id, values: [`split:${second}`] }));
  assert.equal(selected.files, undefined);
  const stagedView = await (await fetch(baseUrl + '/api/invoices/1')).json();
  assert.equal(stagedView.trackingReview.pendingCount, 1);
  const apply = components(selected).find(c => c.label === '선택 적용'); assert.ok(apply, selected.content);
  const applied = await handle(event({ sourceMessageId, buttonId: apply.custom_id }));
  assert.equal(applied.files, undefined);
  const firstCheck = components(applied).find(c => c.label === '네이버 등록 확인'); assert.ok(firstCheck, applied.content);
  assert.equal(outsideCalls, 0);
  const firstChecked = await handle(event({ sourceMessageId, buttonId: firstCheck.custom_id }));
  const build = components(firstChecked).find(c => c.label === '엑셀 만들기'); assert.ok(build, firstChecked.content);
  const generated = await handle(event({ sourceMessageId, buttonId: build.custom_id })); assert.ok(generated.files, generated.content);
  const originalBytes = generated.files[0].attachment;
  assert.deepEqual(rows(originalBytes).slice(1).map(row => [row[0], row[3]]), productIds.map(id => [id, second]));
  const before = await (await fetch(baseUrl + '/api/invoices/1')).json();
  assert.equal(before.fileActions.saved, true);
  assert.equal(before.fileActions.reviewRequired, false);
  assert.ok(before.items.every(item => item.trackingNumber === second && item.physicalShipments.filter(s => s.valid === true).length === 2));
  courierBytes = courier([second]);
  const correction = await handle(event({ action: 'replace_invoice', date, attachments }));
  assert.equal(correction.files, undefined);
  const confirm = components(correction).find(c => c.label === '이번 파일의 송장으로 교체'); assert.ok(confirm, correction.content);
  const correctedSelection = await handle(event({ sourceMessageId: '900000000000000002', buttonId: confirm.custom_id }));
  assert.equal(correctedSelection.files, undefined);
  assert.equal(outsideCalls, 1);
  const secondCheck = components(correctedSelection).find(c => c.label === '네이버 등록 확인'); assert.ok(secondCheck, correctedSelection.content);
  const secondChecked = await handle(event({ buttonId: secondCheck.custom_id }));
  const secondBuild = components(secondChecked).find(c => c.label === '엑셀 만들기'); assert.ok(secondBuild, secondChecked.content);
  const corrected = await handle(event({ buttonId: secondBuild.custom_id })); assert.ok(corrected.files, corrected.content);
  assert.deepEqual(rows(corrected.files[0].attachment).slice(1).map(row => row[3]), [second, second]);
  const after = await (await fetch(baseUrl + '/api/invoices/2')).json();
  assert.equal(after.trackingReview.pendingCount, 0);
  assert.ok(after.items.every(item => item.trackingNumber === second && item.physicalShipments.find(s => s.trackingNumber === first).valid === false));
  assert.equal(after.issues.some(i => i.kind === 'courier_conflict'), false);
  assert.equal((await fetch(baseUrl + '/api/invoices/1/download')).status, 200);
  assert.ok(Buffer.from(await (await fetch(baseUrl + '/api/invoices/1/download')).arrayBuffer()).equals(originalBytes));
  const stale = await fetch(baseUrl + '/api/invoices/2/tracking', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedVersion: before.viewVersion, choices: [{ key: after.trackingReview.groups[0].key, mode: 'replace', trackingNumber: second }] }) });
  assert.equal(stale.status, 409);
  assert.equal(outsideCalls, 2);
});

test('11월 23일 재출력 네 건의 원송장·새 송장을 같은 메시지에서 고른 뒤 일괄 적용해 엑셀로 받는다', async t => {
  const reviewDate = '2026-11-23';
  const orders = Array.from({ length: 4 }, (_, index) => ({
    productOrderId: `2026112300000000${index + 1}`, orderId: `2026112300990000${index + 1}`, internalId: `test-shipment-${index}`,
    trackingNumber: `4568000011${index}`, originalTrackingNumber: `4568000001${index}`, issueCount: 2, round: 1, printedAt: '16:28:17',
    recipient: `테스트 수취인 ${index}`, phone: `010-0000-000${index}`, address: `테스트시 가상로 ${index + 1} 101호`,
    productName: '테스트 쿠션', quantity: 1,
  }));
  let outsideCalls = 0;
  const app = createApp({ databasePath: ':memory:', apiKey: '', client: null, discordConfig: config,
    naver: { queryProductOrders: async ids => {
      outsideCalls++;
      return orders.filter(order => ids.includes(order.productOrderId)).map(order => registeredOrder(order,
        { status: 'PAYED', trackingNumber: '', deliveryCompanyCode: '', deliveryStatus: '' }));
    } } });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); app.locals.db.close(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const source = sourceFile(orders), naver = naverFile(orders), courier = courierFile(orders);
  const sourceForm = new FormData(); sourceForm.append('files', new Blob([source.buffer]), source.name);
  assert.equal((await fetch(baseUrl + '/api/import', { method: 'POST', body: sourceForm })).status, 201);
  const writes = [];
  const handle = createDiscordHandler({ config: { ...config, baseUrl }, fetcher: (url, options) => {
    if (!String(url).startsWith(baseUrl)) return Promise.resolve(new Response(String(url).includes('naver') ? naver.buffer : courier.buffer));
    if (String(url).endsWith('/tracking')) writes.push(JSON.parse(options.body));
    return fetch(url, options);
  } });
  let sequence = 700000000000000001n;
  const sourceMessageId = '900000000000000028';
  const event = extra => ({ ...scope, id: String(sequence++), ...extra });
  const interact = (buttonId, values) => handle(event({ sourceMessageId, buttonId, ...(values ? { values } : {}) }));
  const attachments = [
    { name: 'naver.xlsx', url: 'https://cdn.discordapp.com/attachments/1/2/naver.xlsx', size: naver.buffer.length },
    { name: 'courier.xlsx', url: 'https://cdn.discordapp.com/attachments/1/2/courier.xlsx', size: courier.buffer.length },
  ];
  let output = await handle(event({ action: 'create_invoice', date: reviewDate, attachments }));
  assert.equal(output.files, undefined, output.content);
  const menus = components(output).filter(component => component.type === 3);
  assert.equal(menus.length, 4); assert.ok(output.components.length <= 5);
  assert.equal(components(output).find(component => component.label === '선택 적용')?.disabled, true);
  const getView = () => fetch(baseUrl + '/api/invoices/1').then(response => response.json());
  const before = await getView(); assert.equal(before.trackingReview.pendingCount, 4);
  const numbers = orders.map((order, index) => index % 2 ? order.trackingNumber : order.originalTrackingNumber);
  for (const [index, menu] of menus.entries()) {
    assert.deepEqual(menu.options.map(option => option.value), [`original:${orders[index].originalTrackingNumber}`, `replace:${orders[index].trackingNumber}`]);
    output = await interact(menu.custom_id, [`${index % 2 ? 'replace' : 'original'}:${numbers[index]}`]);
    assert.equal(output.files, undefined); assert.doesNotMatch(output.content, /작업 내용이 바뀌었습니다/);
    assert.equal(writes.length, 0); assert.equal((await getView()).viewVersion, before.viewVersion);
    assert.equal(components(output).filter(component => component.type === 3 && component.options.some(option => option.default)).length, index + 1);
    const apply = components(output).find(component => component.label === '선택 적용');
    assert.ok(apply, output.content); assert.equal(Boolean(apply.disabled), index < 3);
  }
  output = await interact(components(output).find(component => component.label === '선택 적용').custom_id);
  assert.equal(output.files, undefined); assert.equal(writes.length, 1);
  assert.equal(writes[0].choices.length, 4);
  assert.deepEqual(writes[0].choices.map(choice => [choice.trackingNumber, choice.mode, choice.acknowledgeOriginal || false]),
    numbers.map((number, index) => [number, 'replace', index % 2 === 0]));
  const applied = await getView();
  assert.equal(applied.trackingReview.pendingCount, 0); assert.equal(applied.run.generatedAt, null);
  assert.deepEqual(applied.items.map(item => item.trackingNumber), numbers);
  assert.ok(applied.items.every(item => item.decision === 'include'));
  assert.equal(outsideCalls, 0);
  const check = components(output).find(component => component.label === '네이버 등록 확인'); assert.ok(check, output.content);
  output = await interact(check.custom_id);
  const build = components(output).find(component => component.label === '엑셀 만들기');
  assert.ok(build, output.content); output = await interact(build.custom_id);
  assert.ok(output.files, output.content);
  assert.deepEqual(rows(output.files[0].attachment).slice(1).map(row => [row[0], row[3]]),
    orders.map((order, index) => [order.productOrderId, numbers[index]]));
  assert.equal(writes.length, 1); assert.equal(outsideCalls, 1);
});
