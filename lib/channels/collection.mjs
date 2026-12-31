import { randomUUID } from 'node:crypto';
import { transaction } from '../database.mjs';
import { collectOrderIntake, namePending, orderManagementDateRange, saveCollection, whileIdle } from '../order-intake.mjs';
import { packCollectedOrders } from '../order-packing.mjs';
import { coupangConfirmationLimit } from './coupang.mjs';
import { sameCoupangShipping, syncCoupangDispatch } from './coupang-safety.mjs';
export { initChannelCollection } from './collection-refs.mjs';

const now = () => new Date().toISOString();
const error = (message, status = 409) => Object.assign(new Error(message), { status });

// A lost response never grants permission to repeat a marketplace write. Pending attempts
// survive a restart and can only be resolved by an explicit result or a subsequent read.
function confirmationJournal(db, { provider, store }, requestId, actorActive) {
  const begin = db.prepare(`INSERT INTO channel_confirmation_attempts(request_id,provider,store,ref,result,started_at)
    VALUES (?,?,?,?,'sending',?) ON CONFLICT DO NOTHING`);
  const finish = db.prepare(`UPDATE channel_confirmation_attempts SET result = ?, finished_at = ?
    WHERE provider = ? AND store = ? AND ref = ? AND result IN ('sending','unknown')`);
  return {
    reserve(refs) {
      if (actorActive && !actorActive()) throw error('발주 권한을 다시 확인해 주세요.', 403);
      return transaction(db, () => refs.filter(ref => begin.run(requestId, provider, store, ref, now()).changes));
    },
    finish: (ref, result) => finish.run(result, now(), provider, store, ref),
  };
}

function identify(account, orders) {
  const keys = new Set();
  if (!Array.isArray(orders)) throw error('판매채널 주문 응답 형식을 확인해 주세요.', 502);
  return orders.map(order => {
    const key = JSON.stringify([order?.orderId, order?.productOrderId]);
    if (!order || !order.orderId || !order.productOrderId || keys.has(key)) throw error('판매채널 주문 식별자가 누락되거나 중복되었습니다.', 502);
    if (order.store && order.store !== account.store) throw error('판매채널의 스토어 정보가 일치하지 않습니다.');
    keys.add(key);
    return { ...order, store: account.store };
  });
}

function currentOrders(db, account, ids) {
  // 엑셀에서 수집한 이월 건도 재조회하되 분리 상자까지 모두 완료·취소한 과거 주문은 제외한다.
  const pending = `o.state <> 'closed' AND (o.source_method='api' OR
    (o.provider='coupang' AND o.source_method='file' AND o.quantity > coalesce((
      SELECT sum(d.quantity) FROM active_dispatch_items d
      LEFT JOIN order_dispatch_completions c ON c.dispatch_box_id=d.dispatch_box_id
      LEFT JOIN order_dispatch_cancellations x ON x.dispatch_box_id=d.dispatch_box_id AND x.order_item_id=d.order_item_id
      WHERE d.order_item_id=o.id AND (c.completed_at IS NOT NULL OR x.dispatch_state='canceled')
    ),0)))`;
  return db.prepare(`SELECT o.*, (SELECT s.source_json FROM order_intake_snapshots s WHERE s.item_id=o.id
      AND s.source_method <> 'manual' ORDER BY s.id DESC LIMIT 1) AS source_json,
    EXISTS (SELECT 1 FROM active_dispatch_items d WHERE d.order_item_id=o.id) AS registered,
    EXISTS (SELECT 1 FROM active_dispatch_items d JOIN order_dispatch_cancellations x
      ON x.dispatch_box_id=d.dispatch_box_id AND x.order_item_id=d.order_item_id
      WHERE d.order_item_id=o.id AND x.dispatch_state='hold') AS box_hold
    FROM order_intake_items o WHERE provider=? AND store=? AND o.source_method <> 'exchange_entry'
    AND o.is_deleted=0 AND o.manual_canceled=0
    AND (${ids ? 'o.id IN (SELECT value FROM json_each(?))' : pending})`)
    .all(account.provider, account.store, ...(ids ? [JSON.stringify(ids)] : []));
}

function externalOrder(row) {
  const order = JSON.parse(row.order_json);
  return { ...order, productOrderId: order.apiProductOrderId || order.productOrderId, sourcePayload: JSON.parse(row.source_json || '{}') };
}

