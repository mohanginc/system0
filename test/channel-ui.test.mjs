import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../server.mjs';
import { destination, launchScenario, naverOrder, workbook, workbookRows } from './fixtures/dispatch-carryover.mjs';
import { store, labels, date } from './fixtures/channel-coupang.mjs';
import { encryptedTestDatabase } from './fixtures/encrypted-test-db.mjs';
import { setupCode } from './fixtures/staff-request.mjs';

const browserModule = process.env.SYSTEM0_TEST_BROWSER_MODULE;
const accounts = [
  { id: 'naver:default', provider: 'naver', label: '네이버', canConfirm: true, canDispatch: true },
  { id: 'coupang:default', provider: 'coupang', label: '쿠팡', canConfirm: true, canDispatch: true },
];
const browserOnly = { skip: browserModule ? false : 'SYSTEM0_TEST_BROWSER_MODULE에 Playwright 경로를 지정하세요.' };
async function browserPage(t) {
  const { chromium } = await import(browserModule);
  const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  return page;
}
async function fixture(t) {
  const { baseUrl } = await launchScenario(t);
  const page = await browserPage(t);
  await page.route('**/api/sales-channels', route => route.fulfill({ json: { accounts } }));
  return { page, baseUrl };
}

test('수집·발주확인 결과를 판매처별로 구분하고 실패한 판매처만 재시도한다', browserOnly, async t => {
  const { page, baseUrl } = await fixture(t);
  const requests = [];
  await page.route('**/api/order-intake/collections', route => {
    const body = route.request().postDataJSON();
    requests.push(body);
    const results = body.accountIds.map(accountId => accountId === accounts[1].id && requests.length === 1
      ? { accountId, error: '연결 실패', notice: '조회 기간 밖 발주 대기 1건' }
      : { accountId, collected: 2, newCount: 1, updatedCount: 1, confirmed: 1 });
    return route.fulfill({ json: { results } });
  });
  await page.goto(baseUrl + '/order-intake.html');
  await page.locator('#collection-range').selectOption('30');
  await page.locator('#collect-button').click();
  const panel = page.locator('#collection-results');
  await panel.locator('button').waitFor();
  assert.match(await panel.innerText(), /네이버[\s\S]*신규 1건[\s\S]*쿠팡[\s\S]*연결 실패/);
  assert.match(await panel.innerText(), /조회 기간 밖 발주 대기 1건/);
  await panel.locator('button').click();
  await panel.locator('button').waitFor({ state: 'hidden' });
  assert.equal(await panel.locator('strong').count(), 2);
  assert.deepEqual(requests.map(req => [req.accountIds, req.lookbackDays, req.confirm]),
    [[accounts.map(account => account.id), 30, true], [[accounts[1].id], 30, true]]);
  await page.locator('#collection-account').selectOption(accounts[0].id);
  await page.locator('#collect-only').click();
  await page.locator('#collect-only:enabled').waitFor();
  assert.equal(requests[2].confirm, false);
  assert.deepEqual(requests[2].accountIds, [accounts[0].id]);
  assert.equal(new Set(requests.map(req => req.requestId)).size, 3);
  await page.setViewportSize({ width: 390, height: 800 });
  assert.equal(await page.locator('.intake-heading').evaluate(node => node.scrollWidth <= node.clientWidth), true);
});

test('송장 처리 첫 화면은 이월 조회가 끝날 때까지 로딩을 표시하고 조회 실패 시 오류를 보여준다', browserOnly, async t => {
  const { page, baseUrl } = await fixture(t);
  const response = Promise.withResolvers();
  await page.route('**/api/invoice-groups', async route => route.fulfill(await response.promise));
  const pending = page.waitForRequest('**/api/invoice-groups');
  await page.goto(baseUrl + '/invoices.html');
  await pending;
  const loading = page.locator('#invoice-loading');
  assert.ok(await loading.isVisible());
  assert.ok(await loading.evaluate(node => node.getAnimations({ subtree: true }).length > 0));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await loading.evaluate(node => node.getAnimations({ subtree: true }).length), 0);
  response.resolve({ status: 503, json: { error: '이월 조회 실패' } });
  await loading.waitFor({ state: 'hidden' });
  assert.match(await page.locator('#history-message').innerText(), /이월 조회 실패/);
  assert.ok(await page.locator('#history-reload').isEnabled());
});

