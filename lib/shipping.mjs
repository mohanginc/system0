import { registeredDisplayGroups, sortShippingCards } from '../public/shipping-card-order.js';
import { partialCancellationReview, dispatchBoxTracking, dispatchRevertBlockReasons, shipmentInvoiceStates, shipmentInvoiceStatesByGroups } from './invoices.mjs';
import { barcodeForName, shipmentType as skuShipmentType, skuNameKey } from './sku.mjs';
import { dispatchContactSnapshots, hasUsableShippingDestination, neighborhood, shippingAddressFromSource, shippingContact } from './shipping-contact.mjs';
import { dispatchCancellationStates } from './dispatch-cancellations.mjs';
import { dispatchCompletionActions, getDispatchCompletion } from './dispatch-completion.mjs';
import { activeInvoiceUnpackedBoxIds } from './invoice-unpacked.mjs';

const dayMs = 24 * 60 * 60 * 1000, kstOffset = 9 * 60 * 60 * 1000;
const longUnconfirmedAge = 7 * dayMs;
const kstDate = timestamp => new Date(timestamp + kstOffset).toISOString().slice(0, 10);
const today = () => kstDate(Date.now());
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

function channelLabel(value) {
  const channel = text(value);
  return channelLabels.get(compact(channel).toLowerCase()) || channel;
}

const salesChannels = values => [...new Set(values.map(channelLabel).filter(Boolean))];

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
  const result = sortShippingCards([...groups.values()]);
  return { date, batches, selectedBatchId, groups: result,
    summary: { bundleCount: shipments.size, groupCount: result.length, unpreparedCount,
      duplicateCount: records.length - shipments.size, conflictCount, missingIdCount }, issues,
    invoiceState: invoiceSummary(result.map(group => group.invoiceState)) };
}

function earlierDispatchBoxIds(db, date, includeCompletedToday = false, invoiceUnpackedIds = []) {
  if (date !== today()) return [];
  const [from, to] = shippingDayRange(date);
  const states = includeCompletedToday ? '(c.completed_at IS NULL OR (c.completed_at >= ? AND c.completed_at < ?))'
    : 'c.completed_at IS NULL';
  return db.prepare(`SELECT b.id FROM active_dispatch_boxes b LEFT JOIN order_dispatch_completions c ON c.dispatch_box_id = b.id
    WHERE b.registered_at < ? AND ((c.dispatch_box_id IS NOT NULL AND ${states})
      OR b.id IN (SELECT value FROM json_each(?)))`)
    .all(from, ...(includeCompletedToday ? [from, to] : []), JSON.stringify(invoiceUnpackedIds)).map(row => row.id);
}

export function dispatchCarryoverBoxIds(db, date) {
  const includeBoxIds = date === today() ? earlierDispatchBoxIds(db, date, false, activeInvoiceUnpackedBoxIds(db)) : [];
  if (!includeBoxIds.length) return [];
  const [from, to] = shippingDayRange(date);
  const { boxes } = dispatchCancellationStates(db, from, to, { includeBoxIds });
  return includeBoxIds.filter(id => boxes.get(id)?.dispatchState !== 'canceled');
}

