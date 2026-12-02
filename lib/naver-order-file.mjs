import path from 'node:path';
import { createHash } from 'node:crypto';
import * as XLSX from 'xlsx';
import { unlockNaverFiles } from './invoices.mjs';

const text = value => value == null ? '' : String(value).trim();
const compact = value => text(value).normalize('NFC').replace(/\s/gu, '');
const present = value => !/^(?:-|없음|미입력)?$/.test(text(value));
const digest = value => createHash('sha256').update(value).digest('hex');
const officeSignature = Buffer.from('d0cf11e0a1b11ae1', 'hex');
const zipSignature = Buffer.from('504b0304', 'hex');
const invalid = (message, code) => Object.assign(new Error(message), { status: 400, ...(code ? { code } : {}) });
const required = ['상품주문번호', '주문번호', '상품명', '주문상태', '수량', '수취인명', '통합배송지'];
const statuses = new Map([
  ['발송대기', 'PAYED'], ['결제완료', 'PAYED'], ['배송중', 'DELIVERING'], ['배송완료', 'DELIVERED'],
  ['구매확정', 'PURCHASE_DECIDED'], ['취소', 'CANCELED'], ['취소완료', 'CANCELED'], ['반품완료', 'RETURNED'],
]);
const closedStatuses = new Set(['DELIVERING', 'DELIVERED', 'PURCHASE_DECIDED', 'EXCHANGED', 'CANCELED',
  'CANCELED_BY_NOPAYMENT', 'RETURNED', '발송완료', '출고완료']);
const claimStatuses = new Map([
  ['취소요청', 'CANCEL_REQUEST'], ['취소처리중', 'CANCELING'], ['취소완료', 'CANCEL_DONE'],
  ['반품요청', 'RETURN_REQUEST'], ['반품완료', 'RETURN_DONE'], ['교환요청', 'EXCHANGE_REQUEST'], ['교환완료', 'EXCHANGE_DONE'],
]);
const amountColumns = {
  unitPrice: '상품가격', optionPrice: '옵션가격', paymentAmount: '최종 상품별 총 주문금액',
  productDiscountAmount: '최종 상품별 할인액', sellerDiscountAmount: '판매자 부담 할인액',
  shippingFeeAmount: '배송비 합계', shippingExtraAmount: '제주/도서 추가배송비', shippingDiscountAmount: '배송비 할인액',
  paymentCommissionAmount: '네이버페이 주문관리 수수료', saleCommissionAmount: '매출연동 수수료', expectedSettlementAmount: '정산예정금액',
};

function identifier(value, label) {
  const id = text(value);
  if ((typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0 || value > 999999999999999))
    || !/^[A-Za-z0-9_-]{1,150}$/.test(id) || /^\d+[eE][+-]?\d+$/.test(id)) {
    throw invalid(label + '를 확인해 주세요. 긴 번호는 엑셀에서 텍스트로 저장해야 합니다.');
  }
  return id;
}