test('긴 송장 목록에서 틀 고정 후 재출력 송장을 선택하고 같은 자리에서 저장한다', browserOnly, async t => {
  const { page, baseUrl } = await fixture(t);
  const createdAt = '2026-12-14T03:00:00Z', reprinted = '45688001999';
  const items = Array.from({ length: 35 }, (_, index) => ({
    id: index + 1, productOrderId: String(9000 + index), trackingNumber: String(45688001000 + index),
    decision: 'include', canExport: true, sourceRows: [], issues: [], registrationPrecheck: 'pending',
  }));
  const orders = items.map(item => ({
    sourceType: 'registered_dispatch', source: { batchCreatedAt: createdAt, dispatchBoxId: item.id },
    recipient: '가상고객' + item.id, channels: ['naver'], itemIds: [item.id], productOrderIds: [item.productOrderId],
    cleanedName: '가상 상품', trackingNumbers: [item.trackingNumber], state: 'ready',
  }));
  const review = { key: 'box-18', kind: 'reprint_reference', itemIds: [18], needsSelection: true, replaceEligible: true,
    candidates: [{ role: 'original', trackingNumber: items[17].trackingNumber, selectable: true, referenceOnly: true },
      { role: 'reprint', trackingNumber: reprinted, selectable: true }] };
  const view = { run: { id: 9, createdAt, matchingVersion: 'mock', targetSource: 'collected_orders' },
    orders, items, issues: [], summary: { total: items.length }, viewVersion: 'initial',
    trackingReview: { groups: [review], pendingCount: 1 }, fileActions: { create: true, pendingCount: items.length } };
  const saved = [];
  await page.route('**/api/invoices/9', route => route.fulfill({ json: view }));
  await page.route('**/api/invoices/9/additional-files', route => route.fulfill({ json: { files: [] } }));
  await page.route('**/api/invoice-groups/9?includeCarryover=true', route => route.fulfill({ json: { id: 9, units: items.map(item => ({
    id: String(item.id), accountId: accounts[0].id, label: accounts[0].label, provider: 'naver', invoiceItemId: item.id,
    boxIds: [item.id], trackingNumber: item.trackingNumber, state: 'unregistered', eligible: true,
  })) } }));
  await page.route('**/api/invoices/9/tracking', route => {
    saved.push(route.request().postDataJSON());
    items[17].trackingNumber = reprinted;
    orders[17].trackingNumbers = [reprinted];
    return route.fulfill({ json: { ...view, viewVersion: 'saved', trackingReview: { groups: [], pendingCount: 0 } } });
  });
  await page.goto(baseUrl + '/invoices.html?run=9');
  await page.locator('#run-section[aria-busy="false"]').waitFor();
  assert.ok(await page.locator('#invoice-loading').isHidden());
  const freeze = page.locator('#invoice-freeze'), save = page.locator('#save-button');
  assert.ok(await freeze.isChecked());
  assert.ok(await save.isDisabled());
  const choice = page.getByLabel('가상고객18 적용 송장');
  await choice.evaluate(node => node.scrollIntoView({ block: 'center', inline: 'center' }));
  await choice.selectOption(items[17].trackingNumber);
  await save.click();
  assert.match(await page.locator('#review-error').innerText(), /원송장/);
  assert.equal(saved.length, 0);
  await choice.selectOption(reprinted);
  assert.equal(await page.locator('#review-error').innerText(), '');
  assert.ok(await save.isEnabled());
  assert.ok(await page.locator('#check-button').isDisabled());
  const table = page.locator('.result-section .invoice-table-wrap');
  await table.evaluate(node => { node.scrollLeft = node.scrollWidth; });
  assert.ok(await table.evaluate(node => node.scrollLeft > 0));
  for (const selector of ['#run-title', '#save-button', '.result-section thead']) {
    const rect = await page.locator(selector).boundingBox();
    assert.ok(rect && rect.y >= 0 && rect.y + rect.height < 450, selector);
  }
  assert.ok(await save.evaluate(node => {
    const r = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }));
  await save.click();
  await page.locator('#check-button:enabled').waitFor();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].choices[0].trackingNumber, reprinted);
  assert.ok(await save.isDisabled());
  assert.ok(await page.locator('#export-select-all').isChecked());
  const check = await page.locator('#registration-section').boundingBox();
  const channels = await page.locator('#channel-dispatch').boundingBox();
  const extras = await page.locator('.export-actions').boundingBox();
  assert.ok(channels.y >= check.y + check.height);
  assert.ok(extras.y >= channels.y + channels.height);
  assert.ok(await page.locator('.invoice-export').evaluateAll(rows => rows.length === 2 && rows.every(row => {
    const area = row.getBoundingClientRect(), label = row.querySelector('strong').getBoundingClientRect();
    const count = row.querySelector('.registration-count').getBoundingClientRect();
    return label.left > area.left + area.width / 4 && count.left - label.right < 100;
  })));
  await freeze.uncheck();
  await page.reload();
  await page.locator('#run-section[aria-busy="false"]').waitFor();
  assert.equal(await freeze.isChecked(), false);
  await page.setViewportSize({ width: 390, height: 844 });
  await freeze.check();
  await choice.evaluate(node => node.scrollIntoView({ block: 'center', inline: 'center' }));
  await choice.selectOption(reprinted);
  assert.ok(await save.isEnabled());
  assert.ok(await save.evaluate(node => {
    const r = node.getBoundingClientRect();
    return r.top >= 0 && r.bottom < 160 && r.right <= innerWidth;
  }));
  assert.equal(await page.locator('.invoice-export').evaluateAll(rows => rows.every(row => {
    const label = row.querySelector('strong').getBoundingClientRect();
    const count = row.querySelector('.registration-count').getBoundingClientRect();
    return count.left - label.right < 50 && row.scrollWidth <= row.clientWidth;
  })), true);
});

