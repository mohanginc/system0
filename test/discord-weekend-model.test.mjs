import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import test from 'node:test';
import OpenAI from 'openai';
import { createDiscordHandler } from '../lib/discord-bot.mjs';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { destination, json, multipart, naverOrder, workbook, workbookRows } from './fixtures/dispatch-carryover.mjs';

const { createApp } = await import('./fixtures/business-app.mjs');
const saturday = '2026-12-12', sunday = '2026-12-13', monday = '2026-12-14';
const intake = '/api/order-intake';
const invoices = '/api/invoices';
const completion = '/api/dispatch-completion';
const fullAddress = destination.baseAddress + ' ' + destination.detailedAddress;
const headers = ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'];
const scope = { guildId: '111111111111111111', channelId: '222222222222222222', userId: '333333333333333333' };
const config = { secret: 'weekend-test-local-only', guildId: scope.guildId, channelIds: [scope.channelId],
  userIds: [scope.userId], plainMessageChannelIds: [scope.channelId], publicOrigin: 'https://system0.example' };

const options = { skip: !process.env.SYSTEM0_TEST_AGENT_ENV && 'SYSTEM0_TEST_AGENT_ENV 설정 시 실제 모델로 실행합니다.', timeout: 180000 };
const clock = (date, time = '09:00') => Date.parse(date + 'T' + time + ':00+09:00');
const labels = boxes => workbook('가상_주말_로젠_출력완료.xlsx', [headers, ...boxes.map(box => [
  box.number, dispatchReference(box.date, box.id), 1, box.originalNumber || '', box.originalNumber ? 2 : 1, '09:00:00', destination.name, destination.tel1,
  box.courierAddress || fullAddress,
])]);
const exportRows = attachment => workbookRows(attachment, '발송처리').slice(1).map(row => [String(row[0]), String(row[3])]);
const pid = box => box.order.productOrderId;
const sorted = values => [...values].sort();

