import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { createLogenTracking } from '../lib/logen-tracking.mjs';
import { listWorkAuditByRequest } from '../lib/work-audit.mjs';
import { days, destination, json, launchScenario, multipart, naverOrder, workbook, workbookRows } from './fixtures/dispatch-carryover.mjs';

const dateAt = (date, utcTime) => Date.parse(`${date}T${utcTime}Z`);
const boardTool = date => ['get_shipping_board', { date, batchId: null, registeredAt: null, search: null }];
const boxesTool = date => ['read_dispatch_boxes', { date, query: null, offset: 0 }];
const targetPath = '/api/order-intake?view=management&dispatch=pending';
const invoicePath = '/api/invoices';

function labelsFor(boxes) {
  return workbook('로젠 출력완료.xlsx', [
    ['운송장번호', '주문번호', '차수', '수취인명', '전화번호', '주소'],
    ...boxes.map(({ id, trackingNumber, courierAddress }) => [trackingNumber, dispatchReference(days.d2, id), 1,
      destination.name, destination.tel1, courierAddress || `${destination.baseAddress} ${destination.detailedAddress}`]),
  ]);
}

async function prepare(t, count, orderOverrides, logen) {
  t.mock.timers.enable({ apis: ['Date'], now: dateAt(days.d2, '00:00:00') });
  const orders = Array.from({ length: count }, (_, index) => naverOrder(index + 1, orderOverrides));
  const registered = new Map(), lookupFailures = new Set(), reads = [];
  const naver = {
    async listNewOrders() { return { orders }; },
    async queryProductOrders(ids) {
      reads.push(ids);
      if (ids.some(id => lookupFailures.has(id))) throw new Error('가상 조회 실패');
      return orders.filter(order => ids.includes(order.productOrderId)).map(order => {
        const trackingNumber = registered.get(order.productOrderId) || '';
        return { productOrderId: order.productOrderId, orderId: order.orderId, status: trackingNumber ? 'DELIVERING' : 'PAYED',
          deliveryCompanyCode: trackingNumber ? 'KGB' : '', trackingNumber, remainQuantity: 1, recipient: destination.name,
          phone: destination.tel1, address: destination.baseAddress, detailAddress: destination.detailedAddress };
      });
    },
  };
  const scenario = await launchScenario(t, { naver, logen });
  await scenario.read('/api/order-intake/collect', json('POST', {}));
  const packing = await scenario.read('/api/order-intake/packing');
  const orderItemIds = orders.map(order => packing.orders.find(item => item.productOrderId === order.productOrderId).id);
  const { dispatchBoxes } = await scenario.read('/api/order-intake/dispatch', json('POST', {
    expectedVersion: packing.version, boxIds: [], orderItemIds,
  }));
  const boxes = dispatchBoxes.map((box, index) => ({ ...box, productOrderId: orders[index].productOrderId, trackingNumber: String(45689500001 + index) }));
  return { ...scenario, boxes, registered, lookupFailures, reads };
}

test('테스트14 · 23시 55분 이후 등록과 조회 실패·다른 송장은 다음 날 재확인한다', async t => {
  const { app, boxes, bot, read, registered, lookupFailures, reads, scheduledNaverCheck } = await prepare(t, 3);
  const file = labelsFor(boxes);
  reads.length = 0;
  const match = await read(invoicePath + '/import', multipart({ sourceDate: days.d2, deliveryCompanyCode: 'KGB' }, [['courierFiles', file]]), 201);
  assert.equal(match.fileActions.pendingCount, 0);
  assert.equal(match.fileActions.create, false);
  assert.deepEqual(match.items.map(item => item.registrationState), ['unchecked', 'unchecked', 'unchecked']);
  assert.deepEqual(reads, []);
  const [late, failed, mismatch] = boxes;
  lookupFailures.add(failed.productOrderId);
  registered.set(mismatch.productOrderId, '45689500999');
  t.mock.timers.setTime(dateAt(days.d2, '14:54:59'));
  assert.equal(await scheduledNaverCheck(), null);
  assert.deepEqual(reads, []);
  t.mock.timers.setTime(dateAt(days.d2, '14:55:00'));
  assert.deepEqual(await scheduledNaverCheck(), { eligible: 3, complete: 0, pending: 1, conflict: 1, skipped: 0, failed: 1 });
  const first = await read(`${invoicePath}/${match.run.id}`);
  const firstState = id => first.items.find(item => item.productOrderId === id).registrationState;
  assert.deepEqual(boxes.map(box => firstState(box.productOrderId)), ['pending', 'unchecked', 'conflict']);
  assert.equal(reads.length, 3);
  const attempts = listWorkAuditByRequest(app.locals.db, 'naver-schedule:' + days.d2);
  assert.deepEqual(attempts.map(event => [event.source, event.details.boxIds[0], event.details.registrationStatus]), [
    ['system', late.id, 'pending'], ['system', failed.id, 'failed'], ['system', mismatch.id, 'conflict'],
  ]);
  for (const [index, event] of attempts.entries()) {
    const check = app.locals.db.prepare('SELECT run_id, status, results_json FROM invoice_checks WHERE id = ?').get(event.details.invoiceCheckId);
    assert.equal(check.run_id, match.run.id);
    assert.equal(JSON.parse(check.results_json).boxId, boxes[index].id);
    assert.equal(check.status, index === 1 ? 'failed' : 'succeeded');
    assert.ok(event.targets.some(target => target.productOrderId === boxes[index].productOrderId));
  }
  const checkQueue = async (expected) => {
    const queue = (await read(targetPath)).dispatchBoxes.map(box => box.id).sort();
    assert.deepEqual(queue, expected.map(box => box.id).sort());
    await bot('판매채널 등록 확인을 기다리는 상자를 조회해줘', [boxesTool(null), result => {
      assert.equal(result.ok, true);
      assert.deepEqual(result.boxes.map(box => box.id).sort(), queue);
      return '판매채널 등록 확인 대기 목록을 조회했습니다.';
    }]);
  };
  await checkQueue(boxes);
  lookupFailures.clear();
  for (const box of [late, failed, mismatch]) registered.set(box.productOrderId, box.trackingNumber);
  assert.equal(await scheduledNaverCheck(), null);
  assert.equal(reads.length, 3);
  t.mock.timers.setTime(dateAt(days.d1, '14:55:00'));
  assert.deepEqual(await scheduledNaverCheck(), { eligible: 3, complete: 3, pending: 0, conflict: 0, skipped: 0, failed: 0 });
  assert.equal(await scheduledNaverCheck(), null);
  assert.equal(reads.length, 6);
  await checkQueue([]);
  const last = await read(`${invoicePath}/${match.run.id}`);
  assert.deepEqual(last.items.map(item => item.registrationState), ['complete', 'complete', 'complete']);
});

