import { createHash } from 'node:crypto';
import { invoiceDetail, dispatchBoxTracking, invoicePendingExportSkip, naverDispatchRecheckCandidateIds } from '../invoices.mjs';
import { pendingDispatchBoxIds } from '../dispatch-completion.mjs';
import { matchAccount, problem } from './accounts.mjs';
import { applyExcelEligibility } from './registration-files.mjs';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const unique = values => [...new Set(values)];
export const byGroup = units => Map.groupBy(units, unit => unit.groupKey);
export const kstDate = (now = Date.now()) => new Date(now + 9 * 3600000).toISOString().slice(0, 10);

// 한 작업의 실제 라벨과 활성 출고 행만 사용한다. 선택·재조회·전송 직전에 같은 근거를 재계산한다.
export function channelUnits(db, runId, accounts, { ignoreSubmission = null } = {}) {
  const run = db.prepare('SELECT carrier_code,scope_json FROM invoice_runs WHERE id=?').get(runId);
  if (!run) throw problem('송장 작업을 찾을 수 없습니다.', 404);
  const scope = JSON.parse(run.scope_json);
  const boxIds = scope?.dispatchBoxIds || [];
  if (!boxIds.length || !accounts.length) return [];
  const detail = invoiceDetail(db, runId, { includeAddressReviews: true });
  const warnings = new Map(detail.issues.map(warning => [warning.key, warning]));
  const labels = dispatchBoxTracking(db, boxIds);
  const rows = db.prepare(`SELECT o.id,o.provider,o.store,o.product_order_id,o.order_id,o.quantity,o.order_json,o.source_hash,
    o.dispatch_hold,o.manual_canceled,o.is_deleted,o.review_revision,o.shipping_override_json,o.state,
    b.id AS box_id,b.recipient,b.shipping_json,b.dispatch_number,b.registered_at,d.name,d.quantity AS units,
    d.shipment_type,c.completed_at,x.dispatch_state,x.reason,
    (SELECT count(*) FROM active_dispatch_items a WHERE a.order_item_id=o.id AND a.shipment_type<>'exchange') AS total_boxes,
    EXISTS(SELECT 1 FROM order_exchanges e WHERE e.order_item_id=o.id) AS exchanged,
    EXISTS(SELECT 1 FROM invoice_unpacked_history u WHERE u.box_id=b.id AND u.cleared_at IS NULL) AS unpacked,
    (SELECT MAX(r.id) FROM invoice_runs r JOIN json_each(r.scope_json,'$.dispatchBoxIds') j WHERE j.value=b.id) AS latest
    FROM active_dispatch_items d JOIN order_intake_items o ON o.id=d.order_item_id
    JOIN active_dispatch_boxes b ON b.id=d.dispatch_box_id
    LEFT JOIN order_dispatch_completions c ON c.dispatch_box_id=b.id
    LEFT JOIN order_dispatch_cancellations x ON x.dispatch_box_id=b.id AND x.order_item_id=o.id
    WHERE b.id IN (SELECT value FROM json_each(?)) ORDER BY b.registered_at,b.id,o.id`).all(JSON.stringify(boxIds));
  const checks = new Map(db.prepare('SELECT * FROM channel_checks WHERE run_id=?').all(runId).map(c => [c.item_id,c]));
  const pending = db.prepare("SELECT item_id,unit_json FROM channel_attempts WHERE state='pending' AND submission_id IS NOT ?").all(ignoreSubmission);
  const locks = new Set(pending.map(x => x.item_id));
  const reservedBoxes = new Set(pending.flatMap(x => JSON.parse(x.unit_json).boxIds));
  const boxes = Map.groupBy(rows, row => row.box_id);
  const result = [];
  for (const [itemId, parts] of Map.groupBy(rows, row => row.id)) {
    const row = parts[0], account = matchAccount(accounts, row.provider, row.store);
    if (!account || row.provider === 'manual' || row.exchanged || row.shipment_type === 'exchange') continue;
    const order = JSON.parse(row.order_json);
    const productOrderId = row.product_order_id, orderId = row.order_id;
    const naver = row.provider === 'naver';
    const item = naver && detail.items.find(i => i.productOrderId === productOrderId && i.orderId === orderId
      && i.sourceRows.some(s => s.rowId === 'dispatch-' + row.box_id + '-' + itemId));
    const physical = parts.map(p => labels.get(p.box_id)?.number || '');
    const trackingNumber = (naver ? item?.trackingNumber : physical[0]) || '';
    const group = naver ? orderId : order.shippingGroupId || orderId;
    const unit = { id: String(itemId), accountId: account.id, provider: row.provider, label: account.label, store: row.store,
      orderId, productOrderId, quantity: row.quantity, boxIds: parts.map(p => p.box_id),
      registeredAt: row.registered_at, dispatchNumber: row.dispatch_number, recipient: row.recipient, productName: row.name,
      unpacked: parts.some(p => p.unpacked), unpackedCount: parts.filter(p => p.unpacked).length,
      unpackedIds: parts.filter(p => p.unpacked).map(p => p.box_id),
      deliveryCompanyCode: run.carrier_code, trackingNumber, invoiceItemId: item?.id || null,
      externalOptionId: order.externalOptionId, shippingGroupId: order.shippingGroupId, sequenceNo: order.sequenceNo,
      groupKey: JSON.stringify([account.id, row.store, orderId, group]) };
    const boxRows = parts.flatMap(p => boxes.get(p.box_id));
    const coupang = row.provider === 'coupang';
    const split = coupang && boxRows.some(p => p.total_boxes > 1);
    const combined = coupang && boxRows.some(p => p.order_id !== orderId ||
      JSON.parse(p.order_json).shippingGroupId !== order.shippingGroupId);
    let blocked = '';
    if (detail.rematchRequired || detail.scopeRequired || parts.some(p => p.latest !== runId)) blocked = '최신 송장 작업을 확인해 주세요.';
    else if (boxRows.some(p => p.provider !== row.provider || p.store !== row.store || (!coupang && p.order_id !== orderId))) blocked = '다른 주문·판매처와 합포장되어 검토가 필요합니다.';
    else if (boxRows.some(p => p.is_deleted || p.manual_canceled || p.dispatch_hold || p.exchanged ||
      p.shipment_type === 'exchange' || p.dispatch_state && p.dispatch_state !== 'ready')) blocked = '취소·보류·교환이 포함된 상자입니다.';
    else if (parts.length !== row.total_boxes || parts.reduce((sum,p) => sum+p.units,0) !== row.quantity) blocked = '전체 상자 구성과 잔여 수량을 확인해 주세요.';
    else if (run.carrier_code !== 'KGB' || !trackingNumber || !physical.includes(trackingNumber)
      || parts.some(p => labels.get(p.box_id)?.carrierName !== '로젠택배')) blocked = '유효한 로젠 송장 또는 배송지 확인이 필요합니다.';
    else if (naver && (!item || item.superseded || item.quantity !== row.quantity || !/^\d{11}$/.test(trackingNumber))) blocked = '네이버 원주문과 대표 송장을 확인해 주세요.';
    else if (!naver && parts.some((p, index) => !detail.knownDispatchOrders.some(entry =>
      entry.dispatchBoxes.some(b => b.id === p.box_id) && entry.trackingNumbers.includes(physical[index]))))
      blocked = '해당 파일의 로젠 송장 연결을 확인해 주세요.';
    if (!blocked && split && unique(physical).length !== parts.length) blocked = '쿠팡 분리 상자별 송장번호를 확인해 주세요.';
    const manualSplit = !blocked && split && parts.length > 1;
    // 쿠팡은 배송번호 단위로 전송한다. 실물 한 상자를 여러 요청에 걸쳐 부분 발송하지 않는다.
    const wingOnly = split ? '단일 옵션 분리배송은 WING 등록 후 출고보드에서 상자별로 확인해 주세요.'
      : combined ? '배송번호가 다른 합포장입니다. WING에서 모두 등록한 뒤 다시 확인해 주세요.' : '';
    const basis = digest([unit, parts.map(p => [p.units,p.shipping_json,p.source_hash,p.review_revision,p.shipping_override_json,
      p.dispatch_hold,p.manual_canceled,p.is_deleted,p.latest]), physical, item?.decision, item?.trackingSelection, item?.note]);
    const prior = checks.get(itemId);
    const current = prior?.basis === basis && prior?.account_id === account.id ? prior : null;
    let state = current?.state || 'unchecked', reason = current?.reason || '등록 상태를 먼저 확인해 주세요.';
    const remaining = parts.filter(part => !part.completed_at).length;
    if (split && state === 'registered' && remaining) {
      state = 'hold';
      reason += ' · 실물 ' + remaining + '상자 인계 확인 필요';
    }
    if (naver && item) {
      const skip = invoicePendingExportSkip(item, warnings);
      if (item.registrationPrecheck === 'complete' && state !== 'returned') { state = 'registered'; reason = '동일 송장 등록 완료'; }
      else if (skip && state === 'unregistered') { state = 'hold'; reason = skip[1]; }
    }
    if (state !== 'registered' && state !== 'returned' && state !== 'cancelled' && state !== 'mismatch') {
      if (blocked) {
        if (state !== 'hold') reason = boxRows.find(p => p.reason?.startsWith('쿠팡 API · '))?.reason || blocked;
        state = 'hold';
      }
      else if (wingOnly && state !== 'hold' && state !== 'unknown') { state = 'hold'; reason = wingOnly; }
      else if (state !== 'hold' && (parts.some(p => p.completed_at) || row.state !== 'pending')) { state = 'hold'; reason = '완료 또는 중지된 주문입니다.'; }
      else if (state === 'unregistered' && !account.canDispatch) reason = '판매처 API 발송이 꺼져 있습니다.';
    }
    if (locks.has(itemId) || unit.boxIds.some(id => reservedBoxes.has(id))) { state = 'pending'; reason = '기존 등록 결과 확인 중'; }
    result.push({ ...unit, state, reason, eligible: !wingOnly && account.canDispatch && state === 'unregistered',
      basis, blocked, manualSplit, itemId, physical, preSplitShipped: Boolean(order.splitShipping) });
  }
  for (const members of byGroup(result).values()) {
    applyExcelEligibility(members);
    const dependency = members.some(u => u.provider === 'coupang' && !u.eligible);
    for (const u of members) if (u.eligible && (dependency || members.some(v => !v.eligible &&
        v.state !== 'registered' && v.boxIds.some(id => u.boxIds.includes(id))))) {
      u.eligible = false; u.reason = '같은 묶음의 다른 상품을 먼저 확인해 주세요.';
    }
  }
  return result;
}
export function publicUnit({ basis, blocked, itemId, physical, preSplitShipped, ...unit }) { return unit; }

