import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as XLSX from 'xlsx';
import { createDiscordHandler } from '../lib/discord-bot.mjs';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { createLogenTracking } from '../lib/logen-tracking.mjs';

process.env.SYSTEM0_ENV_FILE = join(tmpdir(), 'absent-system0-' + randomUUID());
process.env.DISCORD_ENV_FILE = join(tmpdir(), 'absent-discord-' + randomUUID());
const { createApp } = await import('../server.mjs');
const { setupCode, staffRequest } = await import('./fixtures/staff-request.mjs');

const date = '2026-11-27';
const morning = date + 'T00:30:00.000Z';
const afternoon = date + 'T06:00:00.000Z';
const intake = '/api/order-intake';
const packing = intake + '/packing';
const exportPath = '/api/shipping/logen-export';
const scope = { guildId: '111111111111111111', channelId: '222222222222222222', userId: '333333333333333333' };
const config = { secret: 'scenario-parity-test', guildId: scope.guildId, channelIds: [scope.channelId],
  userIds: [scope.userId], publicOrigin: 'https://system0.example' };
const destination = { name: '가상 인수인', tel1: '010-0000-0000', zipCode: '01234',
  baseAddress: '서울 강남구 가상길 1', detailedAddress: '가상 101호' };
const order = (serial, productName, quantity = 1, parent = serial) => ({
  productOrderId: '202611270000000' + serial, orderId: '202611270000010' + parent, quantity, productName,
  status: 'PAYED', placeOrderStatus: 'NOT_YET', sourcePayload: { content: { productOrder: { shippingAddress: destination } } },
});
const [combinedA, combinedB, split, canceled] = [order(1, '가상 쿠션'), order(2, '가상 커버', 1, 1),
  order(3, '가상 분리 상품', 2), order(4, '가상 취소 상품')];
const orders = [combinedA, combinedB, split, canceled];
const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function launch(t, logen) {
  let steps, step, event = 666666666666666660n;
  const model = { responses: { async create(request) {
    assert.equal(request.store, false);
    if (request.text?.format.name === 'product_names') {
      return { output_text: JSON.stringify({ items: JSON.parse(request.input).map(({ id, originalName }) => ({
        id, cleanedName: originalName, needsAttention: false, note: '',
      })) }) };
    }
    const output = request.input.filter(item => item.type === 'function_call_output').at(-1);
    const action = steps[step++];
    assert.ok(action, '예정된 API 도구 호출만 처리합니다.');
    const next = typeof action === 'function' ? action(JSON.parse(output.output)) : action;
    if (typeof next === 'string') return { output_text: next };
    const [name, args] = next;
    assert.ok(request.tools.some(tool => tool.name === name));
    return { output: [{ type: 'function_call', id: 'fc_' + step, call_id: 'call_' + step, name, arguments: JSON.stringify(args) }] };
  } } };
  const naver = {
    async listNewOrders() { return { orders }; },
    async queryProductOrders(ids) {
      return orders.filter(item => ids.includes(item.productOrderId)).map(item => {
        const withdrawn = item === combinedB || item === canceled;
        return { productOrderId: item.productOrderId, orderId: item.orderId, status: withdrawn ? 'CANCELED' : 'PAYED',
          remainQuantity: withdrawn ? 0 : item.quantity, claimStatus: withdrawn ? 'CANCEL_DONE' : '' };
      });
    },
  };
  const adminSetupToken = setupCode();
  const app = createApp({ databasePath: ':memory:', adminSetupToken, publicOrigin: '', client: model, model: 'local-mock', naver, logen, apiKey: '', discordConfig: config });
  const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    app.locals.db.close();
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const handle = createDiscordHandler({ config: { ...config, baseUrl }, fetcher(url, options) {
    assert.equal(new URL(url).origin, baseUrl);
    return fetch(url, options);
  } });
  const request = await staffRequest(baseUrl, adminSetupToken, scope.userId);
  const web = async (route, options, status = 200) => {
    const response = await request(route, options);
    assert.equal(response.status, status, route + ' ' + await response.clone().text());
    return response;
  };
  const read = async (...args) => (await web(...args)).json();
  const bot = (text, actions) => {
    steps = actions;
    step = 0;
    return handle({ ...scope, id: String(event++), kind: 'message', text });
  };
  return { web, read, bot, db: app.locals.db };
}