const browserModule = process.env.SYSTEM0_TEST_BROWSER_MODULE;
test('테스트16 · 브라우저 송장 처리와 봇 보관본, 누락 상자의 작업 목록을 비교한다', {
  skip: browserModule ? false : 'SYSTEM0_TEST_BROWSER_MODULE에 Playwright 모듈 경로를 지정하면 실행합니다.',
}, async t => {
  const { baseUrl, boxes, bot, read, registered, reads } = await prepare(t, 2, { productName: '같은 가상 상품' });
  const [included, omitted] = boxes;
  const file = labelsFor([included]);
  reads.length = 0;
  t.mock.timers.setTime(dateAt(days.d, '00:30:00'));
  const { chromium } = await import(browserModule);
  const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1080, height: 960 } });
  await page.clock.setFixedTime(new Date());
  await page.goto(baseUrl + `/?dispatch=pending`);
  await page.getByText('등록 확인을 기다리는 상자가 없습니다.').waitFor();
  await page.goto(baseUrl + `/invoices.html?date=${days.d}`);
  await page.locator('#courier-files').setInputFiles({ name: file.name,
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: file.buffer });
  const matching = page.waitForResponse(response => response.url().endsWith(invoicePath + '/import'));
  await page.locator('#import-button').click();
  const response = await matching;
  assert.equal(response.status(), 201);
  const view = await response.json();
  assert.deepEqual(view.items.map(item => item.productOrderId), [included.productOrderId]);
  assert.equal(view.issues.length, 0);
  assert.equal(view.items[0].registrationState, 'unchecked');
  await page.locator('#check-button').waitFor();
  assert.equal(await page.locator('.registration-file').isEnabled(), false);
  const checkedBeforeExport = page.waitForResponse(response => response.url().endsWith(`${invoicePath}/${view.run.id}/check`));
  await page.locator('#check-button').click();
  assert.equal((await checkedBeforeExport).status(), 200);
  await page.getByText('미등록', { exact: true }).waitFor();
  assert.equal(await page.locator('.registration-file').isEnabled(), true);
  const downloading = page.waitForEvent('download');
  await page.locator('.registration-file').click();
  const download = await downloading;
  const chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  assert.deepEqual(workbookRows(bytes).slice(1).map(row => [row[0], row[3]]), [[included.productOrderId, included.trackingNumber]]);
  await page.getByText('네이버 등록용 엑셀을 만들었습니다.', { exact: true }).waitFor();
  assert.deepEqual(reads, [[included.productOrderId]]);
  const exported = await read(`${invoicePath}/${view.run.id}`);
  assert.equal(exported.items[0].registrationState, 'pending');

  const checkedAfterExport = page.waitForResponse(response => response.url().endsWith(`${invoicePath}/${view.run.id}/check`));
  await page.locator('#check-button').click();
  assert.equal((await checkedAfterExport).status(), 200);
  await page.getByText('미등록', { exact: true }).waitFor();
  assert.deepEqual(reads, [[included.productOrderId], [included.productOrderId]]);

  await page.goto(baseUrl + `/?dispatch=pending`);
  await page.locator('.box-tracking').getByText(included.trackingNumber, { exact: false }).waitFor();
  assert.equal(await page.locator('.dispatch-completion-action').count(), 1);
  const queue = await read(targetPath);
  assert.deepEqual(queue.dispatchBoxes.map(box => box.id), [included.id]);
  await page.goto(baseUrl + `/shipping-board.html?date=${days.d}`);
  await page.locator('#registered-groups summary').click();
  await page.getByText(`출고 상자 ${omitted.dispatchNumber}`, { exact: true }).waitFor();
  await page.getByText(`출고 상자 ${included.dispatchNumber}`, { exact: true }).waitFor();
  await page.locator('.dispatch-detail').getByText(included.trackingNumber, { exact: false }).waitFor();
  assert.equal(await page.locator('#bundle-count').textContent(), '2');
  assert.doesNotMatch(await page.locator('#registered-count').textContent(), /판매채널 등록 확인 대기/);
  const logen = page.locator('#logen-export-button');
  assert.ok(await logen.isVisible(), '오늘 등록분 없이 송장 미연결 이월만 있어도 다운로드할 수 있어야 합니다.');
  const downloadingLogen = page.waitForEvent('download');
  await logen.click();
  const logenChunks = [];
  for await (const chunk of await (await downloadingLogen).createReadStream()) logenChunks.push(chunk);
  const [columns, ...labels] = workbookRows(Buffer.concat(logenChunks));
  assert.deepEqual(labels.map(row => row[columns.indexOf('주문번호')]), [dispatchReference(days.d2, omitted.id)]);

  const reply = await bot('오늘 포장 대상과 판매채널 등록 확인 대기를 보고 이미 만든 네이버 파일을 다시 줘.', [
    boardTool(days.d), result => {
      assert.deepEqual(result.registered.groups.flatMap(group => group.dispatchNumbers).sort(), [included.dispatchNumber, omitted.dispatchNumber].sort());
      assert.equal(result.registered.awaitingConfirmationBoxCount, 0);
      return boxesTool(null);
    }, result => {
      assert.deepEqual(result.boxes.map(box => box.id), [included.id]);
      return ['read_invoice', { runId: view.run.id }];
    }, ['get_invoice_file', { runId: view.run.id, mode: 'saved' }], '보관한 파일과 남은 작업을 확인했습니다.',
  ]);
  assert.deepEqual(Buffer.from(reply.files[0].attachment), bytes);

  await page.goto(baseUrl + `/shipping-board.html?date=${days.d2}`);
  const card = page.locator('#registered-groups .shipment-card');
  await card.locator('summary').click();
  const pendingRow = card.locator('tbody tr').nth(0);
  const packingRow = card.locator('tbody tr').nth(1);
  await packingRow.getByText(`출고 상자 ${omitted.dispatchNumber}`, { exact: true }).waitFor();
  await pendingRow.getByText(`출고 상자 ${included.dispatchNumber}`, { exact: true }).waitFor();
  const pendingDetail = pendingRow.locator('.dispatch-detail');
  await pendingDetail.getByText(included.trackingNumber, { exact: false }).waitFor();
  await pendingDetail.getByText('송장 연결', { exact: true }).waitFor();
  assert.equal(await card.count(), 1);
  assert.equal(await page.locator('#awaiting-confirmation-groups').count(), 0);
  assert.doesNotMatch(await card.getAttribute('class'), /\bis-awaiting-confirmation\b/);
  assert.doesNotMatch(await packingRow.getAttribute('class') ?? '', /\bis-awaiting-confirmation\b/);
  assert.doesNotMatch(await pendingRow.getAttribute('class') ?? '', /\bis-awaiting-confirmation\b/);
  assert.equal(await packingRow.getByRole('button', { name: '판매채널 등록 확인', exact: true }).count(), 0);
  assert.equal(await card.locator('.bundle-number strong').textContent(), '2');
  assert.equal(await page.locator('#bundle-count').textContent(), '2');
  const cardKey = await card.getAttribute('data-key');

  registered.set(included.productOrderId, included.trackingNumber);
  const checked = page.waitForResponse(response => response.url().endsWith(`/api/dispatch-completion/${included.id}/naver-check`)
    && response.request().method() === 'POST');
  await pendingDetail.getByRole('button', { name: '판매채널 등록 확인', exact: true }).click();
  assert.equal((await checked).status(), 200);
  await pendingRow.locator('.dispatch-detail').getByText('판매채널 송장 등록 완료', { exact: true }).waitFor();
  assert.ok(await pendingRow.getByText(`출고 상자 ${included.dispatchNumber}`, { exact: true }).isVisible());
  assert.ok(await packingRow.getByText(`출고 상자 ${omitted.dispatchNumber}`, { exact: true }).isVisible());
  assert.doesNotMatch(await pendingRow.getAttribute('class'), /\bis-awaiting-confirmation\b/);
  assert.equal(await pendingRow.getByRole('button', { name: '판매채널 등록 확인', exact: true }).count(), 0);
  assert.equal(await card.getAttribute('data-key'), cardKey);
  assert.equal(await card.locator('.bundle-number strong').textContent(), '1');
  assert.equal(await page.locator('#bundle-count').textContent(), '1');
  await page.goto(baseUrl + '/?dispatch=pending');
  await page.getByText('등록 확인을 기다리는 상자가 없습니다.').waitFor();
  await page.goto(baseUrl + `/shipping-board.html?date=${days.d}`);
  const todayCards = page.locator('#registered-groups .shipment-card');
  const remainingBox = todayCards.filter({ hasText: `출고 상자 ${omitted.dispatchNumber}` });
  await remainingBox.waitFor();
  assert.equal(await todayCards.filter({ hasText: `출고 상자 ${included.dispatchNumber}` }).count(), 0);
  assert.equal(await page.locator('#bundle-count').textContent(), '1');
  assert.ok(await logen.isVisible());

  await bot('12월 3일 작업에서 판매채널 등록 확인이 끝난 상자를 확인해줘.', [boxesTool(days.d2), result => {
    assert.ok(result.boxes.find(box => box.id === included.id)?.completedAt);
    assert.equal(result.boxes.find(box => box.id === omitted.id)?.tracking, undefined);
    return '판매채널에 등록된 상자와 송장이 없는 상자를 확인했습니다.';
  }]);
});

