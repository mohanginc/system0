import { transaction } from '../database.mjs';
import { recordCoupangClosure } from '../order-channel-status.mjs';
import { refreshInvoiceStatus, invoicePendingExportSkip } from '../invoices.mjs';
import { shippingAddressFromSource } from '../shipping-contact.mjs';
import { sameCoupangShipping } from './coupang-safety.mjs';
import { coupangInvoiceState, coupangGroupIssue } from './coupang.mjs';
import { byGroup, channelUnits, unique } from './units.mjs';

const unknown = () => ({ state: 'unknown', reason: '판매처 조회 실패 또는 주문 확인 필요' });
const hold = reason => ({ state: 'hold', reason });

function naverResult(row, item, warnings) {
  if (!row || !item) return unknown();
  if (row.status === 'CANCELED' && row.remainQuantity === 0) return { state: 'cancelled', reason: '네이버 취소 완료' };
  if (item.registrationPrecheck === 'complete') return item.naverRegistration.outboundReturn
    ? { state: 'returned', reason: '네이버 발송 후 반품' } : { state: 'registered', reason: '네이버 동일 송장 등록 완료' };
  if (row.trackingNumber && (row.trackingNumber !== item.trackingNumber || row.deliveryCompanyCode !== 'KGB'))
    return { state: 'mismatch', reason: '네이버 등록 송장·택배사 불일치' };
  if (row.externalFulfillment || row.placeOrderStatus !== 'OK') return hold('네이버 발주 상태·외부 배송 여부 확인 필요');
  const skip = invoicePendingExportSkip(item, warnings);
  if (skip) return hold(item.registrationNote || skip[1]);
  return item.registrationPrecheck === 'pending' ? { state: 'unregistered', reason: '네이버 미등록' } : unknown();
}

async function checkNaver(db, runId, units, rows) {
  const work = units.filter(u => u.invoiceItemId);
  if (!work.length) return new Map();
  const valid = rows.filter(r => work.some(u => u.productOrderId === r.productOrderId && u.orderId === r.orderId &&
    (!u.store || u.store === 'default' || r.store === u.store)));
  const detail = await refreshInvoiceStatus(db, runId, { queryProductOrders: async () => valid },
    { allowPartial: true, onlyItemIds: work.map(u => u.invoiceItemId) });
  const warnings = new Map(detail.issues.map(warning => [warning.key, warning]));
  return new Map(work.map(u => [u.id, naverResult(valid.find(r => r.productOrderId === u.productOrderId),
    detail.items.find(i => i.id === u.invoiceItemId), warnings)]));
}

function checkCoupang(db, units, rows) {
  const result = new Map();
  for (const group of byGroup(units).values()) {
    // 동일 옵션 분리 건은 전송을 금지한 채 WING에서 처리한다. API 분리 가능 여부와 판매처의 취소·보류는 별개다.
    const issue = group.some(u => u.boxIds.length > 1) ? null : coupangGroupIssue(rows, group);
    for (const u of group) {
      const matches = rows.filter(r => r.orderId === u.orderId && r.externalOptionId === u.externalOptionId);
      const exact = matches.filter(r => r.shippingGroupId === u.shippingGroupId);
      const row = exact.length === 1 ? exact[0] : matches.length === 1 ? matches[0] : null;
      // 분리 상자는 WING 대표번호가 어느 실물 상자에 연결되어도 취소·클레임과 발송 근거를 조회한다.
      const representative = u.boxIds.length > 1 && u.physical.includes(row?.trackingNumber)
        ? { ...u, trackingNumber: row.trackingNumber } : u;
      let check = coupangInvoiceState(row, representative);
      if (check.state === 'returned' && row.claimStatus === 'RETURN_DONE') check.claimStatus = 'RETURN_DONE';
      if (u.boxIds.length > 1 && check.state === 'registered') {
        check = { ...check, trackingNumber: row.trackingNumber, reason: 'WING 대표 송장 ' + row.trackingNumber + ' 등록 확인' };
      }
      if (check.state === 'unregistered') {
        const raw = db.prepare(`SELECT source_json FROM order_intake_snapshots WHERE item_id=? AND source_method<>'manual'
          AND recorded_at<=? ORDER BY recorded_at DESC,id DESC LIMIT 1`).get(u.itemId, u.registeredAt);
        const original = JSON.parse(raw?.source_json || '{}');
        if (!shippingAddressFromSource(original)?.baseAddress?.trim()) check = hold('쿠팡 출고 당시 배송지 원본 확인 필요');
        else if (!sameCoupangShipping(original, row, { includeMemo: false })) check = hold('쿠팡 주문 배송지 변경 확인 필요');
        else if (issue) check = hold(issue);
      }
      result.set(u.id, check);
    }
  }
  return result;
}

export function recordEvent(db, runId, actor, u, result, at, submissionId = null) {
  db.prepare(`INSERT INTO channel_events(item_id,run_id,actor,observed_at,state,reason,tracking_number,submission_id)
    VALUES (?,?,?,?,?,?,?,?)`).run(u.itemId, runId, actor, at, result.state, result.reason, result.trackingNumber || u.trackingNumber, submissionId);
}