async function runDay(t, source) {
  const { web, read, bot } = await launch(t);
  t.mock.timers.setTime(Date.parse(morning));
  await read(intake + '/collect', json('POST', { workDate: date }));
  const { order: manual } = await read(intake + '/manual', json('POST', { requestId: '1e5e2979-1dec-4a0f-a128-ea97682877d0', workDate: date,
    shipping: { recipient: destination.name, phone: destination.tel1, postalCode: destination.zipCode, baseAddress: destination.baseAddress,
      detailedAddress: destination.detailedAddress }, product: { name: '가상 임의 세트', quantity: 1 }, paymentAmount: 10000 }));
  const before = await read(packing);
  const orderItemId = order => before.orders.find(item => item.productOrderId === order.productOrderId).id;
  const member = order => ({ orderItemId: orderItemId(order), quantity: 1 });
  const boxes = [{ items: [member(combinedA), member(combinedB)] }, { items: [member(split)] }, { items: [member(split)] }];
  const pack = { removeBoxIds: [], boxes };
  const query = ['read_order_packing', { offset: 0, query: null }];
  const dispatch = async (boxIds, orderItemIds) => read(intake + '/dispatch', json('POST', {
    expectedVersion: (await read(packing)).version, boxIds, orderItemIds,
  }));
  if (source === 'web') {
    const saved = await read(packing, json('PATCH', { expectedVersion: before.version, ...pack }));
    await dispatch(saved.boxes.map(box => box.id), []);
  } else {
    const reply = await bot('가상 쿠션과 가상 커버는 합포장해 줘. 가상 분리 상품 2개는 1개씩 두 상자에 나누고 세 상자 모두 출고 등록해줘.', [
      query, ['save_order_packing', pack], saved => ['register_order_dispatch', { boxIds: saved.boxes.map(box => box.id), orderItemIds: [] }],
      result => { assert.equal(result.registeredQuantity, 4); return '오전 상자 세 개를 출고 등록했습니다.'; },
    ]);
    assert.match(reply.content, /출고 등록 · 상자 3개/);
  }

  t.mock.timers.setTime(Date.parse(afternoon));
  await dispatch([], [orderItemId(canceled), manual.id]);
  const outputRoutes = [morning, afternoon, null].map(registeredAt => exportPath + '?' + new URLSearchParams({ date,
    ...(registeredAt ? { registeredAt } : {}) }));
  if (source === 'web') {
    await read('/api/shipping/cancellations/check', json('POST', { date }));
  } else {
    const reply = await bot('출고 직전 네이버 취소를 조회하고 오전과 오후 로젠 파일을 따로, 전체 파일도 함께 줘.', [
      ['check_shipping_cancellations', { date }],
      result => {
        assert.equal(result.summary.canceledCount, 1);
        assert.equal(result.summary.holdCount, 1);
        return ['get_logen_export', { date, registeredAt: morning }];
      }, ['get_logen_export', { date, registeredAt: afternoon }], ['get_logen_export', { date, registeredAt: null }],
      '로젠 업로드 파일 세 개를 확인했습니다.',
    ]);
    const links = [...reply.content.matchAll(/\]\((https:\/\/system0\.example\/api\/shipping\/logen-export\?[^)]+)\)/g)];
    assert.deepEqual(links.map(([, link]) => new URL(link).pathname + new URL(link).search), outputRoutes);
    assert.equal(reply.files, undefined, '로젠 파일은 권한을 확인하는 웹 링크로 전달됩니다.');
  }

  const { registered } = await read('/api/shipping/board?date=' + date);
  const workbooks = [];
  for (const route of outputRoutes) {
    const response = await web(route);
    const book = XLSX.read(Buffer.from(await response.arrayBuffer()), { type: 'buffer' });
    const [header, ...rows] = XLSX.utils.sheet_to_json(book.Sheets.rus00, { header: 1, raw: true });
    workbooks.push(rows.map(row => {
      const data = Object.fromEntries(header.map((key, index) => [key, row[index]]));
      return [data.원상품명, data.수량, data.택배비];
    }));
  }
  const states = registered.groups.flatMap(group => group.shipments.map(shipment => [shipment.dispatchNumber, shipment.dispatchState])).sort();
  return { states, workbooks, counts: [registered.totalBoxCount, registered.boxCount, registered.heldBoxCount, registered.canceledBoxCount] };
}