const completionPath = '/api/dispatch-completion';

async function registerPhoneDispatch(read) {
  const { order } = await read('/api/order-intake/manual', json('POST', {
    requestId: '031a751c-6176-474a-80bf-56009b30ddf3', paymentAmount: 10000,
    shipping: { recipient: '가상 전화 주문', phone: destination.tel1, baseAddress: destination.baseAddress },
    product: { name: '가상 전화 상품', quantity: 1 },
  }));
  const packing = await read('/api/order-intake/packing');
  const { dispatchBoxes: [phone] } = await read('/api/order-intake/dispatch', json('POST', {
    expectedVersion: packing.version, boxIds: [], orderItemIds: [order.id],
  }));
  await read(`${completionPath}/${phone.id}/manual-tracking`, json('POST', {
    carrierCode: 'KGB', trackingNumber: '45689500999', reason: '가상 실물 송장 확인',
  }));
  return phone;
}

test('로젠 테스트 키만 있으면 출고보드에서 확인을 취소한 뒤 주문 관리에서 직접 출고를 확인할 수 있다', {
  skip: browserModule ? false : 'SYSTEM0_TEST_BROWSER_MODULE에 Playwright 모듈 경로를 지정하면 실행합니다.',
}, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: dateAt(days.d2, '00:00:00') });
  const request = t.mock.fn();
  const logen = createLogenTracking({ LOGEN_USER_ID: '12345678', LOGEN_TEST_SECRET_KEY: 'test-only' }, request);
  const { baseUrl, read } = await launchScenario(t, { logen });
  const phone = await registerPhoneDispatch(read);
  const { chromium } = await import(browserModule);
  const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.setFixedTime(new Date());
  await page.goto(baseUrl + `/shipping-board.html?date=${days.d2}`);
  await page.locator('#registered-groups summary').click();
  let dismissed, accepted;
  page.once('dialog', dialog => { dismissed = dialog.message(); return dialog.dismiss(); });
  await page.getByRole('button', { name: '출고 확인', exact: true }).click();
  assert.match(dismissed, /45689500999.*실제 출고/);
  assert.deepEqual((await read(targetPath)).dispatchBoxes.map(box => box.id), [phone.id]);

  await page.goto(baseUrl + '/?dispatch=pending');
  page.once('dialog', dialog => { accepted = dialog.message(); return dialog.accept(); });
  const saved = page.waitForResponse(response => response.url().endsWith(completionPath) && response.request().method() === 'PATCH');
  await page.getByRole('button', { name: /출고 확인/ }).click();
  assert.match(accepted, /45689500999.*실제 출고/);
  const response = await saved;
  assert.equal(response.status(), 200);
  assert.deepEqual((await response.json()).changedBoxIds, [phone.id]);
  await page.getByText('등록 확인을 기다리는 상자가 없습니다.').waitFor();
  assert.deepEqual((await read(targetPath)).dispatchBoxes, []);
  assert.equal(request.mock.callCount(), 0);
});