const sameLine = (prior, order) => prior.orderId === order.orderId &&
  (prior.externalOptionId && prior.shippingGroupId
    ? prior.externalOptionId === order.externalOptionId && prior.shippingGroupId === order.shippingGroupId
    : prior.productOrderId === order.productOrderId);

// A response can contain every shipment in the order, including a sibling outside the selection.
// Only accept a changed box number when the option is unique on both sides.
function matchedDetails(db, account, requested, details) {
  const result = new Map();
  const byOrder = Map.groupBy(details, order => order.orderId);
  const count = db.prepare(`SELECT count(*) AS n FROM order_intake_items WHERE provider=? AND store=? AND order_id=?
    AND json_extract(order_json,'$.externalOptionId')=?`);
  for (const prior of requested) {
    const rows = byOrder.get(prior.orderId) || [];
    const exact = rows.filter(order => sameLine(prior, order));
    if (exact.length === 1) {
      const [latest] = exact;
      // 발주서 없는 전량 반품은 기존 주문·상품·배송지를 유지하고 완료 증거만 덧붙인다.
      result.set(prior, latest.claimOnly ? { ...prior, ...latest,
        sourcePayload: { ...prior.sourcePayload, claim: { status: latest.claimStatus, receiptId: latest.receiptId } } } : latest);
    }
    if (exact.length || account.provider !== 'coupang') continue;
    const candidates = rows.filter(order => prior.externalOptionId === order.externalOptionId);
    const [moved] = candidates;
    if (candidates.length === 1 && moved.splitShipping && prior.quantity === moved.quantity
      && count.get(account.provider, account.store, prior.orderId, prior.externalOptionId).n === 1) result.set(prior, moved);
  }
  return result;
}

function normalized(account, orders) {
  return identify(account, orders).map(order => {
    if (account.provider !== 'coupang') return order;
    if (![order.shippingGroupId, order.externalOptionId].every(id => typeof id === 'string' && /^\d+$/.test(id))) {
      throw error('쿠팡 배송번호·옵션 번호를 확인할 수 없습니다.', 502);
    }
    if (order.state === 'pending' && (order.status !== 'INSTRUCT' || !order.quantity || order.trackingNumber)) {
      return { ...order, state: 'hold', holdReason: '쿠팡 발주·송장·잔여 수량을 확인해 주세요.' };
    }
    return order;
  });
}

export async function collectChannelOrders(db, { account, from, to, confirm = false, actorActive, requestId = randomUUID(),
  workDate = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10), client, model, onCollected, onCollectionAudit }) {
  if (!account?.client || !from || !to || typeof confirm !== 'boolean') throw error('판매 계정과 수집 범위를 확인해 주세요.', 400);
  if (confirm && !account.canConfirm) throw error('이 계정은 발주 확인을 사용할 수 없습니다.', 403);
  orderManagementDateRange(from, to);
  orderManagementDateRange(workDate, workDate);
  const journal = confirmationJournal(db, account, requestId, actorActive);
  const held = new Set();
  // A legacy file has no evidence that a newly configured named account owns it.
  // Preserve those prior rows and collect unrelated orders normally.
  const select = orders => {
    if (account.store === 'default') return orders;
    const legacy = db.prepare(`SELECT order_id, product_order_id, order_json FROM order_intake_items
      WHERE provider=? AND store='default' AND source_method='file' AND order_id IN (SELECT value FROM json_each(?))`)
      .all(account.provider, JSON.stringify(orders.map(item => item.orderId)));
    for (const row of legacy) if (orders.some(item => item.orderId === row.order_id &&
        (item.productOrderId === row.product_order_id || account.provider === 'coupang'
          && item.externalOptionId === JSON.parse(row.order_json).externalOptionId))) held.add(row.order_id);
    return orders.filter(order => !held.has(order.orderId));
  };
  const options = { account, from, to, confirm, workDate, client, model, onCollected, onCollectionAudit, journal, select, conflicts: held };
  const result = await (account.provider === 'naver' ? collectNaver(db, options) : whileIdle(db, () => collectOther(db, options)));
  if (!held.size) return result;
  return { ...result, held: result.held + held.size,
    error: [result.error, `기존 파일과 주문번호가 겹쳐 ${held.size}건 보류 · 판매처를 확인해 주세요. ${[...held].slice(0, 3).join(', ')}`].filter(Boolean).join(' · ') };
}

