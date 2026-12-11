import test from 'node:test';
import assert from 'node:assert/strict';
import { registeredCardState, registeredDisplayGroups } from '../public/shipping-card-order.js';
import { days, json, launchScenario, naverOrder } from './fixtures/dispatch-carryover.mjs';

const date = days.d1;
const boardPath = '/api/shipping/board?date=' + date;
const browserModule = process.env.SYSTEM0_TEST_BROWSER_MODULE;
const names = groups => groups.map(group => group.name);

test('출고 카드 제목의 우선순위와 표시 수량을 날짜 전체·개별 작업·봇 검색에 적용한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T01:00:00Z') });
  const fullLarge = '가상 완전밀착 대형', fullSmall = '가상 완전밀착 소형';
  const both = '가상 양손프리 완전밀착 세트';
  const handsLarge = '가상 양손프리 대형', handsSmall = '가상 양손프리 소형';
  const cover = '가상 면 커버', towelA = '가상 수건 가형', towelB = '가상 수건 나형';
  const orders = [];
  for (const [productName, boxes] of [[cover, 6], [towelB, 1], [handsLarge, 4], [fullSmall, 2],
    [towelA, 1], [handsSmall, 1], [both, 3], [fullLarge, 4]]) {
    for (let index = 0; index < boxes; index++) orders.push(naverOrder(orders.length + 1, { date, productName }));
  }
  const { baseUrl, read, bot } = await launchScenario(t, { naver: {
    async listNewOrders() { return { orders }; },
  } });
  await read('/api/order-intake/collect', json('POST', { workDate: date }));
  const packing = await read('/api/order-intake/packing');
  await read('/api/order-intake/dispatch', json('POST', {
    expectedVersion: packing.version, boxIds: [], orderItemIds: packing.orders.map(order => order.id),
  }));

  const original = [fullLarge, both, fullSmall, handsLarge, handsSmall, cover, towelA, towelB];
  const afterStock = [both, fullSmall, fullLarge, handsLarge, handsSmall, cover, towelA, towelB];
  const initial = await read(boardPath);
  assert.deepEqual(names(initial.fulfillment.groups), original);
  const groupKey = initial.fulfillment.groups.find(group => group.name === fullLarge).key;
  await read('/api/shipping/ready-stock', json('PUT', { date, groupKey, quantity: 3 }));
  const edited = await read(boardPath);
  const changed = edited.fulfillment.groups.find(group => group.key === groupKey);
  assert.deepEqual([changed.boxCount, changed.packingBoxCount], [4, 1]);
  assert.deepEqual(names(edited.fulfillment.groups), afterStock);
  const registeredAt = initial.dispatchJobs[0].registeredAt;
  const scoped = await read(boardPath + '&registeredAt=' + encodeURIComponent(registeredAt));
  assert.deepEqual(names(scoped.fulfillment.groups), original);

  const query = search => ['get_shipping_board', { date, registeredAt: null, batchId: null, search }];
  await bot('오늘 출고 상품을 보드 순서대로 보여주고 양손프리가 포함된 상품도 따로 알려줘.', [
    query(null),
    result => {
      assert.deepEqual(names(result.registered.groups), afterStock);
      return query('양손프리');
    },
    result => {
      assert.deepEqual(names(result.registered.groups), [both, handsLarge, handsSmall]);
      return '전체 목록과 양손프리 상품 세 가지를 확인했습니다.';
    },
  ]);

  await t.test('보드에서 날짜 전체와 개별 작업 전환 시 카드 순서와 오른쪽 수량이 일치한다',
    { skip: !browserModule }, async chrome => {
      const { chromium } = await import(browserModule);
      const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
      chrome.after(() => browser.close());
      const page = await browser.newPage();
      await page.clock.setFixedTime(new Date());
      await page.goto(baseUrl + '/shipping-board.html?date=' + date);
      const cards = page.locator('#registered-groups .shipment-card');
      await cards.first().waitFor();
      assert.deepEqual(await cards.locator('h2').allTextContents(), afterStock);
      assert.deepEqual(await cards.locator('.bundle-number strong').allTextContents(), ['3', '2', '1', '4', '1', '6', '1', '1']);
      const response = page.waitForResponse(res =>
        new URL(res.url()).pathname === '/api/shipping/board' && new URL(res.url()).searchParams.get('registeredAt') === registeredAt);
      await page.locator('#job-list [data-registered-at]').click();
      await response;
      await page.waitForFunction(title => document.querySelector('#registered-groups h2')?.textContent === title, fullLarge);
      assert.deepEqual(await cards.locator('h2').allTextContents(), original);
    });
});

test('확인 대기를 합친 카드도 오른쪽에 표시하는 수량으로 정렬한다', () => {
  const packing = [
    { key: 'a', name: '완전밀착 A', boxCount: 1, totalBoxCount: 1, shipments: [{ boxId: 8 }] },
    { key: 'b', name: '완전밀착 B', boxCount: 2, totalBoxCount: 2, shipments: [{ boxId: 6 }, { boxId: 7 }] },
  ];
  const awaiting = [
    { key: 'a', name: '완전밀착 A', boxCount: 0, totalBoxCount: 3, shipments: [{ boxId: 1 }, { boxId: 2 }, { boxId: 3 }] },
    { key: 'c', name: '완전밀착 C', boxCount: 0, totalBoxCount: 2, shipments: [{ boxId: 4 }, { boxId: 5 }] },
  ];
  const cards = registeredDisplayGroups({ groups: packing, awaitingConfirmationGroups: awaiting });
  assert.deepEqual(cards.map(group => {
    const { quantity, unit } = registeredCardState(group);
    return [group.name, quantity, unit];
  }), [['완전밀착 B', 2, '상자'], ['완전밀착 C', 2, '확인 대기'], ['완전밀착 A', 1, '상자']]);
  assert.deepEqual(cards[2].shipments.map(shipment => shipment.boxId), [1, 2, 3, 8]);
});
