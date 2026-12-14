import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { destination, json, launchScenario, multipart, naverOrder, workbook, workbookRows } from './fixtures/dispatch-carryover.mjs';

const registeredDay = '2026-12-06';
const workDay = '2026-12-07';
const productName = '가상 당일 추가 생산 쿠션';
const boardUrl = '/api/shipping/board';
const productionUrl = '/api/shipping/additional-production';
const stockUrl = '/api/shipping/ready-stock';
const utc = (day, time) => `${day}T${time}.000Z`;
const browserModule = process.env.SYSTEM0_TEST_BROWSER_MODULE;

test('네이버 엑셀 30건을 유지하며 미포장 5상자를 표시하고 23시 55분에 해제한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(utc(registeredDay, '07:41:00')) });
  const orders = Array.from({ length: 30 }, (_, index) => naverOrder(index + 1, { date: registeredDay, productName }));
  const uploaded = new Map();
  const checks = [];
  const { app, baseUrl, bot, read, web } = await launchScenario(t, { naver: {
    async listNewOrders() { return { orders }; },
    async queryProductOrders(ids) {
      checks.push(ids.length);
      return orders.filter(order => ids.includes(order.productOrderId)).map(order => {
        const trackingNumber = uploaded.get(order.productOrderId) || '';
        return { productOrderId: order.productOrderId, orderId: order.orderId, recipient: destination.name, phone: destination.tel1,
          address: destination.baseAddress, detailAddress: destination.detailedAddress, remainQuantity: 1,
          status: trackingNumber ? 'DELIVERING' : 'PAYED', deliveryCompanyCode: trackingNumber ? 'KGB' : '', trackingNumber };
      });
    },
  } });
  await read('/api/order-intake/collect', json('POST', { workDate: registeredDay }));
  const packing = await read('/api/order-intake/packing');
  const { dispatchBoxes } = await read('/api/order-intake/dispatch', json('POST', {
    expectedVersion: packing.version, boxIds: [],
    orderItemIds: orders.map(order => packing.orders.find(item => item.productOrderId === order.productOrderId).id),
  }));
  const logenUrl = '/api/shipping/logen-export?date=' + registeredDay;
  const labels = workbookRows(await (await web(logenUrl)).arrayBuffer(), 'rus00');
  assert.equal(labels.length - 1, 30);
  const targets = dispatchBoxes.map((box, index) => ({ boxId: box.id, order: orders[index], trackingNumber: String(45688000001 + index) }));
  const courier = workbook('로젠 출력완료.xlsx', [
    ['운송장번호', '주문번호', '차수', '수취인명', '전화번호', '주소'],
    ...targets.map(box => [box.trackingNumber, dispatchReference(registeredDay, box.boxId), 1, destination.name, destination.tel1,
      `${destination.baseAddress} ${destination.detailedAddress}`]),
  ]);
  const setAt = utc(workDay, '00:25:00');
  t.mock.timers.setTime(Date.parse(setAt));
  const checksBefore = checks.length;
  const matched = await read('/api/invoices/import', multipart({ sourceDate: workDay, deliveryCompanyCode: 'KGB' },
    [['courierFiles', courier]]), 201);
  const runId = matched.run.id, invoiceUrl = '/api/invoices/' + runId;
  assert.equal(matched.fileActions.pendingCount, 0);
  assert.ok(matched.items.every(item => item.registrationState === 'unchecked' && !item.statusFresh));
  const unpackedUrl = invoiceUrl + '/unpacked-boxes';
  const list = () => read(unpackedUrl).then(result => result.boxes);
  const change = ({ boxId, trackingNumber }, unpacked, status = 200) =>
    read(unpackedUrl, json('PUT', { boxId, trackingNumber, unpacked }), status);
  const board = (date = workDay) => read(`${boardUrl}?date=${date}`);
  const selected = targets.slice(25);
  assert.equal((await list()).length, 30);
  await change({ ...selected[0], trackingNumber: targets[0].trackingNumber }, true, 409);
  assert.ok((await list()).every(box => !box.unpacked));

  await t.test('브라우저에서 송장순으로 표시하고 체크를 즉시 저장한다', { skip: !browserModule }, async browserTest => {
    const { chromium } = await import(browserModule);
    const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
    browserTest.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1080, height: 960 } });
    await page.clock.setFixedTime(new Date());
    await page.goto(baseUrl + '/invoices.html?run=' + runId);
    const help = page.getByRole('button', { name: '미포장 상자 도움말' });
    const tooltip = page.locator('#unpacked-boxes-tooltip');
    await help.waitFor();
    assert.equal(await tooltip.isVisible(), false);
    await help.hover();
    await tooltip.waitFor();
    assert.match(await tooltip.textContent(), /네이버 등록용 엑셀에 포함.*포장 대상에 남습니다.*밤 11시 55분/);
    await help.focus();
    await page.mouse.move(0, 0);
    await tooltip.waitFor();
    await help.press('Escape');
    await tooltip.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '미포장 상자 선택' }).click();
    const dialog = page.locator('#unpacked-boxes-dialog');
    const rows = dialog.locator('#unpacked-boxes-rows tr');
    await rows.first().waitFor();
    assert.equal(await rows.count(), 30);
    assert.deepEqual(await rows.locator('td:nth-child(2)').evaluateAll(cells =>
      cells.map(cell => cell.textContent.match(/\d{11}/)?.[0])), targets.map(box => box.trackingNumber).sort());
    const toggle = rows.first().getByRole('checkbox');
    const update = async value => {
      assert.equal(await toggle.isChecked(), !value);
      const response = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().endsWith(unpackedUrl),
        { timeout: 8000 });
      await toggle.click();
      assert.equal((await response).status(), 200);
      await page.getByText(`미포장 ${Number(value)}상자`, { exact: true }).waitFor();
      assert.equal((await list()).find(box => box.trackingNumber === targets[0].trackingNumber).unpacked, value);
    };
    await update(true);
    await update(false);
    await dialog.getByRole('button', { name: '닫기' }).click();
    assert.equal(await dialog.isVisible(), false);
  });

  for (const box of selected.slice(0, 4)) {
    const result = await change(box, true);
    assert.equal(result.box.unpacked, true);
  }
  const discordTarget = selected.at(-1);
  await bot(`송장 작업 #${runId}에서 송장번호 ${discordTarget.trackingNumber} 상자를 송장 입력 미포장으로 남겨줘.`, [
    ['read_invoice_unpacked_boxes', { runId, query: discordTarget.trackingNumber }],
    result => {
      const [box] = result.boxes;
      assert.equal(box.boxId, discordTarget.boxId);
      return ['set_invoice_unpacked', { runId, boxId: box.boxId, trackingNumber: box.trackingNumber, unpacked: true }];
    },
    result => {
      assert.equal(result.box.unpacked, true);
      return '미포장 상자를 기록했습니다.';
    },
  ]);
  const allMarked = await list();
  assert.deepEqual(allMarked.filter(box => box.unpacked).map(box => box.boxId).sort(), selected.map(box => box.boxId).sort());

  const first = selected[0];
  await change(first, false);
  assert.equal((await list()).find(box => box.boxId === first.boxId).unpacked, false);
  await change(first, true);
  const refreshed = await read(invoiceUrl + '/check', json('POST', {}));
  assert.equal(refreshed.fileActions.pendingCount, 30);
  const excel = await web(invoiceUrl + '/file', json('POST', { mode: 'auto', expectedVersion: refreshed.viewVersion }));
  const output = workbookRows(await excel.arrayBuffer()).slice(1);
  assert.deepEqual(output.map(row => [row[0], row[3]]), targets.map(box => [box.order.productOrderId, box.trackingNumber]));
  assert.equal(checks.length, checksBefore + 1);
  assert.deepEqual(workbookRows(await (await web(logenUrl)).arrayBuffer(), 'rus00'), labels);

  for (const box of targets) uploaded.set(box.order.productOrderId, box.trackingNumber);
  const confirmed = await read(invoiceUrl + '/check', json('POST', {}));
  assert.deepEqual(checks.slice(checksBefore), [30, 30]);
  assert.equal(confirmed.items.filter(item => item.registrationState === 'complete').length, 30);
  const boardAfterRegistration = await board();
  assert.equal(boardAfterRegistration.fulfillment.boxCount, 5);
  assert.deepEqual(boardAfterRegistration.fulfillment.boxes.map(box => box.id).sort(), selected.map(box => box.boxId).sort());
  assert.ok(boardAfterRegistration.fulfillment.boxes.every(box => box.completedAt));
  const [group] = boardAfterRegistration.fulfillment.groups;
  const groupKey = group.key;
  await read(stockUrl, json('PUT', { date: workDay, groupKey, quantity: 2 }));
  await t.test('브라우저에서 기존 재고 옆의 추가 생산을 입력하고 합계를 반영한다', { skip: !browserModule }, async browserTest => {
    const { chromium } = await import(browserModule);
    const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
    browserTest.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1080, height: 960 } });
    await page.clock.setFixedTime(new Date());
    await page.goto(baseUrl + '/shipping-board.html?date=' + workDay);
    await page.getByRole('heading', { name: productName, exact: true }).click();
    const card = page.locator('#registered-groups .shipment-card').filter({
      has: page.getByRole('heading', { name: productName, exact: true }),
    });
    assert.equal(await card.getByRole('spinbutton', { name: '기존 재고', exact: true }).inputValue(), '2');
    await card.getByRole('spinbutton', { name: '추가 생산', exact: true }).fill('3');
    const response = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().endsWith(productionUrl));
    await card.getByRole('button', { name: '추가 생산 저장', exact: true }).click();
    assert.equal((await response).status(), 200);
    await card.locator('.bundle-number strong').filter({ hasText: /^6$/ }).waitFor();
  });
  const extra = await read(productionUrl, json('PUT', { date: workDay, groupKey, quantity: 3 }));
  assert.deepEqual([extra.boxCount, extra.readyStock, extra.additionalProduction, extra.packingBoxCount], [5, 2, 3, 6]);
  await bot('가상 당일 추가 생산 쿠션은 기존 주문 말고 세 상자 더 만들어줘.', [
    ['get_shipping_board', { date: workDay, batchId: null, registeredAt: null, search: productName }],
    result => {
      const [group] = result.registered.groups;
      assert.deepEqual([group.boxCount, group.additionalProduction, group.packingBoxCount], [5, 3, 6]);
      return ['set_shipping_additional_production', { date: workDay, groupKey: group.groupKey, quantity: 3 }];
    },
    result => {
      assert.deepEqual([result.boxCount, result.additionalProduction, result.packingBoxCount], [5, 3, 6]);
      return '추가 생산 3상자를 저장했습니다.';
    },
  ]);
  assert.deepEqual((await board()).fulfillment.boxes.map(box => box.id).sort(), selected.map(box => box.boxId).sort());
  assert.equal((await read(invoiceUrl)).fileActions.pendingCount, 0);

  const runExpiry = app.locals.runInvoiceUnpackedExpiry;
  t.mock.timers.setTime(Date.parse(utc(workDay, '14:54:59')));
  await runExpiry();
  assert.equal((await board()).fulfillment.boxCount, 5);
  assert.equal((await list()).filter(box => box.unpacked).length, 5);
  const expiresAt = utc(workDay, '14:55:00');
  t.mock.timers.setTime(Date.parse(expiresAt));
  await runExpiry();
  const released = await list();
  assert.ok(released.every(box => !box.unpacked));
  for (const target of selected) {
    const { history } = released.find(box => box.boxId === target.boxId);
    const release = history.find(item => item.clearSource === 'auto');
    assert.deepEqual([release.setAt, release.expiresAt, release.clearedAt], [setAt, expiresAt, expiresAt]);
    assert.equal(history.filter(item => item.clearSource === 'auto').length, 1);
  }
  await runExpiry();
  assert.deepEqual(await list(), released);
  const events = app.locals.db.prepare(`SELECT action, source, outcome FROM work_audit
    WHERE action IN ('invoice.unpacked.update','invoice.unpacked.auto_clear','shipping.additional_production.update')`).all();
  assert.equal(events.filter(event => event.action === 'invoice.unpacked.auto_clear' && event.source === 'system' && event.outcome === 'success').length, 5);
  assert.ok(events.some(event => event.action === 'invoice.unpacked.update' && event.source === 'discord' && event.outcome === 'success'));
  assert.ok(events.some(event => event.action === 'shipping.additional_production.update' && event.source === 'web' && event.outcome === 'success'));
  const end = await board();
  assert.deepEqual(end.fulfillment.boxes, []);
  const additionalOnly = end.fulfillment.groups.find(group => group.key === groupKey);
  assert.deepEqual([additionalOnly.boxCount, additionalOnly.additionalProduction, additionalOnly.packingBoxCount], [0, 3, 3]);
  const archive = await web(invoiceUrl + '/download');
  assert.deepEqual(workbookRows(await archive.arrayBuffer()).slice(1), output);

  t.mock.timers.setTime(Date.parse(utc('2026-12-08', '00:00:00')));
  assert.equal((await board('2026-12-08')).fulfillment.groups.some(group => group.additionalProduction > 0), false);
});
