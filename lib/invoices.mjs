import { readManualDispatchTracking, setManualDispatchTracking } from './manual-dispatch-tracking.mjs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import * as XLSX from 'xlsx';
import officeCrypto from 'officecrypto-tool';
import { transaction } from './database.mjs';
import { carrierLabelClaims, carrierLabelSourceRows, indexInvoiceCarrierFile } from './carrier-label-evidence.mjs';
import { dispatchCancellationStates } from './dispatch-cancellations.mjs';
import { dispatchCompletionActions, getDispatchCompletion, pendingDispatchBoxIds } from './dispatch-completion.mjs';
import { isNaverReturn, normalizeNaverOrderStatus, recordNaverOrderStatuses } from './order-channel-status.mjs';
import { shippedNaverStatuses as registeredStatuses } from './naver.mjs';
import { dispatchBoxId, dispatchReference } from './dispatch-reference.mjs';
import { channelUnits } from './channels/units.mjs';
import { invoiceAddressConfirmed, invoiceAddressKey, invoiceAddressVerdict, reviewInvoiceAddresses, saveInvoiceAddressConfirmation } from './invoice-address-review.mjs';
import { shippingAddressFromSource, shippingContact } from './shipping-contact.mjs';

export const CARRIERS = [
  { code: 'KGB', name: '로젠택배' }, { code: 'CJGLS', name: 'CJ대한통운' },
  { code: 'HANJIN', name: '한진택배' }, { code: 'HYUNDAI', name: '롯데택배' }, { code: 'EPOST', name: '우체국택배' },
];
const text = value => value == null ? '' : String(value).trim();
const compact = value => text(value).normalize('NFC').replace(/\s/g, '');
const phone = value => text(value).replace(/[^0-9*]/g, '');
const withRecipient = (record, source) => Object.defineProperties(record, Object.fromEntries(['recipient', 'phone', 'address']
  .map(key => [key, { value: source[key] || '', enumerable: false }])));
const hash = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
const idText = value => typeof value === 'number' ? Number.isSafeInteger(value) && value >= 0 ? String(value) : ''
  : typeof value === 'string' && /^[\w-]+$/.test(value.trim()) && !/^\d+[eE][+-]?\d+$/.test(value.trim()) ? value.trim() : '';
const integer = value => (typeof value === 'number' || /^\d+$/.test(text(value))) && Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null;
const issue = (issues, kind, message, extra = {}) => {
  const key = hash([kind, extra.productOrderId || '', extra.internalId || '', extra.source || '']).slice(0, 24);
  if (!issues.some(item => item.key === key)) issues.push({ key, kind, message, blocking: false, resolved: false, note: '', ...extra });
};
const columns = row => names => names.map(name => row.findIndex(cell => compact(cell) === name)).find(index => index >= 0) ?? -1;
const naverChannel = /^(네이버|네이버스마트스토어|스마트스토어|naver)$/i;
const canceled = value => /^(CANCELED|CANCELLED|RETURNED|취소|취소완료|반품완료)$/.test(compact(value));
const matchingVersion = 'final-naver-all-dates-v3';
const collectedTargets = 'collected_orders';
const naverNotApplicable = value => /^\d{8}-\d{7}$/.test(value);
const shipmentType = value => /^\[맞교환\]/.test(text(value)) ? 'exchange' : 'sale';
const sourceDay = value => new Date(new Date(value).getTime() + 9 * 3600000).toISOString().slice(0, 10);
class InvoiceStatusError extends Error {}

function courierIdReason(parcel) {
  const problems = [['주문번호', parcel.originalInternalId, parcel.internalId],
    ['송장번호', parcel.originalTrackingNumberValue, parcel.trackingNumber]].filter(([, , valid]) => !valid);
  const parts = problems.map(([label, original], index) => label + '가 ' + (text(original)
    ? index === problems.length - 1 ? '유효하지 않아' : '유효하지 않고'
    : index === problems.length - 1 ? '비어 있어' : '비어 있고'));
  return '택배사 파일의 ' + parts.join(' ') + ' 확인한 주문에 연결하지 못했습니다.';
}

export async function unlockNaverFiles(files, password = '') {
  if (typeof password !== 'string' || password.length > 255) throw new Error('네이버 파일 암호는 255자 이내로 입력해 주세요.');
  const prepared = [];
  for (const file of files) {
    let encrypted = false;
    try { encrypted = officeCrypto.isEncrypted(file.buffer); } catch { /* 손상된 파일은 기존 엑셀 읽기에서 안내합니다. */ }
    if (!encrypted) { prepared.push(file); continue; }
    const label = `① 네이버 주문파일 ‘${path.basename(file.originalname || file.name || '')}’`;
    if (!password) throw Object.assign(new Error(`${label}에 암호가 설정되어 있습니다. 네이버 파일 암호를 입력해 주세요.`),
      { code: 'invoice_source_password_required' });
    try { prepared.push({ ...file, readBuffer: await officeCrypto.decrypt(file.buffer, { password }) }); }
    catch { throw Object.assign(new Error(`${label}의 암호를 해제하지 못했습니다. 입력한 파일 암호가 맞는지 확인해 주세요.`),
      { code: 'invoice_source_password_invalid' }); }
  }
  return prepared;
}

export async function classifyInvoiceFiles(files, password = '') {
  const prepared = await unlockNaverFiles(files, password), naverFiles = [], courierFiles = [];
  for (const file of prepared) {
    let workbook;
    try { workbook = XLSX.read(file.readBuffer || file.buffer, { type: 'buffer', cellDates: false }); }
    catch { throw new Error('첨부한 엑셀을 읽을 수 없습니다. 파일 형식과 암호를 확인해 주세요.'); }
    const roles = new Set();
    for (const name of workbook.SheetNames) {
      const raw = XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, raw: true, defval: null, blankrows: true });
      for (const row of raw.slice(0, 20)) {
        const col = columns(row);
        if (col(['주문번호']) < 0) continue;
        if (col(['상품주문번호']) >= 0) roles.add('naver');
        if (col(['운송장번호', '송장번호']) >= 0 && col(['상품주문번호']) < 0) roles.add('courier');
      }
    }
    if (roles.size !== 1) throw new Error('네이버 주문 원본과 택배사 송장 파일을 헤더로 구분할 수 없습니다. 각각의 원본 엑셀을 첨부해 주세요.');
    if (roles.has('naver')) naverFiles.push(file);
    else {
      if (file.readBuffer) throw new Error('택배사 송장 파일은 엑셀에서 암호를 해제한 복사본을 첨부해 주세요.');
      courierFiles.push(file);
    }
  }
  if (!courierFiles.length) throw new Error('로젠 출력완료 엑셀을 첨부해 주세요.');
  return { naverFiles, courierFiles };
}

function inputFiles(files, kind) {
  if (!Array.isArray(files) || !files.length) throw new Error(kind === 'naver' ? '네이버 주문 원본 파일을 선택해 주세요.' : '택배사 송장 파일을 선택해 주세요.');
  const unique = new Map();
  for (const file of files) {
    const name = path.basename(file.originalname || file.name || '');
    if (!/\.xlsx?$/i.test(name) || !file.buffer?.length) throw new Error('내용이 있는 .xls 또는 .xlsx 파일을 선택해 주세요.');
    const buffer = Buffer.from(file.buffer), sha256 = hash(buffer);
    if (!unique.has(sha256)) unique.set(sha256, { kind, name, buffer, sha256, readBuffer: file.readBuffer });
  }
  return [...unique.values()];
}

function parseInputs(files, issues) {
  const products = new Map(), parcels = [];
  const rowCounts = { naver: 0, courier: 0 };
  for (const file of files) {
    let workbook;
    try { workbook = XLSX.read(file.readBuffer || file.buffer, { type: 'buffer', cellDates: false }); }
    catch (error) {
      const label = file.kind === 'naver' ? '① 네이버 주문파일' : '③ 택배사 송장파일';
      if (/password|encrypt/i.test(error.message)) {
        throw new Error(`${label} ‘${file.name}’에 암호가 설정되어 있습니다. ${file.kind === 'naver' ? '네이버 파일 암호를 입력해 주세요.' : '엑셀에서 암호를 해제한 복사본을 저장해 업로드해 주세요.'}`);
      }
      throw new Error(`${label} ‘${file.name}’을 읽을 수 없습니다. 엑셀에서 파일이 정상적으로 열리는지 확인해 주세요.`);
    }
    let found = false;
    for (const sheetName of workbook.SheetNames) {
      const raw = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, raw: true, defval: null, blankrows: true });
      const headerIndex = raw.slice(0, 20).findIndex(row => {
        const col = columns(row);
        return col(['주문번호']) >= 0 && col(file.kind === 'naver' ? ['상품주문번호'] : ['운송장번호', '송장번호']) >= 0;
      });
      if (headerIndex < 0) continue;
      found = true;
      const headers = raw[headerIndex], col = columns(headers), order = col(['주문번호']);
      const subheaders = raw[headerIndex + 1] || [];
      const recipientColumns = headers.flatMap((value, index) => compact(value) === '수하인' ? [index] : []);
      const groupedRecipient = file.kind === 'courier' && recipientColumns.length > 1
        && recipientColumns.some(index => compact(subheaders[index]) === '이름')
        && recipientColumns.some(index => compact(subheaders[index]) === '주소');
      const recipientCol = names => groupedRecipient
        ? names.map(name => recipientColumns.find(index => compact(subheaders[index]) === name)).find(index => index !== undefined) ?? -1
        : col(names);
      const recipientName = recipientCol(['수취인명', '이름', '수하인']);
      const recipientPhone = recipientCol(['전화', '전화번호', '휴대폰']);
      const recipientAddress = recipientCol(['주소']), recipientDetail = groupedRecipient ? recipientCol(['상세주소']) : -1;
      const number = col(file.kind === 'naver' ? ['상품주문번호'] : ['운송장번호', '송장번호']);
      for (let r = headerIndex + (groupedRecipient ? 2 : 1); r < raw.length; r++) {
        const cells = raw[r], productName = text(cells[col(file.kind === 'naver' ? ['상품명'] : ['물품명', '상품명'])]);
        if (compact(cells[number]) === compact(raw[headerIndex][number])) continue;
        if (!text(cells[number]) && !text(cells[order]) && !productName
          && !text(cells[col(['수취인명', '수취인', '받는분', '이름', '수하인'])])
          && !text(cells[col(['수취인연락처1', '연락처1', '전화번호', '전화'])])
          && !text(cells[col(['통합배송지', '수취인전체주소', '주소', '배송지주소'])])) continue;
        rowCounts[file.kind]++;
        const source = { sourceFile: file.name, sourceSheet: sheetName, sourceRow: r + 1, fileHash: file.sha256 };
        const orderId = idText(cells[order]), numberId = idText(cells[number]);
        if (!orderId || !numberId) {
          const message = file.kind === 'courier' ? courierIdReason({ internalId: orderId, trackingNumber: numberId,
            originalInternalId: text(cells[order]), originalTrackingNumberValue: text(cells[number]) })
            : '번호가 비어 있거나 숫자 정밀도를 확인할 수 없는 행이 있어 자동 연결하지 않았습니다.';
          issue(issues, 'invalid_' + file.kind + '_id', message,
            { source, ...(file.kind === 'courier' && orderId ? { internalId: orderId } : {}) });
          if (file.kind === 'naver') continue;
        }
        if (file.kind === 'naver') {
          if (naverNotApplicable(orderId)) issue(issues, 'invalid_naver_order', '네이버 주문번호로 조회할 수 없는 형식입니다. 원본 주문번호를 확인해 주세요.', { productOrderId: numberId, blocking: true });
          const quantity = integer(cells[col(['수량'])]);
          if (quantity === null || quantity < 1) throw new Error('네이버 주문 원본의 상품 수량을 확인해 주세요.');
          const record = { productOrderId: numberId, orderId, quantity, productName, optionName: text(cells[col(['옵션정보', '옵션'])]),
            recipient: text(cells[col(['수취인명', '수취인', '받는분'])]), phone: text(cells[col(['수취인연락처1', '연락처1', '전화번호'])]),
            address: text(cells[col(['통합배송지', '수취인전체주소', '주소', '배송지주소'])]),
            status: text(cells[col(['주문상태'])]), detailStatus: text(cells[col(['주문세부상태'])]),
            sourceTrackingNumber: idText(cells[col(['송장번호', '운송장번호'])]),
            sourceCarrier: text(cells[col(['택배사'])]), sources: [source] };
          const prior = products.get(numberId);
          if (prior) {
            const comparable = item => JSON.stringify({ ...item, sources: [] });
            if (comparable(prior) !== comparable(record)) issue(issues, 'naver_conflict', '같은 상품주문번호의 네이버 원본 내용이 서로 다릅니다.', { productOrderId: numberId, blocking: true });
            prior.sources.push(source);
          } else products.set(numberId, record);
        } else {
          const roundValue = cells[col(['차수'])], issued = integer(cells[col(['발행횟수'])]);
          const printValue = cells[col(['출력시간'])];
          const printedAt = typeof printValue === 'number' && XLSX.SSF.parse_date_code(printValue)
            ? (() => { const d = XLSX.SSF.parse_date_code(printValue); return printValue < 1
              ? [d.H, d.M, d.S].map(value => String(value).padStart(2, '0')).join(':')
              : new Date(Date.UTC(d.y, d.m - 1, d.d, d.H, d.M, d.S)).toISOString(); })()
            : text(printValue);
          parcels.push({ internalId: orderId, trackingNumber: numberId, validIds: Boolean(orderId && numberId),
            originalInternalId: text(cells[order]), originalTrackingNumberValue: text(cells[number]), round: text(roundValue),
            originalTrackingNumber: idText(cells[col(['원송장번호'])]), issueCount: issued, printedAt,
            recipient: text(cells[recipientName]), phone: text(cells[recipientPhone]),
            address: [text(cells[recipientAddress]), text(cells[recipientDetail])].filter(Boolean).join(' '), source });
        }
      }
    }
    if (!found) throw new Error(file.kind === 'naver' ? '네이버 원본의 상품주문번호·주문번호 컬럼을 찾을 수 없습니다.' : '택배사 원본의 운송장번호·주문번호 컬럼을 찾을 수 없습니다.');
  }
  if (files.some(file => file.kind === 'naver') && !rowCounts.naver) throw new Error('네이버 주문 원본에 상품주문 행이 없습니다.');
  if (files.some(file => file.kind === 'courier') && !rowCounts.courier) throw new Error('택배사 송장 파일에 주문 행이 없습니다.');
  return { products: [...products.values()], parcels };
}

export function readCourierShipmentRows(file) {
  return parseInputs(inputFiles(file ? [file] : [], 'courier'), []).parcels;
}

function legacyRows(db, { batchIds, rowIds, includeDeleted = false } = {}) {
  const rows = db.prepare(`SELECT r.id, r.batch_id, r.sheet_id, r.source_row, r.original_name, r.cleaned_name,
    r.is_deleted, b.is_deleted AS batch_deleted, b.created_at AS batch_created_at,
    s.file_id, s.source_file, s.source_sheet FROM rows r JOIN batches b ON b.id = r.batch_id
    JOIN sheets s ON s.id = r.sheet_id WHERE ${includeDeleted ? '1=1' : 'b.is_deleted = 0 AND r.is_deleted = 0'}
    ${batchIds ? `AND b.id IN (${batchIds.map(() => '?').join(',') || 'NULL'})` : ''} ORDER BY r.id`).all(...(batchIds || []));
  const sheets = new Map(), result = [];
  for (const row of rows) {
    if (!sheets.has(row.sheet_id)) {
      const saved = db.prepare('SELECT raw_json, header_index FROM sheets WHERE id = ?').get(row.sheet_id);
      const raw = JSON.parse(saved.raw_json), col = columns(raw[saved.header_index] || []);
      sheets.set(row.sheet_id, { raw, order: col(['체결번호']), internal: col(['내부출고번호', '내부주문번호', '출고번호', '주문번호']),
        recipient: col(['수취인명', '수취인', '송화주', '받는분']), phone: col(['수취인연락처1', '전화번호', '연락처1']),
        address: col(['통합배송지', '수취인전체주소', '주소']), quantity: col(['수량']),
        channel: col(['판매채널', '채널', '몰']), shop: col(['쇼핑몰']) });
    }
    const fields = sheets.get(row.sheet_id);
    if (rowIds && !rowIds.includes(row.id)) continue;
    const cells = fields.raw[row.source_row - 1] || [];
    const channel = compact(cells[fields.channel]), shop = compact(cells[fields.shop]);
    const supported = !channel || naverChannel.test(channel);
    const knownOtherMall = /쿠팡|coupang|11번가|11st|G마켓|gmarket|옥션|auction|위메프|티몬|롯데온|SSG|카카오|지그재그|에이블리/i.test(shop);
    const provider = /쿠팡|coupang/i.test(channel || shop) ? 'coupang' : knownOtherMall ? shop
      : naverChannel.test(channel || shop) ? 'naver' : text(cells[fields.channel]);
    const numberProblems = [['내부 출고번호', fields.internal], ['네이버 주문번호', fields.order]].flatMap(([label, column]) => {
      if (column < 0) return [`${label} 열을 찾을 수 없습니다.`];
      const value = cells[column], field = `${label}(${XLSX.utils.encode_col(column)}열)`;
      if (idText(value)) return [];
      if (!text(value)) return [`${field}가 비어 있습니다.`];
      if (typeof value === 'number' && !Number.isSafeInteger(value)) {
        return [`${field}가 숫자로 저장되어 원래 번호를 정확히 확인할 수 없습니다. 번호를 텍스트로 저장한 원본을 사용해 주세요.`];
      }
      return [`${field}의 형식이 올바르지 않습니다.`];
    });
    const orderId = idText(cells[fields.order]);
    result.push({ internalId: idText(cells[fields.internal]), orderId, naverApplicable: !naverNotApplicable(orderId),
      numberProblems,
      provider, supported: supported && !knownOtherMall, deleted: Boolean(row.is_deleted || row.batch_deleted),
      recipient: text(cells[fields.recipient]), phone: text(cells[fields.phone]), address: text(cells[fields.address]), quantity: integer(cells[fields.quantity]),
      originalName: row.original_name, cleanedName: row.cleaned_name, shipmentType: shipmentType(row.original_name),
      source: { rowId: row.id, batchId: row.batch_id, sheetId: row.sheet_id, fileId: row.file_id,
        sourceFile: row.source_file, sourceSheet: row.source_sheet, sourceRow: row.source_row, batchCreatedAt: row.batch_created_at } });
  }
  return result;
}

function dispatchInvoiceRows(db, boxIds, store) {
  if (!boxIds?.length) return [];
  return db.prepare(`SELECT b.id AS box_id, b.registered_at, b.recipient, b.contact_phone, b.shipping_json,
    d.order_item_id, d.provider, d.product_order_id, d.quantity, d.name, d.shipment_type, o.store, o.order_id, s.source_json,
    EXISTS(SELECT 1 FROM order_exchanges e WHERE e.order_item_id = d.order_item_id) AS direct_exchange,
    (SELECT count(*) FROM active_dispatch_items allocation WHERE allocation.order_item_id = d.order_item_id
      AND allocation.shipment_type <> 'exchange') AS box_count,
    EXISTS(SELECT 1 FROM order_dispatch_cancellations c WHERE c.dispatch_box_id = b.id
      AND c.dispatch_state IN ('hold', 'canceled')) AS blocked,
    EXISTS(SELECT 1 FROM order_dispatch_items line JOIN order_intake_items item ON item.id = line.order_item_id
      WHERE line.dispatch_box_id = b.id AND (item.manual_canceled = 1 OR item.dispatch_hold = 1 OR item.is_deleted = 1)) AS collected_blocked
    FROM active_dispatch_boxes b JOIN order_dispatch_items d ON d.dispatch_box_id = b.id
    JOIN order_intake_items o ON o.id = d.order_item_id AND o.provider = d.provider AND o.product_order_id = d.product_order_id
    LEFT JOIN order_intake_snapshots s ON s.id = (
      SELECT snapshot.id FROM order_intake_snapshots snapshot WHERE snapshot.item_id = d.order_item_id
        AND snapshot.recorded_at <= b.registered_at ORDER BY snapshot.recorded_at DESC, snapshot.id DESC LIMIT 1
    ) WHERE b.id IN (SELECT value FROM json_each(?)) ORDER BY b.registered_at, b.id, d.order_item_id`).all(JSON.stringify(boxIds)).map(row => {
    const orderAddress = shippingAddressFromSource(row.source_json ? JSON.parse(row.source_json) : null);
    const address = row.shipping_json ? JSON.parse(row.shipping_json) : orderAddress;
    const orderDestination = row.shipping_json ? { recipient: text(orderAddress?.name), phone: shippingContact(orderAddress).phone,
      address: shippingAddressText(orderAddress) } : null;
    return { internalId: dispatchReference(sourceDay(row.registered_at), row.box_id), orderId: row.order_id, productOrderId: row.product_order_id,
      supported: row.provider === 'naver' && (store === 'default' || row.store === store), provider: row.provider, store: row.store,
      naverApplicable: !naverNotApplicable(row.order_id), blocked: Boolean(row.blocked), collectedBlocked: Boolean(row.collected_blocked), shipmentType: row.shipment_type,
      directExchange: Boolean(row.direct_exchange),
      orderItemId: row.order_item_id, boxCount: row.box_count,
      recipient: row.recipient, phone: row.contact_phone || shippingContact(address).phone,
      address: shippingAddressText(address), orderDestination,
      quantity: row.quantity, originalName: row.name, cleanedName: row.name, numberProblems: [],
      source: { rowId: `dispatch-${row.box_id}-${row.order_item_id}`, dispatchBoxId: row.box_id, batchId: null, batchCreatedAt: row.registered_at } };
  });
}

