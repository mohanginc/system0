import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { createApp } from '../server.mjs';
import { encryptedTestDatabase } from './fixtures/encrypted-test-db.mjs';
import { beginPromptLog, promptRequestContext } from '../lib/llm-prompt-log.mjs';
import { callLlm } from '../lib/llm.mjs';

const browserModule = process.env.SYSTEM0_TEST_BROWSER_MODULE;
test('관리자 프롬프트 로그 필터와 상세 읽기, 닫기, 모바일 및 사용량 탭 전환', {
  skip: !browserModule && 'SYSTEM0_TEST_BROWSER_MODULE에 Playwright 모듈 경로를 지정하세요.',
}, async t => {
  const storage = encryptedTestDatabase();
  const token = randomBytes(24).toString('base64url');
  const app = createApp({ ...storage, publicOrigin: '', adminSetupToken: token, discordConfig: null, apiKey: '', naver: {} });
  const db = app.locals.db, server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    db.close();
    storage.dispose();
  });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const model = 'gpt-6.1-sol', reply = { model, usage: { input_tokens: 1248, output_tokens: 127 } };
  const mock = { responses: { create: async () => reply } };
  const purpose = { purposeCode: 'product_names', itemCount: 1 };
  const web = (path, task) => promptRequestContext({ method: 'POST', route: { path } }, null, task);
  await web('/api/order-intake/collect', () => callLlm(db, purpose, mock, {
    model, instructions: '가상 지침', input: { phone: '010-0000-1234', address: '가상 주소', product: '가상 쿠션' },
  }));
  await web('/api/invoices/import', () => callLlm(db, { purposeCode: 'invoice_addresses', itemCount: 1 }, mock, {
    model, text: { format: { name: 'invoice_addresses' } },
    input: [{ id: 0, dispatchAddress: '서울 가상구 가상로 1', courierAddress: '서울 가상구 가상로 1' }],
  }));
  await assert.rejects(callLlm(db, purpose, mock, { model, metadata: { secret: '미전송' } }));
  const warn = t.mock.method(console, 'warn', () => {});
  web('/api/batches/:id/normalize', () => {
    const audit = beginPromptLog(db, { ...purpose, model, callId: 4 });
    audit.sending({ input: '<img src="x" onerror="alert(1)"> 010-0000-4321', instructions: '가상 테스트 지침' });
    audit.finish(reply);
  });
  warn.mock.restore();
  const { chromium } = await import(browserModule);
  const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 780 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const setup = await page.request.post(base + '/api/auth/setup', { headers: { origin: base },
    data: { token, name: '가상 관리자', username: 'test.manager', password: randomBytes(24).toString('base64url') } });
  assert.equal(setup.status(), 200);
  await page.goto(base + '/llm-usage.html#prompts');
  const rows = page.locator('#prompt-rows li');
  await rows.nth(3).waitFor();
  assert.equal(await rows.count(), 4);
  assert.match(await rows.first().innerText(), /전화번호 노출 의심/);
  assert.ok(!(await page.content()).includes('010-0000-4321'));
  await page.click('#prompt-issues');
  assert.equal(await rows.count(), 2);
  await page.getByRole('button', { name: '호출 4 상세 보기' }).click();
  await page.locator('#prompt-body pre').first().waitFor();
  assert.match(await page.innerText('#prompt-body'), /010-0000-4321/);
  assert.equal(await page.locator('#prompt-body img').count(), 0);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#prompt-body').childElementCount === 0);
  await page.click('#prompt-all');
  await page.selectOption('#prompt-source', 'web');
  assert.equal(await rows.count(), 3);
  await page.fill('#prompt-search', '/order-intake');
  assert.equal(await rows.count(), 1);
  await page.getByRole('button', { name: '호출 1 상세 보기' }).click();
  await page.locator('#prompt-body pre').first().waitFor();
  assert.match(await page.innerText('#prompt-body'), /010-0000-\*{4}/);
  await page.click('#prompt-close');
  await page.fill('#prompt-search', '');
  await page.selectOption('#prompt-source', '');
  await page.setViewportSize({ width: 375, height: 812 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole('button', { name: '호출 2 상세 보기' }).click();
  await page.locator('#prompt-body pre').first().waitFor();
  assert.match(await page.innerText('#prompt-body'), /원문 전송이 허용/);
  assert.ok(await page.locator('#prompt-dialog').evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.click('#prompt-close');
  await page.fill('#prompt-date', await page.locator('#prompt-date').getAttribute('min'));
  await page.getByText('이 날짜에 기록된 프롬프트가 없습니다.').waitFor();
  await page.click('#usage-link');
  await page.locator('#usage-results').waitFor();
  assert.equal(await page.innerText('#calls-count'), '3');
  assert.deepEqual(errors, []);
});
