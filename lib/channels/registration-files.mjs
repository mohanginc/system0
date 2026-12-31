import { createHash } from 'node:crypto';
import * as XLSX from 'xlsx';
import { invoiceWorkbook } from '../invoices.mjs';
import { problem } from './accounts.mjs';

const contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// WING 발주서 Delivery A:AO. 식별자와 송장번호는 긴 번호·앞자리 0이 손상되지 않게 텍스트로 저장한다.
// 구매자·수취인 연락처, 주소, 출입 안내, 통관 정보는 등록용 파일에 복제하지 않는다.
const wingColumns = [
  '번호', '묶음배송번호', '주문번호', '택배사', '운송장번호', '분리배송 Y/N', '분리배송 출고예정일',
  '주문시 출고예정일', '출고일(발송일)', '주문일', '등록상품명', '등록옵션명', '노출상품명(옵션명)', '노출상품ID',
  '옵션ID', '최초등록등록상품명/옵션명', '업체상품코드', '바코드', '결제액', '배송비구분', '배송비',
  '도서산간 추가배송비', '구매수(수량)', '옵션판매가(판매단가)', '구매자', '구매자전화번호', '수취인이름',
  '수취인전화번호', '우편번호', '수취인 주소', '배송메세지', '상품별 추가메시지', '주문자 추가메시지',
  '배송완료일', '구매확정일자', '개인통관번호(PCCC)', '통관용수취인전화번호', '기타', '결제위치', '배송유형', '쿠팡 원 딜리버리',
];

function wingWorkbook(db, units) {
  const details = db.prepare('SELECT order_json FROM order_intake_items WHERE id=?');
  const rows = units.map((unit, index) => {
    const order = JSON.parse(details.get(unit.itemId).order_json);
    const fields = {
      '번호': index + 1, '묶음배송번호': unit.shippingGroupId, '주문번호': unit.orderId, '택배사': '로젠택배',
      '운송장번호': unit.trackingNumber, '분리배송 Y/N': order.ableSplitShipping === false ? '분리배송불가' : 'N',
      '주문일': order.orderedAt ? new Date(Date.parse(order.orderedAt) + 9 * 3600000).toISOString().slice(0, 19).replace('T', ' ') : '',
      '등록상품명': order.originalName, '등록옵션명': order.optionName, '노출상품ID': order.externalProductId,
      '옵션ID': unit.externalOptionId, '업체상품코드': order.sellerProductCode, '바코드': order.sourceBarcode,
      '구매수(수량)': unit.quantity, '배송유형': '판매자 배송',
    };
    return wingColumns.map(name => ({ t: 's', z: '@', v: String(fields[name] ?? '') }));
  });
  const book = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([wingColumns, ...rows]);
  sheet['!cols'] = wingColumns.map((_, i) => ({ wch: [6, 23, 23, 15, 18, 18, 22, 22, 19, 23, 42, 30][i] || 20 }));
  XLSX.utils.book_append_sheet(book, sheet, 'Delivery');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx', bookSST: true, compression: true });
}

// 여러 매칭 작업에서 선택해도 판매처당 한 파일로 보관한다.
const formats = new Map([['coupang', {
  workbook: wingWorkbook,
  issue(group) {
    if (group.some(u => !u.shippingGroupId || !u.externalOptionId || !u.orderId)) return '쿠팡 발주서의 배송번호와 옵션ID를 확인해 주세요.';
    if (group.some(u => u.preSplitShipped || u.trackingNumber !== group[0].trackingNumber))
      return '분리배송은 WING에서 등록한 뒤 등록 상태를 다시 확인해 주세요.';
    return '';
  },
}]]);
formats.set('naver', { workbook: (_db, units) => invoiceWorkbook(units, '로젠택배') });

export function applyExcelEligibility(group) {
  const format = formats.get(group[0].provider);
  if (!format?.issue) return;
  const issue = group.every(u => u.state === 'unregistered')
    ? format.issue(group) : '같은 묶음의 다른 상품을 먼저 확인해 주세요.';
  for (const unit of group) {
    unit.excelEligible = unit.state === 'unregistered' && !issue;
    if (unit.state === 'unregistered' && issue) unit.excelIssue = issue;
  }
}

export function registrationFile(db, runId, account, units) {
  const format = formats.get(account.provider);
  if (!format || !units.length || units.some(u => u.accountId !== account.id || !u.excelEligible))
    throw problem('같은 판매처의 미등록 주문만 선택해 주세요.', 409);
  const buffer = format.workbook(db, units);
  const sha = createHash('sha256').update(buffer).digest('hex');
  const filename = account.label.replace(/[^가-힣a-zA-Z0-9_-]/gu, '_') + '_송장등록_' + runId + '_' + sha.slice(0, 8) + '.xlsx';
  const registrationRows = units.map(({ provider, store, productOrderId, trackingNumber, deliveryCompanyCode }) =>
    ({ provider, store, productOrderId, trackingNumber, deliveryCompanyCode }));
  db.prepare(`INSERT INTO channel_registration_files (run_id,account_id,filename,rows_json,sha256,content)
    VALUES (?,?,?,?,?,?) ON CONFLICT(run_id,account_id,sha256) DO NOTHING`)
    .run(runId, account.id, filename, JSON.stringify(registrationRows), sha, buffer);
  return { filename, contentType, buffer, registrationRows };
}

export function registrationFiles(db, runId, accounts) {
  return db.prepare(`SELECT id, account_id AS accountId, filename, created_at AS createdAt, json_array_length(rows_json) AS count
    FROM channel_registration_files WHERE run_id=? AND account_id IN (SELECT value FROM json_each(?)) ORDER BY id DESC`)
    .all(runId, JSON.stringify(accounts.map(a => a.id)));
}

export function storedRegistrationFile(db, runId, accounts, fileId) {
  const file = db.prepare(`SELECT * FROM channel_registration_files WHERE run_id=? AND id=?
    AND account_id IN (SELECT value FROM json_each(?))`).get(runId, fileId, JSON.stringify(accounts.map(a => a.id)));
  if (!file) throw problem('해당 판매처의 보관 엑셀을 찾을 수 없습니다.', 404);
  return { filename: file.filename, contentType, buffer: Buffer.from(file.content), registrationRows: JSON.parse(file.rows_json) };
}
