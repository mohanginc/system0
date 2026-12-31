import { transaction } from './database.mjs';
import { shippingAddressFromSource } from './shipping-contact.mjs';
import { isNaverFullCancellation, isNaverReturn, normalizeNaverOrderStatus, recordNaverOrderStatuses } from './order-channel-status.mjs';

export const naverClaimHoldReason = '네이버 상품주문의 상태나 클레임을 확인해 주세요.';

const canceledStatuses = new Set(['CANCELED', 'CANCELED_BY_NOPAYMENT']);
const cancelCompleted = new Set(['CANCEL_DONE', 'ADMIN_CANCEL_DONE']);
const cancelPending = new Set(['CANCEL_REQUEST', 'CANCELING', 'ADMIN_CANCELING']);
const saleStatuses = new Set(['PAYED', 'DELIVERING', 'DELIVERED', 'PURCHASE_DECIDED']);
const resolvedClaims = new Set(['', 'CANCEL_REJECT', 'ADMIN_CANCEL_REJECT', 'RETURN_REJECT', 'EXCHANGE_REJECT',
  'PURCHASE_DECISION_HOLDBACK_RELEASE']);
const auditStatuses = new Set([...canceledStatuses, ...saleStatuses, 'PAYMENT_WAITING', 'EXCHANGED', 'RETURNED']);
const auditClaims = new Set([...cancelCompleted, ...cancelPending, ...resolvedClaims, 'RETURN_REQUEST', 'RETURN_DONE',
  'EXCHANGE_REQUEST', 'EXCHANGE_DONE', 'COLLECTING', 'COLLECT_DONE', 'EXCHANGE_REDELIVERING', 'RETURN_HOLD',
  'EXCHANGE_HOLD', 'PURCHASE_DECISION_HOLDBACK']);
const placeStatuses = new Set(['NOT_YET', 'OK']);

const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const quantity = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const hold = (reason, problemCode, unverified = false) => ({ state: 'hold', reason, problemCode, unverified });
const auditStatus = (value, allowed) => allowed.has(value) ? value : value ? 'UNKNOWN' : null;
const present = value => typeof value === 'string' && value.trim() !== '';
const unmasked = value => present(value) && !/[*＊●•]/u.test(value);

function registeredItems(db, from, to, includeQuantities = false, includeBoxIds = []) {
  return db.prepare(`SELECT i.dispatch_box_id, i.order_item_id, i.provider, i.product_order_id,
    o.order_id, o.store, o.quantity AS source_quantity, o.manual_canceled,
    CASE WHEN ? THEN (SELECT sum(allocation.quantity) FROM active_dispatch_items allocation
      WHERE allocation.order_item_id = i.order_item_id) END AS registered_quantity,
    c.dispatch_state, c.reason, c.unverified, c.checked_at, c.evidence_changed_at,
    (SELECT json_extract(proof.value, '$.representative') FROM json_each(done.naver_proof_json, '$.products') proof
      WHERE json_extract(proof.value, '$.productOrderId') = i.product_order_id) AS outbound_number,
    json_extract(done.naver_proof_json, '$.carrierCode') AS outbound_carrier
    FROM active_dispatch_boxes b JOIN order_dispatch_items i ON i.dispatch_box_id = b.id
    JOIN order_intake_items o ON o.id = i.order_item_id
    LEFT JOIN order_dispatch_cancellations c ON c.dispatch_box_id = i.dispatch_box_id AND c.order_item_id = i.order_item_id
    LEFT JOIN order_dispatch_completions done ON done.dispatch_box_id = i.dispatch_box_id
      AND done.source = 'naver' AND done.completed_at IS NOT NULL
    WHERE (b.registered_at >= ? AND b.registered_at < ?)
      OR b.id IN (SELECT value FROM json_each(?))
    ORDER BY i.dispatch_box_id, i.order_item_id`).all(Number(includeQuantities), from, to, JSON.stringify(includeBoxIds));
}

