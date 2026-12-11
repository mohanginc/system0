import * as XLSX from 'xlsx';
import { mostFrequentName, shippingBoard } from './shipping.mjs';
import { shippingAddressFromSource, shippingContact } from './shipping-contact.mjs';
import { dispatchReference } from './dispatch-reference.mjs';
import { barcodeForName, defaultShippingFeeKrw, skuNameKey } from './sku.mjs';

const headers = ['송화주', '핸드폰', '전화번호', '주소', '선착불', '원상품명', '비고', '우편번호', '수량',
  '택배비', '비고', '가격', '쇼핑몰', '주문번호', '공급처', '체결번호', '맞춤여부', '상담메모'];
const fileTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Seoul', hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
});
const text = value => typeof value === 'string' ? value.trim() : '';
const unique = values => [...new Set(values.filter(Boolean))];
const amount = value => {
  if (typeof value === 'string' && /^\d[\d,]*$/.test(value.trim())) value = Number(value.replaceAll(',', ''));
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
};

function boxProductName(items) {
  const components = new Map();
  // A board title represents the whole date or job. A carrier label describes one box.
  for (const { name: savedName, provider, skuBarcode, shipmentType, directExchange, quantity } of items) {
    const label = text(savedName), prefix = label.match(/^(?:\[[^\]]+\]\s*)+/u)?.[0] || '';
    const cleanPrefix = prefix.replace(/\[\s*(?:coupang|쿠팡)\s*\]\s*/giu, '');
    const coupangMarker = provider === 'coupang' && cleanPrefix !== prefix;
    const name = coupangMarker ? label : text(cleanPrefix + label.slice(prefix.length));
    if (!name) return '';
    const key = JSON.stringify([skuBarcode, skuBarcode || skuNameKey(name), shipmentType, directExchange, coupangMarker]);
    if (!components.has(key)) components.set(key, { skuBarcode, quantity: 0, names: new Map() });
    const part = components.get(key);
    part.quantity += quantity;
    part.names.set(name, (part.names.get(name) || 0) + 1);
  }
  return [...components.values()].map(part => ({ ...part, name: mostFrequentName(part.names) }))
    .sort((a, b) => Number(!a.skuBarcode) - Number(!b.skuBarcode) || a.name.localeCompare(b.name, 'ko'))
    .map(({ name, quantity }) => quantity === 1 ? name : `${name} ×${quantity}`).join(' + ');
}

function merchandiseValue(provider, product, quantity) {
  if (provider === 'coupang') {
    const unitPrice = amount(product.unitPrice);
    return unitPrice === null ? null : unitPrice * quantity;
  }
  const total = amount(product.remainProductAmount ?? product.totalProductAmount);
  const remaining = amount(product.remainQuantity ?? product.quantity);
  if (total !== null && remaining && quantity <= remaining) {
    if (quantity === remaining) return total;
    if (total % remaining === 0) return total / remaining * quantity;
  }
  return null;
}

function storedDispatchLines(db, boxIds) {
  const lines = db.prepare(`SELECT b.id, b.contact_phone, b.shipping_memo, b.shipping_json, i.provider, i.quantity, o.store, o.order_id, s.source_json
    FROM active_dispatch_boxes b JOIN order_dispatch_items i ON i.dispatch_box_id = b.id
    JOIN order_intake_items o ON o.id = i.order_item_id
    LEFT JOIN order_intake_snapshots s ON s.id = (
      SELECT saved.id FROM order_intake_snapshots saved WHERE saved.item_id = i.order_item_id
        AND saved.recorded_at <= b.registered_at ORDER BY saved.recorded_at DESC, saved.id DESC LIMIT 1
    )
    WHERE b.id IN (SELECT value FROM json_each(?)) ORDER BY b.id, i.order_item_id`).all(JSON.stringify(boxIds));
  const byBox = new Map();
  for (const line of lines) {
    if (!byBox.has(line.id)) byBox.set(line.id, []);
    const source = line.source_json ? JSON.parse(line.source_json) : {};
    const product = source.content?.productOrder ?? source.productOrder ?? source.columns ?? {};
    const orderId = (source.content?.order ?? source.order)?.orderId ?? source.columns?.orderId;
    byBox.get(line.id).push({ ...line, orderId: (Number.isSafeInteger(orderId) ? String(orderId) : text(orderId)) || line.order_id,
      address: line.shipping_json ? JSON.parse(line.shipping_json) : shippingAddressFromSource(source),
      memo: text(source.shippingMemo) || text(product.shippingMemo), price: merchandiseValue(line.provider, product, line.quantity) });
  }
  return byBox;
}

