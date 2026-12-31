import { createHash } from 'node:crypto';
import { matchAccount } from './channels/accounts.mjs';
import { checkCoupangCancellations } from './channels/coupang-cancellations.mjs';
import { naverCancellationObservation } from './dispatch-cancellations.mjs';
import { pendingDispatchBoxIds } from './dispatch-completion.mjs';
import { activeInvoiceUnpackedBoxIds } from './invoice-unpacked.mjs';

const interval = 30 * 60 * 1000;
const unique = values => [...new Set(values)];

// 조회 전용. 수동 취소 확인이나 송장 등록 확인의 상태 저장 경로를 호출하지 않는다.
async function naverAlerts(account, rows) {
  const ids = unique(rows.map(row => row.product_order_id));
  const response = await account.client.queryProductOrders(ids, { includeIntake: true, allowMissing: true });
  const details = Map.groupBy(response, entry => entry.productOrderId);
  const targets = Map.groupBy(rows, row => row.product_order_id);
  const alerts = [];
  for (const [boxId, items] of Map.groupBy(rows, row => row.boxId)) {
    const issues = [];
    for (const row of items) {
      const matches = details.get(row.product_order_id);
      const remote = matches?.length === 1 ? matches[0] : null;
      const matched = remote?.orderId === row.orderId && (remote.store && row.store !== 'default'
        ? remote.store === row.store
        : targets.get(row.product_order_id).every(item => item.itemId === row.itemId));
      const issue = naverCancellationObservation(row, matched ? remote : null);
      if (issue.state !== 'ready') issues.push({ ...issue, boxId, orderNumber: row.orderId });
    }
    if (!issues.length) continue;
    const canceled = issues.filter(issue => issue.state === 'canceled');
    if (canceled.length && canceled.length < items[0].members) {
      alerts.push({ ...canceled[0], state: 'hold', reason: '네이버 합배송 일부 상품 취소 완료' });
    } else alerts.push(issues.find(issue => !issue.unverified) || issues[0]);
  }
  return alerts;
}

export function createCancellationMonitor(db, { accounts, naver, now = Date.now }) {
  const fallback = { id: 'naver:default', provider: 'naver', store: 'default', label: '네이버', client: naver };
  const channels = accounts.some(a => a.provider === 'naver') ? accounts : [fallback, ...accounts];
  const rowsByBox = db.prepare(`SELECT b.id AS boxId, b.dispatch_number AS dispatchNumber, b.recipient,
    d.provider, d.product_order_id, o.id AS itemId, o.order_id AS orderId, o.store, o.quantity AS source_quantity,
    (SELECT sum(i.quantity) FROM active_dispatch_items i WHERE i.order_item_id=o.id) AS registered_quantity,
    (SELECT count(*) FROM order_dispatch_items i WHERE i.dispatch_box_id=b.id) AS members,
    x.query_started_at, x.dispatch_state
    FROM active_dispatch_boxes b JOIN order_dispatch_items d ON d.dispatch_box_id=b.id
    JOIN order_intake_items o ON o.id=d.order_item_id
    LEFT JOIN order_dispatch_completions c ON c.dispatch_box_id=b.id
    LEFT JOIN order_dispatch_cancellations x ON x.dispatch_box_id=b.id AND x.order_item_id=o.id
    WHERE b.id IN (SELECT value FROM json_each(?)) AND o.is_deleted=0 AND o.manual_canceled=0
      AND d.provider IN ('naver','coupang') AND d.shipment_type<>'exchange'
      AND coalesce(x.dispatch_state,'')<>'canceled'
      AND (c.completed_at IS NULL OR EXISTS(SELECT 1 FROM invoice_unpacked_history u
        WHERE u.box_id=b.id AND u.cleared_at IS NULL AND u.expires_at>?))
    ORDER BY b.id,o.id`);
  function targets(ids) {
    return ids.length ? rowsByBox.all(JSON.stringify(ids), new Date(now()).toISOString()) : [];
  }

  // 서버 메모리에만 유지한다. 오류·응답 누락을 정상으로 간주해 이전 경고를 해제하지 않는다.
  let results = new Map(), nextAt = 0, running = false;
  async function tick() {
    const start = now();
    if (running || start < nextAt) return null;
    running = true;
    nextAt = start + interval;
    try {
      const ids = unique([...pendingDispatchBoxIds(db, null, null, { includeLegacyCoupang: true }),
        ...activeInvoiceUnpackedBoxIds(db)]);
      const grouped = Map.groupBy(targets(ids), r => matchAccount(channels, r.provider, r.store));
      const next = new Map();
      let checked = 0, warnings = 0, failed = 0;
      for (const [account, rows] of grouped) {
        if (!account) continue;
        const boxIds = unique(rows.map(row => row.boxId));
        const old = results.get(account.id)?.alerts || [];
        const previous = old.filter(a => boxIds.includes(a.boxId));
        try {
          const found = account.provider === 'naver' ? await naverAlerts(account, rows)
            : (await checkCoupangCancellations(db, account, boxIds)).alerts;
          const alerts = found.map(a => {
            const prior = a.unverified && previous.find(p => p.boxId === a.boxId && !p.unverified);
            return prior || { ...a, startedAt: new Date(start).toISOString() };
          });
          next.set(account.id, { alerts, failed: found.some(a => a.unverified) });
          checked += boxIds.length;
          warnings += alerts.length;
        } catch {
          next.set(account.id, { alerts: previous, failed: true });
          failed++;
        }
      }
      results = next;
      return { checked, warnings, failed };
    } finally { running = false; }
  }

  // 브라우저 수와 무관하게 저장된 경고만 읽는다. 담당자가 처리한 상자는 즉시 제외한다.
  function status(visible) {
    const alerts = [], failedChannels = [];
    for (const account of channels) {
      if (account !== fallback && !visible.some(a => a.id === account.id)) continue;
      const last = results.get(account.id);
      if (!last) continue;
      if (last.failed) failedChannels.push(account.label);
      const current = targets(last.alerts.map(a => a.boxId));
      for (const a of last.alerts) {
        const row = current.find(r => r.boxId === a.boxId && r.orderId === a.orderNumber &&
          matchAccount(channels, r.provider, r.store) === account);
        if (!row || (row.dispatch_state === 'ready' && row.query_started_at > a.startedAt)) continue;
        alerts.push({ boxId: a.boxId, dispatchNumber: row.dispatchNumber || String(a.boxId), recipient: row.recipient,
          provider: account.provider, state: a.state, reason: a.reason, orderNumber: a.orderNumber });
      }
    }
    const version = createHash('sha256').update(JSON.stringify([alerts, failedChannels])).digest('hex');
    return { version, alerts, failedChannels };
  }

  return { tick, status };
}