test('7일 지난 송장 연결 상자는 출고 확인 전까지 이월 목록에 남는다', async t => {
  const scans = new Map();
  const { app, baseUrl, boxes: [naver, noTracking], read, registered } = await prepare(t, 2, {}, async () => scans);
  const match = await read(invoicePath + '/import', multipart({ sourceDate: days.d2, deliveryCompanyCode: 'KGB' },
    [['courierFiles', labelsFor([naver])]]), 201);
  // SQLite의 송장 등록 시각도 가상 업무 시각에 맞춥니다.
  app.locals.db.prepare('UPDATE invoice_runs SET created_at = ? WHERE id = ?').run(new Date().toISOString(), match.run.id);
  const phone = await registerPhoneDispatch(read);

  const today = '2026-12-10';
  const threshold = dateAt(today, '00:00:00');
  const board = () => read(`/api/shipping/board?date=${today}`).then(result => result.fulfillment);
  t.mock.timers.setTime(threshold - 1);
  assert.equal((await board()).boxes.filter(box => box.longUnconfirmed).length, 0);
  t.mock.timers.setTime(threshold);
  const reuploaded = await read(invoicePath + '/import', multipart({ sourceDate: today, deliveryCompanyCode: 'KGB' },
    [['courierFiles', labelsFor([naver])]]), 201);
  assert.notEqual(reuploaded.run.id, match.run.id);
  app.locals.db.prepare('UPDATE invoice_runs SET created_at = ? WHERE id = ?').run(new Date().toISOString(), reuploaded.run.id);
  const before = await board();
  assert.equal(before.boxCount, 3);
  assert.deepEqual(before.boxes.filter(box => box.longUnconfirmed).map(box => box.id).sort((a, b) => a - b), [naver.id, phone.id]);

  await t.test('주문 관리에서 로젠 이동이 없는 전화 주문을 대기로 남기고 출고보드에서 재확인한다', {
    skip: browserModule ? false : 'SYSTEM0_TEST_BROWSER_MODULE에 Playwright 모듈 경로를 지정하면 실행합니다.',
  }, async browserTest => {
    const { chromium } = await import(browserModule);
    const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
    browserTest.after(() => browser.close());
    const page = await browser.newPage();
    await page.clock.setFixedTime(new Date());
    const verifyLogen = () => page.waitForResponse(response => response.url().endsWith(completionPath)
      && response.request().method() === 'PATCH');
    await page.goto(baseUrl + '/?dispatch=pending');
    const intakeRow = page.locator('#intake-rows tr').filter({ hasText: '45689500999' });
    const waiting = verifyLogen();
    await intakeRow.getByRole('button', { name: /출고 확인/ }).click();
    assert.equal((await waiting).status(), 409);
    await intakeRow.getByRole('alert').filter({ hasText: '이동 기록' }).waitFor();
    assert.equal((await board()).boxCount, 3);

    await page.goto(baseUrl + `/shipping-board.html?date=${today}`);
    const row = box => page.getByRole('row').filter({ hasText: `출고 상자 ${box.dispatchNumber}` });
    for (const box of [naver, phone]) {
      const card = page.locator('#registered-groups .shipment-card').filter({ hasText: `출고 상자 ${box.dispatchNumber}` });
      await card.locator('summary').click();
      await row(box).locator('.dispatch-detail').getByText('장기출고미확인', { exact: true }).waitFor();
    }

    const naverButton = row(naver).getByRole('button', { name: '판매채널 등록 확인', exact: true });
    const verifyNaver = () => page.waitForResponse(response => response.url().endsWith(`${completionPath}/${naver.id}/naver-check`)
      && response.request().method() === 'POST');
    const pending = verifyNaver();
    await naverButton.click();
    const notRegistered = await (await pending).json();
    assert.equal(notRegistered.completed, false);
    await row(naver).getByText(notRegistered.reason, { exact: true }).waitFor();
    assert.ok(await row(naver).getByText('장기출고미확인', { exact: true }).isVisible());

    registered.set(naver.productOrderId, naver.trackingNumber);
    const verified = verifyNaver();
    await naverButton.click();
    assert.equal((await verified).status(), 200);
    await row(naver).waitFor({ state: 'hidden' });

    scans.set('45689500999', { status: '터미널입고', scannedAt: '2026-12-09T17:00:00+09:00' });
    const completed = verifyLogen();
    await row(phone).getByRole('button', { name: '출고 확인', exact: true }).click();
    assert.equal((await completed).status(), 200);
    await row(phone).waitFor({ state: 'hidden' });
    assert.deepEqual((await board()).boxes.map(box => box.id), [noTracking.id]);
  });
});

