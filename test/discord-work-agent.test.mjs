import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';
import officeCrypto from 'officecrypto-tool';
import { createDiscordHandler } from '../lib/discord-bot.mjs';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { listWorkAuditByOrder } from '../lib/work-audit.mjs';
import { courierFile, naverFile, sourceFile } from './fixtures/weekend-invoices.mjs';

process.env.SYSTEM0_ENV_FILE = path.join(os.tmpdir(), 'absent-system0-' + randomUUID());
process.env.DISCORD_ENV_FILE = path.join(os.tmpdir(), 'absent-discord-' + randomUUID());
const { createApp } = await import('./fixtures/business-app.mjs');

const scope = { guildId: '111111111111111111', channelId: '222222222222222222', userId: '333333333333333333' };
const config = { secret: 'work-agent-local-test-secret', guildId: scope.guildId, channelIds: [scope.channelId],
  userIds: [scope.userId], publicOrigin: 'https://system0.example' };
const original = [['상품명', '옵션명', '수취인명', '수취인연락처1', '주소', '수량'],
  ['가상 수유쿠션', '새싹·높이 13cm', '가상 수취인', '010-0000-0000', '서울 가상구 비공개로 17', 2]];
const originalName = '한글 주문.xlsx';
const cleanedName = '정리된 새싹 수유쿠션 High(13cm)';
const editedName = '검수한 새싹 수유쿠션 High(13cm)';
const attachmentUrl = 'https://cdn.discordapp.com/attachments/123/456/orders.xlsx?ex=fake';
const nameResult = { action: 'work_agent', date: null, message: null };
const tool = (name, args) => [name, args];
const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const koreaDate = time => new Date(Date.parse(time) + 9 * 3600000).toISOString().slice(0, 10);

function workbookBytes(rows) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), '주문');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
}

function workbookRows(bytes) {
  const book = XLSX.read(Buffer.from(bytes), { type: 'buffer' });
  return XLSX.utils.sheet_to_json(book.Sheets['주문'], { header: 1 });
}

async function boot(t, { botNaverPassword, botTrace, botWorkHistory = false, ...options } = {}) {
  const calls = [], modelRequests = [];
  const bytes = workbookBytes(original);
  const cdn = new Map([[attachmentUrl, bytes]]);
  const attachment = { name: originalName, size: bytes.length, url: attachmentUrl };
  const addAttachment = ({ name, buffer }) => {
    const url = 'https://cdn.discordapp.com/attachments/123/456/file-' + cdn.size + '.xlsx?ex=fake';
    cdn.set(url, buffer);
    return { name, size: buffer.length, url };
  };
  let steps;
  const client = { responses: { create: async request => {
    modelRequests.push(request);
    assert.equal(request.store, false);
    const sent = JSON.stringify(request);
    for (const value of [...original[1].slice(2, 5), ...cdn.keys(), config.secret]) assert.ok(!sent.includes(value), value);
    if (request.text?.format.name === 'discord_invoice_request') {
      assert.ok(request.text.format.schema.properties.action.enum.includes('work_agent'));
      return { output_text: JSON.stringify(nameResult) };
    }
    if (request.text?.format.name === 'product_names') {
      const rows = JSON.parse(request.input);
      assert.deepEqual(rows.map(row => [row.originalName, row.optionName]), [[original[1][0], original[1][1]]]);
      return { output_text: JSON.stringify({ items: rows.map(({ id }) => ({ id, cleanedName, needsAttention: false, note: '' })) }) };
    }
    const outputs = request.input.filter(entry => entry.type === 'function_call_output').map(entry => JSON.parse(entry.output));
    const step = steps[outputs.length];
    assert.ok(step, '예상한 도구 호출만 실행합니다.');
    const next = typeof step === 'function' ? await step(outputs.at(-1)) : step;
    if (typeof next === 'string') return { output_text: next };
    const [name, args] = next;
    assert.ok(request.tools.some(value => value.name === name), '모델이 공용 업무 도구를 받아야 합니다.');
    const call_id = 'call_work_' + modelRequests.length;
    return { output: [{ type: 'function_call', id: 'fc_' + modelRequests.length, call_id, name, arguments: JSON.stringify(args) }] };
  } } };
  const discordConfig = botWorkHistory ? { ...config, plainMessageChannelIds: [scope.channelId] } : config;
  const app = createApp({ databasePath: ':memory:', apiKey: '', client, model: 'local-mock', discordConfig, ...options });
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    app.locals.db.close();
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const fetcher = (url, options) => {
    const requestUrl = new URL(url);
    const call = { route: requestUrl.pathname, method: options?.method || 'GET' };
    if (call.route === '/api/shipping/logen-export') {
      call.format = requestUrl.searchParams.get('format');
      if (requestUrl.searchParams.has('registeredAt')) call.registeredAt = requestUrl.searchParams.get('registeredAt');
    }
    calls.push(call);
    if (cdn.has(url)) {
      assert.equal(options.redirect, 'error');
      return Promise.resolve(new Response(cdn.get(url)));
    }
    assert.equal(requestUrl.origin, baseUrl, '실제 외부 URL에는 요청하지 않습니다.');
    return fetch(url, options).then(response => { call.status = response.status; return response; });
  };
  const handle = createDiscordHandler({ config: { ...discordConfig, baseUrl, naverPassword: botNaverPassword }, fetcher, trace: botTrace });
  let eventId = 777777777777777770n;
  const run = (message, actions, attachments = []) => {
    steps = actions;
    return handle({ ...scope, id: String(eventId++), kind: 'message', text: message, attachments,
      ...(botWorkHistory ? { botMessageId: String(eventId++) } : {}) });
  };
  const web = async (route, options, status = 200) => {
    const response = await fetch(baseUrl + route, options);
    assert.equal(response.status, status, await response.clone().text());
    return response;
  };
  const importFromWeb = async ({ buffer = bytes, name = originalName } = {}) => {
    const form = new FormData();
    form.append('files', new Blob([buffer]), name);
    return (await web('/api/import', { method: 'POST', body: form }, 201)).json();
  };
  return { run, web, importFromWeb, calls, modelRequests, attachment, addAttachment, db: app.locals.db };
}

test('봇이 네이버 수집·검수·준비 수량 조회를 조합하고 웹이 같은 상태를 읽습니다', async t => {
  const productOrderId = '202611270100000001', barcode = '1234567890128';
  let reads = 0, rowId;
  const session = await boot(t, { naver: { async listNewOrders() {
    reads++;
    return { from: '2026-11-20T00:00:00Z', to: '2026-11-27T00:00:00Z', orders: [{
      productOrderId, orderId: '202611270099999999', paidAt: '2026-11-27T09:00:00+09:00',
      productName: original[1][0], originalName: original[1][0], optionName: original[1][1], quantity: 2,
    }] };
  } } });
  await session.web('/api/products', json('POST', { barcode, name: editedName }), 201);
  await session.web('/api/products/' + barcode + '/costs', json('POST', { effectiveDate: '2026-11-26', unitCostKrw: 6500 }), 201);
  const result = await session.run(`발주 전 주문을 가져와서 ${productOrderId}번은 ${editedName}으로 검수하고 ${barcode}에 연결해줘. 같은 바코드 준비 수량도 봐줘.`, [
    tool('collect_naver_orders', { lookbackDays: null, workDate: null }),
    result => {
      assert.equal(result.collection.added, 1);
      assert.equal(result.rows[0].cleanedName, cleanedName);
      rowId = result.rows[0].id;
      return tool('save_collected_order_review', { rowId, cleanedName: editedName, skuBarcode: barcode });
    },
    result => {
      assert.equal(result.rows[0].skuBarcode, barcode);
      return tool('read_collected_orders', { offset: 0, query: barcode });
    },
    async result => {
      const fromWeb = await (await session.web('/api/order-intake')).json();
      assert.equal(fromWeb.orders[0].id, rowId);
      assert.equal(fromWeb.orders[0].cleanedName, editedName);
      assert.equal(fromWeb.orders[0].cost.totalCost, 13000);
      assert.deepEqual(result.summary, fromWeb.summary);
      assert.equal(result.preparationQuantity, fromWeb.groups[0].count);
      return '지정 상품을 검수했고 2개를 준비하면 됩니다.';
    },
  ]);
  assert.equal(reads, 1);
  assert.match(result.content, /새 상품주문 1건/);
  assert.match(result.content, /수집 주문 검수 저장/);
  assert.ok(session.calls.some(call => call.route === '/api/order-intake/orders/' + rowId && call.method === 'PATCH'));
});

test('디스코드는 저장된 상품주문 이력을 읽고 요청받은 경우에만 네이버 상태를 새로 확인합니다', async t => {
  const orderId = '202611270099999999', productOrderId = '202611270100000001';
  const order = { orderId, productOrderId, productName: original[1][0], optionName: original[1][1],
    quantity: 2, placeOrderStatus: 'NOT_YET', status: 'PAYED' };
  const lookups = [];
  const session = await boot(t, { naver: {
    async listNewOrders() { return { orders: [order] }; },
    async queryProductOrders(ids) {
      lookups.push(ids);
      return [{ ...order, status: 'DELIVERED', placeOrderStatus: 'OK', claimType: 'RETURN', claimStatus: 'RETURN_REQUEST', remainQuantity: 1 }];
    },
  } });
  const { orders: [collected] } = await (await session.web('/api/order-intake/collect', json('POST', {}))).json();
  const path = `/api/order-intake/orders/${collected.id}`;
  const search = tool('read_order_management', { workDate: null, recipient: null, orderNumber: productOrderId, offset: 0 });
  const history = tool('read_order_status_history', { rowId: collected.id });

  await session.run(`${productOrderId}번 상품주문의 저장된 처리 이력 보여줘.`, [search, history, async result => {
    const saved = await (await session.web(`${path}/status-history`)).json();
    assert.equal(result.productOrderId, productOrderId);
    assert.deepEqual(result.entries, saved.entries);
    assert.deepEqual(result.channelStatus, saved.channelStatus);
    return '저장된 처리 이력을 조회했습니다.';
  }]);
  assert.deepEqual(lookups, []);

  const checked = await session.run(`${productOrderId}번 네이버 반품 상태를 다시 확인하고 처리 이력도 보여줘.`, [
    search, tool('check_order_channel_status', { rowId: collected.id }), result => {
      assert.equal(result.channelStatus.code, 'return_requested');
      return history;
    }, async result => {
      const saved = await (await session.web(`${path}/status-history`)).json();
      assert.equal(result.entries[0].label, '반품 요청');
      assert.deepEqual(result.channelStatus, saved.channelStatus);
      assert.deepEqual(result.entries, saved.entries);
      return '네이버에서 반품 요청 상태를 확인했습니다.';
    },
  ]);
  assert.deepEqual(lookups, [[productOrderId]]);
  assert.match(checked.content, /반품 요청/);
  assert.equal(session.calls.filter(call => call.route === `${path}/channel-status/check` && call.method === 'POST').length, 1);
});

test('주소가 다른 로젠 원본의 수동 주문은 디스코드에서 송장을 연결하고 웹에서 실제 출고를 완료합니다', async t => {
  const lookups = [], number = '45678600123';
  const session = await boot(t, {
    naver: { async queryProductOrders() { assert.fail('수동 주문은 네이버 조회 대상이 아닙니다.'); } },
    async logen(numbers) {
      lookups.push(numbers);
      return new Map([[number, { status: '터미널입고', scannedAt: date + 'T17:00:00+09:00' }]]);
    },
  });
  const shipping = { recipient: '수동 주문 테스트 수취인', phone: '010-9001-0001', baseAddress: '서울 가상구 테스트로 25', detailedAddress: '302호' };
  const product = { name: '수동 주문 가상 쿠션', quantity: 1 };
  const { order } = await (await session.web('/api/order-intake/manual', json('POST', {
    requestId: randomUUID(), shipping, product, paymentAmount: 18000,
  }))).json();
  const packing = await (await session.web('/api/order-intake/packing')).json();
  const { date, dispatchBoxes: [box] } = await (await session.web('/api/order-intake/dispatch', json('POST', {
    expectedVersion: packing.version, boxIds: [], orderItemIds: [order.id],
  }))).json();
  const dispatchPath = '/api/dispatch-completion';
  const boxPath = `${dispatchPath}/${box.id}/manual-tracking`;
  const statusPath = `/api/order-intake/orders/${order.id}/status-history?boxId=${box.id}`;
  const file = courierFile([{ trackingNumber: number, internalId: dispatchReference(date, box.id), productName: product.name,
    recipient: shipping.recipient, phone: shipping.phone, address: '경기 가상시 불일치로 38 202호' }]);
  const form = new FormData();
  form.append('courierFiles', new Blob([file.buffer]), file.name);
  form.append('sourceDate', date);
  form.append('deliveryCompanyCode', 'KGB');
  await session.web('/api/invoices/import', { method: 'POST', body: form }, 201);

  const status = () => session.web(statusPath).then(response => response.json());
  const dispatch = () => session.web(`${dispatchPath}?date=${date}`).then(response => response.json()).then(data => data.boxes[0]);
  assert.equal((await status()).manualTracking.boxId, box.id);
  assert.deepEqual((await status()).entries.map(entry => entry.label), ['출고 등록']);
  assert.deepEqual((await dispatch()).tracking, { needsReview: true });
  assert.deepEqual((await (await session.web(`${dispatchPath}?pending=1`)).json()).boxes, []);
  await session.web(dispatchPath, json('PATCH', { boxIds: [box.id], completed: true }), 409);

  const linked = await session.run(`${box.dispatchNumber} 로젠 송장 ${number} 연결해줘.`, [
    tool('read_dispatch_boxes', { date, query: box.dispatchNumber, offset: 0 }), result => {
      assert.deepEqual(result.boxes.map(({ id, canEnterManualTracking }) => ({ id, canEnterManualTracking })), [{ id: box.id, canEnterManualTracking: true }]);
      return tool('link_manual_dispatch_tracking', { boxId: box.id, carrierCode: 'KGB', trackingNumber: number, reason: null });
    }, result => {
      assert.equal(result.changed, true);
      assert.equal(result.tracking.number, number);
      return `${number} 송장을 연결했습니다.`;
    },
  ]);
  assert.match(linked.content, /수동 주문 송장 연결/);
  const event = listWorkAuditByOrder(session.db, order.productOrderId)
    .find(value => value.action === 'dispatch.tracking.link_manual' && value.source === 'discord');
  assert.equal(event.outcome, 'success');
  assert.equal(event.actorId, scope.userId);
  assert.equal(event.targets[0].orderItemId, order.id);
  assert.equal((await (await session.web(boxPath, json('POST', { carrierCode: 'KGB', trackingNumber: number, reason: '재시도 확인' }))).json()).changed, false);
  assert.equal((await dispatch()).tracking.number, number);
  assert.equal((await dispatch()).completedAt, null);
  assert.deepEqual((await status()).entries.map(entry => entry.label), ['송장 연결', '출고 등록']);
  assert.deepEqual(lookups, []);

  const completion = await (await session.web(dispatchPath, json('PATCH', { boxIds: [box.id], completed: true }))).json();
  assert.deepEqual(lookups, [[number]]);
  assert.match(completion.boxes[0].reason, /터미널입고/);
  assert.deepEqual(completion.changedBoxIds, [box.id]);
  assert.ok((await dispatch()).completedAt);
  const { entries } = await status();
  assert.deepEqual(entries.map(entry => entry.label), ['출고 완료', '송장 연결', '출고 등록']);
  assert.match(entries[0].detail, /터미널입고/);
});

