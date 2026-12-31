import { randomUUID } from 'node:crypto';
import { transaction } from '../database.mjs';
import { problem } from './accounts.mjs';
import { observe, recordEvent } from './check.mjs';
import { byGroup, channelUnits, includesCarryover, publicUnit, registrationUnits, unique, unitVersion } from './units.mjs';
import { registrationFiles } from './registration-files.mjs';

export function requestKey(key) {
  if (typeof key !== 'string' || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(key)) throw problem('요청 번호를 확인해 주세요.');
  return key;
}

const stale = () => problem('선택한 주문 또는 송장이 변경됐습니다. 다시 확인해 주세요.', 409);
const clock = () => new Date().toISOString();
const permitted = (accounts, attempts) => attempts.every(t => accounts.some(a => a.id === t.account_id));

export function submission(db, id, accounts) {
  const attempts = db.prepare('SELECT item_id,account_id,state,reason FROM channel_attempts WHERE submission_id=? ORDER BY item_id').all(id);
  if (!attempts.length || !permitted(accounts, attempts)) throw problem('전송 작업을 찾을 수 없습니다.', 404);
  const results = attempts.map(t => ({ unitId: String(t.item_id), state: t.state, reason: t.reason }));
  const status = results.some(r => r.state === 'pending') ? 'pending'
    : results.every(r => ['registered','existing'].includes(r.state)) ? 'completed' : 'partial';
  return { id, status, results };
}

