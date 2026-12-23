import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import crc32c from 'crc-32/crc32c.js';
import { encryptSnapshot } from '../scripts/encrypt-database.mjs';
import { keyFile, kmsName, readDatabaseKey } from '../lib/database-key.mjs';
import { connectDatabase } from '../lib/database-connection.mjs';
import { createBackup } from '../lib/backup.mjs';

const name = 'projects/test/locations/test/keyRings/local/cryptoKeys/virtual';
const marker = 'system0-virtual-test-only-9803';
const crc = bytes => ({ value: crc32c.buf(bytes) >>> 0 });

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'system0-cipher-'));
  const source = path.join(dir, 'input.sqlite'), target = path.join(dir, 'result.sqlite');
  const db = new DatabaseSync(source);
  db.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, note TEXT, file BLOB)');
  db.prepare('INSERT INTO items VALUES(7,?,?)').run(marker, Buffer.from([0, 13, 255]));
  db.close();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // KMS 네트워크만 대체한다. DB 파일, WAL, 재시작 및 백업은 실제 엔진을 사용한다.
  const ciphertext = randomBytes(64);
  let secret;
  const kms = {
    async encrypt(request) {
      assert.equal(request.plaintext.length, 32);
      secret = Buffer.from(request.plaintext);
      return [{ ciphertext, ciphertextCrc32c: crc(ciphertext), verifiedPlaintextCrc32c: true, verifiedAdditionalAuthenticatedDataCrc32c: true }];
    },
    async decrypt(request) {
      assert.deepEqual(request.ciphertext, ciphertext);
      return [{ plaintext: Buffer.from(secret), plaintextCrc32c: crc(secret) }];
    },
  };
  return { dir, source, target, kms };
}

function assertEncrypted(file) {
  const bytes = readFileSync(file);
  assert.ok(bytes.length > 0);
  assert.equal(bytes.includes('SQLite format 3\0'), false);
  assert.equal(bytes.includes(marker), false);
}

test('단독 복사본을 암호화하고 재시작과 WAL 백업 복구 후에도 주문과 BLOB이 보존된다', async t => {
  const { dir, source, target, kms } = fixture(t);
  const original = readFileSync(source);
  assert.deepEqual(await encryptSnapshot(source, target, name, kms), { tables: 1, rows: 1 });
  assert.deepEqual(readFileSync(source), original);
  await assert.rejects(encryptSnapshot(source, target, name, kms));
  assertEncrypted(target);
  const raw = new DatabaseSync(target, { readOnly: true });
  try { assert.throws(() => raw.prepare('SELECT * FROM items').all()); } finally { raw.close(); }
  const key = await readDatabaseKey(target, name, kms);
  assert.equal(readFileSync(keyFile(target), 'utf8').includes(key.toString('base64')), false);
  const db = connectDatabase(target, key);
  key.fill(0);
  let snapshot;
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.prepare('INSERT INTO items(note) VALUES(?)').run(marker + '-wal');
    assertEncrypted(target + '-wal');
    snapshot = await createBackup(target, dir, name, kms);
    assertEncrypted(snapshot);
  } finally { db.close(); }
  for (const file of [target, snapshot]) {
    const db = connectDatabase(file, await readDatabaseKey(file, name, kms), true);
    try {
      assert.deepEqual(db.prepare('SELECT * FROM items ORDER BY id').all(), [
        { id: 7, note: marker, file: Buffer.from([0, 13, 255]) },
        { id: 8, note: marker + '-wal', file: null },
      ]);
    } finally { db.close(); }
  }
});

test('잘못된 키·설정·KMS 응답으로 열거나 평문으로 대체할 수 없다', async t => {
  const { source, target, kms } = fixture(t);
  assert.throws(() => kmsName({ SYSTEM0_DB_ENCRYPTION: 'kms' }));
  assert.throws(() => kmsName({ SYSTEM0_KMS_KEY: name }));
  assert.throws(() => connectDatabase(target, randomBytes(32)));
  assert.equal(existsSync(target), false);
  await encryptSnapshot(source, target, name, kms);
  const original = readFileSync(target);
  assert.throws(() => connectDatabase(target, null));
  assert.throws(() => connectDatabase(source, randomBytes(32)));
  assert.throws(() => connectDatabase(target, randomBytes(32)));
  await assert.rejects(readDatabaseKey(target, name + '-other', kms));
  await assert.rejects(readDatabaseKey(target, name, { decrypt() { throw new Error('unavailable'); } }));
  await assert.rejects(readDatabaseKey(target, name, { decrypt: () => [{ plaintext: Buffer.alloc(32), plaintextCrc32c: { value: -1 } }] }));
  writeFileSync(keyFile(target), '{}');
  await assert.rejects(readDatabaseKey(target, name, kms));
  assert.deepEqual(readFileSync(target), original);
});

test('작업 중인 DB와 KMS 실패는 변환을 중단하고 파일을 남기지 않는다', async t => {
  const { source, target, kms } = fixture(t);
  const db = new DatabaseSync(source);
  try {
    db.exec('PRAGMA journal_mode=WAL; INSERT INTO items(note) VALUES(NULL)');
    await assert.rejects(encryptSnapshot(source, target, name, kms));
  } finally { db.close(); }
  await assert.rejects(encryptSnapshot(source, target, name, { encrypt: () => { throw new Error('denied'); } }));
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(keyFile(target)), false);
});
