import { createHash } from 'node:crypto';
import { transaction } from './database.mjs';
import { createManualOrder, orderRequestId, remainingExchangeQuantity } from './order-intake.mjs';
import { editableShipping, shippingDetailsFromSource, shippingEditPatch } from './shipping-contact.mjs';

const positive = value => Number.isSafeInteger(value) && value > 0;
const error = (message, status = 400) => Object.assign(new Error(message), { status });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const releaseModes = new Set(['after_return', 'ship_first']);
const recoveryStates = new Set(['pending', 'received', 'not_required']);
const movementKinds = new Set(['price_received', 'price_refunded', 'shipping_received', 'shipping_refunded',
  'outbound_shipping_cost', 'return_shipping_cost']);

function requestKey(requestId) {
  if (typeof requestId !== 'string' || !orderRequestId.test(requestId)) throw error('교환 요청 번호를 확인해 주세요.');
  return requestId.toLowerCase();
}

const exchangeSelect = `SELECT e.id, e.order_item_id AS orderItemId, o.order_id AS orderId, o.work_date AS workDate,
  e.original_item_id AS originalItemId, p.order_id AS originalOrderId, p.product_order_id AS originalProductOrderId,
  p.provider AS originalProvider, e.original_box_id AS originalBoxId,
  o.cleaned_name AS productName, o.sku_barcode AS skuBarcode, o.quantity,
  o.is_deleted AS deleted, o.manual_canceled AS canceled, o.dispatch_hold AS dispatchHeld,
  e.reason, e.release_mode AS releaseMode, e.recovery, e.created_at AS createdAt, e.recovered_at AS recoveredAt, e.revision
  FROM order_exchanges e JOIN order_intake_items o ON o.id = e.order_item_id
  JOIN order_intake_items p ON p.id = e.original_item_id`;

function exchangeView(db, { revision, canceled, deleted, dispatchHeld, ...row }) {
  const dispatchBoxes = db.prepare(`SELECT d.dispatch_box_id AS id, d.quantity, b.registered_at AS registeredAt, b.dispatch_number AS dispatchNumber,
      t.tracking_number AS trackingNumber
    FROM order_dispatch_items d JOIN active_dispatch_boxes b ON b.id = d.dispatch_box_id
    LEFT JOIN order_exchange_tracking t ON t.exchange_id = ? AND t.dispatch_box_id = d.dispatch_box_id
    WHERE d.order_item_id = ? ORDER BY d.dispatch_box_id`).all(row.id, row.orderItemId);
  const movements = db.prepare(`SELECT id, kind, agreed_amount AS agreedAmount, settled_amount AS settledAmount,
    settled_date AS settledDate, CAST(revision AS TEXT) AS version FROM order_exchange_movements
    WHERE exchange_id = ? ORDER BY id`).all(row.id);
  return { ...row, version: String(revision), canceled: Boolean(canceled), deleted: Boolean(deleted), dispatchHeld: Boolean(dispatchHeld),
    registeredQuantity: dispatchBoxes.reduce((total, box) => total + box.quantity, 0), dispatchBoxes, movements };
}

export function getOrderExchange(db, id) {
  const row = positive(id) && db.prepare(`${exchangeSelect} WHERE e.id = ?`).get(id);
  if (!row) throw error('교환 건을 찾을 수 없습니다.', 404);
  return exchangeView(db, row);
}

export function listOrderExchanges(db, { originalItemId, orderItemId }) {
  if ((!positive(originalItemId) && !positive(orderItemId)) || (originalItemId !== undefined && orderItemId !== undefined)) {
    throw error('교환을 조회할 원주문 또는 교환 주문을 지정해 주세요.');
  }
  const where = originalItemId === undefined ? 'e.order_item_id' : 'e.original_item_id';
  return db.prepare(`${exchangeSelect} WHERE ${where} = ? ORDER BY e.id DESC`).all(originalItemId ?? orderItemId)
    .map(row => exchangeView(db, row));
}