async function collectNaver(db, { account, from, to, confirm, workDate, client, model, onCollected, onCollectionAudit, journal, select }) {
  const { store, client: remote } = account;
  const lookbackDays = 1 + (Date.parse(to) - Date.parse(from)) / 86400000;
  const checkStore = orders => store === 'default' ? orders : identify(account, orders);
  const naver = {
    async listNewOrders(options) {
      const snapshot = await remote.listNewOrders(options);
      return { ...snapshot, orders: select(checkStore(snapshot.orders)) };
    },
    async queryProductOrders(ids, options) {
      return checkStore(await remote.queryProductOrders(ids, options));
    },
  };
  if (confirm) {
    if (typeof remote.confirmProductOrders !== 'function') throw error('네이버 발주 기능이 연결되지 않았습니다.');
    naver.confirmProductOrders = async ids => {
      const selected = journal.reserve(ids);
      let response;
      try { if (selected.length) response = await remote.confirmProductOrders(selected); }
      catch { /* Reconcile unknown results below without resending. */ }
      const successes = new Set(response?.confirmedIds || []);
      const failures = new Map((response?.failed || []).map(row => [row.productOrderId, row]));
      const changed = new Set(response?.addressChangedIds || []);
      const uncertain = ids.filter(id => !successes.has(id) && (!failures.has(id) || failures.get(id).code === 'unverified'));
      if (uncertain.length) {
        let details = [];
        try { details = await naver.queryProductOrders(uncertain, { includeIntake: true, allowMissing: true }); }
        catch { /* Keep these orders out of automatic packing until a fresh read. */ }
        for (const id of uncertain) {
          const found = details.filter(item => item.productOrderId === id);
          if (found.length === 1 && found[0].placeOrderStatus === 'OK') {
            successes.add(id);
            failures.delete(id);
            // The acknowledgement was lost. Require a fresh address even if no change flag is available.
            changed.add(id);
          } else failures.set(id, { productOrderId: id, code: 'unverified', message: '네이버 발주 확인 결과를 다시 조회해 주세요.' });
        }
      }
      for (const id of ids) journal.finish(id, failures.has(id)
        ? failures.get(id).code === 'unverified' ? 'unknown' : 'rejected' : 'confirmed');
      return { confirmedIds: [...successes], failed: [...failures.values()], addressChangedIds: [...changed] };
    };
  }
  const result = await collectOrderIntake(db, { naver, store, lookbackDays, workDate, client, model, onCollected, onCollectionAudit, requireConfirmation: true });
  const { collection, confirmation } = result;
  const { added, updated, unchanged, unverified } = collection;
  return { collected: added + updated + unchanged + unverified, newCount: added, updatedCount: updated,
    unchanged, confirmed: confirmation?.confirmedCount || 0, failed: (confirmation?.failedCount || 0) + unverified,
    held: result.orders.filter(row => row.provider === 'naver' && (store === 'default' || row.store === store)
      && ['hold','unverified'].includes(row.state)).length,
    ...(result.namingError ? { namingError: '상품명 정리를 다시 실행해 주세요.' } : {}) };
}

