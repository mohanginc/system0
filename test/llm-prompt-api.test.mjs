import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { callLlm } from '../lib/llm.mjs';
import { encryptedTestDatabase } from './fixtures/encrypted-test-db.mjs';

process.env.SYSTEM0_ENV_FILE = join(tmpdir(), 'absent-system0-' + randomUUID());
process.env.DISCORD_ENV_FILE = process.env.SYSTEM0_ENV_FILE;
const { createApp } = await import('../server.mjs');
const secret = () => randomBytes(24).toString('base64url');
const cookie = response => ({ cookie: response.headers.get('set-cookie').split(';')[0] });
const date = days => new Date(Date.now() + days * 86400000 + 9 * 3600000).toISOString().slice(0, 10);

test('프롬프트 목록과 상세는 로그인한 웹 관리자만 최근 7일 범위에서 조회한다', async t => {
  const file = encryptedTestDatabase();
  const token = secret(), discordKey = secret(), guild = '111111111111111111', actor = '222222222222222222';
  const common = '333333333333333333', privateRoom = '444444444444444444';
  const discordConfig = { secret: discordKey, guildId: guild, channelIds: [common, privateRoom], adminChannelId: privateRoom,
    userIds: [actor], plainMessageChannelIds: [common] };
  const app = createApp({ ...file, adminSetupToken: token, publicOrigin: '', apiKey: '', client: null, naver: {}, discordConfig });
  file.databaseKey.fill(0); // createConfiguredApp clears the database key immediately after startup.
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    app.locals.db.close();
    file.dispose();
  });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  async function request(headers, path, expected, body, method = body ? 'POST' : 'GET') {
    const res = await fetch(base + path, { method, redirect: 'manual',
      headers: { origin: base, 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    assert.equal(res.status, expected, method + ' ' + path + ' ' + res.status);
    assert.match(res.headers.get('cache-control') || '', /no-store/);
    return res;
  }
  const setup = await request({}, '/api/auth/setup', 200, { token, username: 'test.owner', name: '가상 관리자', password: secret() });
  const admin = cookie(setup), id = (await setup.json()).user.id;
  const staffLogin = { username: 'test.staff', password: secret() };
  await request(admin, '/api/accounts', 201, { ...staffLogin, name: '가상 직원' });
  const staff = cookie(await request({}, '/api/auth/login', 200, staffLogin));
  await request(admin, '/api/accounts/' + id, 200, { addDiscord: { discordId: actor } }, 'PATCH');
  const discord = channel => ({ 'X-System0-Discord-Key': discordKey, 'X-System0-Discord-Guild': guild,
    'X-System0-Discord-Actor': actor, 'X-System0-Discord-Channel': channel, 'X-System0-Discord-Trace': '555555555555555555' });
  await request(discord(common), '/api/order-intake', 200);
  await request(discord(privateRoom), '/api/llm/purposes', 200);

  const marker = '가상 지침 ' + randomUUID();
  const sent = [];
  const model = { responses: { create: async payload => {
    sent.push(payload);
    return { output_text: '비공개 모델 응답', usage: { input_tokens: 12, output_tokens: 8 } };
  } } };
  const root = '/api/llm/prompts', day = '?date=' + date(0);
  for (const instructions of [marker, '다른 가상 지침']) {
    await callLlm(app.locals.db, { purposeCode: 'product_names', itemCount: 1 }, model, {
      model: 'fake', instructions, input: { phone: '010-0000-1234', baseAddress: '가상 주소 원문' },
    });
  }
  const list = await (await request(admin, root + day, 200)).json();
  assert.equal(list.records.length, 2);
  assert.ok(list.records.every(row => !Object.hasOwn(row, 'prompt')));
  assert.doesNotMatch(JSON.stringify(list), /가상 지침|비공개 모델 응답|010-0000|가상 주소 원문/);
  const summary = list.records.find(row => row.callId === 1);
  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.guard.policy, 'fields');
  assert.match(summary.sendingAt, /\+09:00$/);
  const detail = root + '/' + summary.attemptId + day;
  const { record } = await (await request(admin, detail, 200)).json();
  assert.equal(record.attemptId, summary.attemptId);
  assert.equal(record.prompt.instructions, marker);
  assert.equal(record.prompt.input, sent[0].input);
  assert.match(record.prompt.input, /010-0000-\*{4}/);
  assert.doesNotMatch(JSON.stringify(record), /다른 가상 지침|비공개 모델 응답|010-0000-1234|가상 주소 원문/);

  const access = app.locals.db.prepare("SELECT staff_id, details_json FROM work_audit WHERE action = 'llm.prompt.view'").all();
  assert.equal(access.length, 1);
  assert.equal(access[0].staff_id, String(id));
  assert.deepEqual(JSON.parse(access[0].details_json), { date: date(0), attemptId: summary.attemptId, callId: summary.callId });

  for (const path of [root + day, detail]) {
    await request({}, path, 401);
    for (const denied of [staff, discord(common), discord(privateRoom)]) await request(denied, path, 403);
  }
  const oldest = '?date=' + date(-6);
  assert.deepEqual((await (await request(admin, root + oldest, 200)).json()).records, []);
  for (const invalid of [date(-7), date(1), 'not-a-date']) {
    await request(admin, root + '?date=' + invalid, 400);
    await request(admin, root + '/' + summary.attemptId + '?date=' + invalid, 400);
  }
  await request(admin, root + '/malformed' + day, 400);
  await request(admin, root + '/' + randomUUID() + day, 404);
  await request(admin, root + '/' + summary.attemptId + oldest, 404);
});
