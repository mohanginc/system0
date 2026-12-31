import { editableShipping, shippingDetailsFromSource } from '../shipping-contact.mjs';
import { recordCoupangClosure } from '../order-channel-status.mjs';

const shipping = source => editableShipping(shippingDetailsFromSource(source));
const addressFields = ['baseAddress', 'detailedAddress', 'postalCode'];

export function sameCoupangShipping(original, source, { includeMemo = true } = {}) {
  const before = shipping(original), latest = shipping(source);
  // 엑셀의 수취인주소는 한 줄이다. 숫자 사이의 공백 등 단어 경계는 유지한다.
  if (original.location && !before.detailedAddress) {
    latest.baseAddress = [latest.baseAddress, latest.detailedAddress].filter(Boolean).join(' ');
    latest.detailedAddress = '';
  }
  for (const address of [before, latest]) {
    address.baseAddress = address.baseAddress.replace(/ {2,}/g, ' ');
    address.detailedAddress = address.detailedAddress.replace(/ {2,}/g, ' ');
    if (!includeMemo) address.memo = '';
  }
  return JSON.stringify(before) === JSON.stringify(latest);
}

// 직원이 편집한 상세주소가 새 기본주소나 우편번호에 조합되지 않게 이전 주소 전체를 보존한다.
export function coupangDeliveryConflict(previous, source, edits) {
  const before = shipping(previous), latest = shipping(source);
  const conflict = ['recipient','phone'].some(key =>
    Object.hasOwn(edits, key) && before[key] !== latest[key] && edits[key] !== latest[key]);
  const addressChanged = addressFields.some(key => before[key] !== latest[key]);
  if (!addressChanged || !addressFields.some(key => Object.hasOwn(edits, key) && edits[key] !== latest[key])) {
    return conflict ? edits : null;
  }
  return { ...Object.fromEntries(addressFields.map(key => [key, before[key]])), ...edits };
}

const change = '쿠팡 수집 · 출고 등록 후 ';
const lookup = '쿠팡 수집 · 상세 조회 미확인';
const registered = '쿠팡 API · 등록 송장 확인 필요';

// 취소 대기 중에도 배송지가 바뀔 수 있으므로 직전 수집값이 아닌 출고 당시 원본과 대조한다.
function changeReason(box, order, source, previous) {
  if (!box.original) return '쿠팡 수집 · 출고 등록 후 주문 원본 확인 필요';
  const original = JSON.parse(box.original);
  let before = original.columns?.shippingGroupId ? original.columns : previous;
  if (original.location) {
    // 엑셀 스냅샷은 정규화 전의 셀 자료형과 공백을 보존한다.
    before = { ...before, quantity: Number(String(before.quantity).replaceAll(',', '')),
      shippingGroupId: String(before.shippingGroupId).trim(), originalName: before.originalName.trim(),
      optionName: typeof before.optionName === 'string' ? before.optionName.trim() : '' };
  }
  const quantity = Number.isInteger(before.shippingCount) ? before.shippingCount - before.cancelCount : before.quantity;
  if (order.quantity !== quantity) return change + '수량 변경';
  if (order.originalName !== before.originalName || order.optionName !== before.optionName) return change + '상품 변경';
  if (order.shippingGroupId !== before.shippingGroupId) return change + '배송번호 변경';
  if (!sameCoupangShipping(original, source)) return change + '배송지 변경';
  return '';
}

export function syncCoupangDispatch(db, itemId, order, previous, source) {
  const active = db.prepare(`SELECT d.dispatch_box_id AS id, x.dispatch_state AS state, x.reason,
      (SELECT s.source_json FROM order_intake_snapshots s WHERE s.item_id=d.order_item_id AND s.source_method<>'manual'
        AND s.recorded_at<=b.registered_at ORDER BY s.recorded_at DESC,s.id DESC LIMIT 1) AS original
    FROM active_dispatch_items d JOIN active_dispatch_boxes b ON b.id=d.dispatch_box_id
    LEFT JOIN order_dispatch_completions c ON c.dispatch_box_id=d.dispatch_box_id
    LEFT JOIN order_dispatch_cancellations x ON x.dispatch_box_id=d.dispatch_box_id AND x.order_item_id=d.order_item_id
    WHERE d.order_item_id=? AND d.provider='coupang' AND d.shipment_type<>'exchange' AND c.completed_at IS NULL`).all(itemId);
  const returned = order?.claimStatus === 'RETURN_DONE' && order.status === 'RETURNED';
  const canceled = returned || order?.claimStatus === 'CANCEL_DONE' && order.quantity === 0 && order.validQuantity === true;

  const now = new Date().toISOString();
  if (canceled || order?.claimStatus === 'RETURN_DONE') recordCoupangClosure(db, itemId, order.claimStatus, now);
  if (!active.length) return;
  const mark = db.prepare(`INSERT INTO order_dispatch_cancellations
    (dispatch_box_id,order_item_id,dispatch_state,reason,unverified,checked_at,query_started_at,evidence_changed_at)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(dispatch_box_id,order_item_id) DO UPDATE SET
    dispatch_state=excluded.dispatch_state, reason=excluded.reason, unverified=excluded.unverified,
    checked_at=excluded.checked_at, query_started_at=excluded.query_started_at, evidence_changed_at=excluded.evidence_changed_at`);
  for (const box of active) {
    if (box.state === 'canceled') continue;
    if (box.state === 'hold' && !box.reason.startsWith('쿠팡 수집 · ') &&
        !(canceled && box.reason.startsWith('쿠팡 API · '))) continue;
    let reason;
    if (!order) reason = lookup;
    else if (returned) reason = '쿠팡 수집 · 전량 반품 완료';
    else if (canceled) reason = '쿠팡 수집 · 취소 완료';
    else if (order.trackingNumber || order.invoiceUploaded || order.state === 'closed') reason = registered;
    else if (order.state !== 'pending') reason = '쿠팡 수집 · ' + (order.holdReason || '주문 상태 확인 필요');
    else reason = changeReason(box, order, source, previous);
    if (!reason && box.state === 'hold') {
      db.prepare('DELETE FROM order_dispatch_cancellations WHERE dispatch_box_id=? AND order_item_id=?').run(box.id, itemId);
    }
    if (reason && reason !== box.reason) mark.run(box.id, itemId, canceled ? 'canceled' : 'hold', reason, Number(!order), now, now, now);
  }
}
