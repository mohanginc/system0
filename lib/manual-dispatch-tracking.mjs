import { transaction } from './database.mjs';
import { getDispatchCompletion } from './dispatch-completion.mjs';
import { dispatchReference } from './dispatch-reference.mjs';

const fail = (message, code, status = 409) => Object.assign(new Error(message), { code, status });
const trackingPattern = /^\d{10,14}$/;

export function readManualDispatchTracking(db, boxIds) {
  if (!boxIds.length) return new Map();
  const rows = db.prepare(`SELECT dispatch_box_id AS boxId, tracking_number AS number, carrier_name AS carrierName,
    carrier_code AS carrierCode, linked_at AS linkedAt, reason FROM order_dispatch_manual_tracking
    WHERE dispatch_box_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(boxIds));
  return new Map(rows.map(({ boxId, ...tracking }) => [boxId, tracking]));
}

function result(boxId, { number, carrierCode, carrierName, linkedAt }, changed) {
  return { boxId, tracking: { number, carrierCode, carrierName, ...(linkedAt ? { linkedAt } : {}) }, changed };
}

export function setManualDispatchTracking(db, boxId, input, { readTracking, findLabelClaims, readBoxLabels, findCarrier }) {
  if (!Number.isSafeInteger(boxId) || boxId < 1 || !input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !['carrierCode', 'trackingNumber', 'reason'].includes(key))) {
    throw fail('수동 주문의 출고 상자와 송장 정보를 확인해 주세요.', 'manual_tracking_input', 400);
  }
  const { carrierCode, trackingNumber, reason } = input;
  const carrier = typeof carrierCode === 'string' ? findCarrier(carrierCode) : null;
  const number = typeof trackingNumber === 'string' && trackingNumber.trim();
  if (!carrier || !number || !trackingPattern.test(number) || typeof reason !== 'string' || !reason.trim() || reason.length > 200) {
    throw fail('택배사, 10~14자리 송장번호와 확인 사유를 입력해 주세요.', 'manual_tracking_input', 400);
  }

  return transaction(db, () => {
    const box = getDispatchCompletion(db, [boxId]).get(boxId);
    if (!box) throw fail('출고 상자를 찾을 수 없습니다.', 'dispatch_box_not_found', 404);
    if (!box.manualOnly || box.blocked) {
      throw fail('취소·보류되지 않은 수동 주문 전용 출고 상자만 송장을 직접 연결할 수 있습니다.', 'manual_tracking_box_ineligible');
    }
    const prior = readManualDispatchTracking(db, [boxId]).get(boxId);
    const same = tracking => tracking?.number === number && (tracking.carrierCode ?? carrierCode) === carrierCode && tracking.carrierName === carrier.name;
    const changedLabel = () => fail('이 상자에 이미 다른 송장이 연결되어 있습니다. 송장 이력을 확인해 주세요.', 'manual_tracking_existing');
    if (prior && !same(prior)) throw changedLabel();
    if (box.completedAt && !prior) throw fail('완료한 상자는 송장을 직접 연결할 수 없습니다.', 'manual_tracking_box_ineligible');

    const date = new Date(Date.parse(box.registeredAt) + 9 * 3_600_000).toISOString().slice(0, 10);
    const reference = dispatchReference(date, boxId);
    const claims = findLabelClaims(carrierCode, number);
    const duplicateManual = db.prepare(`SELECT 1 FROM order_dispatch_manual_tracking
      WHERE carrier_code = ? AND tracking_number = ? AND dispatch_box_id <> ?`).get(carrierCode, number, boxId);
    const duplicateExchange = carrierCode === 'KGB'
      && db.prepare('SELECT 1 FROM order_exchange_tracking WHERE tracking_number = ?').get(number);
    if ([...claims].some(owner => owner !== reference) || duplicateManual || duplicateExchange) {
      throw fail('다른 출고에 연결된 송장번호입니다. 실제 상자의 송장을 확인해 주세요.', 'manual_tracking_duplicate');
    }

    const tracking = readTracking([boxId]).get(boxId), label = readBoxLabels(boxId);
    if (tracking?.number && !same(tracking)) throw changedLabel();
    if (label.state === 'unique' && (label.carrierCode !== carrierCode || label.number !== number)) throw changedLabel();
    if (label.state === 'review' || !['none', 'unique'].includes(label.state) || tracking?.needsReview && label.state !== 'unique') {
      throw fail('로젠 원본에서 이 상자의 유효 송장 하나를 확인해 주세요.', 'manual_tracking_label_uncertain');
    }
    if (prior) return result(boxId, prior, false);
    if (tracking?.number) return result(boxId, { ...tracking, carrierCode }, false);

    const linkedAt = new Date().toISOString();
    db.prepare(`INSERT INTO order_dispatch_manual_tracking (dispatch_box_id, carrier_code, carrier_name, tracking_number, linked_at, reason)
      VALUES (?, ?, ?, ?, ?, ?)`).run(boxId, carrierCode, carrier.name, number, linkedAt, reason.trim());
    return result(boxId, { number, carrierCode, carrierName: carrier.name, linkedAt }, true);
  });
}