function readDispatchBoxes(db, date, from, to, includeBoxIds = [], audit, channelAccounts) {
  const cancellation = dispatchCancellationStates(db, from, to, { includeBoxIds });
  const historical = new Map(dispatchContactSnapshots(db, from, to, { includeBoxIds, includeComplete: Boolean(audit) }).filter(row => row.source_json).map(row => [
    row.id, shippingAddressFromSource(JSON.parse(row.source_json)),
  ]));
  const rows = db.prepare(`SELECT b.id, b.registered_at, b.dispatch_number, b.recipient, b.contact_phone, b.contact_neighborhood,
    ${audit ? `b.shipping_json, i.order_item_id, o.quantity AS order_quantity,
    (SELECT sum(assignment.quantity) FROM active_dispatch_items assignment
      WHERE assignment.order_item_id = i.order_item_id) AS registered_quantity,` : ''}
    i.name, i.sku_barcode, i.quantity, i.provider, i.product_order_id, i.shipment_type, e.id AS exchange_id,
    c.completed_at, c.source AS completion_source,
    json_array_length(CASE WHEN c.source='channel' THEN (SELECT partial_json FROM channel_box_proofs WHERE box_id=b.id)
      ELSE c.naver_proof_json END, '$.canceledProductOrderIds') AS partial_cancellation,
    json_array_length(c.naver_proof_json, '$.returnedProductOrderIds') AS outbound_returns,
    p.display_number AS packing_display_number, p.plan_id AS packing_plan_id
    FROM active_dispatch_boxes b JOIN order_dispatch_items i ON i.dispatch_box_id = b.id
    LEFT JOIN order_packing_boxes p ON p.id = b.packing_box_id
    ${audit ? 'JOIN order_intake_items o ON o.id = i.order_item_id' : ''}
    LEFT JOIN order_exchanges e ON e.order_item_id = i.order_item_id
    LEFT JOIN order_dispatch_completions c ON c.dispatch_box_id = b.id
    WHERE (b.registered_at >= ? AND b.registered_at < ?) OR b.id IN (SELECT value FROM json_each(?))
    ORDER BY b.id, i.order_item_id`).all(from, to, JSON.stringify(includeBoxIds));
  const boxes = new Map();
  for (const row of rows) {
    if (!boxes.has(row.id)) {
      const historicalAddress = historical.get(row.id);
      const contact = row.contact_phone == null || row.contact_neighborhood == null ? shippingContact(historicalAddress) : null;
      const dispatch = cancellation.boxes.get(row.id);
      const dispatchState = row.completed_at && row.partial_cancellation ? 'completed' : dispatch?.dispatchState ?? 'ready';
      const dispatchDate = kstDate(Date.parse(row.registered_at));
      const excluded = dispatchDate !== date && dispatchState === 'canceled' && !row.completed_at;
      if (excluded && !audit) continue;
      boxes.set(row.id, { id: row.id, registeredAt: row.registered_at, recipient: row.recipient,
        ...(row.dispatch_number ? { dispatchNumber: row.dispatch_number } : {}),
        ...(row.packing_display_number ? { packingDisplayNumber: row.packing_display_number, packingPlanId: row.packing_plan_id } : {}),
        phone: row.contact_phone ?? contact?.phone ?? '', neighborhood: row.contact_neighborhood ?? contact?.neighborhood ?? '',
        dispatchState, dispatchReason: row.partial_cancellation ? '' : dispatch?.dispatchReason ?? '', items: [],
        ...(row.partial_cancellation ? { partialCancellationCompleted: true } : {}),
        dispatchDate, carriedOver: dispatchDate !== date && dispatchState === 'ready' && !row.completed_at,
        completedAt: row.completed_at, completionSource: row.completion_source,
        ...(row.outbound_returns ? { outboundReturn: true } : {}) });
      if (audit) {
        const address = row.shipping_json ? JSON.parse(row.shipping_json) : historicalAddress;
        const phone = text(row.contact_phone) || shippingContact(address).phone;
        const problemCodes = [];
        if (!row.shipping_json && !historical.has(row.id)) problemCodes.push('shipping_address_unverified');
        else if (!hasUsableShippingDestination(address ?? {})) problemCodes.push('missing_usable_shipping_address');
        if (!/^\+?[0-9() .-]+$/.test(phone) || !/^\d{7,15}$/.test(phone.replace(/\D/g, ''))) problemCodes.push('missing_usable_phone');
        audit.set(row.id, { box: boxes.get(row.id), excluded, problemCodes, items: [] });
      }
    }
    boxes.get(row.id).items.push({ name: row.name, skuBarcode: row.sku_barcode, quantity: row.quantity,
      provider: row.provider, productOrderId: row.product_order_id, shipmentType: row.shipment_type,
      ...(row.exchange_id != null ? { directExchange: true } : {}) });
    if (audit) {
      const problemCodes = [];
      if (!text(row.sku_barcode)) problemCodes.push('missing_barcode');
      if (!text(row.name)) problemCodes.push('missing_product_name');
      const overallocated = row.registered_quantity > row.order_quantity;
      if (overallocated) problemCodes.push('registered_quantity_exceeds_order_quantity');
      audit.get(row.id).items.push({ orderItemId: row.order_item_id, provider: row.provider, quantity: row.quantity,
        ...(overallocated ? { orderQuantity: row.order_quantity, registeredQuantity: row.registered_quantity } : {}),
        ...(problemCodes.length ? { problemCodes } : {}) });
    }
  }
  const visible = [...boxes.values()].filter(box => !audit?.get(box.id).excluded);
  for (const box of visible) {
    if (box.dispatchState !== 'hold' || box.completedAt || box.items.length < 2) continue;
    const current = partialCancellationReview(db, box.id, channelAccounts);
    if (current) box.partialCancellation = current.review;
  }
  return { boxes: visible, lastCancellationCheckedAt: cancellation.lastCheckedAt };
}