export function logenExport(db, date, format, registeredAt) {
  if (format !== undefined && format !== 'summary') throw new Error('로젠 엑셀 조회 형식을 확인해 주세요.');
  const { registered, fulfillment, selectedRegisteredAt } = shippingBoard(db, date ?? null, undefined, registeredAt, { includeCarryover: false });
  const completedIds = new Set(fulfillment.boxes.filter(box => box.completedAt).map(box => box.id));
  const boxes = registered.boxes.filter(box => box.dispatchState === 'ready' && !completedIds.has(box.id) && !box.tracking?.registrationRecheck);
  if (!boxes.length) {
    if (registered.totalBoxCount) throw Object.assign(new Error('출고 완료·취소·보류 상자를 제외하면 로젠 엑셀에 넣을 상자가 없습니다.'), { status: 409 });
    throw Object.assign(new Error('선택한 날짜에 로젠 엑셀로 받을 등록 출고가 없습니다.'), { status: 404 });
  }

  const boxIds = boxes.map(box => box.id);
  const byBox = storedDispatchLines(db, boxIds), rows = [], incomplete = [];
  const shippingFees = new Map(db.prepare('SELECT barcode,shipping_fee_krw FROM sku_shipping_fees').all()
    .map(row => [row.barcode, row.shipping_fee_krw]));
  for (const box of boxes) {
    const lines = byBox.get(box.id), first = lines[0];
    const address = first.address, street = [text(address?.baseAddress), text(address?.detailedAddress)].filter(Boolean).join(' ');
    const phone = text(first.contact_phone) || shippingContact(address).phone;
    const secondPhone = [text(address?.tel2), text(address?.tel1)].find(value => value && value !== phone) ?? '';
    const name = boxProductName(box.items);
    if (!box.recipient || !phone || !street || !name) { incomplete.push(box.id); continue; }

    const orderKeys = new Set(lines.map(line => JSON.stringify([line.provider, line.store, line.orderId])));
    const orderId = orderKeys.size === 1 ? first.orderId : '';
    const contentPrice = lines.every(line => line.price !== null) ? lines.reduce((sum, line) => sum + line.price, 0) : null;
    const shippingFee = box.items.reduce((fee, item) => {
      const barcode = item.skuBarcode || (item.provider === 'manual' ? null : barcodeForName(item.name, db));
      return Math.max(fee, shippingFees.get(barcode) ?? defaultShippingFeeKrw);
    }, 0);
    const memo = first.shipping_json ? text(address.memo) : unique([text(first.shipping_memo), ...lines.map(line => line.memo)]).join(' / ');
    // Legacy shipment references are 18-digit text. The 9 after the date keeps these IDs separate from legacy timestamps.
    const boxNumber = dispatchReference(date, box.id);
    rows.push([box.recipient, secondPhone, phone, street, '신용', name, memo, text(address?.zipCode), '1', String(shippingFee), '',
      Number.isSafeInteger(contentPrice) ? String(contentPrice) : '', '베이비스텔라', boxNumber, 'rus00', orderId, '0', '']);
  }
  if (incomplete.length) throw Object.assign(new Error(
    `등록 상자 ${incomplete.length}개의 수취인·전화번호·주소 또는 상품명을 확인할 수 없어 로젠 엑셀을 만들 수 없습니다. 상자 ${incomplete.slice(0, 10).join(', ')}`),
  { status: 409 });

  const suffix = selectedRegisteredAt ? '_' + fileTime.format(new Date(selectedRegisteredAt)).replaceAll(':', '').replace('.', '-') : '';
  const filename = `로젠_업로드_${date}${suffix}.xlsx`;
  if (format === 'summary') return { date, boxCount: rows.length, filename };
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([headers, ...rows]), 'rus00');
  return { filename, boxIds, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) };
}