test('혼합 송장 선택·등록 승인·미확정 재조회·실패 건 재선택을 한 화면에서 처리한다', browserOnly, async t => {
  const { page, baseUrl } = await fixture(t);
  await page.addInitScript(() => localStorage.setItem('system0.theme', 'dark'));
  const date = '2026-12-14T03:00:00Z';
  const units = [0, 1, 2].map(i => {
    const account = accounts[i ? 1 : 0];
    return { id: 'unit-' + i, accountId: account.id, provider: account.provider, label: account.label, boxIds: [i + 1],
      recipient: '가상고객' + i, invoiceItemId: i ? null : 11, registeredAt: date, productName: '가상 상품', productOrderId: '90' + i,
      quantity: 1, trackingNumber: '4568800000' + i, state: 'unchecked', eligible: false };
  });
  const group = { id: 8, version: 'v1', units }, calls = [];
  await page.route('**/api/invoices/8/check', route => {
    calls.push({ action: 'duplicate-naver-check' });
    return route.abort();
  });
  await page.route('**/api/invoices/8', route => {
    const [naver] = units;
    const [order, ...knownDispatchOrders] = units.map(unit => ({
      sourceType: 'registered_dispatch', source: { batchCreatedAt: date, dispatchBoxId: unit.boxIds[0] },
      recipient: unit.recipient, channels: [unit.provider], itemIds: unit.invoiceItemId ? [unit.invoiceItemId] : [],
      productOrderIds: [unit.productOrderId], cleanedName: unit.productName, trackingNumbers: [unit.trackingNumber], state: 'ready',
    }));
    return route.fulfill({ json: {
      run: { id: 8, createdAt: date, matchingVersion: 'mock', targetSource: 'collected_orders' },
      summary: { total: 1 }, orders: [order], knownDispatchOrders, issues: [],
      fileActions: { create: naver.eligible, pendingCount: Number(naver.eligible) },
      items: [{ id: 11, productOrderId: naver.productOrderId, decision: 'include', trackingNumber: naver.trackingNumber,
        canExport: naver.eligible, sourceRows: [], issues: [], registrationPrecheck: naver.eligible ? 'pending' : 'unchecked' }],
    } });
  });
  await page.route('**/api/invoices/8/additional-files', route => route.fulfill({ json: { files: [] } }));
  await page.route('**/api/invoice-groups/8?includeCarryover=true', route => route.fulfill({ json: group }));
  await page.route('**/api/invoice-groups/8/*', route => {
    const action = route.request().url().split('/').at(-1), body = route.request().postDataJSON();
    calls.push({ action, body });
    if (action === 'check') {
      units.forEach(unit => Object.assign(unit, { state: 'unregistered', eligible: true,
        ...(unit.provider === 'coupang' ? { excelEligible: true } : {}) }));
      group.version = 'v2';
      return route.fulfill({ json: group });
    }
    if (action === 'dispatch-preview') return route.fulfill({ json: {
      approvalId: 'approved-' + calls.length, expiresAt: date, summary: [{ label: '쿠팡', orders: 2, units: 2, boxes: 2, unpacked: 1 }], excluded: [],
    } });
    units[1].state = 'pending';
    units[1].excelEligible = false;
    units[1].eligible = false;
    group.lastSubmission = { id: 30, results: [{ unitId: units[1].id, state: 'pending' },
      { unitId: units[2].id, state: 'failed', reason: '주문 잔량 확인 필요' }] };
    group.pendingSubmissions = [{ id: 29 }, group.lastSubmission];
    return route.fulfill({ json: group.lastSubmission });
  });
  await page.route('**/api/dispatch-submissions/29/reconcile', route => {
    calls.push({ action: 'previous' });
    group.pendingSubmissions = group.pendingSubmissions.filter(entry => entry.id !== 29);
    return route.fulfill({ json: { id: 29, status: 'completed' } });
  });
  await page.route('**/api/dispatch-submissions/30/reconcile', route => {
    calls.push({ action: 'reconcile' });
    group.pendingSubmissions = group.pendingSubmissions.filter(entry => entry.id !== 30);
    units[1].state = group.lastSubmission.results[0].state = 'registered';
    return route.fulfill({ json: group.lastSubmission });
  });
  await page.goto(baseUrl + '/invoices.html?run=8');
  const checked = page.locator('#item-rows input:checked');
  await page.locator('#channel-dispatch').waitFor();
  const rows = page.locator('#registration-rows .invoice-export');
  const naver = rows.filter({ hasText: '네이버' }), coupang = rows.filter({ hasText: '쿠팡' });
  assert.equal(await rows.count(), 2);
  assert.equal(await page.locator('#channel-dispatch select').count(), 0);
  assert.equal(await rows.locator('button:disabled').count(), 4);
  assert.deepEqual(calls, []);
  await page.locator('#check-button').click();
  await checked.nth(2).waitFor();
  await page.locator('#run-section[aria-busy="false"]').waitFor();
  assert.equal(await rows.locator('button:enabled').count(), 4);
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  assert.deepEqual(await naver.locator('button').allInnerTexts(), ['네이버 송장 등록(API)', '네이버 등록용 엑셀']);
  assert.deepEqual(await coupang.locator('button').allInnerTexts(), ['쿠팡 송장 등록(API)', '쿠팡 등록용 엑셀']);
  assert.deepEqual(await rows.locator('.registration-count').allInnerTexts(), ['1건 선택', '2건 선택']);
  for (const row of [naver, coupang]) {
    assert.equal(await row.locator('button').evaluateAll(nodes => new Set(nodes.map(n => n.getBoundingClientRect().top)).size), 1);
  }
  const firstCoupang = page.locator('#item-rows tr').filter({ hasText: '가상고객1' }).locator('input.invoice-export-check');
  await firstCoupang.uncheck();
  assert.deepEqual(await rows.locator('.registration-count').allInnerTexts(), ['1건 선택', '1건 선택']);
  await firstCoupang.check();
  assert.deepEqual(await rows.locator('.registration-count').allInnerTexts(), ['1건 선택', '2건 선택']);
  assert.deepEqual(calls.map(c => c.action), ['check']);
  await page.locator('#search').fill('쿠팡');
  assert.equal(await checked.count(), 2);
  assert.equal(await naver.locator('button:disabled').count(), 2);
  assert.match(await page.locator('#dispatch-visibility').innerText(), /1건/);
  await coupang.locator('.dispatch-preview').click();
  await page.locator('#dispatch-dialog').waitFor();
  assert.deepEqual(calls[1].body, { version: 'v2', unitIds: ['unit-1', 'unit-2'] });
  assert.match(await page.locator('#dispatch-scope').innerText(), /미포장 1상자/);
  assert.doesNotMatch(await page.locator('#dispatch-scope').innerText(), /가상고객0/);
  await page.locator('#dispatch-cancel').click();
  assert.deepEqual(calls.map(c => c.action), ['check', 'dispatch-preview']);
  await page.locator('#search').fill('');
  assert.equal(await checked.count(), 3);
  await page.setViewportSize({ width: 390, height: 800 });
  assert.equal(await rows.evaluateAll(list => list.every(node => node.scrollWidth <= node.clientWidth)), true);
  await coupang.locator('.dispatch-preview').click();
  await page.locator('#dispatch-dialog').waitFor();
  assert.deepEqual(calls[2].body.unitIds, ['unit-1', 'unit-2']);
  assert.equal(await page.locator('#dispatch-dialog').evaluate(node => node.scrollWidth <= node.clientWidth), true);
  await page.locator('#dispatch-submit').click();
  await page.locator('#dispatch-reconcile').waitFor();
  assert.equal(calls[3].body.approvalId, 'approved-3');
  assert.equal(calls[3].body.confirmed, true);
  assert.match(await page.locator('#item-rows').innerText(), /주문 잔량 확인 필요/);
  await page.reload();
  await page.locator('#dispatch-reconcile').waitFor();
  assert.match(await page.locator('#channel-result-note').innerText(), /이전 작업 1건/);
  await page.locator('#dispatch-reconcile').click();
  await page.locator('#dispatch-reconcile').waitFor({ state: 'hidden' });
  await page.locator('#dispatch-retry').click();
  assert.equal(await naver.locator('button:disabled').count(), 2);
  assert.equal(await coupang.locator('.dispatch-preview').isEnabled(), true);
  assert.equal(await checked.count(), 1);
  assert.match(await page.locator('#item-rows tr:has(input:checked)').innerText(), /가상고객2/);
  assert.equal(await page.locator('#search').inputValue(), '');
  assert.deepEqual(calls.map(c => c.action), ['check', 'dispatch-preview', 'dispatch-preview', 'dispatch', 'previous', 'reconcile']);
  await page.route('**/api/invoice-groups/8/check', route => route.fulfill({ status: 503, json: { error: '가상 조회 실패' } }));
  await page.locator('#check-button').click();
  await page.locator('#check-button:enabled').waitFor();
  assert.equal(await checked.count(), 0);
  assert.deepEqual(await rows.locator('.registration-count').allInnerTexts(), ['0건 선택', '0건 선택']);
  assert.equal(await rows.locator('button:enabled').count(), 0);
});

