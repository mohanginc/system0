import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { createApp } from '../server.mjs';
import { setupCode } from './fixtures/staff-request.mjs';
import { encryptedTestDatabase } from './fixtures/encrypted-test-db.mjs';
import { destination, json, multipart, naverOrder, workbook } from './fixtures/dispatch-carryover.mjs';

const browserModule = process.env.SYSTEM0_TEST_BROWSER_MODULE;
const browserOnly = { skip: browserModule ? false : 'SYSTEM0_TEST_BROWSER_MODULE에 Playwright 모듈 경로를 지정하면 실행합니다.' };

async function splitScenario(t, provider) {
  const date = '2026-12-28', product = naverOrder(9, { date, quantity: 2 });
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T02:00:00Z') });
  const remote = { ...product, placeOrderStatus: 'OK', recipient: destination.name, phone: destination.tel1,
    address: destination.baseAddress, detailAddress: destination.detailedAddress, remainQuantity: 2,
    deliveryCompanyCode: '', trackingNumber: '' };
  const registrations = [];
  const naver = {
    async listNewOrders() { return { orders: [product] }; },
    async confirmProductOrders(ids) { return { confirmedIds: ids, failed: [], addressChangedIds: [] }; },
    async queryProductOrders() { return [{ ...remote }]; },
    async registerInvoices(units) {
      registrations.push(...units.map(u => u.trackingNumber));
      Object.assign(remote, { status: 'DELIVERING', trackingNumber: units[0].trackingNumber, deliveryCompanyCode: 'KGB' });
      return new Map([[product.productOrderId, 'accepted']]);
    },
  };
  const order = { productOrderId: 'cp-1', orderId: '1001', shippingGroupId: '110011001100110001',
    externalOptionId: '2001', sequenceNo: '001', quantity: 2, shippingCount: 2, cancelCount: 0, holdCountForCancel: 0,
    productName: '가상 쿠션', originalName: '가상 쿠션', optionName: '흰색', status: 'INSTRUCT',
    placeOrderStatus: 'OK', state: 'pending', sourcePayload: { shippingAddress: destination }, shippingAddress: destination };
  const coupang = { async collectOrders() { return [order]; }, async getOrderDetails() { return [order]; },
    async registerInvoices(units) { registrations.push(...units); throw new Error('수동 분리 상자 자동 등록 금지'); } };
  const storage = process.env.SYSTEM0_TEST_ENCRYPTED === '1' ? encryptedTestDatabase() : { databasePath: ':memory:' };
  const adminSetupToken = setupCode();
  const app = createApp({ ...storage, adminSetupToken, naver, client: null, apiKey: '', discordConfig: null, publicOrigin: '',
    channelAccounts: [{ provider, store: 'default', label: provider === 'naver' ? '네이버' : '쿠팡',
      client: provider === 'naver' ? naver : coupang, canConfirm: true, canDispatch: true }] });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    app.locals.db.close();
    storage.dispose?.();
  });
  const input = json('POST', { token: adminSetupToken, name: '가상 관리자', username: 'owner', password: setupCode() });
  const setup = await fetch(base + '/api/auth/setup', { ...input, headers: { ...input.headers, origin: base } });
  assert.equal(setup.status, 200);
  const cookie = setup.headers.get('set-cookie').split(';')[0];
  await setup.json();
  async function read(path, options) {
    const response = await fetch(base + path, { ...options, headers: { ...options?.headers, cookie, origin: base } });
    if (!response.ok) assert.fail(path + ' ' + response.status + ' ' + (await response.text()).slice(0,300));
    return response.json();
  }
  await read('/api/order-intake/collections', json('POST', { accountIds: [provider + ':default'], confirm: provider === 'naver', requestId: randomUUID() }));
  const path = '/api/order-intake/packing', plan = await read(path);
  const packed = await read(path, json('PATCH', { expectedVersion: plan.version, removeBoxIds: [],
    boxes: [1, 2].map(() => ({ items: [{ orderItemId: plan.orders[0].id, quantity: 1 }] })) }));
  const { dispatchBoxes } = await read('/api/order-intake/dispatch', json('POST', {
    expectedVersion: packed.version, boxIds: packed.boxes.map(box => box.id), orderItemIds: [],
  }));
  const numbers = ['45689500001', '45689500002'];
  const labels = workbook('로젠 출력완료.xlsx', [
    ['운송장번호', '주문번호', '차수', '수취인명', '전화번호', '주소'],
    ...dispatchBoxes.map((box, i) => [numbers[i], dispatchReference(date, box.id), 1,
      destination.name, destination.tel1, destination.baseAddress + ' ' + destination.detailedAddress]),
  ]);
  const { run } = await read('/api/invoices/import', multipart({ sourceDate: date, deliveryCompanyCode: 'KGB' }, [['courierFiles', labels]]));
  const { chromium } = await import(browserModule);
  const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1080, height: 900 } });
  await page.context().addCookies([{ name: cookie.slice(0, cookie.indexOf('=')), value: cookie.slice(cookie.indexOf('=') + 1), url: base }]);
  await page.clock.setFixedTime(new Date());
  page.setDefaultTimeout(7000);
  return { base, page, read, date, run, numbers, registrations, order };
}