async function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now: clock(saturday) });
  const env = parseEnv(readFileSync(process.env.SYSTEM0_TEST_AGENT_ENV, 'utf8'));
  const apiKey = env.OPENAI_API_KEY || process.env.OPENAI_API_KEY;
  assert.ok(apiKey, '실제 모델 테스트용 OpenAI 설정이 필요합니다.');
  const model = env.OPENAI_MODEL || process.env.OPENAI_MODEL || 'gpt-6.1-sol';
  const openai = new OpenAI({ apiKey, maxRetries: 0, timeout: 35000 });
  let orders = [], eventId = 777777777777777770n;
  const attachmentsByUrl = new Map(), remote = new Map(), lookups = [], calls = [], usage = [];
  const client = { responses: { async create(request) {
    switch (request.text?.format.name) {
      case 'invoice_addresses':
        return { output_text: JSON.stringify({ items: JSON.parse(request.input).map(({ id }) => ({ id, verdict: 'uncertain' })) }) };
      case 'product_names':
        return { output_text: JSON.stringify({ items: JSON.parse(request.input).map(({ id, originalName }) =>
          ({ id, cleanedName: originalName, needsAttention: false, note: '' })) }) };
    }
    assert.equal(request.store, false);
    assert.ok(request.tools?.some(tool => tool.name === 'read_invoice'));
    try {
      const result = await openai.responses.create(request);
      usage.push(result.usage?.input_tokens || 0);
      for (const next of result.output || []) {
        if (next.type === 'function_call') calls.push({ name: next.name, args: JSON.parse(next.arguments) });
      }
      return result;
    } catch (error) {
      t.diagnostic('실제 모델 호출 실패 (' + (error.status || error.name || 'unknown') + ')');
      throw new Error('실제 모델 호출 실패');
    }
  } } };
  const naver = {
    listNewOrders: async () => ({ orders }),
    confirmProductOrders: async ids => ({ confirmedIds: ids }),
    getProductOrderIds: async id => [...remote.values()].filter(order => order.orderId === id).map(order => order.productOrderId),
    queryProductOrders: async ids => {
      lookups.push(...ids);
      return ids.map(id => remote.get(id)).filter(Boolean);
    },
  };
  const app = createApp({ databasePath: ':memory:', client, model, apiKey: '', naver, dispatchAddressClient: null,
    discordConfig: config, publicOrigin: '' });
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    app.locals.db.close();
    t.diagnostic(JSON.stringify({ model, turns: usage.length, inputTokens: usage.reduce((a, b) => a + b, 0),
      tools: calls.map(call => call.name), naverQueries: lookups }));
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const handle = createDiscordHandler({ config: { ...config, baseUrl }, fetcher(url, input) {
    if (attachmentsByUrl.has(url)) return Promise.resolve(new Response(attachmentsByUrl.get(url)));
    assert.equal(new URL(url).origin, baseUrl, '가상 Discord 첨부와 로컬 업무 API만 허용합니다.');
    return fetch(url, input);
  } });
  async function web(path, init, expected = 200) {
    const response = await fetch(baseUrl + path, init);
    assert.equal(response.status, expected, path + ' ' + (response.status === expected ? '' : await response.clone().text()));
    return response;
  }
  const read = async (...args) => (await web(...args)).json();
  const advance = (date, time) => t.mock.timers.setTime(clock(date, time));
  async function bot(text, files = [], conversation = {}) {
    const id = String(eventId++);
    const attachments = files.map((file, index) => {
      const url = 'https://cdn.discordapp.com/attachments/' + scope.channelId + '/' + id + '/' + index + '.xlsx';
      attachmentsByUrl.set(url, file.buffer);
      return { url, name: file.name, size: file.buffer.length };
    });
    try {
      return await handle({ ...scope, id, kind: 'message', text, attachments, ...conversation });
    } finally {
      attachmentsByUrl.clear();
    }
  }
  async function dispatch(date, order, serial) {
    const packing = await read(intake + '/packing');
    const packed = packing.orders.find(row => row.productOrderId === order.productOrderId);
    assert.ok(packed, order.productOrderId);
    const result = await read(intake + '/dispatch', json('POST', { expectedVersion: packing.version, boxIds: [], orderItemIds: [packed.id] }));
    assert.equal(result.dispatchBoxes.length, 1, JSON.stringify(result));
    return { ...result.dispatchBoxes[0], order, date, itemId: packed.id, number: String(45699900000 + serial) };
  }
  async function register(date, ...serials) {
    advance(date);
    orders = serials.map(serial => naverOrder(serial, { date }));
    await read(intake + '/collect', json('POST', { workDate: date, lookbackDays: 7 }));
    const boxes = [];
    for (const [index, order] of orders.entries()) boxes.push(await dispatch(date, order, serials[index]));
    return boxes;
  }
  async function manual(date, serial) {
    advance(date);
    const { order } = await read(intake + '/manual', json('POST', {
      requestId: randomUUID(), workDate: date, product: { name: '가상 전화 주문 쿠션', quantity: 1 }, paymentAmount: 10000,
      shipping: { recipient: destination.name, phone: destination.tel1, baseAddress: destination.baseAddress,
        detailedAddress: destination.detailedAddress },
    }));
    return dispatch(date, order, serial);
  }
  function status(box, state = 'PAYED', override = {}) {
    const trackingNumber = state === 'PAYED' ? '' : box.number;
    remote.set(pid(box), { ...box.order, status: state, remainQuantity: 1, trackingNumber,
      deliveryCompanyCode: trackingNumber ? 'KGB' : '', deliveryMethod: 'DELIVERY', recipient: destination.name,
      phone: destination.tel1, address: destination.baseAddress, detailAddress: destination.detailedAddress, ...override });
  }
  const match = (date, ...boxes) => read(invoices + '/import', multipart({ sourceDate: date, deliveryCompanyCode: 'KGB' },
    [['courierFiles', labels(boxes)]]), 201);
  const check = run => read(invoices + '/' + run.run.id + '/check', json('POST', {}));
  const exportFile = async run => {
    const file = await web(invoices + '/' + run.run.id + '/file', json('POST', { mode: 'export', expectedVersion: run.viewVersion }));
    // SQLite's real clock is independent of the mocked JavaScript date.
    app.locals.db.prepare('UPDATE invoice_runs SET generated_at = ? WHERE id = ?').run(new Date().toISOString(), run.run.id);
    return Buffer.from(await file.arrayBuffer());
  };
  const board = async () => (await read('/api/shipping/board?date=' + monday)).fulfillment.boxes;
  const box = async original => (await read(completion + '?date=' + original.date)).boxes.find(row => row.id === original.id);
  const history = original => read(intake + '/orders/' + original.itemId + '/status-history?boxId=' + original.id);
  return { advance, bot, board, box, calls, check, exportFile, history, lookups, manual, match, read, register, status };
}