test('봇과 공용 감사 로그가 주문 저장, 네이버 발주확인 미완료와 배송지 확인을 구분합니다', async t => {
  const productOrderIds = ['202611270100000001', '202611270100000002', '202611270100000003', '202611270100000004'];
  const [confirmed, pendingAddress, unverified, refreshedAddress] = productOrderIds;
  const orders = productOrderIds.map(productOrderId => ({
    productOrderId, orderId: '202611270099999999', productName: original[1][0], optionName: original[1][1],
    status: 'PAYED', placeOrderStatus: 'NOT_YET', quantity: 1,
  }));
  const refreshed = { ...orders[3], placeOrderStatus: 'OK', sourcePayload: { productOrder: { placeOrderStatus: 'OK',
    shippingAddress: { name: '가상 수취인 변경', tel1: '010-0000-0000', baseAddress: '서울 가상구 변경로 45', detailedAddress: '1층' } } } };
  const confirmationCalls = [], trace = [];
  const session = await boot(t, { botTrace: record => trace.push(record), naver: {
    async listNewOrders() { return { orders }; },
    async confirmProductOrders(ids) {
      confirmationCalls.push(ids);
      return { confirmedIds: [confirmed, pendingAddress, refreshedAddress], addressChangedIds: [pendingAddress, refreshedAddress],
        failed: [{ productOrderId: unverified, code: 'unverified', message: '가상 수취인 원문 메시지' }] };
    },
    async queryProductOrders(ids) {
      assert.deepEqual(ids, [pendingAddress, refreshedAddress]);
      return [refreshed];
    },
  } });
  const collect = tool('collect_naver_orders', { lookbackDays: null, workDate: null });
  const counts = { requestedCount: 4, confirmedCount: 3, failedCount: 1, skippedCount: 0,
    addressChangedCount: 2, addressUpdatedCount: 1, addressPendingCount: 1 };
  const reply = await session.run('네이버 주문을 가져와서 배송준비로 바꿔줘.', [
    collect,
    result => {
      assert.equal(result.collection.added, 4);
      assert.deepEqual(result.confirmation, { ...counts, addressPendingProductOrderIds: [pendingAddress],
        failures: [{ productOrderId: unverified, code: 'unverified' }] });
      assert.match(result.reason, /발주확인 미완료 1건/);
      return collect;
    },
    repeated => {
      assert.equal(repeated.alreadyCompleted, true);
      return '네이버 주문을 수집했습니다.';
    },
  ]);
  assert.deepEqual(confirmationCalls, [productOrderIds]);
  assert.match(reply.content, /새 상품주문 4건/);
  assert.match(reply.content, /발주확인 완료 · 배송준비 3건/);
  assert.match(reply.content, /변경 배송지 반영 1건/);
  assert.match(reply.content, /미완료.*\n.*발주확인 미완료 1건/);
  assert.match(reply.content, new RegExp(unverified));
  assert.match(reply.content, new RegExp('배송지 확인 필요 1건.*' + pendingAddress + '.*출고 보류'));
  const [event] = listWorkAuditByOrder(session.db, unverified);
  assert.equal(event.action, 'order.collect.naver');
  assert.equal(event.outcome, 'partial');
  assert.equal(event.reasonCode, 'naver_place_confirmation_incomplete');
  assert.deepEqual(event.details.confirmation, counts);
  assert.deepEqual(event.targets.map(({ productOrderId, reasonCode }) => [productOrderId, reasonCode]), [
    [confirmed, null], [pendingAddress, 'naver_place_address_unverified'], [unverified, 'unverified'], [refreshedAddress, null],
  ]);
  assert.ok(!JSON.stringify(event).includes('원문 메시지'));
  const collectionTrace = trace.find(record => record.stage === 'agent.tool.result' && record.tool === 'collect_naver_orders');
  assert.equal(collectionTrace?.outcome, 'partial');
  assert.deepEqual(collectionTrace.result.confirmation, counts);

  await t.test('변경 배송지가 반영된 주문은 완료로 기록합니다', async t => {
    const session = await boot(t, { naver: {
      async listNewOrders() { return { orders: [orders[3]] }; },
      async confirmProductOrders() { return { confirmedIds: [refreshedAddress], addressChangedIds: [refreshedAddress], failed: [] }; },
      async queryProductOrders() { return [refreshed]; },
    } });
    const reply = await session.run('네이버 주문을 가져와서 배송준비로 바꿔줘.', [
      collect,
      result => {
        assert.equal(result.confirmation.addressUpdatedCount, 1);
        assert.equal(result.confirmation.addressPendingCount, 0);
        assert.equal(result.reason, undefined);
        return '네이버 주문을 수집했습니다.';
      },
    ]);
    assert.match(reply.content, /변경 배송지 반영 1건/);
    assert.doesNotMatch(reply.content, /미완료|출고 보류/);
    const [event] = listWorkAuditByOrder(session.db, refreshedAddress);
    assert.equal(event.outcome, 'success');
    assert.equal(event.reasonCode, null);
    assert.equal(event.details.confirmation.addressUpdatedCount, 1);
    assert.equal(event.targets[0].reasonCode, null);
  });
});

test('봇이 쿠팡 첨부 엑셀을 웹과 같은 주문 수집에 저장합니다', async t => {
  const session = await boot(t);
  const buffer = workbookBytes([
    ['주문번호', '묶음배송번호', '옵션ID', '등록상품명', '등록옵션명', '구매수(수량)', '수취인이름', '수취인 주소', '운송장번호', '출고일(발송일)'],
    ['000100', '000200', '000300', original[1][0], original[1][1], '2', '쿠팡 가상 수취인', '가상 배송지', '', ''],
  ]);
  const attachment = session.addAttachment({ name: '쿠팡 배송목록.xlsx', buffer });
  const result = await session.run('첨부한 쿠팡 주문 엑셀을 가져와서 수집 목록에 넣어줘.', [
    tool('import_coupang_orders', { workDate: null }),
    imported => {
      assert.equal(imported.collection.added, 1);
      assert.equal(imported.rows[0].provider, 'coupang');
      return tool('read_collected_orders', { query: '쿠팡', offset: 0 });
    },
    viewed => {
      assert.equal(viewed.rows[0].orderId, '000100');
      assert.equal(viewed.preparationQuantity, 2);
      return '쿠팡 상품주문 1건을 수집했습니다.';
    },
  ], [attachment]);
  assert.match(result.content, /쿠팡 주문 저장/);
  const stored = await (await session.web('/api/order-intake')).json();
  assert.deepEqual(stored.orders.map(order => [order.provider, order.orderId, order.quantity]), [['coupang', '000100', 2]]);
  assert.ok(!JSON.stringify(session.modelRequests).includes('가상 배송지'));
});

test('봇이 암호화한 네이버 주문 파일을 수집하고 같은 작업일을 웹에서 조회합니다', async t => {
  const botNaverPassword = 'fake-configured-excel-password';
  const workDate = '2026-11-27', productOrderId = '202611270100000181';
  const trace = [];
  const session = await boot(t, { botNaverPassword, botTrace: record => trace.push(record) });
  const naverWorkbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(naverWorkbook, XLSX.utils.aoa_to_sheet([
    ['스마트스토어 발주발송관리'],
    ['상품주문번호', '주문번호', '상품명', '옵션정보', '수취인명', '수취인연락처1', '통합배송지', '수량',
      '주문상태', '주문세부상태', '결제일', '송장번호', '발송처리일'],
    [productOrderId, '202611270100000180', ...original[1], '발송대기', '발주확인', '2026-11-26 17:00:00', '', ''],
  ]), '발주발송관리');
  const bytes = XLSX.write(naverWorkbook, { type: 'buffer', bookType: 'xlsx' });
  const encrypted = password => session.addAttachment({ name: '스마트스토어_전체주문발주발송관리.xlsx',
    buffer: officeCrypto.encrypt(bytes, { password }) });
  const importFile = tool('import_naver_order_file', { workDate });
  const result = await session.run('첨부한 스마트스토어 주문을 11월 27일 작업으로 수집하고 저장한 주문을 확인해줘.', [
    importFile,
    imported => {
      assert.equal(imported.collection.added, 1);
      assert.equal(imported.rows[0].provider, 'naver');
      assert.equal(imported.rows[0].cleanedName, cleanedName);
      return tool('read_order_management', { workDate, orderNumber: productOrderId, recipient: null, offset: 0 });
    },
    found => {
      assert.equal(found.matchingRows, 1);
      assert.equal(found.rows[0].workDate, workDate);
      return '네이버 상품주문 1건을 11월 27일 작업에 저장했습니다.';
    },
  ], [encrypted(botNaverPassword)]);
  assert.match(result.content, /네이버 주문 저장/);
  const web = await (await session.web('/api/order-intake?view=management&workDate=' + workDate)).json();
  assert.deepEqual(web.orders.map(order => [order.provider, order.productOrderId, order.workDate, order.cleanedName, order.quantity]),
    [['naver', productOrderId, workDate, cleanedName, 2]]);

  const blocked = await session.run('이 네이버 주문 파일도 지금 작업에 넣어줘.', [
    importFile,
    failure => {
      assert.equal(failure.ok, false);
      assert.deepEqual(failure.webTarget, { page: 'intake' });
      assert.match(failure.reason, /암호/);
      return '웹에서 파일 암호를 입력해 주세요.';
    },
  ], [encrypted('different-excel-password')]);
  assert.match(blocked.content, /암호/);
  assert.ok(blocked.content.includes('(https://system0.example/)'));
  assert.ok(!JSON.stringify(session.modelRequests).includes(botNaverPassword));
  assert.ok(!JSON.stringify(trace).includes(botNaverPassword));
  assert.ok(trace.some(record => record.stage === 'api.result' && record.code === 'naver_order_password_invalid'));
  assert.deepEqual(session.calls.filter(call => call.route === '/api/order-intake/naver-file')
    .map(({ method, status }) => [method, status]), [['POST', 200], ['POST', 400]]);
  assert.ok(!session.calls.some(call => ['/api/import', '/api/invoices/import', '/api/order-intake/collect'].includes(call.route)));
});

test('봇은 지정 작업일에 넣고 수취인으로 저장 주문을 찾은 뒤 웹과 같은 배송 수정 API를 쓴다', async t => {
  const workDate = '2026-11-27', productOrderId = '202611270100000093';
  const recipient = '관리용 수취인', formerAddress = '서울 가상구 이전로 21', address = '서울 가상구 수정로 25';
  const naver = { listNewOrders: async () => ({ orders: [{ productOrderId, orderId: '202611270100000099',
    productName: original[1][0], optionName: original[1][1], quantity: 1, paidAt: '2026-11-26T09:00:00+09:00',
    sourcePayload: { content: { productOrder: { shippingAddress: { name: recipient, tel1: '010-0000-7777', baseAddress: formerAddress } } } },
  }] }) };
  const session = await boot(t, { naver });
  const filters = { workDate, recipient, orderNumber: productOrderId, offset: 0 };
  const result = await session.run(`11월 27일 작업으로 네이버 주문을 불러와서 ${recipient} ${productOrderId}의 주소를 ${address}로 바꾸고 출고 보류해줘.`, [
    tool('collect_naver_orders', { lookbackDays: null, workDate }),
    () => tool('read_order_management', filters),
    found => {
      assert.equal(found.matchingRows, 1);
      assert.equal(found.rows[0].workDate, workDate);
      assert.ok(!JSON.stringify(found).includes(formerAddress));
      return tool('save_order_delivery', { rowId: found.rows[0].id, recipient: null, phone: null, baseAddress: address,
        detailedAddress: null, postalCode: null, memo: null, dispatchHeld: true, confirmDoorEntry: null });
    },
    saved => {
      assert.equal(saved.dispatchHeld, true);
      return '지정한 주문의 배송지를 수정하고 출고를 보류했습니다.';
    },
  ]);
  const stored = await (await session.web('/api/order-intake?' + new URLSearchParams({ view: 'management', workDate, recipient }))).json();
  assert.equal(stored.orders[0].shipping.baseAddress, address);
  assert.equal(stored.orders[0].dispatchHeld, true);
  assert.match(result.content, /주문 수정 저장/);
  assert.ok(!JSON.stringify(session.modelRequests).includes(formerAddress));
});

