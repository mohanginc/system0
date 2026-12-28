import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { createAccounts } from '../lib/accounts.mjs';
import { createDiscordHandler } from '../lib/discord-bot.mjs';
import { createApp } from '../server.mjs';

const guild = '111111111111111111', common = '222222222222222222', privateRoom = '333333333333333333';
const adminId = '444444444444444444', staffId = '555555555555555555';
const secret = () => randomBytes(24).toString('base64url');
const credentials = () => ({ name: '가상 운영자', username: 'test.account', password: secret() });
const cookieOf = result => result.headers.get('set-cookie').split(';')[0];

async function boot(t, modelClient) {
  const key = secret(), token = secret(), owner = credentials();
  const discordConfig = { secret: key, guildId: guild, channelIds: [common, privateRoom], adminChannelId: privateRoom,
    userIds: [adminId, staffId], plainMessageChannelIds: [common] };
  const app = createApp({ databasePath: ':memory:', adminSetupToken: token, publicOrigin: '', naver: {}, apiKey: '',
    client: modelClient, discordConfig });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const db = app.locals.db;
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    db.close();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const client = (cookie = '', extra = {}) => async (path, status, body, method = body ? 'POST' : 'GET') => {
    const res = await fetch(base + path, { method, redirect: 'manual',
      headers: { origin: base, cookie, 'Content-Type': 'application/json', ...extra }, body: body && JSON.stringify(body) });
    assert.equal(res.status, status, method + ' ' + path + ' ' + res.status);
    return res;
  };
  const discord = (id, channel) => client('', { 'X-System0-Discord-Key': key, 'X-System0-Discord-Guild': guild,
    'X-System0-Discord-Actor': id, 'X-System0-Discord-Channel': channel, 'X-System0-Discord-Trace': '123456789012345678' });
  const guest = client();
  const setup = () => guest('/api/auth/setup', 200, { ...owner, token });
  const login = async user => client(cookieOf(await guest('/api/auth/login', 200, user)));
  return { db, client, guest, discord, owner, setup, login, token, config: { ...discordConfig, baseUrl: base, publicOrigin: base } };
}

test('기존 ID를 보존하고 두 번째 ID를 별도로 연결한다. 중복과 타 계정 해제를 막고 재시작해도 해제를 유지한다', async t => {
  const { db, client, setup, discord } = await boot(t);
  const admin = client(cookieOf(await setup()));
  db.prepare('UPDATE staff_accounts SET discord_id=? WHERE id=1').run(adminId);
  const restart = () => createAccounts(db, { databasePath: ':memory:' });
  restart();
  await discord(adminId, common)('/api/order-intake', 200);
  await discord(staffId, common)('/api/order-intake', 403);
  const add = { addDiscord: { discordId: staffId, label: '담당자' } };
  await admin('/api/accounts/1', 200, add, 'PATCH');
  await admin('/api/accounts/1', 409, add, 'PATCH');
  await admin('/api/accounts/1', 409, { discordId: '' }, 'PATCH');
  await admin('/api/accounts/1', 400, { addDiscord: { discordId: Number(staffId) } }, 'PATCH');
  await admin('/api/accounts', 201, { ...credentials(), username: 'another' });
  await admin('/api/accounts/2', 409, add, 'PATCH');
  await admin('/api/accounts/2', 409, { removeDiscord: adminId }, 'PATCH');
  const list = await (await admin('/api/accounts', 200)).json();
  assert.deepEqual(list.users[0].discordLinks, [{ discordId: adminId, label: '' }, add.addDiscord]);
  await admin('/api/accounts/1', 200, { removeDiscord: adminId }, 'PATCH');
  restart();
  await discord(adminId, common)('/api/order-intake', 403);
  await discord(staffId, common)('/api/order-intake', 200);
  await discord(staffId, privateRoom)('/api/order-intake', 200);
});

test('같은 관리자에 연결한 두 사용자도 공용 채널은 주문 전용이며 이력에는 각 요청자를 남긴다', async t => {
  const { db, client, setup, discord } = await boot(t);
  const admin = client(cookieOf(await setup()));
  const read = '/api/order-intake?view=management&workDate=2026-12-01';
  for (const discordId of [adminId, staffId]) {
    await admin('/api/accounts/1', 200, { addDiscord: { discordId } }, 'PATCH');
    const chat = discord(discordId, common);
    await chat(read, 200);
    await chat('/api/order-intake/packing', 200);
    await chat('/api/invoices/meta', 200);
    for (const path of ['/api/accounts', '/api/settlement', '/api/llm/usage', '/api/products/123/costs',
      '/api/order-intake/exchanges/settlement']) await chat(path, 403);
    for (const path of ['/api/products', '/api/products/aliases', '/api/order-intake/exchanges/1/movements',
      '/api/auth/login']) await chat(path, 403, {});
    await chat('/api/order-intake/exchanges/1/movements/1', 403, {}, 'PATCH');
    await chat('/api/shipping/ready-stock', 403, {}, 'PUT');
    await chat('/api/shipping/additional-production', 403, {}, 'PUT');
  }
  const rows = db.prepare("SELECT actor_id, staff_id FROM work_audit WHERE action='order.search' ORDER BY id").all();
  assert.deepEqual(rows.map(row => [row.actor_id, row.staff_id]), [[adminId, '1'], [staffId, '1']]);
  await admin('/api/settlement/coupang-commission', 200);
  await discord(staffId, privateRoom)('/api/settlement/coupang-commission', 200);
});

