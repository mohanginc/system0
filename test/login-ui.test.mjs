import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { createApp } from '../server.mjs';

const browserModule = process.env.SYSTEM0_TEST_BROWSER_MODULE;

test('최초 관리자 설정, 로그아웃과 재로그인, 직원 생성 및 별도 세션의 메뉴와 접근 권한', {
  skip: browserModule ? false : 'SYSTEM0_TEST_BROWSER_MODULE에 Playwright 모듈 경로를 지정하면 실행합니다.',
}, async t => {
  const adminSetupToken = randomBytes(24).toString('base64url');
  const app = createApp({ databasePath: ':memory:', adminSetupToken, publicOrigin: '', discordConfig: null, apiKey: '', naver: {} });
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    app.locals.db.close();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const { chromium } = await import(browserModule);
  const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
  t.after(() => browser.close());
  const admin = await browser.newPage({ reducedMotion: 'reduce' });
  const ownerPassword = randomBytes(9).toString('base64url');
  const staffPassword = randomBytes(9).toString('base64url');

  async function signIn(page, username, password, path = '/') {
    await page.locator('#username').fill(username);
    await page.locator('#password').fill(password);
    await page.locator('#submit').click();
    await page.waitForURL(base + path);
    await page.locator('#account-menu').waitFor();
  }

  await admin.goto(base + '/');
  assert.equal(new URL(admin.url()).pathname, '/login');
  assert.ok(await admin.locator('#token').isHidden());

  await admin.goto(base + '/setup');
  await admin.locator('#name').fill('가상 관리자');
  await admin.locator('#username').fill('test.owner');
  await admin.locator('#password').fill(ownerPassword);
  await admin.locator('#confirm-password').fill(ownerPassword);
  await admin.locator('#token').fill(adminSetupToken);
  await admin.locator('#submit').click();
  await admin.waitForURL(base + '/');
  await admin.locator('#account-menu').click();
  const theme = page => page.locator('html').getAttribute('data-theme');
  assert.equal(await theme(admin), 'light');
  await admin.getByRole('radio', { name: '다크' }).check();
  assert.equal(await theme(admin), 'dark');
  await admin.locator('#logout').click();
  await admin.waitForURL(base + '/login');
  await admin.locator('#username').waitFor();
  assert.equal(await theme(admin), 'dark');
  await admin.goto(base + '/shipping-board.html?date=2026-12-01');
  await signIn(admin, 'test.owner', ownerPassword, '/shipping-board.html?date=2026-12-01');
  assert.equal(await theme(admin), 'dark');

  await admin.goto(base + '/accounts.html');
  const owner = admin.locator('#account-rows tr').filter({ hasText: '가상 관리자' });
  for (const [discordId, label] of [['222222222222222222', '가상 담당자 A'], ['333333333333333333', '가상 담당자 B']]) {
    await owner.locator('input[name=discordId]').fill(discordId);
    await owner.locator('input[name=label]').fill(label);
    await owner.locator('.discord-form button').click();
    await owner.locator('.discord-links li').filter({ hasText: label }).waitFor();
  }
  await admin.setViewportSize({ width: 390, height: 844 });
  await admin.reload();
  await owner.locator('.discord-links li').nth(1).waitFor();
  assert.ok(await admin.evaluate(() => document.body.scrollWidth <= window.innerWidth));
  admin.once('dialog', dialog => dialog.accept());
  await owner.locator('.discord-links button').first().click();
  await owner.locator('.discord-links li').filter({ hasText: '가상 담당자 A' }).waitFor({ state: 'detached' });
  assert.match(await owner.locator('.discord-links').innerText(), /333333333333333333 · 가상 담당자 B/);
  await admin.setViewportSize({ width: 1280, height: 800 });
  await admin.locator('#new-account').click();
  const form = admin.locator('#account-form');
  await form.locator('#account-name').fill('가상 직원');
  await form.locator('#account-username').fill('test.staff');
  await form.locator('#account-password').fill(staffPassword);
  await form.locator('#account-confirm').fill(staffPassword);
  await form.locator('#account-discord').fill('111111111111111111');
  await admin.locator('#create-account').click();
  await admin.locator('#account-rows tr').filter({ hasText: '가상 직원' }).waitFor();

  const staff = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  await staff.goto(base + '/');
  assert.equal(new URL(staff.url()).pathname, '/login');
  await signIn(staff, 'test.staff', staffPassword);
  assert.ok(await staff.locator('#exchange-settlement-button').isHidden());
  await staff.locator('#account-menu').click();
  await staff.locator('#logout').waitFor();
  assert.equal(await theme(staff), 'light');
  await staff.getByRole('radio', { name: '시스템 설정 따르기' }).check();
  for (const colorScheme of ['dark', 'light']) {
    await staff.emulateMedia({ colorScheme });
    await staff.waitForSelector('html[data-theme="' + colorScheme + '"]', { timeout: 3000 });
  }
  await staff.getByRole('radio', { name: '라이트' }).check();
  await staff.emulateMedia({ colorScheme: 'dark' });
  await staff.reload();
  await staff.locator('#account-menu').click();
  assert.equal(await theme(staff), 'light');
  assert.equal(await staff.locator('a[href="/settlement.html"]:visible, a[href="/accounts.html"]:visible').count(), 0);
  assert.equal((await staff.request.get(base + '/accounts.html')).status(), 403);
  assert.equal((await admin.request.get(base + '/accounts.html')).status(), 200);
});