test('봇에서 보류된 네이버 배송지를 재조회해도 출입 안내는 노출하거나 자동 승인하지 않는다', async t => {
  const workDate = '2026-12-14', productOrderId = '202612140100000013';
  const item = { productOrderId, orderId: '202612140100000014', productName: original[1][0], optionName: original[1][1],
    quantity: 1, status: 'PAYED', placeOrderStatus: 'NOT_YET' };
  let calls = 0;
  const session = await boot(t, { naver: {
    listNewOrders: async () => ({ orders: [item] }),
    confirmProductOrders: async ids => ({ confirmedIds: ids, addressChangedIds: ids }),
    queryProductOrders: async () => ++calls === 1 ? [] : [{ ...item, placeOrderStatus: 'OK',
      sourcePayload: { productOrder: { shippingAddress: { name: '가상 수취인', tel1: '010-0000-1111',
        baseAddress: '서울 가상구 배송로 123', detailedAddress: '2층 (출입 안내 5678*)' } } } }],
  } });
  await session.web('/api/order-intake/collect', json('POST', { workDate }));
  await session.run(`${productOrderId} 네이버 최신 배송지를 다시 조회해 줘`, [
    tool('read_order_management', { workDate, recipient: null, orderNumber: productOrderId, offset: 0 }),
    found => {
      assert.equal(found.rows[0].naverAddressRefreshPending, true);
      return tool('refresh_naver_delivery', { rowId: found.rows[0].id });
    },
    result => {
      assert.equal(result.doorEntryConfirmable, true);
      assert.doesNotMatch(JSON.stringify(result), /5678|배송로/);
      return '웹에서 확인해 주세요.';
    },
  ]);
  assert.equal(calls, 2);
  const { orders } = await (await session.web('/api/order-intake/packing')).json();
  assert.equal(orders[0].destinationReady, false);
});

test('봇은 직원이 확인한 주문의 출입 안내만 배송 메모로 옮긴다', async t => {
  const workDate = '2026-12-14', productOrderId = '202612140100000013';
  const baseAddress = '서울 가상구 주소검증로 31', entrance = '공동현관 비밀번호 1234*';
  const naver = { listNewOrders: async () => ({ orders: [{ productOrderId, orderId: '202612140100000014',
    productName: original[1][0], optionName: original[1][1], quantity: 1,
    status: 'PAYED', placeOrderStatus: 'NOT_YET',
    sourcePayload: { content: { productOrder: { shippingAddress: { name: '가상 출입 수취인', tel1: '010-9999-1010',
      baseAddress, detailedAddress: `202호 (${entrance})` } } } },
  }] }), confirmProductOrders: async ids => ({ confirmedIds: ids }) };
  const session = await boot(t, { naver });
  await session.web('/api/order-intake/collect', json('POST', { workDate, lookbackDays: 7 }));
  const filters = { workDate, recipient: null, orderNumber: productOrderId, offset: 0 };
  let rowId;
  const read = tool('read_order_management', filters);
  const move = found => {
    assert.equal(found.rows[0].doorEntryConfirmable, true);
    assert.ok(!JSON.stringify(found).includes(baseAddress) && !JSON.stringify(found).includes(entrance));
    rowId = found.rows[0].id;
    return tool('save_order_delivery', { rowId, recipient: null, phone: null, baseAddress: null, detailedAddress: null,
      postalCode: null, memo: null, dispatchHeld: null, confirmDoorEntry: true });
  };
  await session.run(`${productOrderId} 주문의 배송지는 맞아. 공동현관 안내를 배송 메모로 옮겨도 될까?`, [
    read, move, blocked => {
      assert.equal(blocked.ok, false);
      assert.match(blocked.error, /명시해 주세요/);
      return '이 주문의 출입 안내 이동 요청을 확인해 주세요.';
    },
  ]);
  const reply = await session.run(`${productOrderId} 주문의 배송지는 맞아. 공동현관 안내는 배송 메모로 옮겨줘.`, [
    read, move, saved => {
      assert.equal(saved.doorEntryConfirmed, true);
      return '확인한 주문의 출입 안내를 배송 메모로 옮겼습니다.';
    },
  ]);
  assert.match(reply.content, /출입 안내 이동 저장/);
  const { orders: [row] } = await (await session.web('/api/order-intake?' + new URLSearchParams({ view: 'management', orderNumber: productOrderId }))).json();
  assert.equal(row.shipping.baseAddress, baseAddress);
  assert.equal(row.shipping.detailedAddress, '202호');
  assert.match(row.shipping.memo, /1234\*/);
  assert.deepEqual(session.calls.filter(call => call.route === `/api/order-intake/orders/${rowId}/delivery`)
    .map(({ method, status }) => [method, status]), [['PATCH', 200]]);
  assert.ok(!JSON.stringify(session.modelRequests).includes(baseAddress) && !JSON.stringify(session.modelRequests).includes(entrance));
});

test('봇은 출고 전 배송지 보류 사유만 알리고 담당자가 명시한 확인을 웹과 공유한다', async t => {
  const dispatch = '/api/order-intake/dispatch';
  const packing = '/api/order-intake/packing';
  const addresses = ['서울특별시 강남구 테헤란로 100', '전화 주시면 위치를 알려드립니다'];
  const entryMemo = '출입 번호 9458#';
  let addressChecks = 0;
  const dispatchAddressClient = { responses: { async create(request) {
    addressChecks++;
    assert.equal(request.text.format.name, 'dispatch_addresses');
    assert.equal(request.store, false);
    for (const value of [...addresses, entryMemo]) assert.ok(!request.input.includes(value));
    const input = JSON.parse(request.input);
    return { output_text: JSON.stringify({ items: input.map(({ id, basePattern }) => ({
      id, verdict: basePattern === 'instructions_only' ? 'not_address' : 'pass',
    })) }) };
  } } };
  const session = await boot(t, { dispatchAddressClient });
  const orders = [];
  for (const baseAddress of addresses) {
    const response = await session.web('/api/order-intake/manual', json('POST', {
      requestId: randomUUID(), shipping: { recipient: '가상 주소 검토 수취인', phone: '010-0000-9876', baseAddress, memo: entryMemo },
      product: { name: '가상 배송 검토 상품', quantity: 1 }, paymentAmount: 6800,
    }));
    orders.push((await response.json()).order);
  }
  const [normal, suspicious] = orders;
  const packingAll = () => session.web(packing).then(response => response.json());
  const addressRead = tool('read_order_packing', { offset: 0, query: suspicious.productOrderId });
  const confirm = tool('confirm_dispatch_address', { boxId: null, orderItemId: suspicious.id });
  const blocked = await session.run(normal.productOrderId + '와 ' + suspicious.productOrderId + '의 주문을 출고 등록해줘.', [
    tool('read_order_packing', { offset: 0, query: null }),
    () => tool('register_order_dispatch', { boxIds: [], orderItemIds: [normal.id, suspicious.id] }),
    result => {
      assert.equal(result.ok, false);
      assert.equal(result.code, 'dispatch_address_review_required');
      assert.deepEqual(result.addressReviews.map(row => row.orderItemId), [suspicious.id]);
      assert.match(result.addressReviews[0].reason, /기본주소/);
      assert.equal('addressKey' in result.addressReviews[0], false);
      assert.equal('dispatchBoxes' in result, false);
      return '두 주문은 등록되지 않았고, 배송지 검토가 필요한 주문은 웹 화면에서 확인해 주세요.';
    },
  ]);
  assert.match(blocked.content, /등록하지 않았/);
  assert.ok(blocked.content.includes(suspicious.productOrderId));
  assert.match(blocked.content, /기본주소/);
  assert.match(blocked.content, /system0\.example\/#packing/);
  assert.ok((await packingAll()).orders.some(order => order.id === normal.id));
  const review = (await packingAll()).orders.find(order => order.id === suspicious.id).addressReview;
  assert.equal(review.status, 'review');

  await session.run(suspicious.productOrderId + ' 주문의 배송지가 맞는지 봐줘.', [
    addressRead,
    found => {
      assert.deepEqual(found.orders[0].addressReview, { status: 'review', reason: review.reason });
      return confirm;
    },
    refused => {
      assert.equal(refused.ok, false);
      return '웹에서 주소를 확인해 주세요.';
    },
  ]);
  assert.ok(!session.calls.some(call => call.route === dispatch + '/address-confirm'));

  const saved = await session.run(suspicious.productOrderId + ' 주문의 배송지를 웹에서 직접 확인했고 주소가 맞습니다. 배송지 확인 저장해줘.', [
    addressRead, confirm,
    result => {
      assert.equal(result.confirmed, true);
      return '확인한 배송지를 저장했습니다.';
    },
  ]);
  assert.match(saved.content, /출고 전 배송지 확인 저장/);
  assert.deepEqual(session.calls.filter(call => call.route === dispatch + '/address-confirm')
    .map(({ method, status }) => [method, status]), [['POST', 200]]);
  const reviewedPacking = await packingAll();
  assert.notEqual(reviewedPacking.orders.find(order => order.id === suspicious.id).addressReview?.status, 'review');
  const response = await session.web(dispatch, json('POST', {
    expectedVersion: reviewedPacking.version, boxIds: [], orderItemIds: [normal.id, suspicious.id],
  }));
  assert.equal((await response.json()).registeredCount, 2);

  const badPhone = '12000000';
  const invalid = await (await session.web('/api/order-intake/manual', json('POST', {
    requestId: randomUUID(), shipping: { recipient: '가상 연락처 검토 수취인', phone: badPhone, baseAddress: addresses[0] },
    product: { name: '가상 연락처 검토 상품', quantity: 1 }, paymentAmount: 6800,
  }))).json();
  const checksBefore = addressChecks;
  const phoneBlocked = await session.run(invalid.order.productOrderId + ' 주문 출고 등록해줘.', [
    tool('read_order_packing', { offset: 0, query: invalid.order.productOrderId }),
    found => {
      assert.match(found.orders[0].phoneIssue, /전화번호 형식/);
      return tool('register_order_dispatch', { boxIds: [], orderItemIds: [invalid.order.id] });
    },
    result => {
      assert.equal(result.ok, false);
      assert.equal(result.phoneIssues[0].productOrderId, invalid.order.productOrderId);
      assert.match(result.phoneIssues[0].reason, /전화번호 형식/);
      return '전화번호 형식을 수정해 주세요.';
    },
  ]);
  assert.match(phoneBlocked.content, /전화번호 형식/);
  assert.ok(phoneBlocked.content.includes(invalid.order.productOrderId));
  assert.equal(addressChecks, checksBefore);
  const sent = JSON.stringify(session.modelRequests);
  for (const value of [...addresses, entryMemo, review.addressKey, badPhone]) assert.ok(!sent.includes(value));
});

test('봇은 오전·오후 로젠 파일의 요약만 읽고 날짜 전체와 각 작업의 다운로드 링크를 안내합니다', async t => {
  const date = '2026-11-27', morning = date + 'T00:27:00.000Z', afternoon = date + 'T06:02:00.000Z';
  const address = '서울 가상구 비공개로 17';
  const ids = ['202611270400000001', '202611270400000002'];
  t.mock.timers.enable({ apis: ['Date'], now: new Date(morning) });
  const session = await boot(t, { naver: { async listNewOrders() {
    return { from: '2026-11-20T00:00:00Z', to: date + 'T00:00:00Z', orders: ids.map(productOrderId => ({
      productOrderId, orderId: productOrderId, productName: original[1][0], originalName: original[1][0],
      optionName: original[1][1], quantity: 2, status: 'PAYED', placeOrderStatus: 'NOT_YET',
      sourcePayload: { content: { productOrder: { shippingAddress: {
        name: original[1][2], tel1: original[1][3], baseAddress: address, detailedAddress: '가상 101호', zipCode: '01234',
      } } } },
    })) };
  } } });
  await session.web('/api/order-intake/collect', json('POST', {}));
  for (const [registeredAt, productOrderId] of [[morning, ids[0]], [afternoon, ids[1]]]) {
    t.mock.timers.setTime(Date.parse(registeredAt));
    const packing = await (await session.web('/api/order-intake/packing')).json();
    await session.web('/api/order-intake/dispatch', json('POST', { expectedVersion: packing.version,
      boxIds: [], orderItemIds: [packing.orders.find(order => order.productOrderId === productOrderId).id],
    }));
  }
  const result = await session.run(date + ' 로젠에 올릴 오전·오후 출고 파일을 따로 주고 날짜 전체 파일 링크도 줘.', [
    tool('get_shipping_board', { date, batchId: null, registeredAt: null, search: null }),
    result => {
      assert.deepEqual(result.dispatchJobs.map(job => job.registeredAt), [afternoon, morning]);
      return tool('get_logen_export', { date, registeredAt: result.dispatchJobs[1].registeredAt });
    },
    result => {
      assert.equal(result.boxCount, 1);
      assert.deepEqual(result.webTarget, { page: 'logen-export', date, registeredAt: morning });
      return tool('get_logen_export', { date, registeredAt: afternoon });
    },
    result => {
      assert.equal(result.boxCount, 1);
      assert.deepEqual(result.webTarget, { page: 'logen-export', date, registeredAt: afternoon });
      return tool('get_logen_export', { date, registeredAt: null });
    },
    result => {
      assert.deepEqual(result, { ok: true, date, boxCount: 2, display: `로젠 등록 파일 · ${date} · 2상자`,
        webTarget: { page: 'logen-export', date } });
      return '오전·오후 각 1상자와 날짜 전체 2상자를 확인했습니다.';
    },
  ]);
  assert.deepEqual(session.calls.filter(call => call.route === '/api/shipping/logen-export'), [
    { route: '/api/shipping/logen-export', method: 'GET', format: 'summary', registeredAt: morning, status: 200 },
    { route: '/api/shipping/logen-export', method: 'GET', format: 'summary', registeredAt: afternoon, status: 200 },
    { route: '/api/shipping/logen-export', method: 'GET', format: 'summary', status: 200 },
  ]);
  assert.match(result.content, /오전·오후 각 1상자와 날짜 전체 2상자를 확인했습니다/);
  const links = [...result.content.matchAll(/\]\((https:\/\/system0\.example\/api\/shipping\/logen-export\?[^)]+)\)/g)]
    .map(match => new URL(match[1]));
  assert.equal(links.length, 3);
  for (const [registeredAt, expected] of [[morning, ids.slice(0, 1)], [afternoon, ids.slice(1)], [null, ids]]) {
    const link = links.find(value => value.searchParams.get('registeredAt') === registeredAt);
    assert.ok(link);
    assert.equal(link.searchParams.get('date'), date);
    const file = await session.web(link.pathname + link.search);
    const workbook = XLSX.read(Buffer.from(await file.arrayBuffer()), { type: 'buffer' });
    const [, ...rows] = XLSX.utils.sheet_to_json(workbook.Sheets.rus00, { header: 1 });
    assert.deepEqual(rows.map(row => row[15]), expected);
  }
  assert.equal(result.files, undefined);
  assert.doesNotMatch(JSON.stringify(session.modelRequests), /가상 101호|01234/);
});

