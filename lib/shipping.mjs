import { shipmentInvoiceStates, shipmentInvoiceStatesByGroups } from './invoices.mjs';
import { barcodeForName, shipmentType as skuShipmentType, skuNameKey } from './sku.mjs';
import { dispatchContactSnapshots, neighborhood, shippingAddressFromSource, shippingContact } from './shipping-contact.mjs';
import { dispatchCancellationStates } from './dispatch-cancellations.mjs';

const dayMs = 24 * 60 * 60 * 1000, kstOffset = 9 * 60 * 60 * 1000;
const today = () => new Date(Date.now() + kstOffset).toISOString().slice(0, 10);
const text = value => value == null ? '' : String(value).normalize('NFC').trim();
const header = value => text(value).replace(/\s/g, '');
const compact = value => text(value).replace(/\s/g, '');

function midnight(date) {
  const parsed = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && !date.startsWith('0000')
    ? new Date(date + 'T00:00:00.000Z') : new Date(NaN);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error('출고 조회 날짜는 실제 존재하는 날짜를 YYYY-MM-DD 형식으로 지정해 주세요.');
  }
  return parsed.getTime();
}

export { neighborhood };

export function shippingDayRange(date) {
  const start = midnight(date) - kstOffset;
  return [new Date(start).toISOString(), new Date(start + dayMs).toISOString()];
}

const channelLabels = new Map([
  ['naver', '네이버'], ['스마트스토어', '네이버'], ['네이버스마트스토어', '네이버'], ['스토어팜', '네이버'],
  ['coupang', '쿠팡'], ['kakao', '카카오'], ['카카오톡스토어', '카카오'], ['톡스토어', '카카오'],
  ['manual', '수동 주문'],
]);

function salesChannels(values) {
  return [...new Set(values.map(value => {
    const channel = text(value);
    return channelLabels.get(compact(channel).toLowerCase()) || channel;
  }).filter(Boolean))];
}

function sourceFields(raw, headerIndex) {
  const columns = (raw[headerIndex] || []).map(header);
  const column = names => {
    for (const name of names) { const index = columns.indexOf(name); if (index >= 0) return index; }
    return -1;
  };
  let order = column(['내부출고번호', '출고번호', '내부주문번호']);
  if (order < 0 && columns.includes('체결번호')) order = column(['주문번호']);
  return {
    order,
    recipient: column(['수취인명', '수취인', '받는분성명', '받는분', '수령인', '송화주']),
    phone: column(['수취인연락처1', '연락처1', '수취인전화번호', '전화번호', '받는분전화', '전화', '연락처']),
    address: column(['통합배송지', '수취인전체주소', '수취인주소', '전체주소', '배송지주소', '배송지', '주소', '기본배송지']),
    channel: column(['판매채널', '채널', '몰']),
    shop: column(['쇼핑몰']),
  };
}

function shippingId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? String(value) : '';
  return typeof value === 'string' ? value.trim() : '';
}

function invoiceSummary(states) {
  if (states.length && states.every(state => state === 'complete')) return 'complete';
  return states.some(state => state !== 'unavailable') ? 'pending' : 'unavailable';
}

export function mostFrequentName(counts) {
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ko')
    || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))[0]?.[0] || '';
}

