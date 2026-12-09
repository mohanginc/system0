import { randomUUID } from 'node:crypto';
import { closeSync, openSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

async function createBackup(source, destination) {
  if (!source || !destination || process.argv.length !== 4) {
    throw new Error('사용법: node lib/backup.mjs <운영 DB 파일> <기존 운영자 전용 백업 폴더>');
  }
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
  const db = new DatabaseSync(realpathSync(source), { readOnly: true });
  const filename = path.join(directory, `system0-${new Date().toISOString().slice(0, 10)}-${randomUUID()}.sqlite`);
  const partial = filename + '.partial';
  try {
    closeSync(openSync(partial, 'wx', 0o600));
    try {
      await backup(db, partial);
      renameSync(partial, filename);
    } finally { rmSync(partial, { force: true }); }
  } finally { db.close(); }
  return filename;
}

try {
  console.log(await createBackup(...process.argv.slice(2)));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
