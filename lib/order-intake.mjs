import { isNaverFullCancellation, readOrderChannelStatuses, recordNaverOrderStatuses } from './order-channel-status.mjs';
import { createHash } from 'node:crypto';
import { exchangeReturnHoldSql, intakeSearchKey, intakeWorkDaySql, transaction } from './database.mjs';
import { namingVersion, normalizePreviewNames } from './naming.mjs';
import { barcodeForName, shipmentType, validBarcode } from './sku.mjs';
import { mostFrequentName } from './shipping.mjs';
import { dispatchCompletionActions, getDispatchCompletion } from './dispatch-completion.mjs';
import { dispatchBoxTracking } from './invoices.mjs';
import { parseCoupangOrders } from './coupang-orders.mjs';
import { coupangReferences } from './channels/collection-refs.mjs';
import { coupangDeliveryConflict, syncCoupangDispatch } from './channels/coupang-safety.mjs';
import { parseNaverOrderFile } from './naver-order-file.mjs';
import { packCollectedOrders, registeredOrderQuantities, releasePackingForOrder } from './order-packing.mjs';
import { editableShipping, hasUsableShippingDestination, shippingDetailsFromSource, shippingEditPatch, splitDoorEntryInstruction } from './shipping-contact.mjs';

const text = value => typeof value === 'string' ? value.trim() : '';
const validId = value => typeof value === 'string' && value === value.trim() && value.length <= 150 && /^[A-Za-z0-9_-]+$/.test(value);
export const orderRequestId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const amount = value => Number.isSafeInteger(value) ? value : null;
const timestamp = value => text(value) && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const timeNow = () => new Date().toISOString();
const koreaDay = value => new Date(Date.parse(value) + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
const invalid = message => Object.assign(new Error(message), { status: 400 });
const financialFields = [
  'orderedQuantity', 'unitPrice', 'optionPrice', 'initialProductAmount', 'productAmount', 'initialPaymentAmount', 'paymentAmount',
  'initialProductDiscountAmount', 'productDiscountAmount', 'initialSellerDiscountAmount', 'sellerDiscountAmount', 'platformDiscountAmount',
  'shippingFeeAmount', 'shippingExtraAmount', 'shippingDiscountAmount', 'paymentCommissionAmount', 'saleCommissionAmount',
  'channelCommissionAmount', 'commissionAmount', 'expectedSettlementAmount', 'settlementAmount',
];
const claimsRequiringReview = new Set(['CANCEL_REQUEST', 'CANCELING', 'ADMIN_CANCELING', 'RETURN_REQUEST', 'EXCHANGE_REQUEST', 'COLLECTING',
  'COLLECT_DONE', 'EXCHANGE_REDELIVERING', 'RETURN_HOLD', 'EXCHANGE_HOLD']);
const giftWaitingForAcceptance = 'WAIT_FOR_RECEIVING';
const naverAuditStatuses = new Set(['PAYMENT_WAITING', 'PAYED', 'DELIVERING', 'DELIVERED', 'PURCHASE_DECIDED', 'EXCHANGED',
  'CANCELED', 'RETURNED', 'CANCELED_BY_NOPAYMENT']);
const naverAuditClaimStatuses = new Set([...claimsRequiringReview, 'CANCEL_DONE', 'ADMIN_CANCEL_DONE', 'CANCEL_REJECT',
  'ADMIN_CANCEL_REJECT', 'RETURN_DONE', 'RETURN_REJECT', 'EXCHANGE_DONE', 'EXCHANGE_REJECT', 'PURCHASE_DECISION_HOLDBACK_RELEASE']);

function scope({ provider = 'all', store = 'default' } = {}) {
  if (!['all', 'naver', 'coupang'].includes(provider) || !validId(store)) throw Object.assign(new Error('연결된 판매채널을 확인해 주세요.'), { status: 400 });
  return { provider, store };
}

function validWorkDate(value) {
  const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? timestamp(value + 'T00:00:00Z') : null;
  if (!date || date.slice(0, 10) !== value || value.startsWith('0000')) throw invalid('작업일을 실제 날짜로 입력해 주세요.');
  return value;
}

export function orderManagementDateRange(startDate, endDate, defaultToToday = false) {
  const start = startDate === undefined || startDate === '' ? null : validWorkDate(startDate);
  const end = endDate === undefined || endDate === ''
    ? (start || defaultToToday ? koreaDay(timeNow()) : null) : validWorkDate(endDate);
  if (start && end && start > end) throw invalid('시작일은 종료일보다 늦을 수 없습니다.');
  if (start || !end) return { startDate: start, endDate: end };
  const firstDay = new Date(end + 'T00:00:00Z');
  firstDay.setUTCDate(firstDay.getUTCDate() - 29);
  const firstDate = firstDay.toISOString().slice(0, 10);
  return { startDate: firstDate < '0001-01-01' ? '0001-01-01' : firstDate, endDate: end };
}

function effectiveState(row) {
  if (row.manual_canceled) return 'canceled';
  return row.state === 'pending' && (row.dispatch_hold || row.exchange_hold) ? 'hold' : row.state;
}
const sourceProduct = source => source.content?.productOrder ?? source.productOrder ?? source.columns ?? {};

function shippingSnapshot(sourceJson, shipping) {
  const source = JSON.parse(sourceJson || '{}');
  const holder = source.content?.productOrder?.shippingAddress ? source.content.productOrder
    : source.productOrder?.shippingAddress ? source.productOrder : source;
  const addressFields = { recipient: 'name', phone: 'tel1', baseAddress: 'baseAddress', detailedAddress: 'detailedAddress', postalCode: 'zipCode' };
  for (const [key, field] of Object.entries(addressFields)) {
    if (shipping[key] === undefined) continue;
    const address = holder.shippingAddress ??= {};
    // If the source supplied only a secondary phone, replace that number instead of retaining it on the label.
    const target = key === 'phone' && !text(address.tel1) && text(address.tel2) ? 'tel2' : field;
    address[target] = shipping[key];
  }
  if (shipping.memo !== undefined) {
    source.shippingMemo = shipping.memo;
    sourceProduct(source).shippingMemo = shipping.memo;
  }
  return JSON.stringify(source);
}

function stableJson(value) {
  if (Array.isArray(value)) return value.map(stableJson);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableJson(value[key])]));
  return value;
}

function collectedOrder(incoming, prior, sourceMethod, defaultStore, provider = 'naver') {
  const fromFile = sourceMethod === 'file';
  const channelApi = sourceMethod === 'api';
  const channel = provider === 'coupang' ? '쿠팡' : provider === 'naver' ? '네이버' : '판매채널';
  const productOrderId = incoming?.productOrderId, orderId = incoming?.orderId;
  const quantity = amount(incoming?.quantity ?? incoming?.remainQuantity);
  const status = text(incoming?.status) || (sourceMethod === 'list' ? 'PAYED' : '');
  const placeOrderStatus = text(incoming?.placeOrderStatus) || (sourceMethod === 'list' ? 'NOT_YET' : '');
  const originalName = text(incoming?.originalName) || text(incoming?.productName) || prior?.original_name || '';
  if (!validId(productOrderId) || !validId(orderId) || quantity === null || quantity < 0 || !status || !originalName) {
    throw new Error(`${channel} 상품주문번호·상품명·잔여 수량을 확인할 수 없습니다.`);
  }
  const store = text(incoming.store) || prior?.store || defaultStore;
  if (!validId(store)) throw new Error(`${channel} 주문의 스토어를 확인할 수 없습니다.`);
  const old = prior && JSON.parse(prior.order_json);
  const collectionMethod = fromFile ? 'file' : channelApi ? 'api' : old?.collectionMethod || 'api';
  const financial = { currency: 'KRW' };
  for (const field of financialFields) financial[field] = amount(incoming.financial?.[field]);
  const claimStatus = text(incoming.claimStatus), giftReceivingStatus = text(incoming.giftReceivingStatus);
  let state = fromFile || channelApi ? incoming.state : 'closed';
  if (channelApi && !['pending', 'hold', 'unverified', 'closed'].includes(state)) state = 'unverified';
  if (!fromFile && !channelApi && status === 'PAYED' && quantity > 0) {
    const confirmed = placeOrderStatus === 'OK' && (sourceMethod === 'detail' || collectionMethod === 'file');
    if (!placeOrderStatus) state = 'unverified';
    else if (placeOrderStatus === 'NOT_YET' || confirmed) {
      const held = claimsRequiringReview.has(claimStatus) || giftReceivingStatus === giftWaitingForAcceptance
        || (confirmed || collectionMethod === 'file') && Boolean(text(incoming.trackingNumber));
      state = held ? 'hold' : 'pending';
    }
  }
  return { store, productOrderId, orderId, collectionMethod, state, quantity, status, placeOrderStatus, claimStatus, giftReceivingStatus,
    claimType: text(incoming.claimType), originalName,
    productName: text(incoming.productName) || originalName,
    optionName: typeof incoming.optionName === 'string' && (incoming.optionName || incoming.productName || sourceMethod === 'list')
      ? incoming.optionName.trim() : prior?.option_name || '',
    orderedAt: timestamp(incoming.orderedAt) || prior?.ordered_at || null,
    paidAt: timestamp(incoming.paidAt) || prior?.paid_at || null,
    changedAt: timestamp(incoming.changedAt),
    externalProductId: text(incoming.externalProductId) || old?.externalProductId || '',
    originalProductId: text(incoming.originalProductId) || old?.originalProductId || '',
    externalOptionId: text(incoming.externalOptionId) || old?.externalOptionId || '',
    sellerProductCode: text(incoming.sellerProductCode) || old?.sellerProductCode || '',
    sellerOptionCode: text(incoming.sellerOptionCode) || old?.sellerOptionCode || '',
    shippingGroupId: text(incoming.shippingGroupId) || old?.shippingGroupId || '',
    ...(fromFile ? { nativeProductOrderId: incoming.nativeProductOrderId || null, sourceBarcode: incoming.sourceBarcode } : {}),
    ...(channelApi ? {
      apiProductOrderId: incoming.apiProductOrderId || productOrderId,
      nativeProductOrderId: incoming.nativeProductOrderId || old?.nativeProductOrderId || null,
      sourceBarcode: incoming.sourceBarcode || old?.sourceBarcode || '',
      billingGroupId: old?.billingGroupId || old?.shippingGroupId || text(incoming.shippingGroupId),
      holdReason: text(incoming.holdReason), sequenceNo: incoming.sequenceNo,
      validQuantity: incoming.validQuantity, channelShipmentType: text(incoming.shipmentType), invoiceUploaded: incoming.invoiceUploaded,
      bundleIssue: incoming.bundleIssue, ambiguous: incoming.ambiguous,
      shippingCount: incoming.shippingCount, holdCountForCancel: incoming.holdCountForCancel, cancelCount: incoming.cancelCount,
      trackingNumber: text(incoming.trackingNumber), deliveryCompanyCode: text(incoming.deliveryCompanyCode),
      splitShipping: incoming.splitShipping, ableSplitShipping: incoming.ableSplitShipping,
    } : {}),
    financial,
  };
}

