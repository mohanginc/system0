import { transaction } from './database.mjs';
import { dispatchCancellationStates } from './dispatch-cancellations.mjs';
import { dispatchReference } from './dispatch-reference.mjs';
import { courierRecipientCompatible, readCourierShipmentRows, reviewCourierBoxLabels } from './invoices.mjs';
import { shippingAddressFromSource, shippingContact } from './shipping-contact.mjs';

const fail = (message, code, status = 409) => Object.assign(new Error(message), { code, status });
const trackingNumberPattern = /^\d{10,14}$/;

function shipmentEvidence(internalId, shipments) {
  const sources = rows => [...new Map(rows.toReversed().map(row => [JSON.stringify([row.fileHash, row.sourceSheet, row.sourceRow]), row])).values()]
    .sort((left, right) => (left.fileHash + left.sourceSheet).localeCompare(right.fileHash + right.sourceSheet) || left.sourceRow - right.sourceRow);
  return JSON.stringify({ internalId, shipments: shipments.map(row => ({ ...row, sources: sources(row.sources) }))
    .sort((left, right) => left.trackingNumber.localeCompare(right.trackingNumber)) });
}

export function attachExchangeTracking(db, exchangeId, file) {
  let labels;
  try { labels = readCourierShipmentRows(file); }
  catch (error) { throw fail(error.message, 'exchange_tracking_file', 400); }

  return transaction(db, () => {
    if (!Number.isSafeInteger(exchangeId) || exchangeId < 1 || !db.prepare(`SELECT e.id FROM order_exchanges e
      JOIN order_intake_items o ON o.id = e.order_item_id WHERE e.id = ? AND o.is_deleted = 0`).get(exchangeId)) {
      throw fail('교환 건을 찾을 수 없습니다.', 'exchange_not_found', 404);
    }
    const boxes = db.prepare(`SELECT b.id, b.registered_at, b.recipient, b.contact_phone, b.shipping_json, s.source_json,
        t.tracking_number, t.evidence_json
      FROM order_exchanges e JOIN order_dispatch_items i ON i.order_item_id = e.order_item_id AND i.shipment_type = 'exchange'
      JOIN active_dispatch_boxes b ON b.id = i.dispatch_box_id
      LEFT JOIN order_intake_snapshots s ON s.id = (
        SELECT saved.id FROM order_intake_snapshots saved WHERE saved.item_id = (
          SELECT min(first.order_item_id) FROM order_dispatch_items first WHERE first.dispatch_box_id = b.id
        ) AND saved.recorded_at <= b.registered_at ORDER BY saved.recorded_at DESC, saved.id DESC LIMIT 1
      ) LEFT JOIN order_exchange_tracking t ON t.exchange_id = e.id AND t.dispatch_box_id = b.id
      WHERE e.id = ? ORDER BY b.id`).all(exchangeId);
    if (!boxes.length) throw fail('교환 상자를 출고 등록한 뒤 로젠 출력 파일을 연결해 주세요.', 'exchange_tracking_not_dispatched');

    const byReference = new Map(), refsByTracking = new Map();
    for (const label of labels) {
      if (!byReference.has(label.internalId)) byReference.set(label.internalId, []);
      byReference.get(label.internalId).push(label);
      if (label.validIds) {
        if (!refsByTracking.has(label.trackingNumber)) refsByTracking.set(label.trackingNumber, new Set());
        refsByTracking.get(label.trackingNumber).add(label.internalId);
      }
    }

    const otherBox = db.prepare('SELECT 1 FROM order_exchange_tracking WHERE tracking_number = ? AND dispatch_box_id <> ?');
    const save = db.prepare(`INSERT INTO order_exchange_tracking (exchange_id, dispatch_box_id, tracking_number, evidence_json, recorded_at)
      SELECT e.id, d.dispatch_box_id, ?, ?, ? FROM order_exchanges e JOIN order_dispatch_items d ON d.order_item_id = e.order_item_id
      WHERE d.dispatch_box_id = ? AND d.shipment_type = 'exchange'
      ON CONFLICT(exchange_id, dispatch_box_id) DO UPDATE SET
        tracking_number = excluded.tracking_number, evidence_json = excluded.evidence_json, recorded_at = excluded.recorded_at`);
    const boxIds = [], now = new Date().toISOString();
    let attached = 0, unchanged = 0;
    for (const box of boxes) {
      const registeredAt = Date.parse(box.registered_at);
      const date = new Date(registeredAt + 9 * 3_600_000).toISOString().slice(0, 10);
      const reference = dispatchReference(date, box.id), records = byReference.get(reference);
      if (!records?.length) continue;
      const state = dispatchCancellationStates(db, box.registered_at, new Date(registeredAt + 1).toISOString()).boxes.get(box.id)?.dispatchState;
      if (state === 'hold' || state === 'canceled') throw fail('취소 또는 보류 상자의 송장은 연결할 수 없습니다.', 'exchange_tracking_blocked');
      const address = box.shipping_json ? JSON.parse(box.shipping_json) : shippingAddressFromSource(JSON.parse(box.source_json || '{}'));
      const recipient = { recipient: box.recipient, phone: box.contact_phone || shippingContact(address).phone,
        address: [address?.baseAddress, address?.detailedAddress].filter(Boolean).join(' ') };
      if (records.some(row => !row.validIds || !trackingNumberPattern.test(row.trackingNumber)
        || refsByTracking.get(row.trackingNumber).size > 1 || !courierRecipientCompatible({ ...row,
          recipient: row.recipient || recipient.recipient, phone: row.phone || recipient.phone, address: row.address || recipient.address }, recipient))) {
        throw fail('상자 번호에 표시된 송장번호 또는 수취 정보가 일치하는지 확인해 주세요.', 'exchange_tracking_conflict');
      }
      const previous = box.evidence_json ? JSON.parse(box.evidence_json).shipments : [];
      const { trackingNumber, shipments } = reviewCourierBoxLabels(records, reference, previous);
      if (!trackingNumber || otherBox.get(trackingNumber, box.id)) {
        throw fail('교환 상자에 연결할 유효 송장 하나를 확인할 수 없습니다.', 'exchange_tracking_conflict');
      }
      const evidence = shipmentEvidence(reference, shipments);
      boxIds.push(box.id);
      if (box.tracking_number === trackingNumber && box.evidence_json === evidence) { unchanged++; continue; }
      // One physical label applies to any other exchange items packed in the same box.
      save.run(trackingNumber, evidence, now, box.id);
      attached++;
    }
    if (!boxIds.length) throw fail('선택한 교환 상자의 출고번호가 로젠 출력 파일에 없습니다.', 'exchange_tracking_missing');
    return { attached, unchanged, boxIds };
  });
}