function prepareBoard(db, date, batchId, { registeredOnly = false } = {}) {
  const [from, to] = shippingDayRange(date);
  const batches = db.prepare(`SELECT b.id, b.name, b.created_at AS createdAt, count(r.id) AS rowCount
    FROM batches b LEFT JOIN rows r ON r.batch_id = b.id AND r.is_deleted = 0
    WHERE b.is_deleted = 0 AND b.created_at >= ? AND b.created_at < ? GROUP BY b.id ORDER BY b.id DESC`)
    .all(from, to);
  let selectedBatchId = null;
  if (batchId !== undefined) {
    if (!/^[1-9]\d*$/.test(String(batchId)) || !Number.isSafeInteger(Number(batchId))) throw new Error('출고 조회 작업 번호를 확인해 주세요.');
    selectedBatchId = Number(batchId);
    if (!batches.some(batch => batch.id === selectedBatchId)) throw new Error('선택한 날짜에 속한 작업을 선택해 주세요.');
  }
  const records = registeredOnly ? [] : db.prepare(`SELECT r.id, r.batch_id, r.sheet_id, r.source_row, r.cleaned_name, r.original_name, r.sku_barcode
    FROM rows r JOIN sheets s ON s.id = r.sheet_id JOIN batches b ON b.id = r.batch_id
    WHERE b.is_deleted = 0 AND r.is_deleted = 0 AND b.created_at >= ? AND b.created_at < ?
      ${selectedBatchId ? 'AND b.id = ?' : ''} ORDER BY r.id`)
    .all(from, to, ...(selectedBatchId ? [selectedBatchId] : []));
  const sheets = new Map(), shipments = new Map(), issues = [];
  const readSheet = db.prepare('SELECT raw_json, header_index FROM sheets WHERE id = ?');
  let missingIdCount = 0;
  for (const record of records) {
    if (!sheets.has(record.sheet_id)) {
      const saved = readSheet.get(record.sheet_id), raw = JSON.parse(saved.raw_json);
      sheets.set(record.sheet_id, { raw, fields: sourceFields(raw, saved.header_index) });
    }
    const { raw, fields } = sheets.get(record.sheet_id), cells = raw[record.source_row - 1] || [];
    const rawId = cells[fields.order], orderId = shippingId(rawId);
    if (!orderId) {
      missingIdCount++;
      if (typeof rawId === 'number' && !Number.isSafeInteger(rawId)) {
        issues.push({ kind: 'unsafe_id', message: '작업 ' + record.batch_id + '의 원본 ' + record.source_row + '행 출고번호는 숫자 정밀도를 확인해야 합니다. 이 행은 중복 확인 없이 집계했습니다.' });
      }
    }
    const name = text(record.cleaned_name), shipmentType = skuShipmentType(name, record.original_name);
    const id = orderId ? (shipmentType === 'exchange' ? 'exchange:order:' : 'order:') + orderId : 'row:' + record.id;
    if (!shipments.has(id)) shipments.set(id, []);
    const recipient = text(cells[fields.recipient]), phone = text(cells[fields.phone]), address = text(cells[fields.address]);
    shipments.get(id).push({ name, skuBarcode: text(record.sku_barcode) || barcodeForName(name, db), shipmentType, recipient, phone, neighborhood: neighborhood(address),
      channel: text(cells[fields.channel]) || text(cells[fields.shop]),
      identity: JSON.stringify([compact(recipient), phone.replace(/[^0-9*]/g, ''), compact(address)]) });
  }
  return { date, batches, selectedBatchId, records, shipments, issues, missingIdCount };
}

const invoiceIds = board => [...board.shipments.keys()].filter(id => id.startsWith('order:')).map(id => id.slice(6));

