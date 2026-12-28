import assert from 'node:assert/strict';
import test from 'node:test';
import { inputGuardrail, toolGuardrail } from '../lib/llm-guardrails.mjs';
import { discordAgentStep } from '../lib/discord-invoice-agent.mjs';
import { initializeDiscordWorkflow } from '../lib/discord-workflow.mjs';
import { callLlm } from '../lib/llm.mjs';
import { openDatabase } from '../lib/database.mjs';
import { destination, launchScenario } from './fixtures/dispatch-carryover.mjs';

const { name, tel1, baseAddress, detailedAddress } = destination;
const source = ['전화 주문 등록', '수취인: ' + name, '연락처: ' + tel1, '기본주소: ' + baseAddress,
  '상세주소: ' + detailedAddress, '메모: 공동현관 #839271#', '가상 상품 1개 27000원'].join('\n');
const shipping = { recipient: name, phone: '010-0000-****', baseAddress: '****[기본주소1]',
  detailedAddress: '****[상세주소1]', postalCode: null, memo: '공동현관 ****[출입1]' };
const manual = { workDate: null, shipping, product: { name: '가상 상품', quantity: 1 }, paymentAmount: 27000 };
const request = content => [{ role: 'user', content }];
const call = args => ({ name: 'create_manual_order', call_id: 'call_1', arguments: JSON.stringify(args) });
const guard = input => inputGuardrail('discord_requests', { tools: [], input });
const maskModelFields = async input => (await inputGuardrail('normal', { input })).request.input;

test('디스코드의 마스킹 표시는 수동 주문 저장에만 원문으로 복원한다', async t => {
  const { bot, read } = await launchScenario(t);
  const masked = (await guard(request(source))).request.input[0].content;
  for (const value of Object.values(shipping).filter(Boolean)) assert.ok(masked.includes(value));
  const reply = await bot(source, [['create_manual_order', manual], result => {
    assert.equal(result.ok, true);
    return '등록했습니다.';
  }]);
  assert.match(reply.content, /등록/);
  const { orders } = await read('/api/order-intake?view=management');
  assert.equal(orders.length, 1);
  assert.deepEqual(orders[0].shipping, { recipient: name, phone: tel1, baseAddress, detailedAddress,
    postalCode: '', memo: '공동현관 #839271#' });
});

test('과거 발화, 첨부 이름, 직전 도구 인수와 결과, 상품 옵션을 모두 가리고 원본은 유지한다', async () => {
  const item = { productOrderId: '202612130000007', trackingNumber: '45694170007', recipient: name,
    tracking: { review: { courierAddress: baseAddress, dispatchAddress: detailedAddress } },
    phone: tel1, memo: '공동현관 839271', optionName: '연락처 ' + tel1 };
  const args = { ...manual, shipping: { ...shipping, baseAddress, detailedAddress, phone: tel1 } };
  const input = [...request({ text: source, attachments: [{ name: tel1 + '.xlsx', size: 10 }],
    conversation: { todayTurns: [{ userText: source, botText: source }] } }),
    { type: 'function_call', ...call(args) },
    { type: 'function_call_output', call_id: 'call_1', output: JSON.stringify(item) }];
  const original = structuredClone(input);
  const { request: guarded, context } = await guard(input);
  const encoded = JSON.stringify({ guarded, context });
  for (const value of [baseAddress, detailedAddress, tel1, '839271']) assert.ok(!encoded.includes(value));
  for (const value of [name, item.productOrderId, item.trackingNumber, '010-0000-****.xlsx']) assert.ok(encoded.includes(value));
  assert.deepEqual(input, original);
  assert.equal(JSON.parse(await maskModelFields(item)).optionName, '연락처 010-0000-****');
});

test('다른 발화의 마스킹 값, 같은 앞번호, 주소 누락, 다른 필드의 표시는 저장을 거절한다', async () => {
  const prepare = async text => {
    const { context } = await guard(request({ text, conversation: { turns: [{ userText: source, botText: '' }] } }));
    return ({ name, arguments: json }) => toolGuardrail(name, JSON.parse(json), {}, () => true, text, context.references);
  };
  for (const text of ['방금 정보로 해 줘', source + '\n다른 번호 010-0000-7654']) {
    const step = await prepare(text);
    assert.throws(() => step(call(manual)), /배송 정보/);
  }
  const step = await prepare(source);
  for (const bad of [{ baseAddress: '****[주소8]' }, { detailedAddress: null }, { memo: null }, { phone: '010-1111-****' },
    { baseAddress: shipping.detailedAddress }, { baseAddress: '가상 상품' }]) {
    assert.throws(() => step(call({ ...manual, shipping: { ...shipping, ...bad } })), /배송 정보/);
  }
  for (const tool of ['save_order_delivery', 'save_box_delivery']) {
    const restored = step({ name: tool, arguments: JSON.stringify(shipping) });
    assert.deepEqual([restored.phone, restored.baseAddress, restored.detailedAddress], [tel1, baseAddress, detailedAddress]);
  }
  assert.deepEqual(step({ name: 'read_order_management', arguments: JSON.stringify(shipping) }), shipping);
});

