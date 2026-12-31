import { dispatchCompletionActions, getDispatchCompletion } from './dispatch-completion.mjs';
import { archivedDispatchTrackingTime, CARRIERS, dispatchBoxTracking } from './invoices.mjs';
import { readManualDispatchTracking } from './manual-dispatch-tracking.mjs';
import { readOrderChannelHistory, readOrderChannelStatuses } from './order-channel-status.mjs';

const error = (message, status) => Object.assign(new Error(message), { status });

export function orderStatusHistory(db, itemId, boxId) {
  if (!Number.isSafeInteger(itemId) || itemId < 1 || boxId !== undefined && (!Number.isSafeInteger(boxId) || boxId < 1)) {
    throw error('상품주문과 출고 상자 번호를 확인해 주세요.', 400);
  }
  const order = db.prepare('SELECT provider, product_order_id FROM order_intake_items WHERE id = ? AND is_deleted = 0').get(itemId);
  if (!order) throw error('저장된 상품주문을 찾을 수 없습니다.', 404);
  const boxes = db.prepare(`SELECT b.id, b.dispatch_number AS dispatchNumber, b.registered_at AS registeredAt,
    b.reverted_at AS revertedAt, c.completed_at AS completedAt, c.source
    FROM order_dispatch_items i JOIN order_dispatch_boxes b ON b.id = i.dispatch_box_id
    LEFT JOIN order_dispatch_completions c ON c.dispatch_box_id = b.id
    WHERE i.order_item_id = ? AND (? IS NULL OR b.id = ?) ORDER BY b.id`).all(itemId, boxId ?? null, boxId ?? null);
  if (boxId !== undefined && !boxes.length) throw error('이 상품주문의 출고 상자를 찾을 수 없습니다.', 404);

  const activeIds = boxes.filter(box => !box.revertedAt).map(box => box.id);
  const completion = getDispatchCompletion(db, activeIds);
  const tracking = dispatchBoxTracking(db, activeIds);
  const manualLinks = readManualDispatchTracking(db, activeIds);
  const completionChanges = db.prepare(`SELECT a.occurred_at AS at, a.source, json_extract(a.details_json, '$.completed') AS completed,
    json_extract(a.details_json, '$.changedBoxIds') AS changedBoxIds, json_extract(a.details_json, '$.logenScans') AS logenScans
    FROM work_audit a JOIN work_audit_orders o ON o.event_id = a.id
    WHERE o.order_item_id = ? AND a.action = 'dispatch.completion.edit' AND a.outcome = 'success'
      AND json_type(a.details_json, '$.changedBoxIds') = 'array'`).all(itemId);
  const entries = [], manualTargets = [];
  for (const box of boxes) {
    const { id, dispatchNumber, registeredAt, revertedAt, completedAt, source } = box;
    entries.push({ at: registeredAt, label: '출고 등록', dispatchNumber });
    if (revertedAt) entries.push({ at: revertedAt, label: '출고 등록 되돌림', dispatchNumber });
    const label = tracking.get(id), manual = manualLinks.get(id);
    if (manual) {
      entries.push({ at: manual.linkedAt, label: '송장 연결', source: 'manual', dispatchNumber,
        carrierName: manual.carrierName, trackingNumber: manual.number,
        detail: [manual.carrierName, manual.number, manual.reason].join(' · ') });
    } else if (label?.number) {
      const at = archivedDispatchTrackingTime(db, id, registeredAt, label);
      if (at) entries.push({ at, label: '송장 연결', source: label.carrierName === '로젠택배' ? 'logen' : undefined,
        dispatchNumber, carrierName: label.carrierName, trackingNumber: label.number,
        detail: [label.carrierName, label.number].join(' · ') });
    }
    const changes = completionChanges.filter(event => JSON.parse(event.changedBoxIds).includes(id));
    for (const change of changes) entries.push({ at: change.at, source: change.source, dispatchNumber,
      ...(change.logenScans ? { detail: JSON.parse(change.logenScans)[id] } : {}),
      label: change.completed ? order.provider === 'manual' ? '출고 완료' : '판매채널 송장 등록 완료' : '출고 완료 되돌림' });
    const proof = completion.get(id)?.partialProof ?? completion.get(id)?.naverProof;
    if (completedAt && proof?.canceledProductOrderIds) {
      const canceled = proof.canceledProductOrderIds.includes(order.product_order_id);
      entries.push({ at: completedAt, label: canceled ? '합배송 출고 처리 · 취소 유지' : '출고 완료',
        source: proof.operator.source, dispatchNumber, trackingNumber: proof.trackingNumber,
        detail: ['합배송 일부 취소', proof.trackingNumber, proof.operator.name].filter(Boolean).join(' · ') });
    } else if (completedAt && (source !== 'manual' || !changes.some(change => change.completed))) {
      entries.push({ at: completedAt, label: box.source === 'channel' && order.provider === 'naver' ? '보조 상자 출고 확인'
        : order.provider === 'manual' ? '출고 완료' : '판매채널 송장 등록 완료',
        source, dispatchNumber });
    }
    if (completion.has(id) && dispatchCompletionActions(completion.get(id), label).canEnterManualTracking) manualTargets.push(id);
  }
  const channelStatus = readOrderChannelStatuses(db, [itemId]).get(itemId);
  for (const event of readOrderChannelHistory(db, itemId)) {
    entries.push({ at: event.observedAt, label: event.label, source: order.provider, changedAt: event.changedAt });
  }
  for (const event of db.prepare(`SELECT observed_at AS at, state, reason AS detail, tracking_number AS trackingNumber,
    submission_id AS submissionId FROM channel_events e WHERE item_id=? AND (? IS NULL OR EXISTS (
      SELECT 1 FROM invoice_runs r, json_each(r.scope_json, '$.dispatchBoxIds') b WHERE r.id=e.run_id AND b.value=?))`)
    .all(itemId, boxId ?? null, boxId ?? null)) {
    if (event.state !== 'auxiliary') entries.push({ ...event, source: order.provider,
      label: event.submissionId ? '판매채널 송장 전송' : '판매채널 등록 확인' });
  }
  entries.sort((left, right) => right.at.localeCompare(left.at));

  return { entries, channelStatus, canRefreshNaver: order.provider === 'naver',
    ...(manualTargets.length === 1 ? { manualTracking: { boxId: manualTargets[0], carriers: CARRIERS } } : {}) };
}