const scopedItems = (db, { provider, store }, confirmedSince = null) => db.prepare(`SELECT o.*, (${exchangeReturnHoldSql}) AS exchange_hold
  FROM order_intake_items o LEFT JOIN order_exchanges e ON e.order_item_id = o.id
  WHERE o.is_deleted = 0 AND (? = 'all' OR o.provider = ?) AND (? = 'default' OR o.store = ?)
    AND (o.state <> 'closed' OR (o.last_seen_at >= ? AND o.provider = 'naver'
      AND o.source_method = 'detail' AND o.manual_canceled = 0
      AND json_extract(o.order_json, '$.collectionMethod') = 'api'
      AND json_extract(o.order_json, '$.status') = 'PAYED' AND json_extract(o.order_json, '$.placeOrderStatus') = 'OK'
      AND o.quantity > COALESCE((SELECT sum(d.quantity) FROM active_dispatch_items d WHERE d.order_item_id = o.id), 0)))
  ORDER BY COALESCE(o.paid_at, o.ordered_at, o.first_seen_at) DESC, o.id DESC`).all(provider, provider, store, store, confirmedSince);

function publicOrder(row, registeredQuantity = 0) {
  const { state, ...data } = JSON.parse(row.order_json);
  if (row.provider === 'coupang' && row.dispatch_hold && row.shipping_override_json && !data.holdReason) {
    data.holdReason = '직원 수정 배송지와 쿠팡 원본을 대조한 뒤 배송 정보에서 출고 보류를 해제해 주세요.';
  }
  if (row.provider === 'coupang' && row.state === 'unverified') data.holdReason = '쿠팡 주문 상세를 확인할 수 없습니다. 다시 수집해 주세요.';
  const totalCost = row.unit_cost_krw === null ? null : row.unit_cost_krw * row.quantity;
  return { ...data, id: row.id, provider: row.provider, state: effectiveState(row), sourceMethod: row.source_method,
    sourceQuantity: row.quantity, registeredQuantity, quantity: Math.max(0, row.quantity - registeredQuantity),
    cleanedName: row.cleaned_name, namingStatus: row.naming_status, namingNote: row.naming_note, namingSource: row.naming_source,
    skuBarcode: row.sku_barcode, manualSkuBarcode: row.manual_sku_barcode,
    cost: { unitCost: row.unit_cost_krw, effectiveDate: row.cost_effective_date,
      totalCost: Number.isSafeInteger(totalCost) ? totalCost : null },
    firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at, reviewVersion: String(row.review_revision) };
}

function managedOrder(row, registeredQuantity, source) {
  const address = shippingDetailsFromSource(source), shipping = editableShipping(address);
  const order = publicOrder(row, registeredQuantity);
  const canceled = /^(?:CANCELED|CANCELLED|CANCELED_BY_NOPAYMENT|취소|취소완료)$/.test(order.status)
    || (row.quantity === 0 && /^(?:CANCEL_DONE|ADMIN_CANCEL_DONE)$/.test(order.claimStatus));
  const manuallyCanceled = Boolean(row.manual_canceled);
  const doorEntrySuggestion = order.state === 'pending' && !order.naverAddressRefreshPending && !registeredQuantity
    ? splitDoorEntryInstruction(address) : null;
  return { ...order, workDate: row.work_date || koreaDay(row.first_seen_at), recipient: shipping.recipient, shipping, canceled, manuallyCanceled,
    canManuallyCancel: manuallyCanceled || !canceled && (row.state !== 'closed' || registeredQuantity > 0),
    dispatchHeld: Boolean(row.dispatch_hold), canEditDelivery: !manuallyCanceled && row.state !== 'closed' && registeredQuantity === 0,
    ...(doorEntrySuggestion ? { doorEntrySuggestion } : {}),
    exchangeEligible: registeredQuantity > 0 && !manuallyCanceled && !canceled, exchangeCount: row.exchange_count || 0,
    ...(row.exchange_id == null ? {} : { exchangeId: row.exchange_id, exchangeRecovery: row.exchange_recovery,
      exchangeOriginalOrderId: row.exchange_original_order, exchangeOriginalProductOrderId: row.exchange_original_product,
      exchangeAwaitingReturn: Boolean(row.exchange_hold) }) };
}

function shippingGroups(orders) {
  const groups = new Map();
  let quantity = 0, attentionQuantity = 0;
  for (const order of orders) {
    const name = order.cleanedName || order.originalName, type = order.shipmentType || shipmentType(name, order.originalName);
    const unprepared = !order.cleanedName, needsAttention = unprepared || order.namingStatus === 'attention' || !order.skuBarcode;
    const key = JSON.stringify([order.skuBarcode ? 'sku' : 'name', order.skuBarcode || name, type]);
    if (!groups.has(key)) groups.set(key, { key, name, skuBarcode: order.skuBarcode, shipmentType: type,
      needsAttention: false, unprepared: false, count: 0, shipments: [], names: new Map() });
    const group = groups.get(key);
    group.needsAttention ||= needsAttention;
    group.unprepared ||= unprepared;
    group.count += order.quantity;
    group.names.set(name, (group.names.get(name) || 0) + 1);
    group.shipments.push({ id: order.id, productOrderId: order.productOrderId, orderId: order.orderId, store: order.store,
      provider: order.provider, quantity: order.quantity, note: order.namingNote });
    quantity += order.quantity;
    if (needsAttention) attentionQuantity += order.quantity;
  }
  return { quantity, attentionQuantity, groups: [...groups.values()].map(({ names, ...group }) => ({ ...group, name: mostFrequentName(names) }))
    .sort((a, b) => Number(a.needsAttention) - Number(b.needsAttention) || b.count - a.count || a.name.localeCompare(b.name, 'ko')) };
}

function intakeResult(db, selected, orders) {
  const sync = db.prepare('SELECT * FROM order_intake_syncs WHERE provider = ? AND store = ?');
  const providers = Object.fromEntries(['naver', 'coupang'].map(provider => {
    const run = sync.get(provider, selected.store);
    return [provider, { from: run?.range_from ?? null, to: run?.range_to ?? null, updatedAt: run?.updated_at ?? null }];
  }));
  const run = providers[selected.provider === 'all' ? 'naver' : selected.provider];
  const updatedAt = selected.provider === 'all' ? [providers.naver.updatedAt, providers.coupang.updatedAt].filter(Boolean).sort().at(-1) ?? null : run.updatedAt;
  const pending = orders.filter(order => order.state === 'pending' && order.quantity > 0);
  const { groups, quantity, attentionQuantity } = shippingGroups(pending);
  return { ...selected, from: run.from, to: run.to, updatedAt, collectedAt: updatedAt, providers, orders, groups,
    summary: { orderCount: new Set(pending.map(order => JSON.stringify([order.provider, order.store, order.orderId]))).size,
      rowCount: pending.length, quantity, attentionQuantity, groupCount: groups.length,
      pendingCount: pending.filter(order => order.namingStatus === 'pending').length,
      heldCount: orders.filter(order => order.state === 'hold').length,
      unverifiedCount: orders.filter(order => order.state === 'unverified').length } };
}

export function getOrderIntake(db, options) {
  const selected = scope(options), registered = registeredOrderQuantities(db);
  const orders = scopedItems(db, selected).map(row => publicOrder(row, registered.get(row.id) || 0))
    .filter(order => order.state !== 'canceled' && (order.quantity > 0 || (order.state !== 'pending' && order.registeredQuantity === 0)));
  return intakeResult(db, selected, orders);
}

