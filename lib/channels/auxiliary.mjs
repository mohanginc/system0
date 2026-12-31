import { transaction } from '../database.mjs';
import { verifyCoupangManualSplit } from './coupang-manual.mjs';
import { findNaverDispatchRun, invoiceDetail, naverAuxiliaryEvidence } from '../invoices.mjs';
import { shippingDayRange } from '../shipping.mjs';
import { problem } from './accounts.mjs';
import { channelUnits, digest } from './units.mjs';
import { recordEvent } from './check.mjs';

function evidence(db, accounts, id, cache) {
  try {
    const runId = findNaverDispatchRun(db, id);
    if (!cache.has(runId)) cache.set(runId, { detail: invoiceDetail(db, runId), units: channelUnits(db, runId, accounts) });
    const { detail, units } = cache.get(runId);
    const proof = naverAuxiliaryEvidence(db, detail, id);
    if (!proof) return;
    const rows = units.filter(u => u.provider === 'naver' && u.boxIds.includes(id) && !u.blocked && !u.unpacked &&
      u.state === 'registered' && proof.items.some(i => i.id === u.invoiceItemId));
    if (rows.length !== proof.items.length) return;
    for (const row of rows) {
      const representative = row.boxIds[row.physical.indexOf(row.trackingNumber)];
      const confirmed = db.prepare(`SELECT 1 FROM order_dispatch_completions WHERE dispatch_box_id=? AND source='naver'
        AND json_extract(naver_proof_json,'$.trackingNumber')=?`).get(representative, row.trackingNumber);
      if (!confirmed) return;
    }
    const version = digest([id, runId, proof.products, proof.trackingNumber, rows.map(r => r.basis)]);
    return { runId, rows, trackingNumber: proof.trackingNumber, version };
  } catch (error) {
    if (!error.code?.startsWith('dispatch_')) throw error;
  }
}

function splitEvidence(db, accounts, id, cache) {
  const { runId } = db.prepare(`SELECT max(r.id) AS runId FROM invoice_runs r, json_each(r.scope_json,'$.dispatchBoxIds') b
    WHERE b.value=?`).get(id);
  if (!runId) return;
  if (!cache.has(runId)) cache.set(runId, channelUnits(db, runId, accounts));
  const units = cache.get(runId);
  const unit = units.find(u => u.manualSplit && u.boxIds.includes(id));
  if (!unit) return;
  // 본품을 나눈 상자에 커버가 합포장되면, 연결된 상자·상품 전체가 같은 판정에 참여한다.
  const rows = new Set([unit]);
  for (const member of rows) {
    for (const other of units) if (other.boxIds.some(boxId => member.boxIds.includes(boxId))) rows.add(other);
  }
  const connected = [...rows];
  if (connected.some(u => u.accountId !== unit.accountId || u.blocked || u.unpacked
    || ['pending', 'returned', 'cancelled', 'mismatch'].includes(u.state))) return;
  return { runId, rows: connected, trackingNumber: unit.physical[unit.boxIds.indexOf(id)], manualSplit: true,
    version: digest([runId, id, connected.map(u => u.basis)]) };
}

export async function verifyAuxiliary(db, accounts, id, input, checking) {
  if (!Number.isSafeInteger(id) || id < 1 || input?.confirmed !== true) throw problem('보조 상자 인계 여부를 확인해 주세요.');
  const proof = splitEvidence(db, accounts, id, new Map());
  if (!proof) return;
  if (proof.version !== input.version || checking.has(proof.runId)) throw problem('변경된 상자를 다시 확인해 주세요.', 409);
  const [unit] = proof.rows;
  const account = accounts.find(a => a.id === unit.accountId);
  checking.add(proof.runId);
  try {
    const valid = await verifyCoupangManualSplit(db, account, unit, id, proof.trackingNumber, proof.rows);
    if (!valid) throw problem('WING에서 발송된 송장과 분리 상자를 확인할 수 없습니다.', 409);
    return proof.version;
  } finally { checking.delete(proof.runId); }
}

export function auxiliaryBoxes(db, accounts, date) {
  const [,to] = shippingDayRange(date);
  const candidates = db.prepare(`SELECT DISTINCT b.id,i.provider FROM active_dispatch_boxes b
    JOIN active_dispatch_items i ON i.dispatch_box_id=b.id JOIN order_intake_items o ON o.id=i.order_item_id
    LEFT JOIN order_dispatch_completions c ON c.dispatch_box_id=b.id
    WHERE b.registered_at < ? AND c.completed_at IS NULL AND i.quantity<o.quantity
    AND (i.provider='coupang' OR i.provider='naver'
    AND EXISTS(SELECT 1 FROM active_dispatch_items j JOIN order_dispatch_completions r ON r.dispatch_box_id=j.dispatch_box_id
      WHERE j.order_item_id=i.order_item_id AND r.source='naver'))`).all(to);
  const cache = new Map(), splits = new Map(), boxes = [];
  for (const { id, provider } of candidates) {
    if (provider === 'coupang') {
      const data = splitEvidence(db, accounts, id, splits);
      if (data) boxes.push({ boxId: id, trackingNumber: data.trackingNumber, version: data.version, manualSplit: true });
      continue;
    }
    const data = evidence(db, accounts, id, cache);
    if (data) boxes.push({ boxId: id, trackingNumber: data.trackingNumber, version: data.version });
  }
  return { boxes };
}

export function confirmAuxiliary(db, accounts, actor, id, input, checking, verified) {
  if (!Number.isSafeInteger(id) || id < 1 || input?.confirmed !== true) throw problem('보조 상자 인계 여부를 확인해 주세요.');
  return transaction(db, () => {
    const proof = verified && verified === input.version ? splitEvidence(db, accounts, id, new Map()) : evidence(db, accounts, id, new Map());
    if (!proof || proof.version !== input.version || checking.has(proof.runId))
      throw problem('대표 송장 등록과 현재 보조 상자 송장을 다시 확인해 주세요.', 409);
    const at = new Date().toISOString(), reason = proof.manualSplit ? '쿠팡 WING 등록 확인 · 분리 상자 인계 확인' : '보조 상자 출고 확인 · 담당자 인계 확인';
    const change = db.prepare(`UPDATE order_dispatch_completions SET completed_at=?,source='channel',reason=?
      WHERE dispatch_box_id=? AND completed_at IS NULL`).run(at, reason, id);
    if (!change.changes) throw problem('이미 처리한 상자입니다.', 409);
    db.prepare('INSERT OR REPLACE INTO channel_box_proofs(box_id,run_id,tracking_number,checked_at) VALUES (?,?,?,?)').run(id, proof.runId, proof.trackingNumber, at);
    for (const u of proof.rows) {
      if (!u.boxIds.includes(id)) continue;
      if (proof.manualSplit) db.prepare(`INSERT OR REPLACE INTO channel_checks(run_id,item_id,account_id,basis,state,reason,checked_at)
        VALUES (?,?,?,?,'registered','쿠팡 WING 등록 확인',?)`).run(proof.runId, u.itemId, u.accountId, u.basis, at);
      recordEvent(db, proof.runId, actor, { ...u, trackingNumber: proof.trackingNumber },
        { state: proof.manualSplit ? 'manual_split' : 'auxiliary', reason }, at);
    }
    return { boxId: id, completedAt: at };
  });
}
