import test from 'node:test';
import assert from 'node:assert/strict';
import { days, json, launchScenario, naverOrder, workbookRows } from './fixtures/dispatch-carryover.mjs';

const date = days.d1;
const name = '가상 재고 검증 쿠션';
const boardPath = '/api/shipping/board';
const stockPath = '/api/shipping/ready-stock';
const intake = '/api/order-intake';
const counts = group => [group.boxCount, group.packingBoxCount, group.readyStock];

test('상품 패널의 당일 준비 재고를 웹과 디스코드에서 공유하고 다음 날에는 새로 입력한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T01:00:00Z') });
  const orders = Array.from({ length: 5 }, (_, index) => naverOrder(index + 1, {
    productName: index === 4 ? '가상 별도 상품' : name,
  }));
  const { app, bot, read, web } = await launchScenario(t, { naver: {
    async listNewOrders() { return { orders }; },
  } });
  const board = (day = date) => read(`${boardPath}?date=${day}`);
  const findGroup = data => data.fulfillment.groups.find(group => group.name === name);
  const labels = async () => {
    const response = await web('/api/shipping/logen-export?date=' + date);
    return workbookRows(await response.arrayBuffer());
  };
  await read(intake + '/collect', json('POST', {}));
  const packing = await read(intake + '/packing');
  await read(intake + '/dispatch', json('POST', {
    expectedVersion: packing.version, boxIds: [], orderItemIds: packing.orders.map(order => order.id),
  }));

  const first = await board();
  const groupKey = findGroup(first).key;
  const update = (quantity, day = date, status = 200) => read(stockPath,
    json('PUT', { date: day, groupKey, quantity }), status);
  const initialLabels = await labels();
  assert.equal(initialLabels.length - 1, 5);
  assert.deepEqual(counts(findGroup(first)), [4, 4, null]);
  await update(-1, date, 400);
  await update(1.5, date, 400);

  assert.deepEqual(counts(await update(1)), [4, 3, 1]);
  const edited = await board();
  assert.deepEqual(counts(findGroup(edited)), [4, 3, 1]);
  assert.equal(edited.fulfillment.groups.find(group => group.key !== groupKey).readyStock, null);
  assert.equal(edited.summary.bundleCount, first.summary.bundleCount);
  assert.deepEqual(await labels(), initialLabels);
  const scoped = await read(`${boardPath}?date=${date}&registeredAt=${encodeURIComponent(first.dispatchJobs[0].registeredAt)}`);
  assert.deepEqual(counts(findGroup(scoped)), [4, undefined, undefined]);

  await bot('오늘 출고보드의 가상 재고 검증 쿠션은 이미 만들어 둔 게 6상자야. 그 수량을 반영해줘.', [
    ['get_shipping_board', { date, registeredAt: null, batchId: null, search: name }],
    result => {
      const panel = result.registered.groups.find(group => group.groupKey === groupKey);
      assert.equal(panel.readyStock, 1);
      assert.equal(panel.packingBoxCount, 3);
      return ['set_shipping_ready_stock', { date, groupKey: panel.groupKey, quantity: 6 }];
    },
    result => {
      assert.equal(result.ok, true);
      assert.deepEqual(counts(result), [4, 0, 6]);
      return '기존 재고 6상자를 기록했습니다. 포장할 상자는 0개입니다.';
    },
  ]);
  assert.deepEqual(counts(findGroup(await board())), [4, 0, 6]);
  assert.deepEqual(counts(await update(null)), [4, 4, null]);
  assert.deepEqual(counts(await update(0)), [4, 4, 0]);

  t.mock.timers.setTime(Date.parse(days.d + 'T01:00:00Z'));
  assert.deepEqual(counts(findGroup(await board(days.d))), [4, 4, null]);
  await update(3, date, 400);
  assert.deepEqual(counts(await update(2, days.d)), [4, 2, 2]);
  const events = app.locals.db.prepare("SELECT source, outcome FROM work_audit WHERE action = 'shipping.ready_stock.update' ORDER BY id").all();
  assert.ok(events.some(event => event.source === 'web' && event.outcome === 'success'));
  assert.ok(events.some(event => event.source === 'discord' && event.outcome === 'success'));
});