test('봇이 앞서 안내한 이월분과 당일 로젠 엑셀을 요청받아 각각 첨부합니다', async t => {
  const previous = '2026-12-02', today = '2026-12-07';
  const firstJob = previous + 'T07:41:00.000Z', secondJob = today + 'T00:25:00.000Z';
  t.mock.timers.enable({ apis: ['Date'], now: new Date(firstJob) });
  const session = await boot(t, { botWorkHistory: true });
  const exportPath = '/api/shipping/logen-export';
  const shipments = [];
  for (const [date, registeredAt] of [[previous, firstJob], [today, secondJob]]) {
    t.mock.timers.setTime(Date.parse(registeredAt));
    const { order } = await (await session.web('/api/order-intake/manual', json('POST', {
      requestId: randomUUID(), workDate: date, product: { name: '가상 로젠 포장 상품', quantity: 1 }, paymentAmount: 18000,
      shipping: { recipient: '가상 로젠 수령인', phone: '010-0000-2410', baseAddress: '서울 가상구 로젠검증로 1' },
    }))).json();
    const packing = await (await session.web('/api/order-intake/packing')).json();
    const { dispatchBoxes: [box] } = await (await session.web('/api/order-intake/dispatch', json('POST', {
      expectedVersion: packing.version, boxIds: [], orderItemIds: [order.id],
    }))).json();
    shipments.push({ order, box, date, registeredAt });
  }

  const boardPath = '/api/shipping/board?date=' + today;
  const board = await (await session.web(boardPath)).json();
  const olderScope = { date: previous, registeredAt: firstJob }, todayScope = { date: today, registeredAt: secondJob };
  const question = '오늘 보드에서 보이는 이월분과 당일분을 나눠서 작업별 로젠 파일 링크를 알려줘.';
  const links = await session.run(question, [
    tool('get_shipping_board', { date: today, batchId: null, registeredAt: null, search: null }),
    result => {
      assert.equal(result.registered.boxCount, 2);
      assert.deepEqual(result.registered.groups.flatMap(group => group.carryovers || []), [
        { dispatchDate: previous, dispatchNumber: shipments[0].box.dispatchNumber },
      ]);
      return tool('get_logen_export', olderScope);
    },
    result => { assert.equal(result.boxCount, 1); return tool('get_logen_export', todayScope); },
    result => { assert.equal(result.boxCount, 1); return '12월 2일 이월분과 12월 7일 당일분의 로젠 파일 링크입니다.'; },
  ]);
  assert.equal(links.files, undefined);
  assert.equal((links.content.match(/logen-export\?/g) || []).length, 2);
  assert.ok(session.calls.filter(call => call.route === exportPath).every(call => call.format === 'summary'));

  const followup = '두 파일을 채팅에 첨부해줘.';
  const reply = await session.run(followup, [
    tool('attach_logen_export', olderScope),
    result => { assert.equal(result.attached, true); return tool('attach_logen_export', todayScope); },
    result => { assert.equal(result.attached, true); return '두 출고 작업의 로젠 엑셀을 첨부했습니다.'; },
  ]);
  const followupInput = session.modelRequests.filter(request => request.tools)
    .map(request => JSON.parse(request.input[0].content)).find(input => input.text === followup);
  assert.equal(followupInput.conversation.todayTurns.at(-1).userText, question);
  assert.match(followupInput.conversation.todayTurns.at(-1).botText, /12월 2일 이월분과 12월 7일 당일분/);
  assert.equal(reply.files?.length, 2, reply.content);
  assert.deepEqual(session.calls.filter(call => call.route === exportPath && call.format === null), [
    { route: exportPath, method: 'GET', format: null, registeredAt: firstJob, status: 200 },
    { route: exportPath, method: 'GET', format: null, registeredAt: secondJob, status: 200 },
  ]);

  const rows = bytes => XLSX.utils.sheet_to_json(XLSX.read(Buffer.from(bytes), { type: 'buffer' }).Sheets.rus00, { header: 1 });
  for (const [index, { order, box, date, registeredAt }] of shipments.entries()) {
    const file = reply.files[index];
    assert.match(file.name, new RegExp(`^로젠_업로드_${date}_.+\\.xlsx$`));
    const expected = await session.web(exportPath + '?' + new URLSearchParams({ date, registeredAt }));
    const attached = rows(file.attachment);
    assert.deepEqual(attached, rows(await expected.arrayBuffer()));
    assert.equal(attached.length, 2);
    assert.equal(attached[1][15], order.orderId);
    const [event] = listWorkAuditByOrder(session.db, order.productOrderId)
      .filter(event => event.action === 'dispatch.logen.download' && event.source === 'discord');
    assert.equal(event.actorId, scope.userId);
    assert.equal(event.outcome, 'success');
    assert.deepEqual(event.details.boxIds, [box.id]);
  }
  assert.deepEqual((await (await session.web(boardPath)).json()).fulfillment.boxes, board.fulfillment.boxes);
  assert.doesNotMatch(JSON.stringify(session.modelRequests), /가상 로젠 수령인|010-0000-2410|로젠검증로 1/);

  const partial = await session.run('12월 2일 오후 작업과 12월 3일 전체 로젠 파일을 각각 첨부해줘.', [
    tool('attach_logen_export', olderScope),
    result => {
      assert.equal(result.attached, true);
      return tool('attach_logen_export', { date: '2026-12-03', registeredAt: null });
    },
    result => {
      assert.equal(result.ok, false);
      assert.match(result.reason, /2026-12-03.*받을 등록 출고가 없습니다/);
      return '12월 2일 파일을 첨부했습니다.';
    },
  ]);
  assert.deepEqual(partial.files?.map(file => file.name), [reply.files[0].name]);
  assert.match(partial.content, /미완료[\s\S]*2026-12-03.*받을 등록 출고가 없습니다/);
});

test('봇은 네이버 취소를 확인한 뒤 출고 가능 상자와 웹의 같은 결과를 안내합니다', async t => {
  const ids = ['202611270500000001', '202611270500000002'];
  const orders = ids.map(productOrderId => ({
    productOrderId, orderId: productOrderId, originalName: original[1][0], productName: original[1][0],
    optionName: original[1][1], quantity: 1, status: 'PAYED', placeOrderStatus: 'NOT_YET',
    sourcePayload: { content: { productOrder: { shippingAddress: {
      name: original[1][2], tel1: original[1][3], baseAddress: original[1][4], detailedAddress: '가상 101호', zipCode: '01234',
    } } } },
  }));
  const lookups = [];
  const session = await boot(t, { naver: {
    async listNewOrders() { return { from: '2026-11-20T00:00:00Z', to: '2026-11-27T00:00:00Z', orders }; },
    async queryProductOrders(productOrderIds, options) {
      lookups.push({ ids: [...productOrderIds].sort(), options });
      return orders.map(({ productOrderId, orderId }, index) => ({ productOrderId, orderId,
        status: index ? 'CANCELED' : 'PAYED', remainQuantity: index ? 0 : 1, claimStatus: index ? 'CANCEL_DONE' : '' }));
    },
  } });
  await session.web('/api/order-intake/collect', json('POST', {}));
  const packing = await (await session.web('/api/order-intake/packing')).json();
  const { date } = await (await session.web('/api/order-intake/dispatch', json('POST', {
    expectedVersion: packing.version, boxIds: [], orderItemIds: packing.orders.map(order => order.id),
  }))).json();
  const boardRoute = '/api/shipping/board?date=' + date;
  const result = await session.run(`${date} 발송 전에 네이버에서 취소된 게 있는지 보고, 당장 준비할 새싹 수유쿠션 수량도 알려줘.`, [
    tool('check_shipping_cancellations', { date }),
    value => {
      assert.equal(value.ok, true);
      assert.deepEqual(value.webTarget, { page: 'shipping', date });
      assert.ok(value.summary.lastCheckedAt);
      const { lastCheckedAt, ...counts } = value.summary;
      assert.deepEqual(counts, { naverBoxCount: 2, matchedCount: 2, queriedCount: 2, readyCount: 1, holdCount: 0, canceledCount: 1, unverifiedCount: 0 });
      return tool('get_shipping_board', { date, batchId: null, registeredAt: null, search: '새싹 수유쿠션' });
    },
    async value => {
      const { registered } = await (await session.web(boardRoute)).json();
      assert.equal(value.registered.boxCount, registered.boxCount);
      assert.equal(value.registered.canceledBoxCount, registered.canceledBoxCount);
      assert.equal(value.registered.quantity, 1);
      assert.equal(value.registered.groups[0].quantity, 1);
      return '취소 1상자를 제외하고 새싹 수유쿠션 1개를 준비하면 됩니다.';
    },
  ]);
  assert.deepEqual(lookups, [{ ids, options: { includeIntake: true, allowMissing: true } }]);
  assert.ok(session.calls.some(call => call.route === '/api/shipping/cancellations/check' && call.method === 'POST' && call.status === 200));
  assert.match(result.content, /네이버 취소 확인.+출고 가능 1상자.+취소 1상자/);
  assert.ok(result.content.includes(`[웹에서 작업 열기](https://system0.example/shipping-board.html?date=${date})`));
  assert.doesNotMatch(JSON.stringify(session.modelRequests), new RegExp(ids.join('|')));
});

test('봇이 등록 상품을 수동 주문으로 저장한 뒤 웹의 임의 세트와 함께 포장·출고하고 로젠 파일을 확인합니다', async t => {
  const trace = [], barcode = '1234567890128', name = '수동 주문 가상 쿠션', setName = '가상 선물 세트 · 컵 1개와 수건 2장';
  const shipping = { recipient: '임의 주문 가상 수령인', phone: '010-9001-0001', baseAddress: '서울 가상구 테스트로 25',
    detailedAddress: '302호', postalCode: '12345', memo: '가상 주문은 문 앞에 놓아 주세요' };
  const workDate = '2026-11-30';
  const session = await boot(t, { botTrace: record => trace.push(record) });
  await session.web('/api/products', json('POST', { barcode, name }), 201);
  const route = '/api/order-intake/manual';
  const { order: webOrder } = await (await session.web(route, json('POST', {
    requestId: 'fb15f31f-7209-4d46-815e-71885e31b55a', workDate, shipping, product: { name: setName, quantity: 1 }, paymentAmount: 18000,
  }))).json();
  let botOrder, dispatchDate;
  const input = { workDate, shipping, product: { barcode, quantity: 2 }, paymentAmount: 56000 };
  const reply = await session.run(`${workDate} 작업에 ${name} 2개, 입금 56000원 수동 주문을 올려줘. 수취인 ${shipping.recipient}, `
    + `전화 ${shipping.phone}, 주소 ${shipping.baseAddress} ${shipping.detailedAddress}, 우편번호 ${shipping.postalCode}, 메모 ${shipping.memo}. `
    + `${webOrder.orderId}의 선물 세트와 한 상자에 넣어 출고 등록하고 로젠 파일도 링크해줘.`, [
    tool('search_product_catalog', { search: name }),
    result => {
      assert.deepEqual(result.products.map(product => product.barcode), [barcode]);
      return tool('create_manual_order', input);
    },
    async result => {
      botOrder = result;
      assert.match(result.orderId, /^M-/);
      assert.deepEqual([result.productName, result.skuBarcode, result.quantity, result.paymentAmount], [name, barcode, 2, 56000]);
      assert.ok(!Object.hasOwn(result, 'shipping'));
      const orders = (await (await session.web(`/api/order-intake?view=management&workDate=${workDate}`)).json()).orders;
      const stored = orders.find(order => order.id === botOrder.id);
      assert.deepEqual(stored.shipping, shipping);
      assert.equal(stored.financial.paymentAmount, 56000);
      assert.equal(orders.find(order => order.id === webOrder.id).skuBarcode, null);
      return tool('create_manual_order', { ...input, shipping: { ...shipping, memo: ' ' + shipping.memo + ' ' } });
    },
    result => {
      assert.equal(result.alreadyCompleted, true);
      assert.equal(result.id, botOrder.id);
      return tool('read_order_packing', { query: null, offset: 0 });
    },
    result => {
      assert.deepEqual(result.orders.map(order => order.id), [webOrder.id, botOrder.id]);
      assert.equal(new Set(result.orders.map(order => order.destinationGroup)).size, 1);
      return tool('save_order_packing', { removeBoxIds: [], boxes: [{ items: [
        { orderItemId: botOrder.id, quantity: 2 }, { orderItemId: webOrder.id, quantity: 1 },
      ] }] });
    },
    result => tool('register_order_dispatch', { boxIds: [result.boxes[0].id], orderItemIds: [] }),
    result => {
      assert.equal(result.registeredCount, 1);
      assert.equal(result.registeredQuantity, 3);
      dispatchDate = result.date;
      return tool('get_logen_export', { date: dispatchDate, registeredAt: null });
    },
    result => {
      assert.equal(result.boxCount, 1);
      return '수동 주문을 저장하고 합포장 상자 1개를 출고 등록했습니다.';
    },
  ]);
  assert.match(reply.content, /수동 주문 등록 · M-/);
  const link = reply.content.match(/\[로젠 등록 파일 받기\]\((https:\/\/system0\.example\/api\/shipping\/logen-export\?[^)]+)\)/);
  assert.ok(link, reply.content);
  assert.ok(!reply.content.includes(shipping.phone) && !reply.content.includes(shipping.baseAddress));
  const download = new URL(link[1]);
  assert.equal(download.searchParams.get('date'), dispatchDate);
  const bytes = Buffer.from(await (await session.web(download.pathname + download.search)).arrayBuffer());
  const book = XLSX.read(bytes, { type: 'buffer' });
  const [, row, extra] = XLSX.utils.sheet_to_json(book.Sheets.rus00, { header: 1 });
  assert.equal(extra, undefined);
  assert.deepEqual([row[0], row[2], row[3], row[6]], [shipping.recipient, shipping.phone,
    `${shipping.baseAddress} ${shipping.detailedAddress}`, shipping.memo]);
  assert.ok(row[5].includes(name) && row[5].includes(setName));
  assert.deepEqual(session.calls.filter(call => call.route === route).map(call => [call.method, call.status]), [['POST', 200], ['POST', 200]]);
  const apiTrace = JSON.stringify(trace.filter(record => record.route === route || record.tool === 'create_manual_order'));
  for (const value of Object.values(shipping)) assert.ok(!apiTrace.includes(value), '도구와 API 기록에 배송 정보를 쓰지 않습니다.');
});