async function channelPage(t, naver, integratedNaver = false) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T14:55:00Z') });
  const { client, acknowledged, sent, sheets } = store();
  const token = setupCode();
  const storage = process.env.SYSTEM0_TEST_ENCRYPTED === '1' ? encryptedTestDatabase() : { databasePath: ':memory:' };
  const channelAccounts = [{ ...accounts[1], store: 'default', client }];
  if (integratedNaver) channelAccounts.push({ ...accounts[0], store: 'default', client: naver });
  const app = createApp({ ...storage, adminSetupToken: token, publicOrigin: '', naver, apiKey: '', client: null, discordConfig: null,
    channelAccounts });
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    app.locals.db.close();
    storage.dispose?.();
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const page = await browserPage(t);
  await page.clock.setFixedTime(new Date());
  const post = async (path, data) => {
    const result = await page.request.post(baseUrl + path, { data, headers: { origin: baseUrl } });
    assert.ok(result.ok(), path + ' ' + result.status());
    return result.json();
  };
  const password = setupCode();
  await page.goto(baseUrl + '/setup');
  await page.locator('#name').fill('가상 관리자');
  await page.locator('#username').fill('owner');
  await page.locator('#password').fill(password);
  await page.locator('#confirm-password').fill(password);
  await page.locator('#token').fill(token);
  await page.locator('#submit').click();
  await page.waitForURL(baseUrl + '/');
  await page.goto(baseUrl + '/order-intake.html');
  assert.equal(new URL(page.url()).pathname, '/order-intake.html');
  const channel = page.locator('#collection-account');
  await channel.waitFor();
  return { page, baseUrl, post, sent, sheets, channel, acknowledged };
}