const readyBox = box => box.dispatchState === 'ready' && !box.completedAt;
const packingReadyBox = box => box.dispatchState === 'ready' && (!box.completedAt || box.invoiceUnpacked);

// 오늘 전체 작업에만 이월 상자가 있다. 이미 출력한 송장이나 검토 중인 송장은 다시 발급하지 않는다.
export const eligibleForLogenExport = box => readyBox(box) && !box.tracking?.registrationRecheck
  && (!box.carriedOver || (!box.tracking && !box.invoiceUnpacked));
const stockCounts = (boxCount, readyStock, additionalProduction = null) => ({
  readyStock, additionalProduction, packingBoxCount: Math.max(0, boxCount - (readyStock ?? 0)) + (additionalProduction ?? 0),
});

function summarizeDispatch(boxes, lastCancellationCheckedAt, isReady = readyBox) {
  return {
    boxCount: boxes.filter(isReady).length, totalBoxCount: boxes.length,
    naverBoxCount: boxes.filter(box => box.items.some(item => item.provider === 'naver')).length,
    canceledBoxCount: boxes.filter(box => box.dispatchState === 'canceled').length,
    heldBoxCount: boxes.filter(box => box.dispatchState === 'hold').length,
    lastCancellationCheckedAt, boxes: boxes.map(({ phone, neighborhood, ...box }) => box),
    groups: registeredGroups(boxes, isReady),
  };
}

function applyDailyPackingCounts(db, date, fulfillment) {
  const stock = new Map(db.prepare('SELECT group_key, quantity FROM shipping_ready_stock WHERE work_date = ?').all(date)
    .map(({ group_key, quantity }) => [group_key, quantity]));
  const production = new Map(db.prepare('SELECT group_key, quantity, group_json FROM shipping_additional_production WHERE work_date = ?').all(date)
    .map(row => [row.group_key, row]));
  const groups = new Map(fulfillment.groups.map(group => [group.key, group]));
  for (const [key, entry] of production) {
    if (!groups.has(key) && entry.quantity > 0) {
      groups.set(key, { ...JSON.parse(entry.group_json), key, boxCount: 0, quantity: 0, totalBoxCount: 0, shipments: [] });
    }
  }
  fulfillment.groups = [...groups.values()].map(group => ({
    ...group,
    ...stockCounts(group.boxCount, stock.get(group.key) ?? null, production.get(group.key)?.quantity ?? null),
  }));
  const additionalProduction = fulfillment.groups.reduce((sum, group) => sum + (group.additionalProduction ?? 0), 0);
  if (additionalProduction) fulfillment.additionalProduction = additionalProduction;
}

export function listDispatchBoxes(db, date = today(), { includeTracking = true, selectedBoxIds, manualLogen, channelAccounts } = {}) {
  const [from, to] = shippingDayRange(date);
  const { boxes } = selectedBoxIds === undefined ? readDispatchBoxes(db, date, from, to, earlierDispatchBoxIds(db, date, true), undefined, channelAccounts)
    : readDispatchBoxes(db, date, from, from, selectedBoxIds, undefined, channelAccounts);
  const boxIds = boxes.map(box => box.id);
  const completion = getDispatchCompletion(db, boxIds), tracking = includeTracking ? dispatchBoxTracking(db, boxIds) : new Map();
  return { date, boxes: boxes.map(({ id, dispatchNumber, dispatchDate, recipient, items, dispatchState, dispatchReason,
    completedAt, completionSource, carriedOver, packingDisplayNumber, packingPlanId, partialCancellation }) => ({
    ...(partialCancellation ? { partialCancellation } : {}),
    id, dispatchNumber, dispatchDate, recipient, dispatchState, dispatchReason, carriedOver,
    ...(packingDisplayNumber ? { packingDisplayNumber, packingPlanId } : {}),
    completedAt: tracking.get(id)?.registrationRecheck ? null : completedAt,
    completionSource: tracking.get(id)?.registrationRecheck ? null : completionSource,
    ...dispatchCompletionActions(completion.get(id), tracking.get(id), manualLogen),
    ...(tracking.has(id) ? { tracking: tracking.get(id) } : {}),
    productOrderIds: [...new Set(items.map(item => item.productOrderId))],
    channels: [...new Set(items.map(item => item.provider))].map(provider => ({ provider, label: channelLabel(provider) })),
    productName: items.map(item => item.quantity === 1 ? item.name : `${item.name} ×${item.quantity}`).join(' + '),
  })) };
}