function addRevertedDispatchIssues(db, parcels, issues) {
  const boxIds = [...new Set(parcels.map(row => dispatchBoxId(row.internalId)).filter(Boolean))];
  if (!boxIds.length) return new Set();
  const refs = new Set(db.prepare(`SELECT id, registered_at FROM order_dispatch_boxes WHERE reverted_at IS NOT NULL
    AND id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(boxIds))
    .map(box => dispatchReference(sourceDay(box.registered_at), box.id)));
  for (const { internalId, source } of parcels.filter(row => refs.has(row.internalId))) {
    issue(issues, 'reverted_dispatch', '출고 등록을 되돌린 상자입니다. 다시 등록한 상자의 로젠 엑셀로 출력해 주세요.', { internalId, source });
  }
  return refs;
}

function invoiceSavedRows(db, run) {
  const scope = JSON.parse(run.scope_json || '{}');
  return [...legacyRows(db), ...dispatchInvoiceRows(db, scope.dispatchBoxIds, run.store)];
}

const matchesProduct = (row, product) => row.orderId === product.orderId
  && (!row.source.dispatchBoxId || row.productOrderId === product.productOrderId);

const shippingAddressText = address => [text(address?.baseAddress), text(address?.detailedAddress)].filter(Boolean).join(' ');
const contactEvidence = address => [compact(address.recipient), phone(address.phone), compact(address.address)];
function sameContact(first, second) {
  const expected = contactEvidence(second);
  return contactEvidence(first).every((value, index) => value === expected[index]);
}

function completeSplitBoxDestinations(product, rows) {
  return rows.length > 1
    && new Set(rows.map(row => row.internalId)).size === rows.length
    && rows.every(row => row.source.dispatchBoxId && matchesProduct(row, product) && row.supported && row.naverApplicable
      && row.shipmentType !== 'exchange' && row.orderItemId === rows[0].orderItemId && row.boxCount === rows.length
      && contactEvidence(row.orderDestination || row).every(Boolean) && sameContact(row.orderDestination || row, product))
    && rows.reduce((quantity, row) => quantity + row.quantity, 0) === product.quantity;
}

function boxAddressVerdict(db, parcel, box) {
  if (!box || parcel.internalId !== box.internalId || !parcel.recipient || !parcel.phone || !parcel.address || !box.address) return 'uncertain';
  if (!courierNameAndPhoneMatch(parcel, box)) return 'different';
  if (differentVisibleUnit(parcel.address, box.address)) return 'different';
  if (courierAddressMatches(parcel, box)) return 'same';
  if (invoiceAddressConfirmed(db, staffAddressKey(parcel, box))) return 'same';
  return invoiceAddressVerdict(db, invoiceAddressKey(parcel, box)) || 'uncertain';
}

function staffAddressKey(parcel, box) {
  return hash([invoiceAddressKey(parcel, box), compact(parcel.recipient), phone(parcel.phone), compact(box.recipient), phone(box.phone)]);
}

function differentVisibleUnit(observed, expected) {
  const unit = address => address.match(/(?:^|\s)(\d+)\s*동\s*(\d+)\s*호(?=$|\s)/u)?.slice(1);
  const left = unit(observed), right = unit(expected);
  return Boolean(left && right && left.some((value, index) => value !== right[index]));
}

function parcelMatchesBox(db, parcel, box) {
  return parcel.valid === true && boxAddressVerdict(db, parcel, box) === 'same';
}

function hasMaskedCoupangAddressEvidence(parcel, box) {
  const main = parcel.address.split('(')[0];
  const area = main.match(/^\s*([^\s*]+\s+[^\s*]+)\s/u)?.[1];
  const road = /(?:^|\s)([^\s(),*]+(?:로|길))(?=\s|$)/u;
  if (!parcel.address.includes('*') || !area || !road.test(main) || !courierAddressMatches({ address: area + ' *' }, box)
    || phone(parcel.phone).replaceAll('*', '').length < 4 || !compact(parcel.recipient).replaceAll('*', '')
    || !courierNameAndPhoneMatch(parcel, box)) return false;
  const roadNumber = /(?:^|\s)([^\s(),*]+(?:로|길))\s+(\d+(?:-\d+)?)(?=[\s(,]|$)/u;
  const courier = main.match(roadNumber), saved = box.address.match(roadNumber);
  return !courier || !saved || courier[1] === saved[1] && courier[2] === saved[2];
}

function boxAddressWarning(db, labels, box) {
  return labels.some(label => boxAddressVerdict(db, label, box) === 'different')
    ? '택배사 파일의 수취 정보가 등록한 상자 배송지와 다릅니다.'
    : '택배사 파일의 주소가 등록한 상자와 같은 배송지인지 확인해 주세요.';
}

function addressConfirmationEvidence(warning, item, dispatch, parcels, issues) {
  if (!item || item.superseded || item.decision === 'exclude') return null;
  if (issues.some(other => item.issues.includes(other.key) && other.blocking
    && other.kind !== 'box_recipient_mismatch' && !registrationOnlyWarning(other))) return null;
  const box = dispatch.find(row => row.internalId === warning.internalId && matchesProduct(row, item)
    && item.sourceRows.some(source => source.rowId === row.source.rowId));
  if (!box?.supported || !box.naverApplicable || box.blocked || box.collectedBlocked || box.shipmentType === 'exchange') return null;
  const labels = item.physicalShipments.filter(parcel => parcel.internalId === box.internalId && parcel.valid !== false);
  const [label] = labels;
  if (labels.length !== 1 || label.valid !== true || !label.recipient || !label.phone || !label.address || !box.address
    || !courierNameAndPhoneMatch(label, box) || differentVisibleUnit(label.address, box.address)) return null;
  const key = staffAddressKey(label, box);
  const sourceRows = parcels.filter(parcel => parcel.validIds && parcel.trackingNumber === label.trackingNumber);
  if (!sourceRows.length || sourceRows.some(parcel => parcel.internalId !== label.internalId)
    || !sourceRows.some(parcel => staffAddressKey(parcel, box) === key)) return null;
  return key;
}

function addressReviewPairs(parcels, dispatch) {
  const boxes = new Map(), refsByNumber = new Map(), pairs = new Map();
  for (const box of dispatch) {
    if (!box.address || box.blocked || box.collectedBlocked || box.shipmentType === 'exchange') continue;
    boxes.set(box.internalId, box);
  }
  for (const parcel of parcels.filter(row => row.validIds)) {
    if (!refsByNumber.has(parcel.trackingNumber)) refsByNumber.set(parcel.trackingNumber, new Set());
    refsByNumber.get(parcel.trackingNumber).add(parcel.internalId);
  }
  for (const parcel of parcels.filter(row => row.validIds)) {
    const box = boxes.get(parcel.internalId);
    if (!box || refsByNumber.get(parcel.trackingNumber).size !== 1 || !parcel.address
      || !parcel.recipient || !parcel.phone || !courierNameAndPhoneMatch(parcel, box) || courierAddressMatches(parcel, box)
      || differentVisibleUnit(parcel.address, box.address)) continue;
    pairs.set(invoiceAddressKey(parcel, box), { courierAddress: parcel.address, dispatchAddress: box.address });
  }
  return pairs;
}

export async function reviewInvoiceImportAddresses(db, { courierFiles, carrier, store = 'default' }, client, model) {
  if (!client || carrier.code !== 'KGB') return;
  const { parcels } = parseInputs(inputFiles(courierFiles, 'courier'), []);
  const boxIds = [...new Set(parcels.filter(row => row.validIds).map(row => dispatchBoxId(row.internalId)).filter(Boolean))];
  if (!boxIds.length) return;
  const pairs = addressReviewPairs(parcels, dispatchInvoiceRows(db, boxIds, store));
  if (pairs.size) await reviewInvoiceAddresses(db, pairs, client, model);
}

function reviewDispatchSources(issues, productOrderId, rows, fromCollection) {
  if (rows.some(row => row.blocked || fromCollection && row.collectedBlocked)) issue(issues, 'dispatch_on_hold', '취소 또는 보류 상태인 등록 출고가 포함되어 있습니다.',
    { productOrderId, blocking: true });
  if (rows.some(row => row.boxCount > rows.filter(other => other.orderItemId === row.orderItemId).length)) {
    issue(issues, 'missing_dispatch_label', '이 상품주문의 등록 상자 일부가 이번 로젠 파일에 없습니다. 해당 상품의 모든 상자 송장이 들어간 로젠 파일을 함께 올려 주세요.', { productOrderId, blocking: true });
  }
}

function conflictingLegacy(rows, internalId) {
  const copies = rows.filter(row => !row.source.dispatchBoxId && row.supported
    && (row.naverApplicable && row.orderId || row.shipmentType === 'exchange') && row.internalId === internalId);
  return new Set(copies.map(row => row.shipmentType)).size > 1
    || new Set(copies.map(row => JSON.stringify([row.orderId, compact(row.recipient), phone(row.phone), compact(row.address), row.quantity]))).size > 1
    || new Set(copies.map(row => compact(row.cleanedName)).filter(Boolean)).size > 1;
}

function signature(rows) {
  return hash(rows.map(row => JSON.stringify([row.source.rowId, row.internalId, row.orderId, row.supported,
    ...contactEvidence(row), row.originalName, ...(row.orderDestination ? [contactEvidence(row.orderDestination)] : [])])).sort());
}

function sourceBasis(row) {
  return [row.internalId, row.orderId, row.supported, row.naverApplicable, ...contactEvidence(row), row.quantity, compact(row.cleanedName),
    ...(row.source.dispatchBoxId ? [row.provider, row.store, row.productOrderId] : []),
    ...(row.orderDestination ? [contactEvidence(row.orderDestination)] : [])];
}

function sourceBinding(orderId, sourceRows, saved, includeExchange = false) {
  const ids = new Set(sourceRows.map(row => row.rowId)), selected = saved.filter(row => ids.has(row.source.rowId));
  const internalIds = new Set(selected.map(row => row.internalId).filter(Boolean));
  const related = saved.filter(row => row.orderId === orderId && (includeExchange || row.shipmentType !== 'exchange') || internalIds.has(row.internalId));
  return hash([[...ids].sort((a, b) => typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b))),
    selected.map(row => [row.source.rowId, ...sourceBasis(row)]),
    [...new Set(related.map(row => JSON.stringify(sourceBasis(row))))].sort()]);
}

function sourceBindingMatches(binding, orderId, sourceRows, saved, previous) {
  const current = sourceBinding(orderId, sourceRows, saved);
  return binding === current || binding === sourceBinding(orderId, sourceRows, saved, true)
    || Boolean(previous && binding === sourceBinding(orderId, sourceRows, previous, true)
      && sourceBinding(orderId, sourceRows, previous) === current);
}

function assignmentBinding(item, internalId) {
  return hash([item.productOrderId, item.orderId, internalId, item.quantity, item.optionName || '',
    compact(item.recipient), phone(item.phone), compact(item.address)]);
}

function assignmentMatches(item, assignment, sourceRows, saved, previous) {
  if (!assignment?.internalId || assignment.binding !== assignmentBinding(item, assignment.internalId) || !sourceRows.length) return false;
  const rows = sourceRows.map(source => saved.find(row => row.source.rowId === source.rowId));
  return rows.every(row => row && row.internalId === assignment.internalId && matchesProduct(row, item)
    && row.supported && row.naverApplicable && row.shipmentType !== 'exchange')
    && sourceBindingMatches(assignment.sourceBinding, item.orderId, sourceRows, saved, previous);
}

function selectionBinding(item, saved, trackingNumber, includeExchange = false) {
  const rows = saved.filter(row => row.internalId === item.internalId || row.orderId === item.orderId && (includeExchange || row.shipmentType !== 'exchange'));
  return hash([item.productOrderId, item.orderId, item.internalId, trackingNumber, item.quantity,
    compact(item.recipient), phone(item.phone), compact(item.address), signature(rows),
    rows.map(row => [row.source.rowId, row.quantity]).sort(),
    item.physicalShipments.map(parcel => [parcel.internalId, parcel.trackingNumber, parcel.valid, parcel.replacedBy,
      parcel.round, parcel.originalTrackingNumber, parcel.issueCount, parcel.printedAt, parcel.sources,
      compact(parcel.recipient), phone(parcel.phone), compact(parcel.address)]).sort()]);
}

function selectionBindingMatches(item, selection, saved, trackingNumber) {
  if (!selection?.binding) return false;
  const current = selectionBinding(item, saved, trackingNumber), previous = saved.filter(row => row.source.batchCreatedAt <= selection.checkedAt);
  return selection.binding === current || selection.binding === selectionBinding(item, saved, trackingNumber, true)
    || selection.binding === selectionBinding(item, previous, trackingNumber, true) && selectionBinding(item, previous, trackingNumber) === current;
}

const manualTrackingWarnings = new Set(['parcel_uncertain', 'split_mapping', 'tracking_review_required', 'reprint_uncertain']);

function selectionReviewKeys(item, selection, saved, issues) {
  if (selection?.boxRepresentative) {
    if (selection.trackingNumber !== item.trackingNumber
      || !item.physicalShipments.some(parcel => parcel.internalId === item.internalId && parcel.trackingNumber === item.trackingNumber && parcel.valid === true)
      || !selectionBindingMatches(item, selection, saved, item.trackingNumber)) return [];
    return issues.filter(warning => warning.kind === 'parcel_uncertain' && warning.internalId === item.internalId
      && selection.reviewedIssueKeys.includes(warning.key)).map(warning => warning.key);
  }
  if (selection?.manualConfirmation) {
    if (!item.assignmentValid || selection.trackingNumber !== item.trackingNumber
      || !item.physicalShipments.some(parcel => parcel.internalId === item.internalId && parcel.trackingNumber === item.trackingNumber && parcel.valid === true)
      || !selectionBindingMatches(item, selection, saved, item.trackingNumber)) return [];
    return issues.filter(warning => manualTrackingWarnings.has(warning.kind)
      && selection.reviewedIssueKeys.includes(warning.key)).map(warning => warning.key);
  }
  if (selection?.reprintReference) {
    const evidence = item.reprintReferenceEvidence;
    const selectable = selection.acknowledgeOriginal ? evidence?.originalSelectable && evidence.original === selection.trackingNumber
      : evidence?.reprintSelectable && evidence.reprint === selection.trackingNumber;
    if (!selectable || selection.trackingNumber !== item.trackingNumber
      || !selectionBindingMatches(item, selection, saved, selection.trackingNumber)) return [];
    return issues.filter(warning => warning.kind === 'reprint_uncertain' && warning.internalId === item.internalId
      && (selection.reviewedIssueKeys || []).includes(warning.key)).map(warning => warning.key);
  }
  const selected = item.physicalShipments.find(parcel => parcel.trackingNumber === selection?.trackingNumber && parcel.valid === true);
  if (!selected || selection.trackingNumber !== item.trackingNumber || !item.internalId || selected.internalId !== item.internalId
    || item.physicalShipments.filter(parcel => parcel.valid === true).length < 2
    || compact(selected.recipient) !== compact(item.recipient)
    || !selectionBindingMatches(item, selection, saved, selection.trackingNumber)) return [];
  const rows = saved.filter(row => row.internalId === item.internalId && (!row.source.dispatchBoxId || matchesProduct(row, item)));
  if (!rows.length || rows.some(row => row.shipmentType === 'exchange' || !row.supported || row.orderId !== item.orderId
    || compact(row.recipient) !== compact(item.recipient) || phone(row.phone) !== phone(item.phone)
    || row.quantity === null || row.quantity < 1) || new Set(rows.map(row => row.quantity)).size !== 1) return [];
  return issues.filter(warning => (selection.reviewedIssueKeys || []).includes(warning.key) && warning.resolved
    && warning.internalId === item.internalId && ['legacy_conflict', 'courier_conflict'].includes(warning.kind)).map(warning => warning.key);
}

const warningBlocksItem = (warning, item) => warning.blocking && !(item.reviewedIssueKeys || []).includes(warning.key);
export const warningNeedsItemReview = (warning, item) => !(item.reviewedIssueKeys || []).includes(warning.key)
  && (warning.blocking || !warning.resolved);
function decisionNeedsReview(item, warnings) {
  if (item.decision !== 'hold') return item.decision !== 'include';
  // The old note belongs to the resolved reprint warning. Keep the decision and note for the archived export.
  if (!item.note || !item.trackingSelection?.reprintReference || item.registrationState !== 'complete'
    || !item.statusFresh || item.naverRegistration?.matches !== true) return true;
  return !warnings.some(warning => warning.kind === 'reprint_uncertain' && warning.note === item.note
    && item.reviewedIssueKeys.includes(warning.key) && item.note.startsWith(warning.message.replace(/합니다\.$/, '')));
}
const needsTrackingSelection = item => item.physicalShipments.filter(parcel => parcel.valid === true).length > 1 && !item.trackingSelection;
const registrationOnlyWarning = warning => ['registration_recheck', 'source_tracking_conflict'].includes(warning.kind);
const allowsLocalTracking = item => !item.registeredOrderNeedsReview
  && item.registrationProblems.every(problem => ['tracking_conflict', 'registration_incomplete'].includes(problem))
  && (!item.naverRegistration || compact(item.naverRegistration.status) === 'PAYED' || registeredStatuses.has(compact(item.naverRegistration.status)));

function selectedBatches(db, batchIds, allowEmpty = false) {
  if (!Array.isArray(batchIds) || (!allowEmpty && !batchIds.length) || batchIds.length > 1000
    || batchIds.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(batchIds).size !== batchIds.length) {
    throw new Error('매칭할 저장 출고 작업을 중복 없는 작업 번호 배열로 선택해 주세요.');
  }
  const result = batchIds.map(id => db.prepare('SELECT id, name, created_at AS createdAt FROM batches WHERE id = ? AND is_deleted = 0').get(id));
  if (result.some(batch => !batch)) throw new Error('선택한 저장 출고 작업이 없거나 삭제되었습니다.');
  return result.sort((a, b) => a.id - b.id);
}

function sourceOrder(row) {
  const state = row.deleted ? 'source_deleted' : row.shipmentType === 'exchange' ? 'exchange' : !row.supported ? 'unsupported_mall' : !row.naverApplicable ? 'naver_not_applicable'
    : !row.internalId || !row.orderId ? 'invalid_id' : 'not_matched';
  const reasons = { source_deleted: '선택했던 저장 출고 행 또는 작업이 삭제되었습니다.', unsupported_mall: '현재 지원하지 않는 판매채널의 출고입니다.',
    exchange: row.numberProblems.join('\n') || '맞교환 · 별도 출고',
    naver_not_applicable: '네이버 주문번호로 조회할 수 없는 번호 형식입니다.', invalid_id: row.numberProblems.join('\n'), not_matched: '송장 파일을 연결하기 전입니다.' };
  return { key: 'row-' + row.source.rowId, rowId: row.source.rowId, batchId: row.source.batchId,
    ...(row.source.dispatchBoxId ? { sourceType: 'registered_dispatch', productOrderId: row.productOrderId } : {}),
    internalId: row.internalId, orderId: row.orderId, recipient: row.recipient, phone: row.phone, cleanedName: row.cleanedName || row.originalName, originalName: row.originalName, shipmentType: row.shipmentType,
    channels: row.provider ? [row.provider] : [],
    itemIds: [], trackingNumbers: [], state, reason: reasons[state], issues: [], source: { ...row.source } };
}

function outsideCandidates(scope, saved) {
  if (scope?.matchingVersion !== matchingVersion || scope.targetSource === collectedTargets) return [];
  const targetIds = new Set(scope.orderIds || []), dates = new Set([scope.sourceDate]);
  for (const row of saved) if (row.shipmentType !== 'exchange' && targetIds.has(row.orderId)) dates.add(sourceDay(row.source.batchCreatedAt));
  return saved.filter(row => row.shipmentType === 'exchange' ? !(scope.sourceRowIds || []).includes(row.source.rowId)
    && dates.has(sourceDay(row.source.batchCreatedAt)) : row.supported && row.orderId && !targetIds.has(row.orderId)
    && dates.has(sourceDay(row.source.batchCreatedAt)));
}

function outsideBinding(row, saved) {
  return hash([signature([row]), row.quantity, row.source.batchCreatedAt,
    signature(saved.filter(other => other.orderId === row.orderId || row.internalId && other.internalId === row.internalId))]);
}

function outsideSourceBinding(row, saved) {
  return sourceBinding(row.orderId, [row.source], saved);
}

function newerOutsideRows(db, run, saved) {
  const ids = new Set();
  const sourceName = db.prepare('SELECT original_name FROM rows WHERE id = ?');
  for (const newer of db.prepare('SELECT scope_json FROM invoice_runs WHERE id > ? AND mall = ? AND store = ? AND scope_json IS NOT NULL')
    .all(run.id, run.mall, run.store)) {
    const scope = JSON.parse(newer.scope_json);
    const orderIds = new Set([...(scope.orderIds || []), ...outsideCandidates(scope, saved).filter(row => row.shipmentType !== 'exchange').map(row => row.orderId),
      ...(scope.outsideOrders || []).filter(proof => (saved.find(row => row.source.rowId === proof.rowId)?.shipmentType
        || shipmentType(sourceName.get(proof.rowId)?.original_name)) !== 'exchange').map(proof => proof.orderId)]);
    for (const row of saved) if (orderIds.has(row.orderId)) ids.add(row.source.rowId);
  }
  return ids;
}

function outsideViews(db, run, scope, saved, invalid = false) {
  const superseded = newerOutsideRows(db, run, saved);
  return outsideCandidates(scope, saved).map(row => {
    if (row.shipmentType === 'exchange' || !row.naverApplicable) return { ...sourceOrder(row), sourceType: 'outside_naver', sourceDate: sourceDay(row.source.batchCreatedAt), checkedAt: null, productOrderIds: [], evidence: [], externalRegistration: false };
    const proof = scope.outsideOrders?.find(order => order.rowId === row.source.rowId);
    const olderSaved = proof && saved.filter(source => source.source.batchCreatedAt <= (proof.checkedAt || run.created_at));
    const sameBasis = proof && (proof.sourceBinding ? sourceBindingMatches(proof.sourceBinding, row.orderId, [row.source], saved, olderSaved)
      : proof.binding === outsideBinding(row, saved) || (proof.binding === outsideBinding(row, olderSaved)
        && outsideSourceBinding(row, olderSaved) === outsideSourceBinding(row, saved)));
    const fresh = !invalid && !superseded.has(row.source.rowId) && sameBasis;
    const recovered = fresh && proof.state === 'attention' && proof.reason === '저장 출고번호의 주문 연결 근거를 확인해 주세요.' && row.internalId
      && !conflictingLegacy(saved, row.internalId) && proof.evidence?.length
      && proof.evidence.every(item => registeredStatuses.has(item.status) && item.remainQuantity > 0 && idText(item.trackingNumber) && item.deliveryCompanyCode && !item.isWrongTrackingNumber)
      && new Set(proof.evidence.map(item => JSON.stringify([item.deliveryCompanyCode, item.trackingNumber]))).size === 1;
    const state = fresh ? recovered ? 'external_registered' : proof.state : 'unknown';
    return { ...sourceOrder(row), sourceType: 'outside_naver', sourceDate: sourceDay(row.source.batchCreatedAt),
      state, reason: recovered ? '네이버 등록 확인 완료' : fresh ? proof.reason : proof ? '주문 근거가 바뀌었습니다. 등록 상태를 다시 확인해 주세요.' : '네이버 등록 여부를 아직 확인하지 않았습니다.',
      trackingNumbers: recovered ? [...new Set(proof.evidence.map(item => item.trackingNumber))] : fresh ? proof.trackingNumbers || [] : [], productOrderIds: fresh ? proof.productOrderIds || [] : [],
      checkedAt: fresh ? proof.checkedAt : null, evidence: fresh ? proof.evidence || [] : [],
      externalRegistration: state === 'external_registered' };
  });
}

export function invoiceOrderSources(db, batchIds, { mall = 'naver', store = 'default' } = {}) {
  const batches = selectedBatches(db, batchIds, true), saved = legacyRows(db, { batchIds: batches.map(batch => batch.id) });
  if (!saved.length) return { batches, orders: [] };
  const runs = db.prepare(`SELECT id FROM invoice_runs WHERE mall = ? AND store = ? AND scope_json IS NOT NULL
    AND (EXISTS (SELECT 1 FROM json_each(scope_json, '$.batchIds') selected WHERE selected.value IN (${batches.map(() => '?').join(',')}))
      OR EXISTS (SELECT 1 FROM json_each(scope_json, '$.outsideBatchIds') selected WHERE selected.value IN (${batches.map(() => '?').join(',')})))
    ORDER BY id DESC`).all(mall, store, ...batches.map(batch => batch.id), ...batches.map(batch => batch.id));
  const details = runs.map(run => invoiceDetail(db, run.id));
  const orders = saved.map(row => {
    if (row.shipmentType === 'exchange') return sourceOrder(row);
    for (const detail of details) {
      const order = detail.orders.find(order => order.rowId === row.source.rowId && order.itemIds.length
        && order.itemIds.some(id => !detail.items.find(item => item.id === id)?.superseded));
      if (order) return { ...order, latestRunId: detail.run.id, processingDate: detail.run.sourceDate };
      const outside = detail.outsideOrders.find(order => order.rowId === row.source.rowId);
      if (outside) return { ...outside, latestRunId: detail.run.id, processingDate: detail.run.sourceDate };
    }
    const order = sourceOrder(row);
    if (order.state === 'not_matched' && details.some(detail => detail.run.matchingVersion === matchingVersion && detail.batchIds.includes(row.source.batchId))) {
      order.state = 'not_targeted'; order.reason = '최근 네이버 파일의 처리 대상이 아닙니다. 등록 여부는 확인하지 않았습니다.';
    }
    return order;
  });
  return { batches, orders };
}

function printComparison(a, b) {
  const clock = value => /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value)
    ? value.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0) : null;
  const left = clock(a.printedAt), right = clock(b.printedAt);
  if (left !== null || right !== null) return left !== null && right !== null && a.printFileHash
    && a.printFileHash === b.printFileHash ? left - right : NaN;
  return Date.parse(a.printedAt) - Date.parse(b.printedAt);
}

// 수취정보는 API 직렬화에서 제외하므로 이력의 원본 첨부 행에서 다시 읽습니다.
function parcelHydrator(db, current = []) {
  const files = new Map();
  return parcel => {
    let original = current.find(row => row.trackingNumber === parcel.trackingNumber && row.internalId === parcel.internalId
      && row.printedAt === parcel.printedAt);
    for (const source of original ? [] : parcel.sources || []) {
      if (!source.fileHash) continue;
      if (!files.has(source.fileHash)) {
        const file = db.prepare("SELECT name, sha256, content FROM invoice_files WHERE kind = 'courier' AND sha256 = ? LIMIT 1").get(source.fileHash);
        files.set(source.fileHash, file ? parseInputs([{ ...file, kind: 'courier', buffer: Buffer.from(file.content) }], []).parcels : []);
      }
      original = files.get(source.fileHash).find(row => row.trackingNumber === parcel.trackingNumber && row.internalId === parcel.internalId
        && row.source.sourceSheet === source.sourceSheet && row.source.sourceRow === source.sourceRow && row.printedAt === parcel.printedAt);
      if (original) break;
    }
    return withRecipient({ ...parcel }, original || parcel);
  };
}

function physicalParcels(records, issues, internalId, previous = []) {
  const byNumber = new Map();
  for (const record of records) {
    if (!byNumber.has(record.trackingNumber)) byNumber.set(record.trackingNumber, []);
    byNumber.get(record.trackingNumber).push(record);
  }
  const shipments = [...byNumber].map(([trackingNumber, prints]) => {
    const latest = [...prints].sort((a, b) => printComparison({ ...b, printFileHash: b.source.fileHash },
      { ...a, printFileHash: a.source.fileHash }) || (b.issueCount || 0) - (a.issueCount || 0))[0];
    const originals = new Set(prints.map(row => row.originalTrackingNumber).filter(Boolean));
    if (originals.size > 1) issue(issues, 'reprint_conflict', '원송장 관계가 서로 달라 재발급 여부를 확인해야 합니다.', { internalId, blocking: true });
    return withRecipient({ internalId, trackingNumber, round: latest.round, originalTrackingNumber: latest.originalTrackingNumber,
      issueCount: latest.issueCount, printedAt: latest.printedAt, printFileHash: latest.source.fileHash, valid: true, replacedBy: null,
      sources: prints.map(row => row.source) }, latest);
  });
  for (const old of previous) {
    const current = shipments.find(row => row.trackingNumber === old.trackingNumber);
    if (!current) shipments.push(withRecipient({ ...old }, old));
    else {
      current.sources = [...new Map([...old.sources, ...current.sources].map(source => [JSON.stringify(source), source])).values()];
      if (old.retiredByEmployee) current.previousRetirement = { ...old.retiredByEmployee, replacedBy: old.replacedBy };
    }
  }
  for (const shipment of shipments) {
    if (!shipment.originalTrackingNumber || shipment.originalTrackingNumber === shipment.trackingNumber) continue;
    const previous = shipments.find(row => row.trackingNumber === shipment.originalTrackingNumber);
    if (!previous || (previous.replacedBy && previous.replacedBy !== shipment.trackingNumber)
      || !Number.isFinite(printComparison(shipment, previous)) || printComparison(shipment, previous) <= 0) {
      issue(issues, 'reprint_uncertain', '원송장과 새 송장의 연결·출력 순서가 불명확합니다.', { internalId, blocking: true });
      shipment.valid = null;
    } else { previous.valid = false; previous.replacedBy = shipment.trackingNumber; }
  }
  const byRound = new Map();
  for (const shipment of shipments.filter(row => row.valid === true)) {
    const round = integer(shipment.round);
    if (round === null) continue;
    if (!byRound.has(round)) byRound.set(round, []);
    byRound.get(round).push(shipment);
  }
  for (const sameRound of byRound.values()) {
    if (sameRound.length < 2) continue;
    const sorted = [...sameRound].sort((a, b) => printComparison(a, b));
    if (sorted.every((row, index) => row.issueCount !== null && (!index
      || (Number.isFinite(printComparison(row, sorted[index - 1])) && printComparison(row, sorted[index - 1]) > 0
        && row.issueCount > sorted[index - 1].issueCount)))) {
      for (let index = 0; index < sorted.length - 1; index++) {
        sorted[index].valid = false; sorted[index].replacedBy = sorted[index + 1].trackingNumber;
        sorted[index].replacementBasis = 'later_print_and_issue_count';
      }
    }
  }
  const active = shipments.filter(row => row.valid !== false);
  let representative = active[0]?.trackingNumber || '';
  if (active.length > 1) {
    const rounds = active.map(row => integer(row.round));
    if (rounds.every(value => value !== null) && new Set(rounds).size === active.length
      && !issues.some(row => row.internalId === internalId && row.blocking)) {
      representative = [...active].sort((a, b) => integer(a.round) - integer(b.round))[0].trackingNumber;
    } else {
      for (const row of active) row.valid = null;
      representative = '';
      issue(issues, 'parcel_uncertain', '여러 송장의 분할 상자·재발급 구분 근거가 부족합니다.', { internalId, blocking: true });
    }
  }
  const currentRecords = [...byNumber].filter(([number]) => shipments.some(row => row.trackingNumber === number && row.valid === true))
    .map(([number, prints]) => prints.find(row => row.printedAt === shipments.find(shipment => shipment.trackingNumber === number).printedAt) || prints[0]);
  if (currentRecords.length > 1 && new Set(currentRecords.map(row => JSON.stringify([compact(row.recipient), phone(row.phone), compact(row.address)]))).size > 1) {
    issue(issues, 'courier_conflict', '같은 내부 출고번호의 택배 수취 정보가 서로 다릅니다.', { internalId, blocking: true });
  }
  return { shipments, representative };
}

export function reviewCourierBoxLabels(records, internalId, previous = []) {
  const issues = [];
  const { shipments } = physicalParcels(records, issues, internalId, previous);
  const active = shipments.filter(row => row.valid !== false);
  const trackingNumber = active.length === 1 && active[0].valid === true && !issues.some(row => row.blocking)
    ? active[0].trackingNumber : '';
  return { trackingNumber, shipments };
}

function savedCourierRows(db, runId) {
  const files = db.prepare("SELECT name, sha256, content FROM invoice_files WHERE run_id = ? AND kind = 'courier' ORDER BY id")
    .all(runId).map(file => ({ ...file, kind: 'courier', buffer: Buffer.from(file.content) }));
  return files.length ? parseInputs(files, []).parcels : [];
}

const carrierFileParcels = file => parseInputs([{ ...file, kind: 'courier', buffer: Buffer.from(file.content) }], []).parcels;
const carrierNumbers = parcels => [...new Set(parcels.flatMap(parcel => [parcel.trackingNumber, parcel.originalTrackingNumber]).filter(Boolean))];
const labelOwnedElsewhere = (claims, parcel) => [parcel.trackingNumber, parcel.originalTrackingNumber].some(number =>
  [...(claims.get(number) || [])].some(ref => ref !== parcel.internalId));

function conflictingDispatchContacts(db, records, box) {
  const variants = new Map();
  for (const parcel of records) if (contactEvidence(parcel).every(Boolean)) variants.set(JSON.stringify(contactEvidence(parcel)), parcel);
  return variants.size > 1 && [...variants.values()].some(parcel => boxAddressVerdict(db, parcel, box) !== 'same');
}

function addCarrierOwnershipIssues(db, carrierCode, parcels, issues, dispatch, currentParcels = []) {
  if (carrierCode !== 'KGB') return;
  const claims = carrierLabelClaims(db, carrierCode, carrierNumbers(parcels), { loadFileParcels: carrierFileParcels, currentParcels });
  for (const parcel of parcels) if (parcel.internalId && labelOwnedElsewhere(claims, parcel)) {
    issue(issues, 'dispatch_tracking_conflict', '같은 로젠 송장번호가 다른 출고번호에도 있습니다. 실제 상자에 붙은 송장을 확인해 주세요.',
      { internalId: parcel.internalId, blocking: true });
  }
  const contacts = new Map(dispatch.map(row => [row.internalId, row]));
  const relevant = parcels.filter(parcel => contacts.has(parcel.internalId));
  const evidence = new Map();
  for (const parcel of carrierLabelSourceRows(db, carrierCode, relevant, { loadFileParcels: carrierFileParcels })) {
    if (!evidence.has(parcel.internalId)) evidence.set(parcel.internalId, []);
    evidence.get(parcel.internalId).push(parcel);
  }
  for (const [internalId, records] of evidence) if (conflictingDispatchContacts(db, records, contacts.get(internalId))) {
    issue(issues, 'dispatch_contact_conflict', '같은 출고번호의 로젠 원본에 서로 다른 수취 정보가 있습니다. 실제 상자의 배송지를 확인해 주세요.',
      { internalId, blocking: true });
  }
}

function supportsBoxRepresentative(rows) {
  return rows.length && rows.every(row => row.source.dispatchBoxId && row.supported && row.naverApplicable
    && !row.blocked && !row.collectedBlocked && !row.directExchange && row.shipmentType !== 'exchange' && row.boxCount === 1
    && row.orderId === rows[0].orderId && row.store === rows[0].store);
}

function boxLabelEvidence(parcels) {
  return hash(parcels.map(parcel => [parcel.internalId, parcel.trackingNumber, parcel.round, parcel.issueCount,
    parcel.printedAt, parcel.originalTrackingNumber, contactEvidence(parcel)]).sort());
}

function selectedBoxRepresentative(detail, rows, shipments) {
  if (detail.scopeRequired || detail.rematchRequired) return null;
  const evidence = boxLabelEvidence(shipments);
  const issue = detail.issues.find(warning => ['parcel_uncertain', 'reprint_uncertain'].includes(warning.kind) && warning.internalId === rows[0].internalId);
  if (!issue) return null;
  const items = rows.map(row => detail.items.find(item => !item.superseded && item.productOrderId === row.productOrderId
    && item.sourceRows.some(source => source.rowId === row.source.rowId)));
  const number = items[0]?.trackingNumber;
  const reviewed = number && items.every(item => item?.trackingSelection && item.trackingNumber === number
    && item.reviewedIssueKeys.includes(issue.key)
    && !detail.issues.some(warning => !registrationOnlyWarning(warning) && item.blockingIssueKeys.includes(warning.key))
    && boxLabelEvidence(item.physicalShipments) === evidence
    && (item.trackingSelection.boxRepresentative && item.physicalShipments.some(parcel => parcel.trackingNumber === number && parcel.valid === true)
      || item.trackingSelection.reprintReference && Boolean(effectiveBoxParcel(item, rows[0].internalId, number))));
  return reviewed ? { number, checkedAt: items.map(item => item.trackingSelection.checkedAt).filter(Boolean).sort().at(-1) } : null;
}

function effectiveBoxParcel(item, internalId, number) {
  const exact = item.physicalShipments.find(parcel => parcel.internalId === internalId && parcel.trackingNumber === number && parcel.valid === true);
  if (exact) return exact;
  const selection = item.trackingSelection, evidence = item.reprintReferenceEvidence;
  if (!selection?.reprintReference || !selection.acknowledgeOriginal || selection.trackingNumber !== number
    || !evidence?.originalSelectable || evidence.original !== number || item.internalId !== internalId) return null;
  const reference = item.physicalShipments.find(parcel => parcel.internalId === internalId && parcel.trackingNumber === evidence.reprint);
  return reference ? withRecipient({ ...reference, trackingNumber: number, valid: true }, reference) : null;
}

function latestBoxRepresentatives(db, rows) {
  const candidates = db.prepare(`SELECT i.product_order_id, i.tracking_number, i.internal_id, i.source_rows_json, i.status_json,
    i.status_checked_at, r.store, r.carrier_code
    FROM invoice_items i JOIN invoice_runs r ON r.id=i.run_id WHERE r.mall='naver'
    AND i.product_order_id IN (SELECT value FROM json_each(?)) ORDER BY i.id DESC`).all(JSON.stringify(rows.map(row => row.productOrderId)));
  return rows.map(row => {
    const matches = candidates.filter(candidate => candidate.product_order_id === row.productOrderId
      && (candidate.store === row.store || candidate.store === 'default'));
    const linkedToBox = candidate => JSON.parse(candidate.source_rows_json).some(source => source.rowId === row.source.rowId);
    const current = matches[0];
    return { productOrderId: row.productOrderId, quantity: row.quantity,
      representative: current && linkedToBox(current) ? current.tracking_number : null,
      representativeRef: current?.internal_id, carrierCode: current?.carrier_code, past: matches.filter(linkedToBox) };
  }).sort((a, b) => a.productOrderId.localeCompare(b.productOrderId));
}

function needsNaverBoxRecheck(db, box, rows, carrierCode, number, unresolved, claims) {
  if (box?.source !== 'naver' || !box.completedAt) return false;
  const proof = box.naverProof;
  if (proof && (unresolved || proof.trackingNumber !== number || proof.carrierCode !== carrierCode)) return true;
  const products = latestBoxRepresentatives(db, rows);
  if (proof) return products.length !== proof.products.length || products.some((product, index) => {
    const previous = proof.products[index];
    return previous.productOrderId !== product.productOrderId || previous.quantity !== product.quantity
      || previous.representative !== product.representative || product.carrierCode !== proof.carrierCode
      || previous.representativeRef && (previous.representativeRef !== product.representativeRef
        || [...(claims.get(previous.representative) || [])].some(ref => ref !== previous.representativeRef));
  });
  const verified = products.map(product => product.past.find(candidate => {
    const status = JSON.parse(candidate.status_json || '{}');
    const checkedAt = candidate.status_checked_at || status.checkedAt;
    return checkedAt && checkedAt <= box.completedAt && status.state === 'complete' && status.trackingNumber;
  }));
  const oldLabel = verified.some(candidate => candidate && JSON.parse(candidate.status_json).trackingNumber === number
    && candidate.carrier_code === carrierCode);
  return verified.some(Boolean) && (unresolved || !oldLabel || products.some((product, index) => verified[index]
    && JSON.parse(verified[index].status_json).trackingNumber !== product.representative));
}

function addressTrackingCheckedAt(db, records, box, number) {
  const manualMatches = records.filter(parcel => (parcel.trackingNumber === number || parcel.originalTrackingNumber === number)
    && !courierAddressMatches(parcel, box));
  if (!manualMatches.length) return undefined;
  const lookup = db.prepare(`SELECT COALESCE(
    (SELECT confirmed_at FROM invoice_address_confirmations WHERE comparison_key = ?),
    (SELECT created_at FROM invoice_address_reviews WHERE comparison_key = ? AND verdict = 'same')) AS checked_at`);
  return manualMatches.map(parcel => lookup.get(staffAddressKey(parcel, box), invoiceAddressKey(parcel, box)).checked_at)
    .filter(Boolean).sort().at(-1);
}

export function dispatchBoxTracking(db, boxIds, { requireLabelEvidence = false, forNaverRegistration = false, onAddressReview, includeLinkedAt = false } = {}) {
  if (!boxIds.length) return new Map();
  const dispatch = dispatchInvoiceRows(db, boxIds, 'default');
  const contacts = new Map(dispatch.map(row => [row.source.dispatchBoxId, row]));
  const rowsByBox = new Map([...contacts.keys()].map(id => [id, []]));
  for (const row of dispatch) rowsByBox.get(row.source.dispatchBoxId).push(row);
  const otherBoxes = new Set(dispatch.filter(row => row.provider !== 'coupang' || row.directExchange
    || row.shipmentType === 'exchange' || row.blocked || row.collectedBlocked).map(row => row.source.dispatchBoxId));
  const ids = JSON.stringify([...contacts.keys()]);
  const runs = new Map();
  for (const row of db.prepare(`SELECT r.id, r.carrier_code, r.carrier_name, r.created_at, b.value AS box_id
    FROM invoice_runs r JOIN json_each(r.scope_json, '$.dispatchBoxIds') b
    WHERE b.value IN (SELECT value FROM json_each(?)) ORDER BY r.id DESC`).all(ids)) {
    if (!runs.has(row.id)) runs.set(row.id, { ...row, boxIds: new Set() });
    runs.get(row.id).boxIds.add(row.box_id);
  }
  const histories = new Map(), referenceByNumber = new Map();
  for (const run of runs.values()) {
    let parcels, unreadable = false;
    try { parcels = savedCourierRows(db, run.id); }
    catch { parcels = []; unreadable = true; } // 보관 파일에 문제가 있어도 주문 목록은 조회할 수 있습니다.
    const byReference = new Map();
    for (const parcel of parcels) {
      if (!byReference.has(parcel.internalId)) byReference.set(parcel.internalId, []);
      byReference.get(parcel.internalId).push(parcel);
      if (!parcel.validIds) continue;
      const key = JSON.stringify([run.carrier_code, parcel.trackingNumber]);
      if (!referenceByNumber.has(key)) referenceByNumber.set(key, new Set());
      referenceByNumber.get(key).add(parcel.internalId);
    }
    for (const boxId of run.boxIds) {
      const { internalId } = contacts.get(boxId);
      const records = byReference.get(internalId) || [];
      if (!histories.has(boxId)) histories.set(boxId, { runId: run.id, carrierCode: run.carrier_code,
        carrierName: run.carrier_name, records: [], ambiguous: false, hasLabelEvidence: false,
        ...(includeLinkedAt ? { firstSeenByNumber: new Map() } : {}) });
      const history = histories.get(boxId);
      history.hasLabelEvidence ||= unreadable || records.some(parcel => parcel.validIds);
      if (history.carrierCode !== run.carrier_code || !records.length) history.ambiguous = true;
      else {
        history.records.push(...records);
        if (includeLinkedAt) for (const parcel of records) {
          if (!parcel.validIds) continue;
          for (const number of [parcel.trackingNumber, parcel.originalTrackingNumber].filter(Boolean)) {
            const earlier = history.firstSeenByNumber.get(number);
            if (!earlier || run.created_at < earlier) history.firstSeenByNumber.set(number, run.created_at);
          }
        }
      }
    }
  }
  const completion = getDispatchCompletion(db, [...histories.keys()]);
  const numbers = new Set(carrierNumbers([...histories.values()].filter(history => history.carrierCode === 'KGB')
    .flatMap(history => history.records)));
  for (const box of completion.values()) if (box.naverProof?.carrierCode === 'KGB') {
    for (const product of box.naverProof.products) numbers.add(product.representative);
  }
  const claims = carrierLabelClaims(db, 'KGB', [...numbers], { loadFileParcels: carrierFileParcels });
  const trackingByBox = new Map(), details = new Map();
  for (const [boxId, history] of histories) {
    if (requireLabelEvidence && !history.hasLabelEvidence) continue;
    const { carrierCode, carrierName, records, ambiguous } = history;
    const contact = contacts.get(boxId);
    const unique = !ambiguous && records.length > 0 && (carrierCode !== 'KGB' || !conflictingDispatchContacts(db, records, contact))
      && records.every(parcel => parcel.validIds
      && referenceByNumber.get(JSON.stringify([carrierCode, parcel.trackingNumber])).size === 1
      && (carrierCode !== 'KGB' || !labelOwnedElsewhere(claims, parcel)));
    const safe = unique && records.every(parcel => parcelMatchesBox(db, { ...parcel, valid: true }, contact)
        || forNaverRegistration && parcel.address && contact.address && parcel.recipient && contact.recipient
          && parcel.phone && contact.phone && courierNameAndPhoneMatch(parcel, contact));
    const labels = unique ? reviewCourierBoxLabels(records, contact.internalId) : null;
    let number = labels?.trackingNumber || '', representativeCheckedAt;
    if (!number && safe && carrierCode === 'KGB' && labels.shipments.length <= 2
      && labels.shipments.every(parcel => parcel.valid === null) && supportsBoxRepresentative(rowsByBox.get(boxId))) {
      if (!details.has(history.runId)) details.set(history.runId, invoiceDetail(db, history.runId));
      const selection = selectedBoxRepresentative(details.get(history.runId), rowsByBox.get(boxId), labels.shipments);
      number = selection?.number || '';
      representativeCheckedAt = selection?.checkedAt;
    }
    const registrationRecheck = needsNaverBoxRecheck(db, completion.get(boxId), rowsByBox.get(boxId), carrierCode, number, !number, claims);
    if (safe && number) {
      const tracking = { number, carrierName, ...(registrationRecheck ? { registrationRecheck } : {}) };
      if (includeLinkedAt) {
        const linkedAt = [history.firstSeenByNumber.get(number), representativeCheckedAt,
          addressTrackingCheckedAt(db, records, contact, number)].filter(Boolean).sort().at(-1);
        if (linkedAt) Object.defineProperty(tracking, 'linkedAt', { value: linkedAt });
      }
      trackingByBox.set(boxId, tracking);
      continue;
    }
    const review = { needsReview: true, ...(registrationRecheck ? { registrationRecheck } : {}) };
    if (number && !otherBoxes.has(boxId) && carrierCode === 'KGB') {
      const [parcel] = records;
      const key = staffAddressKey(parcel, contact);
      if (hasMaskedCoupangAddressEvidence(parcel, contact)
        && records.every(row => row.trackingNumber === number
          && staffAddressKey(row, contact) === key && boxAddressVerdict(db, row, contact) === 'uncertain')) {
        review.addressReview = { key, number, carrierName, courierAddress: parcel.address, dispatchAddress: contact.address };
        onAddressReview?.(boxId, { key, runId: history.runId });
      }
    }
    trackingByBox.set(boxId, review);
  }
  for (const { dispatch_box_id: id, tracking_number: number, recorded_at: recordedAt } of db.prepare(`SELECT dispatch_box_id, tracking_number, min(recorded_at) AS recorded_at
    FROM order_exchange_tracking WHERE dispatch_box_id IN (SELECT value FROM json_each(?))
    GROUP BY dispatch_box_id, tracking_number`).all(ids)) {
    const existing = trackingByBox.get(id);
    const tracking = existing && existing.number !== number ? { needsReview: true } : { number, carrierName: '로젠택배' };
    if (includeLinkedAt && tracking.number) {
      const linkedAt = [existing?.linkedAt, recordedAt].filter(Boolean).sort()[0];
      if (linkedAt) Object.defineProperty(tracking, 'linkedAt', { value: linkedAt });
    }
    trackingByBox.set(id, tracking);
  }
  for (const [id, { number, carrierName, linkedAt }] of readManualDispatchTracking(db, [...contacts.keys()])) {
    trackingByBox.set(id, { number, carrierName, linkedAt });
  }
  return trackingByBox;
}

function scopedCourierRuns(db, boxId) {
  return db.prepare(`SELECT r.id, r.carrier_code AS carrierCode, r.carrier_name AS carrierName, r.created_at AS createdAt
    FROM invoice_runs r WHERE EXISTS(SELECT 1 FROM json_each(r.scope_json, '$.dispatchBoxIds') WHERE value = ?)
    ORDER BY r.id`).all(boxId);
}

export function manualDispatchLabelClaims(db, carrierCode, number) {
  return carrierLabelClaims(db, carrierCode, [number], { loadFileParcels: carrierFileParcels }).get(number);
}

export function manualDispatchBoxLabel(db, boxId) {
  const box = db.prepare('SELECT registered_at FROM active_dispatch_boxes WHERE id = ?').get(boxId);
  if (!box) return { state: 'review' };
  const reference = dispatchReference(sourceDay(box.registered_at), boxId);
  const labels = new Map();
  for (const run of scopedCourierRuns(db, boxId)) {
    let rows;
    try { rows = savedCourierRows(db, run.id).filter(row => row.internalId === reference); }
    catch { return { state: 'review' }; }
    if (!rows.length) continue;
    if (!labels.has(run.carrierCode)) labels.set(run.carrierCode, []);
    labels.get(run.carrierCode).push(...rows);
  }
  if (!labels.size) return { state: 'none' };
  if (labels.size !== 1) return { state: 'review' };
  const [[carrierCode, rows]] = labels;
  const { trackingNumber: number } = reviewCourierBoxLabels(rows, reference);
  return number ? { state: 'unique', carrierCode, number } : { state: 'review' };
}

export function linkManualDispatchTracking(db, boxId, input) {
  return setManualDispatchTracking(db, boxId, input, {
    readTracking: ids => dispatchBoxTracking(db, ids),
    findLabelClaims: (carrier, number) => manualDispatchLabelClaims(db, carrier, number),
    readBoxLabels: id => manualDispatchBoxLabel(db, id),
    findCarrier: code => CARRIERS.find(carrier => carrier.code === code),
  });
}

export function archivedDispatchTrackingTime(db, boxId, registeredAt, { number, carrierName }) {
  const reference = dispatchReference(sourceDay(registeredAt), boxId);
  for (const run of scopedCourierRuns(db, boxId)) {
    if (run.carrierName !== carrierName) continue;
    try {
      if (savedCourierRows(db, run.id).some(parcel => parcel.internalId === reference && parcel.validIds && parcel.trackingNumber === number)) return run.createdAt;
    } catch { /* 손상된 원본에서 송장 연결 시각을 추정하지 않습니다. */ }
  }
  return null;
}

export function confirmCoupangDispatchAddress(db, boxId, reviewKey) {
  let evidence;
  dispatchBoxTracking(db, [boxId], { onAddressReview: (_, value) => { evidence = value; } });
  if (evidence?.key !== reviewKey) {
    throw Object.assign(new Error('송장이나 배송지 근거가 변경되었습니다. 상자를 다시 조회해 주세요.'), { status: 409 });
  }
  saveInvoiceAddressConfirmation(db, evidence.key, evidence.runId, 'dispatch-address-review:' + boxId);
}

export function dispatchRevertBlockReasons(db, boxIds, trackingEvidence) {
  if (!boxIds.length) return new Map();
  const blocked = new Map(db.prepare(`SELECT b.id, CASE
      WHEN c.completed_at IS NOT NULL THEN '판매채널 송장 등록이 완료된 상자입니다.'
      WHEN EXISTS (SELECT 1 FROM order_exchanges e WHERE e.original_box_id = b.id) THEN '교환 작업에 연결된 원래 출고 상자입니다.'
      WHEN EXISTS (SELECT 1 FROM order_dispatch_items d JOIN order_intake_items o ON o.id = d.order_item_id
        WHERE d.dispatch_box_id = b.id AND o.is_deleted = 1) THEN '삭제된 주문이 들어 있는 상자입니다.'
      WHEN EXISTS (SELECT 1 FROM order_dispatch_cancellations x WHERE x.dispatch_box_id = b.id
        AND ((x.dispatch_state = 'canceled' AND NOT (
          x.reason = '쿠팡 수집 · 취소 완료' AND EXISTS (
            SELECT 1 FROM order_dispatch_items d JOIN order_intake_items o ON o.id=d.order_item_id
            WHERE d.dispatch_box_id=b.id AND o.provider='coupang' AND o.source_method='api'
              AND o.state='pending' AND o.manual_canceled=0 AND o.is_deleted=0 AND o.quantity>0)))
          OR (x.dispatch_state = 'hold' AND x.unverified = 0
          AND x.reason NOT LIKE '쿠팡 수집 · 출고 등록 후 %')))
        THEN '판매채널 취소 또는 보류 상태를 확인해야 하는 상자입니다.'
      END AS reason
    FROM active_dispatch_boxes b LEFT JOIN order_dispatch_completions c ON c.dispatch_box_id = b.id
    WHERE b.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(boxIds))
    .filter(row => row.reason).map(row => [row.id, row.reason]));
  const tracking = trackingEvidence ?? dispatchBoxTracking(db, boxIds.filter(id => !blocked.has(id)), { requireLabelEvidence: true });
  for (const id of tracking.keys()) {
    if (!blocked.has(id)) blocked.set(id, '송장이 연결되었거나 송장 확인이 필요한 상자입니다.');
  }
  return blocked;
}