function registeredBoxesForOrders(db, orders, dispatchBoxIds, manualLogen) {
  const orderIds = orders.filter(order => order.registeredQuantity > 0).map(order => order.id);
  if (!orderIds.length) return [];
  const rows = db.prepare(`SELECT b.id, b.packing_box_id, b.dispatch_number, b.recipient, b.contact_phone, b.shipping_memo, b.shipping_json,
    i.order_item_id, i.quantity, s.source_json
    FROM active_dispatch_boxes b JOIN order_dispatch_items i ON i.dispatch_box_id = b.id
    LEFT JOIN order_intake_snapshots s ON s.id = (
      SELECT saved.id FROM order_intake_snapshots saved WHERE saved.item_id = (
        SELECT min(first.order_item_id) FROM order_dispatch_items first WHERE first.dispatch_box_id = b.id
      ) AND saved.recorded_at <= b.registered_at ORDER BY saved.recorded_at DESC, saved.id DESC LIMIT 1
    )
    WHERE b.id IN (SELECT dispatch_box_id FROM order_dispatch_items WHERE order_item_id IN (SELECT value FROM json_each(?)))
    AND (? IS NULL OR b.id IN (SELECT value FROM json_each(?)))
    ORDER BY b.id, i.order_item_id`).all(JSON.stringify(orderIds), dispatchBoxIds ?? null, dispatchBoxIds ?? null);
  const boxes = new Map();
  for (const row of rows) {
    if (!boxes.has(row.id)) {
      const address = row.shipping_json ? JSON.parse(row.shipping_json) : shippingDetailsFromSource(JSON.parse(row.source_json || '{}'));
      const shipping = editableShipping(address);
      shipping.recipient = row.recipient || shipping.recipient;
      shipping.phone = row.contact_phone || shipping.phone;
      shipping.memo = row.shipping_memo ?? shipping.memo;
      boxes.set(row.id, { id: row.id, packingBoxId: row.packing_box_id, ...(row.dispatch_number ? { dispatchNumber: row.dispatch_number } : {}),
        shipping, hasDeliveryOverride: Boolean(row.shipping_json), items: [] });
    }
    boxes.get(row.id).items.push({ orderItemId: row.order_item_id, quantity: row.quantity });
  }
  const states = getDispatchCompletion(db, [...boxes.keys()]);
  const tracking = dispatchBoxTracking(db, [...boxes.keys()]);
  return [...boxes.values()].map(box => {
    const state = states.get(box.id);
    const { registeredAt, completedAt, source } = state;
    const canceledProductOrderIds = (state.partialProof ?? state.naverProof)?.canceledProductOrderIds;
    return { ...box, registeredAt, completedAt, ...(canceledProductOrderIds ? { canceledProductOrderIds } : {}), completionSource: source, ...dispatchCompletionActions(state, tracking.get(box.id), manualLogen),
      ...(tracking.has(box.id) ? { tracking: tracking.get(box.id) } : {}) };
  });
}

export function getOrderManagement(db, { workDate, startDate = null, endDate = null, recipient, keyword, orderNumber, dispatchBoxIds, manualLogen, ...options } = {}) {
  const date = !startDate && !endDate && workDate !== undefined && workDate !== '' ? validWorkDate(workDate) : null;
  if (recipient !== undefined && (typeof recipient !== 'string' || recipient.length > 100)) {
    throw invalid('검색할 수취인 이름을 확인해 주세요.');
  }
  if (orderNumber !== undefined && (typeof orderNumber !== 'string' || orderNumber.length > 150)) {
    throw invalid('검색할 주문번호를 확인해 주세요.');
  }
  if (keyword !== undefined && (typeof keyword !== 'string' || keyword.length > 100)) {
    throw invalid('검색어를 100자 이하로 입력해 주세요.');
  }
  const selected = scope(options), search = intakeSearchKey(recipient), term = intakeSearchKey(keyword);
  const number = text(orderNumber);
  const today = date || startDate || endDate || search || term || number || dispatchBoxIds !== undefined ? null : koreaDay(timeNow());
  const boxIds = dispatchBoxIds === undefined ? null : JSON.stringify(dispatchBoxIds);
  const registeredQuantity = `COALESCE((SELECT sum(d.quantity) FROM active_dispatch_items d WHERE d.order_item_id = o.id), 0)`;
  const dayFilter = date ? `AND ${intakeWorkDaySql} = $date` : today ? `AND (
    ${intakeWorkDaySql} = $today OR (${intakeWorkDaySql} < $today AND o.state <> 'closed'
      AND o.manual_canceled = 0 AND (o.quantity > ${registeredQuantity}
        OR (o.provider='coupang' AND o.source_method='api' AND o.state IN ('hold','unverified') AND ${registeredQuantity}=0))))` : '';
  const rows = db.prepare(`SELECT o.*, s.source_json, ${registeredQuantity} AS registered_quantity,
      CASE WHEN o.provider='coupang' AND o.dispatch_hold=1 AND o.shipping_override_json IS NOT NULL
        THEN (SELECT raw.source_json FROM order_intake_snapshots raw WHERE raw.item_id=o.id AND raw.source_method<>'manual'
          ORDER BY raw.id DESC LIMIT 1) END AS channel_source,
      e.id AS exchange_id, e.recovery AS exchange_recovery, (${exchangeReturnHoldSql}) AS exchange_hold,
      (SELECT p.order_id FROM order_intake_items p WHERE p.id = e.original_item_id) AS exchange_original_order,
      (SELECT p.product_order_id FROM order_intake_items p WHERE p.id = e.original_item_id) AS exchange_original_product,
      (SELECT count(*) FROM order_exchanges child WHERE child.original_item_id = o.id) AS exchange_count
    FROM order_intake_items o LEFT JOIN order_exchanges e ON e.order_item_id = o.id
    LEFT JOIN order_intake_snapshots s ON s.id = (
      SELECT id FROM order_intake_snapshots WHERE item_id = o.id ORDER BY recorded_at DESC, id DESC LIMIT 1
    ) WHERE o.is_deleted = 0 AND ($provider = 'all' OR o.provider = $provider) AND ($store = 'default' OR o.store = $store)
    ${dayFilter}
    AND ($boxIds IS NULL OR o.id IN (SELECT order_item_id FROM active_dispatch_items
      WHERE dispatch_box_id IN (SELECT value FROM json_each($boxIds))))
    AND ($startDate IS NULL OR ${intakeWorkDaySql} >= $startDate)
    AND ($endDate IS NULL OR ${intakeWorkDaySql} <= $endDate)
    AND ($number = '' OR o.product_order_id = $number OR o.order_id = $number)
    AND ($search = '' OR instr(intake_recipient_key(s.source_json), $search) > 0)
    AND ($term = '' OR instr(intake_recipient_key(s.source_json), $term) > 0
      OR instr(intake_text_key(o.original_name), $term) > 0 OR instr(intake_text_key(o.cleaned_name), $term) > 0
      OR instr(intake_text_key(json_extract(o.order_json, '$.productName')), $term) > 0
      OR EXISTS (SELECT 1 FROM active_dispatch_items item JOIN active_dispatch_boxes b ON b.id = item.dispatch_box_id
        WHERE item.order_item_id = o.id AND instr(intake_text_key(b.recipient), $term) > 0
        AND ($boxIds IS NULL OR b.id IN (SELECT value FROM json_each($boxIds)))))
    ORDER BY COALESCE(o.paid_at, o.ordered_at, o.first_seen_at) DESC, o.id DESC`)
    .all({ ...selected, search, term, number, boxIds, startDate, endDate, ...(date ? { date } : {}), ...(today ? { today } : {}) });
  const channelStatuses = readOrderChannelStatuses(db, rows.map(row => row.id));
  const orders = rows.map(row => ({ ...managedOrder(row, row.registered_quantity, JSON.parse(row.source_json || '{}')),
    ...(row.channel_source ? { channelShipping: editableShipping(shippingDetailsFromSource(JSON.parse(row.channel_source))) } : {}),
    ...(channelStatuses.has(row.id) ? { channelStatus: channelStatuses.get(row.id) } : {}) }));
  return { ...intakeResult(db, selected, orders), workDate: date, dispatchBoxes: registeredBoxesForOrders(db, orders, boxIds, manualLogen) };
}

function optionIdentity(order) {
  const product = order.externalProductId || order.originalProductId;
  const option = order.sellerOptionCode || order.externalOptionId;
  return product && (option || !order.optionName) ? JSON.stringify([product, option]) : null;
}

function skuCostLookup(db) {
  return db.prepare(`SELECT effective_date, unit_cost_krw FROM sku_costs
    WHERE barcode = ? AND effective_date <= ? ORDER BY effective_date DESC LIMIT 1`);
}

export function refreshIntakeSkus(db) {
  const records = db.prepare(`SELECT * FROM order_intake_items WHERE is_deleted = 0 AND (state <> 'closed'
    OR (sku_barcode IS NOT NULL AND unit_cost_krw IS NULL) OR manual_sku_barcode IS NOT NULL)`).all();
  const activeSku = db.prepare('SELECT barcode FROM sku_products WHERE barcode = ? AND enabled = 1');
  const lookupCost = skuCostLookup(db);
  const change = db.prepare(`UPDATE order_intake_items SET sku_barcode = ?, unit_cost_krw = ?, cost_effective_date = ?,
    review_revision = review_revision + 1 WHERE id = ?`);
  const approved = new Map();
  for (const row of records) {
    if (!row.manual_sku_barcode || row.naming_status !== 'confirmed') continue;
    const identity = optionIdentity(JSON.parse(row.order_json));
    if (!identity) continue;
    const key = JSON.stringify([row.provider, row.store, identity]);
    if (!approved.has(key)) approved.set(key, new Set());
    approved.get(key).add(row.manual_sku_barcode);
  }
  for (const row of records) {
    const order = JSON.parse(row.order_json), identity = optionIdentity(order);
    const approvedCodes = approved.get(JSON.stringify([row.provider, row.store, identity]));
    const sourceCode = order.sourceBarcode || order.sellerOptionCode || (order.optionName ? '' : order.sellerProductCode);
    const sourceSku = validBarcode(sourceCode) ? activeSku.get(sourceCode)?.barcode : null;
    const approvedSku = approvedCodes?.size === 1 ? activeSku.get([...approvedCodes][0])?.barcode : null;
    const linkedSku = row.manual_sku_barcode || (row.provider === 'manual' ? null : approvedSku || sourceSku || barcodeForName(row.cleaned_name, db));
    if (row.state === 'closed' && row.sku_barcode !== linkedSku) continue;
    const date = order.paidAt || order.orderedAt;
    const orderDate = row.provider === 'manual' ? row.work_date : date ? koreaDay(date) : null;
    const cost = linkedSku === row.sku_barcode && row.unit_cost_krw !== null
      ? { unit_cost_krw: row.unit_cost_krw, effective_date: row.cost_effective_date }
      : linkedSku && orderDate ? lookupCost.get(linkedSku, orderDate) : null;
    const unitCost = cost?.unit_cost_krw ?? null, effectiveDate = cost?.effective_date ?? null;
    if (row.sku_barcode !== linkedSku || row.unit_cost_krw !== unitCost || row.cost_effective_date !== effectiveDate) {
      change.run(linkedSku, unitCost, effectiveDate, row.id);
    }
  }
}