function finishBoard({ date, batches, selectedBatchId, records, shipments, issues, missingIdCount }, invoiceStates) {
  const groups = new Map(), groupStates = new Map(), groupNames = new Map();
  let conflictCount = 0, unpreparedCount = 0;
  for (const [id, copies] of shipments) {
    const names = new Set(copies.map(row => row.name).filter(Boolean));
    const products = new Set(copies.filter(row => row.name).map(row => row.skuBarcode ? 'sku:' + row.skuBarcode : 'name:' + row.name));
    const conflictingRecipient = new Set(copies.map(row => row.identity)).size > 1;
    const conflict = products.size > 1 || conflictingRecipient;
    const name = mostFrequentName(new Map([...names].map(value => [value, 1]))), shipmentType = copies[0].shipmentType;
    const skuBarcode = !conflict && name ? copies.find(row => row.name && row.skuBarcode)?.skuBarcode || null : null;
    const productKey = conflict ? 'conflict' : skuBarcode ? 'sku:' + skuBarcode : name ? 'name:' + name : 'unprepared';
    const key = shipmentType === 'exchange' ? 'exchange:' + productKey : productKey;
    if (conflict) {
      conflictCount++;
      issues.push({ kind: 'conflict', message: '동일 출고번호의 상품명 또는 수취인 정보가 달라 확인 필요 묶음으로 따로 집계했습니다.' });
    } else if (!name) unpreparedCount++;
    if (!groups.has(key)) groups.set(key, { key, name: conflict ? '중복 충돌 · 확인 필요' : name || '미정리',
      skuBarcode, shipmentType, unprepared: !conflict && !name, needsAttention: conflict, count: 0, invoiceState: 'unavailable', shipments: [] });
    const group = groups.get(key), source = copies.find(row => row.name === name) || copies[0];
    let invoiceState = id.startsWith('order:') ? invoiceStates[id.slice(6)] || 'unavailable' : 'unavailable';
    if ((conflict || !name) && invoiceState === 'complete') invoiceState = 'pending';
    if (!groupStates.has(key)) groupStates.set(key, []);
    groupStates.get(key).push(invoiceState);
    if (!groupNames.has(key)) groupNames.set(key, new Map());
    for (const value of names) groupNames.get(key).set(value, (groupNames.get(key).get(value) || 0) + 1);
    group.count++;
    group.shipments.push({ id, recipient: conflictingRecipient ? '확인 필요' : source.recipient,
      phone: conflictingRecipient ? '' : source.phone, neighborhood: conflictingRecipient ? '' : source.neighborhood,
      channels: salesChannels(copies.map(row => row.channel)) });
  }
  for (const group of groups.values()) {
    group.invoiceState = invoiceSummary(groupStates.get(group.key));
    if (!group.needsAttention && !group.unprepared) group.name = mostFrequentName(groupNames.get(group.key));
  }
  if (missingIdCount) issues.push({ kind: 'missing_id', message: '출고번호 없는 ' + missingIdCount + '행은 원본행별로 집계했으며 재업로드 중복 여부는 확인할 수 없습니다.' });
  const result = [...groups.values()].sort((a, b) => Number(a.unprepared || a.needsAttention) - Number(b.unprepared || b.needsAttention)
    || b.count - a.count || a.name.localeCompare(b.name, 'ko'));
  return { date, batches, selectedBatchId, groups: result,
    summary: { bundleCount: shipments.size, groupCount: result.length, unpreparedCount,
      duplicateCount: records.length - shipments.size, conflictCount, missingIdCount }, issues,
    invoiceState: invoiceSummary(result.map(group => group.invoiceState)) };
}