function originalShipment(db, originalItemId, requestedBoxId) {
  const boxes = db.prepare(`SELECT b.id, b.shipping_json, s.source_json
    FROM order_dispatch_items d JOIN active_dispatch_boxes b ON b.id = d.dispatch_box_id
    JOIN order_intake_items o ON o.id = d.order_item_id
    LEFT JOIN order_dispatch_cancellations c ON c.dispatch_box_id = d.dispatch_box_id AND c.order_item_id = d.order_item_id
    LEFT JOIN order_intake_snapshots s ON s.id = (
      SELECT saved.id FROM order_intake_snapshots saved WHERE saved.item_id = d.order_item_id
        AND saved.recorded_at <= b.registered_at ORDER BY saved.recorded_at DESC, saved.id DESC LIMIT 1
    ) WHERE o.id = ? AND o.is_deleted = 0 AND o.manual_canceled = 0
    AND UPPER(COALESCE(json_extract(o.order_json, '$.status'), '')) NOT IN ('CANCELED', 'CANCELLED', 'CANCELED_BY_NOPAYMENT', '취소', '취소완료')
    AND NOT (o.quantity = 0 AND COALESCE(json_extract(o.order_json, '$.claimStatus'), '') IN ('CANCEL_DONE', 'ADMIN_CANCEL_DONE'))
    AND COALESCE(c.dispatch_state, 'ready') = 'ready' ORDER BY b.id`).all(originalItemId);
  if (!boxes.length) throw error('출고 등록한 원주문을 선택해 주세요.', 409);
  if (requestedBoxId == null && boxes.length > 1) throw error('원주문이 여러 상자로 출고되었습니다. 교환할 원래 상자를 선택해 주세요.', 409);
  const box = requestedBoxId == null ? boxes[0] : boxes.find(item => item.id === requestedBoxId);
  if (!box) throw error('원주문에 연결된 출고 상자를 확인해 주세요.', 409);
  return box;
}