function manualShipping(shipping) {
  const delivery = shippingEditPatch(shipping);
  const { recipient, phone, baseAddress, detailedAddress = '', postalCode = '' } = delivery;
  if (!recipient || !baseAddress || /[*＊●•\0]/u.test(recipient + baseAddress + detailedAddress + postalCode)
    || typeof phone !== 'string' || !/^\+?[0-9() .-]+$/.test(phone) || !/^\d{7,15}$/.test(phone.replace(/\D/g, ''))) {
    throw invalid('수취인, 전화번호, 주소를 확인해 주세요.');
  }
  return delivery;
}

function manualProduct(product) {
  const barcode = text(product?.barcode), name = text(product?.name), quantity = product?.quantity;
  if (Boolean(barcode) === Boolean(name) || (barcode && !validBarcode(barcode)) || name.length > 500 || name.includes('\0')
    || !Number.isSafeInteger(quantity) || quantity < 1) {
    throw invalid('등록 상품 또는 임의 상품·세트 중 하나와 수량을 입력해 주세요.');
  }
  return { barcode, name, quantity };
}

function manualPayment(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw invalid('입금액을 0원 이상의 정수로 입력해 주세요.');
  return value;
}

export function createManualOrder(db, { workDate, requestId, shipping, product, paymentAmount } = {}, onTarget, { exchange = false } = {}) {
  if (typeof requestId !== 'string' || !orderRequestId.test(requestId)) throw invalid('수동 주문 등록 요청 번호를 확인해 주세요.');
  const { recipient, phone, baseAddress, detailedAddress = '', postalCode = '', memo = '' } = manualShipping(shipping);
  const { barcode, name, quantity } = manualProduct(product);
  if (!exchange) manualPayment(paymentAmount);

  const orderId = (exchange ? 'X-' : 'M-') + requestId.toLowerCase();
  const sourceMethod = exchange ? 'exchange_entry' : 'manual_entry';
  const get = db.prepare("SELECT * FROM order_intake_items WHERE provider = 'manual' AND store = 'default' AND product_order_id = ?");
  return transaction(db, () => {
    const now = timeNow(), prior = get.get(orderId), date = validWorkDate(workDate ?? prior?.work_date ?? koreaDay(now));
    const shippingAddress = { name: recipient, tel1: phone, baseAddress, detailedAddress, zipCode: postalCode };
    const hash = createHash('sha256').update(JSON.stringify([date, shippingAddress, memo, barcode, name, quantity, paymentAmount])).digest('hex');
    if (prior) {
      onTarget?.(prior.id, false);
      if (prior.is_deleted || prior.source_hash !== hash) throw Object.assign(new Error('같은 등록 요청으로 이미 저장한 주문이 있습니다. 입력을 확인해 주세요.'), { status: 409 });
      const latest = db.prepare('SELECT source_json FROM order_intake_snapshots WHERE item_id = ? ORDER BY id DESC LIMIT 1').get(prior.id);
      return { order: managedOrder(prior, registeredOrderQuantities(db).get(prior.id) || 0, JSON.parse(latest.source_json)), created: false };
    }
    const sku = barcode && db.prepare('SELECT name FROM sku_products WHERE barcode = ? AND enabled = 1').get(barcode);
    if (barcode && !sku) throw invalid('등록된 상품의 바코드를 확인해 주세요.');
    const productName = sku?.name || name;
    const cost = barcode ? skuCostLookup(db).get(barcode, date) : null;
    const source = { shippingAddress, shippingMemo: memo };
    const order = { store: 'default', orderId, productOrderId: orderId, collectionMethod: exchange ? 'exchange' : 'manual', status: 'ENTERED',
      orderedAt: now, paidAt: null, originalName: productName, productName, optionName: '',
      ...(exchange ? { shipmentType: 'exchange' } : {}),
      financial: { currency: 'KRW', orderedQuantity: quantity, paymentAmount: exchange ? null : paymentAmount,
        expectedSettlementAmount: null, settlementAmount: null } };
    const { lastInsertRowid } = db.prepare(`INSERT INTO order_intake_items
      (provider, store, product_order_id, order_id, state, quantity, ordered_at, original_name, product_name, option_name,
        order_json, source_hash, source_method, first_seen_at, last_seen_at, work_date,
        cleaned_name, naming_status, naming_source, sku_barcode, manual_sku_barcode, unit_cost_krw, cost_effective_date)
      VALUES ('manual', 'default', ?, ?, 'pending', ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, 'confirmed', 'manual', ?, ?, ?, ?)`)
      .run(orderId, orderId, quantity, now, productName, productName, JSON.stringify(order), hash, sourceMethod, now, now, date,
        productName, barcode || null, barcode || null, cost?.unit_cost_krw ?? null, cost?.effective_date ?? null);
    db.prepare('INSERT INTO order_intake_snapshots (item_id, source_method, source_json, recorded_at) VALUES (?, ?, ?, ?)')
      .run(lastInsertRowid, sourceMethod, JSON.stringify(source), now);
    onTarget?.(lastInsertRowid, true);
    return { order: managedOrder(get.get(orderId), 0, source), created: true };
  });
}

export function reviseManualOrder(db, id, input = {}) {
  const { expected, shipping, product, paymentAmount } = input;
  if (Object.keys(input).some(key => !['expected', 'shipping', 'product', 'paymentAmount'].includes(key))
    || (shipping === undefined && product === undefined && paymentAmount === undefined)) {
    throw invalid('수정할 수동 주문 정보를 확인해 주세요.');
  }
  return transaction(db, () => {
    const get = db.prepare(`SELECT * FROM order_intake_items WHERE id = ? AND is_deleted = 0
      AND provider = 'manual' AND source_method = 'manual_entry'`);
    const prior = get.get(id);
    if (!prior) throw Object.assign(new Error('수정할 수동 주문을 찾을 수 없습니다.'), { status: 404 });
    if (expected !== String(prior.review_revision) || prior.manual_canceled || prior.state === 'closed') {
      throw Object.assign(new Error('주문 상태가 변경되었습니다. 다시 불러온 뒤 수정해 주세요.'), { status: 409 });
    }
    const registered = registeredOrderQuantities(db).get(id) || 0;
    if (registered && (shipping !== undefined || product !== undefined)) {
      throw Object.assign(new Error('출고 등록한 수동 주문은 입금액만 수정할 수 있습니다.'), { status: 409 });
    }
    const latest = db.prepare('SELECT source_json FROM order_intake_snapshots WHERE item_id = ? ORDER BY id DESC LIMIT 1').get(id);
    let source = latest.source_json;
    const before = managedOrder(prior, registered, JSON.parse(source));
    const order = JSON.parse(prior.order_json);
    let { quantity, cleaned_name: cleaned, sku_barcode: barcode, shipping_override_json: override } = prior;
    if (paymentAmount !== undefined) order.financial.paymentAmount = manualPayment(paymentAmount);
    if (product !== undefined) {
      if (!product || !Object.keys(product).length || Object.keys(product).some(key => !['barcode', 'name', 'quantity'].includes(key))) {
        throw invalid('수정할 상품과 수량을 확인해 주세요.');
      }
      const replace = product.barcode !== undefined || product.name !== undefined;
      const selected = manualProduct(replace ? { quantity, ...product } : { name: cleaned, quantity: product.quantity });
      quantity = order.financial.orderedQuantity = selected.quantity;
      if (replace) {
        barcode = selected.barcode || null;
        const sku = barcode && db.prepare('SELECT name FROM sku_products WHERE barcode = ? AND enabled = 1').get(barcode);
        if (barcode && !sku) throw invalid('등록된 상품의 바코드를 확인해 주세요.');
        cleaned = order.productName = sku?.name || selected.name;
      }
    }
    const fields = shipping === undefined ? before.shipping : manualShipping({ ...before.shipping, ...shippingEditPatch(shipping) });
    const changed = Object.keys(fields).filter(key => fields[key] !== before.shipping[key]);
    if ((quantity !== prior.quantity || changed.some(key => key !== 'memo' && key !== 'phone'))
      && db.prepare(`SELECT 1 FROM order_packing_items i JOIN order_packing_boxes b ON b.id = i.box_id
        WHERE i.order_item_id = ? AND b.removed_revision IS NULL`).get(id)) {
      throw Object.assign(new Error('수량·수취인·주소를 변경하려면 저장한 포장을 먼저 풀어 주세요.'), { status: 409 });
    }
    const data = JSON.stringify(order);
    if (!changed.length && data === prior.order_json && cleaned === prior.cleaned_name && barcode === prior.sku_barcode) return before;
    const now = timeNow();
    if (changed.length) {
      override = JSON.stringify(fields);
      source = shippingSnapshot(source, fields);
      db.prepare('INSERT INTO order_intake_snapshots (item_id, source_method, source_json, recorded_at) VALUES (?, ?, ?, ?)')
        .run(id, 'manual', source, now);
    }
    if (barcode !== prior.sku_barcode) {
      const cost = barcode && skuCostLookup(db).get(barcode, prior.work_date);
      db.prepare(`UPDATE order_intake_items SET manual_sku_barcode = ?, sku_barcode = ?, unit_cost_krw = ?,
        cost_effective_date = ? WHERE id = ?`).run(barcode, barcode, cost?.unit_cost_krw ?? null, cost?.effective_date ?? null, id);
    }
    db.prepare(`UPDATE order_intake_items SET order_json = ?, product_name = ?, cleaned_name = ?, quantity = ?,
      shipping_override_json = ?, review_revision = review_revision + 1 WHERE id = ?`)
      .run(data, order.productName, cleaned, quantity, override, id);
    const after = managedOrder(get.get(id), registered, JSON.parse(source));
    db.prepare('INSERT INTO order_intake_reviews (item_id, before_json, after_json, recorded_at) VALUES (?, ?, ?, ?)')
      .run(id, JSON.stringify(before), JSON.stringify(after), now);
    return after;
  });
}

const busy = new WeakSet();

export async function whileIdle(db, action) {
  if (busy.has(db)) throw Object.assign(new Error('주문 가져오기 또는 상품명 정리 중입니다.'), { status: 409 });
  busy.add(db);
  try { return await action(); }
  finally { busy.delete(db); }
}