test('수동 주문 입금액과 상품을 웹과 봇에서 함께 확인하고 출고 후에는 금액만 고친다', async t => {
  const session = await boot(t), workDate = '2026-12-28', barcode = '1234567890128';
  const shipping = { recipient: '가상 수동주문', phone: '010-0000-0071', baseAddress: '서울 가상구 검증로 12' };
  await session.web('/api/products', json('POST', { barcode, name: '가상 등록 상품' }), 201);
  const { order } = await (await session.web('/api/order-intake/manual', json('POST', {
    requestId: randomUUID(), workDate, shipping, product: { name: '가상 쿠션', quantity: 1 }, paymentAmount: 12000,
  }))).json();
  const search = tool('read_order_management', { workDate, orderNumber: null, recipient: shipping.recipient, offset: 0 });
  const edit = fields => tool('save_manual_order', { rowId: order.id, paymentAmount: null, barcode: null, name: null, quantity: null, ...fields });
  const check = async () => (await (await session.web('/api/order-intake?view=management&orderNumber=' + order.orderId)).json()).orders[0];
  const result = await session.run(`${shipping.recipient} 주문을 바코드 ${barcode} 2개, 입금액 34,000원으로 수정하고 다시 확인해 줘.`, [
    search, ({ rows: [row] }) => {
      assert.equal(row.paymentAmount, 12000);
      for (const key of ['financial', 'cost', 'shipping', 'expectedSettlementAmount']) assert.ok(!Object.hasOwn(row, key));
      return edit({ paymentAmount: 34000, barcode, quantity: 2 });
    }, search, ({ rows: [row] }) => {
      assert.deepEqual([row.skuBarcode, row.sourceQuantity, row.paymentAmount], [barcode, 2, 34000]);
      return '주문 수정 결과를 확인했습니다.';
    },
  ]);
  assert.match(result.content, /수동 주문 수정/);
  const before = await check();
  assert.deepEqual([before.skuBarcode, before.quantity, before.financial.paymentAmount], [barcode, 2, 34000]);
  const packing = await (await session.web('/api/order-intake/packing')).json();
  await session.web('/api/order-intake/dispatch', json('POST', { expectedVersion: packing.version, orderItemIds: [order.id], boxIds: [] }));
  const byNumber = tool('read_order_management', { workDate: null, recipient: null, orderNumber: order.orderId, offset: 0 });
  await session.run(`${order.orderId} 입금액을 0원으로 정정해 줘.`, [
    byNumber, edit({ paymentAmount: 0, barcode, quantity: 2 }), updated => {
      assert.equal(updated.paymentAmount, 0);
      return '금액을 정정했습니다.';
    },
  ]);
  await session.run(`${order.orderId} 주문 수량을 3개로 바꿔 줘.`, [byNumber, edit({ quantity: 3 }), failure => {
    assert.equal(failure.status, 409);
    return '출고 후에는 수량을 바꿀 수 없습니다.';
  }]);
  const after = await check();
  assert.deepEqual([after.financial.paymentAmount, after.registeredQuantity, after.skuBarcode], [0, 2, barcode]);
  assert.deepEqual(after.shipping, before.shipping);
  assert.ok(!JSON.stringify(session.modelRequests).includes(shipping.phone));
  assert.deepEqual(session.calls.filter(c => c.route === `/api/order-intake/orders/${order.id}/manual` && c.method === 'PATCH')
    .map(c => c.status), [200, 200, 409]);
});

test('수동 주문 대상이 불명확하거나 요청에 없는 입금액은 저장하지 않는다', async t => {
  const session = await boot(t), workDate = '2026-12-28';
  const shipping = { recipient: '가상 동명이인', phone: '010-0000-0072', baseAddress: '서울 가상구 검증로 13' };
  const create = async () => (await (await session.web('/api/order-intake/manual', json('POST', {
    requestId: randomUUID(), workDate, shipping, product: { name: '가상 주문', quantity: 1 }, paymentAmount: 25000,
  }))).json()).order;
  const order = await create();
  await create();
  const edit = tool('save_manual_order', { rowId: order.id, paymentAmount: 10000, quantity: null, barcode: null, name: null });
  const search = orderNumber => tool('read_order_management', { workDate, recipient: shipping.recipient, orderNumber, offset: 0 });
  const blocked = output => { assert.equal(output.ok, false); return '대상 주문과 금액을 확인해 주세요.'; };
  await session.run(`${shipping.recipient} 주문 입금액 10000원으로 바꿔 줘.`, [search(null), edit, blocked]);
  await session.run(`${order.orderId} 입금액 알려 줘.`, [search(order.orderId), edit, blocked]);
  assert.ok(!session.calls.some(c => c.route.startsWith('/api/order-intake/') && c.method === 'PATCH'));
});

async function dispatchSingleOrder(session) {
  const { version, orders } = await (await session.web('/api/order-intake/packing')).json();
  assert.equal(orders.length, 1);
  const { date } = await (await session.web('/api/order-intake/dispatch', json('POST', {
    expectedVersion: version, orderItemIds: [orders[0].id], boxIds: [],
  }))).json();
  return date;
}

test('봇과 웹은 수동 주문을 출고일로 집계하고 출고 전 입금액은 제외합니다', async t => {
  const session = await boot(t);
  const shipping = { recipient: '정산 검증용 수령인', phone: '010-9000-0001', baseAddress: '서울 가상구 검증로 1' };
  const product = { name: '가상 정산 세트', quantity: 2 };
  await session.web('/api/order-intake/manual', json('POST', {
    requestId: randomUUID(), workDate: '2026-11-29', shipping, product, paymentAmount: 18000,
  }));
  const date = await dispatchSingleOrder(session);
  const period = { startDate: date, endDate: date }, route = '/api/settlement?' + new URLSearchParams(period);
  const check = async result => {
    const amount = 18000;
    const web = await (await session.web(route)).json();
    assert.deepEqual(result.channels, web.channels);
    assert.deepEqual(result.total, web.total);
    assert.match(result.display, /출고일 기준/);
    assert.equal(result.total.boxCount, 1);
    assert.equal(result.channels.manual.paymentAmount, amount);
    assert.equal(result.total.salesAmount, amount);
    assert.equal(result.total.productCost, null);
    assert.equal(result.channels.manual.shippingIncome, null);
    assert.equal(result.channels.manual.commission, 0);
    assert.equal(result.channels.manual.expectedSettlementAmount, amount);
    assert.equal(result.total.expectedSettlementAmount, amount);
    assert.ok(!Object.hasOwn(result, 'products'));
    assert.deepEqual(result.webTarget, { page: 'settlement', ...period });
    return `출고일 기준 총 판매금액은 ${amount}원입니다.`;
  };
  const reply = await session.run('오늘 채널별 매출을 알려줘.', [
    tool('read_sales_settlement', period), check,
  ]);
  assert.ok(reply.content.includes('https://system0.example/settlement.html?' + new URLSearchParams(period)));
  assert.ok(!JSON.stringify(session.modelRequests).includes(product.name));
  const added = await session.run(`${date} 작업에 ${product.name} 2개, 입금 24000원으로 수동 주문을 등록해줘. `
    + `${shipping.recipient} ${shipping.phone} ${shipping.baseAddress}. 오늘 판매 정산에 반영됐는지도 확인해줘.`, [
    tool('create_manual_order', { workDate: date, product, paymentAmount: 24000,
      shipping: { ...shipping, detailedAddress: null, postalCode: null, memo: null } }),
    result => {
      assert.equal(result.paymentAmount, 24000);
      return tool('read_sales_settlement', period);
    },
    check,
  ]);
  assert.match(added.content, /18000원/);
  assert.deepEqual(session.calls.filter(call => call.route === '/api/settlement').map(call => call.method), ['GET', 'GET']);
});

test('봇이 쿠팡 수수료율을 조회·저장하고 웹과 같은 상품 결제액 기준으로 정산예정액을 읽습니다', async t => {
  const session = await boot(t);
  const path = '/api/settlement/coupang-commission';
  const read = tool('read_coupang_commission', {}), save = rate => tool('set_coupang_commission', { rate });
  const form = new FormData();
  form.append('file', new Blob([workbookBytes([
    ['주문번호', '묶음배송번호', '옵션ID', '등록상품명', '등록옵션명', '구매수(수량)', '수취인이름', '수취인 주소', '운송장번호', '출고일(발송일)', '주문일', '결제액', '배송비', '수취인전화번호'],
    ['100', '200', '300', original[1][0], original[1][1], 2, '가상 고객', '서울 가상구 검증로 1', '', '', '2026-12-01', 24000, 3500, '010-9000-0001'],
  ])]), 'DeliveryList.xlsx');
  await session.web('/api/order-intake/coupang', { method: 'POST', body: form });
  const date = await dispatchSingleOrder(session), period = { startDate: date, endDate: date };
  const reply = await session.run(`쿠팡 수수료율을 10.25%로 저장하고 ${date}의 예상 수수료와 정산액을 확인해줘.`, [
    read,
    result => { assert.equal(result.rate, null); return save(10.25); },
    result => {
      assert.deepEqual([result.rate, result.changed], [10.25, true]);
      return tool('read_sales_settlement', period);
    },
    async result => {
      const web = await (await session.web('/api/settlement?' + new URLSearchParams(period))).json();
      assert.equal(result.coupangCommissionRate, 10.25);
      assert.deepEqual(result.channels.coupang, web.channels.coupang);
      assert.partialDeepStrictEqual(result.channels.coupang, { commission: 2460, expectedSettlementAmount: 21540 });
      return '예상 수수료 2,460원, 정산예정액 21,540원입니다.';
    },
  ]);
  assert.match(reply.content, /전체 기간 · 10\.25% 저장/);
  assert.match(reply.content, /21,540원/);
  const conflict = await session.run('쿠팡 수수료율 9%로 바꿔줘.', [
    read,
    async result => {
      assert.equal(result.rate, 10.25);
      await session.web(path, json('PUT', { rate: 0, expected: 10.25 }));
      return save(9);
    },
    result => { assert.equal(result.status, 409); return read; },
    result => { assert.equal(result.rate, 0); return save(9); },
    result => { assert.equal(result.ok, false); return '다시 요청해 주세요.'; },
  ]);
  assert.match(conflict.content, /미완료/);
  assert.equal((await (await session.web(path)).json()).rate, 0);
  const reset = await session.run('쿠팡 수수료율을 초기화해줘.', [read, save(null), '초기화했습니다.']);
  assert.match(reset.content, /전체 기간 · 초기화/);
  assert.equal((await (await session.web(path)).json()).rate, null);
  assert.deepEqual(session.calls.filter(call => call.route === path && call.method === 'PUT').map(call => call.status), [200, 409, 200]);
});

test('쿠팡 수수료율은 조회 요청이나 직원이 지정하지 않은 값으로 변경하지 않습니다', async t => {
  const session = await boot(t), read = tool('read_coupang_commission', {});
  for (const [text, actions] of [
    ['쿠팡 수수료율 9% 맞아?', [read, tool('set_coupang_commission', { rate: 9 })]],
    ['쿠팡 수수료율을 9%에서 11%로 변경해줘.', [read, tool('set_coupang_commission', { rate: 9 })]],
    ['쿠팡 수수료율이 9%인지 확인하고 상품 원가를 저장해줘.', [read, tool('set_coupang_commission', { rate: 9 })]],
    ['쿠팡 수수료율 9%로 저장해줘.', [read, tool('set_coupang_commission', { rate: 10 })]],
    ['쿠팡 수수료율 9%로 변경해줘.', [tool('set_coupang_commission', { rate: 9 })]],
  ]) {
    const response = await session.run(text, [...actions, '저장할 수 없습니다.']);
    assert.match(response.content, /미완료/);
  }
  assert.ok(!session.calls.some(call => call.method === 'PUT'));
});

test('봇이 등록 상품 배송비를 바꿔 로젠 엑셀에 적용하고 최신 웹 설정을 보존합니다', async t => {
  const session = await boot(t), barcode = '1234567890128', name = '배송비 테스트 라운지';
  const feePath = `/api/products/${barcode}/shipping-fee`;
  await session.web('/api/products', json('POST', { barcode, name }), 201);
  const { order } = await (await session.web('/api/order-intake/manual', json('POST', {
    requestId: randomUUID(), workDate: koreaDate(new Date()), product: { barcode, quantity: 1 }, paymentAmount: 67000,
    shipping: { recipient: '가상 라운지 수취인', phone: '010-0000-0113', baseAddress: '서울 가상구 검증로 11' },
  }))).json();
  let date;
  const reply = await session.run(`${name}의 로젠 배송비를 4500원으로 바꿔. ${order.orderId} 주문만 출고 등록하고 그 날짜의 로젠 엑셀도 알려줘.`, [
    tool('search_product_catalog', { search: name }),
    result => {
      assert.deepEqual(result.products.map(product => [product.barcode, product.shippingFeeKrw]), [[barcode, 3800]]);
      return tool('set_product_shipping_fee', { barcode, shippingFeeKrw: 4500 });
    },
    result => {
      assert.deepEqual([result.ok, result.changed, result.product.shippingFeeKrw], [true, true, 4500]);
      return tool('read_order_packing', { offset: 0, query: order.orderId });
    },
    result => {
      assert.deepEqual(result.orders.map(item => item.id), [order.id]);
      return tool('register_order_dispatch', { orderItemIds: [order.id], boxIds: [] });
    },
    result => {
      date = result.date;
      return tool('get_logen_export', { date, registeredAt: null });
    },
    result => {
      assert.equal(result.boxCount, 1);
      return '로젠 배송비를 저장하고 주문을 출고 등록했습니다.';
    },
  ]);
  assert.match(reply.content, /로젠 배송비 · 배송비 테스트 라운지 · 4,500원 저장/);
  const bytes = await (await session.web(`/api/shipping/logen-export?date=${date}`)).arrayBuffer();
  const book = XLSX.read(Buffer.from(bytes), { type: 'buffer' });
  const [headers, data] = XLSX.utils.sheet_to_json(book.Sheets.rus00, { header: 1 });
  assert.equal(Number(data[headers.indexOf('택배비')]), 4500);

  const conflict = await session.run(`${barcode} 로젠 배송비를 4700원으로 바꿔줘.`, [
    tool('search_product_catalog', { search: barcode }),
    async result => {
      assert.equal(result.products[0].shippingFeeKrw, 4500);
      await session.web(feePath, json('PUT', { shippingFeeKrw: 4600, expected: 4500 }));
      return tool('set_product_shipping_fee', { barcode, shippingFeeKrw: 4700 });
    },
    result => {
      assert.equal(result.ok, false);
      assert.equal(result.status, 409);
      assert.match(result.reason, /배송비는 4,600원/);
      return '웹에서 변경된 현재 배송비는 4,600원입니다.';
    },
  ]);
  assert.match(conflict.content, /배송비는 4,600원/);
  assert.deepEqual(session.calls.filter(call => call.route === feePath).map(call => [call.method, call.status]), [['PUT', 200], ['PUT', 409]]);
});

