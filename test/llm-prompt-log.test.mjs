import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from './fixtures/business-app.mjs';
import { encryptedTestDatabase } from './fixtures/encrypted-test-db.mjs';
import { destination, launchScenario, naverOrder, json, multipart, workbook } from './fixtures/dispatch-carryover.mjs';
import { openDatabase } from '../lib/database.mjs';
import { promptReport } from '../scripts/read-llm-prompts.mjs';
import { callLlm } from '../lib/llm.mjs';
import { attachPromptLog, beginPromptLog, prunePromptLogs, readPromptLog, scheduledPromptContext } from '../lib/llm-prompt-log.mjs';

const mocked = create => ({ responses: { create } });
const purpose = { purposeCode: 'product_names', itemCount: 1 };
const request = { model: 'mock', instructions: '가상 지침', input: { phone: destination.tel1, baseAddress: destination.baseAddress } };
const answer = { model: 'mock-v2', _request_id: 'req_123', usage: { input_tokens: 31, output_tokens: 5 }, output_text: '응답본문제외' };

function storage(t) {
  const file = encryptedTestDatabase();
  t.after(async () => {
    await file.close?.();
    file.dispose();
  });
  const directory = file.databasePath + '.llm-prompts';
  const day = () => readdirSync(directory).find(name => name.endsWith('.jsonl.enc')).slice(0, 10);
  const read = (key = file.databaseKey) => Array.fromAsync(readPromptLog(file.databasePath, key, day()));
  return Object.assign(file, { read, directory, path: () => join(directory, day() + '.jsonl.enc') });
}

test('전송 직전 가드 통과 본문, 호출 번호, 소요 시간과 토큰은 남기고 응답, 인증, 원문은 제외한다', async t => {
  const file = storage(t);
  const db = openDatabase(file.databasePath, file.databaseKey);
  file.close = () => db.close();
  let sent;
  const model = mocked(async input => {
    sent = input;
    assert.equal((await file.read()).length, 1);
    return answer;
  });
  await scheduledPromptContext('test-job', () => callLlm(db, purpose, model, request));
  const [start, end] = await file.read();
  assert.equal(start.callId, db.prepare('SELECT id FROM llm_calls').get().id);
  assert.equal(start.attemptId, end.attemptId);
  assert.equal(start.requestId, end.requestId);
  const [summary] = await promptReport([start, end]);
  assert.ok(!summary.prompt);
  assert.match(summary.sendingAt, /\+09:00$/);
  assert.deepEqual(await promptReport([start, end], { issues: true }), []);
  assert.deepEqual((await promptReport([start, end], { callId: start.callId }))[0].prompt, start.prompt);
  assert.equal(start.guard.policy, 'fields');
  assert.equal(start.source, 'schedule');
  assert.equal(start.job, 'test-job');
  assert.deepEqual(start.flags, []);
  assert.deepEqual(start.prompt, { instructions: sent.instructions, input: sent.input });
  assert.ok(start.prompt.input.includes('****'));
  assert.equal(end.status, 'succeeded');
  assert.equal(end.providerRequestId, answer._request_id);
  assert.equal(end.inputTokens, 31);
  assert.equal(end.outputTokens, 5);
  assert.ok(end.elapsedMs >= 0 && Date.parse(end.at) >= Date.parse(start.at));
  for (const v of [destination.tel1, destination.baseAddress, answer.output_text]) assert.ok(!JSON.stringify([start, end]).includes(v));
  assert.ok(!readFileSync(file.path()).includes('가상 지침'));
  await assert.rejects(file.read(randomBytes(32)), /로그 파일/);
  const data = readFileSync(file.path(), 'utf8');
  writeFileSync(file.path(), (data[0] === 'X' ? 'Y' : 'X') + data.slice(1));
  await assert.rejects(file.read(), /로그 파일/);
});

