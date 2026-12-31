import { createHash } from 'node:crypto';
import { transaction } from './database.mjs';

const ordinary = {
  PAYMENT_WAITING: ['payment_waiting', '결제 대기'],
  PAYED: ['paid', '결제 완료'],
  DELIVERING: ['delivering', '배송 중'],
  DELIVERED: ['delivered', '배송 완료'],
  PURCHASE_DECIDED: ['purchase_decided', '구매 확정'],
  CANCELED: ['canceled', '취소 완료'],
  CANCELED_BY_NOPAYMENT: ['canceled', '미결제 취소'],
  EXCHANGED: ['exchange_completed', '교환 완료'],
  RETURNED: ['return_completed', '반품 완료'],
};
const returnClaims = {
  RETURN_REQUEST: ['return_requested', '반품 요청'],
  COLLECTING: ['return_collecting', '반품 수거 중'],
  COLLECT_DONE: ['return_collected', '반품 수거 완료'],
  RETURN_HOLD: ['return_held', '반품 보류'],
  RETURN_DONE: ['return_completed', '반품 완료'],
  RETURN_REJECT: ['return_rejected', '반품 철회'],
};
const otherClaims = {
  CANCEL_REQUEST: ['cancel_requested', '취소 요청'],
  CANCELING: ['cancel_processing', '취소 처리 중'],
  ADMIN_CANCELING: ['cancel_processing', '직권 취소 중'],
  CANCEL_DONE: ['canceled', '취소 완료'],
  ADMIN_CANCEL_DONE: ['canceled', '직권 취소 완료'],
  CANCEL_REJECT: ['cancel_rejected', '취소 철회'],
  ADMIN_CANCEL_REJECT: ['cancel_rejected', '직권 취소 철회'],
  EXCHANGE_REQUEST: ['exchange_requested', '교환 요청'],
  EXCHANGE_REDELIVERING: ['exchange_reshipping', '교환 재배송 중'],
  EXCHANGE_DONE: ['exchange_completed', '교환 완료'],
  EXCHANGE_REJECT: ['exchange_rejected', '교환 철회'],
};
const partialReturn = ['return_partial_completed', '일부 반품 완료'];
const terminalReturns = new Set(['return_completed', 'return_partial_completed', 'return_rejected']);
const activeReturn = code => code.startsWith('return_') && !terminalReturns.has(code);
const codeText = value => typeof value === 'string' && /^[A-Z][A-Z_]{0,40}$/.test(value) ? value : '';
const claimIdText = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value) ? value : '';
const quantity = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function isNaverFullCancellation(remote) {
  return (remote.remainQuantity ?? remote.quantity) === 0
    && (remote.status === 'CANCELED' || remote.status === 'CANCELED_BY_NOPAYMENT'
      || remote.status === 'PAYED' && ['CANCEL_DONE', 'ADMIN_CANCEL_DONE'].includes(remote.claimStatus));
}

// 상품주문 하나의 취소를 모든 미완료 분리 상자에 반영한다. 합배송의 나머지 상품은 그대로 둔다.
function cancelActiveDispatchItems(db, target, observedAt, changedAt) {
  db.prepare(`INSERT INTO order_dispatch_cancellations
      (dispatch_box_id, order_item_id, dispatch_state, reason, unverified, checked_at, query_started_at, evidence_changed_at)
    SELECT i.dispatch_box_id, i.order_item_id, 'canceled', '네이버 주문 취소 완료', 0, ?, ?, ?
    FROM active_dispatch_items i
    LEFT JOIN order_dispatch_completions c ON c.dispatch_box_id = i.dispatch_box_id
    WHERE i.order_item_id = ? AND i.provider = 'naver' AND i.product_order_id = ?
      AND i.shipment_type <> 'exchange' AND c.completed_at IS NULL
    ON CONFLICT(dispatch_box_id, order_item_id) DO UPDATE SET
      dispatch_state = excluded.dispatch_state, reason = excluded.reason, unverified = 0,
      checked_at = excluded.checked_at, query_started_at = excluded.query_started_at,
      evidence_changed_at = coalesce(excluded.evidence_changed_at, evidence_changed_at)
    WHERE dispatch_state <> 'canceled' AND query_started_at <= excluded.query_started_at
      AND (evidence_changed_at IS NULL OR excluded.evidence_changed_at IS NULL OR evidence_changed_at <= excluded.evidence_changed_at)`)
    .run(new Date().toISOString(), observedAt, changedAt, target.id, target.productOrderId);
}

export function isNaverReturn(code) {
  return Boolean(code?.startsWith('return_') && code !== 'return_rejected');
}