function boardAuditEvidence(result, dispatchJobs, selectedRegisteredAt, fulfillment, audit, tracking) {
  const { date, selectedBatchId, summary } = result;
  const carryoverByDate = new Map();
  const totals = {
    registeredBoxCount: 0, registeredJobCount: dispatchJobs.length,
    readyBoxCount: fulfillment.boxCount, dateReadyBoxCount: fulfillment.boxCount - fulfillment.carriedOverBoxCount,
    carryoverReadyBoxCount: fulfillment.carriedOverBoxCount,
    readyQuantity: fulfillment.groups.reduce((total, group) => total + group.quantity, 0),
    packingBoxCount: fulfillment.groups.reduce((total, group) => total + (group.packingBoxCount ?? group.boxCount), 0),
    awaitingConfirmationBoxCount: fulfillment.awaitingConfirmationBoxCount,
    earlierAwaitingConfirmationBoxCount: 0, excludedEarlierTrackedBoxCount: 0, excludedEarlierCanceledBoxCount: 0,
    heldBoxCount: fulfillment.heldBoxCount, canceledBoxCount: fulfillment.canceledBoxCount, completedBoxCount: fulfillment.completedBoxCount,
    legacyBundleCount: summary.bundleCount, legacyUnpreparedCount: summary.unpreparedCount,
    legacyMissingIdCount: summary.missingIdCount, legacyConflictCount: summary.conflictCount,
  };
  const boxes = [...audit.values()].map(({ box, excluded, problemCodes, items }) => {
    const { id, dispatchNumber, dispatchDate, registeredAt, dispatchState, completedAt, completionSource } = box;
    const earlier = dispatchDate !== date;
    let boardState = completedAt ? 'completed' : dispatchState;
    if (earlier) {
      if (!carryoverByDate.has(dispatchDate)) carryoverByDate.set(dispatchDate, { date: dispatchDate,
        readyBoxCount: 0, awaitingConfirmationBoxCount: 0, heldBoxCount: 0, canceledBoxCount: 0 });
      const counts = carryoverByDate.get(dispatchDate);
      if (dispatchState === 'hold') counts.heldBoxCount++;
      if (dispatchState === 'canceled') counts.canceledBoxCount++;
      if (excluded) {
        totals.excludedEarlierCanceledBoxCount++;
        boardState = 'excluded_earlier_canceled';
      } else if (packingReadyBox(box)) counts.readyBoxCount++;
    } else totals.registeredBoxCount++;
    const label = tracking.get(id);
    const trackingStatus = label?.number || box.invoiceUnpacked ? 'linked' : label?.needsReview ? 'needs_review' : 'no_label_evidence';
    if (label?.needsReview) problemCodes.push('tracking_review');
    return { id, ...(dispatchNumber ? { dispatchNumber } : {}), dispatchDate, registeredAt, dispatchState,
      ...(box.longUnconfirmed ? { longUnconfirmed: true } : {}),
      boardState: box.invoiceUnpacked ? 'invoice_unpacked' : boardState, ...(box.invoiceUnpacked ? { invoiceUnpacked: true } : {}),
      ...(completedAt ? { completedAt, completionSource } : {}), ...(!completedAt && !excluded ? { trackingStatus } : {}),
      itemCount: items.length, quantity: items.reduce((quantity, item) => quantity + item.quantity, 0), items,
      ...(problemCodes.length ? { problemCodes } : {}) };
  });
  return { date, ...(selectedRegisteredAt !== null ? { registeredAt: selectedRegisteredAt } : {}),
    ...(selectedBatchId !== null ? { batchId: selectedBatchId } : {}), dispatchJobs, totals,
    lastCancellationCheckedAt: fulfillment.lastCancellationCheckedAt, carryoverByDate: [...carryoverByDate.values()], boxes };
}

