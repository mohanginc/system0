import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync, linkSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import crc32c from 'crc-32/crc32c.js';
import { createBackup } from '../lib/backup.mjs';
import { keyFile, kmsName } from '../lib/database-key.mjs';
import { verifyArchive } from './verify-archive.mjs';

const dayMs = 86400000;
const kstDay = now => new Date(now + 9 * 3600000).toISOString().slice(0, 10);
const monthEnd = date => new Date(Date.parse(date) + dayMs).getUTCDate() === 1;
const kinds = ['daily', 'monthly', 'deploy'];

export function archiveName(kind, now) {
  if (!kinds.includes(kind)) throw new Error('백업 종류를 확인하세요.');
  let date = kstDay(now);
  if (kind === 'monthly' && !monthEnd(date)) {
    // Persistent 타이머가 다음 달에 지연 실행되면 직전 월말 슬롯을 채운다.
    date = new Date(Date.parse(date.slice(0, 7) + '-01') - dayMs).toISOString().slice(0, 10);
  }
  return kind + '/' + date + (kind === 'deploy' ? '-' + randomUUID() : '') + '.tar';
}

export function expired(kind, file, now) {
  const pattern = kind === 'deploy'
    ? /^(\d{4}-\d{2}-\d{2})-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.tar$/
    : /^(\d{4}-\d{2}-\d{2})\.tar$/;
  const date = pattern.exec(file)?.[1];
  if (!kinds.includes(kind) || !date || !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date) return false;
  const today = kstDay(now);
  if (kind !== 'monthly') return Date.parse(today) - Date.parse(date) >= 30 * dayMs;
  return monthEnd(date) && date <= (Number(today.slice(0, 4)) - 1) + today.slice(4);
}

function privateDir(dir) {
  const info = statSync(dir);
  if (!info.isDirectory() || (process.platform !== 'win32' &&
      (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) throw new Error('운영자 전용 폴더가 필요합니다.');
}

export async function uploadArchive(file, object, bucket, send = fetch) {
  const auth = await send('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
    { headers: { 'Metadata-Flavor': 'Google' }, redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!auth.ok) throw new Error('서버 서비스 계정 인증 실패');
  const token = (await auth.json()).access_token;
  if (!token) throw new Error('서버 서비스 계정 확인 실패');
  const url = new URL('https://storage.googleapis.com/upload/storage/v1/b/' + encodeURIComponent(bucket) + '/o');
  url.search = new URLSearchParams({ uploadType: 'media', name: object, ifGenerationMatch: '0' });
  const size = statSync(file).size;
  const stream = createReadStream(file);
  let crc = 0;
  const contents = async function* () {
    for await (const chunk of stream) {
      crc = crc32c.buf(chunk, crc);
      yield chunk;
    }
  };
  const response = await send(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(180000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/x-tar', 'Content-Length': String(size) },
    body: contents(), duplex: 'half',
  });
  if (!response.ok) throw new Error('Cloud Storage 업로드 실패 (' + response.status + ')');
  const result = await response.json(), checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc >>> 0);
  if (result.bucket !== bucket || result.name !== object || Number(result.size) !== size ||
      result.crc32c !== checksum.toString('base64')) throw new Error('Cloud Storage 사본 대조 실패');
}

// 한 파일로 보관한다. 압축을 풀고 KMS로 다시 열어야 검증이 끝난다.
export async function restoreCheck(archive, parent, options = {}) {
  const dir = mkdtempSync(path.join(parent, '.restore-'));
  try {
    const names = execFileSync('tar', ['-tf', archive], { encoding: 'utf8' }).trim().split(/\r?\n/);
    const [filename] = names;
    if (names.length !== 2 || !/^system0-[a-f0-9-]+\.sqlite$/.test(filename) || keyFile(filename) !== names[1]) {
      throw new Error('백업 구성 파일을 확인하세요.');
    }
    execFileSync('tar', ['-xf', archive, '-C', dir]);
    return await verifyArchive(path.join(dir, filename), options);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export async function runBackup(kind, {
  directory, databasePath, bucket, name = kmsName(), client, now = Date.now(), upload = uploadArchive, source,
} = {}) {
  if (!name || !bucket || !directory || !databasePath) throw new Error('암호화 백업 설정이 필요합니다.');
  const root = realpathSync(directory);
  privateDir(root);
  const object = archiveName(kind, now);
  const destination = path.join(root, object);
  const folder = path.dirname(destination);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (realpathSync(folder) !== folder) throw new Error('백업 경로가 다릅니다.');
  privateDir(folder);
  const scratch = mkdtempSync(path.join(root, '.saving-'));
  try {
    if (!existsSync(destination)) {
      const filename = await createBackup(databasePath, scratch, name, client);
      const tmp = path.join(scratch, 'snapshot.tar');
      execFileSync('tar', ['-cf', tmp, '-C', scratch, path.basename(filename), path.basename(keyFile(filename))]);
      await restoreCheck(tmp, scratch, { name, client, source });
      linkSync(tmp, destination);
    } else {
      await restoreCheck(destination, scratch, { name, client, source });
    }
    const remote = object.slice(0, -4) + '-' + randomUUID() + '.tar';
    await upload(destination, remote, bucket);
    // 확인된 새 원격 사본이 없는 동안에는 기존 백업을 지우지 않는다.
    if (!source) {
      for (const group of kinds) {
        const dir = path.join(root, group);
        if (!existsSync(dir) || realpathSync(dir) !== dir) continue;
        privateDir(dir);
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isFile() && expired(group, entry.name, now)) unlinkSync(path.join(dir, entry.name));
        }
      }
    }
    return { object, remote, bytes: statSync(destination).size };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const saved = await runBackup(process.argv[2], {
      directory: process.env.SYSTEM0_BACKUP_DIR, databasePath: process.env.DATABASE_PATH, bucket: process.env.SYSTEM0_BACKUP_BUCKET,
    });
    console.log('system0 backup verified', saved.remote, saved.bytes);
  } catch (error) {
    console.error('system0 backup failed', error.code || error.message);
    process.exitCode = 1;
  }
}
