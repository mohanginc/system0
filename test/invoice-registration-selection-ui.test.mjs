import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { destination, json, launchScenario, multipart, naverOrder, workbook, workbookRows } from './fixtures/dispatch-carryover.mjs';

const browserModule = process.env.SYSTEM0_TEST_BROWSER_MODULE;

test('네이버 미등록 30건에서 25건을 두 번 받고, 새로고침 후 나머지 5건만 받는다', {
  skip: browserModule ? false : 'SYSTEM0_TEST_BROWSER_MODULE에 Playwright 모듈 경로를 지정하면 실행합니다.',
}, async t => {
  const sunday = '2026-12-06', monday = '2026-12-07';
  t.mock.timers.enable({ apis: ['Date'], now: new Date(sunday + 'T07:41:00Z') });
  const orders = Array.from({ length: 30 }, (_, i) => naverOrder(i + 1, { date: sunday }));
  const checks = [], registered = new Map();
  const { baseUrl, read } = await launchScenario(t, { naver: {
    async listNewOrders() { return { orders }; },
    async queryProductOrders(ids) {
      checks.push(ids.length);
      return orders.filter(order => ids.includes(order.productOrderId)).map(({ productOrderId, orderId }) => ({
        productOrderId, orderId, status: registered.has(productOrderId) ? 'DELIVERING' : 'PAYED', remainQuantity: 1,
        trackingNumber: registered.get(productOrderId) || '', deliveryCompanyCode: registered.has(productOrderId) ? 'KGB' : '',
        recipient: destination.name, phone: destination.tel1, address: destination.baseAddress, detailAddress: destination.detailedAddress,
      }));
    },
  } });
  await read('/api/order-intake/collect', json('POST', { workDate: sunday }));
  const packing = await read('/api/order-intake/packing');
  const { dispatchBoxes } = await read('/api/order-intake/dispatch', json('POST', {
    expectedVersion: packing.version, boxIds: [],
    orderItemIds: orders.map(order => packing.orders.find(item => item.productOrderId === order.productOrderId).id),
  }));
  const targets = orders.map((order, i) => [order.productOrderId, String(45688000001 + i)]);
  const courier = workbook('로젠 출력완료.xlsx', [
    ['운송장번호', '주문번호', '차수', '수취인명', '전화번호', '주소'],
    ...dispatchBoxes.map((box, i) => [targets[i][1], dispatchReference(sunday, box.id), 1,
      destination.name, destination.tel1, `${destination.baseAddress} ${destination.detailedAddress}`]),
  ]);
  t.mock.timers.setTime(Date.parse(monday + 'T00:25:00Z'));
  checks.length = 0;
  const { run } = await read('/api/invoices/import', multipart({ sourceDate: monday, deliveryCompanyCode: 'KGB' },
    [['courierFiles', courier]]), 201);

  const { chromium } = await import(browserModule);
  const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1080, height: 960 }, reducedMotion: 'reduce' });
  await page.clock.setFixedTime(new Date());
  await page.goto(baseUrl + '/invoices.html?run=' + run.id);
  const all = page.locator('#export-select-all');
  const selected = page.locator('input.invoice-export-check:checked');
  const times = page.locator('#item-rows .invoice-download-time');
  const later = targets.slice(25);
  const row = id => page.locator('#item-rows tr').filter({ hasText: id });
  const download = async expected => {
    const downloading = page.waitForEvent('download');
    await page.locator('.registration-file').click();
    const chunks = [];
    for await (const chunk of await (await downloading).createReadStream()) chunks.push(chunk);
    const rows = workbookRows(Buffer.concat(chunks)).slice(1);
    assert.deepEqual(rows.map(r => [r[0], r[3]]), expected);
    await page.locator('.registration-file:enabled').waitFor();
  };

  await page.locator('#check-button').click();
  await selected.nth(29).waitFor();
  assert.ok(await all.isChecked());
  assert.equal(await times.count(), 0);
  for (const [id] of later) await row(id).locator('input.invoice-export-check').uncheck();
  assert.equal(await selected.count(), 25);
  await download(targets.slice(0, 25));
  await times.nth(24).waitFor();
  await download(targets.slice(0, 25));

  await page.reload();
  await times.nth(24).waitFor();
  assert.equal(await times.count(), 25);
  assert.equal(await selected.count(), 30);
  assert.ok(await all.isChecked());
  assert.match(await times.first().textContent(), /\d{2}:\d{2}/);
  await page.locator('#history-toggle').click();
  const aligned = await selected.first().evaluate(check =>
    check.getBoundingClientRect().right < check.parentElement.querySelector('strong').getBoundingClientRect().left);
  assert.ok(aligned, '내역을 접어도 체크박스가 수취인 이름을 가리지 않아야 합니다.');
  await page.locator('#history-toggle').click();
  for (const [id] of later) assert.equal(await row(id).locator('.invoice-download-time').count(), 0);
  await all.uncheck();
  assert.equal(await selected.count(), 0);
  assert.ok(await page.locator('.registration-file').isDisabled());
  for (const [id] of later) await row(id).locator('input.invoice-export-check').check();
  await download(later);
  await times.nth(29).waitFor();
  assert.deepEqual(checks, [30]);
  const result = await read('/api/invoices/' + run.id);
  assert.equal(result.items.filter(item => item.registrationState === 'pending').length, 30);
  assert.equal((await read('/api/shipping/board?date=' + monday)).fulfillment.boxCount, 30);

  for (const [id, number] of targets.slice(0, 25)) registered.set(id, number);
  await page.locator('#check-button').click();
  await page.locator('#check-button:enabled').waitFor();
  const disabled = page.locator('input.invoice-export-check:disabled');
  assert.equal(await disabled.count(), 25);
  assert.equal(await selected.count(), 5);
  const nameLeft = check => check.parentElement.querySelector('strong').getBoundingClientRect().left;
  assert.equal(await disabled.first().evaluate(nameLeft), await selected.first().evaluate(nameLeft));
  await all.uncheck();
  assert.equal(await selected.count(), 0);
  await all.check();
  assert.equal(await selected.count(), 5);
  assert.equal(await page.locator('input.invoice-export-check:disabled:checked').count(), 0);
  await download(later);

  for (const [id, number] of later) registered.set(id, number);
  await page.locator('#check-button').click();
  await page.locator('#check-button:enabled').waitFor();
  assert.equal(await disabled.count(), 30);
  assert.equal(await selected.count(), 0);
  assert.ok(await all.isHidden());
  assert.ok(await page.locator('.registration-file').isDisabled());
});