test('디스코드 지시와 도구 결과를 함께 추적하며 같은 대화의 호출을 구분한다', async t => {
  const file = storage(t);
  const { app, bot, read } = await launchScenario(t);
  attachPromptLog(app.locals.db, file.databasePath, file.databaseKey);
  await bot('주문 확인 ' + destination.tel1, [['get_shipping_board', { date: '2026-12-05', batchId: null, registeredAt: null, search: null }], '확인했습니다.']);
  const calls = (await file.read()).filter(r => r.event === 'sending');
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.source, 'discord');
    assert.equal(call.api, 'POST /api/discord/agent-step');
    assert.equal(call.guard.policy, 'agent');
    assert.ok(call.prompt.instructions && call.prompt.tools.length);
    assert.deepEqual(call.flags, []);
    assert.match(call.prompt.input[0].content, /010-0000-\*{4}/);
    assert.ok(!JSON.stringify(call).includes(destination.tel1));
  }
  assert.ok(calls[1].prompt.input.some(i => i.type === 'function_call_output'));
  assert.ok(calls[0].traceId);
  assert.equal(calls[0].traceId, calls[1].traceId);
  assert.notEqual(calls[0].callId, calls[1].callId);
  const date = file.path().split(/[/\\]/).at(-1).slice(0, 10);
  const usage = await read('/api/llm/usage?from=' + date + '&to=' + date);
  assert.equal(usage.records.length, 2);
  assert.ok(!JSON.stringify(usage).includes('010-0000-'));
});