test('열린 출고보드는 취소 경고만 갱신하고 재고 초안·출고 상태·다운로드를 유지한다', {
  skip: browserModule ? false : 'SYSTEM0_TEST_BROWSER_MODULE에 Playwright 모듈 경로를 지정하면 실행합니다.',
}, async t => {
  const { baseUrl, boxes: [box] } = await prepare(t, 1);
  const { chromium } = await import(browserModule);
  const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1080, height: 900 } });
  page.setDefaultTimeout(7000);
  await page.clock.install();
  await page.clock.setFixedTime(new Date());
  const calls = [];
  page.on('request', req => { if (req.url().includes('/api/')) calls.push([req.method(), new URL(req.url()).pathname]); });
  const path = '**/api/shipping/cancellation-status';
  let status = { version: '1', alerts: [], failedChannels: [] };
  await page.route(path, route => status ? route.fulfill({ json: status }) : route.fulfill({ status: 503, json: {} }));
  await page.goto(baseUrl + `/shipping-board.html?date=${days.d2}`);
  const warning = page.locator('#cancellation-warning');
  const card = page.locator('#registered-groups .shipment-card');
  await card.locator('summary').click();
  const stock = card.getByLabel('기존 재고', { exact: true });
  await stock.fill('17');
  assert.ok(await warning.isHidden());
  assert.equal(await page.locator('#check-cancellations-button, #cancellation-checked-at').count(), 0);
  const advance = async () => {
    const fetched = page.waitForResponse(path);
    await page.clock.fastForward(30_000);
    await fetched;
  };
  status = { version: '2', failedChannels: ['쿠팡'], alerts: [
    { boxId: box.id, dispatchNumber: box.dispatchNumber, recipient: destination.name,
      provider: 'naver', orderNumber: box.productOrderId, reason: '합배송 일부 취소' },
  ] };
  await advance();
  await warning.waitFor();
  assert.match(await warning.innerText(), /가상 수취인[\s\S]*네이버[\s\S]*합배송 일부 취소[\s\S]*자동 제외되지 않습니다[\s\S]*쿠팡 취소 조회 실패/);
  assert.equal(await warning.locator('a').getAttribute('href'), '/order-intake.html?orderNumber=' + box.productOrderId);
  assert.equal(await warning.locator('a').getAttribute('target'), '_blank');
  assert.ok(await stock.evaluate(node => document.activeElement === node));
  assert.ok(await page.locator('#logen-export-button').isEnabled());
  assert.equal(await page.locator('#bundle-count').textContent(), '1');
  await page.setViewportSize({ width: 390, height: 820 });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  status = null;
  await advance();
  await page.locator('#cancellation-alert-error').waitFor();
  assert.match(await warning.innerText(), /가상 수취인/);
  assert.ok(await warning.evaluate(node => node.scrollWidth <= node.clientWidth));
  status = { version: '3', failedChannels: [], alerts: [] };
  await advance();
  await warning.waitFor({ state: 'hidden' });
  assert.equal(await stock.inputValue(), '17');
  assert.ok(await stock.isVisible());
  assert.ok(calls.every(([method]) => method === 'GET'));
  assert.equal(calls.filter(([, url]) => url === '/api/shipping/board').length, 1);
});