function runRecord(db, id) {
  if (!Number.isSafeInteger(Number(id)) || Number(id) < 1) throw new Error('송장 작업 번호를 확인해 주세요.');
  const run = db.prepare('SELECT * FROM invoice_runs WHERE id = ?').get(Number(id));
  if (!run) throw new Error('송장 작업을 찾을 수 없습니다.');
  return run;
}

function savedInvoiceRematchError(db, run, sourceDate, files) {
  const targetSource = JSON.parse(run.scope_json || '{}').targetSource;
  const requiredKinds = targetSource === collectedTargets ? ['courier'] : ['naver', 'courier'];
  if (run.generated_at || run.generated_file?.length || db.prepare('SELECT 1 FROM invoice_export_files WHERE run_id = ? LIMIT 1').get(run.id)
    || db.prepare('SELECT 1 FROM channel_registration_files WHERE run_id = ? LIMIT 1').get(run.id)
    || !requiredKinds.every(kind => files.some(file => file.kind === kind))) {
    return { code: 'invoice_rematch_unavailable', message: '저장 원본 재매칭은 매칭에 필요한 원본이 보관되어 있고 생성한 엑셀이 없는 작업에서 할 수 있습니다.' };
  }
  const conflict = db.prepare(`SELECT newer.id FROM invoice_items original
    JOIN invoice_items latest ON latest.product_order_id = original.product_order_id
    JOIN invoice_runs newer ON newer.id = latest.run_id
    WHERE original.run_id = ? AND newer.id > ? AND newer.mall = ? AND newer.store = ?
    AND NOT EXISTS (SELECT 1 FROM invoice_items next JOIN invoice_runs work ON work.id = next.run_id
      WHERE next.product_order_id = latest.product_order_id AND work.id > newer.id AND work.mall = newer.mall AND work.store = newer.store)
    AND (newer.carrier_code <> ? OR COALESCE(json_extract(newer.scope_json, '$.sourceDate'), date(newer.created_at, '+9 hours')) <> ?
      OR EXISTS (SELECT kind, sha256 FROM invoice_files WHERE run_id = newer.id EXCEPT SELECT kind, sha256 FROM invoice_files WHERE run_id = original.run_id)
      OR EXISTS (SELECT kind, sha256 FROM invoice_files WHERE run_id = original.run_id EXCEPT SELECT kind, sha256 FROM invoice_files WHERE run_id = newer.id))
    ORDER BY newer.id DESC LIMIT 1`).get(run.id, run.id, run.mall, run.store, run.carrier_code, sourceDate);
  if (conflict) return { code: 'invoice_rematch_superseded', message: '같은 상품주문을 처리한 더 최근 송장 작업이 있습니다. 최근 작업을 확인해 주세요.' };
  return null;
}

function requireSavedInvoiceRematch(db, run, sourceDate, files) {
  const error = savedInvoiceRematchError(db, run, sourceDate, files);
  if (error) throw Object.assign(new Error(error.message), { status: 409, code: error.code });
}

export async function savedInvoiceInputs(db, id, naverPassword) {
  const run = runRecord(db, id), scope = JSON.parse(run.scope_json || '{}');
  const sourceDate = scope.sourceDate || sourceDay(run.created_at);
  const files = db.prepare('SELECT kind, name, content FROM invoice_files WHERE run_id = ? ORDER BY id').all(run.id);
  requireSavedInvoiceRematch(db, run, sourceDate, files);
  const byKind = kind => files.filter(file => file.kind === kind).map(file => ({ name: file.name, buffer: Buffer.from(file.content) }));
  return { naverFiles: await unlockNaverFiles(byKind('naver'), naverPassword), courierFiles: byKind('courier'),
    mall: run.mall, store: run.store, carrier: { code: run.carrier_code, name: run.carrier_name }, sourceDate, rematchedFromRunId: run.id };
}

function collectedInvoiceProducts(db, rows, issues) {
  const products = new Map();
  const findOrder = db.prepare(`SELECT quantity, product_name, option_name, json_extract(order_json, '$.status') AS status
    FROM order_intake_items WHERE id = ?`);
  for (const row of rows) {
    const prior = products.get(row.productOrderId);
    if (prior) {
      if (prior.orderId !== row.orderId || prior.store !== row.store) issue(issues, 'naver_conflict',
        '같은 상품주문번호가 서로 다른 스토어나 주문에 연결되어 있습니다.', { productOrderId: row.productOrderId, blocking: true });
      continue;
    }
    const order = findOrder.get(row.orderItemId);
    const { recipient, phone, address } = row.orderDestination || row;
    products.set(row.productOrderId, { productOrderId: row.productOrderId, orderId: row.orderId, store: row.store,
      quantity: order.quantity, productName: order.product_name, optionName: order.option_name, recipient, phone, address,
      status: text(order.status), detailStatus: '', sourceTrackingNumber: '', sourceCarrier: '', sources: [] });
  }
  return [...products.values()];
}