export function shippingBoard(db, date = today(), batchId, registeredAt) {
  const [dayStart, dayEnd] = shippingDayRange(date);
  const dispatchJobs = db.prepare(`SELECT registered_at AS registeredAt, count(*) AS boxCount
    FROM order_dispatch_boxes WHERE registered_at >= ? AND registered_at < ?
    GROUP BY registered_at ORDER BY registered_at DESC`).all(dayStart, dayEnd);
  const selectedRegisteredAt = registeredAt === undefined ? null : registeredAt;
  if (registeredAt !== undefined && (batchId !== undefined || !dispatchJobs.some(job => job.registeredAt === registeredAt))) {
    throw new Error('선택한 날짜에 속한 출고 작업 하나를 선택해 주세요.');
  }
  const board = prepareBoard(db, date, batchId, { registeredOnly: selectedRegisteredAt !== null });
  const result = finishBoard(board, shipmentInvoiceStates(db, invoiceIds(board)));
  const boxes = new Map();
  let lastCancellationCheckedAt = null;
  if (board.selectedBatchId === null) {
    const from = selectedRegisteredAt ?? dayStart;
    const to = selectedRegisteredAt === null ? dayEnd : new Date(Date.parse(selectedRegisteredAt) + 1).toISOString();
    const cancellation = dispatchCancellationStates(db, from, to);
    lastCancellationCheckedAt = cancellation.lastCheckedAt;
    const historical = new Map(dispatchContactSnapshots(db, from, to).filter(row => row.source_json).map(row => [
      row.id, shippingContact(shippingAddressFromSource(JSON.parse(row.source_json))),
    ]));
    const rows = db.prepare(`SELECT b.id, b.registered_at, b.dispatch_number, b.recipient, b.contact_phone, b.contact_neighborhood,
      i.name, i.sku_barcode, i.quantity, i.provider, i.product_order_id, i.shipment_type, e.id AS exchange_id
      FROM order_dispatch_boxes b JOIN order_dispatch_items i ON i.dispatch_box_id = b.id
      LEFT JOIN order_exchanges e ON e.order_item_id = i.order_item_id
      WHERE b.registered_at >= ? AND b.registered_at < ? ORDER BY b.id, i.order_item_id`)
      .all(from, to);
    for (const row of rows) {
      if (!boxes.has(row.id)) {
        const contact = historical.get(row.id);
        const dispatch = cancellation.boxes.get(row.id);
        boxes.set(row.id, { id: row.id, registeredAt: row.registered_at, recipient: row.recipient,
          ...(row.dispatch_number ? { dispatchNumber: row.dispatch_number } : {}),
          phone: row.contact_phone ?? contact?.phone ?? '', neighborhood: row.contact_neighborhood ?? contact?.neighborhood ?? '',
          dispatchState: dispatch?.dispatchState ?? 'ready', dispatchReason: dispatch?.dispatchReason ?? '', items: [] });
      }
      boxes.get(row.id).items.push({ name: row.name, skuBarcode: row.sku_barcode, quantity: row.quantity,
        provider: row.provider, productOrderId: row.product_order_id, shipmentType: row.shipment_type,
        ...(row.exchange_id != null ? { directExchange: true } : {}) });
    }
  }
  const groups = registeredGroups(boxes.values());
  const registered = {
    boxCount: 0, totalBoxCount: boxes.size, naverBoxCount: 0, canceledBoxCount: 0, heldBoxCount: 0, lastCancellationCheckedAt,
    boxes: [...boxes.values()].map(({ phone, neighborhood, ...box }) => box), groups,
  };
  for (const box of registered.boxes) {
    if (box.items.some(item => item.provider === 'naver')) registered.naverBoxCount++;
    if (box.dispatchState === 'canceled') registered.canceledBoxCount++;
    else if (box.dispatchState === 'hold') registered.heldBoxCount++;
    else registered.boxCount++;
  }
  return { ...result, dispatchJobs, selectedRegisteredAt, registered,
    summary: { ...result.summary, bundleCount: result.summary.bundleCount + registered.boxCount,
      groupCount: result.summary.groupCount + groups.filter(group => group.boxCount > 0).length },
    invoiceState: registered.boxCount ? invoiceSummary([result.invoiceState, 'unavailable']) : result.invoiceState };
}