test('웹과 봇이 직접 교환의 접수부터 회수·정산·재출고·송장 연결까지 같은 상태를 사용합니다', async t => {
  const trace = [], route = '/api/order-intake/exchanges';
  const session = await boot(t, { botTrace: record => trace.push(record) });
  const shipping = { recipient: '교환 원주문 수취인', phone: '010-9001-0884', baseAddress: '서울 가상구 테스트로 48', detailedAddress: '907호' };
  const workDate = koreaDate(new Date()), month = workDate.slice(0, 7), sellPrice = 54000;
  const { order: originalOrder } = await (await session.web('/api/order-intake/manual', json('POST', {
    requestId: randomUUID(), workDate, shipping, product: { name: '원판매 쿠션 17cm', quantity: 2 }, paymentAmount: sellPrice,
  }))).json();
  let packing = await (await session.web('/api/order-intake/packing')).json();
  const originalDispatch = await (await session.web('/api/order-intake/dispatch', json('POST', {
    expectedVersion: packing.version, boxIds: [], orderItemIds: [originalOrder.id],
  }))).json();
  const readOrder = orderNumber => tool('read_order_management', { workDate: null, recipient: null, orderNumber, offset: 0 });
  const orderView = async orderNumber => (await (await session.web('/api/order-intake?' + new URLSearchParams({ view: 'management', orderNumber }))).json()).orders[0];
  const readExchange = exchangeId => tool('read_direct_exchanges', { exchangeId, originalItemId: null, orderItemId: null });
  const reason = '상담용 교환 내용', replacement = '교환 쿠션 15cm';
  let exchange;
  const created = await session.run(`${originalOrder.productOrderId} 원상품주문의 1개를 ${replacement}로 교환 접수해줘. 사유는 ${reason}이고 회수 확인 후 보낼 거야.`, [
    readOrder(originalOrder.productOrderId),
    result => {
      assert.equal(result.rows[0].exchangeEligible, true);
      assert.equal(result.rows[0].registeredQuantity, 2);
      assert.equal(result.rows[0].registeredBoxes[0].dispatchNumber, originalDispatch.dispatchBoxes[0].dispatchNumber);
      return tool('create_direct_exchange', { originalItemId: result.rows[0].id, originalBoxId: result.rows[0].registeredBoxes[0].id,
        workDate, product: { name: replacement, quantity: 1 }, shipping: null, reason, releaseMode: 'after_return', recovery: 'pending' });
    },
    async result => {
      exchange = result.exchange;
      assert.equal(exchange.originalOrderId, originalOrder.orderId);
      assert.match(exchange.orderId, /^X-/);
      assert.equal(exchange.recovery, 'pending');
      assert.equal(exchange.hasReason, true);
      assert.ok(!Object.hasOwn(exchange, 'reason') && !Object.hasOwn(exchange, 'shipping'));
      const child = await orderView(exchange.orderId);
      assert.equal(child.exchangeId, exchange.id);
      assert.equal(child.dispatchHeld, true);
      return '직접 교환을 접수했습니다. 회수 확인 후 발송할 수 있습니다.';
    },
  ]);
  assert.match(created.content, /직접 교환 접수 · X-/);
  const exchangeRoute = `${route}/${exchange.id}`;
  const { exchange: agreement } = await (await session.web(`${exchangeRoute}/movements`, json('POST', {
    requestId: randomUUID(), kind: 'price_refunded', agreedAmount: 4000, settledAmount: null, settledDate: null,
  }))).json();
  const refund = agreement.movements.find(movement => movement.kind === 'price_refunded');
  let dispatchDate, exchangeDispatchNumber;
  const processed = await session.run(`${exchange.orderId} 교환품을 회수했어. 약정한 상품 차액 4천 원 환불을 ${workDate}에 실제 지급했어. `
    + '같은 날 고객이 교환 배송비 3천 원 입금했고 반송 택배비 2천 원은 회사가 지급했어. 각각 기록한 뒤 교환품 하나만 포장해서 출고 등록하고 오늘 로젠 파일과 이번 달 정산을 알려줘.', [
    readExchange(exchange.id),
    result => {
      assert.deepEqual(result.exchange.movements.map(entry => [entry.id, entry.kind, entry.settledAmount]), [[refund.id, 'price_refunded', null]]);
      return tool('update_exchange_recovery', { exchangeId: exchange.id, recovery: 'received' });
    },
    result => {
      assert.equal(result.exchange.recovery, 'received');
      return tool('settle_exchange_movement', { exchangeId: exchange.id, movementId: refund.id, settledAmount: 4000, settledDate: workDate });
    },
    result => {
      assert.equal(result.exchange.movements.find(item => item.id === refund.id).settledDate, workDate);
      return tool('record_exchange_movement', { exchangeId: exchange.id, kind: 'shipping_received', agreedAmount: 3000, settledAmount: 3000, settledDate: workDate });
    },
    () => tool('record_exchange_movement', { exchangeId: exchange.id, kind: 'return_shipping_cost', agreedAmount: 2000, settledAmount: 2000, settledDate: workDate }),
    () => tool('read_order_packing', { query: exchange.orderId, offset: 0 }),
    result => {
      assert.deepEqual(result.orders.map(order => [order.id, order.availableQuantity]), [[exchange.orderItemId, 1]]);
      return tool('save_order_packing', { removeBoxIds: [], boxes: [{ items: [{ orderItemId: exchange.orderItemId, quantity: 1 }] }] });
    },
    result => tool('register_order_dispatch', { boxIds: [result.boxes[0].id], orderItemIds: [] }),
    result => {
      assert.equal(result.registeredCount, 1);
      dispatchDate = result.date;
      exchangeDispatchNumber = result.dispatchBoxes[0].dispatchNumber;
      return tool('read_exchange_settlement', { month });
    },
    async result => {
      const totals = await (await session.web(`${route}/settlement?month=${month}`)).json();
      assert.deepEqual([result.productSalesAdjustment, result.shippingIncome, result.shippingExpense, result.movementCount], [-4000, 3000, 2000, 3]);
      for (const field of ['productSalesAdjustment', 'shippingIncome', 'shippingExpense', 'movementCount']) assert.equal(result[field], totals[field]);
      return tool('get_logen_export', { date: dispatchDate, registeredAt: null });
    },
    () => '회수 확인과 실제 입출금을 저장했습니다. 교환품 1개를 출고 등록했습니다.',
  ]);
  assert.match(processed.content, /교환 회수 상태 저장/);
  assert.match(processed.content, /회사 부담 회수 배송비 기록/);
  assert.match(processed.content, /로젠 등록 파일 받기/);
  const { exchange: latest } = await (await session.web(exchangeRoute)).json();
  assert.equal(latest.registeredQuantity, 1);
  assert.equal((await orderView(originalOrder.orderId)).financial.paymentAmount, sellPrice);
  assert.ok(!(await orderView(exchange.orderId)).financial.paymentAmount, '교환 접수 자체의 새 매출은 없어야 합니다.');
  const logen = await session.web(`/api/shipping/logen-export?date=${dispatchDate}`);
  const columns = XLSX.read(Buffer.from(await logen.arrayBuffer()), { type: 'buffer' });
  const [, ...labels] = XLSX.utils.sheet_to_json(columns.Sheets.rus00, { header: 1 });
  const replacementLabel = labels.find(row => row[5].includes(replacement));
  assert.deepEqual([replacementLabel[0], replacementLabel[2], replacementLabel[3]],
    [shipping.recipient, shipping.phone, `${shipping.baseAddress} ${shipping.detailedAddress}`]);

  const trackingNumber = '990000001273';
  const attachment = session.addAttachment(courierFile([{ trackingNumber, internalId: replacementLabel[13], productName: replacement,
    recipient: shipping.recipient, phone: shipping.phone, address: `${shipping.baseAddress} ${shipping.detailedAddress}` }]));
  const linked = await session.run(`이 로젠 출력완료 파일로 ${exchange.orderId} 교환품에 송장을 연결해줘.`, [
    readOrder(exchange.orderId),
    result => readExchange(result.rows[0].exchangeId),
    () => tool('attach_exchange_tracking', { exchangeId: exchange.id }),
    result => {
      assert.equal(result.exchange.dispatchBoxes[0].dispatchNumber, exchangeDispatchNumber);
      assert.equal(result.exchange.dispatchBoxes[0].trackingNumber, trackingNumber);
      return '교환 상자의 새 송장을 연결했습니다.';
    },
  ], [attachment]);
  assert.match(linked.content, /교환 송장 연결/);
  const { exchange: persisted } = await (await session.web(exchangeRoute)).json();
  assert.equal(persisted.dispatchBoxes[0].trackingNumber, trackingNumber);
  const exchangeTrace = JSON.stringify(trace.filter(record => record.route?.startsWith(route) || record.tool?.includes('exchange')));
  for (const value of [...Object.values(shipping), reason]) assert.ok(!exchangeTrace.includes(value));
  for (const value of Object.values(shipping)) assert.ok(!linked.content.includes(value) && !processed.content.includes(value));
});

test('공용 자동 포장은 봇의 단순 조회로 바뀌지 않고 켜기·끄기 요청은 웹에 반영합니다', async t => {
  const session = await boot(t);
  const route = '/api/order-intake/packing';
  const read = tool('read_order_packing', { query: '자동 포장 설정', offset: 0 });
  const set = enabled => tool('set_automatic_packing', { enabled });
  const settings = async () => (await (await session.web(route)).json()).automaticPackingEnabled;
  await session.run('자동 포장이 켜져 있나 확인해줘.', [
    read, result => {
      assert.equal(result.automaticPackingEnabled, false);
      assert.equal(result.orders, undefined);
      return set(true);
    },
    result => {
      assert.equal(result.ok, false);
      return '자동 포장은 꺼져 있습니다.';
    },
  ]);
  assert.ok(!session.calls.some(call => call.route === route && call.method === 'PATCH'));
  const enabled = await session.run('자동 포장 켜 주세요.', [read, set(true), result => {
    assert.equal(result.automaticPackingEnabled, true);
    return '자동 포장을 켰습니다.';
  }]);
  assert.match(enabled.content, /자동 포장 설정 · 켜짐/);
  assert.equal(await settings(), true);
  const disabled = await session.run('자동 포장 설정을 꺼줘.', [read, set(false), result => {
    assert.equal(result.automaticPackingEnabled, false);
    return '자동 포장을 껐습니다.';
  }]);
  assert.match(disabled.content, /자동 포장 설정 · 꺼짐/);
  assert.equal(await settings(), false);
});

function packingPair(orderId) {
  return [1, 2].map(number => ({
    orderId, productOrderId: orderId + '0' + number, quantity: 1,
    shippingGroupId: orderId, externalProductId: '15',
    originalName: original[1][0], productName: original[1][0], optionName: original[1][1],
    sourcePayload: { content: { productOrder: { productClass: number === 1 ? '조합형옵션상품' : '추가구성상품', shippingAddress: {
      name: '추천 테스트 수령인', zipCode: '12345', baseAddress: '서울 가상구 학습로 15',
      detailedAddress: '테스트 상세', tel1: '010-9000-0001',
    } } } },
  }));
}