async function collectedCoupang(t, naver = {}) {
  const { page, baseUrl, post, sent, sheets, channel, acknowledged } = await channelPage(t, naver);
  assert.equal(await channel.inputValue(), 'legacy-naver');
  assert.equal(await page.locator('#collect-button').textContent(), '네이버 수집·발주확인');
  assert.equal(await page.locator('#collect-only').isVisible(), false);
  await page.locator('#collection-range').selectOption('90');
  const collectUrl = '**/api/order-intake/collect';
  const naverCalls = [];
  await page.route(collectUrl, route => {
    naverCalls.push(route.request().postDataJSON());
    return route.fulfill({ json: { collection: { added: 0, updated: 0, unchanged: 0, unverified: 0 } } });
  });
  await page.locator('#collect-button').click();
  await page.locator('#collect-button:enabled').waitFor();
  assert.deepEqual(naverCalls, [{ lookbackDays: 90 }]);
  assert.deepEqual(acknowledged, []);
  await channel.selectOption(accounts[1].id);
  assert.equal(await page.locator('#collection-range').inputValue(), '7');
  assert.equal(await page.locator('#collection-range option:enabled').count(), 2);
  await page.locator('#collect-button').click();
  await page.locator('#collection-results').waitFor();
  assert.match(await page.locator('#collection-results').innerText(), /발주확인 2건/);
  assert.deepEqual(acknowledged.sort(), [1001, 1002]);
  return { page, baseUrl, post, sent, sheets };
}

