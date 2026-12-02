import { DatabaseSync } from 'node:sqlite';
import { listWorkAuditByOrder, listWorkAuditByRequest } from '../lib/work-audit.mjs';

const [backup, option, id] = process.argv.slice(2);
if (!backup || !id || !['--order', '--request'].includes(option)) {
  console.error('사용법: node scripts/read-work-audit.mjs <백업 DB 복사본> --order <주문번호>');
  console.error('요청 ID 또는 디스코드 메시지 ID로 조회하려면 --request를 사용하세요.');
  process.exitCode = 1;
} else {
  const db = new DatabaseSync(backup, { readOnly: true });
  try {
    const events = option === '--order' ? listWorkAuditByOrder(db, id) : listWorkAuditByRequest(db, id);
    console.log(JSON.stringify(events, null, 2));
  } finally {
    db.close();
  }
}