export function shippingBoard(db, date = today(), batchId, registeredAt, { includeCarryover = true, onAudit, manualLogen, channelAccounts } = {}) {
  const [dayStart, dayEnd] = shippingDayRange(date);
  const isToday = date === today();
  const dispatchJobs = db.prepare(`SELECT registered_at AS registeredAt, count(*) AS boxCount
    FROM active_dispatch_boxes WHERE registered_at >= ? AND registered_at < ?
    GROUP BY registered_at ORDER BY registered_at DESC`).all(dayStart, dayEnd);
  const selectedRegisteredAt = registeredAt === undefined ? null : registeredAt;
  if (registeredAt !== undefined && (batchId !== undefined || !dispatchJobs.some(job => job.registeredAt === registeredAt))) {
    throw new Error('선택한 날짜에 속한 출고 작업 하나를 선택해 주세요.');
  }
  const board = prepareBoard(db, date, batchId, { registeredOnly: selectedRegisteredAt !== null });
  const result = finishBoard(board, shipmentInvoiceStates(db, invoiceIds(board)));
  const audit = onAudit ? new Map() : undefined;
  const invoiceUnpackedIds = new Set(isToday && includeCarryover ? activeInvoiceUnpackedBoxIds(db) : []);
  let boxes = [], lastCancellationCheckedAt = null, originalCancellationCheckedAt = null;
  if (board.selectedBatchId === null) {
    const from = selectedRegisteredAt ?? dayStart;
    const to = selectedRegisteredAt === null ? dayEnd : new Date(Date.parse(selectedRegisteredAt) + 1).toISOString();
    const includeBoxIds = includeCarryover && selectedRegisteredAt === null
      ? earlierDispatchBoxIds(db, date, false, [...invoiceUnpackedIds]) : [];
    ({ boxes, lastCancellationCheckedAt } = readDispatchBoxes(db, date, from, to, includeBoxIds, audit, channelAccounts));
    originalCancellationCheckedAt = includeBoxIds.length ? dispatchCancellationStates(db, from, to).lastCheckedAt : lastCancellationCheckedAt;
  }
  const tracking = dispatchBoxTracking(db, boxes.map(box => box.id), { requireLabelEvidence: true, includeLinkedAt: isToday });
  const unconfirmedCutoff = Date.now() - longUnconfirmedAge;
  const revertBlocks = dispatchRevertBlockReasons(db, boxes.map(box => box.id), tracking);
  const confirmation = getDispatchCompletion(db, boxes.filter(box => {
    const label = tracking.get(box.id);
    return ((box.dispatchState !== 'canceled' && !box.completedAt) || label?.registrationRecheck) && (label?.number || label?.addressReview);
  }).map(box => box.id));
  for (const box of boxes) {
    box.canRevertDispatch = !revertBlocks.has(box.id);
    if (tracking.has(box.id)) box.tracking = tracking.get(box.id);
    if (box.tracking?.registrationRecheck) {
      box.completedAt = null;
      box.completionSource = null;
    }
    if (confirmation.has(box.id)) Object.assign(box, dispatchCompletionActions(confirmation.get(box.id), box.tracking, manualLogen));
    if (box.dispatchState === 'hold' && !box.partialCancellation && !box.completedAt && box.tracking?.number
      && box.items.every(item => item.provider === 'coupang') && channelAccounts?.some(a => a.provider === 'coupang')) {
      box.canCheckCoupang = true;
    }
    if (isToday && box.carriedOver && readyBox(box) && box.tracking?.number && Date.parse(box.tracking.linkedAt) <= unconfirmedCutoff) {
      box.longUnconfirmed = true;
    }
    if (invoiceUnpackedIds.has(box.id) && box.dispatchDate <= date && box.dispatchState === 'ready') {
      box.invoiceUnpacked = true;
      box.carriedOver = box.dispatchDate !== date;
    }
  }
  const originalBoxes = boxes.filter(box => box.dispatchDate === date)
    .map(({ dispatchDate, carriedOver, completedAt, completionSource, invoiceUnpacked, ...box }) => box);
  const registered = summarizeDispatch(originalBoxes, originalCancellationCheckedAt);
  registered.groups = sortShippingCards(registered.groups);
  const packingBoxes = isToday ? boxes.filter(box => box.dispatchDate === date || box.invoiceUnpacked || !box.completedAt) : boxes;
  const fulfillment = { ...summarizeDispatch(packingBoxes, lastCancellationCheckedAt, packingReadyBox),
    carriedOverBoxCount: packingBoxes.filter(box => box.carriedOver).length,
    awaitingConfirmationBoxCount: 0,
    awaitingConfirmationGroups: [],
    completedBoxCount: packingBoxes.filter(box => box.completedAt).length };
  const invoiceUnpackedBoxCount = packingBoxes.filter(box => box.invoiceUnpacked).length;
  if (invoiceUnpackedBoxCount) fulfillment.invoiceUnpackedBoxCount = invoiceUnpackedBoxCount;
  if (isToday && includeCarryover && board.selectedBatchId === null && selectedRegisteredAt === null) {
    applyDailyPackingCounts(db, date, fulfillment);
  }
  fulfillment.groups = registeredDisplayGroups(fulfillment);
  onAudit?.(boardAuditEvidence(result, dispatchJobs, selectedRegisteredAt, fulfillment, audit, tracking));
  return { ...result, dispatchJobs, selectedRegisteredAt, registered, fulfillment,
    logenExportableCount: fulfillment.boxes.filter(eligibleForLogenExport).length,
    summary: { ...result.summary, bundleCount: result.summary.bundleCount + fulfillment.boxCount,
      groupCount: result.summary.groupCount + fulfillment.groups.filter(group => group.boxCount > 0).length },
    invoiceState: registered.boxCount ? invoiceSummary([result.invoiceState, 'unavailable']) : result.invoiceState };
}

