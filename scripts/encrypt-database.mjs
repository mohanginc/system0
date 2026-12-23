import { createHash } from 'node:crypto';
import { chmodSync, constants, copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serialize } from 'node:v8';
import CipherDatabase from 'better-sqlite3-multiple-ciphers';
import { openCipherFile } from '../lib/database-connection.mjs';
import { keyFile, kmsName, unwrapKey, wrapNewKey } from '../lib/database-key.mjs';

// 백업 복사본의 스키마와 모든 열을 비교한다. 엑셀 BLOB도 포함한다.
export function verifyContents(db) {
  if (db.pragma('integrity_check', { simple: true }) !== 'ok' || db.pragma('foreign_key_check').length) {
    throw new Error('SQLite 무결성 검사 실패');
  }
  const digest = createHash('sha256');
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
  let rows = 0;
  digest.update(serialize(db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').raw().all()));
  for (const { name } of tables) {
    digest.update(serialize(name));
    const stmt = db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '" NOT INDEXED').safeIntegers().raw();
    for (const row of stmt.iterate()) {
      digest.update(serialize(row));
      rows++;
    }
  }
  return { tables: tables.length, rows, digest: digest.digest('hex') };
}

export async function encryptSnapshot(source, target, name = kmsName(), client) {
  const input = realpathSync(source);
  if (!name || !target || !target.endsWith('.sqlite') || existsSync(target) || existsSync(keyFile(target))) {
    throw new Error('KMS 키와 새 .sqlite 파일 경로를 지정하세요. 기존 파일은 덮어쓰지 않습니다.');
  }
  if (['-wal', '-shm', '-journal'].some(suffix => existsSync(input + suffix) || existsSync(target + suffix))) {
    throw new Error('사용 중인 DB는 변환할 수 없습니다. 운영자 백업 복사본을 이용하세요.');
  }
  const metadata = await wrapNewKey(name, client);
  const key = await unwrapKey(metadata, name, client);
  // 평문 사본과 변환 저널은 원본 백업 전용 폴더 안의 임시 디렉터리에만 둔다.
  let directory;
  try {
    directory = mkdtempSync(path.join(path.dirname(input), '.system0-convert-'));
    const scratch = path.join(directory, 'snapshot.sqlite');
    copyFileSync(input, scratch, constants.COPYFILE_EXCL);
    chmodSync(scratch, 0o600);
    const plain = new CipherDatabase(scratch, { fileMustExist: true });
    let before;
    try { before = verifyContents(plain); } finally { plain.close(); }
    openCipherFile(scratch, key, { convert: true }).close();
    const check = openCipherFile(scratch, key, { readOnly: true });
    try {
      if (verifyContents(check).digest !== before.digest) throw new Error('변환 전후 데이터가 일치하지 않습니다.');
    } finally { check.close(); }
    writeFileSync(keyFile(target), metadata, { flag: 'wx', mode: 0o600 });
    try {
      copyFileSync(scratch, target, constants.COPYFILE_EXCL);
    } catch (error) {
      unlinkSync(keyFile(target));
      throw error;
    }
    return { tables: before.tables, rows: before.rows };
  } finally {
    key.fill(0);
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4) throw new Error('사용법: node scripts/encrypt-database.mjs <단독 백업 파일> <새 파일.sqlite>');
    const result = await encryptSnapshot(process.argv[2], process.argv[3]);
    console.log('암호화 및 대조 완료', result);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
