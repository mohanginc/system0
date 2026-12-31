// Keep the original intake ID (including the cp- hash used by older workbooks).
// A shipping group can change after dispatch. It is evidence, never an item key on its own.
export function initChannelCollection(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS channel_order_refs (
    order_item_id INTEGER NOT NULL REFERENCES order_intake_items(id),
    provider TEXT NOT NULL, store TEXT NOT NULL, order_id TEXT NOT NULL,
    shipping_group_id TEXT NOT NULL, option_id TEXT NOT NULL,
    first_seen_at TEXT NOT NULL, retired_at TEXT,
    PRIMARY KEY(provider, store, order_id, shipping_group_id, option_id)
  );
  CREATE INDEX IF NOT EXISTS channel_order_refs_item ON channel_order_refs(order_item_id, retired_at);
  CREATE INDEX IF NOT EXISTS intake_store_order ON order_intake_items(provider, store, order_id);
  CREATE TABLE IF NOT EXISTS channel_confirmation_attempts (
    id INTEGER PRIMARY KEY, request_id TEXT NOT NULL, provider TEXT NOT NULL, store TEXT NOT NULL,
    ref TEXT NOT NULL, result TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
    UNIQUE(request_id, provider, store, ref)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS channel_confirmation_once ON channel_confirmation_attempts(provider,store,ref)
    WHERE result IN ('sending','unknown','confirmed');`);
}

const conflict = () => Object.assign(new Error('쿠팡 주문·묶음배송·옵션 번호가 기존 주문과 겹칩니다. 주문 상세와 배송번호를 대조해 주세요.'), { status: 409 });

export function coupangReferences(db, store, orders, fromFile) {
  const find = db.prepare(`SELECT * FROM order_intake_items WHERE provider = 'coupang' AND store = ?
    AND (order_id = ? OR product_order_id = ?)`);
  const lookup = db.prepare(`SELECT order_item_id, retired_at FROM channel_order_refs
    WHERE provider = 'coupang' AND store = ? AND order_id = ? AND shipping_group_id = ? AND option_id = ?`);
  const save = db.prepare(`INSERT INTO channel_order_refs
    (provider,store,order_id,shipping_group_id,option_id,order_item_id,first_seen_at) VALUES ('coupang',?,?,?,?,?,?)
    ON CONFLICT(provider,store,order_id,shipping_group_id,option_id) DO NOTHING`);
  const retire = db.prepare(`UPDATE channel_order_refs SET retired_at = ?
    WHERE order_item_id = ? AND retired_at IS NULL AND shipping_group_id <> ?`);
  const identity = order => JSON.stringify([order.orderId, order.externalOptionId]);
  const grouped = Map.groupBy(orders, identity);
  const previousId = db.prepare('SELECT max(id) AS id FROM order_intake_items').get().id || 0;
  const elsewhere = fromFile && store === 'default' && db.prepare(`SELECT id FROM order_intake_items
    WHERE provider='coupang' AND store<>'default' AND order_id=? AND json_extract(order_json,'$.externalOptionId')=? LIMIT 1`);
  const matched = new Set();
  return {
    resolve(order) {
      const { productOrderId, orderId, shippingGroupId, externalOptionId } = order;
      if (!shippingGroupId || !externalOptionId) throw conflict();
      const ref = lookup.get(store, orderId, shippingGroupId, externalOptionId);
      const rows = find.all(store, orderId, productOrderId);
      const candidates = rows.filter(row => row.order_id === orderId && JSON.parse(row.order_json).externalOptionId === externalOptionId);
      const exact = candidates.filter(row => row.id === ref?.order_item_id || row.product_order_id === productOrderId
        || JSON.parse(row.order_json).shippingGroupId === shippingGroupId);
      if (exact.length > 1 || rows.some(row => row.product_order_id === productOrderId && row.id !== exact[0]?.id)) throw conflict();
      let prior = exact[0];
      if (!prior && candidates.some(row => row.id <= previousId)) {
        // A renumbered split is accepted only with one possible old item and matching quantity.
        if (fromFile || grouped.get(identity(order)).length !== 1 || candidates.length !== 1
          || !order.splitShipping || candidates[0].quantity !== order.quantity) throw conflict();
        prior = candidates[0];
      }
      if (!prior && elsewhere && elsewhere.get(orderId, externalOptionId)) throw conflict();
      if (!prior) return {};
      if (matched.has(prior.id)) throw conflict();
      matched.add(prior.id);
      const old = JSON.parse(prior.order_json);
      if (order.nativeProductOrderId && old.nativeProductOrderId && order.nativeProductOrderId !== old.nativeProductOrderId) throw conflict();
      return { prior, retired: Boolean(ref?.retired_at) };
    },
    record(id, order, now, prior) {
      if (prior) {
        const old = JSON.parse(prior.order_json);
        if (old.shippingGroupId !== order.shippingGroupId) {
          save.run(store, prior.order_id, old.shippingGroupId, old.externalOptionId, id, prior.first_seen_at);
          retire.run(now, id, order.shippingGroupId);
        }
      }
      save.run(store, order.orderId, order.shippingGroupId, order.externalOptionId, id, now);
    },
  };
}