test('웹과 디스코드의 합포장·분리 출고와 직전 취소 반영은 같은 작업별 로젠 행을 남긴다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(morning) });
  const web = await runDay(t, 'web');
  const bot = await runDay(t, 'discord');
  assert.deepEqual(bot, web);
  assert.deepEqual(web.counts, [5, 3, 1, 1]);
  assert.deepEqual(web.states, [['20261127-001', 'hold'], ['20261127-002', 'ready'], ['20261127-003', 'ready'],
    ['20261127-004', 'canceled'], ['20261127-005', 'ready']]);
  const splitRow = [split.productName, '1', '3800'];
  const manualRow = ['가상 임의 세트', '1', '3800'];
  assert.deepEqual(web.workbooks, [[splitRow, splitRow], [manualRow], [splitRow, splitRow, manualRow]]);
});

test('로젠 테스트 키만 있으면 직원이 확인한 송장만 수동 완료하고 이월·되돌리기를 웹과 봇에서 공유한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(morning) });
  const logen = createLogenTracking({ LOGEN_USER_ID: '12345678', LOGEN_TEST_SECRET_KEY: 'test' }, assert.fail);
  const { read, bot } = await launch(t, logen);
  const { order } = await read(intake + '/manual', json('POST', { requestId: randomUUID(), workDate: date,
    shipping: { recipient: '가상 전화 주문', phone: destination.tel1, baseAddress: destination.baseAddress },
    product: { name: '가상 수동 상품', quantity: 1 }, paymentAmount: 10000 }));
  const draft = await read(packing);
  const { dispatchBoxes: [box] } = await read(intake + '/dispatch', json('POST', { expectedVersion: draft.version, boxIds: [], orderItemIds: [order.id] }));
  const path = '/api/dispatch-completion', number = '45681110001';
  const save = (confirmedLogen, status) => read(path, json('PATCH', { boxIds: [box.id], completed: true, confirmedLogen }), status);
  const confirmed = { [box.id]: number };
  await save(confirmed, 409);
  await read(path + '/' + box.id + '/manual-tracking', json('POST', { carrierCode: 'KGB', trackingNumber: number, reason: '실물 확인' }));
  await save(undefined, 409);
  await save({ [box.id]: '45681110002' }, 409);
  const waiting = () => read(path + '?pending=1').then(result => result.boxes.map(item => item.id));
  assert.deepEqual(await waiting(), [box.id]);
  assert.equal((await save(confirmed, 200)).boxes[0].reason, null);
  assert.deepEqual(await waiting(), []);
  const undo = () => read(path, json('PATCH', { boxIds: [box.id], completed: false }));
  assert.equal((await undo()).boxes[0].canConfirmLogen, true);
  t.mock.timers.setTime(Date.parse('2026-11-28T00:30:00Z'));
  const reply = await bot('어제 전화 주문의 송장과 실제 출고를 확인했어. 완료하고 남은 상자도 보여줘.', [
    ['read_dispatch_boxes', { date: null, query: number, offset: 0 }],
    result => {
      const [target] = result.boxes;
      assert.ok(target.carriedOver && target.canConfirmLogen && !target.canCheckLogen);
      return ['set_dispatch_completion', { boxIds: [target.id], completed: true, addressReviewKey: null }];
    },
    ['read_dispatch_boxes', { date: null, query: null, offset: 0 }],
    result => { assert.equal(result.boxes.length, 0); return '수동 출고 완료했습니다.'; },
  ]);
  assert.match(reply.content, /출고 완료 · 상자 1개/);
  assert.deepEqual(await waiting(), []);
  await undo();
  assert.deepEqual(await waiting(), [box.id]);
});

