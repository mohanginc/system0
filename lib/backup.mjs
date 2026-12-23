import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { backup } from 'node:sqlite';
import { connectDatabase } from './database-connection.mjs';
import { keyFile, kmsName, unwrapKey } from './database-key.mjs';
import { fileURLToPath } from 'node:url';

export async function createBackup(source, destination, name = kmsName(), client) {
  const directory = realpathSync(destination);
  const appRoot = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
  const relative = path.relative(appRoot, directory);
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
    throw new Error('백업은 앱 폴더 밖의 운영자 전용 폴더에 저장하세요.');
  }
  const info = statSync(directory);
  if (!info.isDirectory() || (process.platform !== 'win32' && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
    throw new Error('백업 명령 실행자만 접근할 수 있는 폴더를 지정하세요.');
  }
  const input = realpathSync(source);
  const filename = path.join(directory, `system0-${new Date().toISOString().slice(0, 10)}-${randomUUID()}.sqlite`);
  const partial = filename + '.partial';
  const metadata = name ? readFileSync(keyFile(input), 'utf8') : null;
  const key = name ? await unwrapKey(metadata, name, client) : null;
  let db;
  try {
    db = connectDatabase(input, key, true);
    closeSync(openSync(partial, 'wx', 0o600));
    try {
      if (key) {
        // SQLite3MC의 VACUUM INTO는 WAL을 포함한 일관된 스냅샷에 원본 키를 유지한다.
        db.prepare('VACUUM INTO ?').run(partial);
        const copy = connectDatabase(partial, key, true);
        try {
          if (copy.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('암호화 백업 무결성 오류');
        } finally { copy.close(); }
        writeFileSync(keyFile(filename), metadata, { mode: 0o600, flag: 'wx' });
      } else {
        await backup(db, partial);
      }
      try { renameSync(partial, filename); }
      catch (error) {
        if (key) rmSync(keyFile(filename), { force: true });
        throw error;
      }
    } finally { rmSync(partial, { force: true }); }
  } finally { key?.fill(0); db?.close(); }
  return filename;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4 || !process.argv[2] || !process.argv[3]) {
      throw new Error('사용법: node lib/backup.mjs <운영 DB 파일> <기존 운영자 전용 백업 폴더>');
    }
    console.log(await createBackup(...process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