export function normalizeNaverOrderStatus(remote) {
  const orderStatus = codeText(remote?.status);
  if (!Object.hasOwn(ordinary, orderStatus)) return null;
  const claimStatus = codeText(remote.claimStatus), claimId = claimIdText(remote.claimId);
  const claimType = codeText(remote.claimType) || (claimStatus.startsWith('RETURN_') ? 'RETURN' : '');
  const remainQuantity = quantity(remote.remainQuantity);
  let pair = ordinary[orderStatus];
  if (orderStatus !== 'RETURNED') {
    if (claimType === 'RETURN' && Object.hasOwn(returnClaims, claimStatus)) {
      pair = claimStatus === 'RETURN_DONE' && remainQuantity > 0 ? partialReturn : returnClaims[claimStatus];
    } else if (Object.hasOwn(otherClaims, claimStatus)) pair = otherClaims[claimStatus];
  }
  const [code, label] = pair;
  const changedAt = date(remote.changedAt) || date(remote.claimChangedAt);
  return { code, label, highlight: code.startsWith('return_'), orderStatus, claimType, claimStatus, claimId, remainQuantity, changedAt };
}

function publicStatus(row) {
  if (!row) return null;
  const { code, orderStatus, claimStatus, claimType, ...timestamps } = row;
  const normalized = normalizeNaverOrderStatus({ status: orderStatus, claimType, claimStatus, remainQuantity: row.remainQuantity });
  return { code, label: normalized?.label || code, highlight: code.startsWith('return_'), ...timestamps };
}

export function readOrderChannelStatuses(db, itemIds) {
  if (!itemIds.length) return new Map();
  const rows = db.prepare(`SELECT c.order_item_id AS orderItemId, h.code, h.order_status AS orderStatus,
    h.claim_type AS claimType, h.claim_status AS claimStatus, h.remain_quantity AS remainQuantity,
    c.observed_at AS observedAt, c.evidence_changed_at AS changedAt
    FROM order_channel_status_current c JOIN order_channel_status_history h ON h.id=c.history_id
    WHERE c.order_item_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(itemIds));
  return new Map(rows.map(({ orderItemId, ...row }) => [orderItemId, publicStatus(row)]));
}

export function readOrderChannelHistory(db, itemId) {
  return db.prepare(`SELECT code, order_status AS orderStatus, claim_type AS claimType, claim_status AS claimStatus,
    claim_id AS claimId, remain_quantity AS remainQuantity, changed_at AS changedAt, observed_at AS observedAt
    FROM order_channel_status_history WHERE order_item_id=? ORDER BY id DESC`).all(itemId).map(publicStatus);
}

function matchingOrder(orders, remote, store) {
  const candidates = orders.filter(order => order.productOrderId === remote.productOrderId && order.orderId === remote.orderId);
  const remoteStore = typeof remote.store === 'string' ? remote.store.trim() : '';
  const exact = remoteStore ? candidates.find(order => order.store === remoteStore) : null;
  const match = exact || (candidates.length === 1 && (!remoteStore || candidates[0].store === 'default') ? candidates[0] : null);
  return match && (!store || store === 'default' || match.store === store) ? match : null;
}

function sameTransition(old, next) {
  return old?.code === next.code && old.claim_status === next.claimStatus && old.claim_type === next.claimType
    && (old.claim_id || '') === next.claimId;
}

function shouldAccept(old, next, observedAt) {
  if (!old) return true;
  if (old.observed_at > observedAt || next.changedAt && old.evidence_changed_at && next.changedAt < old.evidence_changed_at) return false;
  if (old.code.startsWith('return_') && !next.highlight && !next.claimType
    && (activeReturn(old.code) || !next.changedAt || next.changedAt <= (old.evidence_changed_at || old.observed_at))) return false;
  if (terminalReturns.has(old.code) && activeReturn(next.code)) {
    if (next.claimId && next.claimId === old.claim_id) return false;
    if ((!next.claimId || !old.claim_id) && (!next.changedAt || next.changedAt <= (old.evidence_changed_at || old.observed_at))) return false;
  }
  return true;
}

function statusWriter(db) {
  const previous = db.prepare(`SELECT h.*, c.evidence_changed_at, c.observed_at
    FROM order_channel_status_current c JOIN order_channel_status_history h ON h.id=c.history_id
    WHERE c.order_item_id=?`);
  const append = db.prepare(`INSERT INTO order_channel_status_history
    (order_item_id, code, order_status, claim_type, claim_status, claim_id, remain_quantity, changed_at, observed_at, evidence_key)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(order_item_id,evidence_key) DO NOTHING RETURNING id`);
  const setCurrent = db.prepare(`INSERT INTO order_channel_status_current (order_item_id,history_id,evidence_changed_at,observed_at)
    VALUES (?,?,?,?) ON CONFLICT(order_item_id) DO UPDATE SET history_id=excluded.history_id,
    evidence_changed_at=excluded.evidence_changed_at, observed_at=excluded.observed_at`);
  return (itemId, next, observedAt) => {
    const old = previous.get(itemId);
    if (!shouldAccept(old, next, observedAt)) return false;
    const same = sameTransition(old, next);
    const eventId = same ? old.id : append.get(itemId, next.code, next.orderStatus, next.claimType, next.claimStatus,
      next.claimId, next.remainQuantity, next.changedAt, observedAt, hash([next.code, next.claimType,
        next.claimStatus, next.claimId, next.changedAt, next.changedAt ? null : old?.id]))?.id;
    if (eventId === undefined) return false;
    setCurrent.run(itemId, eventId, next.changedAt || old?.evidence_changed_at || null, observedAt);
    return true;
  };
}

// 쿠팡 확정 클레임은 기존 주문별 이력과 정산에 함께 반영한다. 호출자의 트랜잭션 안에서 기록한다.
export function recordCoupangClosure(db, itemId, claimStatus, observedAt) {
  const returned = claimStatus === 'RETURN_DONE';
  if (!returned && claimStatus !== 'CANCEL_DONE') return;
  if (!db.prepare("SELECT 1 FROM order_intake_items WHERE id=? AND provider='coupang' AND is_deleted=0").get(itemId)) return;
  statusWriter(db)(itemId, { code: returned ? 'return_completed' : 'canceled', orderStatus: returned ? 'RETURNED' : 'CANCELED',
    claimType: returned ? 'RETURN' : 'CANCEL', claimStatus, claimId: '', remainQuantity: 0, changedAt: null }, observedAt);
}

export function recordNaverOrderStatuses(db, observations, { store, observedAt = new Date().toISOString(), orderItemId } = {}) {
  const seenIds = new Set(), duplicateIds = new Set();
  for (const row of observations) {
    if (seenIds.has(row?.productOrderId)) duplicateIds.add(row.productOrderId);
    if (row?.productOrderId) seenIds.add(row.productOrderId);
  }
  if (!seenIds.size || !(observedAt = date(observedAt))) return new Map();
  return transaction(db, () => {
    const local = db.prepare(`SELECT id, store, order_id AS orderId, product_order_id AS productOrderId
      FROM order_intake_items WHERE provider='naver' AND is_deleted=0
      AND product_order_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...seenIds]));
    const updateStatus = statusWriter(db);
    const matched = [];
    for (const remote of observations) {
      if (!remote?.productOrderId || duplicateIds.has(remote.productOrderId)) continue;
      const target = matchingOrder(local, remote, store), next = normalizeNaverOrderStatus(remote);
      if (!target || orderItemId !== undefined && target.id !== orderItemId || !next) continue;
      matched.push(target.id);
      if (!updateStatus(target.id, next, observedAt)) continue;
      if (next.code === 'canceled' && isNaverFullCancellation(remote)) {
        cancelActiveDispatchItems(db, target, observedAt, next.changedAt);
      }
    }
    return readOrderChannelStatuses(db, matched);
  });
}