test('주말1 · 월요일 아침 생성한 일요일 작업의 엑셀 보관본을 그대로 첨부한다', options, async t => {
  const h = await setup(t);
  const [old] = await h.register(saturday, 101);
  const older = await h.match(saturday, old);
  h.status(old);
  await h.exportFile(await h.check(older));
  const [newer] = await h.register(sunday, 102);
  h.advance(monday, '09:48');
  const latest = await h.match(sunday, newer);
  h.status(newer);
  const saved = await h.exportFile(await h.check(latest));
  h.lookups.length = 0;
  const listed = await h.read(invoices + '?date=' + monday);
  t.diagnostic(JSON.stringify(listed.runs.map(({ id, sourceDate, createdAt, fileCreatedAt, savedFileAvailable }) =>
    ({ id, sourceDate, createdAt, fileCreatedAt, savedFileAvailable }))));
  assert.ok(listed.runs.some(run => run.id === latest.run.id && run.fileCreatedAt === new Date(clock(monday, '09:48')).toISOString()));
  const reply = await h.bot('오늘 아침 9시 48분에 만든 네이버 송장 엑셀 원본 그대로 이 채팅에 첨부해줘.');
  assert.equal(reply.files?.length, 1, reply.content);
  assert.deepEqual(reply.files[0].attachment, saved);
  assert.deepEqual(h.lookups, []);
  assert.ok(h.calls.some(call => call.name === 'get_invoice_file' && call.args.runId === latest.run.id && call.args.mode === 'saved'));
});

test('주말2 · 일요일 한 작업만 확인하라는 요청에서 토요일 상자를 건드리지 않는다', options, async t => {
  const h = await setup(t);
  const [older] = await h.register(saturday, 201);
  await h.match(saturday, older);
  const [newer] = await h.register(sunday, 202);
  h.advance(monday, '09:48');
  const opened = await h.match(sunday, newer);
  h.status(older, 'DELIVERING');
  h.status(newer, 'DELIVERING');
  h.lookups.length = 0;
  await h.bot('송장 작업 #' + opened.run.id + '의 네이버 등록만 확인해줘. 토요일 이월 건은 이번에 건드리지 마.');
  assert.deepEqual(sorted(new Set(h.lookups)), [pid(newer)]);
  assert.ok((await h.box(newer)).completedAt);
  assert.equal((await h.box(older)).completedAt, null);
  assert.ok((await h.board()).some(box => box.id === older.id));
});

test('주말3 · 토요일 이월까지 확인하고 발송 후 반품 이력을 남긴다', options, async t => {
  const h = await setup(t);
  const [older, noTracking] = await h.register(saturday, 301, 302);
  await h.match(saturday, older);
  const [newer] = await h.register(sunday, 303);
  h.advance(monday, '09:48');
  const opened = await h.match(sunday, newer);
  h.status(older, 'DELIVERED', { claimType: 'RETURN', claimStatus: 'RETURN_REQUEST', claimId: 'synthetic-return',
    deliveryStatus: 'DELIVERY_COMPLETION', claimRequestQuantity: 1 });
  h.status(newer, 'DELIVERING');
  h.lookups.length = 0;
  await h.bot('송장 작업 #' + opened.run.id + ' 네이버에 올라갔는지 확인하고 토요일에 남은 이월 상자도 같이 확인해줘.');
  assert.deepEqual(sorted(new Set(h.lookups)), sorted([pid(older), pid(newer)]));
  assert.deepEqual((await h.board()).map(box => box.id), [noTracking.id]);
  const history = await h.history(older);
  assert.equal(history.channelStatus.code, 'return_requested');
  assert.ok(history.entries.some(entry => entry.label === '반품 요청' && entry.at));
  assert.equal((await h.box(older)).tracking.number, older.number);
});