test('공용 채널에서 주문과 정산을 함께 요청하면 웹과 같은 주문만 조회하고 정산 호출은 거절한다', async t => {
  const requests = [], outputs = [];
  const model = { responses: { create: async request => {
    requests.push(request);
    const results = request.input.filter(part => part.type === 'function_call_output');
    if (results.length) outputs.push(JSON.parse(results.at(-1).output));
    const name = results.length ? 'read_sales_settlement' : 'read_collected_orders';
    return { output: [{ type: 'function_call', call_id: 'call_' + requests.length, name,
      arguments: JSON.stringify(results.length ? { startDate: '2026-12-01', endDate: '2026-12-01' } : { offset: 0, query: null }) }] };
  } } };
  const { client, setup, config } = await boot(t, model);
  const admin = client(cookieOf(await setup()));
  await admin('/api/accounts/1', 200, { addDiscord: { discordId: adminId } }, 'PATCH');
  await admin('/api/order-intake/manual', 200, { requestId: randomUUID(), workDate: '2026-12-01',
    shipping: { recipient: '가상 고객', phone: '010-0000-0000', baseAddress: '서울 가상구 테스트로 1' },
    product: { name: '가상 선물', quantity: 2 }, paymentAmount: 10000 });
  const web = await (await admin('/api/order-intake', 200)).json();
  const routes = [];
  const bot = createDiscordHandler({ config, fetcher(url, options) {
    routes.push(new URL(url).pathname);
    return fetch(url, options);
  } });
  const reply = await bot({ id: '666666666666666666', botMessageId: '777777777777777777', kind: 'message',
    guildId: guild, channelId: common, userId: adminId, text: '출고 대기 건수와 수량, 판매 정산을 함께 알려줘.' });
  assert.equal(outputs[0]?.matchingRows, web.orders.length);
  assert.equal(outputs[0].preparationQuantity, 2);
  const names = requests[0].tools.map(item => item.name);
  assert.ok(names.includes('read_order_packing') && names.includes('get_logen_export'));
  for (const name of ['read_sales_settlement', 'get_ai_usage', 'record_exchange_movement', 'add_product_cost',
    'set_shipping_additional_production']) assert.ok(!names.includes(name));
  assert.ok(!routes.includes('/api/settlement'));
  assert.match(reply.content, /상품주문 1건 · 수량 2개/);
  assert.match(reply.content, /주문 관련 업무/);
});

test('관리자와 직원의 가입 및 비밀번호 변경은 11자를 거부하고 12자는 허용한다', async t => {
  const { owner, guest, client, token, login } = await boot(t);
  const short = '가'.repeat(11), valid = short + '나';
  await guest('/api/auth/setup', 400, { ...owner, token, password: short });
  const admin = client(cookieOf(await guest('/api/auth/setup', 200, { ...owner, token, password: valid })));
  const employee = { name: '가상 직원', username: 'worker', password: valid };
  await admin('/api/accounts', 400, { ...employee, password: short });
  await admin('/api/accounts', 201, employee);
  const staff = await login(employee);
  await staff('/api/auth/password', 400, { currentPassword: valid, password: short });
  await staff('/api/auth/password', 200, { currentPassword: valid, password: short + '다' });
  await login({ ...employee, password: short + '다' });
});