export function saveCollection(db, selected, snapshot, missing, details, workDate, onCollected, firstSource = 'list', audit, detailStartedAt) {
  const now = timeNow(), { provider, store } = selected;
  const fileImport = firstSource === 'file';
  const naverFile = fileImport && provider === 'naver';
  const refs = provider === 'coupang' && coupangReferences(db, store, snapshot.orders, fileImport);
  const channel = provider === 'coupang' ? '쿠팡' : '네이버';
  const collection = { added: 0, updated: 0, unchanged: 0, unverified: 0 };
  const newIds = [];
  const orderItemIds = new Set();
  const byIdentity = db.prepare('SELECT * FROM order_intake_items WHERE provider = ? AND store = ? AND product_order_id = ?');
  const byProduct = db.prepare('SELECT * FROM order_intake_items WHERE provider = ? AND product_order_id = ?');
  const add = db.prepare(`INSERT INTO order_intake_items (provider, store, product_order_id, order_id, state,
    quantity, ordered_at, paid_at, original_name, product_name, option_name, order_json, source_hash, source_method, first_seen_at, last_seen_at, work_date)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const update = db.prepare(`UPDATE order_intake_items SET store = ?, order_id = ?, state = ?, quantity = ?, ordered_at = ?, paid_at = ?,
    original_name = ?, product_name = ?, option_name = ?, order_json = ?, source_hash = ?, source_method = ?, last_seen_at = ?,
    cleaned_name = ?, naming_status = ?, naming_note = ?, naming_source = ?, naming_version = ?, shipping_override_json = ?,
    review_revision = review_revision + 1 WHERE id = ?`);
  const seen = db.prepare('UPDATE order_intake_items SET last_seen_at = ? WHERE id = ?');
  const unverified = db.prepare(`UPDATE order_intake_items SET state = 'unverified', review_revision = review_revision + 1
    WHERE id = ? AND is_deleted = 0 AND state NOT IN ('closed', 'unverified')`);
  const addSnapshot = db.prepare('INSERT INTO order_intake_snapshots (item_id, source_method, source_json, recorded_at) VALUES (?, ?, ?, ?)');
  const olderFile = fileImport && !naverFile && db.prepare(`SELECT 1 FROM order_intake_snapshots
    WHERE item_id = ? AND source_method = 'file' AND json_extract(source_json,'$.evidenceHash') = ? LIMIT 1`);
  const addSync = db.prepare(`INSERT INTO order_intake_syncs (provider, store, range_from, range_to, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(provider, store) DO UPDATE SET
      range_from = CASE WHEN ? THEN order_intake_syncs.range_from ELSE excluded.range_from END,
      range_to = CASE WHEN ? THEN order_intake_syncs.range_to ELSE excluded.range_to END, updated_at = excluded.updated_at`);

  function remember(incoming, disposition, reasonCode, orderItemId, observedStore = text(incoming.store) || store) {
    if (!audit) return;
    const { productOrderId, orderId, status, placeOrderStatus, claimStatus, giftReceivingStatus } = incoming;
    if (!validId(productOrderId) || !validId(orderId) || !validId(observedStore)) return;
    const entry = { provider, store: observedStore, productOrderId, orderId, disposition,
      ...(orderItemId ? { orderItemId } : {}), ...(reasonCode ? { reasonCode } : {}) };
    const quantity = amount(incoming.remainQuantity ?? incoming.quantity);
    if (naverAuditStatuses.has(status)) entry.externalStatus = status;
    if (['NOT_YET', 'OK'].includes(placeOrderStatus)) entry.externalPlaceOrderStatus = placeOrderStatus;
    if (naverAuditClaimStatuses.has(claimStatus)) entry.externalClaimStatus = claimStatus;
    if (['WAIT_FOR_RECEIVING', 'RECEIVED'].includes(giftReceivingStatus)) entry.externalGiftReceivingStatus = giftReceivingStatus;
    if (quantity !== null && quantity >= 0) entry.externalRemainQuantity = quantity;
    audit.orders.push(entry);
  }

  function save(incoming, source, prior) {
    if (provider === 'naver' && !fileImport && text(incoming.giftReceivingStatus) === giftWaitingForAcceptance) {
      remember(incoming, 'excluded', 'gift_acceptance_pending', prior?.id, prior?.store);
      return;
    }
    const incomingStore = text(incoming.store);
    if (store !== 'default' && incomingStore && incomingStore !== store) {
      remember(incoming, 'excluded', 'store_out_of_scope');
      return;
    }
    if (refs) {
      const match = refs.resolve(incoming);
      prior = match.prior;
      if (match.retired || (fileImport && prior?.source_method === 'api')) {
        orderItemIds.add(prior.id);
        collection.unchanged++;
        return;
      }
      if (prior) incoming = { ...incoming, productOrderId: prior.product_order_id,
        apiProductOrderId: incoming.productOrderId, nativeProductOrderId: incoming.nativeProductOrderId || JSON.parse(prior.order_json).nativeProductOrderId };
    } else if (prior) prior = byIdentity.get(provider, prior.store, prior.product_order_id);
    else {
      prior = byIdentity.get(provider, incomingStore || store, incoming.productOrderId);
      if (!prior && provider === 'naver' && store === 'default' && !selected.exactStore) {
        const matches = byProduct.all(provider, incoming.productOrderId);
        if (!incomingStore && matches.length > 1) throw new Error('같은 상품주문번호의 판매채널을 확인할 수 없습니다.');
        if (matches.length === 1 && (!incomingStore || matches[0].store === 'default')) prior = matches[0];
      }
    }
    if (prior) orderItemIds.add(prior.id);
    if (prior?.is_deleted) {
      collection.unchanged++;
      remember(incoming, 'excluded', 'order_deleted', prior.id, prior.store);
      return;
    }
    if (prior && (prior.order_id !== incoming.orderId || incomingStore && prior.store !== 'default' && prior.store !== incomingStore)) {
      throw new Error(`같은 상품주문의 스토어 또는 주문번호가 변경되었습니다. ${channel} 원본을 확인해 주세요.`);
    }
    // A saved Naver file can be older than the order already in system0.
    if (naverFile && prior) { collection.unchanged++; return; }
    const order = collectedOrder(incoming, prior, source, store, provider);
    if (store !== 'default' && order.store !== store) {
      remember(incoming, 'excluded', 'store_out_of_scope');
      return;
    }
    const previous = prior && JSON.parse(prior.order_json);
    // Never revive a concluded API shipment from a lagging paid-order list.
    if (source === 'api' && prior?.source_method === 'api' && prior.state === 'closed' && order.state !== 'closed') {
      collection.unchanged++;
      return;
    }
    // A pending address is checked once, against detail even if the list repeats the order.
    if (source === 'list' && previous?.naverAddressRefreshPending) return;
    const oldChanged = previous?.changedAt;
    if (oldChanged && order.changedAt && oldChanged > order.changedAt) {
      collection.unchanged++;
      remember(incoming, 'unchanged', 'older_source', prior.id, prior.store);
      return;
    }
    const addressWasPending = previous?.naverAddressRefreshPending === true;
    if (addressWasPending) {
      const terminal = order.status !== 'PAYED' || order.quantity === 0;
      // The fresh detail may be saved for review. The original * still blocks packing until staff approval.
      const address = shippingDetailsFromSource(incoming.sourcePayload ?? incoming);
      const currentAddress = order.placeOrderStatus === 'OK'
        && (hasUsableShippingDestination(address) || splitDoorEntryInstruction(address));
      if (source !== 'detail' || (!terminal && !currentAddress)) {
        collection.unverified++;
        remember(incoming, 'unverified', 'address_unverified', prior.id, prior.store);
        return;
      }
    }
    // Naver's list or detail can lag behind a successful confirmation.
    if (!fileImport && previous?.placeOrderStatus === 'OK' && order.status === 'PAYED' && order.placeOrderStatus === 'NOT_YET'
      && (!oldChanged || !order.changedAt || oldChanged >= order.changedAt)) {
      order.placeOrderStatus = 'OK';
      if (prior.state === 'unverified' && order.state === 'pending') order.state = 'unverified';
    }
    if (selected.requireConfirmation && order.state === 'pending' && order.placeOrderStatus !== 'OK') {
      order.state = 'hold';
      order.naverConfirmationPending = true;
      order.holdReason = '네이버 발주 확인 후 출고할 수 있습니다.';
    }
    const orderJson = JSON.stringify(order), sourceJson = JSON.stringify(incoming.sourcePayload ?? incoming);
    const hash = fileImport ? incoming.sourcePayload.evidenceHash
      : createHash('sha256').update(JSON.stringify(stableJson(JSON.parse(sourceJson)))).digest('hex');
    if (olderFile && prior && prior.source_hash !== hash
      && (olderFile.get(prior.id, hash) || (prior.state === 'closed' && order.state !== 'closed')
        || (prior.state === 'hold' && order.state === 'pending'))) {
      collection.unchanged++;
      return;
    }
    if (source === 'detail' && provider === 'naver' && prior && isNaverFullCancellation(incoming)) {
      recordNaverOrderStatuses(db, [incoming], { observedAt: detailStartedAt, orderItemId: prior.id });
    }
    if (refs && prior) refs.record(prior.id, order, now, prior);
    let originalShipping;
    if (provider === 'coupang' && source === 'api' && prior) {
      if (prior.shipping_override_json) {
        const original = db.prepare(`SELECT source_json FROM order_intake_snapshots WHERE item_id=? AND source_method <> 'manual'
          ORDER BY id DESC LIMIT 1`).get(prior.id);
        originalShipping = JSON.parse(original?.source_json || '{}');
      }
      syncCoupangDispatch(db, prior.id, order, previous, incoming.sourcePayload ?? incoming);
    }
    if (prior && prior.order_json === orderJson && prior.source_hash === hash && prior.state === order.state) {
      seen.run(now, prior.id);
      collection.unchanged++;
      remember(incoming, 'unchanged', undefined, prior.id, prior.store);
      return;
    }
    const fields = [order.store, order.orderId, order.state, order.quantity, order.orderedAt, order.paidAt,
      order.originalName, order.productName, order.optionName, orderJson, hash, source, now];
    if (prior) {
      const changedInput = prior.original_name !== order.originalName || prior.product_name !== order.productName || prior.option_name !== order.optionName;
      const staffReview = prior.naming_source === 'manual' || prior.manual_sku_barcode;
      const namingFields = changedInput && !staffReview ? ['', 'pending', '', '', '']
        : [prior.cleaned_name, changedInput ? 'attention' : prior.naming_status,
          changedInput ? `${channel} 상품명·옵션이 변경되어 연결을 다시 확인해 주세요.` : prior.naming_note,
          prior.naming_source, prior.naming_version];
      const override = prior.shipping_override_json && JSON.parse(prior.shipping_override_json);
      const refreshedAddress = addressWasPending && order.state !== 'closed';
      // Keep a staff memo and the history of any earlier delivery edit when accepting the marketplace's changed address.
      let savedOverride = refreshedAddress ? (typeof override?.memo === 'string' ? { memo: override.memo } : null) : override;
      if (originalShipping && savedOverride && order.state !== 'closed') {
        const conflict = coupangDeliveryConflict(originalShipping, incoming.sourcePayload ?? incoming, savedOverride);
        if (conflict) {
          savedOverride = conflict;
          // 출고 뒤에는 상자에서만 보류한다. 등록된 주문은 배송 정보 수정을 할 수 없다.
          db.prepare(`UPDATE order_intake_items SET dispatch_hold=1 WHERE id=? AND NOT EXISTS (
            SELECT 1 FROM active_dispatch_items d WHERE d.order_item_id=order_intake_items.id)`).run(prior.id);
        }
      }
      update.run(...fields, ...namingFields, savedOverride ? JSON.stringify(savedOverride) : null, prior.id);
      if (prior.source_hash !== hash || refreshedAddress) {
        addSnapshot.run(prior.id, source, sourceJson, now);
        if (savedOverride) addSnapshot.run(prior.id, 'manual', shippingSnapshot(sourceJson, savedOverride), now);
      }
      collection.updated++;
      remember(incoming, 'updated', undefined, prior.id, order.store);
    } else {
      const { lastInsertRowid } = add.run(provider, order.store, order.productOrderId, ...fields.slice(1), now, workDate);
      if (refs) refs.record(lastInsertRowid, order, now);
      addSnapshot.run(lastInsertRowid, source, sourceJson, now);
      newIds.push(lastInsertRowid);
      orderItemIds.add(lastInsertRowid);
      collection.added++;
      remember(incoming, 'added', undefined, lastInsertRowid, order.store);
    }
  }

  const detailsById = new Map();
  for (const order of details) {
    if (!detailsById.has(order.productOrderId)) detailsById.set(order.productOrderId, []);
    detailsById.get(order.productOrderId).push(order);
  }
  transaction(db, () => {
    for (const order of snapshot.orders) save(order, firstSource);
    for (const prior of missing) {
      const matches = (detailsById.get(prior.product_order_id) || []).filter(order =>
        (!order.store || prior.store === 'default' || order.store === prior.store) && order.orderId === prior.order_id);
      if (matches.length === 1 && (matches[0].store || byProduct.all(provider, prior.product_order_id).length === 1)) {
        save(matches[0], 'detail', prior);
      } else {
        // Absence from a fresh API collection does not invalidate an independently imported file order.
        const preserveFile = JSON.parse(prior.order_json).collectionMethod === 'file';
        if (!preserveFile) {
          unverified.run(prior.id);
          orderItemIds.add(prior.id);
          collection.unverified++;
        }
        remember({ store: prior.store, orderId: prior.order_id, productOrderId: prior.product_order_id },
          preserveFile ? 'unchanged' : 'unverified', preserveFile ? 'file_evidence_preserved'
            : audit?.detailLookupFailed ? 'detail_lookup_failed' : 'detail_unverified', prior.id);
      }
    }
    if (firstSource !== 'detail' && firstSource !== 'api') {
      addSync.run(provider, store, timestamp(snapshot.from), timestamp(snapshot.to), now, Number(naverFile), Number(naverFile));
    }
    refreshIntakeSkus(db);
  });
  onCollected?.([...orderItemIds]);
  return { collection, newIds, orderItemIds: [...orderItemIds] };
}

export async function namePending(db, selected, client, model, onNaming) {
  const registered = registeredOrderQuantities(db);
  const candidates = scopedItems(db, selected).filter(row => (!selected.exactStore || row.store === selected.store)
    && effectiveState(row) === 'pending' && row.naming_status === 'pending'
    && row.quantity > (registered.get(row.id) || 0));
  onNaming?.(candidates.map(row => row.id));
  if (!candidates.length) return;
  const prior = db.prepare(`SELECT * FROM order_intake_items WHERE original_name = ? AND option_name = ? AND naming_version = ?
    AND is_deleted = 0 AND provider <> 'manual' AND cleaned_name <> '' AND naming_status IN ('confirmed', 'review', 'attention')
    ORDER BY (naming_status = 'confirmed') DESC, (naming_source = 'manual') DESC, id DESC LIMIT 1`);
  const update = db.prepare(`UPDATE order_intake_items SET cleaned_name = ?, naming_status = ?, naming_note = ?, naming_source = ?,
    naming_version = ?, review_revision = review_revision + 1
    WHERE id = ? AND is_deleted = 0 AND state = 'pending' AND naming_status = 'pending' AND review_revision = ?`);
  const groups = new Map(), unique = [];
  for (const row of candidates) {
    const key = JSON.stringify([row.original_name, row.option_name]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  transaction(db, () => {
    for (const rows of groups.values()) {
      const source = prior.get(rows[0].original_name, rows[0].option_name, namingVersion);
      if (!source) { unique.push(rows); continue; }
      for (const row of rows) update.run(source.cleaned_name, source.naming_status === 'attention' ? 'attention' : 'review',
        source.naming_note, 'reused', namingVersion, row.id, row.review_revision);
    }
    refreshIntakeSkus(db);
  });
  for (let start = 0; start < unique.length; start += 20) {
    const chunk = unique.slice(start, start + 20);
    const result = await normalizePreviewNames(db, chunk.map(([row]) => ({ id: row.id, originalName: row.original_name,
      productName: row.product_name, optionName: row.option_name })), client, model, { purposeCode: 'product_names' });
    transaction(db, () => {
      for (const [index, name] of result.entries()) {
        for (const row of chunk[index]) update.run(name.cleanedName, name.needsAttention ? 'attention' : 'review', name.note,
          name.source, namingVersion, row.id, row.review_revision);
      }
      refreshIntakeSkus(db);
    });
  }
}

async function nameAndRead(db, selected, client, model, onNaming) {
  let namingError;
  try { await namePending(db, selected, client, model, onNaming); }
  catch (error) { namingError = error.message; }
  return { ...getOrderIntake(db, { store: selected.store }), ...(namingError ? { namingError } : {}) };
}

async function confirmCollectedNaverOrders(db, naver, listedOrders, selected, audit) {
  if (typeof naver.confirmProductOrders !== 'function') return undefined;
  const { store } = selected;
  const listedById = Map.groupBy(listedOrders.filter(order => text(order.giftReceivingStatus) !== giftWaitingForAcceptance
    && (store === 'default' || !order.store || order.store === store)), order => order.productOrderId);
  const find = db.prepare(`SELECT id, store, order_id, state, quantity, is_deleted, manual_canceled, dispatch_hold, order_json
    FROM order_intake_items WHERE provider = 'naver' AND product_order_id = ?`);
  const registered = registeredOrderQuantities(db), candidates = new Map();
  for (const [productOrderId, originals] of listedById) {
    const rows = find.all(productOrderId).filter(row => store === 'default' || row.store === store), row = rows[0], original = originals[0];
    if (originals.length !== 1 || rows.length !== 1 || row.order_id !== original.orderId
      || row.store !== (text(original.store) || store) || row.is_deleted || row.manual_canceled || row.dispatch_hold
      || row.quantity <= 0 || registered.has(row.id)) continue;
    const saved = JSON.parse(row.order_json);
    if (row.state !== 'pending' && !(row.state === 'hold' && saved.naverConfirmationPending)) continue;
    if (saved.status === 'PAYED' && saved.placeOrderStatus === 'NOT_YET') candidates.set(productOrderId, row.id);
  }
  const result = { requestedCount: candidates.size, confirmedCount: 0, failedCount: 0,
    skippedCount: listedById.size - candidates.size, addressChangedCount: 0, addressUpdatedCount: 0,
    addressPendingCount: 0, addressPendingProductOrderIds: [], failures: [] };
  if (!candidates.size) return result;
  const auditByItemId = new Map(audit?.orders.map(order => [order.orderItemId, order]));

  let response;
  try { response = await naver.confirmProductOrders([...candidates.keys()]); }
  catch { /* A lost response does not establish whether Naver confirmed the order. */ }
  const confirmed = new Set(response?.confirmedIds || []), changedAddresses = new Set(response?.addressChangedIds || []);
  const failed = new Map((response?.failed || []).map(failure => [failure.productOrderId, failure]));
  const update = db.prepare(`UPDATE order_intake_items SET state = ?,
    order_json = json_patch(order_json, ?), review_revision = review_revision + 1
    WHERE id = ?`);
  const refreshIds = [];
  transaction(db, () => {
    for (const [productOrderId, itemId] of candidates) {
      const entry = auditByItemId.get(itemId);
      if (!confirmed.has(productOrderId) || failed.has(productOrderId)) {
        const failure = failed.get(productOrderId) || { productOrderId, code: 'unverified',
          message: '네이버 발주확인 결과를 확인하지 못했습니다.' };
        result.failures.push(failure);
        if (entry) {
          entry.confirmation = 'failed';
          entry.confirmationReasonCode = typeof failure.code === 'string'
            && /^(?:\d{4,10}|http_4\d\d|naver_rejected|unverified)$/.test(failure.code)
            ? failure.code : 'unverified';
        }
        continue;
      }
      const addressChanged = changedAddresses.has(productOrderId), state = addressChanged ? 'unverified' : 'pending';
      update.run(state, JSON.stringify({ placeOrderStatus: 'OK', state, naverConfirmationPending: null, holdReason: null,
        ...(addressChanged && { naverAddressRefreshPending: true }) }), itemId);
      result.confirmedCount++;
      if (entry) entry.confirmation = 'confirmed';
      if (addressChanged) refreshIds.push(productOrderId);
    }
  });
  result.failedCount = result.failures.length;
  result.addressChangedCount = refreshIds.length;
  if (refreshIds.length) {
    const detailStartedAt = timeNow();
    const findSaved = db.prepare('SELECT * FROM order_intake_items WHERE id = ?');
    let details = [];
    try {
      const checked = await naver.queryProductOrders(refreshIds, { includeIntake: true, allowMissing: true });
      if (Array.isArray(checked)) details = checked.filter(order => order && validId(order.productOrderId));
    } catch { /* Missing detail stays out of packing until a later collection can verify it. */ }
    if (details.length) {
      const affected = refreshIds.map(id => findSaved.get(candidates.get(id)));
      saveCollection(db, selected, { orders: [] }, affected, details, undefined, undefined, 'detail', undefined, detailStartedAt);
    }
    for (const id of refreshIds) {
      const itemId = candidates.get(id), row = findSaved.get(itemId), entry = auditByItemId.get(itemId);
      const addressPending = JSON.parse(row.order_json).naverAddressRefreshPending;
      if (addressPending) result.addressPendingProductOrderIds.push(id);
      else if (row.state !== 'closed') result.addressUpdatedCount++;
      if (entry) entry.address = addressPending ? 'unverified' : row.state === 'closed' ? 'closed' : 'updated';
    }
    result.addressPendingCount = result.addressPendingProductOrderIds.length;
  }
  return result;
}

export async function collectOrderIntake(db, { naver, client, model, lookbackDays, workDate = koreaDay(timeNow()), onCollected,
  onCollectionAudit, requireConfirmation = false, ...options } = {}) {
  if (options.provider !== undefined && options.provider !== 'naver') {
    throw Object.assign(new Error('네이버 주문 조회 범위를 확인해 주세요.'), { status: 400 });
  }
  const selected = { ...scope({ ...options, provider: 'naver' }), requireConfirmation };
  validWorkDate(workDate);
  if (lookbackDays !== undefined && (!Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 180)) {
    throw Object.assign(new Error('조회 기간은 1일에서 180일까지 지정할 수 있습니다.'), { status: 400 });
  }
  return whileIdle(db, async () => {
    let snapshot, reasonCode = 'naver_order_list_failed';
    const known = new Set(), knownIds = new Set();
    try {
      snapshot = await naver.listNewOrders({ includeIntake: true, ...(lookbackDays === undefined ? {} : { lookbackDays }) });
      reasonCode = 'naver_order_list_invalid_response';
      if (!Array.isArray(snapshot?.orders)) throw new Error('네이버 상품주문 목록을 확인할 수 없습니다.');
      for (const order of snapshot.orders) {
        const normalized = collectedOrder(order, null, 'list', selected.store);
        const key = JSON.stringify([normalized.store, normalized.productOrderId]);
        if (known.has(key)) throw new Error('네이버 상품주문이 목록에 중복되었습니다.');
        known.add(key);
        knownIds.add(normalized.productOrderId);
      }
    } catch (error) {
      onCollectionAudit?.({ date: workDate, from: timestamp(snapshot?.from), to: timestamp(snapshot?.to), orders: [], reasonCode });
      throw error;
    }
    const audit = onCollectionAudit && { orders: [], detailLookupFailed: false };
    const publishAudit = () => onCollectionAudit?.({ date: workDate, from: timestamp(snapshot.from), to: timestamp(snapshot.to),
      orders: audit.orders.map(order => ({ ...order })) });
    // Earlier releases closed paid orders as soon as the seller confirmed them. Recheck today's saved cases.
    const todayStart = new Date(koreaDay(timeNow()) + 'T00:00:00+09:00').toISOString();
    const missing = scopedItems(db, selected, todayStart).filter(row => JSON.parse(row.order_json).naverAddressRefreshPending
      || !known.has(JSON.stringify([row.store, row.product_order_id]))
      && !known.has(JSON.stringify(['default', row.product_order_id]))
      && !(row.store === 'default' && knownIds.has(row.product_order_id)));
    const detailStartedAt = timeNow();
    let details = [];
    if (missing.length) {
      try {
        const ids = new Set(missing.map(row => row.product_order_id));
        const checked = await naver.queryProductOrders([...ids], { includeIntake: true, allowMissing: true });
        if (!Array.isArray(checked)) throw new Error('네이버 상품주문 상세 응답을 확인할 수 없습니다.');
        details = checked.filter(order => order && ids.has(order.productOrderId));
      } catch {
        if (audit) audit.detailLookupFailed = true;
        // 목록에 없다는 정보만으로 기존 주문의 상태를 확정하지 않습니다.
      }
    }
    const { collection, newIds } = saveCollection(db, selected, snapshot, missing, details, workDate, onCollected, 'list', audit, detailStartedAt);
    publishAudit();
    const confirmation = await confirmCollectedNaverOrders(db, naver, snapshot.orders, selected, audit);
    if (confirmation?.requestedCount) publishAudit();
    return { ...packCollectedOrders(db, newIds, confirmation), ...(await nameAndRead(db, selected, client, model)), collection, ...(confirmation && { confirmation }) };
  });
}

export function importCoupangOrders(db, { file, client, model, store = 'default', workDate = koreaDay(timeNow()), onCollected } = {}) {
  const selected = scope({ provider: 'coupang', store });
  validWorkDate(workDate);
  return whileIdle(db, async () => {
    const orders = parseCoupangOrders(file).map(order => ({ ...order, store }));
    const { collection, newIds } = saveCollection(db, selected, { orders }, [], [], workDate, onCollected, 'file');
    return { ...packCollectedOrders(db, newIds), ...(await nameAndRead(db, selected, client, model)), collection: { ...collection,
      closed: orders.filter(order => order.state === 'closed').length, held: orders.filter(order => order.state === 'hold').length } };
  });
}

export function importNaverOrderFile(db, { file, naverPassword, client, model, workDate = koreaDay(timeNow()), onCollected } = {}) {
  const selected = scope({ provider: 'naver' });
  validWorkDate(workDate);
  return whileIdle(db, async () => {
    const orders = await parseNaverOrderFile(file, naverPassword);
    const { collection, newIds } = saveCollection(db, selected, { orders }, [], [], workDate, onCollected, 'file');
    return { ...packCollectedOrders(db, newIds), ...(await nameAndRead(db, selected, client, model)), collection: { ...collection,
      closed: orders.filter(order => order.state === 'closed').length, held: orders.filter(order => order.state === 'hold').length } };
  });
}

export function normalizeOrderIntake(db, { client, model, onNaming, ...options } = {}) {
  const selected = scope(options);
  return whileIdle(db, () => nameAndRead(db, selected, client, model, onNaming));
}

export function reviseOrderIntake(db, id, { cleanedName, skuBarcode, expected } = {}) {
  const get = db.prepare('SELECT * FROM order_intake_items WHERE id = ? AND is_deleted = 0');
  const unavailable = () => Object.assign(new Error('수정할 주문을 찾을 수 없습니다.'), { status: 404 });
  if (!Number.isSafeInteger(id) || id < 1) throw unavailable();
  if ((cleanedName == null && skuBarcode == null) || (cleanedName != null && (typeof cleanedName !== 'string' || !cleanedName.trim() || cleanedName.trim().length > 500))
    || (skuBarcode != null && skuBarcode !== '' && !validBarcode(skuBarcode))) {
    throw Object.assign(new Error('정리된 상품명 또는 등록된 상품의 바코드를 확인해 주세요.'), { status: 400 });
  }
  return transaction(db, () => {
    const prior = get.get(id);
    if (!prior) throw unavailable();
    const registered = registeredOrderQuantities(db).get(prior.id) || 0;
    if (expected !== String(prior.review_revision) || prior.manual_canceled || prior.state === 'closed' || (registered > 0 && registered >= prior.quantity)) {
      throw Object.assign(new Error('주문 상태가 변경되었습니다. 다시 불러온 뒤 수정해 주세요.'), { status: 409 });
    }
    if (skuBarcode && !db.prepare('SELECT barcode FROM sku_products WHERE barcode = ? AND enabled = 1').get(skuBarcode)) {
      throw Object.assign(new Error('등록된 상품의 바코드를 확인해 주세요.'), { status: 400 });
    }
    const hasName = cleanedName != null;
    db.prepare(`UPDATE order_intake_items SET cleaned_name = ?, naming_status = ?, naming_note = ?, naming_source = ?, naming_version = ?,
      manual_sku_barcode = ?, review_revision = review_revision + 1 WHERE id = ?`).run(
      hasName ? cleanedName.trim() : prior.cleaned_name, hasName ? 'confirmed' : prior.naming_status,
      hasName ? '' : prior.naming_note, hasName ? 'manual' : prior.naming_source, hasName ? namingVersion : prior.naming_version,
      skuBarcode == null ? prior.manual_sku_barcode : skuBarcode || null, id);
    refreshIntakeSkus(db);
    db.prepare('INSERT INTO order_intake_reviews (item_id, before_json, after_json, recorded_at) VALUES (?, ?, ?, ?)')
      .run(id, JSON.stringify(publicOrder(prior)), JSON.stringify(publicOrder(get.get(id))), timeNow());
    return getOrderIntake(db);
  });
}

export function refreshNaverDelivery(db, naver, id, expected) {
  return whileIdle(db, async () => {
    const find = db.prepare(`SELECT * FROM order_intake_items WHERE id = ? AND provider = 'naver'
      AND state = 'unverified' AND is_deleted = 0 AND manual_canceled = 0`);
    const readPending = () => {
      const row = find.get(id);
      if (!row || String(row.review_revision) !== expected || !JSON.parse(row.order_json).naverAddressRefreshPending
        || registeredOrderQuantities(db).has(id)) {
        throw Object.assign(new Error('배송지 재조회 대상이 변경되었습니다. 목록을 새로고침해 주세요.'), { status: 409 });
      }
      return row;
    };
    const { product_order_id: productOrderId } = readPending(), startedAt = timeNow();
    let details;
    try {
      details = await naver.queryProductOrders([productOrderId], { includeIntake: true, allowMissing: true });
    } catch {
      throw Object.assign(new Error('네이버 배송지 조회에 실패했습니다. 잠시 후 다시 시도해 주세요.'), { status: 502 });
    }
    const prior = readPending();
    if (!Array.isArray(details) || details.length !== 1 || details[0]?.productOrderId !== productOrderId
      || details[0].orderId !== prior.order_id) {
      throw Object.assign(new Error('네이버에서 해당 주문의 최신 배송지를 찾지 못했습니다. 출고 보류를 유지합니다.'), { status: 409 });
    }
    const selected = { provider: 'naver', store: prior.store };
    const { collection } = saveCollection(db, selected, { orders: [] }, [prior], details, undefined, undefined, 'detail', undefined, startedAt);
    if (!collection.updated) {
      throw Object.assign(new Error('네이버 최신 배송지 또는 발주 상태를 확인할 수 없습니다. 네이버 주문 상세를 확인해 주세요.'), { status: 409 });
    }
    return getOrderManagement(db, { provider: 'naver', orderNumber: productOrderId }).orders.find(order => order.id === id);
  });
}

export function reviseOrderDelivery(db, id, { expected, shipping, dispatchHeld, confirmDoorEntry = false } = {}) {
  const unavailable = () => Object.assign(new Error('수정할 주문을 찾을 수 없습니다.'), { status: 404 });
  if (!Number.isSafeInteger(id) || id < 1) throw unavailable();
  const patch = shipping === undefined ? {} : shippingEditPatch(shipping);
  if (typeof confirmDoorEntry !== 'boolean' || (confirmDoorEntry ? shipping !== undefined || dispatchHeld !== undefined
    : dispatchHeld === undefined ? !Object.keys(patch).length : typeof dispatchHeld !== 'boolean')) {
    throw invalid('수정할 배송 정보 또는 출고 보류 상태를 확인해 주세요.');
  }
  return transaction(db, () => {
    const get = db.prepare('SELECT * FROM order_intake_items WHERE id = ? AND is_deleted = 0');
    const prior = get.get(id);
    if (!prior) throw unavailable();
    if (String(prior.review_revision) !== expected) throw Object.assign(new Error('주문이 변경되었습니다. 다시 불러온 뒤 수정해 주세요.'), { status: 409 });
    if (prior.manual_canceled || prior.state === 'closed' || registeredOrderQuantities(db).has(id)) {
      throw Object.assign(new Error('취소·종료되었거나 이미 출고 등록한 주문의 배송 정보를 수정할 수 없습니다.'), { status: 409 });
    }
    const latest = db.prepare(`SELECT source_json FROM order_intake_snapshots WHERE item_id = ?
      ORDER BY recorded_at DESC, id DESC LIMIT 1`).get(id)?.source_json || '{}';
    const before = managedOrder(prior, 0, JSON.parse(latest));
    if (confirmDoorEntry && !before.doorEntrySuggestion) {
      throw Object.assign(new Error('주소와 출입 안내를 구분할 수 없습니다. 수취인에게 확인한 뒤 배송 정보를 수정해 주세요.'), { status: 409 });
    }
    const changed = Object.entries(confirmDoorEntry ? before.doorEntrySuggestion : patch)
      .filter(([key, value]) => before.shipping[key] !== value);
    const held = dispatchHeld ?? before.dispatchHeld;
    if (!changed.length && held === before.dispatchHeld) return before;
    const now = timeNow();
    let override = prior.shipping_override_json, effectiveSource = latest;
    if (changed.length) {
      const raw = db.prepare(`SELECT source_json FROM order_intake_snapshots WHERE item_id = ? AND source_method <> 'manual'
        ORDER BY recorded_at DESC, id DESC LIMIT 1`).get(id)?.source_json;
      const fields = { ...JSON.parse(override || '{}'), ...Object.fromEntries(changed) };
      if (prior.provider === 'coupang' && prior.source_method === 'api') {
        const original = editableShipping(shippingDetailsFromSource(JSON.parse(raw || '{}')));
        for (const key of Object.keys(fields)) if (original[key] === fields[key]) delete fields[key];
      }
      override = Object.keys(fields).length ? JSON.stringify(fields) : null;
      effectiveSource = shippingSnapshot(raw, fields);
      db.prepare('INSERT INTO order_intake_snapshots (item_id, source_method, source_json, recorded_at) VALUES (?, ?, ?, ?)')
        .run(id, 'manual', effectiveSource, now);
    }
    db.prepare(`UPDATE order_intake_items SET shipping_override_json = ?, dispatch_hold = ?, review_revision = review_revision + 1 WHERE id = ?`)
      .run(override, Number(held), id);
    const after = managedOrder(get.get(id), 0, JSON.parse(effectiveSource));
    db.prepare('INSERT INTO order_intake_reviews (item_id, before_json, after_json, recorded_at) VALUES (?, ?, ?, ?)')
      .run(id, JSON.stringify(before), JSON.stringify(after), now);
    return after;
  });
}

export function remainingExchangeQuantity(db, originalItemId, originalBoxId) {
  const original = db.prepare('SELECT quantity FROM active_dispatch_items WHERE order_item_id = ? AND dispatch_box_id = ?')
    .get(originalItemId, originalBoxId);
  const reserved = db.prepare(`SELECT COALESCE(sum(o.quantity), 0) AS quantity FROM order_exchanges e
    JOIN order_intake_items o ON o.id = e.order_item_id WHERE e.original_item_id = ? AND e.original_box_id = ?
    AND ((o.is_deleted = 0 AND o.manual_canceled = 0)
      OR EXISTS (SELECT 1 FROM active_dispatch_items d WHERE d.order_item_id = o.id))`).get(originalItemId, originalBoxId);
  return Math.max(0, (original?.quantity ?? 0) - reserved.quantity);
}

export function reviseManualCancellation(db, id, { expected, canceled } = {}) {
  const unavailable = () => Object.assign(new Error('수정할 주문을 찾을 수 없습니다.'), { status: 404 });
  if (!Number.isSafeInteger(id) || id < 1) throw unavailable();
  if (typeof canceled !== 'boolean') throw invalid('수동 취소 여부를 확인해 주세요.');
  return transaction(db, () => {
    const get = db.prepare('SELECT * FROM order_intake_items WHERE id = ? AND is_deleted = 0');
    const row = get.get(id);
    if (!row) throw unavailable();
    if (String(row.review_revision) !== expected) throw Object.assign(new Error('주문이 변경되었습니다. 다시 불러온 뒤 수정해 주세요.'), { status: 409 });
    const registered = db.prepare('SELECT coalesce(sum(quantity), 0) AS quantity FROM active_dispatch_items WHERE order_item_id = ?').get(id).quantity;
    const source = db.prepare(`SELECT source_json FROM order_intake_snapshots WHERE item_id = ?
      ORDER BY recorded_at DESC, id DESC LIMIT 1`).get(id)?.source_json;
    const shippingSource = JSON.parse(source || '{}');
    const before = managedOrder(row, registered, shippingSource);
    if (before.manuallyCanceled === canceled) return before;
    if (!before.canManuallyCancel) throw Object.assign(new Error('수동 취소할 수 있는 주문을 확인해 주세요.'), { status: 409 });
    if (!canceled && !registered && row.source_method === 'exchange_entry') {
      const exchange = db.prepare('SELECT original_item_id, original_box_id FROM order_exchanges WHERE order_item_id = ?').get(id);
      if (exchange && row.quantity > remainingExchangeQuantity(db, exchange.original_item_id, exchange.original_box_id)) {
        throw Object.assign(new Error('원래 출고 상자의 교환 가능 수량을 초과합니다.'), { status: 409 });
      }
    }
    db.prepare(`UPDATE order_intake_items SET manual_canceled = ?, review_revision = review_revision + 1 WHERE id = ?`).run(Number(canceled), id);
    db.prepare('INSERT INTO order_intake_reviews (item_id, before_json, after_json, recorded_at) VALUES (?, ?, ?, ?)')
      .run(id, JSON.stringify({ manuallyCanceled: before.manuallyCanceled }), JSON.stringify({ manuallyCanceled: canceled }), timeNow());
    return managedOrder(get.get(id), registered, shippingSource);
  });
}

export function deleteIntakeOrder(db, id, { expected } = {}) {
  const unavailable = () => Object.assign(new Error('삭제할 주문을 찾을 수 없습니다.'), { status: 404 });
  if (!Number.isSafeInteger(id) || id < 1) throw unavailable();
  return transaction(db, () => {
    const row = db.prepare('SELECT review_revision FROM order_intake_items WHERE id = ? AND is_deleted = 0').get(id);
    if (!row) throw unavailable();
    if (String(row.review_revision) !== expected) throw Object.assign(new Error('주문이 변경되었습니다. 다시 불러온 뒤 삭제해 주세요.'), { status: 409 });
    const now = timeNow();
    const releasedBoxCount = releasePackingForOrder(db, id, now);
    db.prepare('UPDATE order_intake_items SET is_deleted = 1, review_revision = review_revision + 1 WHERE id = ?').run(id);
    db.prepare('INSERT INTO order_intake_reviews (item_id, before_json, after_json, recorded_at) VALUES (?, ?, ?, ?)')
      .run(id, JSON.stringify({ isDeleted: false }), JSON.stringify({ isDeleted: true, releasedBoxCount }), now);
    return { deleted: true, releasedBoxCount };
  });
}