export function groupView(db, runId, accounts, includeCarryover = false) {
  const units = registrationUnits(db, runId, accounts, includeCarryover);
  const submissions = db.prepare(`SELECT s.id,group_concat(DISTINCT a.account_id) AS accounts,
    max(a.state='pending') AS pending FROM channel_submissions s JOIN channel_attempts a ON s.id=a.submission_id
    WHERE run_id=? GROUP BY s.id ORDER BY s.created_at DESC, s.rowid DESC`).all(runId)
    .filter(row => row.accounts.split(',').every(key => accounts.some(a => a.id === key)));
  const pendingSubmissions = submissions.filter(s => s.pending).map(s => submission(db, s.id, accounts));
  const lockedIds = units.filter(u => u.state === 'pending').map(u => u.itemId);
  if (lockedIds.length) {
    const related = db.prepare(`SELECT DISTINCT submission_id FROM channel_attempts WHERE state='pending'
      AND item_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(lockedIds));
    for (const { submission_id: id } of related) {
      if (pendingSubmissions.some(s => s.id === id)) continue;
      const attempts = db.prepare('SELECT account_id FROM channel_attempts WHERE submission_id=?').all(id);
      if (permitted(accounts, attempts)) pendingSubmissions.push(submission(db, id, accounts));
    }
  }
  // 더 최근 전송이 있어도 웹과 봇에서 각 미확정 상품의 후속 조치를 볼 수 있게 한다.
  const pending = new Map(pendingSubmissions.flatMap(s => s.results.filter(r => r.state === 'pending').map(r => [r.unitId, r.reason])));
  const rows = units.map(publicUnit);
  for (const row of rows) if (row.state === 'pending' && pending.has(row.id)) row.reason = pending.get(row.id);
  const downloaded = db.prepare(`SELECT downloaded_at FROM invoice_registration_downloads
    WHERE mall=? AND store=? AND product_order_id=? AND carrier_code=? AND tracking_number=?`).pluck();
  for (const row of rows) if (row.excelEligible != null && row.trackingNumber) {
    row.lastDownloadedAt = downloaded.get(row.provider, row.store, row.productOrderId, row.deliveryCompanyCode, row.trackingNumber) ?? null;
  }
  return { id: runId, includeCarryover, version: unitVersion(units), units: rows, pendingSubmissions, registrationFiles: registrationFiles(db, runId, accounts),
    lastSubmission: submissions.length ? submission(db, submissions[0].id, accounts) : null };
}

export function selection(units, ids, eligible = u => u.eligible) {
  if (!Array.isArray(ids) || !ids.length || ids.length !== unique(ids).length) throw problem('등록할 상품을 선택해 주세요.');
  const selected = units.filter(u => ids.includes(u.id));
  if (ids.length !== selected.length || selected.some(u => !eligible(u))) throw stale();
  for (const unit of selected) {
    if (units.some(v => eligible(v) && !ids.includes(v.id) && (v.boxIds.some(id => unit.boxIds.includes(id))
      || unit.provider === 'coupang' && v.groupKey === unit.groupKey)))
      throw problem('검색 필터를 해제하고 같은 상자 또는 쿠팡 묶음배송 상품을 함께 선택해 주세요.', 409);
  }
  if ([...byGroup(selected).values()].some(g => g[0].provider === 'naver' && g.length > 30))
    throw problem('한 주문의 상품이 30개를 초과합니다. 판매자센터에서 확인해 주세요.', 409);
  return selected;
}

export function preview(db, runId, accounts, actor, { unitIds, version }) {
  const units = registrationUnits(db, runId, accounts, includesCarryover(version));
  if (version !== unitVersion(units)) throw stale();
  const selected = selection(units, unitIds);
  const approvalId = randomUUID(), expiresAt = new Date(Date.now() + 300000).toISOString();
  db.prepare('INSERT INTO channel_approvals VALUES (?,?,?,?,?,?)')
    .run(approvalId, runId, actor, JSON.stringify(unitIds), version, expiresAt);
  const summary = [...Map.groupBy(selected, u => u.accountId).values()].map(rows => ({
    label: rows[0].label, orders: unique(rows.map(u => u.orderId)).length, units: rows.length,
    boxes: unique(rows.flatMap(u => u.boxIds)).length, unpacked: unique(rows.flatMap(u => u.unpackedIds)).length,
  }));
  return { approvalId, expiresAt, summary, excluded: units.filter(u => !unitIds.includes(u.id))
    .map(u => ({ id: u.id, reason: u.eligible ? '선택 안 함' : u.reason })) };
}

function reserve(db, runId, accounts, actor, request) {
  const id = requestKey(request.requestId);
  if (request.confirmed !== true || typeof request.approvalId !== 'string') throw problem('발송 승인을 확인해 주세요.');
  const approval = db.prepare('SELECT * FROM channel_approvals WHERE id=? AND actor=? AND run_id=?').get(request.approvalId, actor, runId);
  if (!approval) throw problem('해당 작업의 승인 권한이 없습니다.', 403);
  const prior = db.prepare('SELECT * FROM channel_submissions WHERE id=? OR approval_id=?').get(id, approval.id);
  if (prior) {
    if (prior.id !== id || prior.approval_id !== approval.id) throw problem('이미 사용한 전송 요청입니다.', 409);
    return [];
  }
  const units = registrationUnits(db, runId, accounts, includesCarryover(approval.version));
  if (approval.expires_at <= clock() || unitVersion(units) !== approval.version) throw stale();
  const rows = selection(units, JSON.parse(approval.units_json));
  db.prepare('INSERT INTO channel_submissions VALUES (?,?,?,?,?)').run(id, approval.id, runId, actor, clock());
  for (const u of rows) {
    const snapshot = JSON.stringify({ id: u.id, originRunId: u.originRunId, basis: u.basis, boxIds: u.boxIds, trackingNumber: u.trackingNumber,
      orderId: u.orderId, productOrderId: u.productOrderId, quantity: u.quantity, physical: u.physical });
    db.prepare(`INSERT INTO channel_attempts(submission_id,item_id,account_id,unit_json,state,reason)
      VALUES (?,?,?,?,'pending','전송 전 상태 재확인 중')`).run(id, u.itemId, u.accountId, snapshot);
  }
  return rows;
}

function finish(db, runId, id, actor, u, state, reason) {
  const at = clock();
  const change = db.prepare(`UPDATE channel_attempts SET state=?,reason=?,result_at=?
    WHERE submission_id=? AND item_id=? AND state='pending'`).run(state, reason, at, id, u.itemId);
  if (change.changes) recordEvent(db, runId, actor, u, { state, reason }, at, id);
}

function settle(db, runId, id, actor, u, result, response) {
  if (result.claimOnly) finish(db, runId, id, actor, u, 'excluded', result.reason);
  else if (['registered','returned'].includes(result.state)) finish(db, runId, id, actor, u, 'registered', result.reason);
  else if (response === 'rejected' && result.state === 'unregistered') finish(db, runId, id, actor, u, 'failed', '판매처에서 등록 거절 · 미등록 재확인');
  else if (['cancelled','mismatch'].includes(result.state)) finish(db, runId, id, actor, u, 'excluded', result.reason);
  else if (result.state === 'unregistered') finish(db, runId, id, actor, u, 'pending',
    '자동 재전송하지 않습니다. 판매자센터에서 등록 여부와 송장번호를 먼저 대조하세요. 미등록이 확실할 때만 동일 송장을 수동 등록하고 ‘미확정 건 다시 조회’를 실행하세요.');
  else finish(db, runId, id, actor, u, 'pending', '전송 결과 미확정 · 재전송 없이 등록 상태를 다시 확인해 주세요.');
}

async function sendGroup(db, runId, id, actor, accounts, group, actorActive) {
  const account = accounts.find(a => a.id === group[0].accountId);
  const checks = await observe(db, runId, accounts, group, actor);
  const current = channelUnits(db, runId, accounts, { ignoreSubmission: id });
  const send = group.filter(u => checks.get(u.id).state === 'unregistered' &&
    current.some(v => v.id === u.id && v.basis === u.basis && v.eligible));
  const unsafe = group.some(u => !send.includes(u) && checks.get(u.id).state !== 'registered');
  for (const u of group) {
    const result = checks.get(u.id);
    if (result.state === 'registered') finish(db, runId, id, actor, u, 'existing', result.reason);
    else if (unsafe || !send.includes(u)) finish(db, runId, id, actor, u, 'excluded',
      result.state === 'unregistered' ? '주문 또는 묶음 변경으로 전송 제외' : result.reason);
  }
  if (unsafe || !send.length) return;
  if (!actorActive()) {
    for (const u of send) finish(db, runId, id, actor, u, 'excluded', '담당자 인증 또는 연결 권한이 변경됐습니다.');
    return;
  }

  // 이 시각 이후 연결이 끊기면 판매처가 이미 접수했을 수 있다. 조회만 허용한다.
  transaction(db, () => {
    for (const u of send) {
      const t = db.prepare(`UPDATE channel_attempts SET attempted_at=?,reason='판매처 응답 확인 중'
        WHERE submission_id=? AND item_id=? AND state='pending' AND attempted_at IS NULL`).run(clock(), id, u.itemId);
      if (!t.changes) throw stale();
    }
  });
  let outcomes;
  try { outcomes = await account.client.registerInvoices(send); }
  catch { /* 응답이 없어도 조회한다. */ }
  const codes = new Map();
  for (const u of send) {
    const value = outcomes instanceof Map ? outcomes.get(u.productOrderId) : null;
    const code = ['accepted','rejected'].includes(value) ? value : 'unknown';
    codes.set(u.id, code);
    db.prepare('UPDATE channel_attempts SET response=? WHERE submission_id=? AND item_id=?').run(code, id, u.itemId);
  }
  const after = await observe(db, runId, accounts, group, actor);
  transaction(db, () => {
    for (const u of send) settle(db, runId, id, actor, u, after.get(u.id), codes.get(u.id));
  });
}

export async function dispatch(db, runId, accounts, actor, request, actorActive = () => false) {
  const units = transaction(db, () => reserve(db, runId, accounts, actor, request));
  for (const [origin, rows] of Map.groupBy(units, u => u.originRunId ?? runId)) {
    for (const group of byGroup(rows).values()) await sendGroup(db, origin, request.requestId, actor, accounts, group, actorActive);
  }
  return submission(db, request.requestId, accounts);
}

export async function reconcile(db, runId, accounts, actor, id) {
  submission(db, id, accounts);
  const remaining = db.prepare("SELECT * FROM channel_attempts WHERE submission_id=? AND state='pending'").all(id);
  for (const [origin, attempts] of Map.groupBy(remaining, t => JSON.parse(t.unit_json).originRunId ?? runId)) {
    await reconcileRun(db, origin, accounts, actor, id, attempts);
  }
  return submission(db, id, accounts);
}

async function reconcileRun(db, runId, accounts, actor, id, remaining) {
  const units = channelUnits(db, runId, accounts);
  const targets = units.filter(u => remaining.some(t => {
    if (t.item_id !== u.itemId || t.account_id !== u.accountId) return false;
    const prior = JSON.parse(t.unit_json);
    return prior.basis === u.basis || !t.attempted_at || prior.trackingNumber === u.trackingNumber &&
      prior.orderId === u.orderId && prior.productOrderId === u.productOrderId && prior.quantity === u.quantity &&
      JSON.stringify(prior.boxIds) === JSON.stringify(u.boxIds) && JSON.stringify(prior.physical) === JSON.stringify(u.physical);
  }));
  const results = await observe(db, runId, accounts, targets, actor);
  transaction(db, () => {
    for (const t of remaining) {
      const u = targets.find(v => v.itemId === t.item_id);
      if (!u) continue;
      if (!t.attempted_at) finish(db, runId, id, actor, u, 'excluded', '전송 전 중단됨');
      else settle(db, runId, id, actor, u, results.get(u.id), t.response);
    }
  });
}