test('당일 송장이 연결되어도 재고를 편집하고 출고 완료 때만 카드가 회색으로 바뀐다', {
  skip: browserModule ? false : 'SYSTEM0_TEST_BROWSER_MODULE에 Playwright 모듈 경로를 지정하면 실행합니다.',
}, async t => {
  const { baseUrl, boxes: [box], read, registered } = await prepare(t, 1);
  const boardPath = `/api/shipping/board?date=${days.d2}`;
  const { chromium } = await import(browserModule);
  const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1080, height: 960 } });
  await page.clock.setFixedTime(new Date());
  await page.goto(baseUrl + `/shipping-board.html?date=${days.d2}`);
  const card = page.locator('#registered-groups .shipment-card');
  await card.locator('summary').click();
  const color = () => card.evaluate(node => getComputedStyle(node).backgroundColor);
  const rose = await color();
  assert.equal(rose, 'rgb(250, 234, 240)');
  const stock = card.locator('form').filter({ hasText: '기존 재고' });
  await stock.getByRole('button', { name: '재고 저장' }).waitFor();

  await read(invoicePath + '/import', multipart({ sourceDate: days.d2, deliveryCompanyCode: 'KGB' },
    [['courierFiles', labelsFor([box])]]), 201);
  await page.locator('#refresh-button').click();
  const detail = card.locator('.dispatch-detail');
  await detail.getByText('송장 연결', { exact: true }).waitFor();
  assert.equal(await color(), rose);
  assert.ok(await page.locator('#logen-export-button').isVisible(), '당일 송장 연결 후에도 재다운로드할 수 있어야 합니다.');
  assert.equal(await card.locator('.bundle-number strong').textContent(), '1');
  assert.equal(await page.locator('#bundle-count').textContent(), '1');
  assert.ok(await detail.getByText(box.trackingNumber, { exact: true }).isVisible());
  assert.ok(await card.getByRole('button', { name: '추가 생산 저장' }).isVisible());
  await stock.getByRole('spinbutton', { name: '기존 재고' }).fill('1');
  const stored = page.waitForResponse(response => response.url().endsWith('/api/shipping/ready-stock') && response.request().method() === 'PUT');
  await stock.getByRole('button', { name: '재고 저장', exact: true }).click();
  assert.equal((await stored).status(), 200);
  await card.getByText('포장할 개수', { exact: true }).waitFor();
  assert.equal(await card.locator('.bundle-number strong').textContent(), '0');
  assert.equal(await color(), rose);
  const active = (await read(boardPath)).fulfillment.groups[0];
  assert.deepEqual([active.boxCount, active.readyStock, active.packingBoxCount], [1, 1, 0]);

  registered.set(box.productOrderId, box.trackingNumber);
  await detail.getByRole('button', { name: '판매채널 등록 확인', exact: true }).click();
  await card.getByText('판매채널 송장 등록 완료', { exact: true }).waitFor();
  assert.equal(await color(), 'rgb(240, 240, 239)');
  assert.equal(await page.locator('#logen-export-button').isVisible(), false);
  assert.equal(await page.locator('#bundle-count').textContent(), '0');
  assert.equal(await stock.count(), 0);
  assert.deepEqual((await read(boardPath)).fulfillment.boxes.map(box => Boolean(box.completedAt)), [true]);
});