export async function refreshOrderChannelStatus(db, itemId, naver) {
  const target = Number.isSafeInteger(itemId) && itemId > 0 && db.prepare(`SELECT id, provider, store, product_order_id AS productOrderId
    FROM order_intake_items WHERE id=? AND is_deleted=0`).get(itemId);
  if (!target) throw Object.assign(new Error('저장된 상품주문을 찾을 수 없습니다.'), { status: 404 });
  if (target.provider !== 'naver') throw Object.assign(new Error('네이버 상품주문만 판매채널 상태를 조회할 수 있습니다.'), { status: 409 });
  const observedAt = new Date().toISOString();
  let response;
  try { response = await naver.queryProductOrders([target.productOrderId]); }
  catch { throw Object.assign(new Error('네이버에서 상품주문 상태를 조회하지 못했습니다.'), { status: 502 }); }
  if (!Array.isArray(response) || response.length !== 1 || response[0]?.productOrderId !== target.productOrderId) {
    throw Object.assign(new Error('네이버에서 현재 상품주문의 상태를 확인하지 못했습니다.'), { status: 502 });
  }
  const status = recordNaverOrderStatuses(db, response, { store: target.store, observedAt, orderItemId: target.id }).get(target.id);
  if (!status) throw Object.assign(new Error('네이버의 주문·판매채널 응답을 저장된 상품주문과 대조하지 못했습니다.'), { status: 409 });
  return { orderItemId: target.id, status, history: readOrderChannelHistory(db, target.id) };
}