function summarize(items, includeManual = false) {
  let lastCheckedAt = null;
  const grouped = new Map();
  for (const item of items) {
    if (!grouped.has(item.dispatch_box_id)) grouped.set(item.dispatch_box_id, []);
    grouped.get(item.dispatch_box_id).push(item);
    if (item.provider === 'naver' && item.checked_at && (!lastCheckedAt || item.checked_at > lastCheckedAt)) lastCheckedAt = item.checked_at;
  }
  const boxes = new Map();
  let unverifiedCount = 0;
  for (const [boxId, rows] of grouped) {
    if (!rows.some(row => row.provider === 'naver' || (includeManual && (row.manual_canceled || row.dispatch_state)))) continue;
    const isCanceled = row => row.dispatch_state === 'canceled' || (includeManual && row.manual_canceled);
    if (rows.every(isCanceled)) {
      const channel = rows.every(row => row.provider === 'coupang') ? '쿠팡' : rows.every(row => row.provider === 'naver') ? '네이버' : '판매채널';
      const dispatchReason = rows.every(row => row.dispatch_state === 'canceled') ? channel + ' 주문 취소 완료' : '주문 관리에서 수동 취소';
      boxes.set(boxId, { dispatchState: 'canceled', dispatchReason });
      continue;
    }
    const canceled = rows.some(isCanceled);
    const held = rows.find(row => row.dispatch_state === 'hold');
    const dispatchReason = canceled ? '상자 안에 취소된 상품이 있습니다.' : held?.reason || '';
    if (rows.some(row => row.dispatch_state === 'hold' && row.unverified)) unverifiedCount++;
    boxes.set(boxId, { dispatchState: canceled || held ? 'hold' : 'ready', dispatchReason });
  }
  return { lastCheckedAt, boxes, unverifiedCount };
}

export function dispatchCancellationStates(db, from, to, { includeBoxIds = [] } = {}) {
  const { lastCheckedAt, boxes } = summarize(registeredItems(db, from, to, false, includeBoxIds), true);
  return { lastCheckedAt, boxes };
}

export function naverCancellationObservation(row, remote) {
  if (!remote) return hold('네이버 상품주문의 취소 상태를 확인하지 못했습니다.', 'remote_order_missing', true);
  if (row.outbound_number && isNaverReturn(normalizeNaverOrderStatus(remote)?.code)
    && (!remote.trackingNumber || remote.trackingNumber === row.outbound_number)
    && (!remote.deliveryCompanyCode || remote.deliveryCompanyCode === row.outbound_carrier)
    && !remote.isWrongTrackingNumber && remote.deliveryStatus !== 'WRONG_INVOICE') {
    return { state: 'ready', reason: '', unverified: false };
  }
  const remain = quantity(remote.remainQuantity ?? remote.quantity);
  const original = quantity(remote.financial?.orderedQuantity);
  const claim = typeof remote.claimStatus === 'string' ? remote.claimStatus : '';
  if (remain === null || (original !== null && remain > original)) {
    return hold('네이버 상품주문의 수량을 확인하지 못했습니다.', 'remote_quantity_unverified', true);
  }
  if (isNaverFullCancellation(remote)) {
    return { state: 'canceled', reason: '네이버 주문 취소 완료', unverified: false };
  }
  if (cancelPending.has(claim)) return hold('네이버 주문 취소 요청 또는 처리 중입니다.', 'remote_cancellation_pending');
  if (remain > 0 && (cancelCompleted.has(claim) || remain < Math.max(original ?? 0, row.registered_quantity, row.source_quantity))) {
    return hold('일부 상품 수량이 취소되었거나 출고 수량과 다릅니다.', 'remote_quantity_mismatch');
  }
  if (!saleStatuses.has(remote.status) || remain === 0 || !resolvedClaims.has(claim)) {
    return hold(naverClaimHoldReason, 'remote_status_or_claim');
  }
  return { state: 'ready', reason: '', unverified: false };
}

const scopeKey = row => JSON.stringify([row.store, row.order_id]);

