import test from 'node:test';
import assert from 'node:assert/strict';
import { channelAccounts, configuredAccounts, visibleAccounts, publicAccount, tunnelRequest } from '../lib/channels/accounts.mjs';
import { initChannelSchema } from '../lib/channels/schema.mjs';
import { openDatabase, transaction } from '../lib/database.mjs';
import { encryptedTestDatabase } from './fixtures/encrypted-test-db.mjs';

test('설정이 없으면 비활성, 설정 시 수집·발주·등록 담당자를 분리하고 인증값은 공개하지 않는다', async () => {
  assert.deepEqual(configuredAccounts({}), []);
  const settings = { SYSTEM0_CHANNELS_ENABLED: '1', COUPANG_ALLOW_CONFIRM: '1', COUPANG_ALLOW_DISPATCH: '1',
    COUPANG_VENDOR_ID: 'V00001', COUPANG_ACCESS_KEY: 'virtual-access', COUPANG_SECRET_KEY: 'virtual-secret',
    SYSTEM0_CHANNEL_ACCOUNTS: JSON.stringify([{ provider: 'coupang', store: 'test', label: '가상 쿠팡',
      staffIds: [1, 2, 3], confirmStaffIds: [2], dispatchStaffIds: [3] }]) };
  const defaults = configuredAccounts({ ...settings, SYSTEM0_CHANNEL_ACCOUNTS: undefined });
  assert.deepEqual(defaults.map(a => a.provider), ['coupang']);
  const accounts = channelAccounts(configuredAccounts(settings));
  const allowed = id => visibleAccounts(accounts, { user: { id } }).map(publicAccount);
  assert.deepEqual(allowed(4), []);
  assert.deepEqual(allowed(1), [{ id: 'coupang:test', provider: 'coupang', store: 'test', label: '가상 쿠팡',
    canConfirm: false, canDispatch: false }]);
  assert.deepEqual(allowed(2), [{ ...allowed(1)[0], canConfirm: true }]);
  assert.deepEqual(allowed(3), [{ ...allowed(1)[0], canDispatch: true }]);
  assert.throws(() => configuredAccounts({ ...settings, LOCALAPPDATA: 'virtual', SYSTEM0_ENV_FILE: 'isolated' }), /터널/);
  await assert.rejects(tunnelRequest('18443')('https://example.org/', {}), /쿠팡 API 주소/);
});

test('암호화 DB의 기존 수동·네이버 완료와 미확인, 원래 증거를 이관하고 재시작해도 유지한다', t => {
  const storage = encryptedTestDatabase();
  const open = () => openDatabase(storage.databasePath, storage.databaseKey);
  let db = open();
  t.after(() => { db.close(); storage.dispose(); });
  db.exec(`INSERT INTO order_dispatch_boxes(id,registered_at,recipient) VALUES
    (1,'2026-12-28T01:00:00Z','가상1'),(2,'2026-12-28T01:00:00Z','가상2'),(3,'2026-12-28T01:00:00Z','가상3');
    DROP TABLE order_dispatch_completions;
    CREATE TABLE order_dispatch_completions(dispatch_box_id INTEGER PRIMARY KEY,tracking_started_at TEXT NOT NULL,
      completed_at TEXT,source TEXT CHECK(source IN ('manual','naver')),reason TEXT,naver_proof_json TEXT);
    INSERT INTO order_dispatch_completions VALUES(1,'t0','t1','manual','수동','{}'),(2,'t0','t2','naver',NULL,'{"runId":2}'),
      (3,'t0',NULL,NULL,NULL,NULL);`);
  const snapshot = () => db.prepare('SELECT * FROM order_dispatch_completions ORDER BY dispatch_box_id').all();
  const before = snapshot();
  transaction(db, () => initChannelSchema(db));
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.close();
  db = open();
  assert.deepEqual(snapshot(), before);
  assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name='order_dispatch_completions'").get().sql, /'channel'/);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});