test('쿠팡 이월 상자는 가려진 주소를 확인하고 송장과 등록 완료를 함께 저장한다', {
  skip: browserModule ? false : 'SYSTEM0_TEST_BROWSER_MODULE에 Playwright 모듈 경로를 지정하면 실행합니다.',
}, async t => {
  const { baseUrl, boxes: [naver], bot, read, reads } = await prepare(t, 1);
  const fullAddress = '서울 가상구 가상동 31 101호';
  const coupangFile = workbook('가상 쿠팡 주문.xlsx', [
    ['주문번호', '묶음배송번호', '옵션ID', '등록상품명', '구매수(수량)', '수취인이름', '수취인주소', '우편번호',
      '수취인전화번호', '운송장번호', '출고일(발송일)'],
    ['19104535100001', '100001', '200001', '가상 쿠팡 상품', 1, destination.name, fullAddress, destination.zipCode, destination.tel1, '', ''],
  ]);
  await read('/api/order-intake/coupang', multipart({ workDate: days.d2 }, [['file', coupangFile]]));
  const packing = await read('/api/order-intake/packing');
  const order = packing.orders.find(item => item.provider === 'coupang');
  const { dispatchBoxes: [box] } = await read('/api/order-intake/dispatch', json('POST', {
    expectedVersion: packing.version, boxIds: [], orderItemIds: [order.id],
  }));
  const coupang = { ...box, trackingNumber: '45689500901', courierAddress: '서울 가상구 가상로 **** (가상아파트)' };
  await read(invoicePath + '/import', multipart({ sourceDate: days.d2, deliveryCompanyCode: 'KGB' },
    [['courierFiles', labelsFor([naver, coupang])]]), 201);
  t.mock.timers.setTime(dateAt(days.d, '00:30:00'));
  const completionRoute = '/api/dispatch-completion';
  const pending = (await read(`${completionRoute}?date=${days.d2}`)).boxes.find(entry => entry.id === box.id);
  assert.equal(pending.canConfirmAddress, true);
  assert.equal(pending.tracking.number, undefined);
  assert.equal(pending.tracking.addressReview.number, coupang.trackingNumber);
  await read(completionRoute, json('PATCH', { boxIds: [box.id], completed: true }), 409);
  await read(completionRoute, json('PATCH', { boxIds: [box.id], completed: true, addressReviewKey: '0'.repeat(64) }), 409);
  assert.ok((await read(targetPath)).dispatchBoxes.some(entry => entry.id === box.id && entry.canConfirmAddress));
  await bot('전체 등록 대기에서 쿠팡 상자의 송장 후보를 확인해줘.', [boxesTool(null), result => {
    const row = result.boxes.find(entry => entry.id === box.id);
    assert.equal(row.canConfirmAddress, true);
    assert.equal(row.tracking.addressReview.number, coupang.trackingNumber);
    assert.equal(row.tracking.addressReview.dispatchAddress, undefined);
    return '쿠팡 상자의 배송지 확인이 필요합니다.';
  }]);

  const { chromium } = await import(browserModule);
  const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1080, height: 960 } });
  await page.clock.setFixedTime(new Date());
  await page.goto(baseUrl + '/');
  await page.locator('#dispatch-pending-list').click();
  const queueSize = count => page.locator('#pending-count').filter({ hasText: `${count}상자` }).waitFor();
  await queueSize(2);
  await page.getByLabel('출고 등록 시작일').fill(days.d1);
  await page.locator('#intake-search button[type=submit]').click();
  await queueSize(0);
  await page.locator('#reset-search').click();
  await queueSize(2);
  await page.getByLabel('수취인 또는 상품명').fill('쿠팡 상품');
  await page.locator('#intake-search button[type=submit]').click();
  await queueSize(1);
  const reviewRow = page.getByRole('row').filter({ hasText: coupang.trackingNumber });
  let dismissed;
  page.once('dialog', dialog => { dismissed = dialog.message(); return dialog.dismiss(); });
  await reviewRow.getByRole('button', { name: /배송지·등록 확인/ }).click();
  assert.ok(dismissed.includes(fullAddress) && dismissed.includes(coupang.courierAddress));
  await page.locator('#collected-order-list').click();
  await page.locator('#dispatch-pending-list').click();
  await queueSize(2);
  await reviewRow.waitFor();

  await page.goto(baseUrl + `/shipping-board.html?date=${days.d}`);
  const dispatchNumber = page.getByText(`출고 상자 ${coupang.dispatchNumber}`, { exact: true });
  const card = page.locator('#registered-groups .shipment-card').filter({ has: dispatchNumber });
  await card.locator('summary').click();
  const row = card.getByRole('row').filter({ has: dispatchNumber });
  const detail = row.locator('.dispatch-detail').filter({ hasText: coupang.trackingNumber });
  await detail.getByText('배송지 확인 필요', { exact: true }).waitFor();
  assert.equal(await page.locator('#bundle-count').textContent(), '2');
  await page.setViewportSize({ width: 390, height: 960 });
  assert.ok(await card.locator('.shipment-details').evaluate(details => details.scrollWidth <= details.clientWidth));
  const lookupCount = reads.length;
  let prompt;
  page.once('dialog', dialog => { prompt = dialog.message(); return dialog.accept(); });
  const saved = page.waitForResponse(response => response.url().endsWith('/api/dispatch-completion')
    && response.request().method() === 'PATCH');
  await detail.getByRole('button', { name: '배송지·등록 확인', exact: true }).click();
  const response = await saved;
  assert.equal(response.status(), 200);
  assert.deepEqual(response.request().postDataJSON(), { boxIds: [coupang.id], completed: true, addressReviewKey: pending.tracking.addressReview.key });
  assert.ok(prompt.includes(coupang.courierAddress) && prompt.includes(fullAddress));
  assert.equal(reads.length, lookupCount);
  await card.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#bundle-count').textContent(), '1');
  await page.goto(baseUrl + `/shipping-board.html?date=${days.d2}`);
  await card.locator('summary').click();
  await detail.getByText('판매채널 송장 등록 완료', { exact: true }).waitFor();
  assert.match(await card.getAttribute('class'), /\bis-complete\b/);
  assert.equal(await detail.getByRole('button', { name: '배송지·등록 확인', exact: true }).count(), 0);
  const confirmed = (await read(`${completionRoute}?date=${days.d2}`)).boxes.find(entry => entry.id === coupang.id);
  assert.equal(confirmed.completionSource, 'manual');
  assert.equal(confirmed.tracking.number, coupang.trackingNumber);
  assert.ok(!(await read(targetPath)).dispatchBoxes.some(entry => entry.id === box.id));
});