export function createOrderExchange(db, { requestId, originalItemId, originalBoxId, workDate, product, shipping,
  reason, releaseMode, recovery = 'pending' } = {}, onTarget) {
  const key = requestKey(requestId), quantity = product?.quantity;
  if (!positive(originalItemId) || (originalBoxId != null && !positive(originalBoxId)) || !positive(quantity)
    || typeof reason !== 'string' || !reason.trim() || reason.trim().length > 500 || reason.includes('\0')
    || !releaseModes.has(releaseMode) || !['pending', 'not_required'].includes(recovery)) {
    throw error('교환할 원주문, 상품·수량, 사유와 출고 방법을 확인해 주세요.');
  }
  const patch = shipping === undefined ? {} : shippingEditPatch(shipping);
  const inputHash = digest([originalItemId, originalBoxId, workDate, product?.barcode, product?.name, quantity,
    Object.entries(patch).sort(), reason.trim(), releaseMode, recovery]);
  return transaction(db, () => {
    const prior = db.prepare('SELECT id, request_hash, original_item_id, order_item_id FROM order_exchanges WHERE request_id = ?').get(key);
    if (prior) {
      onTarget?.([prior.original_item_id, prior.order_item_id], { unchanged: true });
      if (prior.request_hash !== inputHash) throw error('이미 저장한 교환 접수 내용과 요청이 다릅니다.', 409);
      return { exchange: getOrderExchange(db, prior.id), created: false };
    }
    onTarget?.([originalItemId], {});
    const box = originalShipment(db, originalItemId, originalBoxId);
    if (quantity > remainingExchangeQuantity(db, originalItemId, box.id)) {
      throw error('원래 출고 상자의 교환 가능 수량을 초과합니다.', 409);
    }
    const address = box.shipping_json ? JSON.parse(box.shipping_json) : shippingDetailsFromSource(JSON.parse(box.source_json || '{}'));
    const delivery = { ...editableShipping(address), memo: '', ...patch };
    const { order } = createManualOrder(db, { requestId: key, workDate, shipping: delivery, product }, undefined, { exchange: true });
    const { lastInsertRowid: id } = db.prepare(`INSERT INTO order_exchanges
      (request_id, request_hash, original_item_id, original_box_id, order_item_id, reason, release_mode, recovery, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(key, inputHash, originalItemId, box.id, order.id, reason.trim(), releaseMode, recovery, order.firstSeenAt);
    onTarget?.([originalItemId, order.id], { details: { exchangeId: id, releaseMode, recovery } });
    return { exchange: getOrderExchange(db, id), created: true };
  });
}

function checkVersion(expected, actual) {
  if (expected !== actual) throw error('교환 기록이 변경되었습니다. 다시 조회해 주세요.', 409);
}

export function reviseExchangeRecovery(db, id, { expectedVersion, recovery } = {}, onTarget) {
  if (!recoveryStates.has(recovery)) throw error('회수 상태를 선택해 주세요.');
  return transaction(db, () => {
    const before = getOrderExchange(db, id);
    onTarget?.([before.originalItemId, before.orderItemId], { details: { exchangeId: id } });
    checkVersion(expectedVersion, before.version);
    if (before.recovery === recovery) {
      onTarget?.([before.originalItemId, before.orderItemId], { unchanged: true });
      return before;
    }
    db.prepare('UPDATE order_exchanges SET recovery = ?, recovered_at = ?, revision = revision + 1 WHERE id = ?')
      .run(recovery, recovery === 'received' ? new Date().toISOString() : null, id);
    db.prepare('UPDATE order_intake_items SET review_revision = review_revision + 1 WHERE id = ?').run(before.orderItemId);
    onTarget?.([before.originalItemId, before.orderItemId], { details: { exchangeId: id, recoveryBefore: before.recovery, recoveryAfter: recovery } });
    return getOrderExchange(db, id);
  });
}

function settledValues(settledAmount, settledDate, allowPending) {
  if (allowPending && settledAmount == null && settledDate == null) return [null, null];
  const match = typeof settledDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(settledDate) && !settledDate.startsWith('0000');
  const date = match ? new Date(settledDate + 'T00:00:00Z') : null;
  if (!Number.isSafeInteger(settledAmount) || settledAmount < 0 || !date || !Number.isFinite(date.getTime())
    || date.toISOString().slice(0, 10) !== settledDate) throw error('실제 입출금액과 처리일을 함께 확인해 주세요.');
  return [settledAmount, settledDate];
}

export function recordExchangeMovement(db, id, { requestId, kind, agreedAmount, settledAmount, settledDate } = {}, onTarget) {
  const key = requestKey(requestId);
  if (!movementKinds.has(kind) || !positive(agreedAmount)) throw error('정산 구분과 예정 금액을 확인해 주세요.');
  const actual = settledValues(settledAmount, settledDate, true), hash = digest([kind, agreedAmount, actual]);
  return transaction(db, () => {
    const exchange = getOrderExchange(db, id);
    const targets = [exchange.originalItemId, exchange.orderItemId];
    onTarget?.(targets, { details: { exchangeId: id, kind } });
    const prior = db.prepare('SELECT request_hash FROM order_exchange_movements WHERE exchange_id = ? AND request_id = ?').get(id, key);
    if (prior) {
      if (prior.request_hash !== hash) throw error('이미 저장한 교환 정산 내용과 요청이 다릅니다.', 409);
      onTarget?.(targets, { unchanged: true });
      return { exchange, created: false };
    }
    const result = db.prepare(`INSERT INTO order_exchange_movements
      (exchange_id, request_id, request_hash, kind, agreed_amount, settled_amount, settled_date, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, key, hash, kind, agreedAmount, ...actual, new Date().toISOString());
    onTarget?.(targets, { details: { exchangeId: id, movementId: result.lastInsertRowid, kind } });
    return { exchange: getOrderExchange(db, id), created: true };
  });
}

export function settleExchangeMovement(db, id, movementId, { expectedVersion, settledAmount, settledDate } = {}, onTarget) {
  const actual = settledValues(settledAmount, settledDate, false);
  return transaction(db, () => {
    const exchange = getOrderExchange(db, id);
    const movement = exchange.movements.find(row => row.id === movementId);
    if (!movement) throw error('교환 정산 기록을 찾을 수 없습니다.', 404);
    const targets = [exchange.originalItemId, exchange.orderItemId];
    const fields = { exchangeId: id, movementId, kind: movement.kind };
    onTarget?.(targets, { details: fields });
    checkVersion(expectedVersion, movement.version);
    if (settledAmount === movement.settledAmount && settledDate === movement.settledDate) {
      onTarget?.(targets, { unchanged: true });
      return exchange;
    }
    db.prepare(`UPDATE order_exchange_movements SET settled_amount = ?, settled_date = ?, revision = revision + 1
      WHERE id = ? AND exchange_id = ?`).run(...actual, movementId, id);
    onTarget?.(targets, { details: { ...fields, before: { settledAmount: movement.settledAmount, settledDate: movement.settledDate },
      after: { settledAmount, settledDate } } });
    return getOrderExchange(db, id);
  });
}

export function exchangeSettlement(db, month) {
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month.startsWith('0000')) {
    throw error('정산할 월을 YYYY-MM 형식으로 지정해 주세요.');
  }
  const amounts = db.prepare(`SELECT
      coalesce(sum(CASE kind WHEN 'price_received' THEN settled_amount WHEN 'price_refunded' THEN -settled_amount END), 0) AS productSalesAdjustment,
      coalesce(sum(CASE kind WHEN 'shipping_received' THEN settled_amount WHEN 'shipping_refunded' THEN -settled_amount END), 0) AS shippingIncome,
      coalesce(sum(CASE WHEN kind IN ('outbound_shipping_cost', 'return_shipping_cost') THEN settled_amount END), 0) AS shippingExpense,
      count(*) AS movementCount
    FROM order_exchange_movements WHERE settled_date BETWEEN ? AND ?`).get(month + '-01', month + '-31');
  if (Object.values(amounts).some(value => !Number.isSafeInteger(value))) throw error('교환 월 정산 금액이 계산 범위를 초과했습니다.');
  return { month, ...amounts };
}