export function importInvoiceFiles(db, { naverFiles = [], courierFiles, mall = 'naver', store = 'default', carrier, batchIds, sourceDate,
  runningBatchIds = [], rematchedFromRunId } = {}) {
  if (mall !== 'naver' || typeof store !== 'string' || !store.trim() || store.length > 120) throw new Error('현재 지원하는 몰과 스토어를 확인해 주세요.');
  if (!CARRIERS.some(item => item.code === carrier?.code && item.name === carrier?.name)) throw new Error('택배사를 목록에서 명시적으로 선택해 주세요.');
  if (sourceDate === undefined && batchIds === undefined) throw new Error('송장 처리 날짜 또는 조회할 주문 작업을 확인해 주세요.');
  const requested = batchIds === undefined ? [] : selectedBatches(db, batchIds, sourceDate !== undefined);
  const processingDate = sourceDate === undefined ? requested.map(batch => sourceDay(batch.createdAt)).sort().at(-1) || sourceDay(Date.now()) : sourceDate;
  invoiceDateRange(processingDate);
  if (processingDate === undefined) throw new Error('송장 처리 기준 날짜를 확인해 주세요.');
  const fromCollection = !naverFiles.length;
  if (fromCollection && carrier.code !== 'KGB') throw new Error('주문 파일 없이 매칭할 때는 로젠택배와 로젠 출력완료 엑셀을 사용해 주세요.');
  const files = [...(fromCollection ? [] : inputFiles(naverFiles, 'naver')), ...inputFiles(courierFiles, 'courier')];
  if (rematchedFromRunId) requireSavedInvoiceRematch(db, runRecord(db, rematchedFromRunId), processingDate, files);
  const issues = [], parsed = parseInputs(files, issues), { parcels } = parsed;
  const revertedRefs = addRevertedDispatchIssues(db, parcels, issues);
  const currentParcels = parcels.filter(row => !revertedRefs.has(row.internalId));
  const returnedRefs = new Set(currentParcels.filter(row => fromCollection ? row.internalId : row.validIds).map(row => row.internalId));
  const dispatch = dispatchInvoiceRows(db, [...new Set([...returnedRefs].map(dispatchBoxId).filter(Boolean))], store.trim())
    .filter(row => returnedRefs.has(row.internalId));
  if (fromCollection && !dispatch.length) {
    if (revertedRefs.size) throw new Error('로젠 파일에 연결할 출고 등록 상자가 없습니다. 출고 등록을 되돌린 상자는 새 로젠 엑셀로 다시 출력해 주세요.');
    throw new Error('로젠 파일의 주문번호와 연결되는 출고 등록 상자가 없습니다. 상품명 정리에서 출고한 주문이라면 네이버 주문 파일도 첨부해 주세요.');
  }
  const dispatchBoxIds = [...new Set(dispatch.map(row => row.source.dispatchBoxId))];
  const legacy = legacyRows(db), allSaved = [...legacy, ...dispatch];
  const candidates = dispatch.filter(row => row.supported && row.naverApplicable && row.shipmentType !== 'exchange' && (!fromCollection || !row.directExchange));
  const products = fromCollection ? collectedInvoiceProducts(db, candidates, issues) : parsed.products;
  const orderIds = new Set(products.map(product => product.orderId));
  const registered = candidates.filter(row => products.some(product => matchesProduct(row, product)));
  const legacyTargets = fromCollection ? [] : legacy.filter(row => !revertedRefs.has(row.internalId) && row.shipmentType !== 'exchange' && orderIds.has(row.orderId)
    && (returnedRefs.has(row.internalId) || products.some(product => product.orderId === row.orderId
      && !registered.some(saved => matchesProduct(saved, product)))));
  const saved = [...legacyTargets, ...registered];
  const scopeIds = [...new Set(legacyTargets.map(row => row.source.batchId))].sort((a, b) => a - b);
  const targetSource = fromCollection ? collectedTargets : 'naver_file';
  const outsideBatchIds = [...new Set(outsideCandidates({ matchingVersion, targetSource, sourceDate: processingDate, orderIds: [...orderIds] }, legacy)
    .map(row => row.source.batchId))];
  const evidenceInternalIds = [...new Set(saved.map(row => row.internalId).filter(Boolean))];
  const evidence = allSaved.filter(row => row.shipmentType !== 'exchange' && orderIds.has(row.orderId) || evidenceInternalIds.includes(row.internalId));
  if (scopeIds.some(id => runningBatchIds.includes(id))) throw new Error('연결할 주문의 상품명 정리가 진행 중입니다. 완료 후 매칭해 주세요.');
  const draftKey = hash([matchingVersion, mall, store.trim(), carrier.code, processingDate]);
  const relevant = saved.filter(row => row.supported && row.naverApplicable && row.internalId && row.orderId);
  const addressReviews = carrier.code === 'KGB' ? [...addressReviewPairs(currentParcels, dispatch).keys()]
    .map(key => [key, invoiceAddressVerdict(db, key)]).filter(([, verdict]) => verdict).sort() : [];
  const inputFingerprint = hash([matchingVersion, mall, store.trim(), carrier.code, processingDate, scopeIds,
    files.map(file => [file.kind, file.sha256]).sort(), signature(evidence),
    ...(dispatch.length ? [dispatch.map(row => [row.source.rowId, row.blocked || fromCollection && row.collectedBlocked])] : []),
    ...(fromCollection ? [products] : []), ...(revertedRefs.size ? [[...revertedRefs].sort()] : []),
    ...(addressReviews.length ? [addressReviews] : [])]);
  const existing = db.prepare(`SELECT id, generated_at FROM invoice_runs WHERE fingerprint = ?
    OR json_extract(scope_json, '$.inputFingerprint') = ? ORDER BY id DESC LIMIT 1`).get(inputFingerprint, inputFingerprint);
  const latestDraft = db.prepare('SELECT id FROM invoice_runs WHERE draft_key = ? ORDER BY id DESC LIMIT 1').get(draftKey);
  if (existing && (rematchedFromRunId || existing.generated_at || existing.id === latestDraft?.id)) {
    const detail = invoiceDetail(db, existing.id);
    const requireCurrentItems = fromCollection || rematchedFromRunId;
    if (!requireCurrentItems || !detail.items.some(item => item.superseded)) return detail;
  }
  const fingerprint = existing ? hash([inputFingerprint, randomUUID()]) : inputFingerprint;
  const internal = new Map();
  for (const parcel of currentParcels.filter(row => row.validIds)) {
    if (!internal.has(parcel.internalId)) internal.set(parcel.internalId, []);
    internal.get(parcel.internalId).push(parcel);
  }
  addCarrierOwnershipIssues(db, carrier.code, currentParcels.filter(row => row.validIds), issues, dispatch, parcels);
  const previous = db.prepare(`SELECT i.*, r.carrier_code FROM invoice_items i JOIN invoice_runs r ON r.id = i.run_id
    WHERE r.mall = ? AND r.store = ? AND r.carrier_code = ? ORDER BY i.id DESC`).all(mall, store.trim(), carrier.code);
  const hydrateParcel = parcelHydrator(db, parcels);
  const physical = new Map([...internal].map(([key, records]) => {
    const orderIds = new Set(relevant.filter(row => row.internalId === key).map(row => row.orderId));
    const old = previous.find(row => orderIds.has(row.order_id) && (row.internal_id === key
      || JSON.parse(row.shipments_json).some(parcel => parcel.internalId === key)));
    const history = old ? JSON.parse(old.shipments_json).filter(parcel => parcel.internalId === key || (!parcel.internalId && old.internal_id === key)).map(hydrateParcel) : [];
    return [key, physicalParcels(records, issues, key, history)];
  }));
  for (const row of saved) {
    const extra = { internalId: row.internalId, source: row.source };
    if (!row.supported) issue(issues, 'unsupported_mall', '선택한 출고 중 현재 지원하지 않는 판매채널이 있습니다.', extra);
    else if (!row.internalId || !row.orderId) issue(issues, 'invalid_saved_id', row.numberProblems.join('\n'), extra);
    else if (!products.some(product => product.orderId === row.orderId)) issue(issues, 'missing_naver_order', '저장된 출고는 있으나 연결할 네이버 주문 원본이 없습니다.', extra);
    else if (!physical.has(row.internalId)) issue(issues, 'missing_courier', '선택한 저장 출고에 연결되는 유효한 택배 송장이 없습니다.', extra);
  }
  for (const [internalId] of internal) {
    const matches = relevant.filter(row => row.internalId === internalId);
    if (!matches.length) {
      if (!dispatch.some(row => row.internalId === internalId)) issue(issues, 'unmatched_courier', '저장된 유효 주문에 연결되지 않는 택배 송장이 있습니다. 취소로 단정하지 않고 확인해 주세요.', { internalId });
    }
    else if (!matches.some(row => products.some(product => product.orderId === row.orderId))) {
      issue(issues, 'missing_naver_order', '저장된 출고는 있으나 연결할 네이버 주문 원본이 없습니다.', { internalId });
    }
    else if (conflictingLegacy(allSaved, internalId)) {
      issue(issues, 'legacy_conflict', '같은 내부 출고번호의 저장 주문 내용이 서로 다릅니다.', { internalId, blocking: true });
    }
  }
  const previousDetails = new Map();
  const previousItem = prior => {
    if (!previousDetails.has(prior.run_id)) previousDetails.set(prior.run_id, invoiceDetail(db, prior.run_id));
    return previousDetails.get(prior.run_id).items.find(row => row.id === prior.id);
  };
  const membersByBox = new Map();
  for (const row of dispatch) membersByBox.set(row.internalId, (membersByBox.get(row.internalId) || 0) + 1);
  const prepared = products.map(product => {
    let matches = relevant.filter(row => matchesProduct(row, product)), shipmentAssignment = null;
    if (matches.some(row => row.source.dispatchBoxId)) matches = matches.filter(row => row.source.dispatchBoxId || physical.has(row.internalId));
    const prior = previous.find(row => row.product_order_id === product.productOrderId);
    const expected = prior ? JSON.parse(prior.expected_json) : null;
    if (expected?.shipmentAssignment && assignmentMatches(product, expected.shipmentAssignment, JSON.parse(prior.source_rows_json), allSaved)) {
      matches = matches.filter(row => row.internalId === expected.shipmentAssignment.internalId);
      shipmentAssignment = { ...expected.shipmentAssignment, sourceBinding: sourceBinding(product.orderId, matches.map(row => row.source), allSaved) };
    }
    const ids = [...new Set(matches.map(row => row.internalId).filter(Boolean))];
    let internalId = ids.length === 1 ? ids[0] : '';
    let parcel = physical.get(internalId) || { shipments: ids.flatMap(key => physical.get(key)?.shipments || []), representative: '' };
    const sameRecipient = matches.every(row => sameContact(row, product));
    const active = parcel.shipments.filter(shipment => shipment.valid === true);
    const registeredSplit = ids.length > 1 && matches.every(row => row.source.dispatchBoxId)
      && new Set(matches.map(row => row.store)).size === 1 && ids.every(key => physical.get(key)?.representative);
    if (registeredSplit) internalId = ids[0];
    if (ids.length > 1 && matches.every(row => !row.source.dispatchBoxId)
      && products.filter(row => row.orderId === product.orderId).length === 1 && sameRecipient
      && matches.every(row => row.internalId && physical.has(row.internalId))
      && ids.every(key => physical.has(key) && !issues.some(warning => warning.internalId === key && warning.blocking))
      && !parcel.shipments.some(shipment => shipment.valid === null) && active.length
      && active.every(shipment => integer(shipment.round) !== null)
      && new Set(active.map(shipment => integer(shipment.round))).size === active.length
      && new Set(active.map(shipment => shipment.trackingNumber)).size === active.length) {
      const first = [...active].sort((a, b) => integer(a.round) - integer(b.round))[0];
      internalId = first.internalId;
      parcel = { ...parcel, representative: first.trackingNumber };
    }
    if (!matches.length) issue(issues, 'missing_saved_order', '① 네이버 발송 대상이지만 ② 확인한 주문에 연결할 유효한 주문번호가 없고 ③ 송장도 연결되지 않았습니다. 누락 여부를 확인해 주세요.',
      { productOrderId: product.productOrderId, blocking: true });
    else if (!internalId || !physical.has(internalId)) issue(issues, ids.length > 1 ? 'split_mapping' : 'unmatched_order',
      ids.length > 1 ? '같은 주문의 여러 내부 출고와 개별 상품의 연결을 확인해야 합니다.' : '상품주문에 연결되는 내부 출고 또는 송장이 없습니다.',
      { productOrderId: product.productOrderId, blocking: true });
    if (matches.some(row => row.orderDestination)) {
      if (!completeSplitBoxDestinations(product, matches)) {
        issue(issues, 'box_shipping_unverified', '상자별 배송지를 확인하려면 네이버 원본과 분리 출고 상자 전체의 수량·배송지를 확인해 주세요.',
          { productOrderId: product.productOrderId, blocking: true });
      } else {
        for (const box of matches) {
          const labels = active.filter(shipment => shipment.internalId === box.internalId);
          const scope = { productOrderId: product.productOrderId, internalId: box.internalId, blocking: true };
          if (!labels.length) {
            issue(issues, 'box_tracking_missing', '등록한 상자의 유효한 택배 송장을 확인해 주세요.', scope);
          } else if (labels.some(shipment => !parcelMatchesBox(db, shipment, box))) {
            issue(issues, 'box_recipient_mismatch', boxAddressWarning(db, labels, box), scope);
          }
        }
      }
    } else if (matches.length && !sameRecipient) {
      issue(issues, 'recipient_mismatch', '네이버 원본과 저장된 주문의 수취 정보가 다릅니다.', { productOrderId: product.productOrderId });
    }
    reviewDispatchSources(issues, product.productOrderId, matches.filter(row => row.source.dispatchBoxId), fromCollection);
    if (fromCollection && matches.reduce((sum, row) => sum + row.quantity, 0) !== product.quantity) {
      issue(issues, 'dispatch_quantity_mismatch', '등록 상자의 상품 수량과 수집 주문의 잔여 수량이 다릅니다.',
        { productOrderId: product.productOrderId, blocking: true });
    }
    if ((fromCollection || carrier.code === 'KGB') && !matches.some(row => row.orderDestination)) {
      for (const box of matches.filter(row => row.source.dispatchBoxId)) {
        const labels = active.filter(label => label.internalId === box.internalId
          && (fromCollection || label.recipient && label.phone && label.address));
        if (labels.some(label => !parcelMatchesBox(db, label, box))) {
          issue(issues, 'box_recipient_mismatch', boxAddressWarning(db, labels, box),
            { productOrderId: product.productOrderId, internalId: box.internalId, blocking: true });
        }
      }
    }
    if (canceled(product.status) || /취소|반품/.test(product.detailStatus)) {
      issue(issues, 'source_canceled', '네이버 원본에 취소·반품 정보가 있어 출고 대상에서 보류했습니다.', { productOrderId: product.productOrderId, blocking: true });
    }
    let trackingSelection;
    if (carrier.code === 'KGB' && registeredSplit && completeSplitBoxDestinations(product, matches)
      && active.length === matches.length && !parcel.shipments.some(shipment => shipment.valid === null)
      && new Set(active.map(shipment => shipment.trackingNumber)).size === active.length
      && matches.every(box => active.some(shipment => parcelMatchesBox(db, shipment, box)
        && internal.get(box.internalId).some(row => row.trackingNumber === shipment.trackingNumber)))
      && !issues.some(warning => warning.blocking && (warning.productOrderId === product.productOrderId || ids.includes(warning.internalId)))) {
      const alreadyRegistered = [carrier.code, carrier.name].includes(product.sourceCarrier) && registeredStatuses.has(compact(product.status))
        ? active.find(shipment => shipment.trackingNumber === product.sourceTrackingNumber) : null;
      const mayPreserve = prior && (expected.trackingSelection || prior.registration_state === 'complete');
      const old = mayPreserve ? previousItem(prior) : null;
      const human = old?.trackingSelection?.mode === 'split' && old.trackingSelection.actor !== 'system0';
      const confirmed = old?.statusFresh && old.registrationState === 'complete' && old.naverRegistration?.matches === true;
      const sameAllocations = old && old.orderId === product.orderId && old.quantity === product.quantity && sameContact(old, product)
        && old.sourceRows.length === matches.length && matches.every(row => old.sourceRows.some(source => source.rowId === row.source.rowId));
      const preserved = sameAllocations && (human || confirmed)
        ? active.find(shipment => shipment.trackingNumber === old.trackingNumber && shipment.internalId === old.internalId) : null;
      const solo = matches.some(row => membersByBox.get(row.internalId) > 1)
        ? matches.filter(row => membersByBox.get(row.internalId) === 1).sort((left, right) => left.source.dispatchBoxId - right.source.dispatchBoxId)[0] : null;
      const preferred = solo && active.find(shipment => shipment.internalId === solo.internalId);
      const first = human && preserved || alreadyRegistered || preserved || preferred || parcels.find(row => row.validIds
        && active.some(shipment => shipment.internalId === row.internalId && shipment.trackingNumber === row.trackingNumber));
      const kept = first === preserved;
      internalId = first.internalId;
      parcel = { ...parcel, representative: first.trackingNumber };
      trackingSelection = { mode: 'split', trackingNumber: first.trackingNumber,
        checkedAt: kept && human ? old.trackingSelection.checkedAt : new Date().toISOString(),
        actor: kept && human ? old.trackingSelection.actor : 'system0',
        basis: kept ? human ? 'employee_choice' : 'naver_confirmed' : alreadyRegistered ? 'naver_registered'
          : preferred ? 'sole_product_box' : 'courier_file_order',
        binding: selectionBinding({ ...product, internalId, physicalShipments: parcel.shipments }, allSaved, first.trackingNumber) };
    }
    if (product.sourceTrackingNumber && product.sourceTrackingNumber !== parcel.representative) issue(issues, 'source_tracking_conflict',
      '네이버 원본에 이미 다른 송장이 등록되어 있습니다.', { productOrderId: product.productOrderId, blocking: true });
    const sourceComplete = product.sourceTrackingNumber === parcel.representative && parcel.representative
      && [carrier.code, carrier.name].includes(product.sourceCarrier) && registeredStatuses.has(compact(product.status));
    return { product, internalId, matches, ...parcel, trackingSelection, shipmentAssignment, sourceComplete: Boolean(sourceComplete) };
  });
  const trackingOrders = new Map();
  const trackingDispatches = new Map(), dispatchParents = new Map();
  const revertedTracking = new Set(parcels.filter(row => row.validIds && revertedRefs.has(row.internalId)).map(row => row.trackingNumber));
  for (const row of dispatch.filter(row => row.provider === 'naver' && row.shipmentType !== 'exchange')) {
    if (!dispatchParents.has(row.internalId)) dispatchParents.set(row.internalId, new Set());
    dispatchParents.get(row.internalId).add(JSON.stringify([row.store, row.orderId]));
  }
  for (const item of prepared) for (const shipment of item.shipments.filter(row => row.valid !== false)) {
    if (!trackingOrders.has(shipment.trackingNumber)) trackingOrders.set(shipment.trackingNumber, new Set());
    trackingOrders.get(shipment.trackingNumber).add(item.product.orderId);
    if (dispatchParents.has(shipment.internalId)) {
      if (!trackingDispatches.has(shipment.trackingNumber)) trackingDispatches.set(shipment.trackingNumber, new Set());
      trackingDispatches.get(shipment.trackingNumber).add(shipment.internalId);
    }
  }
  for (const item of prepared) {
    const extra = { productOrderId: item.product.productOrderId, blocking: true };
    if (item.shipments.some(row => trackingOrders.get(row.trackingNumber)?.size > 1 || dispatchParents.get(row.internalId)?.size > 1)) {
      issue(issues, 'center_required', '서로 다른 네이버 주문번호의 합포장은 네이버 센터에서 처리해야 합니다.', extra);
    }
    if (item.shipments.some(row => trackingDispatches.get(row.trackingNumber)?.size > 1)) {
      issue(issues, 'dispatch_tracking_conflict', '서로 다른 등록 상자에 같은 송장번호가 들어 있습니다.', extra);
    }
    if (item.shipments.some(row => row.valid !== false && revertedTracking.has(row.trackingNumber))) {
      issue(issues, 'reverted_tracking_conflict', '출고 등록을 되돌린 상자와 같은 송장번호입니다. 실제 출고할 상자의 송장을 확인해 주세요.', extra);
    }
  }
  const registrationSignature = (product, internalId, trackingNumber, shipments) => hash([
    product.orderId, product.quantity, compact(product.recipient), phone(product.phone), compact(product.address), internalId, trackingNumber,
    shipments.map(parcel => [parcel.internalId, parcel.trackingNumber, parcel.round, parcel.originalTrackingNumber, parcel.valid, parcel.replacedBy]).sort(),
  ]);
  for (const item of prepared) {
    const prior = previous.find(row => row.product_order_id === item.product.productOrderId);
    if (!prior) continue;
    const expected = JSON.parse(prior.expected_json), oldShipments = JSON.parse(prior.shipments_json);
    const sameBasis = registrationSignature(expected, prior.internal_id, prior.tracking_number, oldShipments)
      === registrationSignature(item.product, item.internalId, prior.tracking_number, item.shipments)
      && item.shipments.some(parcel => parcel.valid === true && parcel.trackingNumber === prior.tracking_number);
    const sameReview = sameBasis && ['status', 'detailStatus', 'sourceTrackingNumber', 'sourceCarrier']
      .every(key => expected[key] === item.product[key]);
    if (sameReview && (prior.note || db.prepare('SELECT 1 FROM invoice_revisions WHERE item_id = ? LIMIT 1').get(prior.id))) {
      item.reviewPrior = prior;
      item.representative = prior.tracking_number;
      const candidate = { ...item.product, internalId: item.internalId, trackingNumber: prior.tracking_number, physicalShipments: item.shipments };
      if (selectionBindingMatches(candidate, expected.trackingSelection, allSaved, prior.tracking_number)) {
        item.trackingSelection = expected.trackingSelection;
      }
    }
    const old = previousItem(prior);
    const oldDetail = previousDetails.get(prior.run_id);
    if (sameReview) for (const warning of issues) {
      const reviewed = oldDetail.issues.find(saved => saved.key === warning.key && saved.message === warning.message && saved.resolved);
      if (reviewed) { warning.resolved = true; warning.note = reviewed.note; }
    }
    const unchangedCollectedRegistration = fromCollection && sameBasis && old?.statusFresh && prior.registration_state === 'complete'
      && item.representative === prior.tracking_number;
    if (!item.sourceComplete && !unchangedCollectedRegistration && ((prior.status_checked_at && prior.registration_state === 'complete')
      || (expected.registrationRecheck && (!old?.statusFresh || !['pending', 'complete'].includes(prior.registration_state))))) item.registrationRecheck = true;
    if (!prior.status_checked_at || !['complete', 'conflict'].includes(prior.registration_state)) continue;
    if (!old?.statusFresh || old.superseded) continue;
    if (prior.registration_state === 'complete' && !item.sourceComplete && !unchangedCollectedRegistration) continue;
    if (registrationSignature(expected, prior.internal_id, prior.tracking_number, oldShipments)
      === registrationSignature(item.product, item.internalId, item.representative, item.shipments)) item.prior = prior;
  }
  const id = transaction(db, () => {
    const pending = db.prepare(`SELECT s.run_id FROM channel_attempts t JOIN channel_submissions s ON s.id=t.submission_id,
      json_each(t.unit_json,'$.boxIds') b WHERE t.state='pending' AND b.value IN (SELECT value FROM json_each(?)) LIMIT 1`)
      .get(JSON.stringify(dispatchBoxIds));
    if (pending) throw Object.assign(new Error('송장 작업 #' + pending.run_id + '의 판매채널 전송 결과를 먼저 재조회해 주세요.'), { status: 409, code: 'channel_pending' });
    const runId = Number(db.prepare(`INSERT INTO invoice_runs (mall, store, carrier_name, carrier_code, fingerprint, legacy_signature, issues_json, scope_json, draft_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(mall, store.trim(), carrier.name, carrier.code, fingerprint, signature(evidence), JSON.stringify(issues),
      JSON.stringify({ sourceDate: processingDate, orderIds: [...orderIds], evidenceInternalIds, batchIds: scopeIds, outsideBatchIds,
        ...(fromCollection ? { targetSource } : {}),
        sourceRowIds: saved.map(row => row.source.rowId), ...(dispatchBoxIds.length ? { dispatchBoxIds } : {}),
        ...(rematchedFromRunId ? { rematchedFromRunId } : {}), inputFingerprint, matchingVersion }), draftKey).lastInsertRowid);
    const addFile = db.prepare('INSERT INTO invoice_files (run_id, kind, name, sha256, content) VALUES (?, ?, ?, ?, ?)');
    for (const file of files) {
      const fileId = Number(addFile.run(runId, file.kind, file.name, file.sha256, file.buffer).lastInsertRowid);
      if (file.kind === 'courier' && carrier.code === 'KGB') {
        indexInvoiceCarrierFile(db, { fileId, carrierCode: carrier.code, parcels: parcels.filter(parcel => parcel.source.fileHash === file.sha256) });
      }
    }
    const addItem = db.prepare(`INSERT INTO invoice_items (run_id, product_order_id, order_id, internal_id, tracking_number,
      expected_json, shipments_json, source_rows_json, decision, note, registration_state, status_checked_at, status_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const item of prepared) {
      if (item.shipments.filter(parcel => parcel.valid === true).length > 1 && !item.trackingSelection) {
        issue(issues, 'tracking_review_required', '여러 유효 송장이 있습니다. 직원이 송장 교체 또는 분할 출고를 선택해 주세요.',
          { productOrderId: item.product.productOrderId, blocking: true });
      }
      const warnings = issues.filter(warning => warning.productOrderId === item.product.productOrderId
        || warning.internalId && item.shipments.some(shipment => shipment.internalId === warning.internalId));
      const reviewedIssueKeys = selectionReviewKeys({ ...item.product, internalId: item.internalId, trackingNumber: item.representative, physicalShipments: item.shipments }, item.trackingSelection, allSaved, warnings);
      const originalDecision = item.registrationRecheck || warnings.some(warning => warningNeedsItemReview(warning, { reviewedIssueKeys })) || !item.representative ? 'hold' : 'include';
      const review = item.reviewPrior, safeReview = review && (review.decision !== 'include' || (!item.registrationRecheck && !warnings.some(warning => warningNeedsItemReview(warning, { reviewedIssueKeys }))));
      const decision = safeReview ? review.decision : originalDecision, note = safeReview || item.registrationRecheck ? review?.note || '' : '';
      const inserted = addItem.run(runId, item.product.productOrderId, item.product.orderId, item.internalId, item.representative,
        JSON.stringify({ ...item.product, trackingSelection: item.trackingSelection || null, shipmentAssignment: item.shipmentAssignment,
          registrationRecheck: Boolean(item.registrationRecheck), sourceComplete: item.sourceComplete, cleanedName: item.matches[0]?.cleanedName || item.product.productName,
          sourceBinding: sourceBinding(item.product.orderId, item.matches.map(row => row.source), allSaved) }),
        JSON.stringify(item.shipments), JSON.stringify(item.matches.map(row => row.source)),
        decision, note, item.prior?.registration_state || 'unchecked',
        item.prior?.status_checked_at || null, item.prior?.status_json || null);
      if (safeReview || (item.registrationRecheck && review)) db.prepare('INSERT INTO invoice_revisions (item_id, before_json, after_json) VALUES (?, ?, ?)').run(Number(inserted.lastInsertRowid),
        JSON.stringify({ decision: originalDecision, note: '', trackingNumber: item.representative }),
        JSON.stringify({ decision, note, trackingNumber: item.representative, copiedFromItemId: review.id }));
    }
    if (prepared.length && prepared.every(item => item.prior?.status_checked_at)) db.prepare('UPDATE invoice_runs SET status_checked_at = ? WHERE id = ?')
      .run(prepared.map(item => item.prior.status_checked_at).sort()[0], runId);
    // 완료 후 다른 라벨이 들어오면 이전 인계·등록 이력은 남기고 해당 상자만 다시 확인한다.
    const proofs = db.prepare(`SELECT p.box_id,p.tracking_number FROM channel_box_proofs p
      JOIN order_dispatch_completions c ON c.dispatch_box_id=p.box_id AND c.source='channel'
      WHERE p.box_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(dispatchBoxIds));
    if (proofs.length) {
      const labels = dispatchBoxTracking(db, proofs.map(p => p.box_id));
      for (const proof of proofs) {
        const label = labels.get(proof.box_id);
        if (label?.number === proof.tracking_number && label.carrierName === '로젠택배') continue;
        db.prepare(`UPDATE order_dispatch_completions SET source=NULL,completed_at=NULL,reason=NULL
          WHERE dispatch_box_id=? AND source='channel'`).run(proof.box_id);
        db.prepare(`INSERT INTO channel_events(item_id,run_id,actor,observed_at,state,reason,tracking_number)
          SELECT order_item_id,?,'system:import',?,'hold','실물 송장 변경 · 등록 재확인 필요',?
          FROM active_dispatch_items WHERE dispatch_box_id=?`).run(runId, new Date().toISOString(), label?.number || '', proof.box_id);
      }
    }
    return runId;
  });
  return invoiceDetail(db, id);
}

function currentItems(db, run) {
  return db.prepare(`SELECT i.* FROM invoice_items i JOIN invoice_runs r ON r.id = i.run_id
    WHERE r.mall = ? AND r.store = ? ORDER BY i.id DESC`).all(run.mall, run.store);
}

function assignmentOrders(items, issues) {
  return new Set(items.filter(item => (item.shipmentAssignment || issues.some(warning => warning.kind === 'split_mapping'
    && warning.productOrderId === item.productOrderId)) && items.filter(other => other.orderId === item.orderId).length > 1).map(item => item.orderId));
}

function orderViews(saved, parcels, items, issues, allSaved, fromCollection) {
  const separate = assignmentOrders(items, issues);
  const orders = saved.filter(row => row.shipmentType === 'exchange' || !separate.has(row.orderId)).map(row => {
    if (row.shipmentType === 'exchange') return sourceOrder(row);
    const result = sourceOrder(row), related = items.filter(item => item.sourceRows.some(source => source.rowId === row.source.rowId));
    const couriers = row.internalId ? parcels.filter(parcel => parcel.internalId === row.internalId) : [];
    result.itemIds = related.map(item => item.id);
    result.trackingNumbers = [...new Set(couriers.map(parcel => parcel.trackingNumber || parcel.originalTrackingNumberValue).filter(Boolean))];
    result.courierRows = couriers.map(parcel => ({ trackingNumber: parcel.trackingNumber || parcel.originalTrackingNumberValue, ...parcel.source }));
    const warnings = issues.filter(warning => warning.source?.rowId === row.source.rowId
      || (row.internalId && warning.internalId === row.internalId) || related.some(item => item.issues.includes(warning.key)));
    result.issues = warnings.map(warning => warning.key);
    if (result.state !== 'not_matched') return result;
    if (couriers.some(parcel => !parcel.validIds)) {
      result.state = 'invalid_id'; result.reason = [...new Set(couriers.filter(parcel => !parcel.validIds).map(courierIdReason))].join('\n');
    }
    else if (!related.length) { result.state = 'missing_naver'; result.reason = '이 출고의 주문번호와 연결되는 네이버 상품주문이 없습니다.'; }
    else if (!couriers.length) { result.state = 'missing_courier'; result.reason = '이 출고번호와 연결되는 택배사 송장이 없습니다.'; }
    else if (related.every(item => item.decision === 'exclude')) { result.state = 'excluded'; result.reason = '담당자가 등록 대상에서 제외했습니다.'; }
    else if (related.some(item => decisionNeedsReview(item, warnings) || item.registrationState === 'conflict' || item.superseded)
      || warnings.some(warning => related.some(item => item.issues.includes(warning.key) && warningNeedsItemReview(warning, item)))) {
      result.state = 'hold'; result.reason = warnings.find(warning => related.some(item => item.issues.includes(warning.key) && warningNeedsItemReview(warning, item)))?.message
        || related.find(item => item.registrationState === 'conflict')?.registrationNote || '연결된 상품주문을 보류하거나 확인할 내용이 있습니다.';
    } else if (related.every(item => item.registrationState === 'complete' && item.statusFresh)) {
      result.state = 'complete'; result.reason = '연결된 모든 상품주문의 송장 등록을 조회로 확인했습니다.';
    } else { result.state = 'ready'; result.reason = '선택한 출고와 송장이 연결되었습니다.'; }
    return result;
  });
  for (const item of items.filter(item => !item.sourceRows.length || separate.has(item.orderId))) {
    const originalSource = separate.has(item.orderId) && (item.shipmentAssignment || new Set(item.sourceRows.map(source => source.batchId)).size === 1)
      ? item.sourceRows[0] : null;
    const source = originalSource && !originalSource.dispatchBoxId && !item.shipmentAssignment ? { batchId: originalSource.batchId,
      batchCreatedAt: originalSource.batchCreatedAt, sourceFile: new Set(item.sourceRows.map(source => source.sourceFile)).size === 1 ? originalSource.sourceFile : '' }
      : originalSource;
    const warning = issues.find(warning => item.issues.includes(warning.key) && warningNeedsItemReview(warning, item));
    const state = !item.sourceRows.length ? 'missing_saved_order' : item.decision === 'exclude' ? 'excluded'
      : warning || decisionNeedsReview(item, issues) || !item.trackingNumber ? 'hold'
        : item.statusFresh && item.registrationState === 'complete' ? 'complete' : 'ready';
    orders.push({
      key: 'naver-' + item.productOrderId, sourceType: source?.dispatchBoxId ? 'registered_dispatch' : source ? 'saved_product' : 'naver_only', rowId: null, batchId: source?.batchId ?? null,
      productOrderId: item.productOrderId, orderId: item.orderId, internalId: item.internalId,
      recipient: item.recipient, phone: item.phone, cleanedName: item.assignmentValid ? item.cleanedName
        : separate.has(item.orderId) ? item.optionName || item.productName : item.productName, originalName: item.productName,
      optionName: item.optionName, itemIds: [item.id], trackingNumbers: item.trackingNumber ? [item.trackingNumber] : [], courierRows: [],
      state, reason: warning?.message || (state === 'ready' ? '선택한 출고와 송장이 연결되었습니다.' : state === 'complete' ? '네이버 등록 확인 완료'
        : '① 네이버에는 있으나 ② 확인한 주문과 ③ 송장에 연결되지 않은 발송 대상입니다.'),
      issues: item.issues, channels: item.channels, source: { ...(source || item.naverSources?.[0]) },
    });
  }
  const sourcePositions = new Map(saved.map((row, index) => [row.source.rowId, index]));
  orders.sort((left, right) => (sourcePositions.get(left.source?.rowId) ?? Infinity) - (sourcePositions.get(right.source?.rowId) ?? Infinity));
  const revertedByReference = new Map(issues.filter(warning => warning.kind === 'reverted_dispatch').map(warning => [warning.internalId, warning]));
  const unmatchedCouriers = parcels.filter(parcel => revertedByReference.has(parcel.internalId)
    || !parcel.internalId || !saved.some(row => row.internalId === parcel.internalId)).map(parcel => {
    const reverted = revertedByReference.get(parcel.internalId);
    const outside = parcel.internalId && allSaved.some(row => row.internalId === parcel.internalId);
    const registered = allSaved.filter(row => row.source.dispatchBoxId && row.internalId === parcel.internalId);
    const providers = [...new Set(registered.map(row => row.provider))];
    const state = reverted ? 'reverted_dispatch' : !parcel.validIds ? 'invalid_id'
      : providers.length && !providers.includes('naver') ? 'unsupported_mall' : outside ? 'outside_scope' : 'missing_saved_order';
    const reason = reverted?.message || (state === 'invalid_id' ? courierIdReason(parcel)
      : state === 'unsupported_mall' && registered.every(row => row.directExchange) ? '직접 교환으로 별도 출고한 상자입니다. 네이버 등록 대상에서 제외합니다.'
      : state === 'unsupported_mall' ? '다른 판매채널에서 출고 등록한 상자로 이번 네이버 엑셀에는 포함하지 않습니다.'
      : state === 'outside_scope' && providers.length ? fromCollection ? '네이버 등록용 상품주문을 연결할 수 없는 출고 상자입니다.'
        : '출고 등록한 상자의 상품주문이 이번 네이버 파일에 없습니다.'
      : state === 'outside_scope' && fromCollection ? '상품명 정리로 처리한 주문입니다. 네이버 주문 파일도 첨부해 주세요.'
      : state === 'outside_scope' ? '같은 내부 출고번호의 저장 주문은 있으나 이번에 선택한 작업 범위 밖입니다.'
        : '같은 내부 출고번호의 유효한 저장 출고 주문을 찾을 수 없습니다.');
    const warning = issues.find(warning => warning.source?.fileHash === parcel.source.fileHash
      && warning.source?.sourceSheet === parcel.source.sourceSheet && warning.source?.sourceRow === parcel.source.sourceRow
      && warning.kind === 'reverted_dispatch') || issues.find(warning => warning.source?.fileHash === parcel.source.fileHash
      && warning.source?.sourceSheet === parcel.source.sourceSheet && warning.source?.sourceRow === parcel.source.sourceRow)
      || issues.find(warning => warning.internalId === parcel.internalId && warning.kind === 'unmatched_courier');
    return { key: hash(parcel.source).slice(0, 24), recipient: parcel.recipient, phone: parcel.phone,
      trackingNumber: parcel.trackingNumber || parcel.originalTrackingNumberValue, internalId: parcel.internalId || parcel.originalInternalId,
      ...parcel.source, source: { ...parcel.source }, issueKey: warning?.key || '', state, reason,
      ...(providers.length ? { providers } : {}) };
  });
  return { orders, unmatchedCouriers };
}

export function invoiceDetail(db, id, { includeAddressReviews = false } = {}) {
  const run = runRecord(db, id), savedIssues = JSON.parse(run.issues_json),
    issues = savedIssues.filter(warning => !['registration_recheck', 'legacy_conflict', 'courier_conflict', 'source_changed', 'tracking_review_required',
      'dispatch_on_hold', 'missing_dispatch_label'].includes(warning.kind)), scope = run.scope_json ? JSON.parse(run.scope_json) : null;
  const batchIds = scope?.batchIds || [], scopeRequired = !scope;
  const fromCollection = scope?.targetSource === collectedTargets;
  const rematchRequired = Boolean(scope && scope.matchingVersion !== matchingVersion);
  const legacy = scope ? legacyRows(db) : [], dispatch = dispatchInvoiceRows(db, scope?.dispatchBoxIds, run.store);
  const allSaved = [...legacy, ...dispatch];
  const sourceByRow = new Map(allSaved.map(row => [row.source.rowId, row]));
  const dispatchBoxes = getDispatchCompletion(db, scope?.dispatchBoxIds || []);
  const boxesFor = sources => [...new Set(sources.map(source => source?.dispatchBoxId))].map(id => dispatchBoxes.get(id)).filter(Boolean);
  const saved = scope ? scope.matchingVersion === matchingVersion
    ? allSaved.filter(row => row.shipmentType !== 'exchange' && (scope.orderIds || []).includes(row.orderId)
      && (!row.source.dispatchBoxId || scope.sourceRowIds.includes(row.source.rowId))) : legacyRows(db, { batchIds }) : [];
  const evidence = scope?.matchingVersion === matchingVersion ? allSaved.filter(row => row.shipmentType !== 'exchange' && (scope.orderIds || []).includes(row.orderId)
    || (scope.evidenceInternalIds || []).includes(row.internalId)) : saved;
  const selected = scope ? [...legacyRows(db, { batchIds, rowIds: scope.sourceRowIds, includeDeleted: true }),
    ...dispatch.filter(row => scope.sourceRowIds.includes(row.source.rowId))] : [];
  for (const warning of issues.filter(warning => warning.kind === 'invalid_saved_id')) {
    const row = selected.find(row => row.source.rowId === warning.source?.rowId);
    if (row?.numberProblems.length) warning.message = row.numberProblems.join('\n');
  }
  const parcels = savedCourierRows(db, run.id), hydrateParcel = parcelHydrator(db, parcels);
  addCarrierOwnershipIssues(db, run.carrier_code, parcels.filter(row => row.validIds), issues, dispatch);
  addRevertedDispatchIssues(db, parcels, issues);
  const records = db.prepare('SELECT * FROM invoice_items WHERE run_id = ? ORDER BY id').all(run.id);
  const current = currentItems(db, run);
  if (scopeRequired) issue(issues, 'scope_required', '저장 출고 작업 범위가 지정되지 않은 과거 내역입니다. 작업을 선택해 새로 매칭해 주세요.', { blocking: true });
  const historicalSaved = scope ? [...legacyRows(db, { includeDeleted: true }), ...dispatch] : [];
  const olderSaved = historicalSaved.filter(row => row.source.batchCreatedAt <= run.created_at);
  const olderEvidence = olderSaved.filter(row => (scope?.orderIds || []).includes(row.orderId) || (scope?.evidenceInternalIds || []).includes(row.internalId));
  const olderSaleEvidence = olderSaved.filter(row => row.shipmentType !== 'exchange' && (scope?.orderIds || []).includes(row.orderId) || (scope?.evidenceInternalIds || []).includes(row.internalId));
  const legacyBasisAvailable = signature(olderEvidence) === run.legacy_signature || signature(olderSaleEvidence) === run.legacy_signature;
  const targetStatusError = db.prepare(`SELECT error FROM invoice_checks WHERE run_id = ? AND id != ?
    AND (results_json IS NULL OR json_type(results_json) = 'array' AND json_extract(results_json, '$[0].kind') IS NOT 'outside_naver')
    ORDER BY id DESC LIMIT 1`).get(run.id, scope?.outsideCheckId ?? 0)?.error ?? null;
  const items = records.map(record => {
    const expected = JSON.parse(record.expected_json), sourceRows = JSON.parse(record.source_rows_json);
    const channels = [...new Set(sourceRows.map(source => sourceByRow.get(source.rowId)?.provider).filter(Boolean))];
    const assignmentValid = Boolean(expected.shipmentAssignment && expected.shipmentAssignment.internalId === record.internal_id
      && assignmentMatches(expected, expected.shipmentAssignment, sourceRows, allSaved, olderSaved));
    const basisChanged = Boolean(expected.shipmentAssignment && !assignmentValid) || !scopeRequired && (expected.sourceBinding
      ? !sourceBindingMatches(expected.sourceBinding, record.order_id, sourceRows, allSaved, olderSaved)
      : scope.matchingVersion === matchingVersion
        ? !legacyBasisAvailable || sourceBinding(record.order_id, sourceRows, olderSaved) !== sourceBinding(record.order_id, sourceRows, allSaved)
        : signature(evidence) !== run.legacy_signature);
    if (basisChanged) issue(issues, 'source_changed', '연결 근거인 저장 주문이 바뀌었습니다. 현재 유효 주문으로 매칭을 다시 확인해 주세요.', { productOrderId: record.product_order_id, blocking: true });
    const exchangeSource = sourceRows.some(source => historicalSaved.find(row => row.source.rowId === source.rowId)?.shipmentType === 'exchange');
    if (exchangeSource) issue(issues, 'exchange_source', '맞교환 출고가 원판매에 연결되어 있습니다. 원판매와 별도로 확인해 주세요.', { productOrderId: record.product_order_id, blocking: true });
    reviewDispatchSources(issues, record.product_order_id, dispatch.filter(row => sourceRows.some(source => source.rowId === row.source.rowId)), fromCollection);
    const physicalShipments = JSON.parse(record.shipments_json).map(hydrateParcel);
    const lastStatus = record.status_json ? JSON.parse(record.status_json) : {};
    const problems = lastStatus.problems || [];
    const channelStatus = invoiceClaimStatus(lastStatus);
    const problemLabels = { order_changed: '주문번호 변경', recipient_changed: '수취 정보 변경', quantity_changed: '잔여 수량 변경',
      status_unverified: '네이버 응답에서 등록 상태를 확인할 수 없습니다. 등록 상태를 다시 확인해 주세요.',
      claim: channelStatus?.label || '취소·클레임 확인 필요', wrong_tracking: '잘못된 송장', tracking_conflict: '다른 송장·택배사 등록', registration_incomplete: '등록 정보 누락', status: '출고할 수 없는 주문 상태' };
    const superseded = current.find(row => row.product_order_id === record.product_order_id)?.id !== record.id;
    if (superseded) issue(issues, 'superseded', '같은 상품주문의 더 새로운 송장 작업이 있습니다. 최신 작업을 사용해 주세요.', { productOrderId: record.product_order_id, blocking: true });
    const statusFresh = Boolean(record.status_checked_at) && !superseded && !scopeRequired && !basisChanged && !exchangeSource;
    const naverRegistration = lastStatus.productOrderId === record.product_order_id && typeof lastStatus.trackingNumber === 'string'
      && typeof lastStatus.deliveryCompanyCode === 'string' && typeof lastStatus.status === 'string'
      ? { trackingNumber: lastStatus.trackingNumber, carrierCode: lastStatus.deliveryCompanyCode, status: lastStatus.status,
        ...(channelStatus ? { channelStatus } : {}),
        checkedAt: lastStatus.checkedAt || record.status_checked_at || null, fresh: statusFresh,
        ...(lastStatus.outboundReturn ? { outboundReturn: true } : {}),
        matches: statusFresh && lastStatus.trackingNumber && lastStatus.deliveryCompanyCode
          ? lastStatus.trackingNumber === record.tracking_number && lastStatus.deliveryCompanyCode === run.carrier_code : null } : null;
    let registrationPrecheck = 'unchecked';
    if (statusFresh && record.registration_state === 'complete' && naverRegistration?.matches) registrationPrecheck = 'complete';
    else if (statusFresh && record.registration_state === 'conflict') registrationPrecheck = 'conflict';
    else if (statusFresh && record.registration_state === 'pending' && naverRegistration?.status === 'PAYED' && !naverRegistration.trackingNumber
      && lastStatus.exportBasis === registrationExportBasis(run, record, expected)) registrationPrecheck = 'pending';
    else if ((statusFresh && problems.includes('status_unverified'))
      || (targetStatusError && !superseded && !basisChanged && !exchangeSource)) registrationPrecheck = 'failed';
    return Object.defineProperties({ id: record.id, productOrderId: record.product_order_id, orderId: record.order_id, internalId: record.internal_id,
      trackingNumber: record.tracking_number, physicalShipments, sourceRows, trackingSelection: expected.trackingSelection || null,
      channels: channels.length ? channels : [run.mall], dispatchBoxes: boxesFor(sourceRows),
      shipmentAssignment: expected.shipmentAssignment || null, assignmentValid,
      naverSources: expected.sources, batchIds: [...new Set(sourceRows.map(row => row.batchId))],
      recipient: expected.recipient, phone: expected.phone, quantity: expected.quantity, cleanedName: expected.cleanedName,
      productName: expected.productName, optionName: expected.optionName || '',
      registrationRecheck: Boolean(expected.registrationRecheck), decision: record.decision, note: record.note, superseded, statusFresh, checkedAt: record.status_checked_at, naverRegistration,
      registrationState: superseded || (record.status_checked_at && !statusFresh) ? 'unchecked' : record.registration_state,
      registrationPrecheck, registrationProblems: problems, registrationNote: statusFresh
        ? lastStatus.note || problems.map(problem => problemLabels[problem] || '등록 정보 확인 필요').join(', ')
        : registrationPrecheck === 'failed' ? targetStatusError : '',
      sourceDate: sourceRows.length ? sourceDay(sourceRows.map(row => row.batchCreatedAt).filter(Boolean).sort()[0]) : '',
      sourceRegistered: expected.sourceComplete && expected.sourceTrackingNumber === record.tracking_number
        && (!expected.registrationRecheck || statusFresh && record.registration_state === 'complete'), issues: [] }, {
      address: { value: expected.address },
      registeredOrderNeedsReview: { value: lastStatus.state === 'complete'
        && (lastStatus.remainQuantity !== expected.quantity || Boolean(channelStatus && !lastStatus.outboundReturn)) },
    });
  });
  for (let index = issues.length - 1; index >= 0; index--) {
    if (issues[index].kind === 'split_mapping' && items.some(item => item.productOrderId === issues[index].productOrderId && item.assignmentValid)) issues.splice(index, 1);
    else if (issues[index].kind === 'source_tracking_conflict' && items.some(item => item.productOrderId === issues[index].productOrderId
      && item.statusFresh && ['pending', 'complete'].includes(item.registrationState))) issues.splice(index, 1);
  }
  for (const orderId of assignmentOrders(items, issues)) {
    const candidates = assignmentParcels(items, orderId);
    for (const internalId of new Set(saved.filter(row => row.orderId === orderId).map(row => row.internalId))) {
      if (candidates.some(parcel => parcel.internalId === internalId)) continue;
      const records = parcels.filter(parcel => parcel.validIds && parcel.internalId === internalId);
      if (records.length) candidates.push(...physicalParcels(records, [], internalId).shipments);
    }
    for (const item of items.filter(item => item.orderId === orderId)) Object.defineProperty(item, 'assignmentCandidates', { value: candidates });
  }
  // 미연결 또는 원본 수취정보를 복원하지 못한 경고는 일치로 단정해 없애지 않습니다.
  issues.push(...savedIssues.filter(warning => {
    if (warning.kind !== 'courier_conflict') return false;
    const related = items.flatMap(item => item.physicalShipments).filter(parcel => parcel.internalId === warning.internalId && parcel.valid === true);
    return !related.length || related.some(parcel => !parcel.recipient || !parcel.phone || !parcel.address);
  }));
  if (scope?.matchingVersion === matchingVersion) {
    const internalIds = new Set(items.flatMap(item => [item.internalId, ...item.physicalShipments.map(parcel => parcel.internalId)]).filter(Boolean));
    for (const internalId of internalIds) if (conflictingLegacy(allSaved, internalId)) {
      issue(issues, 'legacy_conflict', '같은 내부 출고번호의 저장 주문 내용이 서로 다릅니다.', { internalId, blocking: true });
    }
  }
  for (const warning of issues.filter(warning => ['legacy_conflict', 'source_changed', 'dispatch_on_hold', 'missing_dispatch_label'].includes(warning.kind))) {
    const saved = savedIssues.find(value => value.key === warning.key && value.message === warning.message);
    if (saved) { warning.resolved = Boolean(saved.resolved); warning.note = saved.note || ''; }
  }
  for (const item of items) {
    const currentParcels = item.physicalShipments.filter(parcel => parcel.valid === true);
    for (const internalId of new Set(currentParcels.map(parcel => parcel.internalId))) {
      const related = currentParcels.filter(parcel => parcel.internalId === internalId);
      if (related.length > 1 && new Set(related.map(parcel => JSON.stringify([compact(parcel.recipient), phone(parcel.phone), compact(parcel.address)]))).size > 1) {
        issue(issues, 'courier_conflict', '같은 내부 출고번호의 택배 수취 정보가 서로 다릅니다.', { internalId, blocking: true });
      }
    }
  }
  for (const warning of issues.filter(warning => warning.kind === 'courier_conflict')) {
    const previous = savedIssues.find(saved => saved.key === warning.key && saved.message === warning.message);
    if (previous) { warning.resolved = Boolean(previous.resolved); warning.note = previous.note || ''; }
  }
  for (const item of items) if (item.registrationRecheck && (!item.statusFresh || !['pending', 'complete'].includes(item.registrationState))) {
    issue(issues, 'registration_recheck', '이전 등록 확인과 최신 네이버 파일이 다릅니다. 등록 상태를 다시 조회해 주세요.', { productOrderId: item.productOrderId, blocking: true });
  }
  for (const item of items) {
    if (!selectionBindingMatches(item, item.trackingSelection, allSaved, item.trackingNumber)) item.trackingSelection = null;
    if (needsTrackingSelection(item)) issue(issues, 'tracking_review_required', '여러 유효 송장이 있습니다. 직원이 송장 교체 또는 분할 출고를 선택해 주세요.',
      { productOrderId: item.productOrderId, blocking: true });
  }
  for (const warning of issues.filter(warning => warning.kind === 'tracking_review_required')) {
    const previous = savedIssues.find(saved => saved.key === warning.key && saved.message === warning.message);
    if (previous) { warning.resolved = Boolean(previous.resolved); warning.note = previous.note || ''; }
  }
  for (const item of items) item.issues = issues.filter(warning => warning.blocking && !warning.productOrderId && !warning.internalId && !warning.source
    || warning.productOrderId === item.productOrderId || (item.internalId && warning.internalId === item.internalId)
    || (warning.internalId && item.physicalShipments.some(parcel => parcel.internalId === warning.internalId))
    || (warning.source?.rowId && item.sourceRows.some(source => source.rowId === warning.source.rowId))).map(warning => warning.key);
  for (const warning of issues.filter(warning => warning.kind === 'box_recipient_mismatch')) {
    const item = items.find(item => item.productOrderId === warning.productOrderId);
    const key = scopeRequired || rematchRequired ? null : addressConfirmationEvidence(warning, item, dispatch, parcels, issues);
    warning.addressConfirmed = Boolean(key && invoiceAddressConfirmed(db, key));
    warning.addressConfirmable = Boolean(key && !warning.addressConfirmed);
    Object.defineProperty(warning, 'addressEvidenceKey', { value: key });
    if (warning.addressConfirmed) warning.resolved = true;
  }
  reprintReferenceEvidence(db, run, items, issues, parcels);
  for (const item of items) {
    item.reviewedIssueKeys = selectionReviewKeys(item, item.trackingSelection, allSaved, issues);
    item.reviewedIssueKeys.push(...issues.filter(warning => warning.addressConfirmed && item.issues.includes(warning.key)).map(warning => warning.key));
    if (!selectionBindingMatches(item, item.trackingSelection, allSaved, item.trackingNumber)) item.trackingSelection = null;
    item.blockingIssueKeys = issues.filter(warning => item.issues.includes(warning.key) && warningBlocksItem(warning, item)).map(warning => warning.key);
  }
  for (const warning of issues.filter(warning => manualTrackingWarnings.has(warning.kind) && !warning.resolved)) {
    const related = items.filter(item => item.issues.includes(warning.key));
    if (related.length && related.every(item => item.reviewedIssueKeys.includes(warning.key))) warning.resolved = true;
  }
  const processingDate = scope?.sourceDate || sourceDay(run.created_at);
  const summary = { selectedDate: items.filter(item => item.sourceDate === processingDate).length,
    otherDate: items.filter(item => item.sourceDate && item.sourceDate !== processingDate).length, unknownDate: items.filter(item => !item.sourceDate).length,
    total: items.length, connected: items.filter(item => item.sourceRows.length).length,
    missingSaved: items.filter(item => !item.sourceRows.length).length, included: 0, held: 0, excluded: 0, complete: 0, issues: 0 };
  for (const item of items) { summary[{ include: 'included', hold: 'held', exclude: 'excluded' }[item.decision]]++; if (item.registrationState === 'complete') summary.complete++; }
  const files = db.prepare('SELECT id, kind, name, sha256 FROM invoice_files WHERE run_id = ? ORDER BY id').all(run.id);
  const views = scope ? orderViews(selected, parcels, items, issues, allSaved, fromCollection) : { orders: [], unmatchedCouriers: [] };
  const itemById = new Map(items.map(item => [item.id, item]));
  for (const order of views.orders) {
    const related = order.itemIds.map(id => itemById.get(id));
    if (!order.channels.length) order.channels = [...new Set(related.flatMap(item => item.channels))];
    order.dispatchBoxes = boxesFor(order.source?.dispatchBoxId && order.rowId ? [order.source] : related.flatMap(item => item.sourceRows));
  }
  const dispatchByReference = new Map(dispatch.map(row => [row.internalId, row]));
  for (const courier of views.unmatchedCouriers) {
    courier.channels = courier.providers || [];
    courier.dispatchBoxes = boxesFor([dispatchByReference.get(courier.internalId)?.source]);
  }
  if (includeAddressReviews) {
    views.addressReviews = [];
    views.resolvedAddressReviews = [];
    views.knownDispatchOrders = [];
    if (!scopeRequired && !rematchRequired) {
      if (run.carrier_code === 'KGB') {
        Object.assign(views, invoiceAddressReviewCandidates(db, run, dispatch, dispatchBoxes, parcels, issues, views.unmatchedCouriers));
      }
      const standalone = views.unmatchedCouriers.filter(courier => {
        const box = dispatchByReference.get(courier.internalId);
        return courier.state === 'unsupported_mall' && box && box.shipmentType !== 'exchange' && !box.directExchange
          && courier.channels.every(provider => provider === 'manual' || provider === 'coupang');
      });
      const linked = dispatchBoxTracking(db, [...new Set(standalone.flatMap(courier => courier.dispatchBoxes.map(box => box.id)))]);
      const conflicts = new Set(issues.filter(warning => ['dispatch_tracking_conflict', 'dispatch_contact_conflict'].includes(warning.kind))
        .map(warning => warning.internalId));
      const manualLabels = new Map();
      for (const courier of standalone) {
        const box = courier.dispatchBoxes[0], tracking = linked.get(box?.id);
        if (!box || box.blocked || conflicts.has(courier.internalId)
          || tracking?.number !== courier.trackingNumber || tracking?.carrierName !== run.carrier_name) continue;
        if (tracking.linkedAt) {
          if (!manualLabels.has(box.id)) manualLabels.set(box.id, manualDispatchBoxLabel(db, box.id));
          const label = manualLabels.get(box.id);
          if (label.state !== 'unique' || label.carrierCode !== run.carrier_code || label.number !== courier.trackingNumber) continue;
        }
        courier.trackingLinked = true;
      }
      views.knownDispatchOrders = knownDispatchOrderViews(dispatch, standalone, issues);
    }
  }
  const selectedIssueKeys = new Set([...items, ...views.orders].flatMap(row => row.issues));
  for (const warning of issues) {
    const courierOnly = !warning.productOrderId && warning.kind !== 'invalid_naver_id' && views.unmatchedCouriers.some(row => row.issueKey === warning.key
      || (warning.internalId && warning.internalId === row.internalId)
      || (warning.source?.fileHash && warning.source.fileHash === row.source.fileHash
        && warning.source.sourceSheet === row.source.sourceSheet && warning.source.sourceRow === row.source.sourceRow));
    warning.reviewRequired = selectedIssueKeys.has(warning.key) || !courierOnly;
  }
  summary.issues = issues.filter(warning => warning.reviewRequired && !warning.resolved).length;
  const outsideOrders = outsideViews(db, run, scope, legacy, scopeRequired || rematchRequired);
  const outsideSummary = { total: outsideOrders.length, registered: 0, pending: 0, canceled: 0, returned: 0, attention: 0, unknown: 0, notApplicable: 0, exchange: 0 };
  for (const order of outsideOrders) outsideSummary[order.state === 'external_registered' ? 'registered' : order.state === 'naver_not_applicable' ? 'notApplicable' : order.state]++;
  const batches = batchIds.map(batchId => db.prepare('SELECT id, name, created_at AS createdAt FROM batches WHERE id = ?').get(batchId)).filter(Boolean);
  return { run: { id: run.id, mall: run.mall, store: run.store, carrierName: run.carrier_name, carrierCode: run.carrier_code,
    createdAt: run.created_at, statusCheckedAt: run.status_checked_at, generatedAt: run.generated_at,
    savedFileAvailable: Boolean(run.generated_file?.length), draftKey: run.draft_key, isDraft: !run.generated_at, batchIds,
    sourceDate: processingDate, matchingVersion: scope?.matchingVersion || '', outsideCheckedAt: scope?.outsideCheckedAt || null,
    targetSource: scope?.targetSource || 'naver_file', targetStatusError,
    rematchAvailable: !savedInvoiceRematchError(db, run, processingDate, files), rematchedFromRunId: scope?.rematchedFromRunId ?? null },
    items, issues, summary, files, outsideOrders, outsideSummary,
    batchIds, batches, scopeRequired, rematchRequired, ...views };
}

function knownDispatchOrderViews(dispatch, couriers, issues) {
  const boxes = new Map();
  for (const courier of couriers) {
    const [box] = courier.dispatchBoxes;
    if (!box) continue;
    if (!boxes.has(box.id)) boxes.set(box.id, { box, couriers: [], rows: [] });
    boxes.get(box.id).couriers.push(courier);
  }
  for (const row of dispatch) boxes.get(row.source.dispatchBoxId)?.rows.push(row);
  return [...boxes.values()].map(({ box, couriers: boxCouriers, rows }) => {
    const result = sourceOrder(rows[0]);
    const warnings = issues.filter(warning => warning.internalId === result.internalId
      || boxCouriers.some(courier => courier.issueKey === warning.key));
    const trackingNumbers = [...new Set(boxCouriers.filter(courier => courier.trackingLinked).map(courier => courier.trackingNumber))];
    return { ...result, key: 'dispatch-' + box.id, dispatchBoxes: [box],
      channels: [...new Set(rows.map(row => row.provider))], productOrderIds: [...new Set(rows.map(row => row.productOrderId))],
      cleanedName: [...new Set(rows.map(row => row.cleanedName || row.originalName))].join(' + '),
      trackingNumbers, courierRows: boxCouriers.map(({ trackingNumber, source }) => ({ trackingNumber, ...source })),
      courierRowKeys: boxCouriers.map(courier => courier.key), issues: warnings.map(warning => warning.key),
      state: trackingNumbers.length ? 'ready' : 'hold', reason: trackingNumbers.length ? '송장이 연결되었습니다.'
        : box.blocked ? '취소 또는 출고 보류 상태입니다.'
          : warnings.find(warning => warning.blocking)?.message || '택배사 파일과 등록 출고의 송장을 확인해 주세요.' };
  });
}

function invoiceAddressReviewCandidates(db, run, dispatch, dispatchBoxes, parcels, issues, unmatchedCouriers) {
  const addressReviews = [], resolvedAddressReviews = [];
  const rowsByReference = new Map();
  for (const row of dispatch) {
    if (!rowsByReference.has(row.internalId)) rowsByReference.set(row.internalId, []);
    rowsByReference.get(row.internalId).push(row);
  }
  const parcelsByReference = new Map();
  for (const parcel of parcels) {
    if (!rowsByReference.has(parcel.internalId)) continue;
    if (!parcelsByReference.has(parcel.internalId)) parcelsByReference.set(parcel.internalId, []);
    parcelsByReference.get(parcel.internalId).push(parcel);
  }
  const candidates = [];
  for (const [internalId, records] of parcelsByReference) {
    const rows = rowsByReference.get(internalId), [box] = rows;
    const boxId = box.source.dispatchBoxId, completion = dispatchBoxes.get(boxId), provider = box.provider;
    if (!completion || completion.blocked || !['naver', 'manual', 'coupang'].includes(provider) || provider === 'manual' && !completion.manualOnly
      || rows.some(row => row.provider !== provider || row.directExchange || row.shipmentType === 'exchange')) continue;
    const uncertain = records.filter(parcel => parcel.validIds && parcel.address && box.address && courierNameAndPhoneMatch(parcel, box)
      && invoiceAddressVerdict(db, invoiceAddressKey(parcel, box)) === 'uncertain' && boxAddressVerdict(db, parcel, box) !== 'different');
    if (!uncertain.length) continue;
    for (const courier of unmatchedCouriers.filter(row => row.internalId === internalId)) {
      courier.reason = '택배사 파일 주소가 등록 배송지와 같은지 확인이 필요합니다.';
    }
    const { trackingNumber } = reviewCourierBoxLabels(records, internalId);
    const [parcel] = uncertain.filter(row => row.trackingNumber === trackingNumber);
    if (!parcel || records.some(row => !row.validIds) || !/^\d{10,14}$/.test(trackingNumber)) continue;
    const addressKey = staffAddressKey(parcel, box);
    if (records.some(row => row.trackingNumber === trackingNumber && staffAddressKey(row, box) !== addressKey)
      || rows.some(row => staffAddressKey(parcel, row) !== addressKey)
      || issues.some(warning => warning.internalId === internalId && warning.blocking && warning.kind !== 'box_recipient_mismatch')) continue;
    const issueKeys = issues.filter(warning => warning.internalId === internalId && (warning.addressConfirmable || warning.addressConfirmed)
      && warning.addressEvidenceKey === addressKey).map(warning => warning.key);
    if (provider === 'naver' && !issueKeys.length) continue;
    const addressConfirmed = invoiceAddressConfirmed(db, addressKey);
    candidates.push({ boxId, internalId, parcel, addressKey, provider, rows, issueKeys, completion, addressConfirmed,
      unresolved: boxAddressVerdict(db, parcel, box) === 'uncertain' });
  }
  if (!candidates.length) return { addressReviews, resolvedAddressReviews };
  const numbers = [...new Set(candidates.map(({ parcel }) => parcel.trackingNumber))];
  const claims = carrierLabelClaims(db, run.carrier_code, numbers, { loadFileParcels: carrierFileParcels });
  const exchangeNumbers = new Set(db.prepare(`SELECT tracking_number FROM order_exchange_tracking
    WHERE tracking_number IN (SELECT value FROM json_each(?))`).all(JSON.stringify(numbers)).map(row => row.tracking_number));
  const linked = dispatchBoxTracking(db, candidates.filter(row => row.provider !== 'naver' || row.addressConfirmed).map(row => row.boxId));
  const manualLinks = readManualDispatchTracking(db, candidates.filter(row => row.provider === 'manual').map(row => row.boxId));
  for (const { boxId, internalId, parcel, addressKey, provider, rows, issueKeys, completion, addressConfirmed, unresolved } of candidates) {
    const { trackingNumber, source } = parcel;
    if (labelOwnedElsewhere(claims, parcel) || exchangeNumbers.has(trackingNumber)) continue;
    const label = manualDispatchBoxLabel(db, boxId);
    if (label.state !== 'unique' || label.carrierCode !== run.carrier_code || label.number !== trackingNumber) continue;
    const tracking = linked.get(boxId), manual = manualLinks.get(boxId);
    const confirmed = tracking?.number === trackingNumber && tracking.carrierName === run.carrier_name
      && (provider === 'manual' ? manual?.number === trackingNumber && manual.carrierCode === run.carrier_code : addressConfirmed);
    if (!confirmed && (!completion.canComplete || !unresolved || tracking?.number
      || provider === 'coupang' && tracking?.addressReview?.key !== addressKey)) continue;
    const [box] = rows;
    const key = hash([run.id, boxId, provider, addressKey, source.fileHash, source.sourceSheet, source.sourceRow]);
    const result = { key, boxId, internalId, provider, dispatchNumber: completion.dispatchNumber, issueKeys, trackingNumber, source,
      productOrderIds: [...new Set(rows.map(row => row.productOrderId))], recipient: box.recipient,
      productName: [...new Set(rows.map(row => row.cleanedName))].join(' + '),
      carrierCode: run.carrier_code, carrierName: run.carrier_name, courierAddress: parcel.address, dispatchAddress: box.address };
    if (confirmed) resolvedAddressReviews.push(result);
    else addressReviews.push(Object.defineProperty(result, 'addressKey', { value: addressKey }));
  }
  return { addressReviews, resolvedAddressReviews };
}

function currentOrderProjection(db, orders, { mall = 'naver', store = 'default', runId = null, items = [] } = {}) {
  const orderIds = new Set(orders.filter(row => row.shipmentType !== 'exchange').map(row => row.orderId).filter(Boolean));
  const runs = db.prepare('SELECT id, scope_json FROM invoice_runs WHERE mall = ? AND store = ? ORDER BY id').all(mall, store);
  const relevant = runs.filter(run => {
    const scope = run.scope_json ? JSON.parse(run.scope_json) : {};
    return (scope.orderIds || []).some(id => orderIds.has(id)) || (scope.outsideOrders || []).some(row => orderIds.has(row.orderId));
  }).map(run => invoiceDetail(db, run.id));
  const main = new Map(), outside = new Map(), sources = new Map(legacyRows(db).map(row => [row.source.rowId, row]));
  for (const detail of relevant) {
    for (const item of detail.items.filter(item => !item.superseded && orderIds.has(item.orderId))) {
      const raw = detail.orders.find(row => row.shipmentType !== 'exchange' && row.itemIds.includes(item.id));
      const status = db.prepare('SELECT status_json FROM invoice_items WHERE id = ?').get(item.id);
      const remote = status.status_json ? JSON.parse(status.status_json) : {};
      const lastCheck = db.prepare(`SELECT status, error, started_at, finished_at FROM invoice_checks WHERE run_id = ?
        AND CASE WHEN json_extract(results_json, '$.kind') = 'dispatch_naver_box'
          THEN EXISTS (SELECT 1 FROM json_each(results_json, '$.productOrderIds') WHERE value = ?)
          ELSE results_json IS NULL OR NOT EXISTS (SELECT 1 FROM json_each(results_json) result WHERE json_extract(result.value, '$.kind') = 'outside_naver') END
        ORDER BY id DESC LIMIT 1`).get(detail.run.id, item.productOrderId);
      const failed = !item.statusFresh && lastCheck && ['failed', 'running'].includes(lastCheck.status)
        && !item.blockingIssueKeys.length;
      const warning = detail.issues.find(warning => item.issues.includes(warning.key) && warningNeedsItemReview(warning, item));
      const confirmedDispatch = item.statusFresh && item.registrationState === 'complete' && item.naverRegistration?.matches === true
        && item.dispatchBoxes.length > 0 && item.dispatchBoxes.every(box => box.completedAt && box.source === 'naver');
      const state = item.decision === 'exclude' ? 'excluded' : item.statusFresh && remote.status === 'RETURNED' ? 'returned'
        : item.statusFresh && canceled(remote.status) ? 'canceled'
          : item.statusFresh && item.registrationState === 'conflict' ? 'attention' : failed ? 'unknown'
            : !item.sourceRows.length ? 'missing_saved_order' : !item.trackingNumber ? raw?.state || 'hold'
              : confirmedDispatch ? 'complete' : warning || decisionNeedsReview(item, detail.issues) ? 'hold' : item.statusFresh && item.registrationState === 'complete' ? 'complete'
              : item.trackingNumber && item.sourceRows.length ? 'ready' : raw?.state || 'hold';
      main.set(item.productOrderId, { runId: detail.run.id, processingDate: detail.run.sourceDate, kind: 'main',
        observedAt: item.statusFresh ? item.checkedAt : lastCheck?.finished_at || lastCheck?.started_at || detail.run.createdAt,
        item, state, registrationState: failed ? 'unchecked' : item.registrationState,
        checkedAt: item.statusFresh ? item.checkedAt : null, productOrderIds: [item.productOrderId],
        trackingNumbers: item.trackingNumber ? [item.trackingNumber] : [], connected: Boolean(item.sourceRows.length), missingSaved: !item.sourceRows.length,
        reason: state === 'excluded' ? '담당자가 등록 대상에서 제외했습니다.' : failed ? lastCheck.error || '등록 상태를 확인 중입니다.' : state === 'attention' ? item.registrationNote
          : state === 'complete' ? '네이버 등록 확인 완료'
            : warning?.message || (state === 'ready' ? '선택한 출고와 송장이 연결되었습니다.' : raw?.reason || '') });
    }
    const scope = JSON.parse(runRecord(db, detail.run.id).scope_json);
    for (const row of detail.outsideOrders.filter(row => row.shipmentType !== 'exchange' && row.state !== 'naver_not_applicable' && orderIds.has(row.orderId))) {
      const proof = scope.outsideOrders?.find(proof => proof.rowId === row.rowId);
      if (!proof) continue;
      const check = db.prepare('SELECT started_at, finished_at FROM invoice_checks WHERE id = ?').get(scope.outsideCheckId ?? -1);
      if (!outside.has(row.orderId)) outside.set(row.orderId, []);
      outside.get(row.orderId).push({ runId: detail.run.id, processingDate: detail.run.sourceDate, kind: 'outside', state: row.state, rowId: row.rowId,
        observedAt: proof.checkedAt || check?.finished_at || check?.started_at || detail.run.createdAt,
        registrationState: row.state === 'external_registered' ? 'complete' : row.state === 'pending' ? 'pending'
          : ['attention', 'canceled', 'returned'].includes(row.state) ? 'conflict' : 'unchecked',
        checkedAt: row.checkedAt, productOrderIds: row.productOrderIds || [], trackingNumbers: row.trackingNumbers || [],
        connected: Boolean(row.internalId), reason: row.reason });
    }
  }
  const combinedState = observations => {
    const states = observations.map(value => value.state);
    if (states.every(state => state === 'excluded')) return 'excluded';
    if (states.every(state => ['complete', 'external_registered'].includes(state))) return 'complete';
    if (states.every(state => state === 'canceled')) return 'canceled';
    if (states.every(state => state === 'returned')) return 'returned';
    if (states.some(state => ['attention', 'canceled', 'returned'].includes(state))) return 'attention';
    if (states.some(state => ['hold', 'excluded'].includes(state))) return 'hold';
    if (states.includes('unknown')) return 'unknown';
    return states.every(state => ['complete', 'external_registered', 'ready', 'pending'].includes(state)) ? 'ready' : states.find(state => !['complete', 'external_registered'].includes(state));
  };
  return orders.map(order => {
    if (['exchange', 'source_deleted', 'unsupported_mall', 'naver_not_applicable', 'invalid_id'].includes(order.state)) return { ...order, originalOrder: order, latestStatus: null };
    const productIds = new Set([order.productOrderId, ...(order.productOrderIds || []), ...items.filter(item => order.itemIds.includes(item.id)).map(item => item.productOrderId)].filter(Boolean));
    if (order.rowId) for (const value of main.values()) if (value.item.orderId === order.orderId && value.item.sourceRows.some(source => source.rowId === order.rowId)) productIds.add(value.item.productOrderId);
    const outsideRows = outside.get(order.orderId) || [], newestOutsideId = Math.max(0, ...outsideRows.map(row => row.runId));
    const latestOutsideRows = outsideRows.filter(row => row.runId === newestOutsideId);
    const exactOutside = latestOutsideRows.filter(row => row.rowId === order.rowId);
    const sameSource = latestOutsideRows.filter(row => sources.has(order.rowId) && sources.has(row.rowId)
      && JSON.stringify(sourceBasis(sources.get(order.rowId))) === JSON.stringify(sourceBasis(sources.get(row.rowId))));
    const scopedOutside = order.rowId ? exactOutside.length ? exactOutside : sameSource : latestOutsideRows;
    const outsideValues = scopedOutside.length ? scopedOutside : latestOutsideRows.map(row => ({ ...row,
      state: ['canceled', 'returned', 'pending'].includes(row.state) ? row.state : 'unknown', registrationState: 'unchecked',
      checkedAt: null, trackingNumbers: [], reason: '현재 출고와 최신 조회의 연결을 확인해 주세요.' }));
    const latestOutside = outsideValues.length ? { ...outsideValues[0], state: combinedState(outsideValues),
      registrationState: outsideValues.every(value => value.registrationState === 'complete') ? 'complete'
        : outsideValues.some(value => value.registrationState === 'conflict') ? 'conflict' : outsideValues[0].registrationState,
      checkedAt: outsideValues.every(value => value.checkedAt) ? outsideValues.map(value => value.checkedAt).sort()[0] : null,
      trackingNumbers: [...new Set(outsideValues.flatMap(value => value.trackingNumbers))],
      reason: outsideValues.find(value => !['complete', 'external_registered'].includes(value.state))?.reason || outsideValues[0].reason } : null;
    const observations = [];
    for (const id of productIds) {
      const latestMain = main.get(id);
      if (latestOutside && (!latestMain || latestOutside.runId > latestMain.runId && latestOutside.observedAt >= latestMain.observedAt)) observations.push({ ...(latestOutside.productOrderIds.length && !latestOutside.productOrderIds.includes(id)
        ? { ...latestOutside, state: 'unknown', registrationState: 'unchecked', checkedAt: null, trackingNumbers: [], reason: '최신 조회에서 상품주문을 확인하지 못했습니다.' } : latestOutside), productOrderId: id });
      else if (latestMain) observations.push({ ...latestMain, productOrderId: id });
    }
    if (!observations.length && latestOutside) observations.push(latestOutside);
    if (!observations.length) return { ...order, originalOrder: order, latestStatus: null };
    const latest = observations.reduce((a, b) => a.runId > b.runId ? a : b), state = combinedState(observations);
    const readonly = observations.some(value => value.kind === 'outside' || value.runId !== runId);
    const latestStatus = { runId: latest.runId, processingDate: latest.processingDate, kind: latest.kind, readonly, state,
      registrationState: observations.every(value => value.registrationState === 'complete') ? 'complete'
        : observations.some(value => value.registrationState === 'conflict') ? 'conflict'
          : observations.every(value => value.registrationState === 'pending') ? 'pending' : 'unchecked',
      checkedAt: observations.every(value => value.checkedAt) ? observations.map(value => value.checkedAt).sort()[0] : null,
      productOrderIds: [...new Set([...productIds, ...observations.flatMap(value => value.productOrderIds)])],
      trackingNumbers: [...new Set(observations.flatMap(value => value.trackingNumbers))],
      reason: observations.find(value => value.state === state)?.reason || latest.reason,
      connected: observations.every(value => value.connected), missingSaved: observations.some(value => value.missingSaved),
      products: observations.filter(value => value.productOrderId).map(value => ({ productOrderId: value.productOrderId, state: value.state,
        registrationState: value.registrationState, runId: value.runId, processingDate: value.processingDate, checkedAt: value.checkedAt,
        ...(value.kind === 'main' ? { appliedTrackingNumber: value.item.trackingNumber, naverRegistration: value.item.naverRegistration } : {}) })) };
    return { ...order, state, reason: latestStatus.reason, trackingNumbers: readonly ? latestStatus.trackingNumbers : order.trackingNumbers,
      issues: readonly ? [] : order.issues, originalOrder: order, latestStatus };
  });
}

function currentOrderSummary(orders) {
  const summary = { total: orders.length, connected: 0, missingSaved: 0, complete: 0, ready: 0, canceled: 0, returned: 0, unknown: 0, attention: 0, hold: 0, excluded: 0 };
  for (const order of orders) {
    if (order.latestStatus?.connected || !order.latestStatus && order.itemIds.length && order.state !== 'missing_saved_order') summary.connected++;
    if (order.latestStatus ? order.latestStatus.missingSaved : order.state === 'missing_saved_order') summary.missingSaved++;
    const state = order.state === 'external_registered' ? 'complete' : order.state === 'pending' ? 'ready' : order.state;
    if (['complete', 'ready', 'canceled', 'returned', 'unknown', 'attention', 'hold', 'excluded'].includes(state)) summary[state]++;
  }
  return summary;
}

export function courierRecipientCompatible(parcel, item) {
  return courierNameAndPhoneMatch(parcel, item) && courierAddressMatches(parcel, item);
}

function courierNameAndPhoneMatch(parcel, item) {
  if (compact(parcel.recipient) !== compact(item.recipient)) return false;
  const observed = phone(parcel.phone), expected = phone(item.phone);
  return observed.includes('*') ? new RegExp('^' + observed.replace(/\*+/g, '\\d+') + '$').test(expected) : observed === expected;
}

function courierAddressMatches(parcel, item) {
  if (!parcel.address.includes('*')) return compact(parcel.address) === compact(item.address);
  // 마스킹된 괄호 상세는 동일 주소라고 판정하지 않습니다. 공개된 기본주소와 원본 ID 근거를 대조하고 직원 선택을 기록합니다.
  const provinces = { 경북: '경상북도', 경남: '경상남도', 충북: '충청북도', 충남: '충청남도', 전북: '전라북도', 전남: '전라남도' };
  const province = value => text(value).replace(/^(경북|경남|충북|충남|전북|전남)(?:특별자치도)?(?=\s|$)/, (_, name) => provinces[name]);
  const known = province(parcel.address.split('(')[0]).match(/[\p{L}\p{N}]+/gu) || [], full = province(item.address);
  let offset = 0;
  return known.length > 0 && known.every(part => {
    const index = full.indexOf(part, offset);
    if (index < 0) return false;
    offset = index + part.length; return true;
  });
}

function reprintReferenceEvidence(db, run, items, issues, parcels) {
  const evidenceByShipment = new Map();
  for (const item of items) {
    const [parcel] = item.physicalShipments;
    if (item.physicalShipments.length !== 1 || !item.internalId || parcel.internalId !== item.internalId
      || parcel.replacedBy || parcel.retiredByEmployee || !idText(parcel.originalTrackingNumber)
      || !idText(parcel.trackingNumber) || parcel.originalTrackingNumber === parcel.trackingNumber
      || !issues.some(warning => warning.kind === 'reprint_uncertain' && warning.internalId === item.internalId)) continue;
    const original = parcel.originalTrackingNumber, reprint = parcel.trackingNumber, numbers = [original, reprint];
    const ownerKey = JSON.stringify([item.orderId, item.internalId, original, reprint]);
    if (!evidenceByShipment.has(ownerKey)) {
      const current = parcels.filter(row => row.internalId === item.internalId && row.trackingNumber === reprint);
      const sourced = current.length && current.every(row => row.validIds && row.originalTrackingNumber === original)
        && current.some(row => parcel.sources.some(source => source.fileHash === row.source.fileHash
          && source.sourceSheet === row.source.sourceSheet && source.sourceRow === row.source.sourceRow));
      const ownsNumber = row => numbers.includes(row.trackingNumber) || numbers.includes(row.originalTrackingNumber);
      const otherAttachedShipment = parcels.some(row => ownsNumber(row) && row.internalId !== item.internalId);
      const history = db.prepare(`SELECT r.mall, r.store, i.order_id AS orderId, i.internal_id AS internalId, i.tracking_number AS selected,
        shipment.value AS parcel FROM invoice_items i JOIN invoice_runs r ON r.id = i.run_id
        LEFT JOIN json_each(i.shipments_json) shipment
        WHERE r.carrier_code = ? AND (i.tracking_number IN (?, ?) OR json_extract(shipment.value, '$.trackingNumber') IN (?, ?)
          OR json_extract(shipment.value, '$.originalTrackingNumber') IN (?, ?))`)
        .all(run.carrier_code, ...numbers, ...numbers, ...numbers).map(row => ({ ...row, parcel: JSON.parse(row.parcel) }));
      const otherSavedShipment = history.some(row => {
        const unrelated = internalId => row.mall !== run.mall || row.store !== run.store || row.orderId !== item.orderId || internalId !== item.internalId;
        return row.parcel && ownsNumber(row.parcel) && unrelated(row.parcel.internalId || row.internalId)
          || numbers.includes(row.selected) && unrelated(row.internalId);
      });
      const isVoided = number => history.some(row => row.parcel?.trackingNumber === number && row.parcel.valid === false);
      const singleLink = Boolean(sourced && !otherAttachedShipment && !otherSavedShipment && !isVoided(reprint));
      evidenceByShipment.set(ownerKey, { original, reprint, current,
        originalSelectable: singleLink && !isVoided(original), reprintSelectable: singleLink });
    }
    const { current, ...evidence } = evidenceByShipment.get(ownerKey);
    const sameRecipient = current.every(row => row.recipient && row.phone && row.address && courierRecipientCompatible(row, item));
    Object.defineProperty(item, 'reprintReferenceEvidence', { value: { ...evidence,
      originalSelectable: sameRecipient && evidence.originalSelectable, reprintSelectable: sameRecipient && evidence.reprintSelectable } });
  }
}

function assignmentParcels(items, orderId) {
  const siblings = items.filter(item => item.orderId === orderId);
  if (siblings[0]?.assignmentCandidates) return siblings[0].assignmentCandidates;
  return [...new Map([...siblings.filter(item => !item.assignmentValid), ...siblings.filter(item => item.assignmentValid)]
    .flatMap(item => item.physicalShipments).map(parcel => [JSON.stringify([parcel.internalId, parcel.trackingNumber]), parcel])).values()];
}

function trackingReview(db, detail, saved) {
  const separate = assignmentOrders(detail.items, detail.issues), groups = [], assigning = new Set();
  const currentHashes = new Set(detail.files.filter(file => file.kind === 'courier').map(file => file.sha256));
  const isCurrent = parcel => parcel.sources.some(source => currentHashes.has(source.fileHash));
  for (const item of detail.items.filter(item => separate.has(item.orderId))) {
    if (item.assignmentValid && item.physicalShipments.filter(parcel => parcel.valid !== false).length > 1) continue;
    assigning.add(item.id);
    const candidates = assignmentParcels(detail.items, item.orderId);
    const warnings = detail.issues.filter(warning => item.issues.includes(warning.key) && !registrationOnlyWarning(warning)
      && !['split_mapping', 'tracking_review_required'].includes(warning.kind));
    const safe = !detail.scopeRequired && !detail.rematchRequired && !item.superseded && allowsLocalTracking(item)
      && !warnings.some(warning => warning.blocking || !warning.resolved);
    const selectable = parcel => {
      const rows = saved.filter(row => row.internalId === parcel.internalId && matchesProduct(row, item));
      return parcel.valid === true && idText(parcel.trackingNumber) && rows.length && !conflictingLegacy(saved, parcel.internalId)
        && new Set(candidates.filter(other => other.trackingNumber === parcel.trackingNumber).map(other => other.internalId)).size === 1
        && courierRecipientCompatible(parcel, item) && rows.every(row => row.supported && row.naverApplicable && row.shipmentType !== 'exchange'
          && row.orderId === item.orderId && compact(row.recipient) === compact(item.recipient) && phone(row.phone) === phone(item.phone)
          && compact(row.address) === compact(item.address) && row.quantity > 0)
        && !detail.issues.some(warning => warning.internalId === parcel.internalId && (warning.blocking || !warning.resolved));
    };
    const assignEligible = safe && candidates.some(selectable);
    groups.push({ key: hash(['assignment', item.productOrderId, item.orderId]).slice(0, 24), kind: 'assignment',
      internalId: item.internalId, orderId: item.orderId, orderIds: [item.orderId], recipient: item.recipient,
      productName: item.productName, optionName: item.optionName, itemIds: [item.id], productOrderIds: [item.productOrderId],
      candidates: candidates.map(parcel => ({ internalId: parcel.internalId, trackingNumber: parcel.trackingNumber, round: parcel.round,
        printedAt: parcel.printedAt, issueCount: parcel.issueCount, valid: parcel.valid, replacedBy: parcel.replacedBy,
        currentFile: isCurrent(parcel), sources: parcel.sources, selectable: Boolean(selectable(parcel)) })),
      selectedTrackingNumber: item.assignmentValid ? item.trackingNumber : null, mode: item.assignmentValid ? 'assign' : null,
      needsSelection: !item.assignmentValid, assignEligible, replaceEligible: false, splitEligible: false, replacementEligible: false,
      recipientMasked: candidates.some(parcel => parcel.phone.includes('*') || parcel.address.includes('*')),
      reason: !item.assignmentValid ? assignEligible ? '이 상품주문의 송장을 선택해 주세요.' : '출고·수취·송장·등록 근거의 경고를 먼저 확인해 주세요.' : '' });
  }
  const grouped = new Map();
  for (const item of detail.items.filter(item => !assigning.has(item.id))) {
    const internalIds = [...new Set(item.physicalShipments.map(parcel => parcel.internalId).filter(Boolean))].sort();
    const key = hash([internalIds, item.orderId]).slice(0, 24);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(item);
  }
  for (const [key, items] of grouped) {
    const candidates = [...new Map(items.flatMap(item => item.physicalShipments)
      .map(parcel => [JSON.stringify([parcel.internalId, parcel.trackingNumber]), parcel])).values()];
    const active = candidates.filter(parcel => parcel.valid !== false), first = items[0];
    const selection = first.trackingSelection;
    const selected = Boolean(selection && items.every(item => item.trackingSelection
      && item.trackingSelection.trackingNumber === selection.trackingNumber && item.trackingSelection.mode === selection.mode));
    const warnings = detail.issues.filter(warning => warning.kind !== 'tracking_review_required' && !registrationOnlyWarning(warning)
      && items.some(item => item.issues.includes(warning.key)));
    const reference = first.reprintReferenceEvidence;
    if (candidates.length === 1 && reference && items.every(item => item.reprintReferenceEvidence?.original === reference.original)) {
      const reprint = candidates[0];
      const safe = !detail.scopeRequired && !detail.rematchRequired && items.every(item => item.sourceRows.length && !item.superseded && allowsLocalTracking(item))
        && warnings.every(warning => warning.kind === 'reprint_uncertain' && warning.internalId === first.internalId);
      const given = selected && selection.reprintReference && items.every(item => item.reviewedIssueKeys.length);
      const originalSelectable = safe && items.every(item => item.reprintReferenceEvidence.originalSelectable);
      const reprintSelectable = safe && items.every(item => item.reprintReferenceEvidence.reprintSelectable);
      const replaceEligible = originalSelectable || reprintSelectable;
      groups.push({ key, kind: 'reprint_reference', internalId: first.internalId, orderId: first.orderId, orderIds: [first.orderId],
        recipient: first.recipient, itemIds: items.map(item => item.id), productOrderIds: items.map(item => item.productOrderId),
        originalTrackingNumber: reference.original, reprintTrackingNumber: reference.reprint,
        candidates: [{ internalId: first.internalId, trackingNumber: reference.original, role: 'original', referenceOnly: true,
          valid: null, currentFile: false, sources: [], selectable: originalSelectable },
        { internalId: first.internalId, trackingNumber: reference.reprint, role: 'reprint', referenceOnly: false, valid: reprint.valid,
          round: reprint.round, printedAt: reprint.printedAt, issueCount: reprint.issueCount, sources: reprint.sources,
          currentFile: isCurrent(reprint), selectable: reprintSelectable }],
        selectedTrackingNumber: given ? selection.trackingNumber : null, mode: given ? 'replace' : null,
        needsSelection: !given, replaceEligible, splitEligible: false, replacementEligible: false,
        recipientMasked: reprint.phone.includes('*') || reprint.address.includes('*'),
        reason: given ? '' : replaceEligible ? '원송장과 재출력 송장 중 적용할 번호를 확인해 주세요.' : '출고·수취·송장·등록 근거의 경고를 먼저 확인해 주세요.' });
      continue;
    }
    if (candidates.length < 2) continue;
    const boxRows = saved.filter(row => row.internalId === first.internalId);
    const evidence = boxLabelEvidence(active);
    const representativeChoice = detail.run.carrierCode === 'KGB' && !detail.scopeRequired && !detail.rematchRequired
      && warnings.some(warning => warning.kind === 'parcel_uncertain' && warning.internalId === first.internalId)
      && warnings.every(warning => warning.kind === 'parcel_uncertain' && warning.internalId === first.internalId)
      && candidates.length === 2 && active.length === 2 && supportsBoxRepresentative(boxRows) && boxRows.length === items.length
      && active.every(parcel => parcel.internalId === first.internalId && idText(parcel.trackingNumber) && isCurrent(parcel)
        && parcelMatchesBox(db, withRecipient({ ...parcel, valid: true }, parcel), boxRows[0])
        && !detail.unmatchedCouriers.some(other => other.trackingNumber === parcel.trackingNumber && other.internalId !== parcel.internalId))
      && items.every(item => !item.superseded && item.decision !== 'exclude' && allowsLocalTracking(item)
        && item.sourceRows.length === 1 && boxRows.some(row => row.source.rowId === item.sourceRows[0].rowId
          && row.productOrderId === item.productOrderId && row.quantity === item.quantity && sameContact(row, item))
        && boxLabelEvidence(item.physicalShipments) === evidence);
    if (representativeChoice) {
      const chosen = selected && selection.boxRepresentative;
      groups.push({ key, kind: 'box_representative', internalId: first.internalId, orderId: first.orderId, orderIds: [first.orderId],
        recipient: first.recipient, itemIds: items.map(item => item.id), productOrderIds: items.map(item => item.productOrderId),
        candidates: active.map(parcel => ({ ...parcel, currentFile: true, selectable: true })),
        selectedTrackingNumber: chosen ? selection.trackingNumber : null, mode: chosen ? 'replace' : null,
        needsSelection: !chosen, replaceEligible: true, splitEligible: false, replacementEligible: false,
        recipientMasked: active.some(parcel => parcel.phone.includes('*') || parcel.address.includes('*')),
        reason: chosen ? '' : '이 상자에서 네이버에 등록할 송장번호를 선택해 주세요.' });
      continue;
    }
    const needsSelection = active.length > 1 && !selected;
    const conflict = warnings.some(warning => warning.blocking || !warning.resolved
      || ['recipient_mismatch', 'courier_conflict', 'source_changed'].includes(warning.kind));
    const registeredSplit = active.length > 1 && new Set(active.map(parcel => parcel.internalId)).size === active.length
      && items.every(item => active.every(parcel => saved.some(row => row.source.dispatchBoxId
        && row.internalId === parcel.internalId && matchesProduct(row, item))));
    const usesBoxDestinations = saved.some(row => row.orderDestination
      && items.some(item => item.sourceRows.some(source => source.rowId === row.source.rowId)));
    const verifiedRecipient = usesBoxDestinations ? registeredSplit && items.every(item => {
      const rows = saved.filter(row => item.sourceRows.some(source => source.rowId === row.source.rowId));
      return rows.length === active.length && completeSplitBoxDestinations(item, rows)
        && active.every(parcel => parcelMatchesBox(db, parcel, rows.find(row => row.internalId === parcel.internalId)));
    }) : active.every(parcel => parcel.recipient && parcel.phone && parcel.address
      && sameContact(parcel, active[0]) && items.every(item => courierRecipientCompatible(parcel, item)));
    const safe = !detail.scopeRequired && !detail.rematchRequired && Boolean(first.internalId) && items.every(item => item.internalId && item.sourceRows.length && !item.superseded
      && allowsLocalTracking(item))
      && active.every(parcel => parcel.valid === true && parcel.internalId && idText(parcel.trackingNumber))
      && new Set(active.map(parcel => parcel.trackingNumber)).size === active.length && verifiedRecipient && !conflict;
    const current = active.filter(isCurrent);
    const replaceEligible = safe && active.length > 1 && current.length > 0 && new Set(active.map(parcel => parcel.internalId)).size === 1;
    const replacementEligible = needsSelection && replaceEligible && current.length === 1;
    const splitEligible = safe && active.length > 1 && active.every(parcel => integer(parcel.round) !== null)
      && new Set(active.map(parcel => integer(parcel.round))).size === active.length;
    const links = candidates.flatMap(reprint => candidates.filter(original => original.internalId === reprint.internalId && original !== reprint
      && (reprint.originalTrackingNumber === original.trackingNumber || original.replacedBy === reprint.trackingNumber))
      .map(original => ({ original: original.trackingNumber, reprint: reprint.trackingNumber })));
    const link = links.length === 1 ? links[0] : null;
    groups.push({ key, internalId: first.internalId, orderId: first.orderId, orderIds: [...new Set(items.map(item => item.orderId))],
      recipient: first.recipient, itemIds: items.map(item => item.id), productOrderIds: items.map(item => item.productOrderId),
      originalTrackingNumber: link?.original || null, reprintTrackingNumber: link?.reprint || null,
      candidates: candidates.map(parcel => ({ internalId: parcel.internalId, trackingNumber: parcel.trackingNumber, round: parcel.round,
        printedAt: parcel.printedAt, issueCount: parcel.issueCount, valid: parcel.valid, replacedBy: parcel.replacedBy,
        role: parcel.trackingNumber === link?.original ? 'original' : parcel.trackingNumber === link?.reprint ? 'reprint' : null,
        currentFile: isCurrent(parcel), sources: parcel.sources })),
      selectedTrackingNumber: selected ? selection.trackingNumber : null, mode: selected ? selection.mode || 'split' : null,
      needsSelection, recipientMasked: active.some(parcel => parcel.phone.includes('*') || parcel.address.includes('*')),
      replacementTrackingNumber: replacementEligible ? current[0].trackingNumber : null, replacementEligible, replaceEligible,
      splitEligible: splitEligible || safe && registeredSplit,
      reason: needsSelection ? safe ? '송장 교체 또는 분할 출고를 선택해 주세요.' : '출고·수취·송장·등록 근거의 경고를 먼저 확인해 주세요.' : '' });
  }
  return { groups, pendingCount: groups.filter(group => group.needsSelection).length,
    replacementCount: groups.filter(group => group.needsSelection && group.replacementEligible).length };
}

export function invoiceView(db, id) {
  const detail = invoiceDetail(db, id, { includeAddressReviews: true });
  const context = { mall: detail.run.mall, store: detail.run.store, runId: detail.run.id, items: detail.items };
  const products = detail.items.map(item => ({ ...(detail.orders.find(row => row.itemIds.includes(item.id)) || {}), rowId: null,
    productOrderId: item.productOrderId, orderId: item.orderId, productOrderIds: [item.productOrderId], itemIds: [item.id] }));
  const projected = currentOrderProjection(db, [...detail.orders, ...detail.outsideOrders, ...products], context);
  const outsideEnd = detail.orders.length + detail.outsideOrders.length;
  const currentOrders = projected.slice(0, detail.orders.length), currentOutsideOrders = projected.slice(detail.orders.length, outsideEnd);
  const savedRows = invoiceSavedRows(db, runRecord(db, id));
  const tracking = trackingReview(db, detail, savedRows);
  const representatives = new Set(tracking.groups.filter(group => group.kind === 'box_representative').flatMap(group => group.productOrderIds));
  const view = { ...detail, currentOrders, currentOutsideOrders, currentSummary: currentOrderSummary(projected.slice(outsideEnd)),
    trackingReview: tracking, manualTracking: { groups: manualTrackingGroups(detail, savedRows).filter(group => !representatives.has(group.productOrderId)) } };
  const saved = db.prepare('SELECT generated_file FROM invoice_runs WHERE id = ?').get(detail.run.id).generated_file;
  markPendingSubmissions(db, view.items);
  const pending = invoiceExportItems(view);
  const reason = invoiceExportError(view, pending);
  const fileActions = { create: !reason, rebuild: Boolean(view.run.generatedAt) && !reason,
    saved: Boolean(saved?.length), reviewRequired: Boolean(reason), reason, pendingCount: reason ? 0 : pending.length };
  // 다운로드 표시가 바뀌어도 검토 버전과 재다운로드 가능 여부는 그대로 둔다.
  const viewVersion = hash([view, saved?.length ? hash(Buffer.from(saved)) : null]);
  const downloads = db.prepare(`SELECT i.id, d.downloaded_at FROM invoice_items i
    JOIN invoice_registration_downloads d ON d.product_order_id = i.product_order_id AND d.tracking_number = i.tracking_number
    WHERE i.run_id = ? AND d.mall = ? AND d.store = ? AND d.carrier_code = ?`)
    .all(id, view.run.mall, view.run.store, view.run.carrierCode);
  const lastDownload = new Map(downloads.map(row => [row.id, row.downloaded_at]));
  for (const item of view.items) {
    if (lastDownload.has(item.id)) item.lastDownloadedAt = lastDownload.get(item.id);
  }
  for (const item of pending) item.canExport = !reason;
  return { ...view, fileActions, viewVersion };
}

export function resolveInvoiceAddressReview(db, id, input, onTarget) {
  const { key, expectedVersion, decision } = input || {};
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key) || typeof expectedVersion !== 'string'
    || !/^[a-f0-9]{64}$/.test(expectedVersion) || !['confirm', 'hold'].includes(decision)
    || Object.keys(input).some(field => !['key', 'expectedVersion', 'decision'].includes(field))) {
    throw Object.assign(new Error('확인할 주소 비교와 현재 매칭 결과를 지정해 주세요.'), { status: 400 });
  }
  return transaction(db, () => {
    const view = invoiceView(db, id);
    const review = view.addressReviews.find(candidate => candidate.key === key);
    if (review) onTarget?.(review);
    if (view.viewVersion !== expectedVersion || !review) {
      throw Object.assign(new Error('주소 또는 송장 근거가 바뀌었습니다. 최신 매칭 결과를 다시 확인해 주세요.'),
        { status: 409, code: 'stale_invoice_version' });
    }
    if (decision === 'hold') return { view, changed: false };
    const { provider, boxId, carrierCode, trackingNumber, issueKeys, addressKey } = review;
    if (provider === 'naver') {
      reviseInvoiceItems(db, id, { issueResolutions: issueKeys.map(key => ({ key, addressConfirmed: true })) });
    } else if (provider === 'coupang') {
      confirmCoupangDispatchAddress(db, boxId, addressKey);
    } else {
      linkManualDispatchTracking(db, boxId, { carrierCode, trackingNumber, reason: '송장 매칭 결과에서 직원이 배송지를 확인했습니다.' });
    }
    return { view: invoiceView(db, id), changed: true };
  });
}

function manualTrackingGroups(detail, saved) {
  if (detail.scopeRequired || detail.rematchRequired) return [];
  const isHardWarning = warning => !manualTrackingWarnings.has(warning.kind) && !registrationOnlyWarning(warning)
    && (warning.blocking || !warning.resolved || warning.kind === 'recipient_mismatch');
  const sourceRowsByInternal = new Map();
  for (const row of saved) {
    if (!sourceRowsByInternal.has(row.internalId)) sourceRowsByInternal.set(row.internalId, []);
    sourceRowsByInternal.get(row.internalId).push(row);
  }
  return detail.items.flatMap(item => {
    const candidates = item.assignmentCandidates || item.physicalShipments;
    const issues = detail.issues.filter(warning => item.issues.includes(warning.key));
    const needsConfirmation = issues.some(warning => manualTrackingWarnings.has(warning.kind));
    const registered = item.sourceRows.some(source => source.dispatchBoxId);
    if (registered && new Set(candidates.map(parcel => parcel.internalId)).size > 1) return [];
    if (item.superseded || item.decision === 'exclude' || !item.sourceRows.length || !allowsLocalTracking(item)
      || (!needsConfirmation && candidates.length < 2) || issues.some(isHardWarning)) return [];
    const current = candidates.filter(parcel => {
      const rows = sourceRowsByInternal.get(parcel.internalId)?.filter(row => matchesProduct(row, item));
      return parcel.valid !== false && parcel.internalId && idText(parcel.trackingNumber)
        && parcel.sources.some(source => source.fileHash && source.sourceRow > 0)
        && !candidates.some(other => other.trackingNumber === parcel.trackingNumber && other.internalId !== parcel.internalId
          || other.internalId === parcel.internalId && other.valid !== false && !courierRecipientCompatible(other, item))
        && !detail.issues.some(warning => warning.internalId === parcel.internalId && isHardWarning(warning))
        && rows?.length && !conflictingLegacy(rows, parcel.internalId) && rows.every(row => row.supported && row.naverApplicable
        && row.shipmentType !== 'exchange' && row.orderId === item.orderId && row.quantity > 0
        && compact(row.recipient) === compact(item.recipient) && phone(row.phone) === phone(item.phone) && compact(row.address) === compact(item.address));
    });
    if (!current.length || (!needsConfirmation && current.length < 2)) return [];
    const sibling = detail.items.some(other => other.id !== item.id && other.orderId === item.orderId && !other.superseded);
    const internalCount = new Set(current.map(parcel => parcel.internalId)).size;
    const modes = [
      ...(!registered && (sibling || internalCount > 1 || current.length === 1) ? ['separate'] : []),
      ...(!registered && sibling ? ['combined'] : []),
      ...(current.length > internalCount ? ['replace', 'split'] : []),
    ];
    const { productOrderId, orderId, recipient, productName, optionName, trackingNumber } = item;
    return [{ productOrderId, orderId, recipient, productName, optionName, trackingNumber, modes, candidates: current }];
  });
}

function saveTrackingReviews(db, runId, prepared) {
  const update = db.prepare(`UPDATE invoice_items SET internal_id = ?, tracking_number = ?, shipments_json = ?, expected_json = ?, source_rows_json = ?,
    decision = ?, registration_state = CASE WHEN :preserveRegistration THEN registration_state ELSE 'unchecked' END,
    status_json = CASE WHEN NOT :preserveRegistration AND status_json IS NOT NULL AND status_checked_at IS NOT NULL
      THEN json_set(status_json, '$.checkedAt', status_checked_at) ELSE status_json END,
    status_checked_at = CASE WHEN :preserveRegistration THEN status_checked_at ELSE NULL END WHERE id = ? AND run_id = ?`);
  const revision = db.prepare('INSERT INTO invoice_revisions (item_id, before_json, after_json) VALUES (?, ?, ?)');
  for (const { item, candidate, expected, preserveRegistration, decision } of prepared) {
    update.run({ preserveRegistration: Number(preserveRegistration) }, candidate.internalId, candidate.trackingNumber, JSON.stringify(candidate.physicalShipments),
      JSON.stringify(expected), JSON.stringify(candidate.sourceRows), decision, item.id, runId);
    revision.run(item.id, JSON.stringify({ decision: item.decision, note: item.note, trackingNumber: item.trackingNumber,
      internalId: item.internalId, sourceRows: item.sourceRows, shipmentAssignment: item.shipmentAssignment,
      physicalShipments: item.physicalShipments, trackingSelection: item.trackingSelection }),
    JSON.stringify({ decision, note: item.note, trackingNumber: candidate.trackingNumber,
      internalId: candidate.internalId, sourceRows: candidate.sourceRows, shipmentAssignment: expected.shipmentAssignment,
      physicalShipments: candidate.physicalShipments, trackingSelection: expected.trackingSelection }));
  }
}

export function confirmInvoiceTracking(db, id, { expectedVersion, resolutions, validateOnly = false, actor = '' } = {}) {
  if (typeof expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(expectedVersion) || !Array.isArray(resolutions)
    || !resolutions.length || resolutions.length > 1000 || typeof validateOnly !== 'boolean' || typeof actor !== 'string' || actor.length > 120) {
    throw new Error('현재 검토 버전과 확인한 송장을 전달해 주세요.');
  }
  return transaction(db, () => {
    const view = invoiceView(db, id), saved = invoiceSavedRows(db, runRecord(db, id)), checkedAt = new Date().toISOString();
    if (view.viewVersion !== expectedVersion) throw Object.assign(new Error('작업이 바뀌었습니다. 적용할 송장을 다시 확인해 주세요.'),
      { status: 409, code: 'stale_invoice_version' });
    const selected = new Map();
    const sameNumbers = (left, right) => JSON.stringify(left) === JSON.stringify(right);
    const numberList = values => {
      if (!Array.isArray(values) || values.some(value => !value || idText(value) !== value) || new Set(values).size !== values.length) {
        throw new Error('확인한 송장번호를 중복 없이 입력해 주세요.');
      }
      return [...values].sort();
    };
    for (const resolution of resolutions) {
      const { productOrderId, trackingNumber, mode, unusedTrackingNumbers = [], usedTrackingNumbers = [] } = resolution || {};
      const item = view.items.find(item => item.productOrderId === productOrderId);
      const group = view.manualTracking.groups.find(group => group.productOrderId === productOrderId);
      const unused = numberList(unusedTrackingNumbers), used = numberList(usedTrackingNumbers);
      const previous = item?.trackingSelection;
      if (selected.has(productOrderId)) throw new Error(`${productOrderId}의 송장은 한 번만 지정해 주세요.`);
      if (item && !item.superseded && item.assignmentValid && item.decision === 'include' && item.trackingNumber === trackingNumber
        && previous?.manualConfirmation && previous.mode === mode && sameNumbers(previous.unusedTrackingNumbers, unused)
        && sameNumbers(previous.usedTrackingNumbers, used)) {
        selected.set(productOrderId, { item, parcel: { trackingNumber }, mode, unused, used, unchanged: true });
        continue;
      }
      const parcel = group?.candidates.find(parcel => parcel.trackingNumber === trackingNumber);
      if (!parcel || !group.modes.includes(mode)) {
        throw new Error(`${productOrderId || '상품주문'}에 확인할 수 있는 송장 또는 배송 방식을 선택해 주세요.`);
      }
      const sameShipment = group.candidates.filter(candidate => candidate.internalId === parcel.internalId && candidate !== parcel);
      if (unused.some(number => used.includes(number)) || [...used, ...unused].some(number => !sameShipment.some(candidate => candidate.trackingNumber === number))
        || mode !== 'split' && used.length || mode === 'replace' && !unused.length
        || mode === 'split' && !sameShipment.some(candidate => !unused.includes(candidate.trackingNumber)
          && (candidate.valid === true || used.includes(candidate.trackingNumber)))) {
        throw new Error(`${productOrderId}의 실제 상자나 사용하지 않은 송장을 같은 출고에서 확인해 주세요.`);
      }
      selected.set(productOrderId, { item, parcel, mode, unused, used });
    }
    const prepared = [], confirmations = [];
    for (const [productOrderId, { item, parcel, mode, unused, used, unchanged }] of selected) {
      const { internalId, trackingNumber } = parcel;
      confirmations.push({ productOrderId, recipient: item.recipient, productName: item.productName, optionName: item.optionName,
        previousTrackingNumber: item.trackingNumber, trackingNumber, mode, unusedTrackingNumbers: unused, usedTrackingNumbers: used });
      if (unchanged) continue;
      const sharing = view.items.filter(other => other.id !== item.id && !other.superseded && other.decision !== 'exclude').map(other => {
        const planned = selected.get(other.productOrderId);
        return { orderId: other.orderId, number: planned?.parcel.trackingNumber ?? other.trackingNumber,
          mode: planned?.mode ?? other.trackingSelection?.mode, used: planned?.used ?? other.trackingSelection?.usedTrackingNumbers ?? [],
          unused: planned?.unused ?? other.trackingSelection?.unusedTrackingNumbers ?? [] };
      });
      if (sharing.some(other => unused.includes(other.number) || other.used.some(number => unused.includes(number))
        || [trackingNumber, ...used].some(number => other.unused.includes(number)))) {
        throw new Error(`${productOrderId}에서 다른 상품에 적용된 송장을 미사용으로 지정할 수 없습니다.`);
      }
      const activeNumbers = [trackingNumber, ...used];
      if (sharing.some(other => [other.number, ...other.used].some(number => activeNumbers.includes(number))
        && (other.number !== trackingNumber || other.orderId !== item.orderId || mode === 'separate' || other.mode === 'separate'))
        || mode === 'combined' && !sharing.some(other => other.number === trackingNumber)) {
        throw new Error(`${productOrderId}의 실제 상자나 합포장에 함께 들어간 상품을 확인해 주세요.`);
      }

      const expected = JSON.parse(db.prepare('SELECT expected_json FROM invoice_items WHERE id = ?').get(item.id).expected_json);
      if (!['PAYED', '발송대기'].includes(compact(expected.status)) && !registeredStatuses.has(compact(expected.status))) {
        throw new Error(`${productOrderId}의 네이버 주문 상태를 확인해 주세요.`);
      }
      const rows = saved.filter(row => row.internalId === internalId && matchesProduct(row, item));
      const sourceRows = rows.map(row => row.source), retired = { checkedAt, actor: actor.trim(), basis: 'employee_confirmed_unused' };
      const physicalShipments = (item.assignmentCandidates || item.physicalShipments).filter(candidate => candidate.internalId === internalId)
        .map(candidate => withRecipient({ ...candidate, ...(candidate.trackingNumber === trackingNumber || used.includes(candidate.trackingNumber) ? { valid: true }
          : unused.includes(candidate.trackingNumber) ? { valid: false, replacedBy: mode === 'replace' ? trackingNumber : null, retiredByEmployee: retired }
            : {}) }, candidate));
      const candidate = withRecipient({ ...item, internalId, trackingNumber, physicalShipments, sourceRows }, item);
      const binding = selectionBinding(candidate, saved, trackingNumber);
      expected.sourceBinding = sourceBinding(item.orderId, sourceRows, saved);
      expected.cleanedName = mode === 'combined' ? item.optionName || item.productName : rows[0].cleanedName || item.cleanedName;
      expected.shipmentAssignment = { internalId, binding: assignmentBinding(expected, internalId), sourceBinding: expected.sourceBinding, checkedAt, actor: actor.trim() };
      expected.trackingSelection = { manualConfirmation: true, mode, trackingNumber, checkedAt, actor: actor.trim(), binding,
        reviewedIssueKeys: view.issues.filter(warning => item.issues.includes(warning.key) && manualTrackingWarnings.has(warning.kind)).map(warning => warning.key),
        unusedTrackingNumbers: unused, usedTrackingNumbers: used };
      const preserveRegistration = internalId === item.internalId && trackingNumber === item.trackingNumber;
      if (!preserveRegistration) expected.registrationRecheck = true;
      prepared.push({ item, candidate, expected, preserveRegistration, decision: 'include' });
    }
    if (validateOnly) return { viewVersion: view.viewVersion, confirmations, changed: prepared.length };
    saveTrackingReviews(db, view.run.id, prepared);
    return { ...invoiceView(db, id), confirmations, changed: prepared.length };
  });
}

export function applyInvoiceTrackingReview(db, id, { expectedVersion, choices, actor = '', validateOnly = false } = {}, onTargets) {
  if (typeof expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(expectedVersion) || !Array.isArray(choices) || !choices.length
    || typeof actor !== 'string' || actor.length > 120 || typeof validateOnly !== 'boolean') throw new Error('현재 검토 버전과 적용할 송장 선택을 확인해 주세요.');
  return transaction(db, () => {
    const view = invoiceView(db, id), saved = invoiceSavedRows(db, runRecord(db, id));
    if (onTargets) {
      const keys = new Set(choices.map(choice => choice?.key));
      onTargets(view.trackingReview.groups.filter(group => keys.has(group.key)).flatMap(group => group.productOrderIds));
    }
    if (view.viewVersion !== expectedVersion) throw Object.assign(new Error('매칭 또는 검토 내용이 바뀌었습니다. 최신 화면에서 다시 선택해 주세요.'),
      { status: 409, code: 'stale_invoice_version' });
    const seen = new Set(), prepared = [], checkedAt = new Date().toISOString();
    for (const choice of choices) {
      const group = view.trackingReview.groups.find(group => group.key === choice?.key);
      const chosen = group?.candidates.find(parcel => parcel.trackingNumber === choice.trackingNumber);
      const reprintReference = group?.kind === 'reprint_reference';
      const boxRepresentative = group?.kind === 'box_representative';
      if (!group || seen.has(group.key) || !['replace', 'split', 'assign'].includes(choice.mode) || typeof choice.trackingNumber !== 'string'
        || (choice.mode === 'assign' ? group.kind !== 'assignment' || !group.assignEligible : choice.mode === 'replace' ? !group.replaceEligible : !group.splitEligible)
        || !chosen || (reprintReference || boxRepresentative ? !chosen.selectable : chosen.valid !== true
          || choice.mode === 'replace' && !chosen.currentFile || choice.mode === 'assign' && !chosen.selectable)) {
        throw new Error('유효한 송장 후보와 교체·분할 결정을 확인해 주세요. 근거가 불명확하거나 충돌한 출고는 적용할 수 없습니다.');
      }
      if (reprintReference && chosen.referenceOnly && choice.acknowledgeOriginal !== true) {
        throw new Error('원송장은 로젠 파일에 번호만 있습니다. 원송장 적용을 확인해 주세요.');
      }
      seen.add(group.key);
      for (const item of view.items.filter(item => group.itemIds.includes(item.id))) {
        const record = db.prepare('SELECT expected_json FROM invoice_items WHERE id = ?').get(item.id), expected = JSON.parse(record.expected_json);
        if (!['PAYED', '발송대기'].includes(compact(expected.status)) && !registeredStatuses.has(compact(expected.status))) {
          throw new Error('네이버 원본의 주문 상태를 먼저 확인해 주세요.');
        }
        const parcels = choice.mode === 'assign' ? assignmentParcels(view.items, item.orderId).filter(parcel => parcel.internalId === chosen.internalId) : item.physicalShipments;
        const physicalShipments = parcels.map(parcel => withRecipient({ ...parcel,
          ...(reprintReference ? { valid: chosen.referenceOnly ? null : true }
            : boxRepresentative ? { valid: parcel.trackingNumber === choice.trackingNumber ? true : null }
            : choice.mode === 'replace' && parcel.valid === true && parcel.trackingNumber !== choice.trackingNumber
            ? { valid: false, replacedBy: choice.trackingNumber, retiredByEmployee: { checkedAt, actor: actor.trim(), basis: 'employee_replacement' } } : {}) }, parcel));
        const selected = reprintReference ? chosen : physicalShipments.find(parcel => parcel.trackingNumber === choice.trackingNumber && parcel.valid === true);
        if (choice.trackingNumber === item.trackingNumber && (choice.mode === 'assign' ? item.assignmentValid && selected.internalId === item.internalId
          : choice.mode === item.trackingSelection?.mode && selectionBindingMatches(item, item.trackingSelection, saved, item.trackingNumber))) continue;
        const sourceRows = choice.mode === 'assign' ? saved.filter(row => row.internalId === selected.internalId && matchesProduct(row, item)).map(row => row.source) : item.sourceRows;
        const candidate = { ...item, address: item.address, internalId: selected.internalId, trackingNumber: choice.trackingNumber, physicalShipments, sourceRows };
        if (choice.mode === 'assign') {
          expected.sourceBinding = sourceBinding(item.orderId, sourceRows, saved);
          expected.cleanedName = saved.find(row => row.source.rowId === sourceRows[0].rowId).cleanedName;
          expected.shipmentAssignment = { internalId: selected.internalId, binding: assignmentBinding(expected, selected.internalId),
            sourceBinding: expected.sourceBinding, checkedAt, actor: actor.trim(), recipientCheck: group.recipientMasked ? 'unchanged_masked_courier' : 'exact' };
          expected.trackingSelection = null;
        } else expected.trackingSelection = { mode: choice.mode, trackingNumber: choice.trackingNumber, checkedAt, actor: actor.trim(),
            recipientCheck: group.recipientMasked ? 'unchanged_masked_courier' : 'exact',
            binding: selectionBinding(candidate, saved, choice.trackingNumber),
            reviewedIssueKeys: reprintReference || boxRepresentative ? view.issues.filter(warning => warning.kind === (reprintReference ? 'reprint_uncertain' : 'parcel_uncertain')
              && warning.internalId === item.internalId && item.issues.includes(warning.key)).map(warning => warning.key) : [],
            ...(boxRepresentative ? { boxRepresentative: true } : {}),
            ...(reprintReference ? { reprintReference: true, acknowledgeOriginal: chosen.referenceOnly } : {}) };
        const preserveRegistration = reprintReference && candidate.internalId === item.internalId && candidate.trackingNumber === item.trackingNumber;
        if (!preserveRegistration) {
          expected.registrationRecheck = Boolean(item.registrationRecheck || item.sourceRegistered || item.naverRegistration?.trackingNumber
            || ['complete', 'conflict'].includes(item.registrationState) || expected.sourceTrackingNumber || registeredStatuses.has(compact(expected.status)));
        }
        const manualDecision = (reprintReference || boxRepresentative) && (item.decision === 'exclude' || item.decision === 'hold'
          && (item.note || db.prepare('SELECT 1 FROM invoice_revisions WHERE item_id = ? LIMIT 1').get(item.id)));
        prepared.push({ item, candidate, expected, preserveRegistration, decision: manualDecision ? item.decision : 'include' });
      }
    }
    if (validateOnly) return { valid: true };
    saveTrackingReviews(db, view.run.id, prepared);
    return invoiceView(db, id);
  });
}

export function prepareInvoiceFile(db, id, { mode = 'auto', expectedVersion } = {}) {
  if (!['auto', 'export', 'saved', 'rebuild'].includes(mode) || typeof expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(expectedVersion)) {
    throw new Error('파일 생성 방식과 현재 검토 버전을 확인해 주세요.');
  }
  const view = invoiceView(db, id);
  if (expectedVersion !== view.viewVersion) throw Object.assign(new Error('매칭 또는 검토 내용이 바뀌었습니다. 최신 화면을 확인한 뒤 다시 파일을 받아 주세요.'),
    { status: 409, code: 'stale_invoice_version' });
  if (mode === 'export') return exportInvoices(db, id);
  if (mode === 'saved' || mode === 'auto' && view.run.savedFileAvailable) return downloadInvoices(db, id);
  const rebuild = mode === 'rebuild' || mode === 'auto' && view.run.generatedAt;
  return rebuild ? downloadInvoices(db, id, { rebuild: true }) : exportInvoices(db, id);
}

export function invoiceDateRunIds(db, date, { mall = 'naver', store = 'default' } = {}) {
  if (date === undefined) throw new Error('등록 상태를 확인할 날짜를 선택해 주세요.');
  invoiceDateRange(date);
  const batches = new Set(db.prepare("SELECT id FROM batches WHERE is_deleted = 0 AND date(created_at, '+9 hours') = ?").all(date).map(row => row.id));
  const runs = db.prepare('SELECT id, scope_json, created_at FROM invoice_runs WHERE mall = ? AND store = ? AND scope_json IS NOT NULL ORDER BY id').all(mall, store)
    .map(run => { const scope = JSON.parse(run.scope_json); return { id: run.id, scope, date: scope.sourceDate || sourceDay(run.created_at) }; });
  const dates = new Set([date]);
  for (const run of runs) if ([...(run.scope.batchIds || []), ...(run.scope.outsideBatchIds || [])].some(id => batches.has(id))) dates.add(run.date);
  return runs.filter(run => dates.has(run.date)).map(run => run.id);
}

export function invoiceSourceView(db, batchIds) {
  const raw = invoiceOrderSources(db, batchIds), currentOrders = currentOrderProjection(db, raw.orders);
  const checkRunIds = [...new Set(raw.batches.flatMap(batch => invoiceDateRunIds(db, sourceDay(batch.createdAt))))].sort((a, b) => a - b);
  return { ...raw, currentOrders, currentSummary: currentOrderSummary(currentOrders), checkRunIds, checkAvailable: Boolean(checkRunIds.length) };
}

export function invoiceDateCheckScope(db, date, { primaryRunIds = invoiceDateRunIds(db, date) } = {}) {
  const [, end] = invoiceDateRange(date);
  const candidates = [...new Set([...pendingDispatchBoxIds(db), ...naverDispatchRecheckCandidateIds(db)])];
  const boxes = [...getDispatchCompletion(db, candidates).values()].filter(box => box.naverOnly && box.registeredAt < end);
  const tracking = dispatchBoxTracking(db, boxes.map(box => box.id), { forNaverRegistration: true });
  const targets = boxes.filter(box => dispatchCompletionActions(box, tracking.get(box.id)).canCheckNaver).map(box => {
    const target = { boxId: box.id, dispatchNumber: box.dispatchNumber || String(box.id) };
    try {
      const runId = findNaverDispatchRun(db, box.id);
      if (runRecord(db, runId).store !== 'default') return null;
      return { ...target, runId };
    } catch (error) {
      if (!error.code?.startsWith('dispatch_naver_')) throw error;
      return { ...target, reason: error.message };
    }
  }).filter(Boolean);
  return { primaryRunIds, targets, runIds: [...new Set([...primaryRunIds, ...targets.map(target => target.runId).filter(Boolean)])] };
}

export async function checkInvoiceDate(db, date, naver, scope = invoiceDateCheckScope(db, date)) {
  const { primaryRunIds, targets, runIds } = scope;
  const results = [], errors = [], mainDetails = new Map();
  const mainOrderIds = new Set(primaryRunIds.flatMap(id => {
    const detail = invoiceDetail(db, id);
    return detail.items.filter(item => !item.superseded && !naverNotApplicable(item.orderId)
      && !detail.issues.some(warning => ['source_changed', 'exchange_source'].includes(warning.kind) && item.issues.includes(warning.key))).map(item => item.orderId);
  }));
  for (const runId of primaryRunIds) {
    const before = invoiceDetail(db, runId), result = { runId, processingDate: before.run.sourceDate, main: 'skipped', outside: 'skipped', errors: [] };
    if (before.items.some(item => !item.superseded && !naverNotApplicable(item.orderId)
      && !before.issues.some(warning => ['source_changed', 'exchange_source'].includes(warning.kind) && item.issues.includes(warning.key)))) {
      try { mainDetails.set(runId, await refreshInvoiceStatus(db, runId, naver, { allowPartial: true })); result.main = 'succeeded'; }
      catch (error) { result.main = 'failed'; result.errors.push({ runId, kind: 'main', error: error.message }); }
    }
    const saved = legacyRows(db), superseded = newerOutsideRows(db, runRecord(db, runId), saved);
    const scope = JSON.parse(runRecord(db, runId).scope_json);
    if (outsideCandidates(scope, saved).some(row => row.naverApplicable && row.shipmentType !== 'exchange' && !superseded.has(row.source.rowId) && !mainOrderIds.has(row.orderId))) {
      try {
        await refreshOutsideInvoiceStatus(db, runId, naver, { excludeOrderIds: mainOrderIds });
        const updated = JSON.parse(runRecord(db, runId).scope_json), check = db.prepare('SELECT status, error FROM invoice_checks WHERE id = ?').get(updated.outsideCheckId);
        result.outside = check?.status === 'succeeded' ? 'succeeded' : 'failed';
        if (result.outside === 'failed') result.errors.push({ runId, kind: 'outside', error: check?.error || '일부 주문의 등록 여부를 확인하지 못했습니다.' });
      } catch (error) { result.outside = 'failed'; result.errors.push({ runId, kind: 'outside', error: error.message }); }
    }
    errors.push(...result.errors); results.push(result);
  }
  const boxes = [];
  const primary = new Map(results.map(result => [result.runId, result]));
  const checkedIds = targets.filter(target => mainDetails.has(target.runId)).map(target => target.boxId);
  const completions = getDispatchCompletion(db, checkedIds);
  const tracking = dispatchBoxTracking(db, checkedIds, { forNaverRegistration: true });
  for (const target of targets) {
    const { boxId, runId, dispatchNumber } = target;
    const runResult = primary.get(runId);
    let result;
    if (target.reason || runResult?.main === 'failed') {
      result = { status: 'failed', reason: target.reason || runResult.errors.find(error => error.kind === 'main').error };
    } else if (mainDetails.has(runId)) {
      const completed = Boolean(completions.get(boxId)?.completedAt) && !tracking.get(boxId)?.registrationRecheck;
      result = describeDispatchRegistration(boxId, mainDetails.get(runId), completed);
    } else {
      try { result = await checkNaverDispatchBox(db, boxId, naver, runId); }
      catch (error) { result = { status: 'failed', reason: error.message }; }
    }
    boxes.push({ boxId, runId, dispatchNumber, ...result });
    if (result.status === 'failed' && runResult?.main !== 'failed') {
      errors.push({ runId, boxId, kind: 'dispatch_box', error: result.reason });
    }
  }
  const boxSummary = { complete: 0, pending: 0, conflict: 0, failed: 0 };
  for (const box of boxes) boxSummary[box.status]++;
  const failed = results.filter(result => result.errors.length).length, skipped = results.filter(result => result.main === 'skipped' && result.outside === 'skipped').length;
  return { date, runIds, results, errors, boxes, boxSummary, summary: { runs: results.length, succeeded: results.length - failed - skipped, failed, skipped } };
}

function invoiceDateRange(date) {
  if (date === undefined) return [];
  const value = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && !date.startsWith('0000') ? Date.parse(date + 'T00:00:00Z') : NaN;
  if (!Number.isFinite(value) || new Date(value).toISOString().slice(0, 10) !== date) throw new Error('송장 조회 날짜를 YYYY-MM-DD 형식으로 확인해 주세요.');
  return [new Date(value - 9 * 3600000).toISOString(), new Date(value + 15 * 3600000).toISOString()];
}

function invoiceRunMetadata(db, records) {
  return records.map(run => {
    const detail = invoiceDetail(db, run.id), total = detail.items.length;
    const eligible = item => item.statusFresh && item.decision === 'include'
      && !detail.issues.some(warning => item.issues.includes(warning.key) && warningNeedsItemReview(warning, item));
    const complete = detail.items.filter(item => eligible(item) && item.registrationState === 'complete').length;
    const conflict = detail.items.filter(item => item.statusFresh && item.registrationState === 'conflict').length;
    const registrationState = conflict ? 'conflict' : total && complete === total ? 'complete' : complete ? 'partial'
      : detail.items.some(item => item.statusFresh) ? 'pending' : 'unchecked';
    return { ...detail.run, files: detail.files.map(({ kind, name }) => ({ kind, name })),
      ...(run.file_created_at ? { fileCreatedAt: run.file_created_at } : {}),
      ...(run.apiSubmittedAt ? { apiSubmitted: true, apiSubmittedAt: run.apiSubmittedAt } : {}),
      registrationState, registrationSummary: { total, complete, conflict }, matchingSummary: {
        total, connected: detail.summary.connected, included: detail.summary.included, issues: detail.summary.issues,
      } };
  });
}

function invoiceFileRunRecords(db, date, { scoped = false, limit = date === undefined ? 50 : -1 } = {}) {
  const dateFilter = date === undefined ? [] : [date, date];
  return db.prepare(`WITH file_events AS (
    SELECT id AS run_id, generated_at AS created_at FROM invoice_runs WHERE generated_at IS NOT NULL
    UNION ALL SELECT run_id, created_at FROM invoice_export_files
    UNION ALL SELECT run_id, created_at FROM channel_registration_files
    UNION ALL SELECT run_id, created_at FROM channel_submissions
  ), file_runs AS (
    SELECT run_id, MAX(created_at) AS latest_at
      ${date === undefined ? '' : ", MAX(CASE WHEN date(created_at, '+9 hours') = ? THEN created_at END) AS on_date"}
    FROM file_events GROUP BY run_id
  ) SELECT r.id, r.carrier_name AS carrierName, r.generated_at AS generatedAt,
      (SELECT MAX(created_at) FROM channel_submissions s WHERE s.run_id=r.id) AS apiSubmittedAt,
      COALESCE(json_extract(r.scope_json, '$.sourceDate'), date(r.created_at, '+9 hours')) AS sourceDate,
      ${date === undefined ? 'f.latest_at' : 'COALESCE(f.on_date, f.latest_at)'} AS file_created_at
    FROM file_runs f JOIN invoice_runs r ON r.id = f.run_id
    WHERE ${scoped ? 'r.scope_json IS NOT NULL' : '1=1'}
      ${date === undefined ? '' : "AND (json_extract(r.scope_json, '$.sourceDate') = ? OR f.on_date IS NOT NULL)"}
    ORDER BY file_created_at DESC, r.id DESC LIMIT ?`).all(...dateFilter, limit);
}

export function listInvoiceRuns(db, date, { cardsOnly = false } = {}) {
  invoiceDateRange(date);
  const records = invoiceFileRunRecords(db, date);
  if (!cardsOnly) return invoiceRunMetadata(db, records);
  if (!records.length) return [];
  const files = new Map(records.map(record => [record.id, []]));
  for (const { run_id, ...file } of db.prepare(`SELECT run_id, kind, name FROM invoice_files
    WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY id`).all(JSON.stringify([...files.keys()]))) {
    files.get(run_id).push(file);
  }
  return records.map(({ file_created_at, apiSubmittedAt, ...run }) => ({ ...run,
    ...(apiSubmittedAt ? { apiSubmitted: true, apiSubmittedAt } : {}),
    fileCreatedAt: file_created_at, files: files.get(run.id) }));
}

export function listInvoiceDrafts(db, date, { includeHistory = false } = {}) {
  invoiceDateRange(date);
  return invoiceRunMetadata(db, db.prepare(`SELECT r.id FROM invoice_runs r WHERE r.generated_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM invoice_export_files a WHERE a.run_id = r.id)
    AND NOT EXISTS (SELECT 1 FROM channel_registration_files f WHERE f.run_id = r.id)
    AND NOT EXISTS (SELECT 1 FROM channel_submissions s WHERE s.run_id = r.id)
    AND r.scope_json IS NOT NULL AND r.draft_key <> ''
    ${includeHistory ? '' : 'AND r.id = (SELECT MAX(latest.id) FROM invoice_runs latest WHERE latest.draft_key = r.draft_key)'}
    ${date === undefined ? '' : `AND (json_extract(r.scope_json, '$.sourceDate') = ? OR (json_extract(r.scope_json, '$.sourceDate') IS NULL
      AND EXISTS (SELECT 1 FROM json_each(r.scope_json, '$.batchIds') selected JOIN batches b ON b.id = selected.value WHERE date(b.created_at, '+9 hours') = ?)))`}
    ORDER BY r.id DESC${date === undefined ? ' LIMIT 50' : ''}`).all(...(date === undefined ? [] : [date, date])));
}

export function latestInvoice(db, date) {
  if (date === undefined) throw new Error('이어갈 주문 작업 날짜를 YYYY-MM-DD 형식으로 선택해 주세요.');
  invoiceDateRange(date);
  const run = db.prepare(`SELECT r.id FROM invoice_runs r WHERE r.scope_json IS NOT NULL
    AND (json_extract(r.scope_json, '$.sourceDate') = ? OR (json_extract(r.scope_json, '$.sourceDate') IS NULL
      AND EXISTS (SELECT 1 FROM json_each(r.scope_json, '$.batchIds') selected JOIN batches b ON b.id = selected.value
        WHERE date(b.created_at, '+9 hours') = ?))) ORDER BY r.id DESC LIMIT 1`).get(date, date);
  const id = run?.id ?? invoiceFileRunRecords(db, date, { scoped: true, limit: 1 })[0]?.id;
  return id === undefined ? null : invoiceView(db, id);
}

export function lookupInvoiceOrder(db, productOrderId) {
  if (typeof productOrderId !== 'string' || !productOrderId || idText(productOrderId) !== productOrderId) {
    throw new Error('상품주문번호를 정확히 입력해 주세요.');
  }
  const rows = db.prepare(`SELECT r.id AS runId, r.mall, r.store, r.created_at AS createdAt,
    json_extract(r.scope_json, '$.sourceDate') AS sourceDate
    FROM invoice_items i JOIN invoice_runs r ON r.id = i.run_id
    WHERE i.product_order_id = ? ORDER BY i.id DESC`).all(productOrderId);
  const latest = new Map();
  for (const row of rows) {
    const scope = JSON.stringify([row.mall, row.store]);
    if (!latest.has(scope)) latest.set(scope, { runId: row.runId, sourceDate: row.sourceDate || sourceDay(row.createdAt), productOrderId });
  }
  return [...latest.values()];
}

export function reviseInvoiceItems(db, id, { changes = [], issueResolutions = [], expectedVersion, validateOnly = false } = {}, onTargets) {
  if (typeof validateOnly !== 'boolean') throw new Error('검토 저장 요청 형식을 확인해 주세요.');
  if (expectedVersion !== undefined && (typeof expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(expectedVersion))) {
    throw new Error('현재 검토 버전을 확인해 주세요.');
  }
  return transaction(db, () => {
    const run = runRecord(db, id);
    const detail = expectedVersion === undefined ? invoiceDetail(db, id) : invoiceView(db, id);
    if (onTargets && Array.isArray(changes) && Array.isArray(issueResolutions)) {
      const ids = new Set(changes.map(change => change?.id)), keys = new Set(issueResolutions.map(resolution => resolution?.key));
      onTargets(detail.items.filter(item => ids.has(item.id) || item.issues.some(key => keys.has(key))).map(item => item.productOrderId));
    }
    if (expectedVersion !== undefined && detail.viewVersion !== expectedVersion) {
      throw Object.assign(new Error('매칭 또는 검토 내용이 바뀌었습니다. 최신 화면을 확인한 뒤 다시 저장해 주세요.'),
        { status: 409, code: 'stale_invoice_version' });
    }
    if (detail.rematchRequired) throw new Error('① 네이버 전체 발송 대상을 확인하도록 매칭 방식이 바뀌었습니다. 같은 ①·③ 파일을 다시 매칭해 주세요.');
    if (!Array.isArray(changes) || !Array.isArray(issueResolutions) || (!changes.length && !issueResolutions.length)) throw new Error('저장할 송장 검토 내용을 확인해 주세요.');
    const issues = detail.issues, seen = new Set(), confirmedAddresses = new Map();
    for (const resolution of issueResolutions) {
      const found = issues.find(warning => warning.key === resolution?.key);
      if (!found || seen.has(found.key) || (resolution.note !== undefined && (typeof resolution.note !== 'string' || resolution.note.length > 1000))) {
        throw new Error('경고 확인 내용의 형식과 중복 여부를 확인해 주세요.');
      }
      if (found.kind === 'registration_recheck') throw new Error('이 경고는 등록 상태를 다시 조회해야 확인할 수 있습니다.');
      if (resolution.addressConfirmed !== undefined) {
        if (resolution.addressConfirmed !== true || !found.addressEvidenceKey) {
          throw new Error('등록 상자와 유효 송장의 수취 정보가 확인되는 배송지만 일치로 저장할 수 있습니다.');
        }
        confirmedAddresses.set(found.key, found.addressEvidenceKey);
      }
      seen.add(found.key); found.resolved = true;
      if (resolution.note !== undefined) found.note = resolution.note.trim();
    }
    const prepared = [], ids = new Set(), saved = invoiceSavedRows(db, run);
    for (const change of changes) {
      const item = detail.items.find(row => row.id === change?.id);
      if (!item || ids.has(item.id) || !['include', 'hold', 'exclude'].includes(change.decision)
        || typeof change.note !== 'string' || change.note.length > 1000) throw new Error('변경할 상품주문과 처리 결정을 확인해 주세요.');
      if (item.superseded) throw Object.assign(new Error('같은 상품주문의 더 새로운 송장 작업이 있습니다. 최신 작업에서 검토해 주세요.'),
        { status: 409, code: 'stale_invoice_version' });
      ids.add(item.id);
      const explicitSelection = change.selectedTrackingNumber !== undefined;
      const trackingNumber = explicitSelection ? idText(change.selectedTrackingNumber)
        : change.trackingNumber === undefined ? item.trackingNumber : idText(change.trackingNumber);
      if ((explicitSelection || trackingNumber !== item.trackingNumber) && item.registeredOrderNeedsReview) {
        throw new Error('송장을 변경하기 전에 네이버 수량과 클레임 상태를 확인해 주세요.');
      }
      if (explicitSelection && (!trackingNumber || (change.trackingNumber !== undefined && idText(change.trackingNumber) !== trackingNumber)
        || !item.physicalShipments.some(parcel => parcel.valid === true && parcel.trackingNumber === trackingNumber))) {
        throw new Error('적용할 유효 송장을 하나 선택해 주세요.');
      }
      if (!explicitSelection && trackingNumber !== item.trackingNumber && (!change.note.trim()
        || !item.physicalShipments.some(parcel => parcel.valid === true && parcel.trackingNumber === trackingNumber))) {
        throw new Error('유효한 후보 송장을 선택하고 변경 사유를 입력해 주세요.');
      }
      const warnings = [...issues, ...detail.issues.filter(warning => !issues.some(saved => saved.key === warning.key))]
        .filter(warning => item.issues.includes(warning.key));
      const record = db.prepare('SELECT expected_json, registration_state FROM invoice_items WHERE id = ?').get(item.id);
      const expected = JSON.parse(record.expected_json);
      if (record.registration_state === 'conflict') expected.registrationRecheck = true;
      const sourceRecheck = (explicitSelection || trackingNumber !== item.trackingNumber)
        && (expected.sourceTrackingNumber && expected.sourceTrackingNumber !== trackingNumber
          || !['PAYED', '발송대기'].includes(compact(expected.status)));
      if (sourceRecheck) expected.registrationRecheck = true;
      if (change.decision === 'include' && sourceRecheck && (trackingNumber !== item.trackingNumber
        || !item.statusFresh || !['pending', 'complete'].includes(item.registrationState))) {
        throw new Error('네이버 원본의 등록 정보와 적용 송장을 등록 상태 조회로 다시 확인해 주세요.');
      }
      const candidate = { ...item, address: item.address, trackingNumber, reprintReferenceEvidence: item.reprintReferenceEvidence };
      if (explicitSelection) {
        const selection = { trackingNumber, note: change.note.trim() || '직원이 적용할 송장을 선택했습니다.',
          checkedAt: expected.trackingSelection?.checkedAt || new Date().toISOString(), binding: selectionBinding(candidate, saved, trackingNumber),
          reviewedIssueKeys: warnings.filter(warning => ['legacy_conflict', 'courier_conflict'].includes(warning.kind)).map(warning => warning.key) };
        if (selection.binding !== expected.trackingSelection?.binding) selection.checkedAt = new Date().toISOString();
        expected.trackingSelection = selection;
      } else if (trackingNumber !== item.trackingNumber) expected.trackingSelection = null;
      candidate.trackingSelection = expected.trackingSelection;
      candidate.reviewedIssueKeys = selectionReviewKeys(candidate, expected.trackingSelection, saved, warnings);
      candidate.reviewedIssueKeys.push(...warnings.filter(warning => (warning.addressConfirmed || confirmedAddresses.has(warning.key))
        && trackingNumber === item.trackingNumber).map(warning => warning.key));
      if (change.decision === 'include' && record.registration_state === 'conflict') {
        throw new Error('네이버 조회와 충돌한 항목은 적용 송장을 저장한 뒤 등록 상태를 다시 조회해 주세요.');
      }
      if (change.decision === 'include' && (!trackingNumber || !item.internalId || warnings.some(warning =>
        warning.kind === 'tracking_review_required' && selectionBindingMatches(candidate, expected.trackingSelection, saved, trackingNumber)
          ? false : warningNeedsItemReview(warning, candidate)))) {
        throw new Error('연결 근거가 불명확하거나 해결하지 않은 경고가 있는 항목은 보류 또는 제외해 주세요.');
      }
      prepared.push({ item, decision: change.decision, note: change.note.trim(), trackingNumber, expected });
    }
    // 주소 경고 때문에 처음부터 보류된 주문만 자동으로 포함합니다.
    for (const item of detail.items.filter(item => item.issues.some(key => confirmedAddresses.has(key)))) {
      if (ids.has(item.id) || item.decision !== 'hold' || item.note || !item.trackingNumber
        || item.registrationState === 'conflict' || db.prepare('SELECT 1 FROM invoice_revisions WHERE item_id = ? LIMIT 1').get(item.id)
        || issues.some(warning => item.issues.includes(warning.key) && !confirmedAddresses.has(warning.key) && warningNeedsItemReview(warning, item))) continue;
      const { expected_json } = db.prepare('SELECT expected_json FROM invoice_items WHERE id = ?').get(item.id);
      prepared.push({ item, decision: 'include', note: '', trackingNumber: item.trackingNumber, expected: JSON.parse(expected_json) });
    }
    for (const warning of issues) {
      const related = detail.items.filter(item => item.issues.includes(warning.key));
      const reviewed = related.map(item => prepared.find(change => change.item.id === item.id) || item);
      if (related.length && reviewed.every(item => item.decision !== 'include')
        && prepared.some(change => related.some(item => item.id === change.item.id) && change.note)) {
        warning.resolved = true;
        warning.note = prepared.find(change => related.some(item => item.id === change.item.id) && change.note).note;
      }
    }
    if (validateOnly) return { valid: true };
    for (const [key, evidence] of confirmedAddresses) saveInvoiceAddressConfirmation(db, evidence, run.id, key);
    if (confirmedAddresses.size) {
      const clearPrecheck = db.prepare(`UPDATE invoice_items SET status_json = json_remove(status_json, '$.exportBasis')
        WHERE id = ? AND registration_state = 'pending'`);
      for (const item of detail.items) if (item.issues.some(key => confirmedAddresses.has(key))) clearPrecheck.run(item.id);
    }
    db.prepare('UPDATE invoice_runs SET issues_json = ? WHERE id = ?').run(JSON.stringify(issues.map(
      ({ reviewRequired, addressConfirmable, addressConfirmed, ...warning }) => warning)), run.id);
    const update = db.prepare(`UPDATE invoice_items SET decision = ?, note = ?, tracking_number = ?, expected_json = ?,
      registration_state = CASE WHEN ? AND registration_state <> 'conflict' THEN 'unchecked' ELSE registration_state END,
      status_checked_at = CASE WHEN ? THEN NULL ELSE status_checked_at END WHERE id = ? AND run_id = ?`);
    const revision = db.prepare('INSERT INTO invoice_revisions (item_id, before_json, after_json) VALUES (?, ?, ?)');
    for (const change of prepared) {
      const before = { decision: change.item.decision, note: change.item.note, trackingNumber: change.item.trackingNumber,
        trackingSelection: change.item.trackingSelection || null };
      const after = { decision: change.decision, note: change.note, trackingNumber: change.trackingNumber,
        trackingSelection: change.expected.trackingSelection || null };
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      const resetStatus = Number(before.trackingNumber !== after.trackingNumber || JSON.stringify(before.trackingSelection) !== JSON.stringify(after.trackingSelection));
      update.run(after.decision, after.note, after.trackingNumber, JSON.stringify(change.expected), resetStatus, resetStatus, change.item.id, run.id);
      revision.run(change.item.id, JSON.stringify(before), JSON.stringify(after));
    }
    return invoiceDetail(db, run.id);
  });
}

function registrationExportBasis(run, record, expected) {
  return hash([run.id, run.carrier_code, record.product_order_id, record.order_id, record.internal_id, record.tracking_number,
    expected.sourceBinding, record.source_rows_json]);
}

function invoiceClaimStatus(remote) {
  const status = normalizeNaverOrderStatus(remote);
  if (status && /^(?:canceled$|cancel_|return_|exchange_)/.test(status.code) && !status.code.endsWith('_rejected')) {
    return { code: status.code, label: status.label };
  }
  return null;
}

function markPendingSubmissions(db, items) {
  const pending = new Set(db.prepare(`SELECT DISTINCT b.value FROM channel_attempts t, json_each(t.unit_json,'$.boxIds') b
    WHERE t.state='pending'`).all().map(row => row.value));
  for (const item of items) if (item.sourceRows.some(s => pending.has(s.dispatchBoxId))) item.apiRegistrationPending = true;
}

export function invoiceRegistrationExportSkip(item, includeRegistered = false) {
  if (item.apiRegistrationPending) return ['channel_pending', '판매채널 전송 결과를 확인한 뒤 엑셀을 만들어 주세요.'];
  if (item.registrationPrecheck === 'conflict' || includeRegistered && item.registrationState === 'conflict') {
    return ['registration_conflict', item.registrationNote || '네이버 등록 상태가 현재 매칭과 다릅니다.'];
  }
  if (includeRegistered && item.registeredOrderNeedsReview) return ['hold', '전체 엑셀에 다시 넣기 전에 네이버 수량과 클레임 상태를 확인해 주세요.'];
  if (includeRegistered || item.registrationPrecheck === 'pending') return null;
  if (item.registrationPrecheck === 'complete') {
    return ['registered', '같은 송장이 네이버에 등록된 상품주문입니다.'];
  }
  if (item.registrationPrecheck === 'failed') {
    return ['registration_check_failed', item.registrationNote || '네이버 등록 상태를 확인하지 못했습니다. 다시 확인해 주세요.'];
  }
  return ['registration_unchecked', '현재 적용 송장의 네이버 등록 상태를 먼저 확인해 주세요.'];
}

export function invoicePendingExportSkip(item, issues) {
  if (item.superseded) return ['superseded', '같은 상품주문의 최신 송장 작업에서 처리해 주세요.'];
  if (!item.channels.includes('naver') || naverNotApplicable(item.orderId)) return ['not_applicable', '네이버 송장 등록 대상이 아닙니다.'];
  if (item.decision === 'exclude') return ['excluded', '송장 작업에서 제외한 상품주문입니다.'];
  const registrationBlock = invoiceRegistrationExportSkip(item);
  if (registrationBlock?.[0] === 'registration_conflict') return registrationBlock;
  if (item.decision !== 'include') return ['hold', '송장 검토에서 보류한 상품주문입니다.'];
  if (!item.trackingNumber || !item.sourceRows.length) return ['blocked', '송장과 저장 주문의 연결을 먼저 확정해 주세요.'];
  const warning = item.issues.map(key => issues.get(key)).find(value => value?.reviewRequired && warningNeedsItemReview(value, item));
  return warning ? ['blocked', warning.message] : registrationBlock;
}

function invoiceExportItems(detail) {
  const issues = new Map(detail.issues.map(warning => [warning.key, warning]));
  return detail.items.filter(item => !invoicePendingExportSkip(item, issues));
}

function invoiceExportError(detail, pending) {
  if (detail.scopeRequired) return '저장 출고 작업을 선택해 송장을 새로 매칭한 뒤 엑셀을 만들어 주세요.';
  if (detail.rematchRequired) return '① 네이버 전체 발송 대상을 확인하도록 매칭 방식이 바뀌었습니다. 같은 ①·③ 파일을 다시 매칭해 주세요.';
  if (pending.length) return null;
  if (detail.items.some(item => item.apiRegistrationPending)) return '판매채널 전송 결과가 미확정입니다. 먼저 재조회해 주세요.';
  if (!detail.items.length) return '로젠 파일에 네이버 등록용으로 연결할 출고 상자가 없습니다. 상자 연결과 판매채널을 확인해 주세요.';
  if (detail.run.targetStatusError) return detail.run.targetStatusError;
  const included = detail.items.filter(item => item.decision === 'include' && item.trackingNumber && item.sourceRows.length);
  if (included.length && included.every(item => item.registrationPrecheck === 'complete')) {
    return '포함 항목의 동일 송장이 이미 등록되어 있습니다.';
  }
  if (included.some(item => item.registrationPrecheck === 'conflict')) return '네이버 등록 상태와 충돌하는 항목을 확인해 주세요.';
  const warning = detail.issues.find(warning => warning.reviewRequired && !warning.resolved);
  if (warning) return '송장 매칭 경고를 확인해 주세요. ' + warning.message;
  if (included.some(item => ['unchecked', 'failed'].includes(item.registrationPrecheck))) return '네이버 등록 상태를 확인한 뒤 엑셀을 만들어 주세요.';
  return '엑셀에 넣을 포함 항목이 없습니다. 송장 매칭과 검토 내역을 확인해 주세요.';
}

export function invoiceWorkbook(items, carrierName) {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ['상품주문번호', '배송방법', '택배사', '송장번호'], ...items.map(item => [item.productOrderId, '택배,등기,소포', carrierName, item.trackingNumber]),
  ]), '발송처리');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

function createInvoiceExport(db, id, { rebuild = false } = {}) {
  const detail = invoiceDetail(db, id);
  markPendingSubmissions(db, detail.items);
  const pending = invoiceExportItems(detail);
  const error = invoiceExportError(detail, pending);
  if (error) throw Object.assign(new Error(error), { status: 400, code: 'invoice_export_not_ready' });
  const buffer = invoiceWorkbook(pending, detail.run.carrierName);
  const suffix = rebuild ? '_현재매칭재생성' : detail.run.savedFileAvailable ? '_미등록' : '';
  const filename = `네이버_발송처리_${detail.run.id}${suffix}.xlsx`;
  if (!detail.run.savedFileAvailable) db.prepare(`UPDATE invoice_runs SET generated_at = COALESCE(generated_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    generated_file = ?, generated_filename = ? WHERE id = ?`).run(buffer, filename, detail.run.id);
  return Object.defineProperty({ buffer, filename, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
    'registrationRows', { value: pending.map(({ productOrderId, trackingNumber }) => ({ productOrderId, trackingNumber })) });
}

export function exportInvoices(db, id) {
  return createInvoiceExport(db, id);
}

export function downloadInvoices(db, id, { rebuild = false } = {}) {
  const run = runRecord(db, id);
  if (!run.generated_at) throw new Error('엑셀을 처음 생성한 뒤 다시 다운로드해 주세요.');
  if (rebuild) return createInvoiceExport(db, id, { rebuild: true });
  if (!run.generated_file?.length) {
    const error = new Error('이전 생성 파일의 원본을 보관하지 않은 내역입니다. 현재 저장된 매칭으로 다시 만들기를 선택해 주세요.');
    error.code = 'saved_file_missing';
    throw error;
  }
  return { buffer: Buffer.from(run.generated_file), filename: run.generated_filename || `네이버_발송처리_${run.id}.xlsx`,
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
}

export function invoiceFileRows(output) {
  if (output.registrationRows) return output.registrationRows;
  try {
    const workbook = XLSX.read(Buffer.from(output.buffer), { type: 'buffer' }), sheet = workbook.Sheets['발송처리'];
    const rows = sheet ? XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true }) : [];
    if (rows[0]?.[0] === '상품주문번호') return rows.slice(1).map(row => ({
      productOrderId: idText(row[0]), trackingNumber: rows[0][3] === '송장번호' ? idText(row[3]) : '',
    })).filter(row => row.productOrderId);
  } catch { /* Return an older archived file even if order references cannot be read. */ }
  return [];
}

export function recordInvoiceDownload(db, runId, rows) {
  const downloadedAt = new Date().toISOString();
  transaction(db, () => {
    const save = db.prepare(`INSERT INTO invoice_registration_downloads
      (mall, store, product_order_id, carrier_code, tracking_number, downloaded_at)
      SELECT COALESCE(?, mall), COALESCE(?, store), ?, COALESCE(?, carrier_code), ?, ? FROM invoice_runs WHERE id = ?
      ON CONFLICT (mall, store, product_order_id, carrier_code, tracking_number)
      DO UPDATE SET downloaded_at = excluded.downloaded_at`);
    for (const { productOrderId, trackingNumber, provider, store, deliveryCompanyCode } of rows) {
      if (trackingNumber) save.run(provider ?? null, store ?? null, productOrderId, deliveryCompanyCode ?? null, trackingNumber, downloadedAt, runId);
    }
  });
}

function outsideRemoteResult(rows, response, productOrderIds) {
  const unknown = { state: 'unknown', reason: '네이버 등록 상태 응답이 불완전합니다. 다시 확인해 주세요.', evidence: [] };
  if (!Array.isArray(response) || response.length !== productOrderIds.length
    || new Set(response.map(item => item?.productOrderId)).size !== productOrderIds.length
    || response.some(item => !productOrderIds.includes(item?.productOrderId)
      || item.orderId !== rows[0].orderId || typeof item.status !== 'string' || !item.status
      || !Number.isSafeInteger(item.remainQuantity) || item.remainQuantity < 0
      || typeof item.trackingNumber !== 'string' || typeof item.deliveryCompanyCode !== 'string')) return unknown;
  const evidence = response.map(item => ({ productOrderId: item.productOrderId, orderId: item.orderId, status: item.status,
    remainQuantity: item.remainQuantity, trackingNumber: item.trackingNumber, deliveryCompanyCode: item.deliveryCompanyCode,
    claimStatus: text(item.claimStatus), isWrongTrackingNumber: item.isWrongTrackingNumber === true }));
  const result = (state, reason) => ({ state, reason, evidence });
  if (response.every(item => ['CANCELED', 'CANCELLED'].includes(item.status) && item.remainQuantity === 0)) return result('canceled', '네이버에서 모든 상품주문의 취소 완료를 확인했습니다.');
  if (response.every(item => item.status === 'RETURNED' && item.remainQuantity === 0)) return result('returned', '네이버에서 모든 상품주문의 반품 완료를 확인했습니다.');
  if (response.some(item => item.isWrongTrackingNumber === true || item.deliveryStatus === 'WRONG_INVOICE'
    || text(item.claimStatus) && !['CANCEL_REJECT', 'RETURN_REJECT', 'EXCHANGE_REJECT'].includes(item.claimStatus))) {
    return result('attention', '송장 오류 또는 취소·반품·교환 상태를 확인해 주세요.');
  }
  if (response.every(item => item.status === 'PAYED' && item.remainQuantity > 0 && !item.trackingNumber)) {
    return result('pending', '주문 누락 가능성있음');
  }
  if (!response.every(item => registeredStatuses.has(item.status) && item.remainQuantity > 0
    && idText(item.trackingNumber) && text(item.deliveryCompanyCode))) return result('attention', '일부 상품의 등록 상태 또는 송장을 확인해 주세요.');
  if (new Set(response.map(item => JSON.stringify([item.deliveryCompanyCode, item.trackingNumber]))).size !== 1) {
    return result('attention', '상품별 등록 송장이 달라 내부 출고와의 관계를 확인해야 합니다.');
  }
  if (response.some(item => typeof item.recipient !== 'string' || !item.recipient || typeof item.phone !== 'string' || !item.phone
    || typeof item.address !== 'string' || !item.address || typeof item.detailAddress !== 'string')) return unknown;
  if (!rows.every(row => response.every(item => compact(item.recipient) === compact(row.recipient)
    && compact(item.address + ' ' + item.detailAddress) === compact(row.address)
    && (phone(item.phone) === phone(row.phone) || phone(item.phone).startsWith('050') || phone(row.phone).startsWith('050'))))) {
    return result('attention', '네이버와 저장 주문의 수취 정보가 달라 출고 연결을 확인해야 합니다.');
  }
  return result('external_registered', '네이버 등록 확인 완료');
}

export async function refreshOutsideInvoiceStatus(db, id, naver, { excludeOrderIds = new Set() } = {}) {
  const run = runRecord(db, id), scope = run.scope_json ? JSON.parse(run.scope_json) : null, saved = legacyRows(db);
  const previous = newerOutsideRows(db, run, saved);
  const candidates = outsideCandidates(scope, saved).filter(row => row.naverApplicable && row.shipmentType !== 'exchange' && !previous.has(row.source.rowId) && !excludeOrderIds.has(row.orderId));
  if (!candidates.length) return invoiceDetail(db, id);
  const started = new Date().toISOString();
  const pending = candidates.map(row => ({ rowId: row.source.rowId, orderId: row.orderId, binding: outsideBinding(row, saved),
    sourceBinding: outsideSourceBinding(row, saved),
    state: 'unknown', reason: '네이버 등록 상태를 확인 중입니다.', productOrderIds: [], trackingNumbers: [], evidence: [], checkedAt: null }));
  const checkId = transaction(db, () => {
    const checkingId = Number(db.prepare('INSERT INTO invoice_checks (run_id, started_at) VALUES (?, ?)').run(run.id, started).lastInsertRowid);
    db.prepare('UPDATE invoice_runs SET scope_json = ? WHERE id = ?').run(JSON.stringify({ ...scope,
      outsideOrders: [...(scope.outsideOrders || []).filter(proof => !candidates.some(row => row.source.rowId === proof.rowId)), ...pending],
      outsideBatchIds: [...new Set([...(scope.outsideBatchIds || []), ...candidates.map(row => row.source.batchId)])], outsideCheckId: checkingId, outsideCheckedAt: null }), run.id);
    return checkingId;
  });
  const byOrder = new Map();
  for (const row of candidates) {
    if (!byOrder.has(row.orderId)) byOrder.set(row.orderId, []);
    byOrder.get(row.orderId).push(row);
  }
  const results = [];
  for (const [orderId, rows] of byOrder) {
    let result = { state: 'unknown', reason: '네이버 등록 상태를 조회하지 못했습니다. 다시 확인해 주세요.', evidence: [] }, productOrderIds = [];
    try {
      if (typeof naver?.getProductOrderIds === 'function' && typeof naver?.queryProductOrders === 'function') {
        const ids = await naver.getProductOrderIds(orderId);
        if (Array.isArray(ids) && ids.length && ids.length <= 10000 && new Set(ids).size === ids.length
          && ids.every(value => typeof value === 'string' && idText(value) && value === idText(value))) {
          productOrderIds = ids;
          result = outsideRemoteResult(rows, await naver.queryProductOrders(ids), ids);
        }
      }
    } catch { /* 인증·응답 오류는 이번 파일의 정상 매칭·엑셀 생성을 막지 않습니다. */ }
    for (const row of rows) {
      let rowResult = result;
      if (result.state === 'external_registered') {
        const sourceConflict = !row.internalId || conflictingLegacy(saved, row.internalId);
        // 주문 전체의 등록 증거를 다른 내부 출고나 수취 정보에 잘못 적용하지 않습니다.
        if (sourceConflict) rowResult = { ...result, state: 'attention', reason: '저장 출고번호의 주문 연결 근거를 확인해 주세요.' };
      }
      results.push({ ...pending.find(item => item.rowId === row.source.rowId), ...rowResult, productOrderIds,
        trackingNumbers: rowResult.state === 'external_registered' ? [...new Set(result.evidence.map(item => item.trackingNumber))] : [] });
    }
  }
  const finished = new Date().toISOString(), latestRun = runRecord(db, id), latestScope = JSON.parse(latestRun.scope_json), current = legacyRows(db);
  const superseded = newerOutsideRows(db, run, current);
  const currentCandidates = outsideCandidates(latestScope, current).filter(row => row.naverApplicable && row.shipmentType !== 'exchange' && !superseded.has(row.source.rowId) && !excludeOrderIds.has(row.orderId));
  const checked = results.map(result => {
    const row = currentCandidates.find(row => row.source.rowId === result.rowId);
    const stale = latestScope.outsideCheckId !== checkId || !row || superseded.has(result.rowId) || result.sourceBinding !== outsideSourceBinding(row, current);
    return stale ? { ...result, state: 'unknown', reason: '조회 중 주문 근거가 바뀌었습니다. 다시 확인해 주세요.',
      evidence: [], productOrderIds: [], trackingNumbers: [], checkedAt: null } : { ...result, checkedAt: finished };
  });
  const stale = checked.some(result => !result.checkedAt) || currentCandidates.some(row => !checked.some(result => result.rowId === row.source.rowId));
  transaction(db, () => {
    if (latestScope.outsideCheckId === checkId) db.prepare('UPDATE invoice_runs SET scope_json = ? WHERE id = ?').run(JSON.stringify({ ...latestScope,
      outsideOrders: [...(latestScope.outsideOrders || []).filter(proof => !pending.some(result => result.rowId === proof.rowId)), ...checked],
      outsideBatchIds: [...new Set([...(latestScope.outsideBatchIds || []), ...currentCandidates.map(row => row.source.batchId)])], outsideCheckedAt: stale ? null : finished }), id);
    db.prepare('UPDATE invoice_checks SET status = ?, finished_at = ?, results_json = ?, error = ? WHERE id = ?')
      .run(stale || checked.some(result => result.state === 'unknown') ? 'failed' : 'succeeded', finished,
        JSON.stringify(checked.map(({ binding, ...result }) => ({ ...result, kind: 'outside_naver' }))),
        stale ? '조회 중 주문 근거가 바뀌었습니다.' : checked.some(result => result.state === 'unknown') ? '일부 주문의 등록 여부를 확인하지 못했습니다.' : null, checkId);
  });
  return invoiceDetail(db, id);
}

const dispatchCheckError = (message, code, status = 409) => Object.assign(new Error(message), { status, code });

export function pendingNaverAddressReviewBoxIds(db) {
  return db.prepare(`SELECT DISTINCT b.id FROM invoice_items i
    JOIN invoice_runs r ON r.id = i.run_id AND r.mall = 'naver'
    JOIN json_each(i.source_rows_json) s
    JOIN active_dispatch_boxes b ON b.id = json_extract(s.value, '$.dispatchBoxId')
    LEFT JOIN order_dispatch_completions c ON c.dispatch_box_id = b.id
    WHERE c.completed_at IS NULL AND i.tracking_number <> ''
      AND (i.decision = 'include' OR i.decision = 'hold' AND i.note = ''
        AND NOT EXISTS(SELECT 1 FROM invoice_revisions x WHERE x.item_id = i.id))
      AND NOT EXISTS(SELECT 1 FROM invoice_items newest JOIN invoice_runs newest_run ON newest_run.id = newest.run_id
        WHERE newest.product_order_id = i.product_order_id AND newest.id > i.id
          AND newest_run.mall = r.mall AND newest_run.store = r.store)
      AND EXISTS(SELECT 1 FROM json_each(r.issues_json) w
        WHERE json_extract(w.value, '$.kind') = 'box_recipient_mismatch'
          AND json_extract(w.value, '$.productOrderId') = i.product_order_id)
    ORDER BY b.id`).all().map(row => row.id);
}

function hasOnlyAutomaticAddressHold(db, item, warnings) {
  if (item.decision !== 'hold' || item.note || !item.blockingIssueKeys.length
    || !item.blockingIssueKeys.every(key => warnings.get(key)?.kind === 'box_recipient_mismatch')
    || item.issues.some(key => warnings.get(key)?.kind !== 'box_recipient_mismatch' && warningNeedsItemReview(warnings.get(key), item))) {
    return false;
  }
  return !db.prepare('SELECT 1 FROM invoice_revisions WHERE item_id = ? LIMIT 1').get(item.id);
}

export function findNaverDispatchRun(db, boxId) {
  if (!Number.isSafeInteger(boxId) || boxId < 1) throw dispatchCheckError('조회할 출고 상자를 확인해 주세요.', 'invalid_dispatch_box', 400);
  const rows = dispatchInvoiceRows(db, [boxId], 'default');
  if (!rows.length) throw dispatchCheckError('출고 상자를 찾을 수 없습니다.', 'dispatch_box_not_found', 404);
  const stores = new Set(rows.map(row => row.store));
  if (stores.size !== 1 || rows.some(row => !row.supported || !row.naverApplicable || row.shipmentType === 'exchange' || row.directExchange)) {
    throw dispatchCheckError('네이버 상품주문으로 구성된 상자를 선택해 주세요.', 'dispatch_naver_box_required');
  }
  const records = db.prepare(`SELECT i.run_id, i.product_order_id, i.source_rows_json FROM invoice_items i
    JOIN invoice_runs r ON r.id = i.run_id WHERE r.mall = 'naver' AND (r.store = ? OR r.store = 'default')
      AND i.product_order_id IN (SELECT value FROM json_each(?)) ORDER BY i.id DESC`)
    .all(rows[0].store, JSON.stringify(rows.map(row => row.productOrderId)));
  const latest = new Map(records.toReversed().map(record => [record.product_order_id, record]));
  const matches = rows.map(row => latest.get(row.productOrderId));
  if (matches.some((record, index) => !record || !JSON.parse(record.source_rows_json)
    .some(source => source.dispatchBoxId === boxId && source.rowId === rows[index].source.rowId))
    || new Set(matches.map(record => record.run_id)).size !== 1) {
    throw dispatchCheckError('이 상자의 네이버 상품주문과 송장을 송장 처리 화면에서 먼저 연결해 주세요.', 'dispatch_naver_source_required');
  }
  return matches[0].run_id;
}

export function naverDispatchRecheckCandidateIds(db, from = null, to = null) {
  // CROSS JOIN으로 대표 송장을 먼저 읽어 (택배사, 송장번호) 인덱스 두 열을 모두 사용한다.
  return db.prepare(`SELECT b.id FROM active_dispatch_boxes b JOIN order_dispatch_completions c ON c.dispatch_box_id=b.id
    WHERE c.source='naver' AND c.completed_at IS NOT NULL
      AND (? IS NULL OR (b.registered_at >= ? AND b.registered_at < ?))
      AND (EXISTS (SELECT 1 FROM invoice_runs r JOIN json_each(r.scope_json, '$.dispatchBoxIds') scope
        WHERE scope.value=b.id AND (r.id > json_extract(c.naver_proof_json, '$.runId')
          OR c.naver_proof_json IS NULL AND r.created_at > c.completed_at))
        OR EXISTS (SELECT 1 FROM json_each(c.naver_proof_json, '$.products') p
          JOIN invoice_items i ON i.product_order_id=json_extract(p.value, '$.productOrderId')
          WHERE i.run_id > json_extract(c.naver_proof_json, '$.runId')
            OR i.run_id=json_extract(c.naver_proof_json, '$.runId')
              AND i.tracking_number IS NOT json_extract(p.value, '$.representative'))
        OR EXISTS (SELECT 1 FROM json_each(c.naver_proof_json, '$.products') p
          CROSS JOIN invoice_carrier_label_claims claim ON claim.tracking_number=json_extract(p.value, '$.representative')
          WHERE claim.carrier_code=json_extract(c.naver_proof_json, '$.carrierCode')
            AND claim.internal_ref<>json_extract(p.value, '$.representativeRef')))`).all(from, from, to).map(row => row.id);
}

function naverBoxEvidence(db, detail, ids, allowedHeldBoxIds = new Set(), auxiliary = false) {
  const relatedIds = [...new Set([...ids, ...detail.items.filter(item => item.sourceRows.some(row => ids.includes(row.dispatchBoxId)))
    .filter(item => item.trackingSelection?.mode === 'split')
    .flatMap(item => item.sourceRows.map(row => row.dispatchBoxId).filter(Boolean))])];
  const rows = dispatchInvoiceRows(db, relatedIds, detail.run.store);
  const linked = dispatchBoxTracking(db, relatedIds);
  const addressReviewIds = ids.filter(id => !linked.get(id)?.number);
  const addressTracking = addressReviewIds.length
    ? dispatchBoxTracking(db, addressReviewIds, { forNaverRegistration: true }) : new Map();
  const warnings = new Map(detail.issues.map(warning => [warning.key, warning]));
  const itemsByProduct = new Map(detail.items.filter(item => !item.superseded).map(item => [item.productOrderId, item]));
  const identityCount = db.prepare("SELECT count(*) AS count FROM order_intake_items WHERE provider = 'naver' AND product_order_id = ?");
  return id => {
    const ownRows = rows.filter(row => row.source.dispatchBoxId === id);
    const directTracking = linked.get(id);
    const tracking = directTracking?.number ? directTracking : addressTracking.get(id);
    if (!tracking?.number || tracking.carrierName !== detail.run.carrierName) {
      throw dispatchCheckError('이 상자의 유효 송장을 송장 처리 화면에서 확인해 주세요.', 'dispatch_naver_tracking_required');
    }
    const items = ownRows.map(row => {
      const item = itemsByProduct.get(row.productOrderId);
      const parcel = item && effectiveBoxParcel(item, row.internalId, tracking.number);
      if (!item || !row.supported || row.shipmentType === 'exchange' || row.directExchange || row.collectedBlocked
        || row.blocked && !allowedHeldBoxIds.has(id)
        || detail.run.store === 'default' && identityCount.get(row.productOrderId).count !== 1
        || !item.sourceRows.some(source => source.rowId === row.source.rowId)
        || !parcel || !(directTracking?.number ? parcelMatchesBox(db, parcel, row) : hasOnlyAutomaticAddressHold(db, item, warnings))) {
        throw dispatchCheckError('이 상자의 최신 주문과 송장 연결을 송장 처리 화면에서 확인해 주세요.', 'dispatch_naver_source_required');
      }
      return item;
    });
    const matchesAnotherBox = item => {
      if (!directTracking?.number || item.trackingSelection?.mode !== 'split') return false;
      const allocations = rows.filter(row => item.sourceRows.some(source => source.rowId === row.source.rowId));
      return completeSplitBoxDestinations(item, allocations) && allocations.every(row => {
        const label = linked.get(row.source.dispatchBoxId);
        return !row.blocked && !row.collectedBlocked && label?.carrierName === detail.run.carrierName
          && item.physicalShipments.some(parcel => parcel.trackingNumber === label.number && parcel.internalId === row.internalId
            && parcelMatchesBox(db, parcel, row));
      }) && allocations.some(row => row.source.dispatchBoxId !== id && linked.get(row.source.dispatchBoxId)?.number === item.trackingNumber);
    };
    if (auxiliary === items.some(item => item.trackingNumber === tracking.number)
      || items.some(item => item.trackingNumber !== tracking.number && !matchesAnotherBox(item))) {
      throw dispatchCheckError('이 상자의 송장을 대표로 쓰는 네이버 상품주문과 각 분리 상자의 연결을 확인해 주세요.', 'dispatch_naver_nonrepresentative');
    }
    const products = ownRows.map((row, index) => ({
      productOrderId: row.productOrderId, quantity: row.quantity, representative: items[index].trackingNumber,
      representativeRef: items[index].internalId,
    })).sort((a, b) => a.productOrderId.localeCompare(b.productOrderId));
    return { items, products, trackingNumber: tracking.number };
  };
}

export function naverAuxiliaryEvidence(db, detail, id) {
  const proof = naverBoxEvidence(db, detail, [id], new Set(), true)(id);
  if (!proof.items.length || !proof.items.every(item => item.registrationPrecheck === 'complete' &&
    item.decision === 'include' && !item.blockingIssueKeys.length && !item.naverRegistration.outboundReturn &&
    item.trackingSelection?.mode === 'split' && !item.registeredOrderNeedsReview)) return null;
  return proof;
}

// 한 상자에서 취소가 확정된 상품과 같은 실물 송장이 등록된 상품만 함께 처리한다.
// 전량 취소와 동일 송장 등록이 각각 확인된 쿠팡 단일 상자만 기존 확인 절차에 올린다.
function coupangPartialReview(db, boxId, rows, accounts) {
  if (!accounts.some(a => a.provider === 'coupang')) return null;
  const runId = db.prepare(`SELECT max(r.id) AS id FROM invoice_runs r, json_each(r.scope_json,'$.dispatchBoxIds') b
    WHERE b.value=?`).get(boxId).id;
  if (!runId) return null;
  const units = channelUnits(db, runId, accounts).filter(u => u.boxIds.includes(boxId));
  if (units.length !== rows.length || new Set(units.map(u => u.accountId)).size !== 1) return null;
  const checks = [], items = [], canceledProductOrderIds = [];
  for (const row of rows) {
    const unit = units.find(u => u.itemId === row.orderItemId);
    const canceled = row.state === 'canceled';
    if (!unit || unit.boxIds.length !== 1 || !unit.trackingNumber || unit.physical[0] !== unit.trackingNumber ||
        unit.state !== (canceled ? 'cancelled' : 'registered') || (!canceled && unit.quantity !== row.quantity)) return null;
    const { name, quantity, productOrderId } = row;
    items.push({ name, quantity, productOrderId, canceled });
    if (canceled) canceledProductOrderIds.push(productOrderId);
    else checks.push({ productOrderId, basis: unit.basis });
  }
  const proof = { provider: 'coupang', runId, trackingNumber: units[0].trackingNumber, canceledProductOrderIds, checks };
  return { review: { items, key: hash([boxId, proof, units.map(u => u.basis)]) }, proof };
}

export function partialCancellationReview(db, boxId, accounts = []) {
  const rows = db.prepare(`SELECT i.provider,i.product_order_id AS productOrderId, i.name, i.quantity, i.order_item_id AS orderItemId,
      x.dispatch_state AS state, x.unverified, h.code, h.remain_quantity AS remaining, s.history_id AS historyId
    FROM active_dispatch_items i
    LEFT JOIN order_dispatch_cancellations x ON x.dispatch_box_id=i.dispatch_box_id AND x.order_item_id=i.order_item_id
    LEFT JOIN order_channel_status_current s ON s.order_item_id=i.order_item_id
    LEFT JOIN order_channel_status_history h ON h.id=s.history_id
    WHERE i.dispatch_box_id=? ORDER BY i.order_item_id`).all(boxId);
  const canceled = rows.filter(row => row.state === 'canceled');
  if (!canceled.length || canceled.length === rows.length || rows.some(row => row.unverified || row.state === 'hold')) return null;
  if (rows.every(row => row.provider === 'coupang')) {
    const blocked = db.prepare(`SELECT 1 FROM active_dispatch_items d JOIN order_intake_items o ON d.order_item_id=o.id
      LEFT JOIN order_dispatch_completions c ON c.dispatch_box_id=d.dispatch_box_id
      WHERE d.dispatch_box_id=? AND (c.completed_at IS NOT NULL OR d.shipment_type='exchange' OR
        o.manual_canceled OR o.dispatch_hold OR o.is_deleted OR EXISTS (
          SELECT 1 FROM active_dispatch_items other WHERE other.order_item_id=d.order_item_id AND other.dispatch_box_id<>d.dispatch_box_id))`).get(boxId);
    return blocked ? null : coupangPartialReview(db, boxId, rows, accounts);
  }
  if (rows.some(row => row.state === 'canceled' ? row.code !== 'canceled' || row.remaining !== 0
    : !['delivering', 'delivered', 'purchase_decided'].includes(row.code))) return null;
  const box = getDispatchCompletion(db, [boxId]).get(boxId);
  if (!box?.naverOnly || box.completedAt) return null;
  try {
    const runId = findNaverDispatchRun(db, boxId);
    const detail = invoiceDetail(db, runId);
    const evidence = naverBoxEvidence(db, detail, [boxId], new Set([boxId]))(boxId);
    const warnings = new Map(detail.issues.map(issue => [issue.key, issue.kind]));
    const checks = [];
    for (const row of rows) {
      const item = evidence.items.find(item => item.productOrderId === row.productOrderId);
      if (!item || item.trackingNumber !== evidence.trackingNumber || item.sourceRows.some(source => source.dispatchBoxId !== boxId)) return null;
      if (row.state === 'canceled') continue;
      if (item.registrationPrecheck !== 'complete' || item.registeredOrderNeedsReview || item.naverRegistration.outboundReturn
        || item.decision !== 'include' || item.blockingIssueKeys.some(key => warnings.get(key) !== 'dispatch_on_hold')
        || row.remaining != null && row.remaining !== row.quantity) return null;
      checks.push({ productOrderId: row.productOrderId, checkedAt: item.checkedAt });
    }
    const proof = { runId, carrierCode: detail.run.carrierCode, trackingNumber: evidence.trackingNumber, products: evidence.products,
      canceledProductOrderIds: canceled.map(row => row.productOrderId), checks };
    const items = rows.map(({ productOrderId, name, quantity, state }) => ({ productOrderId, name, quantity, canceled: state === 'canceled' }));
    const review = { items, key: hash([boxId, proof, rows.map(row => row.historyId)]) };
    return { review, proof };
  } catch (error) {
    if (error.code?.startsWith('dispatch_naver_')) return null;
    throw error;
  }
}

export function completePartialCancellation(db, boxId, input, operator, accounts) {
  if (!Number.isSafeInteger(boxId) || boxId < 1 || input?.confirmed !== true || !input.reviewKey) {
    throw dispatchCheckError('합배송 상자와 취소 상품을 확인해 주세요.', 'partial_confirmation_required', 400);
  }
  return transaction(db, () => {
    const current = partialCancellationReview(db, boxId, accounts);
    if (!current || input.reviewKey !== current.review.key) {
      throw dispatchCheckError('상자 또는 상품별 등록 상태가 변경되었습니다. 출고보드를 새로고침해 주세요.', 'partial_confirmation_stale');
    }
    const completedAt = new Date().toISOString();
    const proof = { ...current.proof, operator };
    const coupang = proof.provider === 'coupang';
    db.prepare(`INSERT INTO order_dispatch_completions (dispatch_box_id, tracking_started_at, completed_at, source, reason, naver_proof_json)
      VALUES (?, ?, ?, ?, '합배송 일부 취소 · 담당자 출고 확인', ?)
      ON CONFLICT(dispatch_box_id) DO UPDATE SET completed_at=excluded.completed_at, source=excluded.source,
        reason=excluded.reason, naver_proof_json=excluded.naver_proof_json`)
      .run(boxId, completedAt, completedAt, coupang ? 'channel' : 'naver', coupang ? null : JSON.stringify(proof));
    if (coupang) db.prepare(`INSERT OR REPLACE INTO channel_box_proofs (box_id,run_id,tracking_number,checked_at,partial_json)
      VALUES (?,?,?,?,?)`).run(boxId, proof.runId, proof.trackingNumber, completedAt, JSON.stringify(proof));
    const cleared = db.prepare(`UPDATE invoice_unpacked_history SET cleared_at=?, clear_source='manual'
      WHERE box_id=? AND cleared_at IS NULL`).run(completedAt, boxId);
    return { boxId, completed: true, completedAt, runId: proof.runId, clearedUnpacked: Boolean(cleared.changes),
      canceledProductOrderIds: proof.canceledProductOrderIds, shippedProductOrderIds: proof.checks.map(row => row.productOrderId) };
  });
}

function dispatchCheckItems(db, detail, boxId) {
  const box = getDispatchCompletion(db, [boxId]).get(boxId);
  if (!box?.canCheckReturn && (!box?.canComplete && !box?.completedAt || box?.blocked)) {
    throw dispatchCheckError('취소 또는 보류된 출고 상자입니다.', 'dispatch_naver_box_blocked');
  }
  return naverBoxEvidence(db, detail, [boxId], new Set(box.canCheckReturn ? [boxId] : []))(boxId);
}

export async function checkNaverDispatchBox(db, boxId, naver, runId, { onCheckStarted } = {}) {
  if (findNaverDispatchRun(db, boxId) !== runId) {
    throw dispatchCheckError('송장 작업이 변경되었습니다. 출고 확인을 다시 눌러 주세요.', 'dispatch_naver_source_changed');
  }
  const detail = await refreshInvoiceStatus(db, runId, naver, { boxId, onCheckStarted });
  const box = getDispatchCompletion(db, [boxId]).get(boxId);
  const completed = Boolean(box?.completedAt)
    && !dispatchBoxTracking(db, [boxId], { forNaverRegistration: true }).get(boxId)?.registrationRecheck;
  const result = describeDispatchRegistration(boxId, detail, completed);
  if (!completed && box?.blocked && !box.canCheckReturn) {
    const state = dispatchCancellationStates(db, null, null, { includeBoxIds: [boxId] }).boxes.get(boxId);
    if (state && state.dispatchState !== 'ready') return { ...result, dispatchState: state.dispatchState, reason: state.dispatchReason };
  }
  return result;
}

function describeDispatchRegistration(boxId, detail, completed) {
  const items = detail.items.filter(item => !item.superseded && item.sourceRows.some(source => source.dispatchBoxId === boxId));
  const result = { boxId, runId: detail.run.id, productOrderIds: items.map(item => item.productOrderId), completed };
  if (completed) return { ...result, status: 'complete', reason: '상품주문별 네이버 대표 송장이 일치해 출고 확인했습니다.' };
  if (!items.length || items.some(item => !item.statusFresh || item.registrationProblems.includes('status_unverified'))) {
    return { ...result, status: 'failed', reason: '일부 상품주문의 네이버 등록 상태를 확인하지 못했습니다.' };
  }
  const conflict = items.find(item => item.registrationState === 'conflict');
  if (conflict) return { ...result, status: 'conflict',
    reason: conflict.registrationNote || '네이버 등록 송장이나 주문 상태가 일치하지 않습니다.' };
  if (items.every(item => item.registrationState === 'complete')) return { ...result, status: 'conflict',
    reason: '송장은 일치하지만 출고 완료 전에 보류 상태와 송장 검토 내용을 확인해 주세요.' };
  return { ...result, status: 'pending', reason: '네이버에서 같은 송장의 등록을 아직 확인할 수 없습니다.' };
}

function reconcileDispatchRegistration(db, detail, checkedItems, checkedAt, onlyBoxId, checkId) {
  if (detail.run.mall !== 'naver') return;
  const { issues } = detail;
  const warnings = new Map(issues.map(warning => [warning.key, warning]));
  const proofs = new Set(), confirmed = new Set();
  for (const item of checkedItems) {
    if (item.checkedAt !== checkedAt || !item.statusFresh || !['complete', 'pending'].includes(item.registrationState)) continue;
    const complete = item.registrationState === 'complete' && item.naverRegistration?.matches === true;
    const returnHoldOnly = complete && item.dispatchBoxes.some(box => box.canCheckReturn)
      && item.dispatchBoxes.every(box => !box.blocked || box.canCheckReturn)
      && item.blockingIssueKeys.every(key => warnings.get(key)?.kind === 'dispatch_on_hold');
    if (item.decision !== 'include' || item.blockingIssueKeys.length && !returnHoldOnly) {
      // 네이버가 직접 확인한 동일 송장만, 내부 주소 경고를 보존한 채 상자 완료에 사용합니다.
      if (!complete || !hasOnlyAutomaticAddressHold(db, item, warnings)) continue;
    }
    proofs.add(item.id);
    if (complete) confirmed.add(item.id);
  }
  const candidates = checkedItems.filter(item => proofs.has(item.id)).flatMap(item => item.dispatchBoxes)
    .filter(box => (box.canCheckReturn || !box.blocked && (box.canComplete || box.source === 'naver'))
      && (onlyBoxId === undefined || box.id === onlyBoxId));
  const boxIds = [...new Set(candidates.map(box => box.id))];
  if (!boxIds.length) return;

  const returnChecks = new Set(candidates.filter(box => box.canCheckReturn).map(box => box.id));
  const evidence = naverBoxEvidence(db, detail, boxIds, returnChecks);
  const start = db.prepare('INSERT OR IGNORE INTO order_dispatch_completions (dispatch_box_id, tracking_started_at) VALUES (?,?)');
  const save = db.prepare(`INSERT INTO order_dispatch_completions (dispatch_box_id, tracking_started_at, completed_at, source, reason, naver_proof_json)
    VALUES (?,?,?,'naver',?,?) ON CONFLICT(dispatch_box_id) DO UPDATE SET
      completed_at=coalesce(order_dispatch_completions.completed_at, excluded.completed_at), source='naver',
      reason=coalesce(order_dispatch_completions.reason, excluded.reason), naver_proof_json=excluded.naver_proof_json
    WHERE order_dispatch_completions.source IS NULL OR order_dispatch_completions.source='naver'`);
  const heldProducts = db.prepare(`SELECT d.product_order_id FROM order_dispatch_cancellations x
    JOIN active_dispatch_items d ON d.dispatch_box_id = x.dispatch_box_id AND d.order_item_id = x.order_item_id
    WHERE x.dispatch_box_id = ? AND x.dispatch_state = 'hold'`);
  const release = db.prepare(`UPDATE order_dispatch_cancellations SET dispatch_state = 'ready', reason = '', unverified = 0,
    checked_at = ?, query_started_at = ? WHERE dispatch_box_id = ? AND dispatch_state = 'hold'`);
  for (const id of boxIds) {
    let proof;
    try { proof = evidence(id); }
    catch (error) {
      if (!error.code?.startsWith('dispatch_naver_')) throw error;
      continue;
    }
    if (!proof.items.every(item => proofs.has(item.id))) continue;
    if (!proof.items.every(item => confirmed.has(item.id))) {
      start.run(id, checkedAt);
      continue;
    }
    const { trackingNumber, products } = proof;
    const returnedProductOrderIds = proof.items.filter(item => item.naverRegistration.outboundReturn).map(item => item.productOrderId);
    if (returnChecks.has(id) && heldProducts.all(id).some(row => !returnedProductOrderIds.includes(row.product_order_id))) continue;
    const saved = save.run(id, checkedAt, checkedAt, '네이버 대표 송장 일치', JSON.stringify({ carrierCode: detail.run.carrierCode,
      runId: detail.run.id, checkId, checkedAt, trackingNumber, products, ...(returnedProductOrderIds.length ? { returnedProductOrderIds } : {}) }));
    if (returnChecks.has(id) && saved.changes) release.run(checkedAt, checkedAt, id);
  }
}

export async function refreshInvoiceStatus(db, id, naver, { boxId, onlyItemIds, onCheckStarted, allowPartial = false } = {}) {
  const run = runRecord(db, id), detail = invoiceDetail(db, id);
  if (detail.rematchRequired) throw new Error('① 네이버 전체 발송 대상을 확인하도록 매칭 방식이 바뀌었습니다. 같은 ①·③ 파일을 다시 매칭해 주세요.');
  if (detail.scopeRequired) throw new Error('저장 출고 작업을 선택해 송장을 새로 매칭한 뒤 등록 상태를 조회해 주세요.');
  const scoped = boxId !== undefined;
  const fromCollection = detail.run.targetSource === collectedTargets;
  const allowMissing = !scoped && (fromCollection || allowPartial);
  const expectedBox = scoped ? dispatchCheckItems(db, detail, boxId) : null;
  const selected = scoped ? new Set(expectedBox.items.map(item => item.id)) : onlyItemIds ? new Set(onlyItemIds) : null;
  const records = db.prepare('SELECT * FROM invoice_items WHERE run_id = ? ORDER BY id').all(run.id).filter(record => {
    const item = detail.items.find(item => item.id === record.id);
    return (!selected || selected.has(record.id)) && item.channels.includes('naver') && !naverNotApplicable(record.order_id) && !item.superseded
      && !detail.issues.some(warning => ['source_changed', 'exchange_source'].includes(warning.kind) && item.issues.includes(warning.key));
  });
  if (selected && records.length !== selected.size) {
    throw dispatchCheckError('이 상자의 최신 주문과 송장 연결을 송장 처리 화면에서 확인해 주세요.', 'dispatch_naver_source_required');
  }
  if (!records.length) throw new Error('등록 상태를 조회할 현재 유효한 네이버 상품주문이 없습니다.');
  const productOrderIds = records.map(record => record.product_order_id);
  const checkResults = results => JSON.stringify(scoped ? { kind: 'dispatch_naver_box', boxId, productOrderIds, results } : results);
  const started = new Date().toISOString();
  const checkId = transaction(db, () => {
    if (!scoped) db.prepare('UPDATE invoice_runs SET status_checked_at = NULL WHERE id = ?').run(run.id);
    const clear = db.prepare(`UPDATE invoice_items SET expected_json = CASE WHEN registration_state = 'conflict' THEN json_set(expected_json, '$.registrationRecheck', 1) ELSE expected_json END,
      status_json = CASE WHEN status_json IS NOT NULL AND status_checked_at IS NOT NULL THEN json_set(status_json, '$.checkedAt', status_checked_at) ELSE status_json END,
      registration_state = CASE WHEN registration_state = 'conflict' THEN 'conflict' ELSE 'unchecked' END, status_checked_at = NULL WHERE id = ? AND run_id = ?`);
    for (const record of records) clear.run(record.id, run.id);
    return Number(db.prepare('INSERT INTO invoice_checks (run_id, started_at, results_json) VALUES (?, ?, ?)')
      .run(run.id, started, scoped ? checkResults([]) : null).lastInsertRowid);
  });
  try {
    onCheckStarted?.(checkId);
    if (!naver || typeof naver.queryProductOrders !== 'function') throw new InvoiceStatusError('등록 상태 조회를 사용할 수 없습니다.');
    const response = allowMissing ? await naver.queryProductOrders(productOrderIds, { allowMissing })
      : await naver.queryProductOrders(productOrderIds);
    if (!Array.isArray(response) || (!allowMissing && response.length !== records.length)) {
      throw new InvoiceStatusError('등록 상태 응답에 누락·중복 상품주문이 있습니다.');
    }
    const byProductId = new Map(response.map(row => [row?.productOrderId, row]));
    if (byProductId.size !== response.length || [...byProductId.keys()].some(id => !productOrderIds.includes(id))) {
      throw new InvoiceStatusError('등록 상태 응답에 누락·중복 상품주문이 있습니다.');
    }
    const latest = invoiceDetail(db, run.id);
    const outdated = records.some(record => {
      const item = latest.items.find(item => item.id === record.id);
      const before = detail.items.find(row => row.id === record.id);
      return !item || item.superseded || latest.issues.some(warning => ['source_changed', 'exchange_source'].includes(warning.kind) && item.issues.includes(warning.key))
        || item.trackingNumber !== before.trackingNumber || item.internalId !== before.internalId
        || hash(item.sourceRows) !== hash(before.sourceRows);
    });
    if (outdated) throw new InvoiceStatusError('조회 중 매칭 근거나 대표 송장이 바뀌었습니다. 최신 작업에서 다시 조회해 주세요.');
    const knownOrders = new Map(records.map(record => [record.product_order_id, record.order_id]));
    const result = records.map(record => {
      const remote = byProductId.get(record.product_order_id), expected = JSON.parse(record.expected_json);
      const sameOrder = remote?.orderId === record.order_id;
      const knownClaim = sameOrder && invoiceClaimStatus(remote);
      const observed = remote && { productOrderId: record.product_order_id, status: remote.status,
        trackingNumber: text(remote.trackingNumber), deliveryCompanyCode: text(remote.deliveryCompanyCode),
        remainQuantity: remote.remainQuantity, claimStatus: text(remote.claimStatus), claimType: text(remote.claimType) };
      const sameTracking = sameOrder && Boolean(record.tracking_number) && remote.trackingNumber === record.tracking_number
        && remote.deliveryCompanyCode === run.carrier_code;
      const returnClaim = isNaverReturn(knownClaim?.code);
      const returnCollection = text(remote?.deliveryMethod).startsWith('RETURN_') || returnClaim
        && ['COLLECT_REQUEST', 'COLLECT_WAIT', 'COLLECT_CARGO_FAIL', 'COLLECT_CARGO_CANCEL'].includes(remote.deliveryStatus);
      if (sameTracking && !remote.isWrongTrackingNumber && remote.deliveryStatus !== 'WRONG_INVOICE' && !returnCollection) {
        const shipped = registeredStatuses.has(remote.status);
        const sentAt = Date.parse(remote.sentAt);
        const completedReturn = remote.status === 'RETURNED' && remote.remainQuantity === 0
          && remote.claimRequestQuantity === expected.quantity && Number.isFinite(sentAt)
          && (!remote.claimChangedAt || sentAt <= Date.parse(remote.claimChangedAt));
        const outboundReturn = returnClaim && (shipped || completedReturn)
          && JSON.parse(record.source_rows_json).some(source => source.dispatchBoxId);
        if (shipped || outboundReturn) return { id: record.id, ...observed, state: 'complete', problems: [],
          ...(outboundReturn ? { outboundReturn: true, note: '원출고 송장 일치 · 네이버 반품 이력 확인' } : {}) };
      }
      if (typeof remote?.orderId !== 'string' || !remote.orderId || typeof remote.status !== 'string' || !remote.status
        || !Number.isSafeInteger(remote.remainQuantity) || remote.remainQuantity < 0 || typeof remote.recipient !== 'string' || !remote.recipient
        || typeof remote.phone !== 'string' || !remote.phone || typeof remote.address !== 'string' || !remote.address
        || typeof remote.detailAddress !== 'string' || typeof remote.deliveryCompanyCode !== 'string'
        || typeof remote.trackingNumber !== 'string') {
        if (knownClaim) {
          return { id: record.id, ...observed, state: 'conflict', problems: ['claim'] };
        }
        if (allowMissing) {
          const previous = record.status_json ? JSON.parse(record.status_json) : {};
          const priorRegistration = previous.state === 'complete'
            ? { trackingNumber: previous.trackingNumber, deliveryCompanyCode: previous.deliveryCompanyCode } : previous.priorRegistration;
          return { id: record.id, productOrderId: record.product_order_id, state: 'unchecked', problems: ['status_unverified'],
            ...(priorRegistration ? { priorRegistration } : {}) };
        }
        throw new InvoiceStatusError('등록 상태 응답의 주문·주소·택배사 필드가 불완전합니다.');
      }
      const problems = [];
      if (!sameOrder) problems.push('order_changed');
      if (compact(remote.recipient) !== compact(expected.recipient) || phone(remote.phone) !== phone(expected.phone)
        || compact(remote.address + ' ' + remote.detailAddress) !== compact(expected.address)) problems.push('recipient_changed');
      if (remote.remainQuantity !== expected.quantity) problems.push('quantity_changed');
      const claim = text(remote.claimStatus);
      const claimNeedsReview = fromCollection || allowPartial ? claim && !/^(?:CANCEL_REJECT|ADMIN_CANCEL_REJECT|RETURN_REJECT|EXCHANGE_REJECT|PURCHASE_DECISION_HOLDBACK_RELEASE)$/.test(claim)
        : /CANCEL_REQUEST|CANCELING|RETURN_REQUEST|EXCHANGE_REQUEST/.test(claim);
      if (knownClaim || canceled(remote.status) || !remote.remainQuantity || claimNeedsReview) problems.push('claim');
      if (remote.isWrongTrackingNumber === true || remote.deliveryStatus === 'WRONG_INVOICE') problems.push('wrong_tracking');
      if (remote.trackingNumber && (remote.trackingNumber !== record.tracking_number || remote.deliveryCompanyCode !== run.carrier_code)) problems.push('tracking_conflict');
      if (registeredStatuses.has(remote.status) && (!remote.trackingNumber || !remote.deliveryCompanyCode)) problems.push('registration_incomplete');
      if (!problems.length && (remote.status !== 'PAYED' || remote.trackingNumber)) problems.push('status');
      return { id: record.id, ...observed, state: problems.length ? 'conflict' : 'pending', problems,
        ...(!problems.length ? { exportBasis: registrationExportBasis(run, record, expected) } : {}) };
    });
    if (expectedBox) {
      const latestBox = dispatchCheckItems(db, latest, boxId);
      if (latestBox.trackingNumber !== expectedBox.trackingNumber || hash(latestBox.products) !== hash(expectedBox.products)) {
        throw new InvoiceStatusError('조회 중 상자 또는 실물 송장이 바뀌었습니다. 최신 작업에서 다시 조회해 주세요.');
      }
    }
    const finished = new Date().toISOString();
    transaction(db, () => {
      // 단건 확인의 상자·송장 재검증을 마친 뒤에만 취소 상태까지 함께 저장한다.
      recordNaverOrderStatuses(db, response.filter(row => knownOrders.get(row.productOrderId) === row.orderId),
        { store: run.store, observedAt: started });
      const update = db.prepare('UPDATE invoice_items SET registration_state = ?, status_checked_at = ?, status_json = ? WHERE id = ? AND run_id = ?');
      for (const item of result) update.run(item.state, finished, JSON.stringify({ ...item, checkedAt: finished }), item.id, run.id);
      if (!scoped) db.prepare('UPDATE invoice_runs SET status_checked_at = ? WHERE id = ?').run(finished, run.id);
      db.prepare("UPDATE invoice_checks SET status = 'succeeded', finished_at = ?, results_json = ? WHERE id = ?")
        .run(finished, checkResults(result), checkId);
      const checked = invoiceDetail(db, run.id);
      const checkedItems = selected ? checked.items.filter(item => selected.has(item.id)) : checked.items;
      for (const item of checkedItems) if (item.registrationRecheck && item.statusFresh && ['pending', 'complete'].includes(item.registrationState)
        && item.decision === 'hold' && !item.note && !db.prepare('SELECT 1 FROM invoice_revisions WHERE item_id = ? LIMIT 1').get(item.id)
        && !checked.issues.some(warning => item.issues.includes(warning.key) && warningNeedsItemReview(warning, item))) {
        db.prepare("UPDATE invoice_items SET decision = 'include' WHERE id = ?").run(item.id);
        item.decision = 'include';
      }
      reconcileDispatchRegistration(db, checked, checkedItems, finished, boxId, checkId);
    });
    return invoiceDetail(db, run.id);
  } catch (error) {
    const message = error instanceof InvoiceStatusError ? error.message : '네이버 등록 상태를 조회하지 못했습니다. 인증·네트워크를 확인한 뒤 다시 시도해 주세요.';
    db.prepare("UPDATE invoice_checks SET status = 'failed', finished_at = ?, error = ? WHERE id = ?").run(new Date().toISOString(), message, checkId);
    if (scoped) throw dispatchCheckError(message, 'dispatch_naver_check_failed', 502);
    throw new Error(message);
  }
}

export function shipmentInvoiceStates(db, internalIds) {
  return shipmentInvoiceStatesByGroups(db, [internalIds])[0];
}

export function shipmentInvoiceStatesByGroups(db, groups) {
  if (!groups.some(ids => ids.length)) return groups.map(() => ({}));
  const requested = new Set(groups.flat()), itemsByInternal = new Map(), sourcesByInternal = new Map();
  const all = db.prepare(`SELECT i.*, r.mall, r.store FROM invoice_items i JOIN invoice_runs r ON r.id = i.run_id ORDER BY i.id DESC`).all();
  const latest = new Map();
  const details = new Map();
  const saved = legacyRows(db), savedByRow = new Map(saved.map(row => [row.source.rowId, row]));
  const outsideRuns = db.prepare(`SELECT id, scope_json FROM invoice_runs WHERE json_array_length(scope_json, '$.outsideOrders') > 0 ORDER BY id DESC`).all()
    .map(run => ({ id: run.id, outsideOrders: JSON.parse(run.scope_json).outsideOrders }));
  for (const row of saved) {
    if (!sourcesByInternal.has(row.internalId)) sourcesByInternal.set(row.internalId, []);
    sourcesByInternal.get(row.internalId).push(row);
  }
  for (const item of all) {
    const key = JSON.stringify([item.mall, item.store, item.product_order_id]);
    if (!latest.has(key)) latest.set(key, item);
    for (const id of new Set([item.internal_id, ...JSON.parse(item.shipments_json).map(parcel => parcel.internalId)])) {
      if (!requested.has(id)) continue;
      if (!itemsByInternal.has(id)) itemsByInternal.set(id, []);
      itemsByInternal.get(id).push(item);
    }
  }
  return groups.map(internalIds => {
    const result = Object.fromEntries(internalIds.map(id => [id, 'unavailable']));
    if (!internalIds.length) return result;
    // 파일 밖 주문의 확인 범위는 날짜별로 유지하고, 같은 런의 상세 계산만 공유합니다.
    const selected = new Set(internalIds), outsideByRow = new Map();
    for (const run of outsideRuns) {
      if (!run.outsideOrders.some(proof => selected.has(savedByRow.get(proof.rowId)?.internalId))) continue;
      if (!details.has(run.id)) details.set(run.id, invoiceDetail(db, run.id));
      for (const order of details.get(run.id).outsideOrders) if (selected.has(order.internalId) && !outsideByRow.has(order.rowId)) {
        outsideByRow.set(order.rowId, { ...order, runId: run.id });
      }
    }
    for (const internalId of internalIds) {
      const items = itemsByInternal.get(internalId) || [];
      const sources = sourcesByInternal.get(internalId) || [], outside = sources.map(row => outsideByRow.get(row.source.rowId));
      if (outside.some(Boolean) && outside.every(order => order && order.runId >= Math.max(0, ...items.map(item => item.run_id)))) {
        result[internalId] = !conflictingLegacy(saved, internalId) && sources.every(row => row.supported && row.orderId)
          && outside.every(order => order.externalRegistration) ? 'complete' : 'pending';
        continue;
      }
      if (!items.length) continue;
      const relevant = [...new Map(items.map(item => [JSON.stringify([item.mall, item.store, item.product_order_id]), latest.get(JSON.stringify([item.mall, item.store, item.product_order_id]))])).values()];
      result[internalId] = 'pending';
      if (relevant.every(item => {
        if (!details.has(item.run_id)) details.set(item.run_id, invoiceDetail(db, item.run_id));
        const detail = details.get(item.run_id), current = detail.items.find(row => row.id === item.id);
        return current?.physicalShipments.some(parcel => parcel.valid === true && parcel.internalId === internalId)
          && current.decision === 'include' && current.statusFresh && current.registrationState === 'complete'
          && current.physicalShipments.some(parcel => parcel.valid === true && parcel.trackingNumber === current.trackingNumber)
          && !detail.issues.some(warning => current.issues.includes(warning.key) && warningNeedsItemReview(warning, current));
      })) result[internalId] = 'complete';
    }
    return result;
  });
}