test('봇은 자동 포장과 같은 구성으로 다시 저장해도 학습을 제외하지 않고 실제 수정만 제외할 수 있습니다', async t => {
  const previous = ['2026112701000011', '2026112701000022'], next = '2026112701000033';
  const orders = previous.flatMap(packingPair);
  const session = await boot(t, { naver: { async listNewOrders() { return { orders }; } } });
  const route = '/api/order-intake/packing';
  const packing = async () => (await session.web(route)).json();
  const collect = () => session.web('/api/order-intake/collect', json('POST', {}));
  await collect();
  const initial = await packing();
  const boxes = previous.map(id => ({ items: initial.orders.filter(row => row.orderId === id).map(row => ({ orderItemId: row.id, quantity: 1 })) }));
  const saved = await (await session.web(route, json('PATCH', { expectedVersion: initial.version, boxes, removeBoxIds: [] }))).json();
  const { dispatchBoxes } = await (await session.web('/api/order-intake/dispatch', json('POST', {
    expectedVersion: saved.version, boxIds: saved.boxes.map(row => row.id), orderItemIds: [],
  }))).json();
  for (const { id } of dispatchBoxes) {
    const at = new Date(Date.UTC(2026, 8, id, 3)).toISOString();
    session.db.prepare('UPDATE order_dispatch_boxes SET registered_at=? WHERE id=?').run(at, id);
    session.db.prepare("INSERT INTO order_dispatch_manual_tracking VALUES (?, 'KGB', '로젠택배', ?, ?, '가상 이력')")
      .run(id, String(10000000000 + id), at);
  }
  await session.web(route, json('PATCH', { expectedVersion: (await packing()).version, automaticPackingEnabled: true }));
  orders.push(...packingPair(next));
  await collect();
  const auto = await packing();
  assert.equal(auto.learning[0].status, 'auto');
  const read = tool('read_order_packing', { offset: 0, query: next });
  const change = kind => tool('update_packing_learning', { kind, orderItemId: auto.orders[0].id });
  const exclude = async () => session.run(`${next} 이번만 학습에서 제외해줘.`, [read, change('exclude'), '학습 상태를 확인했습니다.']);
  assert.match((await exclude()).content, /학습에 반영된 포장 수정이 없습니다/);
  const [box] = auto.boxes;
  const repacked = await (await session.web(route, json('PATCH', { expectedVersion: auto.version, removeBoxIds: [box.id], boxes: [{ items: box.items }] }))).json();
  let viewed;
  await session.run(`${next} 현재 포장과 학습 상태 확인해줘.`, [read, result => {
    viewed = result.learning[0];
    return '수동으로 재포장한 상자입니다.';
  }]);
  assert.equal(viewed.status, 'edited');
  assert.equal(viewed.predictionStatus, 'auto');
  assert.equal(viewed.evidenceCount, 2);
  assert.equal(viewed.learningState, 'none');
  assert.match((await exclude()).content, /학습에 반영된 포장 수정이 없습니다/);
  const release = await session.run(`${next} 자동 포장 풀어줘.`, [read, change('release'), '수동 포장입니다.']);
  assert.match(release.content, /해제할 수 있는 자동 포장/);
  assert.equal((await packing()).version, repacked.version);
  assert.equal(session.calls.filter(call => call.route === route && call.method === 'PATCH').length, 0);
  const manual = await session.run(`${next} 수동 포장 풀고 이번만 학습에서 제외해줘.`, [
    read, tool('save_order_packing', { removeBoxIds: [repacked.boxes[0].id], boxes: [] }), change('exclude'),
    '포장을 풀고 이번 수정은 학습에서 제외했습니다.',
  ]);
  assert.match(manual.content, /이번 포장 구성 학습 제외/);
  const after = await packing();
  assert.equal(after.learning[0].learningState, 'excluded');
  assert.equal(after.summary.unallocatedQuantity, 2);
});

test('배송비 묶음이 다른 웹 합포장을 한 번 학습하면 봇 수집 즉시 묶고, 해제와 학습 변경이 웹에 반영됩니다', async t => {
  const first = '2026112701000011', next = '2026112701000022';
  const separate = id => packingPair(id).map(row => ({ ...row, shippingGroupId: row.productOrderId }));
  const orders = separate(first);
  const session = await boot(t, { naver: { async listNewOrders() { return { orders }; } } });
  const route = '/api/order-intake/packing';
  const packing = async () => (await session.web(route)).json();
  await session.web('/api/order-intake/collect', json('POST', {}));
  const initial = await packing();
  await session.web(route, json('PATCH', { expectedVersion: initial.version, removeBoxIds: [],
    boxes: [{ items: initial.orders.map(order => ({ orderItemId: order.id, quantity: 1 })) }] }));
  await session.web(route, json('PATCH', { expectedVersion: (await packing()).version, automaticPackingEnabled: true }));
  orders.push(...separate(next));
  const read = tool('read_order_packing', { offset: 0, query: next });
  const collected = await session.run(`주문 수집하고 ${next} 자동 포장됐는지 보여줘.`, [
    tool('collect_naver_orders', { lookbackDays: null, workDate: null }),
    result => {
      assert.deepEqual(result.autoPacking, { automatic: 1, suggested: 0 });
      return read;
    },
    result => {
      assert.equal(result.learning.length, 1);
      const [entry] = result.learning;
      assert.equal(entry.status, 'auto');
      assert.match(entry.reason, /배송비 묶음/);
      assert.equal(entry.predictionStatus, 'auto');
      assert.equal(entry.learningState, 'none');
      assert.equal(entry.canRelease, true);
      assert.equal(entry.evidenceCount, 1);
      assert.equal(result.boxes.length, 1);
      assert.equal(result.boxes[0].items.length, 2);
      return '수집할 때 두 상품이 한 상자로 자동 포장됐습니다.';
    },
  ]);
  assert.match(collected.content, /🤖 자동 포장 1건/);
  assert.ok(!session.calls.some(call => call.route === route && call.method === 'PATCH'));
  const auto = await packing();
  assert.equal(auto.boxes.length, 2);
  assert.equal(auto.summary.unallocatedQuantity, 0);
  const id = auto.orders.find(order => order.orderId === next).id;
  const change = kind => tool('update_packing_learning', { kind, orderItemId: id });
  await session.run(`${next} 자동 포장 풀고 이번만 학습에서 빼줘.`, [
    read, change('release'), result => {
      assert.equal(result.boxes.length, 0);
      assert.equal(result.learning[0].learningState, 'applied');
      return change('exclude');
    }, '해제한 구성을 학습에서 제외했습니다.',
  ]);
  const excluded = await packing();
  assert.equal(excluded.learning.find(row => row.orderItemIds.includes(id)).learningState, 'excluded');
  assert.equal(excluded.boxes.length, 1);
  assert.equal(excluded.summary.unallocatedQuantity, 2);
  await session.run(`${next} 해제한 구성을 학습에 다시 포함해줘.`, [read, change('include'), '다시 포함했습니다.']);
  const included = await packing();
  assert.equal(included.learning.find(row => row.orderItemIds.includes(id)).learningState, 'applied');
  assert.deepEqual(included.boxes, excluded.boxes);
});

test('웹 분리포장을 학습한 추천을 봇에서 조회하고 직원 요청으로 적용·학습 제외·재포함·해제합니다', async t => {
  const first = '2026112701000011', next = '2026112701000022';
  const lot = id => ({ ...packingPair(id)[0], quantity: 2 });
  const orders = [lot(first)];
  const session = await boot(t, { naver: { async listNewOrders() { return { orders }; } } });
  const route = '/api/order-intake/packing';
  const packing = async () => (await session.web(route)).json();
  await session.web('/api/order-intake/collect', json('POST', {}));
  const initial = await packing();
  const box = { items: [{ orderItemId: initial.orders[0].id, quantity: 1 }] };
  await session.web(route, json('PATCH', { expectedVersion: initial.version, removeBoxIds: [], boxes: [box, box] }));
  await session.web(route, json('PATCH', { expectedVersion: (await packing()).version, automaticPackingEnabled: true }));
  orders.push(lot(next));
  const read = tool('read_order_packing', { offset: 0, query: next });
  const change = (kind, orderItemId) => tool('update_packing_learning', { kind, orderItemId });
  let id;
  const collected = await session.run(`주문 수집하고 ${next} 포장 추천이 있는지 보여줘.`, [
    tool('collect_naver_orders', { lookbackDays: null, workDate: null }),
    result => {
      assert.equal(result.autoPacking.suggested, 1);
      return read;
    },
    result => {
      assert.equal(result.learning.length, 1);
      const [entry] = result.learning;
      assert.equal(entry.status, 'suggested');
      assert.equal(entry.predictionStatus, 'suggested');
      assert.equal(entry.learningState, 'none');
      assert.equal(entry.evidenceCount, 1);
      assert.deepEqual(entry.boxes.map(box => box.items[0].quantity), [1, 1]);
      assert.equal(result.boxes.length, 0);
      id = result.orders[0].id;
      return '두 상자에 한 개씩 담는 분리포장 추천이 있습니다.';
    },
  ]);
  assert.match(collected.content, /포장 추천 1건/);
  await session.run(`${next} 포장 추천 적용할 수 있어?`, [read, change('apply', id), result => {
    assert.equal(result.ok, false);
    return '추천이 있으며 적용하지 않았습니다.';
  }]);
  const pending = await session.run(`${next} 이번만 학습에서 제외해줘.`, [read, change('exclude', id), '추천만 있습니다.']);
  assert.match(pending.content, /학습에 반영된 포장 수정이 없습니다/);
  await session.run(`${first} 자동 포장을 풀어줘.`, [
    tool('read_order_packing', { offset: 0, query: first }),
    change('release', initial.orders[0].id), result => {
      assert.match(result.error, /해제할 수 있는/);
      return '직원이 직접 구성한 상자는 자동 포장 해제 대상이 아닙니다.';
    },
  ]);
  assert.ok(!session.calls.some(call => call.route === route && call.method === 'PATCH'));
  const saved = await session.run(`${next} 포장 추천 적용하고 이번만 학습에서 빼줘.`, [
    read, change('apply', id), result => {
      assert.equal(result.learning[0].status, 'edited');
      assert.equal(result.learning[0].learningState, 'applied');
      assert.equal(result.boxes.length, 2);
      return change('exclude', id);
    },
    result => {
      assert.equal(result.learning[0].status, 'excluded');
      assert.equal(result.learning[0].learningState, 'excluded');
      return '포장 추천을 적용하고 학습에서 제외했습니다.';
    },
  ]);
  assert.match(saved.content, /포장 추천 적용/);
  assert.match(saved.content, /이번 포장 구성 학습 제외/);
  const excluded = await packing();
  assert.equal(excluded.learning.find(row => row.orderItemIds.includes(id)).status, 'excluded');
  assert.equal(excluded.boxes.length, 4);
  const repeated = await session.run(`${next} 학습에서 제외해줘.`, [read, change('exclude', id), '이미 제외한 구성입니다.']);
  assert.match(repeated.content, /이미 학습에서 제외/);
  await session.run(`${next} 포장을 학습에 다시 포함해줘.`, [read, change('include', id), result => {
    assert.equal(result.learning[0].status, 'edited');
    assert.equal(result.learning[0].learningState, 'applied');
    return '학습에 다시 포함했습니다.';
  }]);
  const included = await packing();
  assert.equal(included.learning.find(row => row.orderItemIds.includes(id)).status, 'edited');
  assert.deepEqual(included.boxes, excluded.boxes);
  for (const order of orders.filter(order => order.orderId === next)) order.shippingGroupId = 'changed-group';
  await session.web('/api/order-intake/collect', json('POST', {}));
  await session.run(`${next} 이번만 학습에서 제외해줘.`, [read, change('exclude', id), result => {
    assert.match(result.error, /검토가 필요한 포장/);
    return '배송 조건이 바뀌어 포장 검토가 필요합니다.';
  }]);
  const released = await session.run(`${next} 추천 적용한 상자 구성을 풀어줘.`, [
    read, result => {
      assert.equal(result.learning[0].needsReview, true);
      assert.equal(result.learning[0].learningState, 'none');
      assert.equal(result.learning[0].canRelease, true);
      return change('release', id);
    },
    result => {
      assert.equal(result.boxes.length, 0);
      assert.deepEqual(result.orders.map(order => order.availableQuantity), [2]);
      return '추천 적용을 해제했습니다.';
    },
  ]);
  assert.match(released.content, /포장 해제 · 미배정 복원/);
  const after = await packing();
  assert.equal(after.boxes.length, 2);
  assert.equal(after.summary.unallocatedQuantity, 2);
  assert.ok(after.boxes.every(box => box.items.every(item => item.orderItemId === initial.orders[0].id)));
  assert.ok(!JSON.stringify(session.modelRequests).includes('서울 가상구 학습로 15'));
});

test('봇은 포장계획에서 합친 상자를 바로 풀지 않고 합포장을 되돌린 뒤 요청한 기본 상자만 풉니다', async t => {
  const orderId = '2026112701000011', orders = packingPair(orderId);
  const session = await boot(t, { naver: { async listNewOrders() { return { orders }; } } });
  const route = '/api/order-intake/packing';
  const packing = async () => (await session.web(route)).json();
  await session.web('/api/order-intake/collect', json('POST', {}));
  const initial = await packing();
  const merged = await (await session.web(route, json('PATCH', { expectedVersion: initial.version, planOps: [
    { kind: 'seed', orderItemIds: initial.orders.map(row => row.id) }, { kind: 'merge', boxes: ['1', '2'] },
  ] }))).json();
  const read = tool('read_order_packing', { offset: 0, query: orderId });
  const remove = id => tool('save_order_packing', { removeBoxIds: [id], boxes: [] });
  const blocked = await session.run(`${orderId} 3번 상자 풀어줘.`, [read, remove(merged.boxes[0].id), '먼저 작업을 되돌려야 합니다.']);
  assert.match(blocked.content, /포장계획의 분리·합포장 작업을 먼저 되돌려/);
  assert.ok(!session.calls.some(call => call.route === route && call.method === 'PATCH'));
  const changed = await session.run(`${orderId} 합포장을 되돌리고 1번 상자만 미배정으로 돌려줘.`, [
    read, result => {
      assert.equal(result.boxes[0].planOperation, 'merge');
      assert.equal(result.boxes[0].canUndo, true);
      return tool('save_packing_plan', { planOps: [{ kind: 'undo', box: '3' }] });
    },
    result => {
      const box = result.boxes.find(row => row.displayNumber === '1');
      assert.equal(box.planOperation, 'seed');
      return remove(box.id);
    },
    '합포장을 되돌리고 1번 상자를 풀었습니다.',
  ]);
  assert.match(changed.content, /해제 1개/);
  const after = await packing();
  assert.deepEqual(after.boxes.map(box => box.displayNumber), ['2']);
  assert.equal(after.summary.unallocatedQuantity, 1);
});

