import { transaction } from './database.mjs';
import { naverClaimHoldReason } from './dispatch-cancellations.mjs';

const error = (message, status = 400) => Object.assign(new Error(message), { status });
const koreaDay = value => new Date(Date.parse(value) + 9 * 3600000).toISOString().slice(0, 10);

export function getDispatchCompletion(db, boxIds) {
  if (!boxIds.length) return new Map();
  const rows = db.prepare(`SELECT b.id, b.dispatch_number AS dispatchNumber, b.registered_at AS registeredAt,
    c.tracking_started_at AS trackingStartedAt, c.completed_at AS completedAt, c.source, c.reason, c.naver_proof_json,
    (SELECT partial_json FROM channel_box_proofs WHERE box_id=b.id AND c.source='channel') AS partial_json,
    NOT EXISTS(SELECT 1 FROM order_dispatch_items i
      WHERE i.dispatch_box_id = b.id AND (i.provider <> 'naver' OR i.shipment_type = 'exchange')) AS naverOnly,
    EXISTS(SELECT 1 FROM order_dispatch_items WHERE dispatch_box_id = b.id)
      AND NOT EXISTS(SELECT 1 FROM order_dispatch_items i JOIN order_intake_items o ON o.id = i.order_item_id
        WHERE i.dispatch_box_id = b.id AND (i.provider <> 'manual' OR o.provider <> 'manual' OR i.shipment_type = 'exchange'
          OR o.source_method = 'exchange_entry' OR EXISTS(SELECT 1 FROM order_exchanges e WHERE e.order_item_id = o.id))) AS manualOnly,
    (SELECT max(CASE
      WHEN o.manual_canceled = 1 OR o.is_deleted = 1 OR o.dispatch_hold = 1 OR x.dispatch_state = 'canceled' THEN 2
      WHEN x.dispatch_state = 'hold' THEN CASE
        WHEN x.reason = ? AND h.code GLOB 'return_*' AND h.code <> 'return_rejected' THEN 1 ELSE 2 END
      ELSE 0 END)
      FROM order_dispatch_items i JOIN order_intake_items o ON o.id = i.order_item_id
      LEFT JOIN order_dispatch_cancellations x ON x.dispatch_box_id = i.dispatch_box_id AND x.order_item_id = i.order_item_id
      LEFT JOIN order_channel_status_current s ON s.order_item_id = i.order_item_id
      LEFT JOIN order_channel_status_history h ON h.id = s.history_id
      WHERE i.dispatch_box_id = b.id) AS block_level
    FROM active_dispatch_boxes b LEFT JOIN order_dispatch_completions c ON c.dispatch_box_id = b.id
    WHERE b.id IN (SELECT value FROM json_each(?))`).all(naverClaimHoldReason, JSON.stringify(boxIds));
  return new Map(rows.map(({ block_level: blockLevel, naver_proof_json, partial_json, manualOnly, ...row }) => {
    const box = { ...row, naverOnly: Boolean(row.naverOnly), canComplete: !blockLevel && !row.completedAt,
      canUndo: row.source === 'manual' && Boolean(row.completedAt) };
    Object.defineProperties(box, {
      blocked: { value: Boolean(blockLevel) },
      canCheckReturn: { value: box.naverOnly && !row.completedAt && blockLevel === 1 },
      manualOnly: { value: Boolean(manualOnly) },
      naverProof: { value: naver_proof_json ? JSON.parse(naver_proof_json) : null },
      partialProof: { value: partial_json ? JSON.parse(partial_json) : null },
    });
    return [box.id, box];
  }));
}

export function dispatchCompletionActions(box, tracking, manualLogen = false) {
  const eligible = box.canComplete && Boolean(tracking?.number);
  const canRecheck = box.naverOnly && box.source === 'naver' && !box.blocked && tracking?.registrationRecheck && Boolean(tracking.number);
  return { canComplete: eligible && !box.naverOnly, canUndo: box.canUndo, canCheckNaver: Boolean((eligible && box.naverOnly) || canRecheck || (box.canCheckReturn && tracking?.number)),
    ...(eligible && isManualLogen(box, tracking) ? (manualLogen ? { canConfirmLogen: true } : { canCheckLogen: true }) : {}),
    ...(box.canComplete && !box.naverOnly && tracking?.addressReview ? { canConfirmAddress: true } : {}),
    ...(box.manualOnly && box.canComplete && !tracking?.number ? { canEnterManualTracking: true } : {}) };
}

export function pendingDispatchBoxIds(db, from = null, to = null, { includeLegacyCoupang = false } = {}) {
  return db.prepare(`SELECT b.id FROM active_dispatch_boxes b LEFT JOIN order_dispatch_completions c ON c.dispatch_box_id = b.id
    WHERE c.completed_at IS NULL AND (? IS NULL OR (b.registered_at >= ? AND b.registered_at < ?))
    AND (c.dispatch_box_id IS NOT NULL OR (? AND NOT EXISTS (
      SELECT 1 FROM order_dispatch_items i WHERE i.dispatch_box_id = b.id AND i.provider <> 'coupang'
    )))
    AND EXISTS(SELECT 1 FROM order_dispatch_items d JOIN order_intake_items o ON o.id = d.order_item_id
      LEFT JOIN order_dispatch_cancellations x ON x.dispatch_box_id = d.dispatch_box_id AND x.order_item_id = d.order_item_id
      WHERE d.dispatch_box_id = b.id AND o.is_deleted = 0 AND o.manual_canceled = 0 AND coalesce(x.dispatch_state, '') <> 'canceled')
    ORDER BY b.registered_at DESC, b.id DESC`).all(from, from, to, Number(includeLegacyCoupang)).map(row => row.id);
}

