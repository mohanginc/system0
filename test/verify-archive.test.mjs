import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import crc32c from 'crc-32/crc32c.js';
import { keyFile } from '../lib/database-key.mjs';
import { encryptSnapshot } from '../scripts/encrypt-database.mjs';
import { verifyArchive } from '../scripts/verify-archive.mjs';

test('보관한 파일과 키를 다시 열어 원본 BLOB 차이와 키 파일 손상을 검출한다', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'system0-archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source.sqlite'), file = path.join(dir, 'archive.sqlite');
  const db = new DatabaseSync(source);
  db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, data BLOB); INSERT INTO orders VALUES (1, x'03ff00')");
  db.close();
  const name = 'projects/test/locations/test/keyRings/local/cryptoKeys/virtual';
  const crc = data => ({ value: crc32c.buf(data) >>> 0 });
  const ciphertext = randomBytes(64);
  let secret;
  const client = {
    encrypt(request) {
      secret = Buffer.from(request.plaintext);
      return [{ ciphertext, ciphertextCrc32c: crc(ciphertext), verifiedPlaintextCrc32c: true, verifiedAdditionalAuthenticatedDataCrc32c: true }];
    },
    decrypt(request) {
      assert.deepEqual(request.ciphertext, ciphertext);
      return [{ plaintext: Buffer.from(secret), plaintextCrc32c: crc(secret) }];
    },
  };
  const expected = await encryptSnapshot(source, file, name, client);
  const original = readFileSync(source);
  assert.deepEqual(await verifyArchive(file, { source, name, client }), expected);
  assert.deepEqual(readFileSync(source), original);
  const wal = new DatabaseSync(source);
  wal.exec("PRAGMA journal_mode=WAL; UPDATE orders SET data=x'03ff00'");
  await assert.rejects(verifyArchive(file, { source, name, client }), /단독 백업/);
  wal.close();
  const closed = readFileSync(source);
  assert.equal(closed[18], 2);
  assert.deepEqual(await verifyArchive(file, { source, name, client }), expected);
  assert.deepEqual(readFileSync(source), closed);
  const edited = new DatabaseSync(source);
  edited.exec("UPDATE orders SET data=x'00ff00'");
  edited.close();
  await assert.rejects(verifyArchive(file, { source, name, client }), /일치하지 않습니다/);
  assert.deepEqual(await verifyArchive(file, { name, client }), expected);
  writeFileSync(keyFile(file), '{}');
  await assert.rejects(verifyArchive(file, { name, client }), /키 파일/);
});