test('최초 설정은 일회용이며 계정과 로그인 세션의 원문을 DB에 남기지 않는다', async t => {
  const { guest, owner, setup, db, client, token } = await boot(t);
  assert.equal((await guest('/shipping-board.html', 302)).headers.get('location'), '/login#next=%2Fshipping-board.html');
  for (const route of ['/api/order-intake','/api/invoices','/api/accounts','/api/products','/api/settlement']) await guest(route, 401);
  await guest('/api/auth/setup', 403, { ...owner, token: 'wrong' });
  await guest('/api/auth/setup', 400, { ...owner, token, password: 'short' });
  const result = await setup();
  const cookie = cookieOf(result);
  assert.match(result.headers.get('set-cookie'), /HttpOnly/);
  assert.match(result.headers.get('set-cookie'), /SameSite=Lax/);
  const admin = client(cookie);
  assert.equal((await result.json()).user.role, 'admin');
  await guest('/api/auth/setup', 403, { ...owner, token });
  await guest('/setup', 302);
  await admin('/api/accounts', 201, { ...owner, username: 'user.two' });
  const hashes = db.prepare('SELECT password_hash FROM staff_accounts').all().map(row => row.password_hash);
  assert.equal(hashes.length, 2);
  assert.notEqual(hashes[0], hashes[1]);
  assert.ok(hashes.every(hash => hash.startsWith('$argon2id$') && !hash.includes(owner.password)));
  const accounts = await (await admin('/api/accounts', 200)).text();
  assert.ok(!accounts.includes(owner.password) && !accounts.includes('password_hash'));
  const stored = db.prepare('SELECT token_hash FROM staff_sessions').get().token_hash;
  assert.notEqual(Buffer.from(stored).toString('base64url'), cookie.split('=')[1]);
  await client('', { origin: 'https://unrelated.invalid' })('/api/auth/login', 403, owner);
  await client('', { origin: '' })('/api/auth/login', 403, owner);
  await admin('/api/auth/logout', 200, {});
  await admin('/api/order-intake', 401);
});

test('직원은 출고 업무만 가능하고 정산·비용·계정 관리가 차단되며 사용 중지는 즉시 반영된다', async t => {
  const { guest, setup, client, db, login, discord } = await boot(t);
  const admin = client(cookieOf(await setup()));
  const employee = { ...credentials(), username: 'Test.Staff', discordId: staffId };
  const { user } = await (await admin('/api/accounts', 201, employee)).json();
  await admin('/api/accounts', 409, { ...employee, username: 'test.staff' });
  await admin('/api/accounts', 409, { ...employee, username: 'different' });
  await admin('/api/accounts', 403, { ...employee, role: 'admin' });
  await admin('/api/accounts/1', 400, { active: false }, 'PATCH');
  await admin('/api/accounts/1', 200, { discordId: adminId }, 'PATCH');
  const staff = await login(employee);
  await staff('/api/order-intake', 200);
  await staff('/shipping-board.html', 200);
  await staff('/api/accounts', 403, credentials());
  for (const path of ['/settlement.html', '/accounts.html', '/llm-usage.html', '/api/settlement',
    '/api/settlement/coupang-commission', '/api/order-intake/exchanges/settlement?month=2026-12', '/api/accounts', '/api/llm/usage', '/api/products/8809538930160/costs']) {
    await staff(path, 403);
    await discord(staffId, common)(path, 403);
  }
  await staff('/api/settlement/coupang-commission', 403, {}, 'PUT');
  const costs = '/api/products/8809538930160/costs';
  await admin(costs, 201, { effectiveDate: '2025-01-01', unitCostKrw: 45678 });
  assert.equal(db.prepare("SELECT staff_id FROM work_audit WHERE action='product.cost.add'").get().staff_id, '1');
  assert.match(await (await admin('/api/products', 200)).text(), /"unitCostKrw":45678/);
  assert.doesNotMatch(await (await staff('/api/products', 200)).text(), /unitCostKrw|costEffectiveDate/);
  await discord(staffId, common)('/api/order-intake', 200);
  await discord(staffId, privateRoom)('/api/order-intake', 403);
  await discord(adminId, common)(costs, 403);
  await discord(adminId, privateRoom)(costs, 200);
  await discord(adminId, privateRoom)('/api/accounts', 403);
  await admin('/api/accounts/' + user.id, 200, { active: false }, 'PATCH');
  await staff('/api/order-intake', 401);
  await discord(staffId, common)('/api/order-intake', 403);
  await guest('/api/auth/login', 401, employee);
  await admin('/api/accounts/' + user.id, 200, { active: true }, 'PATCH');
  await staff('/api/auth/me', 401);
  await login(employee);
});

test('비밀번호 변경은 다른 기기의 세션을 폐기하고 만료·반복 실패를 처리한다', async t => {
  const { db, guest, client, owner, setup, login } = await boot(t);
  const original = client(cookieOf(await setup()));
  const laptop = await login(owner);
  const replacement = { ...owner, password: secret() };
  await laptop('/api/auth/password', 400, { currentPassword: 'wrong', password: replacement.password });
  const renewed = client(cookieOf(await laptop('/api/auth/password', 200, {
    currentPassword: owner.password, password: replacement.password })));
  await original('/api/auth/me', 401);
  await laptop('/api/auth/me', 401);
  await renewed('/api/auth/me', 200);
  await guest('/api/auth/login', 401, owner);
  await login(replacement);
  db.prepare('UPDATE staff_sessions SET expires_at=0').run();
  await renewed('/api/auth/me', 401);
  for (let i=0; i<10; i++) await guest('/api/auth/login', 401, owner);
  await guest('/api/auth/login', 429, owner);
});