test('쿠팡 배송지 변경은 직원 수정값과 대조하고 적용 후 보류 해제와 저장을 직접 한다', browserOnly, async t => {
  const { page, sheets } = await collectedCoupang(t);
  const row = page.locator('#intake-rows tr').filter({ hasText: '가상 고객 1' });
  const edit = row.getByRole('button', { name: /배송 정보/ });
  const compare = page.locator('#delivery-channel'), hold = page.locator('#delivery-hold');
  const dialog = page.locator('#order-delivery');
  const available = page.locator('#dispatch-available');
  await edit.click();
  assert.equal(await compare.isVisible(), false);
  await page.locator('#delivery-detailed-address').fill('201호');
  await page.locator('#save-delivery').click();
  await dialog.waitFor({ state: 'hidden' });
  Object.assign(sheets[0].receiver, { safeNumber: '0502-5555-0001', addr1: '서울 강남구 변경로 200', addr2: '301호' });
  await page.locator('#collect-only').click();
  await row.getByText(/직원 수정 배송지/).waitFor();
  assert.match(await available.innerText(), /등록 가능 1상자/);
  const writes = [];
  page.on('request', req => { if (req.method() === 'PATCH') writes.push(req.postDataJSON()); });
  await edit.click();
  await compare.waitFor();
  assert.match(await compare.innerText(), /0502-5555-0001[\s\S]*변경로 200 301호/);
  assert.equal(await page.locator('#delivery-detailed-address').inputValue(), '201호');
  assert.equal(await page.locator('#delivery-base-address').inputValue(), '서울 강남구 가상로 100');
  await page.setViewportSize({ width: 390, height: 800 });
  assert.equal(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth), true);
  await page.getByRole('button', { name: '쿠팡 배송지 적용' }).click();
  assert.equal(await page.locator('#delivery-phone').inputValue(), '0502-5555-0001');
  assert.equal(await page.locator('#delivery-detailed-address').inputValue(), '301호');
  assert.equal(await hold.isChecked(), true);
  await hold.uncheck();
  assert.deepEqual(writes, []);
  await page.locator('#save-delivery').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].dispatchHeld, false);
  assert.match(await available.innerText(), /등록 가능 2상자/);
  assert.match(await row.innerText(), /변경로 200 301호/);
  await edit.click();
  assert.equal(await compare.isVisible(), false);
  assert.equal(await hold.isChecked(), false);
  await page.locator('#close-delivery').click();
  sheets[1].orderItems[0].holdCountForCancel = 1;
  await page.locator('#collect-only').click();
  await page.locator('#intake-rows').getByText(/취소·환불 대기.*WING.*수집만/).waitFor();
  assert.match(await available.innerText(), /등록 가능 1상자/);
});

test('쿠팡만 연동한 혼합 작업에서 네이버 이월도 확인하고 네이버 미등록 건만 엑셀로 받는다', browserOnly, async t => {
  const order = naverOrder(1, { date }), reads = [];
  const { page, post, baseUrl } = await collectedCoupang(t, {
    async listNewOrders() { return { orders: [order] }; },
    async queryProductOrders(ids) {
      reads.push(ids);
      return [{ ...order, placeOrderStatus: 'OK', remainQuantity: 1, trackingNumber: '', deliveryCompanyCode: '',
        recipient: destination.name, phone: destination.tel1, address: destination.baseAddress, detailAddress: destination.detailedAddress }];
    },
  });
  await post('/api/order-intake/collect', {});
  const plan = await (await page.request.get(baseUrl + '/api/order-intake/packing')).json();
  await post('/api/order-intake/dispatch', { expectedVersion: plan.version, boxIds: [], orderItemIds: plan.orders.map(o => o.id) });
  const excel = await page.request.get(baseUrl + '/api/shipping/logen-export?date=' + date);
  const [headers, ...boxes] = workbookRows(await excel.body());
  const naverBox = boxes.find(row => row.includes(destination.name));
  const cp = labels(headers, boxes.filter(row => row !== naverBox)).get('courierFiles');
  const carrier = workbookRows(await cp.arrayBuffer());
  carrier.push(['45680000003', naverBox[headers.indexOf('주문번호')], 1, '', 1, '16:00:00', destination.name, destination.tel1,
    destination.baseAddress + ' ' + destination.detailedAddress]);
  t.mock.timers.setTime(Date.parse('2026-12-28T15:10:00Z'));
  await page.clock.setFixedTime(new Date());
  await page.goto(baseUrl + '/invoices.html?date=2026-12-29');
  assert.equal(await page.locator('#import-form input[type=file]').count(), 1);
  assert.equal(await page.locator('#import-form input[type=password], #import-form select').count(), 0);
  assert.equal(await page.locator('#import-button').isDisabled(), true);
  await page.locator('#courier-files').setInputFiles({ ...workbook('혼합.xlsx', carrier),
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  await page.locator('#import-button').click();
  await page.locator('#channel-dispatch').waitFor();
  const checks = [];
  page.on('request', req => { if (req.url().endsWith('/check')) checks.push([new URL(req.url()).pathname, req.postDataJSON()]); });
  reads.length = 0;
  await page.locator('#check-button').click();
  await page.locator('#check-button:enabled').waitFor();
  assert.equal(checks.filter(([path]) => path.startsWith('/api/invoice-groups/')).length, 1);
  assert.deepEqual(checks.filter(([path]) => path.startsWith('/api/invoices/')).map(([, body]) => body), [{ includeCarryover: true }]);
  assert.deepEqual(reads, [[order.productOrderId]]);
  assert.equal(await page.locator('#total-count').innerText(), '3');
  assert.match(await page.locator('#match-date-summary').innerText(), /네이버 1건.*쿠팡 2건/);
  assert.match(await page.locator('#registration-result').innerText(), /네이버[\s\S]*쿠팡[\s\S]*조회 완료/);
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: '네이버 등록용 엑셀', exact: true }).click();
  const chunks = [];
  for await (const chunk of await (await downloading).createReadStream()) chunks.push(chunk);
  assert.deepEqual(workbookRows(Buffer.concat(chunks)).slice(1).map(row => [row[0], row[3]]), [[order.productOrderId, '45680000003']]);
  await page.locator('#check-button:enabled').waitFor();
  assert.equal(await page.getByRole('button', { name: '쿠팡 등록용 엑셀', exact: true }).innerText(), '쿠팡 등록용 엑셀');
  const cpDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '쿠팡 등록용 엑셀', exact: true }).click();
  const cpChunks = [];
  for await (const chunk of await (await cpDownload).createReadStream()) cpChunks.push(chunk);
  assert.deepEqual(workbookRows(Buffer.concat(cpChunks)).slice(1).map(row => row[4]).sort(), ['45680000001', '45680000002']);
  await page.locator('#check-button:enabled').waitFor();
  assert.equal(await page.locator('#registration-rows .invoice-export').count(), 2);
  assert.equal(checks.length, 2);
  await page.route('**/api/sales-channels', route => route.fulfill({ json: { integratedNaver: true, accounts: [accounts[1]] } }));
  await page.reload();
  await page.locator('#channel-dispatch').waitFor();
  checks.length = reads.length = 0;
  await page.locator('#check-button').click();
  await page.locator('#check-button:enabled').waitFor();
  assert.equal(checks.length, 1);
  assert.match(checks[0][0], /^\/api\/invoice-groups\//);
  assert.deepEqual(reads, []);
});

