import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import CipherDatabase from 'better-sqlite3-multiple-ciphers';
import { openCipherFile } from '../lib/database-connection.mjs';
import { kmsName, readDatabaseKey } from '../lib/database-key.mjs';
import { verifyContents } from './encrypt-database.mjs';

function standalone(filename) {
  const file = realpathSync(filename);
  if ((process.env.DATABASE_PATH && existsSync(process.env.DATABASE_PATH) && file === realpathSync(process.env.DATABASE_PATH))
    || ['-wal', '-shm', '-journal'].some(suffix => existsSync(file + suffix))) {
    throw new Error('운영 DB와 분리한 단독 백업 파일만 검증할 수 있습니다.');
  }
  return file;
}

// 보관된 키 정보로 다시 열고 스키마와 엑셀 BLOB을 포함한 모든 행을 검사한다.
export async function verifyArchive(filename, { source, name = kmsName(), client } = {}) {
  if (!name) throw new Error('백업 검증에는 KMS 설정이 필요합니다.');
  const file = standalone(filename);
  const key = await readDatabaseKey(file, name, client);
  let result;
  try {
    const db = openCipherFile(file, key, { readOnly: true });
    try { result = verifyContents(db); } finally { db.close(); }
  } finally { key.fill(0); }
  if (source !== undefined) {
    // WAL 모드였던 원본에 부속 파일을 만들지 않도록 메모리에서만 검사한다.
    const bytes = readFileSync(standalone(source));
    try {
      // sqlite3_deserialize는 WAL을 열 수 없다. 부속 파일이 없는 복사본의 메모리상
      // 읽기·쓰기 형식만 rollback 모드로 지정한다. 원본 파일은 변경하지 않는다.
      if (bytes.subarray(0, 16).equals(Buffer.from('SQLite format 3\0')) && bytes[18] === 2 && bytes[19] === 2) {
        bytes[18] = bytes[19] = 1;
      }
      const db = new CipherDatabase(bytes, { readonly: true });
      try {
        if (verifyContents(db).digest !== result.digest) throw new Error('원본과 암호화 백업의 데이터가 일치하지 않습니다.');
      } finally { db.close(); }
    } finally { bytes.fill(0); }
  }
  return { tables: result.tables, rows: result.rows };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length < 3 || process.argv.length > 4) throw new Error('사용법: node scripts/verify-archive.mjs <암호화 백업> [기존 평문 백업]');
    const result = await verifyArchive(process.argv[2], { source: process.argv[3] });
    console.log('암호화 백업 검증 완료', result);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
