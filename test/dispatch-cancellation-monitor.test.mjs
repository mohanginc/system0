import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { createApp } from './fixtures/business-app.mjs';
import { encryptedTestDatabase } from './fixtures/encrypted-test-db.mjs';
import { naverOrder } from './fixtures/dispatch-carryover.mjs';
import { date, store } from './fixtures/channel-coupang.mjs';
import { collectOrderIntake } from '../lib/order-intake.mjs';
import { collectChannelOrders } from '../lib/channels/collection.mjs';
import { registerOrderDispatch, getOrderPacking, reviseOrderPacking } from '../lib/order-packing.mjs';
import { createCancellationMonitor } from '../lib/dispatch-cancellation-monitor.mjs';
import { logenExport } from '../lib/logen-export.mjs';
import { reportHandlers } from '../lib/discord-report-tools.mjs';

const halfHour = 30 * 60 * 1000;
async function prepare(t, { mixed = false, simple = false } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T01:00:00Z') });
  const cp = store();
  const account = { id: 'coupang:default', provider: 'coupang', store: 'default', label: '쿠팡', client: cp.client, canConfirm: true };
  const accounts = mixed ? [account] : [];
  const orders = [1, 2, 3].map(i => naverOrder(i, { date }));
  const replies = orders.map(({ orderId, productOrderId }, i) => ({ orderId, productOrderId,
    status: i === 0 ? 'CANCELED' : 'PAYED', remainQuantity: i === 0 ? 0 : 1, claimStatus: i === 2 ? 'CANCEL_REQUEST' : '' }));
  const naver = { listNewOrders: async () => ({ orders }),
    queryProductOrders: t.mock.fn(async ids => replies.filter(r => ids.includes(r.productOrderId))) };
  const cipher = encryptedTestDatabase();
  const app = createApp({ ...cipher, client: null, naver, apiKey: '', discordConfig: null, channelAccounts: accounts });
  const db = app.locals.db;
  t.after(async () => { await app.locals.stopNaverDispatchSchedule(); db.close(); cipher.dispose(); });
  await collectOrderIntake(db, { naver });
  if (mixed) await collectChannelOrders(db, { account, workDate: date, from: '2026-12-27', to: date, confirm: true });
  const plan = getOrderPacking(db);
  const itemIds = orders.map(order => plan.orders.find(o => o.productOrderId === order.productOrderId).id);
  const next = simple ? plan : reviseOrderPacking(db, { expectedVersion: plan.version, removeBoxIds: [],
    boxes: [{ items: itemIds.slice(0,2).map(orderItemId => ({ orderItemId, quantity: 1 })) }] });
  registerOrderDispatch(db, { expectedVersion: next.version, boxIds: simple ? [] : [next.boxes[0].id],
    orderItemIds: plan.orders.map(o => o.id).filter(id => simple || !itemIds.slice(0,2).includes(id)) });
  naver.queryProductOrders.mock.resetCalls();
  const monitor = createCancellationMonitor(db, { accounts, naver });
  const data = () => monitor.status(accounts);
  const writes = () => db.prepare('SELECT total_changes() AS n').get().n;
  return { monitor, data, writes, cp, db, replies, naver, app };
}

