import test from 'node:test';
import assert from 'node:assert/strict';
import { days, json, launchScenario, naverOrder, workbookRows } from './fixtures/dispatch-carryover.mjs';

const date = days.d1;
const name = '가상 재고 검증 쿠션';
const boardPath = '/api/shipping/board';
const stockPath = '/api/shipping/ready-stock';
const intake = '/api/order-intake';
const browserModule = process.env.SYSTEM0_TEST_BROWSER_MODULE;
const counts = group => [group.boxCount, group.packingBoxCount, group.readyStock];

test('상품 패널의 당일 준비 재고를 웹과 디스코드에서 공유하고 다음 날에는 새로 입력한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T01:00:00Z') });
  const orders = Array.from({ length: 5 }, (_, index) => naverOrder(index + 1, {
    productName: index === 4 ? '가상 별도 상품' : name,
  }));
  const { app, baseUrl, bot, read, web } = await launchScenario(t, { naver: {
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
  await t.test('포장할 개수를 일반 카드와 같은 오른쪽 위치에 표시한다', { skip: !browserModule }, async chrome => {
    const { chromium } = await import(browserModule);
    const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
    chrome.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1080, height: 960 } });
    await page.clock.setFixedTime(new Date());
    await page.goto(baseUrl + `/shipping-board.html?date=${date}`);
    const cards = page.locator('#registered-groups .shipment-card');
    const readyStockCard = cards.filter({ has: page.locator('.stock-counts') });
    const stockCounts = readyStockCard.locator('.shipment-name .stock-counts');
    await stockCounts.waitFor();
    assert.deepEqual(await stockCounts.locator('dt').allTextContents(), ['전체 출고 개수', '기존 재고']);
    assert.deepEqual(await stockCounts.locator('dd').allTextContents(), ['4', '1']);
    const packing = readyStockCard.locator('.bundle-number strong');
    assert.equal(await packing.textContent(), '3');
    assert.equal(await readyStockCard.locator('.bundle-number span').textContent(), '포장할 개수');
    const normal = cards.filter({ hasNot: page.locator('.stock-counts') }).locator('.bundle-number strong');
    const placement = locator => locator.evaluate(el => {
      const number = el.getBoundingClientRect(), summary = el.closest('summary').getBoundingClientRect();
      const { fontSize, fontWeight, lineHeight } = getComputedStyle(el);
      return { top: number.top - summary.top, right: summary.right - number.right, fontSize, fontWeight, lineHeight };
    });
    for (const width of [1080, 390]) {
      await page.setViewportSize({ width, height: 960 });
      const packingPlacement = await placement(packing);
      assert.deepEqual(packingPlacement, await placement(normal), `포장 수량 위치 및 글꼴 (${width}px)`);
      const secondarySizes = await stockCounts.locator('dd').evaluateAll(elements => elements.map(el => parseFloat(getComputedStyle(el).fontSize)));
      assert.ok(secondarySizes.every(size => size < parseFloat(packingPlacement.fontSize)));
      const stockBounds = await stockCounts.boundingBox(), packingBounds = await packing.boundingBox();
      assert.ok(stockBounds.x + stockBounds.width <= packingBounds.x);
    }
  });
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