async function collectOther(db, { account, from, to, confirm, journal, workDate, client, model, onCollected, select, conflicts }) {
  const { provider, store, client: remote } = account;
  const selected = { provider, store, exactStore: true };
  if (confirm && typeof remote.confirmOrders !== 'function') throw error('발주 확인 기능이 연결되지 않았습니다.');
  const start = Date.parse(from + 'T00:00:00+09:00'), end = Date.parse(to + 'T00:00:00+09:00') + 86400000;
  const inRange = order => provider !== 'coupang' || (Date.parse(order.orderedAt) >= start && Date.parse(order.orderedAt) < end);
  const listed = select(normalized(account, await remote.collectOrders({ from, to }))
    .filter(order => !order.orderedAt || inRange(order)));
  const existing = currentOrders(db, account);
  const save = orders => saveCollection(db, selected, { orders }, [], [], workDate, onCollected, 'api');
  const saved = save(listed);
  const touched = new Set(saved.orderItemIds);
  const missing = existing.filter(row => !touched.has(row.id));
  const groupId = order => order.shippingGroupId || order.productOrderId;
  const groups = Map.groupBy(listed, groupId), incomplete = new Set();
  let failed = 0, confirmed = 0, notAttempted = 0, deferredCount = 0;
  if (missing.length) {
    const previous = missing.map(externalOrder);
    let details = [];
    try { details = normalized(account, await remote.getOrderDetails(previous)); }
    catch { /* Never infer cancellation from an empty list or failed lookup. */ }
    const matches = matchedDetails(db, account, previous, details);
    const known = [...matches.values()];
    if (known.length) {
      const refreshed = save(known);
      for (const id of refreshed.orderItemIds) touched.add(id);
      saved.collection.updated += refreshed.collection.updated;
      saved.collection.unchanged += refreshed.collection.unchanged;
      for (const order of known) {
        const ref = groupId(order);
        if (!groups.has(ref)) groups.set(ref, []);
        groups.get(ref).push(order);
      }
    }
    // Acknowledging one shipment acknowledges all its lines. Reject missing or conflicting siblings.
    for (const order of details) {
      const sibling = groups.get(groupId(order))?.find(item => sameLine(item, order));
      if (!sibling || sibling.canConfirm !== order.canConfirm || sibling.quantity !== order.quantity) incomplete.add(groupId(order));
    }
    transaction(db, () => {
      const unverified = db.prepare(`UPDATE order_intake_items SET state='unverified', review_revision=review_revision+1
        WHERE id=? AND state NOT IN ('unverified','closed') AND is_deleted=0 AND manual_canceled=0`);
      for (const prior of missing) if (!touched.has(prior.id)) {
        incomplete.add(groupId(externalOrder(prior)));
        unverified.run(prior.id);
        if (provider === 'coupang') syncCoupangDispatch(db, prior.id);
        touched.add(prior.id);
        failed++;
      }
    });
  }
  const eligible = [], unresolved = [];
  const local = Map.groupBy(currentOrders(db, account, [...touched]), row => row.order_id);
  for (const [ref, orders] of groups) {
    if (incomplete.has(ref)) continue;
    if (orders.every(order => order.placeOrderStatus === 'OK')) journal.finish(ref, 'confirmed');
    if (orders.some(order => !inRange(order))) {
      deferredCount += orders.filter(order => order.canConfirm === true).length;
      continue;
    }
    if (confirm && orders.every(order => order.canConfirm === true && order.quantity > 0
        && !order.trackingNumber && !order.claimStatus && order.placeOrderStatus !== 'OK'
        && local.get(order.orderId)?.some(row => !row.registered && !row.dispatch_hold && row.state !== 'closed'
          && sameLine(externalOrder(row), order) && row.quantity === order.quantity
          && JSON.parse(row.order_json).status === order.status))) eligible.push(ref);
  }
  // Persist intent only for the next HTTP request. An interrupted batch must not lock unsent shipments.
  const limit = provider === 'coupang' ? coupangConfirmationLimit : eligible.length;
  for (let offset = 0; offset < eligible.length; offset += limit) {
    const batch = eligible.slice(offset, offset + limit);
    const reserved = journal.reserve(batch);
    let outcomes, interrupted = false;
    try { if (reserved.length) outcomes = await remote.confirmOrders(reserved.flatMap(id => groups.get(id))); }
    catch { interrupted = true; }
    const attempted = batch.flatMap(id => groups.get(id));
    let details = [];
    try { details = normalized(account, await remote.getOrderDetails(attempted)); }
    catch { /* Unverified groups remain on hold. */ }
    const matches = matchedDetails(db, account, attempted, details);
    if (matches.size) save([...matches.values()]);
    for (const id of batch) {
      const orders = groups.get(id);
      const ready = orders.every(order => matches.get(order)?.placeOrderStatus === 'OK');
      if (ready) confirmed += orders.length;
      else failed += orders.length;
      const result = ready ? 'confirmed' : outcomes?.get?.(id) === 'rejected' ? 'rejected' : 'unknown';
      journal.finish(id, result);
      if (result === 'unknown') unresolved.push(id);
    }
    if (interrupted) {
      notAttempted = eligible.length - offset - batch.length;
      break;
    }
  }
  if (!failed && !notAttempted && !conflicts.size) db.prepare(`INSERT INTO order_intake_syncs(provider,store,range_from,range_to,updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(provider,store) DO UPDATE SET range_from=excluded.range_from, range_to=excluded.range_to, updated_at=excluded.updated_at`)
    .run(provider, store, from + 'T00:00:00+09:00', to + 'T23:59:59+09:00', now());
  const { added, updated, unchanged } = saved.collection;
  const held = currentOrders(db, account, [...touched]).filter(row => row.dispatch_hold || row.box_hold || ['hold','unverified'].includes(row.state)).length;
  const notices = [];
  if (deferredCount) notices.push(`선택 기간 밖이거나 주문일 확인이 필요한 ${deferredCount}건은 발주하지 않았습니다. 주문일을 포함해 다시 수집해 주세요.`);
  if (provider === 'coupang') {
    const partial = [...incomplete].filter(ref => groups.has(ref));
    if (partial.length) notices.push(`묶음 구성 확인 필요(배송번호 ${partial.slice(0, 3).join(', ')}). WING에서 상품·수량을 확인하고 주문일을 포함해 다시 수집해 주세요.`);
    if (unresolved.length) notices.push(`발주 결과 미확정 ${unresolved.length}묶음(배송번호 ${unresolved.slice(0, 3).join(', ')}). 중복 발주를 막기 위해 다시 보내지 않습니다. WING에서 미처리 건만 상품준비중으로 변경한 뒤 다시 수집해 주세요.`);
  }
  const result = { collected: touched.size, newCount: added, updatedCount: updated, unchanged, confirmed, failed, held,
    ...(deferredCount ? { deferredCount } : {}), ...(notices.length ? { notice: notices.join(' · ') } : {}),
    ...(notAttempted ? { notAttempted, error: `쿠팡 발주 연결 중단 · ${notAttempted}묶음 미시도. 수집·발주확인을 다시 실행해 주세요.` } : {}),
    ...packCollectedOrders(db, saved.newIds) };
  try { await namePending(db, selected, client, model); }
  catch { result.namingError = '상품명 정리를 다시 실행해 주세요.'; }
  return result;
}