test('이전 작업의 미등록 주문을 확인하고 선택한 이월·현재 쿠팡 송장만 한 파일로 받는다', browserOnly, async t => {
  const order = naverOrder(1, { date }), naverSent = [], reads = [];
  const { page, baseUrl, post, sent } = await channelPage(t, {
    async listNewOrders() { return { orders: [order] }; },
    async confirmProductOrders(ids) { return { confirmedIds: ids, failed: [], addressChangedIds: [] }; },
    async queryProductOrders(ids) {
      reads.push(...ids);
      return [{ ...order, placeOrderStatus: 'OK', remainQuantity: 1, trackingNumber: '', deliveryCompanyCode: '',
        recipient: destination.name, phone: destination.tel1, address: destination.baseAddress, detailAddress: destination.detailedAddress }];
    },
    async registerInvoices(units) { naverSent.push(...units); },
  }, true);
  await page.locator('#collect-button').click();
  await page.locator('#collection-results').waitFor();
  const plan = await (await page.request.get(baseUrl + '/api/order-intake/packing')).json();
  assert.equal(plan.orders.length, 3);
  await post('/api/order-intake/dispatch', { expectedVersion: plan.version, boxIds: [], orderItemIds: plan.orders.map(o => o.id) });
  const logen = async day => workbookRows(await (await page.request.get(baseUrl + '/api/shipping/logen-export?date=' + day)).body());
  const [headers, ...boxes] = await logen(date);
  const naverBox = boxes.find(row => row.includes(destination.name));
  const first = labels(headers, boxes.filter(row => row.includes('가상 고객 1'))).get('courierFiles');
  const carrier = workbookRows(await first.arrayBuffer());
  carrier.push(['45680000003', naverBox[headers.indexOf('주문번호')], 1, '', 1, '16:00:00', destination.name, destination.tel1,
    destination.baseAddress + ' ' + destination.detailedAddress]);
  async function upload(day, buffer) {
    await page.goto(baseUrl + '/invoices.html?date=' + day);
    await page.locator('#courier-files').setInputFiles({ name: day + '.xlsx', buffer,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    await page.locator('#import-button').click();
    await page.locator('#channel-dispatch').waitFor();
  }
  await upload(date, workbook('혼합.xlsx', carrier).buffer);
  let openCounts = 0;
  page.on('request', req => { if (new URL(req.url()).pathname === '/api/invoice-groups') openCounts++; });
  await page.reload();
  await page.locator('#channel-dispatch').waitFor();
  await page.locator('#run-section[aria-busy="false"]').waitFor();
  assert.equal(openCounts, 0);
  t.mock.timers.setTime(Date.parse('2026-12-28T15:10:00Z'));
  await page.clock.setFixedTime(new Date());
  const tomorrow = '2026-12-29';
  await page.goto(baseUrl + '/invoices.html?date=' + tomorrow);
  await page.locator('#carryover-check').waitFor();
  assert.equal(openCounts, 1);
  await page.locator('#carryover-check').click();
  await page.locator('#check-button:enabled').waitFor();
  assert.equal(await page.locator('#item-rows .invoice-export-check:checked').count(), 0);
  assert.match(await page.locator('#item-rows').innerText(), /45680000003/);
  const [nextHeader, ...remaining] = await logen(tomorrow);
  assert.equal(remaining.length, 1);
  const next = labels(nextHeader, remaining).get('courierFiles');
  await upload(tomorrow, Buffer.from(await next.arrayBuffer()));
  reads.length = 0;
  await page.locator('#check-button').click();
  await page.locator('#check-button:enabled').waitFor();
  assert.deepEqual(reads, [order.productOrderId]);
  const checks = number => page.locator('#item-rows tr').filter({ hasText: number }).locator('input.invoice-export-check');
  assert.match(await page.locator('#item-rows').innerText(), /이월/);
  assert.equal(await checks('45680000001').isChecked(), false);
  assert.equal(await checks('45680000003').isChecked(), false);
  assert.equal(await checks('45680000002').isChecked(), true);
  await checks('45680000001').check();
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: '쿠팡 등록용 엑셀', exact: true }).click();
  const parts = [];
  for await (const part of await (await downloading).createReadStream()) parts.push(part);
  assert.deepEqual(workbookRows(Buffer.concat(parts)).slice(1).map(row => row[4]).sort(), ['45680000001', '45680000002']);
  assert.deepEqual(sent, []);
  assert.deepEqual(naverSent, []);
});