test('동시 웹 요청의 API 경로와 업무 요청 ID를 보존하고 검색어와 쿠키는 기록하지 않는다', async t => {
  const file = storage(t);
  let serial = 0;
  const client = mocked(async request => ({ output_text: JSON.stringify({ items: JSON.parse(request.input).map(row => ({
    id: row.id, cleanedName: '가상 상품', needsAttention: false, note: '',
  })) }) }));
  const app = createApp({ ...file, client, apiKey: '', discordConfig: null, publicOrigin: '',
    naver: { listNewOrders: async () => ({ orders: [naverOrder(++serial)] }) } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  file.close = async () => { await new Promise(resolve => server.close(resolve)); app.locals.db.close(); };
  const base = 'http://127.0.0.1:' + server.address().port;
  const opts = json('POST', {});
  opts.headers = { ...opts.headers, cookie: 'never-record-this' };
  const excel = workbook('원본.xlsx', [['상품명', '옵션명', '수량'], ['별도 원본', '가상 옵션', 1]]);
  const uploaded = await fetch(base + '/api/import', multipart({}, [['files', excel]]));
  assert.equal(uploaded.status, 201);
  const { batch } = await uploaded.json();
  const [collect, normalize] = await Promise.all([
    fetch(base + '/api/order-intake/collect?q=never-record-this', opts),
    fetch(base + '/api/batches/' + batch.id + '/normalize', opts),
  ]);
  assert.equal(collect.status, 200, await collect.text());
  assert.equal(normalize.status, 200, await normalize.text());
  const records = await file.read();
  assert.equal(records.length, 4);
  for (const [route, result] of [['/api/order-intake/collect', collect], ['/api/batches/:id/normalize', normalize]]) {
    const both = records.filter(r => r.api === 'POST ' + route);
    assert.deepEqual(both.map(r => r.event), ['sending', 'finished']);
    for (const record of both) {
      assert.equal(record.source, 'web');
      assert.ok(record.action);
      assert.equal(record.requestId, result.headers.get('x-request-id'));
    }
  }
  assert.ok(!JSON.stringify(records).includes('never-record-this'));
  const excel2 = workbook('가상 쿠팡.xlsx', [
    ['주문번호', '묶음배송번호', '옵션ID', '등록상품명', '구매수(수량)', '수취인이름', '수취인주소', '우편번호', '수취인전화번호', '운송장번호', '출고일(발송일)'],
    ['123', '456', '789', '가상 쿠팡 베개', 1, destination.name, destination.baseAddress, destination.zipCode, destination.tel1, '', ''],
  ]);
  const coupang = await fetch(base + '/api/order-intake/coupang', multipart({}, [['file', excel2]]));
  assert.equal(coupang.status, 200, await coupang.text());
  const last = (await file.read()).at(-2);
  assert.equal(last.api, 'POST /api/order-intake/coupang');
  assert.equal(last.requestId, coupang.headers.get('x-request-id'));
  assert.ok(!JSON.stringify(last).includes(destination.tel1));
});

test('가드 차단과 제공자 실패를 구분하고 허용된 주소 검사만 예외로 표시한다', async t => {
  const file = storage(t);
  const db = openDatabase(file.databasePath, file.databaseKey);
  file.close = () => db.close();
  const client = mocked(async () => { throw Object.assign(new Error('응답오류본문'), { status: 429 }); });
  await assert.rejects(callLlm(db, purpose, client, { ...request, metadata: { secret: '차단본문' } }));
  await assert.rejects(callLlm(db, purpose, client, request));
  await callLlm(db, { purposeCode: 'invoice_addresses', itemCount: 1 }, mocked(async () => answer), {
    model: 'mock', text: { format: { name: 'invoice_addresses' } },
    input: [{ id: 0, dispatchAddress: destination.baseAddress, courierAddress: destination.baseAddress }],
  });
  const rows = await file.read();
  assert.deepEqual(rows.map(r => r.status || r.event), ['blocked', 'sending', 'failed', 'sending', 'succeeded']);
  assert.equal(rows[2].failedAt, 'provider');
  assert.equal(rows[2].httpStatus, 429);
  assert.equal(rows[3].guard.policy, 'address_only');
  assert.deepEqual(rows[3].flags, []);
  assert.ok(rows[3].prompt.input.includes(destination.baseAddress));
  assert.doesNotMatch(JSON.stringify(rows), /차단본문|응답오류본문/);
});

test('가드 통과 표식 누락과 노출 의심을 감지하고 만료 파일만 정리한다', async t => {
  const file = storage(t);
  const db = {};
  attachPromptLog(db, file.databasePath, file.databaseKey);
  const warn = t.mock.method(console, 'warn', () => {});
  const event = beginPromptLog(db, { callId: 42 });
  const secret = 'sk-virtualSecret123456789';
  event.sending({ instructions: secret, input: [{ content: destination.baseAddress + ' ' + destination.tel1 + ' 공동현관 #9231#' },
    { type: 'reasoning', encrypted_content: 'excludedBlob' }] });
  const [row] = await file.read();
  for (const flag of ['missing_guard', 'address', 'phone', 'access_code', 'credential_redacted']) assert.ok(row.flags.includes(flag), flag);
  assert.doesNotMatch(JSON.stringify(row), /virtualSecret|excludedBlob/);
  assert.equal(warn.mock.callCount(), 1);
  assert.ok(!JSON.stringify(warn.mock.calls[0].arguments).includes(destination.tel1));
  const [issue] = await promptReport([row], { issues: true });
  assert.equal(issue.status, 'unfinished');
  assert.ok(!issue.prompt);
  const expired = join(file.directory, '2001-01-01.jsonl.enc'), other = join(file.directory, 'other.txt');
  writeFileSync(expired, '');
  writeFileSync(other, '');
  prunePromptLogs(db);
  assert.ok(!existsSync(expired) && existsSync(other) && existsSync(file.path()));
});

test('로그 기록 장애에도 가드와 업무는 유지하고 원문은 콘솔에 쓰지 않는다', async t => {
  const file = storage(t);
  const db = openDatabase(file.databasePath, file.databaseKey);
  file.close = () => db.close();
  writeFileSync(file.directory, 'blocked');
  const warn = t.mock.method(console, 'warn', () => {});
  let count = 0;
  await callLlm(db, purpose, mocked(async input => {
    assert.ok(!JSON.stringify(input).includes(destination.tel1));
    count++;
    return answer;
  }), request);
  assert.equal(count, 1);
  assert.ok(warn.mock.callCount() > 0);
  assert.ok(!JSON.stringify(warn.mock.calls.map(r => r.arguments)).includes(destination.tel1));
});