function registeredGroups(boxes) {
  const groups = new Map(), productNames = new Map();
  for (const box of boxes) {
    const contents = new Map();
    let quantityInBox = 0;
    for (const { name, skuBarcode, quantity, shipmentType, directExchange } of box.items) {
      const product = JSON.stringify([skuBarcode ? 'sku' : 'name', skuBarcode || skuNameKey(name), shipmentType, ...(directExchange ? ['direct_exchange'] : [])]);
      if (!contents.has(product)) contents.set(product, { skuBarcode, shipmentType, quantity: 0, ...(directExchange ? { directExchange } : {}) });
      contents.get(product).quantity += quantity;
      if (!productNames.has(product)) productNames.set(product, new Map());
      const names = productNames.get(product);
      names.set(name, (names.get(name) || 0) + 1);
      quantityInBox += quantity;
    }
    const components = [...contents].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    const key = JSON.stringify(components.map(([product, part]) => [product, part.quantity]));
    if (!groups.has(key)) groups.set(key, { key, components, quantity: 0, shipments: [] });
    const group = groups.get(key);
    if (box.dispatchState === 'ready') group.quantity += quantityInBox;
    group.shipments.push({ boxId: box.id, recipient: box.recipient, phone: box.phone, neighborhood: box.neighborhood,
      ...(box.dispatchNumber ? { dispatchNumber: box.dispatchNumber } : {}),
      channels: salesChannels(box.items.map(item => item.directExchange ? '직접 교환' : item.provider)), quantity: quantityInBox,
      dispatchState: box.dispatchState, dispatchReason: box.dispatchReason });
  }
  return [...groups.values()].map(({ components: entries, ...group }) => {
    const components = entries.map(([product, part]) => ({ ...part, name: mostFrequentName(productNames.get(product)) }))
      .sort((a, b) => Number(!a.skuBarcode) - Number(!b.skuBarcode) || a.name.localeCompare(b.name, 'ko'));
    const types = new Set(components.map(part => part.shipmentType));
    const canceledBoxCount = group.shipments.filter(row => row.dispatchState === 'canceled').length;
    const heldBoxCount = group.shipments.filter(row => row.dispatchState === 'hold').length;
    return { ...group, components, boxCount: group.shipments.length - canceledBoxCount - heldBoxCount,
      totalBoxCount: group.shipments.length, canceledBoxCount, heldBoxCount,
      name: components.map(part => part.quantity === 1 ? part.name : `${part.name} ×${part.quantity}`).join(' + '),
      skuBarcode: components.length === 1 ? components[0].skuBarcode : null,
      shipmentType: types.size === 1 ? components[0].shipmentType : 'mixed',
      ...(components.some(part => part.directExchange) ? { directExchange: true } : {}) };
  })
    .sort((a, b) => b.boxCount - a.boxCount || b.quantity - a.quantity || a.name.localeCompare(b.name, 'ko'));
}

export function shippingDates(db, month = today().slice(0, 7)) {
  if (typeof month !== 'string' || !/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month) || month.startsWith('0000')) {
    throw new Error('출고 달력 월은 YYYY-MM 형식으로 지정해 주세요.');
  }
  const start = midnight(month + '-01') - kstOffset;
  const next = new Date(start + kstOffset); next.setUTCMonth(next.getUTCMonth() + 1);
  const legacyDays = db.prepare(`SELECT date(created_at, '+9 hours') AS date, count(*) AS batchCount
    FROM batches WHERE is_deleted = 0 AND created_at >= ? AND created_at < ? GROUP BY date ORDER BY date`)
    .all(new Date(start).toISOString(), new Date(next.getTime() - kstOffset).toISOString());
  const daysByDate = new Map(legacyDays.map(day => [day.date, day]));
  const registeredDays = db.prepare(`SELECT date(registered_at, '+9 hours') AS date, count(*) AS registeredCount
    FROM order_dispatch_boxes WHERE registered_at >= ? AND registered_at < ? GROUP BY date`)
    .all(new Date(start).toISOString(), new Date(next.getTime() - kstOffset).toISOString());
  for (const day of registeredDays) daysByDate.set(day.date, { batchCount: 0, ...daysByDate.get(day.date), ...day });
  const days = [...daysByDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const boards = days.map(day => prepareBoard(db, day.date));
  const states = shipmentInvoiceStatesByGroups(db, boards.map(invoiceIds));
  return { month, days: days.map((day, index) => {
    const { invoiceState } = finishBoard(boards[index], states[index]);
    return { ...day, invoiceState: day.registeredCount ? invoiceSummary([invoiceState, 'unavailable']) : invoiceState };
  }) };
}