function addressTextMatch(savedSource, remote) {
  if (!savedSource || !unmasked(remote?.address) || present(remote.detailAddress) && !unmasked(remote.detailAddress)) return null;
  let saved;
  try { saved = shippingAddressFromSource(JSON.parse(savedSource)); }
  catch { return null; }
  if (!unmasked(saved?.baseAddress) || present(saved.detailedAddress) && !unmasked(saved.detailedAddress)) return null;
  const compact = (base, detail) => [base, detail].join(' ').normalize('NFC').replace(/[\s,]/gu, '');
  return compact(saved.baseAddress, saved.detailedAddress) === compact(remote.address, remote.detailAddress);
}

function auditOrder(row, lookup, remote, savedSource) {
  return { boxId: row.dispatch_box_id, orderItemId: row.order_item_id, provider: row.provider, store: row.store,
    productOrderId: row.product_order_id, orderId: row.order_id, lookup,
    ...(remote ? { status: auditStatus(remote.status, auditStatuses), placeOrderStatus: auditStatus(remote.placeOrderStatus, placeStatuses),
      claimStatus: auditStatus(remote.claimStatus, auditClaims), remainQuantity: quantity(remote.remainQuantity ?? remote.quantity),
      addressAvailable: unmasked(remote.address) && (!present(remote.detailAddress) || unmasked(remote.detailAddress)),
      phoneAvailable: unmasked(remote.phone), trackingPresent: present(remote.trackingNumber),
      remoteChangedAt: timestamp(remote.changedAt), addressTextMatchesSaved: addressTextMatch(savedSource, remote) } : {}) };
}