export function setShippingReadyStock(db, { date, groupKey, quantity } = {}) {
  if (date !== today()) throw new Error('기존 재고는 한국 시간 기준 오늘 출고보드에 입력해 주세요.');
  if (typeof groupKey !== 'string' || !groupKey) throw new Error('재고를 입력할 출고 항목을 지정해 주세요.');
  if (quantity !== null && (!Number.isSafeInteger(quantity) || quantity < 0)) {
    throw new Error('기존 재고를 0 이상의 정수로 입력해 주세요.');
  }
  const group = shippingBoard(db, date).fulfillment.groups.find(group => group.key === groupKey && group.boxCount > 0);
  if (!group) throw new Error('오늘 출고 대상에서 해당 항목을 찾을 수 없습니다.');
  const changed = quantity !== group.readyStock;
  if (changed && quantity === null) {
    db.prepare('DELETE FROM shipping_ready_stock WHERE work_date = ? AND group_key = ?').run(date, groupKey);
  } else if (changed) {
    db.prepare(`INSERT INTO shipping_ready_stock (work_date, group_key, quantity) VALUES (?, ?, ?)
      ON CONFLICT(work_date, group_key) DO UPDATE SET quantity = excluded.quantity`).run(date, groupKey, quantity);
  }
  return { date, groupKey, groupName: group.name, boxCount: group.boxCount,
    ...stockCounts(group.boxCount, quantity, group.additionalProduction), changed };
}

export function setShippingAdditionalProduction(db, { date, groupKey, quantity } = {}) {
  if (date !== today()) throw new Error('추가 생산은 한국 시간 기준 오늘 출고보드에 입력해 주세요.');
  if (typeof groupKey !== 'string' || !groupKey) throw new Error('추가 생산을 입력할 상품을 지정해 주세요.');
  if (quantity !== null && (!Number.isSafeInteger(quantity) || quantity < 0)) {
    throw new Error('추가 생산을 0 이상의 정수로 입력해 주세요.');
  }
  const group = shippingBoard(db, date).fulfillment.groups.find(group => group.key === groupKey);
  if (!group) throw new Error('오늘 출고보드에서 해당 항목을 찾을 수 없습니다.');
  if (!Number.isSafeInteger(group.boxCount + (quantity ?? 0))) throw new Error('추가 생산 수량이 너무 큽니다.');
  const changed = quantity !== group.additionalProduction;
  if (changed && quantity === null) {
    db.prepare('DELETE FROM shipping_additional_production WHERE work_date = ? AND group_key = ?').run(date, groupKey);
  } else if (changed) {
    const { name, skuBarcode, shipmentType, directExchange, components } = group;
    db.prepare(`INSERT INTO shipping_additional_production (work_date, group_key, quantity, group_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(work_date, group_key) DO UPDATE SET quantity = excluded.quantity, group_json = excluded.group_json`)
      .run(date, groupKey, quantity, JSON.stringify({ name, skuBarcode, shipmentType, directExchange, components }));
  }
  return { date, groupKey, groupName: group.name, boxCount: group.boxCount,
    ...stockCounts(group.boxCount, group.readyStock, quantity), changed };
}

