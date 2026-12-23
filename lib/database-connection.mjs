import { existsSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { keyFile, kmsName } from './database-key.mjs';

const require = createRequire(import.meta.url);

export function openCipherFile(filename, key, { readOnly = false, convert = false } = {}) {
  if (!Buffer.isBuffer(key) || key.length !== 32 || !statSync(filename).size) {
    throw new Error('암호화할 DB 복사본과 32바이트 키가 필요합니다.');
  }
  const CipherDatabase = require('better-sqlite3-multiple-ciphers');
  const db = new CipherDatabase(filename, { fileMustExist: true, readonly: readOnly });
  try {
    db.pragma("cipher='sqlcipher'");
    db.pragma('legacy=4');
    db.pragma('temp_store=MEMORY');
    if (db.pragma('cipher', { simple: true }) !== 'sqlcipher' || Number(db.pragma('hmac_use', { simple: true })) !== 1) {
      throw new Error('DB 암호화 엔진 설정을 확인하세요.');
    }
    if (convert) {
      if (db.pragma('journal_mode=DELETE', { simple: true }) !== 'delete') throw new Error('단독 백업 파일이 필요합니다.');
      db.rekey(key);
    } else {
      db.key(key);
    }
    db.prepare('SELECT count(*) FROM sqlite_schema').get();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function connectDatabase(filename, key, readOnly = false) {
  if (key) return openCipherFile(filename, key, { readOnly });
  if (filename !== ':memory:' && (kmsName() || existsSync(keyFile(filename)))) {
    throw new Error('KMS 키 없이 암호화 DB를 열 수 없습니다.');
  }
  return new DatabaseSync(filename, { readOnly });
}