function isManualLogen(box, tracking) {
  return box.manualOnly && tracking?.carrierName === '로젠택배';
}

function completionTargets(db, input, scope) {
  const { boxIds, completed, reason, addressReviewKey } = input ?? {};
  if (!Array.isArray(boxIds) || !boxIds.length || boxIds.some(id => !Number.isSafeInteger(id) || id <= 0)
    || new Set(boxIds).size !== boxIds.length || typeof completed !== 'boolean') {
    throw error('출고 완료 또는 되돌리기 대상 상자를 확인해 주세요.');
  }
  if (reason != null && (typeof reason !== 'string' || reason.length > 500)) throw error('사유는 500자 이하로 입력해 주세요.');
  if (addressReviewKey != null && (!completed || boxIds.length !== 1 || typeof addressReviewKey !== 'string' || !/^[a-f0-9]{64}$/.test(addressReviewKey))) {
    throw error('배송지를 확인한 출고 상자와 송장 근거를 지정해 주세요.');
  }
  const boxes = getDispatchCompletion(db, boxIds);
  scope?.({ dispatchBoxIds: [...boxes.keys()] });
  if (boxes.size !== boxIds.length) throw error('선택한 출고 상자를 찾을 수 없습니다.', 404);
  const changedBoxIds = boxIds.filter(id => Boolean(boxes.get(id).completedAt) !== completed);
  if (changedBoxIds.some(id => !boxes.get(id)[completed ? 'canComplete' : 'canUndo'])) {
    throw error(completed ? '취소되거나 보류된 출고 상자는 완료할 수 없습니다.'
      : '수동으로 완료한 출고 상자만 되돌릴 수 있습니다.', 409);
  }
  if (completed && changedBoxIds.some(id => boxes.get(id).naverOnly)) {
    throw error('네이버 상자는 출고 확인으로 등록 상태를 조회해 주세요.', 409);
  }
  return { boxes, changedBoxIds };
}

// 로젠 응답을 기다리는 동안 SQLite 쓰기 잠금을 잡지 않는다.
export async function checkLogenDispatch(db, input, { scope, readTracking, logen }) {
  const checks = new Map();
  if (input?.completed !== true || logen.testOnly) return checks;
  const { boxes, changedBoxIds } = completionTargets(db, input, scope);
  const manual = changedBoxIds.filter(id => boxes.get(id).manualOnly);
  if (!manual.length) return checks;
  const tracking = readTracking(manual);
  const ids = manual.filter(id => isManualLogen(boxes.get(id), tracking.get(id)) && tracking.get(id).number);
  if (!ids.length) return checks;
  if (ids.length > 10) throw error('로젠 출고 확인은 한 번에 10상자까지 선택해 주세요.');
  const scans = await logen(ids.map(id => tracking.get(id).number));
  for (const id of ids) {
    const { number } = tracking.get(id);
    const scan = scans.get(number);
    if (!scan || koreaDay(scan.scannedAt) < koreaDay(boxes.get(id).registeredAt)) {
      throw error(`로젠 ${number}의 이동 기록을 확인하지 못했습니다. 출고 확인 대기로 유지합니다.`, 409);
    }
    checks.set(id, { number, detail: `로젠 ${scan.scannedAt.slice(0, 16).replace('T', ' ')} ${scan.status}` });
  }
  return checks;
}

export function setDispatchCompletion(db, input, { scope, readTracking, logenChecks = new Map(), manualLogen = false }) {
  return transaction(db, () => {
    const { boxes, changedBoxIds } = completionTargets(db, input, scope);
    const { boxIds, completed, reason, addressReviewKey } = input;
    const tracking = readTracking?.(boxIds, changedBoxIds.length ? addressReviewKey : undefined) || new Map();
    if (completed && changedBoxIds.some(id => !tracking.get(id)?.number)) {
      throw error('출고 완료 전에 상자에 적용할 송장번호를 확인해 주세요.', 409);
    }
    const now = new Date().toISOString();
    const save = db.prepare(`INSERT INTO order_dispatch_completions (dispatch_box_id, tracking_started_at, completed_at, source, reason)
      VALUES (?,?,?,?,?) ON CONFLICT(dispatch_box_id) DO UPDATE SET completed_at=excluded.completed_at, source=excluded.source, reason=excluded.reason`);
    for (const id of changedBoxIds) {
      const check = logenChecks.get(id), label = tracking.get(id);
      const requiredNumber = completed && isManualLogen(boxes.get(id), label) ? label.number : undefined;
      if (requiredNumber && manualLogen) {
        // 자동 조회용 이전 화면에서는 직원 확인 없이 완료 요청이 올 수 있다.
        if (input.confirmedLogen?.[id] !== requiredNumber) {
          throw error('목록을 새로고침한 뒤 로젠 송장번호와 실제 출고를 확인해 주세요.', 409);
        }
      } else if (check?.number !== requiredNumber) {
        throw error('상자에 적용할 로젠 송장을 다시 조회해 주세요.', 409);
      }
      save.run(id, now, completed ? now : null, completed ? 'manual' : null, check?.detail || reason?.trim() || null);
    }
    const current = getDispatchCompletion(db, boxIds);
    return { boxIds, changedBoxIds, boxes: boxIds.map(id => ({ ...current.get(id), ...dispatchCompletionActions(current.get(id), tracking.get(id), manualLogen),
      ...(addressReviewKey && tracking.get(id)?.number ? { tracking: tracking.get(id) } : {}) })) };
  });
}