// 출고일·파일 생성일과 무관하게 미완료 상자의 마지막 매칭 작업만 찾는다.
export function openInvoiceRuns(db, accounts) {
  const pending = pendingDispatchBoxIds(db, null, null, { includeLegacyCoupang: true });
  const recheck = naverDispatchRecheckCandidateIds(db);
  if (recheck.length) {
    const labels = dispatchBoxTracking(db, recheck, { requireLabelEvidence: true });
    pending.push(...recheck.filter(id => labels.get(id)?.registrationRecheck));
  }
  if (!pending.length) return new Map();
  const rows = db.prepare(`WITH latest AS (
    SELECT b.value AS box_id, MAX(r.id) AS run_id
    FROM invoice_runs r JOIN json_each(r.scope_json,'$.dispatchBoxIds') b
    WHERE b.value IN (SELECT value FROM json_each(?)) GROUP BY b.value
  ) SELECT DISTINCT l.run_id, l.box_id, o.provider, o.store
    FROM latest l JOIN active_dispatch_items d ON d.dispatch_box_id=l.box_id
    JOIN order_intake_items o ON o.id=d.order_item_id
    WHERE d.shipment_type<>'exchange' AND NOT EXISTS (SELECT 1 FROM order_exchanges e WHERE e.order_item_id=o.id)
    ORDER BY l.run_id DESC,l.box_id`).all(JSON.stringify(pending));
  const runs = new Map();
  for (const row of rows) if (matchAccount(accounts, row.provider, row.store)) {
    if (!runs.has(row.run_id)) runs.set(row.run_id, new Set());
    runs.get(row.run_id).add(row.box_id);
  }
  return runs;
}