test('쿠팡 가상 서버에서 브라우저로 발주·로젠 업로드 후 한 상자만 등록하고 내역을 다시 연다', browserOnly, async t => {
  const { page, baseUrl, sent, post } = await collectedCoupang(t);
  const packing = await (await page.request.get(baseUrl + '/api/order-intake/packing')).json();
  const dispatch = await post('/api/order-intake/dispatch', {
    expectedVersion: packing.version, boxIds: [], orderItemIds: packing.orders.map(order => order.id),
  });
  assert.equal(dispatch.dispatchBoxes.length, 2);
  const excel = await page.request.get(baseUrl + '/api/shipping/logen-export?date=' + date);
  const [headers, ...boxes] = workbookRows(await excel.body());
  const file = labels(headers, boxes).get('courierFiles');
  await page.goto(baseUrl + '/invoices.html?date=' + date);
  await page.locator('#courier-files').setInputFiles({
    name: file.name, mimeType: file.type, buffer: Buffer.from(await file.arrayBuffer()),
  });
  await page.locator('#import-button').click();
  await page.locator('#channel-dispatch').waitFor();
  assert.equal(await page.locator('#channel-dispatch select').count(), 0);
  assert.equal(await page.getByRole('button', { name: '쿠팡 등록용 엑셀', exact: true }).innerText(), '쿠팡 등록용 엑셀');
  assert.equal(await page.getByRole('button', { name: '쿠팡 등록용 엑셀', exact: true }).isDisabled(), true);
  await page.locator('#check-button').click();
  const selected = page.locator('#item-rows input:checked');
  await selected.nth(1).waitFor();
  assert.equal(await selected.count(), 2);
  await page.locator('#item-rows tr').filter({ hasText: '45680000002' }).locator('input.invoice-export-check').uncheck();
  const saved = page.waitForEvent('download');
  await page.getByRole('button', { name: '쿠팡 등록용 엑셀', exact: true }).click();
  const parts = [];
  for await (const part of await (await saved).createReadStream()) parts.push(part);
  assert.deepEqual(workbookRows(Buffer.concat(parts)).slice(1).map(r => [r[3], r[4]]), [['로젠택배', '45680000001']]);
  await page.locator('#refresh-run:enabled').waitFor();
  assert.equal(await selected.count(), 1);
  assert.equal(sent.length, 0);
  assert.match(await page.locator('#item-rows').innerText(), /다운로드/);
  await page.locator('.dispatch-preview').click();
  await page.locator('#dispatch-dialog').waitFor();
  assert.equal(sent.length, 0);
  const preview = await page.locator('#dispatch-scope').innerText();
  assert.match(preview, /가상 고객 1/);
  assert.match(preview, /45680000001/);
  assert.doesNotMatch(preview, /45680000002/);
  await page.locator('#dispatch-submit').click();
  await page.locator('#channel-result').waitFor();
  await page.locator('#refresh-run:enabled').waitFor();
  assert.deepEqual(sent.map(row => [row.orderId, row.invoiceNumber]), [[1001, '45680000001']]);
  assert.match(await page.locator('#channel-result-note').innerText(), /신규 등록 확인 1건/);
  const history = page.locator('#run-list .run-button');
  assert.equal(await history.count(), 1);
  assert.match(await history.first().innerText(), /송장 등록/);
  await page.locator('#new-run').click();
  await history.first().click();
  await page.locator('#channel-result').waitFor();
  assert.equal(await selected.count(), 1);
  assert.match(await page.locator('#item-rows tr:has(input:checked)').innerText(), /45680000002/);
  assert.equal(sent.length, 1);
});