test('수동·교환 주문번호 안의 지번 형태는 보존하고 실제 주소와 연락처는 가린다', async () => {
  const id = 'fb15f31f-7209-4d46-815e-71885e31b55a';
  const task = 'M-' + id + '의 선물 세트와 X-' + id + '도 같이 포장하고 로젠 파일도 링크해줘.';
  const { request: outbound, context } = await guard(request(task + ' 주소 46-815, 전화 010-9001-0001, 공동현관 2345*'));
  assert.equal(outbound.input[0].content, task + ' 주소 ****[주소1], 전화 010-9001-****, 공동현관 ****[출입1]');
  assert.deepEqual(context.references.map(r => r.kind), ['주소', '전화', '출입']);
});

test('배송지에 관한 업무 지시와 상품주문번호·송장번호를 유지한다', async () => {
  for (const text of ['첫 번째 송장 04550000001, 두 번째 송장 04550000009', '배송지 확인 필요 1건 송장 45694170007로 연결해줘', '주소 확인된 202612130000007을 발송해줘']) {
    assert.equal(await maskModelFields(text), text);
  }
  assert.equal(await maskModelFields('전화 +1 312 555 0123'), '전화 +1 312 555 ****');
});


test('새 용도도 기본 마스킹하고, 주소 예외 오용과 깨진 도구 결과는 모델 호출 전에 중단한다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.prepare('INSERT INTO llm_purposes (code,name) VALUES (?,?)').run('new_feature', '검증');
  const packets = [];
  const provider = { responses: { create: async packet => { packets.push(packet); return {}; } } };
  const send = (req, purposeCode = 'new_feature') =>
    callLlm(db, { purposeCode, itemCount: 1 }, provider, { model: 'local', ...req });
  const input = { shipping: { phone: tel1, baseAddress, detailedAddress }, note: source, recipient: name };
  await send({ input, store: true });
  await send({ input: JSON.stringify(input) });
  assert.equal(packets.length, 2);
  assert.deepEqual(packets[0], packets[1]);
  assert.equal(packets[0].store, false);
  assert.deepEqual(JSON.parse(packets[0].input).shipping, { phone: '010-0000-****', baseAddress: '****', detailedAddress: '****' });
  for (const invalid of [
    { tools: [], input: [...request(source), { type: 'function_call_output', call_id: 'x', output: '{"phone":"' + tel1 }] },
    { tools: [], input: [...request(source), { type: 'function_call', call_id: 'x', name: 'x', arguments: tel1 }] },
    { previous_response_id: 'not_checked', input },
  ]) await assert.rejects(send(invalid), { code: 'llm_guard_blocked' });
  await assert.rejects(send({ input: [input] }, 'invoice_addresses'), { code: 'llm_guard_blocked' });
  await assert.rejects(send({ input: [input] }, 'dispatch_addresses'), { code: 'llm_guard_blocked' });
  assert.equal(packets.length, 2);
});

test('일반업무에서 노출하지 않은 도구와 허용된 도구의 관리자 전용 작업도 거절한다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  initializeDiscordWorkflow(db);
  const step = async (name, args) => discordAgentStep(db, { today: '2026-12-25', input: request('요청') },
    { responses: { create: async () => ({ output: [{ type: 'function_call', ...call(args), name }] }) } }, 'local', true);
  await assert.rejects(step('read_sales_settlement', {}), { code: 'discord_scope_denied' });
  await assert.rejects(step('handoff_work_to_web', { task: 'product_create' }), /입력값/);
  assert.equal((await step('handoff_work_to_web', { task: 'order_manual_cancel' })).output.length, 1);
});

test('배송지 수정에서 다른 필드값으로 주소를 대체할 수 없다', async () => {
  const message = '배송지: ' + baseAddress + '\n상품: 쿠션';
  const { context } = await guard(request(message));
  for (const tool of ['save_order_delivery', 'save_box_delivery']) {
    assert.throws(() => toolGuardrail(tool, { baseAddress: '쿠션' }, {}, () => true, message, context.references), /배송 정보/);
  }
});

test('공백이 섞인 현관 안내와 국제 연락처 뒤의 주문 수량을 구분한다', async () => {
  for (const note of ['현관 비밀번호 * 1234 #', '공동현관에서 #6123 누르고 들어오세요', '현관 비밀번호는 별표 9245 우물정자']) {
    assert.doesNotMatch(await maskModelFields(note), /\d/);
  }
  assert.equal(await maskModelFields('+1 312 555 0101 2개'), '+1 312 555 **** 2개');
});

test('로컬 주소 검출이 실패하면 모델로 원문을 보내지 않는다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let sent = 0;
  const client = { responses: { async create() { sent++; return {}; } } };
  // Malformed UTF-16 forces the actual detector to reject the input before inference.
  await assert.rejects(callLlm(db, { purposeCode: 'product_names', itemCount: 1 }, client,
    { model: 'local', input: [{ id: 1, optionName: baseAddress + '\ud800' }] }), { code: 'address_ner_unavailable' });
  assert.equal(sent, 0);
});