test('30분마다 한 번, 이월 합배송 일부 취소와 취소 요청을 알리되 출고·로젠 파일과 DB를 변경하지 않는다', async t => {
  const { monitor, data, naver, replies, writes, db } = await prepare(t);
  t.mock.timers.tick(40 * 86400000);
  const download = () => logenExport(db, '2027-02-06').boxIds;
  const ids = download();
  assert.equal(ids.length, 2);
  const before = writes();
  await Promise.all([monitor.tick(), monitor.tick()]);
  assert.equal(naver.queryProductOrders.mock.callCount(), 1);
  assert.equal(naver.queryProductOrders.mock.calls[0].arguments[0].length, 3);
  assert.equal(data().alerts.length, 2);
  assert.ok(data().alerts.some(a => /합배송 일부/.test(a.reason) && a.state === 'hold'));
  assert.ok(data().alerts.some(a => /취소 요청/.test(a.reason) && a.orderNumber === replies[2].orderId));
  assert.equal(writes(), before);
  assert.deepEqual(download(), ids);
  const prior = data();
  t.mock.timers.tick(halfHour - 1);
  assert.equal(await monitor.tick(), null);
  assert.deepEqual(data(), prior);
  t.mock.timers.tick(1);
  naver.queryProductOrders.mock.mockImplementationOnce(async () => { throw Error('timeout'); });
  await monitor.tick();
  assert.deepEqual(data().failedChannels, ['네이버']);
  assert.deepEqual(data().alerts, prior.alerts);
  assert.equal(naver.queryProductOrders.mock.callCount(), 2);
  t.mock.timers.tick(halfHour);
  for (const row of replies) Object.assign(row, { remainQuantity: 1, status: 'PAYED', claimStatus: 'CANCEL_REJECT' });
  await monitor.tick();
  assert.deepEqual(data().alerts, []);
  assert.deepEqual(data().failedChannels, []);
  assert.deepEqual(download(), ids);
});

test('두 판매처를 분리하고 미확인 응답은 기존 경고를 지우지 않으며 권한 없는 쿠팡 경고는 숨긴다', async t => {
  const { monitor, data, cp, replies, naver, writes } = await prepare(t, { mixed: true, simple: true });
  cp.sheets[0].orderItems[0].holdCountForCancel = 1;
  const before = writes();
  await monitor.tick();
  assert.deepEqual(data().alerts.map(a => a.provider).sort(), ['coupang','naver','naver']);
  assert.equal(data().alerts.filter(a => a.state === 'canceled').length, 1);
  assert.ok(monitor.status([]).alerts.every(a => a.provider === 'naver'));
  t.mock.timers.tick(halfHour);
  naver.queryProductOrders.mock.mockImplementationOnce(async () => replies.slice(1));
  cp.sheets[0].orderItems[0].holdCountForCancel = 0;
  await monitor.tick();
  assert.deepEqual(data().failedChannels, ['네이버']);
  assert.ok(data().alerts.some(a => a.state === 'canceled'));
  assert.equal(data().alerts.length, 2);
  assert.equal(writes(), before);
  assert.equal(cp.sent.length, 0);
});

test('웹과 봇은 서버 시작 시 조회한 경고만 읽는다. 완료·되돌림 후 경고를 숨기고 대상이 없으면 외부 조회하지 않는다', async t => {
  const { app, db, naver, monitor } = await prepare(t);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const api = url => fetch('http://127.0.0.1:' + server.address().port + url).then(r => r.json());
  app.locals.startNaverDispatchSchedule();
  await flush();
  const status = () => api('/api/shipping/cancellation-status');
  const first = await status();
  assert.equal(first.alerts.length, 2);
  assert.deepEqual(await status(), first);
  const bot = reportHandlers({ api });
  const report = await bot.get_shipping_board({ date, batchId: null, registeredAt: null, search: null });
  assert.match(report.display, /확인 필요 2상자/);
  assert.equal(report.registered.boxCount, 2);
  assert.equal(naver.queryProductOrders.mock.callCount(), 1);
  db.prepare("UPDATE order_dispatch_completions SET completed_at=?,source='manual' WHERE dispatch_box_id=?")
    .run(new Date().toISOString(), first.alerts[0].boxId);
  assert.equal((await status()).alerts.length, 1);
  db.prepare('UPDATE order_dispatch_boxes SET reverted_at=? WHERE id=?').run(new Date().toISOString(), first.alerts[1].boxId);
  assert.equal((await status()).alerts.length, 0);
  await monitor.tick();
  assert.equal(naver.queryProductOrders.mock.callCount(), 1);
});