// 원본 작업의 범위와 송장 이력은 유지하고 등록 대상 조회에서만 합친다.
export function registrationUnits(db, runId, accounts, includeCarryover) {
  const own = channelUnits(db, runId, accounts);
  if (!includeCarryover) return own;
  const latest = new Map(own.map(u => [u.id, u]));
  for (const [originRunId, boxes] of openInvoiceRuns(db, accounts)) {
    if (originRunId === runId) continue;
    for (const unit of channelUnits(db, originRunId, accounts)) {
      if (!unit.boxIds.some(id => boxes.has(id))) continue;
      const existing = latest.get(unit.id);
      if (existing && (existing.originRunId ?? runId) >= originRunId) continue;
      latest.set(unit.id, { ...unit, originRunId, carriedOver: true });
    }
  }
  const units = [...latest.values()];
  if (units.some(u => u.carriedOver && u.provider === 'naver')) {
    for (const u of units) if (u.provider === 'naver') u.excelEligible = u.state === 'unregistered';
  }
  return units;
}

export const includesCarryover = version => typeof version === 'string' && version.startsWith('all:');
export const unitVersion = units => (units.some(u => u.carriedOver) ? 'all:' : '') +
  digest(units.map(u => [u.id, u.basis, u.state, u.reason, u.eligible, u.excelEligible, ...(u.carriedOver ? [u.originRunId] : [])]));