export async function checkDispatchCancellations(db, from, to, naver, { includeBoxIds = [], onAudit } = {}) {
  const startedAt = new Date().toISOString();
  const targets = registeredItems(db, from, to, true, includeBoxIds).filter(item => item.provider === 'naver');
  const ids = [...new Set(targets.map(item => item.product_order_id))];
  const scopes = new Map();
  for (const item of targets) {
    if (!scopes.has(item.product_order_id)) scopes.set(item.product_order_id, new Set());
    scopes.get(item.product_order_id).add(scopeKey(item));
  }
  const remoteById = new Map();
  let checkedAt = null, reasonCode = 'naver_cancellation_lookup_failed';
  try {
    const response = ids.length ? await naver.queryProductOrders(ids, { includeIntake: true, allowMissing: true }) : [];
    checkedAt = new Date().toISOString();
    reasonCode = 'naver_cancellation_invalid_response';
    if (!Array.isArray(response)) throw new Error('네이버 상품주문 상세 결과를 확인할 수 없습니다.');
    for (const remote of response) {
      const id = remote?.productOrderId;
      if (!scopes.has(id) || remoteById.has(id)) throw new Error('네이버 상품주문 조회 결과에 잘못되거나 중복된 주문번호가 있습니다.');
      remoteById.set(id, remote);
    }
  } catch (error) {
    onAudit?.({ queriedAt: startedAt, checkedAt, outcome: 'failed', reasonCode,
      orders: targets.map(row => ({ ...auditOrder(row, 'rejected'), problemCode: reasonCode })) });
    throw error;
  }

  const lookups = targets.map(row => {
    const remote = remoteById.get(row.product_order_id);
    const matched = remote?.orderId === row.order_id && (remote.store && row.store !== 'default'
      ? remote.store === row.store : scopes.get(row.product_order_id).size === 1);
    return { row, remote: matched ? remote : null, lookup: matched ? 'matched' : remote ? 'rejected' : 'missing' };
  });
  const savedAddress = onAudit && db.prepare(`SELECT source_json FROM order_intake_snapshots
    WHERE item_id = ? AND source_method IN ('list', 'detail') ORDER BY recorded_at DESC, id DESC LIMIT 1`);
  const orders = onAudit ? lookups.map(({ row, lookup, remote }) => auditOrder(row, lookup, remote,
    remote ? savedAddress.get(row.order_item_id)?.source_json : null)) : [];
  let matchedCount = 0;
  try {
    transaction(db, () => {
      const activeTargets = registeredItems(db, from, to, false, includeBoxIds).filter(item => item.provider === 'naver');
      const activeItems = new Set(activeTargets.map(item => `${item.dispatch_box_id}:${item.order_item_id}`));
      const previous = db.prepare('SELECT * FROM order_dispatch_cancellations WHERE dispatch_box_id = ? AND order_item_id = ?');
      const save = db.prepare(`INSERT INTO order_dispatch_cancellations
        (dispatch_box_id,order_item_id,dispatch_state,reason,unverified,checked_at,query_started_at,evidence_changed_at) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(dispatch_box_id,order_item_id) DO UPDATE SET dispatch_state=excluded.dispatch_state,reason=excluded.reason,
          unverified=excluded.unverified,checked_at=excluded.checked_at,query_started_at=excluded.query_started_at,
          evidence_changed_at=excluded.evidence_changed_at`);
      const observations = new Map();
      for (const [index, { row, remote, lookup }] of lookups.entries()) {
        const evidence = orders[index];
        if (!activeItems.has(`${row.dispatch_box_id}:${row.order_item_id}`)) {
          if (evidence) evidence.problemCode = 'target_no_longer_active';
          continue;
        }
        if (remote) {
          matchedCount++;
          observations.set(row.product_order_id, remote);
        }
        const result = naverCancellationObservation(row, remote);
        const changed = timestamp(remote?.changedAt);
        const prior = previous.get(row.dispatch_box_id, row.order_item_id), oldEvidence = prior?.evidence_changed_at;
        const newerCheck = prior?.query_started_at > startedAt;
        const retainReason = newerCheck ? 'newer_check'
          : prior?.dispatch_state === 'canceled' ? 'confirmed_cancellation'
          : changed && oldEvidence && changed < oldEvidence ? 'older_evidence'
          : prior?.dispatch_state === 'hold' && result.state === 'ready' && oldEvidence && (!changed || changed <= oldEvidence)
            ? 'unverified_release' : null;
        if (evidence) {
          evidence.observedState = result.state;
          evidence.appliedState = retainReason ? prior.dispatch_state : result.state;
          evidence.problemCode = lookup === 'rejected' ? 'remote_order_scope_mismatch' : result.problemCode ?? null;
          evidence.evidenceRetained = Boolean(retainReason);
          if (retainReason) {
            evidence.retentionCode = retainReason;
            evidence.retainedEvidenceAt = oldEvidence ?? null;
          }
        }
        if (newerCheck) continue;
        if (retainReason) {
          save.run(row.dispatch_box_id, row.order_item_id, prior.dispatch_state, prior.reason, prior.unverified, checkedAt, startedAt, oldEvidence);
        } else {
          save.run(row.dispatch_box_id, row.order_item_id, result.state, result.reason, Number(result.unverified), checkedAt,
            startedAt, changed || oldEvidence || null);
        }
      }
      recordNaverOrderStatuses(db, [...observations.values()], { observedAt: startedAt });
    });
  } catch (error) {
    reasonCode = 'naver_cancellation_apply_failed';
    onAudit?.({ queriedAt: startedAt, checkedAt, outcome: 'failed', reasonCode,
      orders: lookups.map(({ row, lookup, remote }) => ({ ...auditOrder(row, lookup, remote), problemCode: reasonCode })) });
    throw error;
  }
  onAudit?.({ queriedAt: startedAt, checkedAt, outcome: 'succeeded', orders });
  const { lastCheckedAt, boxes, unverifiedCount } = summarize(registeredItems(db, from, to, false, includeBoxIds));
  const counts = { ready: 0, hold: 0, canceled: 0 };
  for (const box of boxes.values()) counts[box.dispatchState]++;
  return { lastCheckedAt, naverBoxCount: boxes.size, queriedCount: ids.length, matchedCount, readyCount: counts.ready,
    holdCount: counts.hold, canceledCount: counts.canceled, unverifiedCount, missingCount: targets.length - matchedCount };
}
