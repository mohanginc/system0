import { transaction } from './database.mjs';
import { dispatchBoxId, dispatchReference } from './dispatch-reference.mjs';
import { dispatchBoxTracking, invoiceDetail } from './invoices.mjs';

const koreaDate = value => new Date(new Date(value).getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

function expiresAt(now) {
  const cutoff = Date.parse(koreaDate(now) + 'T23:55:00+09:00');
  return new Date(cutoff + (now.getTime() >= cutoff ? 24 * 60 * 60 * 1000 : 0)).toISOString();
}

export function activeInvoiceUnpackedBoxIds(db) {
  return db.prepare(`SELECT h.box_id FROM invoice_unpacked_history h
    JOIN active_dispatch_boxes b ON b.id = h.box_id
    WHERE h.cleared_at IS NULL AND h.expires_at > ?
    ORDER BY h.box_id`).all(new Date().toISOString()).map(row => row.box_id);
}

export function expireInvoiceUnpacked(db, onClear, now = new Date().toISOString()) {
  if (!db.prepare('SELECT 1 FROM invoice_unpacked_history WHERE cleared_at IS NULL AND expires_at <= ? LIMIT 1').get(now)) return 0;
  return transaction(db, () => {
    const ended = db.prepare(`UPDATE invoice_unpacked_history SET cleared_at = ?, clear_source = 'auto'
      WHERE cleared_at IS NULL AND expires_at <= ?
      RETURNING box_id AS boxId, run_id AS runId, set_at AS setAt, expires_at AS expiresAt, cleared_at AS clearedAt`).all(now, now);
    for (const row of ended) onClear?.(row);
    return ended.length;
  });
}

export function listInvoiceUnpackedBoxes(db, runId, now = new Date().toISOString()) {
  const detail = invoiceDetail(db, runId);
  if (detail.scopeRequired || detail.rematchRequired) return [];
  const files = new Set(detail.files.filter(file => file.kind === 'courier').map(file => file.sha256));
  const byBox = new Map();
  for (const item of detail.items) {
    if (item.superseded || item.decision !== 'include' || item.blockingIssueKeys.length) continue;
    for (const parcel of item.physicalShipments) {
      const boxId = dispatchBoxId(parcel.internalId);
      const box = item.dispatchBoxes.find(box => box.id === boxId);
      if (!box || parcel.valid !== true || !parcel.sources.some(source => files.has(source.fileHash))
        || parcel.internalId !== dispatchReference(koreaDate(box.registeredAt), box.id)) continue;
      if (!byBox.has(boxId)) byBox.set(boxId, new Map());
      byBox.get(boxId).set(parcel.trackingNumber, parcel);
    }
  }
  if (!byBox.size) return [];
  const ids = JSON.stringify([...byBox.keys()]);
  const boxes = db.prepare(`SELECT b.id AS boxId, b.dispatch_number AS dispatchNumber, b.recipient, b.contact_phone AS phone
    FROM active_dispatch_boxes b WHERE b.id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS(SELECT 1 FROM order_dispatch_items i JOIN order_intake_items o ON o.id = i.order_item_id
        LEFT JOIN order_dispatch_cancellations c ON c.dispatch_box_id = i.dispatch_box_id AND c.order_item_id = i.order_item_id
        WHERE i.dispatch_box_id = b.id AND (o.manual_canceled = 1 OR o.is_deleted = 1 OR o.dispatch_hold = 1
          OR c.dispatch_state IN ('canceled', 'hold')))`).all(ids);
  const tracking = dispatchBoxTracking(db, boxes.map(box => box.boxId), { requireLabelEvidence: true });
  const histories = new Map();
  for (const { box_id: boxId, ...history } of db.prepare(`SELECT box_id, set_at AS setAt, expires_at AS expiresAt,
    cleared_at AS clearedAt, clear_source AS clearSource FROM invoice_unpacked_history
    WHERE box_id IN (SELECT value FROM json_each(?)) ORDER BY id DESC`).all(ids)) {
    if (!histories.has(boxId)) histories.set(boxId, []);
    histories.get(boxId).push(history);
  }
  return boxes.flatMap(box => {
    const candidates = byBox.get(box.boxId);
    const label = tracking.get(box.boxId);
    const parcel = candidates.get(label?.number);
    if (!parcel || candidates.size !== 1 || label.carrierName !== detail.run.carrierName) return [];
    const history = histories.get(box.boxId) || [];
    const unpacked = history.some(record => !record.clearedAt && record.expiresAt > now);
    return [{ ...box, phone: box.phone || parcel.phone || '', trackingNumber: label.number, unpacked, history }];
  }).sort((a, b) => a.trackingNumber.localeCompare(b.trackingNumber, 'ko', { numeric: true }) || a.boxId - b.boxId);
}

export function setInvoiceUnpacked(db, runId, { boxId, trackingNumber, unpacked } = {}, now = new Date()) {
  if (!Number.isSafeInteger(boxId) || boxId < 1 || typeof trackingNumber !== 'string'
    || !trackingNumber || typeof unpacked !== 'boolean') {
    throw new Error('미포장 여부를 저장할 송장 상자를 확인해 주세요.');
  }
  const at = now.toISOString();
  const box = listInvoiceUnpackedBoxes(db, runId, at).find(box => box.boxId === boxId && box.trackingNumber === trackingNumber);
  if (!box) throw Object.assign(new Error('상자나 적용 송장이 바뀌었습니다. 송장 목록을 다시 확인해 주세요.'), { status: 409 });
  if (box.unpacked === unpacked) return { box, changed: false, transition: null };
  let transition;
  if (unpacked) {
    transition = { setAt: at, expiresAt: expiresAt(now), clearedAt: null, clearSource: null };
    db.prepare(`INSERT INTO invoice_unpacked_history (box_id, run_id, tracking_number, set_at, expires_at)
      VALUES (?, ?, ?, ?, ?)`).run(boxId, runId, trackingNumber, transition.setAt, transition.expiresAt);
    box.history.unshift(transition);
  } else {
    transition = db.prepare(`UPDATE invoice_unpacked_history SET cleared_at = ?, clear_source = 'manual'
      WHERE box_id = ? AND cleared_at IS NULL
      RETURNING set_at AS setAt, expires_at AS expiresAt, cleared_at AS clearedAt, clear_source AS clearSource`).get(at, boxId);
    box.history[0] = transition;
  }
  box.unpacked = unpacked;
  return { box, changed: true, transition };
}