// Revalidate the exact selection without storing unrelated products from the same response.
export async function recheckChannelPacking(db, { accounts, orderItemIds }) {
  if (!orderItemIds.length) return;
  return whileIdle(db, async () => {
    const stores = db.prepare(`SELECT DISTINCT store,source_method FROM order_intake_items WHERE provider='coupang'
      AND id IN (SELECT value FROM json_each(?)) AND source_method <> 'exchange_entry'`).all(JSON.stringify(orderItemIds));
    for (const store of new Set(stores.map(item => item.store))) {
      const account = accounts.find(item => item.provider === 'coupang' && item.store === store);
      if (!account?.client?.getOrderDetails) {
        if (stores.some(row => row.store === store && row.source_method === 'api')) throw error('쿠팡 API 연결을 확인한 뒤 출고해 주세요.');
        continue;
      }
      const targets = currentOrders(db, account, orderItemIds);
      const previous = targets.map(externalOrder);
      let details;
      try { details = normalized(account, await account.client.getOrderDetails(previous)); }
      catch { throw error('쿠팡 주문 조회에 실패했습니다. 다시 확인한 뒤 출고해 주세요.'); }
      const changed = [];
      const matches = matchedDetails(db, account, previous, details);
      for (const [index, prior] of previous.entries()) {
        const item = matches.get(prior);
        if (!item) throw error('쿠팡 주문과 배송번호를 대조한 뒤 다시 시도해 주세요.');
        if (item.state !== 'pending' || item.quantity !== prior.quantity || item.shippingGroupId !== prior.shippingGroupId
          || !sameCoupangShipping(JSON.parse(targets[index].source_json || '{}'), item.sourcePayload || item)
          || item.originalName !== prior.originalName || (item.optionName || '') !== prior.optionName) changed.push(item);
      }
      if (changed.length) {
        saveCollection(db, account, { orders: changed }, [], [], undefined, undefined, 'api');
        throw error('쿠팡 주문 상태·잔량·배송지 또는 상품이 변경됐습니다. 목록을 새로고침하고 다시 확인해 주세요.');
      }
    }
  });
}