function recordCoupangBoxes(db, runId, accounts, units, results, at) {
  // 수집 중 생긴 출고 보류는 판매처의 전량 취소·같은 송장 발송 근거가 있어야 이 경로에서 해소된다.
  // 담당자가 중지한 주문, 이미 취소된 상자와 다른 업무에서 설정한 보류는 변경하지 않는다.
  const protectedOrder = db.prepare(`SELECT 1 FROM order_intake_items WHERE id=? AND
    (manual_canceled=1 OR is_deleted=1 OR dispatch_hold=1 OR json_extract(order_json,'$.claimStatus')='CANCEL_DONE')`);
  const mark = db.prepare(`INSERT INTO order_dispatch_cancellations
    (dispatch_box_id,order_item_id,dispatch_state,reason,checked_at,query_started_at,evidence_changed_at)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(dispatch_box_id,order_item_id) DO UPDATE SET
    dispatch_state=excluded.dispatch_state, reason=excluded.reason, unverified=0, checked_at=excluded.checked_at,
    query_started_at=excluded.query_started_at,evidence_changed_at=excluded.evidence_changed_at
    WHERE order_dispatch_cancellations.dispatch_state='ready' OR (order_dispatch_cancellations.dispatch_state='hold'
      AND (order_dispatch_cancellations.reason LIKE '쿠팡 API · %'
        OR (excluded.dispatch_state='canceled' AND order_dispatch_cancellations.reason LIKE '쿠팡 수집 · %')))`);
  const release = db.prepare(`DELETE FROM order_dispatch_cancellations WHERE dispatch_box_id=? AND order_item_id=?
    AND dispatch_state='hold' AND (reason LIKE '쿠팡 API · %' OR (? AND reason LIKE '쿠팡 수집 · %')) RETURNING reason`);
  for (const u of units) {
    const result = results.get(u.id);
    if (!result || result.state === 'unknown' || protectedOrder.get(u.itemId)) continue;
    if (result.state === 'cancelled' || result.claimStatus === 'RETURN_DONE') {
      recordCoupangClosure(db, u.itemId, result.claimStatus || 'CANCEL_DONE', at);
    }
    let released = false;
    for (const boxId of u.boxIds) {
      // 발주서 없이 반품 접수내역만으로 확인된 경우 재출고를 제외하되 송장 등록 증거는 만들지 않는다.
      if (result.claimOnly || ['cancelled','hold','mismatch'].includes(result.state)) {
        mark.run(boxId, u.itemId, result.claimOnly || result.state === 'cancelled' ? 'canceled' : 'hold', '쿠팡 API · ' + result.reason, at, at, at);
      } else if (['registered','returned','unregistered'].includes(result.state)) {
        const prior = release.get(boxId, u.itemId, Number(result.state !== 'unregistered'));
        if (prior?.reason.startsWith('쿠팡 수집 · ')) released = true;
      }
    }
    if (released) result.reason += ' · 수집 보류 해제';
  }
  // 방금 해제된 쿠팡 보류와 다른 상품의 수동 보류를 구분해 최신 상자 전체를 판정한다.
  const current = units.some(u => u.blocked && ['registered','returned'].includes(results.get(u.id)?.state))
    ? channelUnits(db, runId, accounts) : units;
  for (const id of unique(units.flatMap(u => u.boxIds))) {
    const contents = db.prepare(`SELECT d.order_item_id FROM active_dispatch_items d WHERE d.dispatch_box_id=?`).all(id);
    const members = contents.map(row => current.find(u => u.itemId === row.order_item_id));
    if (!members.length || !members.every(u => u && !u.blocked && !results.get(u.id)?.claimOnly && u.boxIds.length === 1 && u.trackingNumber &&
      ['registered','returned'].includes(results.get(u.id)?.state))) continue;
    db.prepare(`INSERT INTO order_dispatch_completions(dispatch_box_id,tracking_started_at,completed_at,source,reason)
      VALUES (?,?,?,'channel',?) ON CONFLICT(dispatch_box_id) DO UPDATE SET completed_at=excluded.completed_at,
      source='channel',reason=excluded.reason WHERE order_dispatch_completions.completed_at IS NULL`)
      .run(id, at, at, '쿠팡 송장 등록 확인 · ' + members[0].trackingNumber);
    db.prepare('INSERT OR REPLACE INTO channel_box_proofs(box_id,run_id,tracking_number,checked_at) VALUES (?,?,?,?)').run(id, runId, members[0].trackingNumber, at);
  }
}

// 읽기 API만 호출한다. 응답을 기다리는 동안 작업이 변경됐다면 그 응답은 사용하지 않는다.
export async function observe(db, runId, accounts, units, actor) {
  const all = new Map();
  for (const [accountId, targets] of Map.groupBy(units, u => u.accountId)) {
    const account = accounts.find(a => a.id === accountId);
    let results = new Map();
    try {
      const naver = account.provider === 'naver';
      const rows = naver
        ? await account.client.queryProductOrders(targets.map(u => u.productOrderId), { allowMissing: true })
        : await account.client.getOrderDetails(targets);
      const current = channelUnits(db, runId, accounts);
      if (targets.every(u => current.some(v => v.id === u.id && v.basis === u.basis))) {
        results = naver ? await checkNaver(db, runId, targets, rows) : checkCoupang(db, targets, rows);
      }
    } catch { /* 불완전한 응답으로는 전송이나 완료를 허용하지 않는다. */ }
    const at = new Date().toISOString();
    transaction(db, () => {
      if (account.provider === 'coupang') recordCoupangBoxes(db, runId, accounts, targets, results, at);
      for (const u of targets) {
        const result = results.get(u.id) || unknown();
        all.set(u.id, result);
        db.prepare(`INSERT OR REPLACE INTO channel_checks(run_id,item_id,account_id,basis,state,reason,checked_at)
          VALUES (?,?,?,?,?,?,?)`).run(runId, u.itemId, accountId, u.basis, result.state, result.reason, at);
        recordEvent(db, runId, actor, u, result, at);
      }
    });
  }
  return all;
}
