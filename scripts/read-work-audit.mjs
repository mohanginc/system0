import { connectDatabase } from '../lib/database-connection.mjs';
import { readDatabaseKey } from '../lib/database-key.mjs';
import { listWorkAuditByDate, listWorkAuditByOrder, listWorkAuditByRequest } from '../lib/work-audit.mjs';

const [backup, option, id, action, source] = process.argv.slice(2);
if (!backup || !id || !['--order', '--request', '--date'].includes(option)) {
  console.error('사용법: node scripts/read-work-audit.mjs <백업 DB 복사본> --order <주문번호>');
  console.error('요청 ID 또는 디스코드 메시지 ID로 조회하려면 --request를 사용하세요.');
  console.error('한국 날짜 조회는 --date YYYY-MM-DD [작업 종류] [web|discord|system]을 사용하세요.');
  process.exitCode = 1;
} else {
  const key = await readDatabaseKey(backup);
  let db;
  try { db = connectDatabase(backup, key, true); } finally { key?.fill(0); }
  try {
    const events = option === '--date' ? listWorkAuditByDate(db, id, { action, source })
      : option === '--order' ? listWorkAuditByOrder(db, id) : listWorkAuditByRequest(db, id);
    console.log(JSON.stringify(events, null, 2));
  } finally {
    db.close();
  }
}