test('완료와 취소로 처리된 출고 상자는 상태별 수량을 표시한다', {
  skip: browserModule ? false : 'SYSTEM0_TEST_BROWSER_MODULE에 Playwright 모듈 경로를 지정하면 실행합니다.',
}, async t => {
  const { baseUrl, read } = await launchScenario(t);
  const board = await read(`/api/shipping/board?date=${days.d2}`);
  const completedAt = new Date(dateAt(days.d2, '02:00:00')).toISOString();
  const completedShipments = Array.from({ length: 15 }, () => ({ completedAt, dispatchDate: days.d2 }));
  const canceled = { dispatchDate: days.d2, dispatchState: 'canceled' };
  const held = { dispatchDate: days.d2, dispatchState: 'hold' };
  const settled = { key: 'settled', name: '처리된 가상 상품', boxCount: 0, totalBoxCount: 16, completedBoxCount: 15,
    canceledBoxCount: 1, shipments: [...completedShipments, canceled] };
  const heldGroup = { ...settled, key: 'held', name: '보류 가상 상품', totalBoxCount: 17, heldBoxCount: 1,
    shipments: [...settled.shipments, held] };
  const { chromium } = await import(browserModule);
  const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/api/shipping/board?**', route => route.fulfill({ json: { ...board,
    fulfillment: { ...board.fulfillment, totalBoxCount: 33, completedBoxCount: 30, canceledBoxCount: 2, heldBoxCount: 1,
      groups: [settled, heldGroup] },
  } }));
  await page.goto(baseUrl + `/shipping-board.html?date=${days.d2}`);

  const cards = page.locator('#registered-groups .shipment-card');
  const settledCard = cards.filter({ has: page.getByRole('heading', { name: settled.name, exact: true }) });
  await settledCard.getByText('취소 1상자', { exact: true }).waitFor();
  assert.match(await settledCard.getAttribute('class'), /\bis-complete\b/);
  assert.equal(await settledCard.locator('.bundle-number strong').textContent(), '15');
  assert.equal(await settledCard.locator('.bundle-number span').textContent(), '출고 완료');
  const heldCard = cards.filter({ has: page.getByRole('heading', { name: heldGroup.name, exact: true }) });
  assert.doesNotMatch(await heldCard.getAttribute('class'), /\bis-complete\b/);
  await heldCard.getByText(/보류 1상자/).waitFor();
});

test('미포장 상자와 당일 상자를 한 카드에서 구분하고 완료 수를 중복 표시하지 않는다', {
  skip: browserModule ? false : 'SYSTEM0_TEST_BROWSER_MODULE에 Playwright 모듈 경로를 지정하면 실행합니다.',
}, async t => {
  const { baseUrl, read } = await launchScenario(t);
  const board = await read(`/api/shipping/board?date=${days.d}`);
  const today = { recipient: '가상 당일 수취인', phone: '010-0000-0001', neighborhood: '서울시 가상구',
    channels: ['쿠팡'], items: [{ provider: 'coupang' }], dispatchState: 'ready',
    dispatchNumber: '20261205-001', dispatchDate: days.d, canRevertDispatch: true };
  const unpacked = { ...today, recipient: '가상 이월 수취인', channels: ['네이버'], dispatchNumber: '20261204-008', dispatchDate: days.d1,
    canRevertDispatch: false, carriedOver: true, invoiceUnpacked: true, completedAt: new Date(dateAt(days.d, '02:00:00')).toISOString() };
  const shipments = [unpacked, today];
  const totals = { boxCount: 2, totalBoxCount: 2, carriedOverBoxCount: 1, completedBoxCount: 1, invoiceUnpackedBoxCount: 1 };
  const group = { ...totals, key: 'mixed-packing', name: '가상 쿠션', readyStock: null, additionalProduction: null, shipments };
  const { chromium } = await import(browserModule);
  const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1080, height: 900 } });
  await page.route('**/api/shipping/board?**', route => route.fulfill({ json: {
    ...board, fulfillment: { ...board.fulfillment, ...totals, boxes: shipments, groups: [group] },
  } }));
  await page.goto(baseUrl + `/shipping-board.html?date=${days.d}`);
  await page.getByRole('heading', { name: group.name, exact: true }).click();

  const card = page.locator('#registered-groups .shipment-card');
  const carriedRow = card.getByRole('row').filter({ hasText: unpacked.recipient });
  const todayRow = card.getByRole('row').filter({ hasText: today.recipient });
  const summary = '송장 입력 · 미포장 1상자';
  assert.equal(await card.locator('.item-status').textContent(), summary);
  assert.ok((await page.locator('#registered-count').textContent()).endsWith(summary));
  assert.equal(await card.locator('.bundle-number strong').textContent(), '2');
  const status = carriedRow.getByRole('cell', { name: /송장 입력 · 미포장/ });
  assert.ok(await status.getByText('판매채널 송장 등록 완료', { exact: true }).isVisible());
  assert.ok(await carriedRow.getByText('미출고분', { exact: true }).isVisible());
  assert.equal(await todayRow.locator('.dispatch-badge').count(), 0);
  const rowStyle = row => row.locator('td').first().evaluate(cell => {
    const style = getComputedStyle(cell);
    return [style.backgroundColor, style.borderTopWidth];
  });
  assert.deepEqual(await rowStyle(carriedRow), await rowStyle(todayRow));
  assert.equal(await carriedRow.locator('td').first().evaluate(cell => getComputedStyle(cell).borderBottomWidth), '1px');
  for (const width of [1080, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.ok(await todayRow.getByRole('button', { name: '출고 등록 되돌리기' }).isVisible());
    assert.ok(await carriedRow.getByText(unpacked.phone, { exact: true }).isVisible());
    assert.ok(await carriedRow.getByText(/서울시 가상구/).filter({ visible: true }).isVisible());
    assert.ok(await card.locator('.shipment-details').evaluate(details => details.scrollWidth <= details.clientWidth));
  }
});