test('디스코드는 로젠 이동이 확인된 이월 수동 상자만 완료하고 웹에서 같은 상자를 되돌린다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(morning) });
  const scans = [], lookups = [];
  const logen = createLogenTracking({ LOGEN_USER_ID: '12345678', LOGEN_LIVE_SECRET_KEY: 'fake' }, async (_url, options) => {
    lookups.push(JSON.parse(options.body).data.map(row => row.slipNo));
    return Response.json({ sttsCd: 'SUCCESS', data: [{ slipNo: '45681000001', resultCd: 'TRUE', data1: scans }] });
  });
  const { web, read, bot, db } = await launch(t, logen);
  const { order } = await read(intake + '/manual', json('POST', { requestId: randomUUID(), workDate: date,
    shipping: { recipient: '가상 이월 수취인', phone: destination.tel1, baseAddress: destination.baseAddress },
    product: { name: '가상 이월 상자', quantity: 1 }, paymentAmount: 10000 }));
  const draft = await read(packing);
  const { dispatchBoxes: [box] } = await read(intake + '/dispatch', json('POST', { expectedVersion: draft.version, boxIds: [], orderItemIds: [order.id] }));
  const files = new FormData();
  const attach = (field, filename, rows) => {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), '가상 주문');
    files.append(field, new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), filename);
  };
  attach('naverFiles', '네이버 발송대기.xlsx', [
    ['상품주문번호', '주문번호', '상품명', '수량', '수취인명', '수취인연락처1', '통합배송지', '주문상태'],
    [combinedA.productOrderId, combinedA.orderId, combinedA.productName, 1, destination.name, destination.tel1, destination.baseAddress, 'PAYED'],
  ]);
  attach('courierFiles', '로젠 출력완료.xlsx', [
    ['운송장번호', '주문번호', '차수', '이름', '전화', '주소'],
    ['45681000001', dispatchReference(date, box.id), 1, '가상 이월 수취인', destination.tel1, destination.baseAddress],
  ]);
  files.append('sourceDate', date);
  files.append('deliveryCompanyCode', 'KGB');
  const nextDate = '2026-11-28';
  t.mock.timers.setTime(Date.parse(nextDate + 'T00:30:00.000Z'));
  const boardPath = '/api/shipping/board?date=' + nextDate;
  const beforeLink = (await read(boardPath)).fulfillment;
  assert.deepEqual(beforeLink.boxes.map(item => [item.id, item.carriedOver, item.tracking?.number]), [[box.id, true, undefined]]);
  await web('/api/invoices/import', { method: 'POST', body: files }, 201);
  const afterLink = (await read(boardPath)).fulfillment;
  assert.deepEqual(afterLink.boxes.map(item => [item.id, item.carriedOver, item.tracking?.number, item.canComplete]),
    [[box.id, true, '45681000001', true]]);
  assert.equal(afterLink.boxCount, 1);
  const management = intake + '?view=management';
  assert.equal((await read(management)).orders.length, 0);
  const before = await read(management + '&dispatch=1');
  assert.deepEqual(before.dispatchBoxes.map(item => [item.id, item.canComplete, item.canCheckLogen]), [[box.id, true, true]]);
  assert.deepEqual(before.orders.map(item => item.id), [order.id]);
  assert.deepEqual(lookups, []);
  const search = ['read_dispatch_boxes', { date: null, query: '가상 이월 수취인', offset: 0 }];
  const complete = ['set_dispatch_completion', { boxIds: [box.id], completed: true, addressReviewKey: null }];
  const waiting = await bot('가상 이월 수취인 상자 출고 확인해 줘.', [
    search, complete, result => {
      assert.equal(result.ok, false);
      assert.match(result.reason, /이동 기록/);
      return '확인 대기로 남겼습니다.';
    },
  ]);
  assert.match(waiting.content, /이동 기록/);
  assert.doesNotMatch(waiting.content, /출고 완료 · 상자/);
  await read('/api/dispatch-completion', json('PATCH', { boxIds: [box.id], completed: true, confirmedLogen: { [box.id]: '45681000001' } }), 409);
  assert.deepEqual((await read(management + '&dispatch=pending')).dispatchBoxes.map(item => item.id), [box.id]);
  assert.equal((await read(boardPath)).fulfillment.boxCount, 1);

  scans.push({ statNm: '터미널입고', scanDt: '20261127', scanTm: '170000' });
  const reply = await bot('어제 가상 이월 수취인 상자의 로젠 이동을 다시 확인해서 완료하고 아직 처리할 출고가 몇 개인지 확인해줘.', [
    search,
    result => {
      assert.equal(result.boxes[0].id, box.id);
      assert.equal(result.boxes[0].carriedOver, true);
      assert.equal(result.boxes[0].canCheckLogen, true);
      return complete;
    },
    result => {
      assert.match(result.boxes[0].reason, /2026-11-27 17:00 터미널입고/);
      return ['get_shipping_board', { date: nextDate, batchId: null, registeredAt: null, search: null }];
    },
    result => {
      assert.equal(result.registered.boxCount, 0);
      return '가상 상자를 출고 완료했고 남은 출고는 없습니다.';
    },
  ]);
  assert.match(reply.content, /출고 완료 · 상자 1개/);
  assert.match(reply.content, /\?dispatch=pending#intake-results/);
  const { boxes } = await read('/api/dispatch-completion?date=' + nextDate);
  assert.deepEqual(boxes.map(item => [item.id, item.completionSource, item.canUndo]), [[box.id, 'manual', true]]);
  const after = await read(management + '&dispatch=1&workDate=' + nextDate);
  assert.deepEqual(after.dispatchBoxes.map(item => [item.id, item.completionSource, item.canUndo]), [[box.id, 'manual', true]]);
  assert.deepEqual((await read(boardPath)).fulfillment.boxes, []);
  await read('/api/dispatch-completion', json('PATCH', { boxIds: [box.id], completed: false }));
  const todayBoard = await read(boardPath);
  assert.equal(todayBoard.fulfillment.boxCount, 1);
  assert.deepEqual(todayBoard.fulfillment.boxes.map(item => [item.id, item.carriedOver]), [[box.id, true]]);
  assert.deepEqual((await read(management + '&dispatch=pending')).dispatchBoxes.map(item => item.id), [box.id]);
  assert.deepEqual(lookups, [['45681000001'], ['45681000001'], ['45681000001']]);
  const events = db.prepare(`SELECT source, outcome FROM work_audit WHERE action = 'dispatch.completion.edit' ORDER BY id`).all();
  assert.deepEqual(events.map(event => [event.source, event.outcome]), [['discord', 'failed'], ['web', 'failed'], ['discord', 'success'], ['web', 'success']]);
});

