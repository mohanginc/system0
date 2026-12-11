import { dispatchReference } from './dispatch-reference.mjs';

const claimValues = parcel => [
  ...(parcel.validIds ? [parcel.trackingNumber] : []),
  ...(parcel.internalId && parcel.originalTrackingNumber ? [parcel.originalTrackingNumber] : []),
];

export function indexInvoiceCarrierFile(db, { fileId, carrierCode, parcels }) {
  const add = db.prepare(`INSERT OR IGNORE INTO invoice_carrier_label_claims
    (file_id, carrier_code, tracking_number, internal_ref) VALUES (?,?,?,?)`);
  for (const parcel of parcels) {
    for (const number of claimValues(parcel)) add.run(fileId, carrierCode, number, parcel.internalId);
  }
  db.prepare('INSERT OR IGNORE INTO invoice_carrier_indexed_files (file_id, readable) VALUES (?,1)').run(fileId);
}

// Archived formats use the same parser as the current upload. An unreadable file stays available for review.
export function carrierLabelClaims(db, carrierCode, numbers, { loadFileParcels, currentParcels = [] } = {}) {
  if (!numbers.length) return new Map();
  const remaining = db.prepare(`SELECT f.id, f.name, f.sha256, f.content, r.carrier_code
    FROM invoice_files f JOIN invoice_runs r ON r.id = f.run_id
    LEFT JOIN invoice_carrier_indexed_files done ON done.file_id = f.id
    WHERE f.kind = 'courier' AND r.carrier_code = ? AND done.file_id IS NULL ORDER BY f.id`);
  const unreadable = db.prepare('INSERT OR IGNORE INTO invoice_carrier_indexed_files (file_id, readable) VALUES (?,0)');
  for (const file of remaining.all(carrierCode)) {
    let parcels;
    try { parcels = loadFileParcels(file); }
    catch { unreadable.run(file.id); continue; }
    indexInvoiceCarrierFile(db, { fileId: file.id, carrierCode, parcels });
  }

  const claims = new Map(numbers.map(number => [number, new Set()]));
  for (const { tracking_number, internal_ref } of db.prepare(`SELECT DISTINCT tracking_number, internal_ref FROM invoice_carrier_label_claims
    WHERE carrier_code = ? AND tracking_number IN (SELECT value FROM json_each(?))`).all(carrierCode, JSON.stringify(numbers))) {
    claims.get(tracking_number).add(internal_ref);
  }
  for (const { number, id, date } of db.prepare(`SELECT t.tracking_number AS number, b.id,
    date(b.registered_at, '+9 hours') AS date FROM order_dispatch_manual_tracking t
    JOIN order_dispatch_boxes b ON b.id = t.dispatch_box_id
    WHERE t.carrier_code = ? AND t.tracking_number IN (SELECT value FROM json_each(?))`).all(carrierCode, JSON.stringify(numbers))) {
    claims.get(number).add(dispatchReference(date, id));
  }
  for (const parcel of currentParcels) for (const number of claimValues(parcel)) claims.get(number)?.add(parcel.internalId);
  return claims;
}

export function carrierLabelSourceRows(db, carrierCode, parcels, { loadFileParcels }) {
  const pair = ({ internalId, trackingNumber }) => JSON.stringify([internalId, trackingNumber]);
  const wanted = new Set(parcels.filter(parcel => parcel.validIds).map(pair));
  if (!wanted.size) return [];
  const files = db.prepare(`SELECT f.id, f.name, f.sha256, f.content, c.carrier_code
    FROM invoice_files f JOIN (
      SELECT DISTINCT claim.file_id, claim.carrier_code
      FROM json_each(?) requested JOIN invoice_carrier_label_claims claim
        ON claim.internal_ref = json_extract(requested.value, '$[0]')
        AND claim.tracking_number = json_extract(requested.value, '$[1]')
      WHERE claim.carrier_code = ?
    ) c ON c.file_id = f.id ORDER BY f.id`).all(JSON.stringify([...wanted].map(key => JSON.parse(key))), carrierCode);
  const rows = [...parcels];
  for (const file of files) {
    try { rows.push(...loadFileParcels(file).filter(parcel => parcel.validIds && wanted.has(pair(parcel)))); }
    catch { /* 기존 파일 판독 가능 여부는 원본 검토에서 처리합니다. */ }
  }
  return rows;
}
