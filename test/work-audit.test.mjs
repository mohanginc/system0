import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createDiscordHandler } from '../lib/discord-bot.mjs';
import { listWorkAuditByDate, listWorkAuditByOrder, listWorkAuditByRequest } from '../lib/work-audit.mjs';

process.env.SYSTEM0_ENV_FILE = path.join(os.tmpdir(), 'absent-system0-' + randomUUID());
process.env.DISCORD_ENV_FILE = path.join(os.tmpdir(), 'absent-discord-' + randomUUID());
const { createApp } = await import('./fixtures/business-app.mjs');

const scope = { guildId: '111111111111111111', channelId: '222222222222222222', userId: '333333333333333333' };
const config = { secret: 'work-audit-local-test-secret', guildId: scope.guildId, channelIds: [scope.channelId],
  userIds: [scope.userId], publicOrigin: 'https://system0.example' };
const messageId = '777777777777777777';
const productOrderId = '20261127200000123', orderId = '20261127100000123';
const originalAddress = { name: '가상 감사 수취인', tel1: '010-0000-5111', baseAddress: '서울특별시 강남구 가상감사로 18',
  detailedAddress: '가상 501호', zipCode: '01234' };
const editedAddress = '서울특별시 서초구 감사검증로 29';
const sessionCookie = 'session=test-web-auditor';
const actor = { provider: 'test-login', id: 'web-auditor', staffId: 'future-staff-23' };
const discordStaffId = 'future-staff-24';
const route = '/api/order-intake';
const json = (method, body, headers) => ({ method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('웹에서 수정한 주문을 디스코드에서 출고 등록하면 두 작업과 실패한 수정이 한 주문 이력에 남는다', async t => {
  const collectedOrder = { productOrderId, orderId, status: 'PAYED', placeOrderStatus: 'NOT_YET',
    productName: '가상 수유쿠션', quantity: 1, sourcePayload: { content: { order: { orderId },
      productOrder: { shippingAddress: originalAddress } } } };
  const waitingId = '20261127200000124';
  const waitingGift = { ...collectedOrder, productOrderId: waitingId, orderId: '20261127100000124', giftReceivingStatus: 'WAIT_FOR_RECEIVING' };
  const from = '2026-11-21T01:00:00.000Z', to = '2026-11-28T01:00:00.000Z';
  let selectedOrderId, selectedWorkDate, dispatchRequestId, modelStep = 0, listFailure = false, duplicateList = false;
  const model = { responses: { create: async request => {
    if (request.text?.format.name === 'product_names') {
      const items = JSON.parse(request.input).map(({ id }) => ({ id, cleanedName: '가상 수유쿠션', needsAttention: false, note: '' }));
      return { output_text: JSON.stringify({ items }) };
    }
    const result = request.input.filter(entry => entry.type === 'function_call_output').at(-1);
    const step = ++modelStep;
    if (step === 5) {
      assert.equal(JSON.parse(result.output).registered.boxCount, 1);
      return { output_text: '출고보드 상자 1개를 확인했습니다.' };
    }
    if (step === 3) {
      assert.equal(JSON.parse(result.output).registeredCount, 1);
      return { output_text: '지정한 주문 1건을 출고 등록했습니다.' };
    }
    if (step === 2) {
      assert.deepEqual(JSON.parse(result.output).orders.map(({ id }) => id), [selectedOrderId]);
    }
    const name = step === 4 ? 'get_shipping_board' : step === 1 ? 'read_order_packing' : 'register_order_dispatch';
    assert.ok(request.tools.some(tool => tool.name === name));
    const args = step === 4 ? { date: selectedWorkDate, registeredAt: null, batchId: null, search: null }
      : step === 1 ? { offset: 0, query: productOrderId } : { boxIds: [], orderItemIds: [selectedOrderId] };
    return { output: [{ type: 'function_call', id: 'fc_audit_' + step, call_id: 'call_audit_' + step, name,
      arguments: JSON.stringify(args) }] };
  } } };
  const app = createApp({ databasePath: ':memory:', client: model, apiKey: '', discordConfig: config,
    resolveWebActor: request => request.get('cookie') === sessionCookie ? actor : null,
    resolveStaffId: ({ provider, id }) => provider === 'discord' && id === scope.userId ? discordStaffId : null,
    naver: {
      async listNewOrders() {
        if (listFailure) throw new Error('가상 원본 응답 개인정보');
        return { from, to, orders: duplicateList ? [collectedOrder, collectedOrder] : [collectedOrder, waitingGift] };
      },
      async confirmProductOrders(ids) {
        assert.deepEqual(ids, [productOrderId]);
        return { confirmedIds: ids };
      },
      async queryProductOrders(ids) {
        assert.deepEqual(ids, [productOrderId]);
        return [{ ...collectedOrder, placeOrderStatus: 'OK', remainQuantity: 1, phone: originalAddress.tel1,
          address: originalAddress.baseAddress, detailAddress: originalAddress.detailedAddress }];
      },
    } });
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    app.locals.db.close();
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const request = async (url, options, status = 200) => {
    const response = await fetch(baseUrl + url, options);
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return { body, requestId: response.headers.get('x-request-id') };
  };
  const collect = await request(route + '/collect', json('POST', {}));
  const orderUrl = route + '?view=management&orderNumber=' + productOrderId;
  const { body: before } = await request(orderUrl);
  const [order] = before.orders;
  assert.equal(order.productOrderId, productOrderId);
  selectedOrderId = order.id;
  selectedWorkDate = order.workDate;
  const deliveryUrl = route + '/orders/' + order.id + '/delivery';
  const webHeaders = { cookie: sessionCookie, 'X-System0-Actor': 'invented-actor' };
  const revision = { expected: order.reviewVersion, shipping: { baseAddress: editedAddress }, actor: 'invented-actor' };
  const edited = await request(deliveryUrl, json('PATCH', revision, webHeaders));
  assert.equal(edited.body.order.shipping.baseAddress, editedAddress);
  assert.ok(edited.requestId);
  const stale = await request(deliveryUrl, json('PATCH', revision, webHeaders), 409);
  assert.match(stale.body.error, /주문이 변경되었습니다/);
  assert.ok(stale.requestId);
  assert.equal(stale.body.requestId, stale.requestId);

  const noChange = await request(deliveryUrl, json('PATCH', { ...revision, expected: edited.body.order.reviewVersion }, webHeaders));
  assert.equal(noChange.body.order.reviewVersion, edited.body.order.reviewVersion);

  app.locals.db.exec(`CREATE TEMP TRIGGER fail_test_audit BEFORE INSERT ON work_audit
    WHEN NEW.action = 'order.delivery.edit' AND NEW.outcome = 'success'
    BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`);
  const rolledBack = await request(deliveryUrl, json('PATCH', { expected: edited.body.order.reviewVersion,
    shipping: { baseAddress: originalAddress.baseAddress } }, webHeaders), 500);
  app.locals.db.exec('DROP TRIGGER fail_test_audit');

  const forged = await request(deliveryUrl, json('PATCH', { expected: edited.body.order.reviewVersion,
    shipping: { baseAddress: originalAddress.baseAddress } }, {
    'X-System0-Discord-Key': 'forged-key', 'X-System0-Discord-Actor': scope.userId, 'X-System0-Discord-Guild': scope.guildId,
    'X-System0-Discord-Channel': scope.channelId, 'X-System0-Discord-Trace': messageId,
  }), 403);
  assert.ok(forged.requestId);

  const handle = createDiscordHandler({ config: { ...config, baseUrl }, fetcher: async (url, options) => {
    const target = new URL(url);
    assert.equal(target.origin, baseUrl);
    const response = await fetch(url, options);
    if (target.pathname === route + '/dispatch') dispatchRequestId = response.headers.get('x-request-id');
    return response;
  } });
  const discord = await handle({ ...scope, id: messageId, kind: 'message', text: productOrderId + ' 주문을 출고 등록해줘.' });
  assert.match(discord.content, /출고 등록 · 상자 1개/);
  assert.ok(dispatchRequestId);
  const { body: after } = await request(orderUrl);
  assert.equal(after.orders[0].registeredQuantity, 1);
  assert.equal(after.dispatchBoxes[0].shipping.baseAddress, editedAddress);
  const date = after.orders[0].workDate;
  const board = await request('/api/shipping/board?date=' + date);
  assert.equal(board.body.fulfillment.boxCount, 1);
  assert.equal(board.body.boardAudit, undefined);
  const boardMessageId = '777777777777777778';
  const readBoard = await handle({ ...scope, id: boardMessageId, kind: 'message', text: '오늘 출고보드를 확인해줘.' });
  assert.equal(modelStep, 5, readBoard.content);
  assert.match(readBoard.content, /출고보드|출고 보드/);
  const checked = await request('/api/shipping/cancellations/check', json('POST', { date }, webHeaders));
  assert.equal(checked.body.check.matchedCount, 1);

  const audit = listWorkAuditByOrder(app.locals.db, productOrderId);
  assert.deepEqual(listWorkAuditByOrder(app.locals.db, orderId), audit);
  const operations = audit.filter(event => [edited.requestId, stale.requestId, dispatchRequestId].includes(event.requestId));
  assert.deepEqual(operations.map(({ action, outcome, source, actorProvider, actorId, staffId }) =>
    [action, outcome, source, actorProvider, actorId, staffId]), [
    ['order.delivery.edit', 'success', 'web', actor.provider, actor.id, actor.staffId],
    ['order.delivery.edit', 'failed', 'web', actor.provider, actor.id, actor.staffId],
    ['dispatch.register', 'success', 'discord', 'discord', scope.userId, discordStaffId],
  ]);
  assert.ok(operations.every(event => event.targets.some(target => target.productOrderId === productOrderId && target.provider === 'naver')));
  assert.equal(operations[1].reasonCode, 'stale_order_review');
  assert.match(operations[1].reason, /주문이 변경되었습니다/);
  assert.deepEqual(operations[0].details.changedFields, ['baseAddress']);
  assert.ok(operations[0].details.revisionId);
  assert.equal(audit.find(event => event.requestId === noChange.requestId)?.outcome, 'unchanged');
  const [rollbackEvent] = listWorkAuditByRequest(app.locals.db, rolledBack.requestId);
  assert.equal(rollbackEvent?.reasonCode, 'audit_write_failed');
  assert.equal(rollbackEvent.outcome, 'failed');
  assert.ok(audit.some(event => event.requestId === rolledBack.requestId));
  assert.equal(operations[2].traceId, messageId);
  assert.notEqual(operations[2].requestId, operations[2].traceId);
  assert.ok(listWorkAuditByRequest(app.locals.db, messageId).some(event => event.requestId === dispatchRequestId));
  assert.equal(audit.find(event => event.action === 'order.collect.naver')?.actorId, null);
  const [collected] = listWorkAuditByRequest(app.locals.db, collect.requestId);
  assert.equal(collected.details.date, date);
  assert.equal(collected.details.collectionEvidence.from, from);
  assert.equal(collected.details.collectionEvidence.to, to);
  const saved = collected.details.collectionEvidence.orders.find(order => order.productOrderId === productOrderId);
  assert.equal(saved.disposition, 'added');
  assert.equal(saved.confirmation, 'confirmed');
  const [ignored] = listWorkAuditByOrder(app.locals.db, waitingId);
  assert.equal(ignored.requestId, collect.requestId);
  assert.equal(ignored.targets.find(order => order.productOrderId === waitingId).reasonCode, 'gift_acceptance_pending');
  assert.ok(!after.orders.some(order => order.productOrderId === waitingId));
  const [webBoard] = listWorkAuditByRequest(app.locals.db, board.requestId);
  assert.equal(webBoard.action, 'shipping.board.view');
  assert.equal(webBoard.details.board.totals.dateReadyBoxCount, 1);
  assert.equal(webBoard.details.board.totals.carryoverReadyBoxCount, 0);
  assert.equal(webBoard.details.board.boxes[0].items[0].orderItemId, selectedOrderId);
  assert.deepEqual(listWorkAuditByDate(app.locals.db, date, { action: 'shipping.board.view', source: 'discord' })
    .map(event => [event.traceId, event.details.board.totals]), [[boardMessageId, webBoard.details.board.totals]]);
  const [lookup] = listWorkAuditByRequest(app.locals.db, checked.requestId);
  assert.equal(lookup.details.naverLookup.outcome, 'succeeded');
  assert.equal(lookup.details.naverLookup.orders[0].placeOrderStatus, 'OK');
  assert.equal(lookup.details.naverLookup.orders[0].appliedState, 'ready');
  assert.equal(lookup.details.naverLookup.orders[0].addressAvailable, true);
  assert.equal(lookup.details.naverLookup.orders[0].addressTextMatchesSaved, true);
  listFailure = true;
  const failedCollect = await request(route + '/collect', json('POST', {}), 400);
  const [failureEvent] = listWorkAuditByRequest(app.locals.db, failedCollect.requestId);
  assert.equal(failureEvent.reasonCode, 'naver_order_list_failed');
  assert.doesNotMatch(JSON.stringify(failureEvent), /가상 원본 응답 개인정보/);
  listFailure = false;
  duplicateList = true;
  const duplicateCollect = await request(route + '/collect', json('POST', {}), 400);
  const [duplicateEvent] = listWorkAuditByRequest(app.locals.db, duplicateCollect.requestId);
  assert.equal(duplicateEvent.reasonCode, 'naver_order_list_invalid_response');
  const rejected = audit.find(event => event.requestId === forged.requestId);
  assert.equal(rejected?.reasonCode, 'discord_scope_denied');
  assert.equal(rejected.actorId, null);
  assert.equal(rejected.traceId, null);
  const serialized = JSON.stringify(audit);
  for (const value of [originalAddress.name, originalAddress.tel1, originalAddress.baseAddress,
    originalAddress.detailedAddress, editedAddress, sessionCookie, 'invented-actor', config.secret]) {
    assert.ok(!serialized.includes(value), '개인정보와 클라이언트가 제시한 직원 정보는 감사 로그에 포함하지 않습니다.');
  }
});