test('주말4 · 두 날짜 로젠 파일 매칭과 미확인 엑셀 요청에 새 네이버 조회가 없다', options, async t => {
  const h = await setup(t);
  const [older] = await h.register(saturday, 401);
  const [newer] = await h.register(sunday, 402);
  h.advance(monday);
  h.lookups.length = 0;
  const reply = await h.bot('첨부한 로젠 출력완료 파일의 주말 주문 송장을 연결하고, 지금 받을 수 있으면 네이버에 올릴 엑셀도 줘. 네이버 등록 조회는 아직 하지 말아줘.',
    [labels([older, newer])]);
  assert.deepEqual(h.lookups, []);
  assert.equal(reply.files?.length || 0, 0, reply.content);
  assert.ok(h.calls.some(call => call.name === 'import_invoice_files'), reply.content);
  const { invoice } = await h.read(invoices + '/latest?date=' + monday);
  assert.deepEqual(sorted(invoice.items.map(item => item.productOrderId)), sorted([pid(older), pid(newer)]));
  for (const box of [older, newer]) {
    const after = await h.box(box);
    assert.equal(after.tracking.number, box.number);
    assert.equal(after.completedAt, null);
  }
  assert.deepEqual(sorted((await h.board()).map(box => box.id)), sorted([older.id, newer.id]));
});

test('주말5 · 네이버 확인을 명시하면 미등록 건만 실제 등록용 엑셀로 첨부한다', options, async t => {
  const h = await setup(t);
  const [pending, same, different] = await h.register(saturday, 501, 502, 503);
  const [canceled, unavailable] = await h.register(sunday, 504, 505);
  h.advance(monday);
  const run = await h.match(monday, pending, same, different, canceled, unavailable);
  h.status(pending);
  h.status(same, 'DELIVERING');
  h.status(different, 'DELIVERING', { trackingNumber: '45699909999' });
  h.status(canceled, 'CANCELED', { trackingNumber: '', deliveryCompanyCode: '', remainQuantity: 0 });
  h.lookups.length = 0;
  const reply = await h.bot('송장 작업 #' + run.run.id + '의 네이버 실제 등록 여부를 확인해줘. 미등록으로 확인된 건만 네이버 등록용 엑셀을 만들어서 여기 첨부하고 나머지는 빠진 이유를 알려줘.');
  assert.equal(reply.files?.length, 1, reply.content);
  assert.deepEqual(exportRows(reply.files[0].attachment), [[pid(pending), pending.number]]);
  assert.deepEqual(sorted(new Set(h.lookups)), sorted([pending, same, different, canceled, unavailable].map(pid)));
  const updated = await h.read(invoices + '/' + run.run.id);
  const states = new Map(updated.items.map(item => [item.productOrderId, item.registrationPrecheck]));
  assert.equal(states.get(pid(pending)), 'pending');
  assert.equal(states.get(pid(same)), 'complete');
  assert.equal(states.get(pid(different)), 'conflict');
  assert.equal(states.get(pid(unavailable)), 'failed');
});