test('수집 주문 합포장과 낱개 분리는 봇과 웹에서 같은 상자와 잔여 수량을 사용합니다', async t => {
  const first = '202611270200000001', second = '202611270200000002';
  const order = (productOrderId, quantity) => ({
    productOrderId, orderId: productOrderId, quantity,
    originalName: original[1][0], productName: original[1][0], optionName: original[1][1],
    sourcePayload: { content: { productOrder: { shippingAddress: {
      name: '포장 테스트 수령인', zipCode: '12345', baseAddress: '서울 가상 배송 주소',
      detailedAddress: '가상 배송 상세', tel1: '010-9000-0001',
    } } } },
  });
  const session = await boot(t, { naver: { async listNewOrders() {
    return { from: '2026-11-20T00:00:00Z', to: '2026-11-27T00:00:00Z', orders: [order(first, 2), order(second, 1)] };
  } } });
  await session.web('/api/order-intake/collect', json('POST', {}));
  const route = '/api/order-intake/packing';
  const initial = await (await session.web(route)).json();
  const firstId = initial.orders.find(row => row.productOrderId === first).id;
  const secondId = initial.orders.find(row => row.productOrderId === second).id;
  const item = (orderItemId, quantity = 1) => ({ orderItemId, quantity });
  const combined = await session.run(`${first} 2개 중 1개와 ${second} 1개를 같은 상자에 넣고, 남은 1개는 다른 상자로 저장해줘.`, [
    tool('read_order_packing', { offset: 0, query: null }),
    result => {
      assert.equal(result.summary.unallocatedQuantity, 3);
      assert.ok(result.orders.every(order => order.destinationReady));
      return tool('save_order_packing', { removeBoxIds: [], boxes: [
        { items: [item(firstId), item(secondId)] }, { items: [item(firstId)] },
      ] });
    },
    result => {
      assert.equal(result.summary.boxCount, 2);
      assert.equal(result.summary.unallocatedQuantity, 0);
      return '두 상자의 포장 구성을 저장했습니다.';
    },
  ]);
  assert.match(combined.content, /포장 저장 · 새 상자 2개/);
  assert.match(combined.content, /\/#packing/);
  assert.ok(!JSON.stringify(session.modelRequests).includes('가상 배송 상세'));
  const saved = await (await session.web(route)).json();
  const joined = saved.boxes.find(box => box.items.length === 2);
  assert.ok(joined);
  const split = await (await session.web(route, json('PATCH', {
    expectedVersion: saved.version, removeBoxIds: [joined.id],
    boxes: [{ items: [item(firstId)] }, { items: [item(secondId)] }],
  }))).json();
  assert.equal(split.summary.boxCount, 3);
  assert.equal(split.summary.allocatedQuantity, 3);
  assert.equal(split.summary.unallocatedQuantity, 0);
  assert.deepEqual((await (await session.web('/api/order-intake')).json()).packing, split.summary);
  const firstBoxes = split.boxes.filter(box => box.items.some(item => item.orderItemId === firstId));
  const [deliveryBox, sibling] = firstBoxes;
  const splitAddress = '서울 가상 상자 배송 주소';
  let dispatchedDate, firstDispatch;
  const dispatched = await session.run(`${first}의 상자 ${deliveryBox.id} 기본주소만 ${splitAddress}로 바꾸고 그 상자를 출고 등록해줘. 출고보드와 수집 잔여도 확인해줘.`, [
    tool('read_order_packing', { offset: 0, query: first }),
    result => {
      assert.equal(result.orders[0].productOrderId, first);
      assert.equal(result.boxes.find(box => box.id === deliveryBox.id).canEditDelivery, true);
      return tool('save_box_delivery', { boxId: deliveryBox.id, recipient: null, phone: null, baseAddress: splitAddress,
        detailedAddress: null, postalCode: null, memo: null });
    },
    async result => {
      assert.equal(result.hasDeliveryOverride, true);
      const after = await (await session.web(route)).json();
      assert.equal(after.boxes.find(box => box.id === deliveryBox.id).shipping.baseAddress, splitAddress);
      assert.deepEqual(after.boxes.find(box => box.id === sibling.id).shipping, sibling.shipping);
      return tool('register_order_dispatch', { boxIds: [deliveryBox.id], orderItemIds: [] });
    },
    result => {
      assert.equal(result.registeredCount, 1);
      assert.equal(result.registeredQuantity, 1);
      assert.equal(result.dispatchBoxes.length, 1);
      dispatchedDate = result.date;
      firstDispatch = result.dispatchBoxes[0];
      assert.match(firstDispatch.dispatchNumber, /^\d{8}-\d{3,}$/);
      assert.equal(firstDispatch.dispatchNumber.split('-')[0], dispatchedDate.replaceAll('-', ''));
      return tool('get_shipping_board', { date: dispatchedDate, batchId: null, registeredAt: null, search: null });
    },
    result => {
      assert.equal(result.registered.boxCount, 1);
      assert.equal(result.registered.quantity, 1);
      assert.deepEqual(result.registered.groups[0].dispatchNumbers, [firstDispatch.dispatchNumber]);
      return tool('read_collected_orders', { offset: 0, query: first });
    },
    result => {
      assert.equal(result.rows[0].quantity, 1);
      return '상자 1개를 출고 등록했고 잔여 1개가 있습니다.';
    },
  ]);
  assert.match(dispatched.content, /상자 배송 정보 저장/);
  assert.match(dispatched.content, /출고 등록 · 상자 1개/);
  assert.ok(dispatched.content.includes(`출고번호 ${firstDispatch.dispatchNumber}`));
  assert.ok(dispatched.content.includes('/shipping-board.html?date=' + dispatchedDate));
  const waiting = await (await session.web(route)).json();
  const final = await (await session.web('/api/order-intake/dispatch', json('POST', {
    expectedVersion: waiting.version, boxIds: waiting.boxes.map(box => box.id), orderItemIds: [],
  }))).json();
  assert.equal(final.registeredCount, 2);
  assert.deepEqual((await (await session.web('/api/order-intake')).json()).orders, []);
  assert.equal((await (await session.web('/api/shipping/board?date=' + final.date)).json()).registered.boxCount, 3);
  await session.run(`${first}의 출고 등록된 상자는 몇 개였어?`, [
    tool('read_order_management', { workDate: null, recipient: null, orderNumber: first, offset: 0 }),
    result => {
      assert.deepEqual(result.rows[0].registeredBoxes.map(box => [box.number, box.quantity]).sort(),
        [[deliveryBox.id, 1], [sibling.id, 1]].sort());
      assert.equal(result.rows[0].registeredBoxes.find(box => box.id === firstDispatch.id).dispatchNumber, firstDispatch.dispatchNumber);
      assert.ok(!JSON.stringify(result).includes(splitAddress));
      return '등록된 분리배송 상자는 두 개입니다.';
    },
  ]);
  const page = await session.web('/order-packing.html');
  assert.match(await page.text(), /포장/);
});

test('디스코드 주문 첨부, 정리, 검수, 엑셀이 웹과 같은 작업과 원본 값을 사용합니다', async t => {
  const session = await boot(t);
  let batchId;
  const output = await session.run('첨부한 주문 엑셀을 불러와 미정리 상품명을 정리해줘. 원본 2행은 ' + editedName
    + '으로 수정해 검수 완료로 저장한 뒤 전체 주문 엑셀을 줘.', [
    tool('import_order_files', {}),
    result => {
      assert.equal(result.ok, true);
      assert.equal(result.summary.pending, 1);
      batchId = result.batchId;
      return tool('normalize_order_names', { batchId, rowIds: null });
    },
    result => {
      assert.equal(result.ok, true);
      assert.equal(result.rows[0].cleanedName, cleanedName);
      return tool('save_order_review', { batchId, changes: [
        { rowId: result.rows[0].id, cleanedName: editedName, reviewNote: null, status: 'confirmed' },
      ] });
    },
    result => {
      assert.equal(result.ok, true);
      assert.equal(result.rows[0].status, 'confirmed');
      return tool('export_order_file', { batchId, kind: 'orders' });
    },
    result => { assert.equal(result.ok, true); return '정리된 주문 엑셀입니다.'; },
  ], [session.attachment]);
  assert.equal(output.files?.[0]?.name, '한글 주문_상품명정리.xlsx', output.content);
  const modelInput = session.modelRequests.filter(request => request.tools).map(request => request.instructions + JSON.stringify(request.input));
  assert.ok(modelInput[0].includes(originalName));
  const shared = await (await session.web('/api/batches/' + batchId)).json();
  assert.equal(shared.rows[0].generatedName, cleanedName);
  assert.equal(shared.rows[0].cleanedName, editedName);
  assert.equal(shared.rows[0].status, 'confirmed');
  const fromWeb = await session.web('/api/batches/' + batchId + '/export?kind=orders');
  assert.deepEqual(workbookRows(output.files[0].attachment), workbookRows(await fromWeb.arrayBuffer()));
  assert.deepEqual(workbookRows(output.files[0].attachment), [original[0], [editedName, ...original[1].slice(1)]]);
  assert.ok(session.calls.some(call => call.route === '/api/import' && call.method === 'POST' && call.status === 201));
  assert.ok(session.calls.some(call => call.route === '/api/batches/' + batchId + '/normalize' && call.method === 'POST' && call.status === 200));
  assert.ok(session.calls.some(call => call.route === '/api/batches/' + batchId + '/rows' && call.method === 'PATCH' && call.status === 200));
});

test('출고 조회 결과와 웹에서 할 상품·바코드 관리 작업을 한 답변에 표시합니다', async t => {
  const session = await boot(t);
  const { batch, rows } = await session.importFromWeb();
  const date = koreaDate(batch.createdAt), route = '/api/shipping/board?date=' + date + '&batchId=' + batch.id;
  await session.web('/api/batches/' + batch.id + '/rows', json('PATCH', { changes: [
    { id: rows[0].id, cleanedName: editedName, status: 'confirmed', reviewNote: '' },
  ] }));
  const webBoard = await (await session.web(route)).json();
  const output = await session.run(date + ' 출고보드에서 새싹 수유쿠션 수량을 알려주고 상품·바코드 관리에서 신규 상품 등록도 해줘.', [
    tool('get_shipping_board', { date, batchId: batch.id, registeredAt: null, search: '새싹' }),
    result => {
      assert.equal(result.ok, true);
      assert.deepEqual(result.summary, webBoard.summary);
      assert.deepEqual(result.groups.map(({ name, count }) => ({ name, count })),
        webBoard.groups.map(({ name, count }) => ({ name, count })));
      return tool('handoff_work_to_web', { task: 'product_create' });
    },
    () => '새싹 수유쿠션 출고 1묶음입니다.',
  ]);
  assert.match(output.content, /\*\*완료\*\*/);
  assert.match(output.content, /[1１]\s*묶음/);
  assert.match(output.content, /\*\*미완료\*\*[\s\S]*(상품·바코드|상품 등록)/);
  assert.match(output.content, /https:\/\/system0\.example\/products\.html/);
  assert.ok(session.calls.some(call => call.route === '/api/shipping/board' && call.method === 'GET' && call.status === 200));
  assert.ok(!session.calls.some(call => call.route === '/api/products' && call.method !== 'GET'));
});

test('같은 디스코드 요청에서 첨부 송장을 매칭하고 출고 보드를 조회합니다', async t => {
  const session = await boot(t);
  const [productName, optionName, recipient, phone, address] = original[1];
  const order = { productName, optionName, recipient, phone, address, quantity: 1,
    productOrderId: '2026112000000001', orderId: '2026112000000009', internalId: '000001', trackingNumber: '45500000001' };
  const { batch, rows: [row] } = await session.importFromWeb(sourceFile([order]));
  const date = koreaDate(batch.createdAt);
  await session.web('/api/batches/' + batch.id + '/rows', json('PATCH', { changes: [
    { id: row.id, cleanedName: editedName, status: 'confirmed', reviewNote: '' },
  ] }));
  const attachments = [naverFile([order]), courierFile([{ ...order, printedAt: date + 'T17:00:00+09:00' }])].map(session.addAttachment);
  let runId;
  const output = await session.run(date + ' 첨부한 네이버와 로젠 파일을 매칭하고 새싹 수유쿠션 출고 수량도 알려줘.', [
    tool('import_invoice_files', { date }),
    result => {
      assert.equal(result.ok, true);
      assert.equal(result.items[0].trackingNumber, order.trackingNumber);
      runId = result.runId;
      return tool('get_shipping_board', { date, batchId: batch.id, registeredAt: null, search: '새싹' });
    },
    result => {
      assert.equal(result.ok, true);
      assert.equal(result.groups[0].name, editedName);
      assert.equal(result.matchingQuantity, 1);
      return '새싹 수유쿠션 출고 1묶음입니다.';
    },
  ], attachments);
  assert.match(output.content, /송장 파일 매칭[\s\S]*1묶음/);
  const webRun = await (await session.web('/api/invoices/' + runId)).json();
  assert.equal(webRun.items[0].trackingNumber, order.trackingNumber);
  assert.deepEqual(session.calls.filter(call => ['/api/invoices/import', '/api/shipping/board'].includes(call.route)), [
    { route: '/api/invoices/import', method: 'POST', status: 201 },
    { route: '/api/shipping/board', method: 'GET', status: 200 },
  ]);
});

test('웹에서 먼저 저장한 상품명 검수를 덮어쓰지 않고 같은 작업을 안내합니다', async t => {
  const session = await boot(t);
  const { batch, rows: [row] } = await session.importFromWeb();
  const batchId = batch.id, batchPath = '/api/batches/' + batchId;
  const output = await session.run(`주문 작업 #${batchId}의 원본 2행을 ${cleanedName}으로 수정해 검수 완료로 저장해줘.`, [
    tool('read_order_batch', { batchId, offset: 0, query: null }),
    async result => {
      assert.equal(result.rows[0].id, row.id);
      await session.web(batchPath + '/rows', json('PATCH', { changes: [
        { id: row.id, cleanedName: editedName, status: 'confirmed', reviewNote: '웹 검수' },
      ] }));
      return tool('save_order_review', { batchId, changes: [{ rowId: row.id, cleanedName, reviewNote: null, status: 'confirmed' }] });
    },
    () => '상품명 변경을 완료했습니다.',
  ]);
  assert.match(output.content, /\*\*미완료\*\*[\s\S]*검수 내용이 바뀌었습니다/);
  assert.ok(output.content.includes(`[웹에서 작업 열기](https://system0.example/?batch=${batchId})`), output.content);
  const latest = await (await session.web(batchPath)).json();
  assert.equal(latest.rows[0].cleanedName, editedName);
  assert.equal(latest.rows[0].reviewNote, '웹 검수');
});

test('주문 첨부 링크를 모델에 보내거나 디스코드 외부 파일을 가져오지 않습니다', async t => {
  const session = await boot(t);
  const invalid = { ...session.attachment, url: 'https://outside.example/orders.xlsx' };
  const output = await session.run('이 주문 엑셀을 불러와 줘.', [tool('import_order_files', {}), '파일 불러오기 결과입니다.'], [invalid]);
  assert.match(output.content, /디스코드에 직접 첨부한 파일만/);
  assert.ok(!session.calls.some(call => call.route === '/orders.xlsx' || call.route === '/api/import'));
  assert.deepEqual((await (await session.web('/api/batches')).json()).batches, []);
});