test('분리배송의 네이버 대표 송장만 등록하고 실제 인계한 보조 상자만 출고보드에서 완료한다', browserOnly, async t => {
  const { base, page, read, date, run, numbers, registrations } = await splitScenario(t, 'naver');
  await page.goto(base + '/invoices.html?run=' + run.id);
  await page.locator('#check-button').click();
  await page.locator('#check-button:enabled').waitFor();
  const checked = await read('/api/invoice-groups/' + run.id);
  assert.equal(checked.units.length, 1);
  assert.ok(checked.units[0].eligible, JSON.stringify(checked.units));
  assert.ok(await page.locator('.dispatch-preview').isEnabled(), await page.locator('body').innerText());
  await page.locator('.dispatch-preview').click();
  await page.locator('#dispatch-submit').click();
  await page.locator('#refresh-run:enabled').waitFor();
  assert.deepEqual(registrations, [numbers[0]]);
  await page.goto(base + '/shipping-board.html?date=' + date);
  const auxiliary = page.getByRole('button', { name: '보조 상자 출고 확인' });
  await page.locator('#registered-groups details > summary').first().click();
  await auxiliary.waitFor();
  assert.equal(await auxiliary.count(), 1);
  const requests = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/api/channel-auxiliary/')) requests.push(request.postDataJSON());
  });
  let question;
  page.once('dialog', dialog => { question = dialog.message(); return dialog.dismiss(); });
  await auxiliary.click();
  assert.ok(question.includes(numbers[1]) && question.includes(destination.name));
  assert.deepEqual(requests, []);
  page.once('dialog', dialog => dialog.accept());
  await auxiliary.click();
  await auxiliary.waitFor({ state: 'detached' });
  assert.equal(requests.length, 1);
  assert.ok(requests[0].confirmed && requests[0].version);
  assert.match(await page.locator('#registered-groups').innerText(), /보조 상자 출고 완료/);
  assert.deepEqual(registrations, [numbers[0]]);
  const remaining = await read('/api/channel-auxiliary?date=' + date);
  assert.equal(remaining.boxes.length, 0);
});

test('쿠팡 단일 옵션 분리배송은 WING 직접 등록과 실물 인계를 확인한 상자만 완료한다', browserOnly, async t => {
  const { base, page, read, date, run, numbers, registrations, order } = await splitScenario(t, 'coupang');
  const { units } = await read('/api/invoice-groups/' + run.id + '/check', json('POST', {}));
  assert.equal(units.length, 1);
  assert.equal(units[0].eligible, false);
  const path = '/api/channel-auxiliary?date=' + date;
  const { boxes } = await read(path);
  assert.equal(boxes.length, 2, JSON.stringify(units));
  assert.ok(boxes.every(box => box.manualSplit));
  await page.goto(base + '/shipping-board.html?date=' + date);
  await page.locator('#registered-groups details > summary').first().click();
  const confirm = page.getByRole('button', { name: '분리 상자 출고 확인' });
  await confirm.first().waitFor();
  assert.equal(await confirm.count(), 2);
  assert.equal(await page.getByRole('button', { name: '보조 상자 출고 확인' }).count(), 0);
  let question;
  page.once('dialog', dialog => { question = dialog.message(); return dialog.dismiss(); });
  await confirm.first().click();
  assert.match(question, /쿠팡 WING.*등록.*실제로 인계/);
  assert.equal((await read(path)).boxes.length, 2);
  page.once('dialog', dialog => dialog.accept());
  await confirm.first().click();
  await page.locator('.dispatch-feedback').filter({ hasText: 'WING' }).first().waitFor();
  assert.equal((await read(path)).boxes.length, 2);
  Object.assign(order, { validQuantity: true, deliveryCompanyCode: 'KGB', trackingNumber: numbers[0], status: 'DEPARTURE' });
  page.once('dialog', dialog => dialog.accept());
  await confirm.first().click();
  await confirm.nth(1).waitFor({ state: 'detached' });
  const [remaining] = (await read(path)).boxes;
  assert.ok(numbers.includes(remaining.trackingNumber) && !question.includes(remaining.trackingNumber));
  assert.equal(registrations.length, 0);
});