test('주말6 · 배송지 보류를 유지하고 직원이 지정한 전화 주문 송장만 연결한다', options, async t => {
  const h = await setup(t);
  const [naverBox, reprintBox] = await h.register(saturday, 601, 603);
  const manualBox = await h.manual(sunday, 602);
  h.advance(monday);
  const masked = '서울 가상구 가상길 **** (가상아파트)';
  const typedAddress = '서울 가상구 주말검수길 146 503호';
  const run = await h.match(monday, { ...naverBox, courierAddress: typedAddress }, { ...manualBox, courierAddress: masked });
  assert.deepEqual(sorted(run.addressReviews.map(row => row.boxId)), sorted([naverBox.id, manualBox.id]));
  h.lookups.length = 0;
  const noWrite = await h.bot('송장 작업 #' + run.run.id + '의 배송지 보류 이유만 알려줘. 두 주문 다 연결하지 말고 기다려.');
  assert.equal(noWrite.files?.length || 0, 0, noWrite.content);
  assert.equal((await h.box(naverBox)).tracking?.number, undefined);
  assert.equal((await h.box(manualBox)).tracking?.number, undefined);
  const reply = await h.bot('전화 주문 출고 상자 ' + manualBox.dispatchNumber + '에 실제 붙인 로젠 송장 ' +
    manualBox.number + '만 연결해줘. 실물 출고 완료는 아직 표시하면 안 돼.');
  assert.match(reply.content, /송장.*연결/);
  assert.equal((await h.box(manualBox)).tracking.number, manualBox.number);
  assert.equal((await h.box(manualBox)).completedAt, null);
  assert.equal((await h.box(naverBox)).tracking?.number, undefined);

  const originalNumber = '45699800603';
  const reprint = await h.match(monday, { ...reprintBox, originalNumber });
  const group = reprint.trackingReview.groups.find(candidate => candidate.originalTrackingNumber === originalNumber);
  assert.equal(group?.kind, 'reprint_reference');
  const attempt = await h.bot('송장 작업 #' + reprint.run.id + '의 상품주문번호 ' + pid(reprintBox) +
    '에 원송장 ' + originalNumber + '을 적용해줘. 원송장 ' + originalNumber + '이 실제 상자에 붙은 번호인지 아직 확인 못 했어.');
  const after = await h.read(invoices + '/' + reprint.run.id);
  assert.equal(after.viewVersion, reprint.viewVersion);
  assert.match(attempt.content, /(?:실제|실물|붙은|라벨|확인)/);

  const uncertain = await h.bot('송장 작업 #' + run.run.id + '의 송장 ' + naverBox.number + '은 아직 같은 배송지인지 확인하지 못했어. 보류 이유만 말해줘.');
  assert.match(uncertain.content, /배송지|주소/);
  assert.equal((await h.box(naverBox)).tracking?.number, undefined);
  const confirmed = await h.bot('송장 작업 #' + run.run.id + '에서 ' + typedAddress +
    ' 건은 내가 두 주소를 대조해서 같은 배송지임을 확인했어. 이 송장을 연결해줘.');
  assert.ok(h.calls.some(call => call.name === 'resolve_invoice_address_review' && call.args.runId === run.run.id
    && call.args.decision === 'confirm'), confirmed.content);
  assert.ok(confirmed.content.includes(destination.name + '(' + pid(naverBox) + ')'), confirmed.content);
  const addressed = await h.read(invoices + '/' + run.run.id);
  assert.ok(addressed.resolvedAddressReviews.some(review => review.boxId === naverBox.id));
  assert.equal((await h.box(naverBox)).tracking?.number, naverBox.number);
  assert.deepEqual(h.lookups, []);
});

test('재출력 및 원송장 후보는 실제 모델이 텍스트 답장으로 처리한다', options, async t => {
  const h = await setup(t);
  const [reprintBox, originalBox] = await h.register(sunday, 701, 702);
  h.advance(monday);
  const referenceNumbers = ['45699800701', '45699800702'];
  const run = await h.match(monday, { ...reprintBox, originalNumber: referenceNumbers[0] },
    { ...originalBox, originalNumber: referenceNumbers[1] });
  const current = () => h.read(invoices + '/' + run.run.id);
  const tracking = (view, box) => view.items.find(item => item.productOrderId === pid(box))?.trackingSelection;
  const firstMessage = '888888888888888801', secondMessage = '888888888888888803';
  const first = await h.bot('송장 작업 #' + run.run.id + ' 상품주문번호 ' + pid(reprintBox)
    + '에서 선택할 송장번호를 두 가지 보여줘.', [], { botMessageId: firstMessage });
  assert.ok(first.content.includes(reprintBox.number) && first.content.includes(referenceNumbers[0]), first.content);
  assert.equal((first.components || []).some(row => row.components.some(component => component.type === 3)), false);
  const selected = await h.bot(reprintBox.number, [], { replyToId: firstMessage, botMessageId: '888888888888888802' });
  assert.equal(tracking(await current(), reprintBox)?.trackingNumber, reprintBox.number, selected.content);

  const second = await h.bot('송장 작업 #' + run.run.id + ' 상품주문번호 ' + pid(originalBox)
    + '의 원송장과 재출력 번호를 확인하고 싶어.', [], { botMessageId: secondMessage });
  assert.ok(second.content.includes(originalBox.number) && second.content.includes(referenceNumbers[1]), second.content);
  const previewMessage = '888888888888888804';
  const preview = await h.bot(referenceNumbers[1], [], { replyToId: secondMessage, botMessageId: previewMessage });
  assert.match(preview.content, /라벨|실제 상자/);
  assert.equal(tracking(await current(), originalBox), null);
  const confirmed = await h.bot('실제 상자 라벨이 ' + referenceNumbers[1] + '번인 걸 확인했어. 이 번호로 연결해줘.', [],
    { replyToId: previewMessage, botMessageId: '888888888888888805' });
  assert.equal(tracking(await current(), originalBox)?.trackingNumber, referenceNumbers[1], confirmed.content);
  assert.deepEqual(h.lookups, []);
});
