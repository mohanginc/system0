import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openCipherFile } from '../../lib/database-connection.mjs';

export function encryptedTestDatabase() {
  const dir = mkdtempSync(path.join(tmpdir(), 'system0-test-cipher-'));
  const databasePath = path.join(dir, 'test.sqlite');
  const databaseKey = randomBytes(32);
  const empty = new DatabaseSync(databasePath);
  empty.exec('PRAGMA user_version=0');
  empty.close();
  openCipherFile(databasePath, databaseKey, { convert: true }).close();
  return { databasePath, databaseKey, dispose() {
    databaseKey.fill(0);
    rmSync(dir, { recursive: true, force: true });
  } };
}
