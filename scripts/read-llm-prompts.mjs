import { pathToFileURL } from 'node:url';
import { readDatabaseKey } from '../lib/database-key.mjs';
import { promptReport, readPromptLog } from '../lib/llm-prompt-log.mjs';

export { promptReport };

async function main() {
  const [day, option, value, ...extra] = process.argv.slice(2);
  const file = process.env.DATABASE_PATH;
  if (!file || !/^\d{4}-\d\d-\d\d$/.test(day) || extra.length
    || (option === '--id' ? !/^[1-9]\d*$/.test(value) : (option && option !== '--issues') || value)) {
    console.error('DATABASE_PATH 및 KMS 설정 후 node scripts/read-llm-prompts.mjs YYYY-MM-DD [--issues | --id 호출번호]');
    process.exitCode = 1;
    return;
  }
  const key = await readDatabaseKey(file);
  if (!key) throw new Error('KMS 설정이 필요합니다.');
  try {
    const records = readPromptLog(file, key, day);
    const rows = await promptReport(records, { callId: Number(value), issues: option === '--issues' });
    if (option === '--id' && !rows.length) {
      console.error('해당 날짜에 일치하는 호출이 없습니다.');
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(rows, null, 2));
  } finally { key.fill(0); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.code === 'ENOENT' ? '지정한 날짜의 로그 또는 키 정보가 없습니다.' : '프롬프트 로그 조회 실패. 날짜, 호출 번호, KMS 설정과 파일을 확인하세요.');
    process.exitCode = 1;
  });
}