function integer(value, label) {
  if (!present(value)) return null;
  const raw = text(value);
  const number = typeof value === 'number' ? value : /^-?(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(raw) ? Number(raw.replaceAll(',', '')) : NaN;
  if (!Number.isSafeInteger(number)) throw invalid(label + '의 원본 값을 확인해 주세요.');
  return number;
}

function orderDate(value, date1904, label) {
  if (!present(value)) return null;
  const pad = number => String(number).padStart(2, '0');
  let raw = text(value);
  if (typeof value === 'number') {
    const parts = XLSX.SSF.parse_date_code(value, { date1904 });
    if (parts) raw = parts.y + '-' + pad(parts.m) + '-' + pad(parts.d) + ' ' + pad(parts.H) + ':' + pad(parts.M) + ':' + pad(parts.S);
  }
  const match = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(raw);
  if (match) {
    const [, year, month, day, hour = '00', minute = '00', second = '00', fraction = '', zone = '+09:00'] = match;
    const date = year + '-' + pad(month) + '-' + pad(day);
    const dayUtc = Date.parse(date + 'T00:00:00Z');
    const timestamp = Date.parse(date + 'T' + pad(hour) + ':' + minute + ':' + second + fraction + zone);
    if (Number.isFinite(timestamp) && Number.isFinite(dayUtc) && Number(hour) < 24 && new Date(dayUtc).toISOString().slice(0, 10) === date) {
      return new Date(timestamp).toISOString();
    }
  }
  throw invalid(label + '을 확인해 주세요.');
}

function readOrder(read, source, date1904) {
  const productOrderId = identifier(read('상품주문번호'), '상품주문번호'), orderId = identifier(read('주문번호'), '주문번호');
  const quantity = integer(read('수량'), '수량'), productName = text(read('상품명')), optionName = text(read('옵션정보'));
  const rawStatus = compact(read('주문상태')), detail = compact(read('주문세부상태'));
  if (!productName || !rawStatus || quantity === null || quantity < 0) throw invalid('상품명·주문상태·수량을 확인해 주세요.');
  const status = statuses.get(rawStatus) || rawStatus;
  const claim = compact(read('클레임상태')) || detail;
  const claimStatus = claimStatuses.get(claim) || (/^(?:CANCEL|RETURN|EXCHANGE)_/.test(claim) ? claim : '');
  const place = compact(read('발주상태')) || detail;
  const confirmed = present(read('발주확인일')) || ['OK', '발주확인', '발주완료'].includes(place);
  const placeOrderStatus = confirmed ? 'OK' : 'NOT_YET';
  const shipped = closedStatuses.has(status) || present(read('발송처리일')) || /^(?:CANCEL_DONE|ADMIN_CANCEL_DONE|RETURN_DONE)$/.test(claimStatus);
  const hasClaim = Boolean(claimStatus) || /취소|반품|교환/.test(claim);
  const state = shipped ? 'closed' : status === 'PAYED' && quantity > 0 && !hasClaim && !present(read('송장번호')) ? 'pending' : 'hold';
  const financial = { orderedQuantity: quantity, ...Object.fromEntries(Object.entries(amountColumns)
    .map(([key, column]) => [key, integer(read(column), column)])) };
  if (financial.unitPrice !== null && financial.optionPrice !== null) {
    const total = (financial.unitPrice + financial.optionPrice) * quantity;
    if (Number.isSafeInteger(total)) financial.productAmount = total;
  }
  const orderedAt = orderDate(read('주문일시'), date1904, '주문일시'), paidAt = orderDate(read('결제일'), date1904, '결제일');
  const postal = read('우편번호'), shippingMemo = text(read('배송메세지') ?? read('배송메시지'));
  const shippingAddress = { name: text(read('수취인명')), tel1: text(read('수취인연락처1')), tel2: text(read('수취인연락처2')),
    baseAddress: text(read('통합배송지')), detailedAddress: '', zipCode: typeof postal === 'number' ? text(postal).padStart(5, '0') : text(postal) };
  const product = { productOrderId, productName, shippingAddress, shippingMemo, productOrderStatus: status, placeOrderStatus,
    claimStatus, remainQuantity: quantity, remainProductAmount: financial.productAmount ?? null };
  return { productOrderId, orderId, status, state, placeOrderStatus, claimStatus, quantity, orderedAt, paidAt, financial,
    originalName: productName, productName, optionName, externalProductId: text(read('상품번호')), sellerProductCode: text(read('판매자 상품코드')),
    sellerOptionCode: text(read('옵션관리코드')), shippingGroupId: text(read('배송비 묶음번호')),
    sourcePayload: { ...source, content: { order: { orderId, orderDate: orderedAt, paymentDate: paidAt }, productOrder: product } } };
}

export async function parseNaverOrderFile(file, password = '') {
  const filename = path.basename(text(file?.originalname || file?.name));
  const buffer = file?.buffer;
  const excelSignature = Buffer.isBuffer(buffer) && (buffer.subarray(0, officeSignature.length).equals(officeSignature)
    || buffer.subarray(0, zipSignature.length).equals(zipSignature));
  if (!/\.xlsx?$/iu.test(filename) || !excelSignature) {
    throw invalid('네이버 주문 .xls 또는 .xlsx 파일을 선택해 주세요.');
  }
  if (typeof password !== 'string' || password.length > 255) throw invalid('네이버 주문 파일 암호는 255자 이내로 입력해 주세요.');
  let workbook;
  try {
    const [readable] = await unlockNaverFiles([file], password);
    workbook = XLSX.read(readable.readBuffer || readable.buffer, { type: 'buffer', cellDates: false });
  } catch (error) {
    if (error.code === 'invoice_source_password_required' || (!password && /password|encrypt/i.test(error.message))) {
      throw invalid('네이버 주문 파일의 암호를 입력해 주세요.', 'naver_order_password_required');
    }
    if (error.code === 'invoice_source_password_invalid' || (password && /password|encrypt/i.test(error.message))) {
      throw invalid('네이버 주문 파일의 암호가 맞는지 확인해 주세요.', 'naver_order_password_invalid');
    }
    throw invalid('네이버 주문 엑셀을 읽을 수 없습니다.');
  }
  const orders = [], identities = new Set(), archiveSha256 = digest(buffer);
  let matchedSheet = false;
  for (const sheet of workbook.SheetNames) {
    const tab = workbook.Sheets[sheet];
    const rows = XLSX.utils.sheet_to_json(tab, { header: 1, defval: null, raw: true, blankrows: true });
    const headerIndex = rows.slice(0, 20).findIndex(row => {
      const names = new Set(row.map(compact));
      return required.every(name => names.has(name));
    });
    if (headerIndex < 0) continue;
    matchedSheet = true;
    const headers = rows[headerIndex], columns = headers.map(compact), offsets = new Map();
    for (const [index, column] of columns.entries()) {
      if (!column) continue;
      if (offsets.has(column)) throw invalid('네이버 주문 엑셀에 같은 열 이름이 두 개 이상 있습니다.');
      offsets.set(column, index);
    }
    const rowNumber = tab['!ref'] ? XLSX.utils.decode_range(tab['!ref']).s.r + 1 : 1;
    for (let index = headerIndex + 1; index < rows.length; index++) {
      const values = rows[index];
      if (!values.some(value => text(value))) continue;
      const row = rowNumber + index;
      const location = { filename, archiveSha256, sheet, row };
      const source = { location, headers, values, evidenceHash: digest(JSON.stringify([headers, values])) };
      let order;
      try { order = readOrder(column => values[offsets.get(compact(column))] ?? null, source, Boolean(workbook.Workbook?.WBProps?.date1904)); }
      catch (error) { throw invalid('네이버 주문 파일 ' + row + '행: ' + error.message); }
      if (identities.has(order.productOrderId)) throw invalid('네이버 주문 파일 ' + row + '행의 상품주문번호가 중복됩니다.');
      identities.add(order.productOrderId);
      orders.push(order);
    }
  }
  if (!matchedSheet) throw invalid('네이버 주문 엑셀에 필요한 주문·배송·상품 열을 찾을 수 없습니다. 스마트스토어 발주발송관리 주문 파일을 선택해 주세요.');
  if (!orders.length) throw invalid('네이버 주문 엑셀에 저장할 주문 행이 없습니다.');
  return orders;
}