function registeredGroups(boxes, isReady) {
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
    if (isReady(box)) group.quantity += quantityInBox;
    group.shipments.push({ boxId: box.id, recipient: box.recipient, phone: box.phone, neighborhood: box.neighborhood,
      ...(box.dispatchNumber ? { dispatchNumber: box.dispatchNumber } : {}),
      ...(box.packingDisplayNumber ? { packingDisplayNumber: box.packingDisplayNumber } : {}),
      channels: salesChannels(box.items.map(item => item.directExchange ? '직접 교환' : item.provider)), quantity: quantityInBox,
      dispatchState: box.dispatchState, dispatchReason: box.dispatchReason, canRevertDispatch: box.canRevertDispatch,
      ...(box.tracking ? { tracking: box.tracking } : {}),
      ...(box.canCheckNaver ? { canCheckNaver: true } : {}),
      ...(box.canCheckCoupang ? { canCheckCoupang: true } : {}),
      ...(box.canCheckLogen ? { canCheckLogen: true } : {}),
      ...(box.canConfirmLogen ? { canConfirmLogen: true } : {}),
      ...(box.partialCancellation ? { partialCancellation: box.partialCancellation } : {}),
      ...(box.partialCancellationCompleted ? { partialCancellationCompleted: true } : {}),
      ...(box.outboundReturn ? { outboundReturn: true } : {}),
      ...(box.canComplete ? { canComplete: true } : {}),
      ...(box.canConfirmAddress ? { canConfirmAddress: true } : {}),
      ...(box.invoiceUnpacked ? { invoiceUnpacked: true } : {}),
      ...(box.longUnconfirmed ? { longUnconfirmed: true } : {}),
      ...(box.dispatchDate ? { dispatchDate: box.dispatchDate, carriedOver: box.carriedOver,
        completedAt: box.completedAt, completionSource: box.completionSource } : {}) });
  }
  return [...groups.values()].map(({ components: entries, ...group }) => {
    const components = entries.map(([product, part]) => ({ ...part, name: mostFrequentName(productNames.get(product)) }))
      .sort((a, b) => Number(!a.skuBarcode) - Number(!b.skuBarcode) || a.name.localeCompare(b.name, 'ko'));
    const types = new Set(components.map(part => part.shipmentType));
    const canceledBoxCount = group.shipments.filter(row => row.dispatchState === 'canceled').length;
    const heldBoxCount = group.shipments.filter(row => row.dispatchState === 'hold').length;
    const invoiceUnpackedBoxCount = group.shipments.filter(row => row.invoiceUnpacked).length;
    return { ...group, components, boxCount: group.shipments.filter(isReady).length,
      ...(invoiceUnpackedBoxCount ? { invoiceUnpackedBoxCount } : {}),
      ...(group.shipments[0].dispatchDate ? { carriedOverBoxCount: group.shipments.filter(row => row.carriedOver).length,
        completedBoxCount: group.shipments.filter(row => row.completedAt).length } : {}),
      totalBoxCount: group.shipments.length, canceledBoxCount, heldBoxCount,
      name: components.map(part => part.quantity === 1 ? part.name : `${part.name} ×${part.quantity}`).join(' + '),
      skuBarcode: components.length === 1 ? components[0].skuBarcode : null,
      shipmentType: types.size === 1 ? components[0].shipmentType : 'mixed',
      ...(components.some(part => part.directExchange) ? { directExchange: true } : {}) };
  });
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
    FROM active_dispatch_boxes WHERE registered_at >= ? AND registered_at < ? GROUP BY date`)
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