test('포장계획의 웹 분할을 디스코드에서 합배송하고 웹에서 되돌린다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(morning) });
  const { read, bot } = await launch(t);
  await read(intake + '/collect', json('POST', { workDate: date }));
  const before = await read(packing);
  const id = order => before.orders.find(item => item.productOrderId === order.productOrderId).id;
  const saved = await read(packing, json('PATCH', { expectedVersion: before.version, planOps: [
    { kind: 'seed', orderItemIds: [id(combinedA), id(split)], boxIds: [] },
    { kind: 'split', box: '2', quantities: [1, 1] },
  ] }));
  assert.deepEqual(saved.boxes.map(box => box.displayNumber).sort(), ['1', '2-1', '2-2']);
  const response = await bot('포장계획의 상자 1과 2-1을 합배송해줘.', [
    ['read_order_packing', { offset: 0, query: null }],
    result => {
      assert.equal(result.plan.id, saved.plan.id);
      assert.deepEqual(result.boxes.map(box => box.displayNumber).sort(), ['1', '2-1', '2-2']);
      return ['save_packing_plan', { planOps: [{ kind: 'merge', boxes: ['1', '2-1'] }] }];
    },
    result => {
      assert.ok(result.ok, result.reason);
      assert.deepEqual(result.boxes.find(box => box.displayNumber === '3').sourceNumbers.sort(), ['1', '2-1']);
      return '상자 3에 두 상품을 합배송했습니다.';
    },
  ]);
  assert.match(response.content, /포장계획 저장/);
  const combined = await read(packing);
  assert.deepEqual(combined.boxes.find(box => box.displayNumber === '3').items.map(item => item.orderItemId).sort(), [id(combinedA), id(split)].sort());
  const undone = await read(packing, json('PATCH', { expectedVersion: combined.version, planOps: [
    { kind: 'undo', box: '3' }, { kind: 'undo', box: '2-1' },
  ] }));
  assert.deepEqual(undone.boxes.map(box => [box.displayNumber, box.items[0].quantity]).sort(), [['1', 1], ['2', 2]]);
});
