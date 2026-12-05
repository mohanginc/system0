import { createHash } from 'node:crypto';
import { exchangeReturnHoldSql, transaction } from './database.mjs';
import { dispatchRevertBlockReasons } from './invoices.mjs';
import { editableShipping, hasUsableShippingDestination, shippingContact, shippingDetailsFromSource, shippingEditPatch } from './shipping-contact.mjs';
import { shipmentType } from './sku.mjs';

const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const compact = value => typeof value === 'string' ? value.normalize('NFC').trim().replace(/\s+/gu, ' ') : '';
const error = (message, status = 400) => Object.assign(new Error(message), { status });
const validVersion = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const distinctIds = ids => Array.isArray(ids) && ids.every(positiveInteger) && new Set(ids).size === ids.length;
const registeredQuantitiesSql = 'SELECT order_item_id, sum(quantity) AS quantity FROM active_dispatch_items GROUP BY order_item_id';

export function registeredOrderQuantities(db) {
  return new Map(db.prepare(registeredQuantitiesSql).all().map(row => [row.order_item_id, row.quantity]));
}

function destination(shipping) {
  const recipient = compact(shipping.name), base = compact(shipping.baseAddress), detail = compact(shipping.detailedAddress);
  const parts = [recipient, base, detail, ...['zipCode', 'country', 'state', 'city'].map(field => compact(shipping[field]))];
  return { recipient, destinationHash: hasUsableShippingDestination(shipping) ? digest(parts) : null, contact: shippingContact(shipping) };
}

function readPacking(db) {
  const rows = db.prepare(`WITH registered AS (${registeredQuantitiesSql})
    SELECT o.id, o.provider, o.product_order_id, o.order_id, o.original_name, o.product_name, o.option_name, o.cleaned_name,
    o.sku_barcode, o.naming_status, e.id AS exchange_id,
    CASE WHEN o.manual_canceled = 1 THEN 'canceled'
      WHEN o.state = 'pending' AND (o.dispatch_hold = 1 OR (${exchangeReturnHoldSql})) THEN 'hold' ELSE o.state END AS state,
    max(0, o.quantity - coalesce(r.quantity, 0)) AS quantity, coalesce(r.quantity, 0) AS registered_quantity,
    o.review_revision, o.source_hash, (SELECT s.source_json FROM order_intake_snapshots s
      WHERE s.item_id = o.id ORDER BY s.id DESC LIMIT 1) AS source_json
    FROM order_intake_items o LEFT JOIN registered r ON r.order_item_id = o.id
    LEFT JOIN order_exchanges e ON e.order_item_id = o.id
    WHERE o.is_deleted = 0 AND ((o.state = 'pending' AND o.manual_canceled = 0 AND o.quantity > coalesce(r.quantity, 0)) OR EXISTS (
      SELECT 1 FROM order_packing_items i JOIN order_packing_boxes b ON b.id = i.box_id
      WHERE i.order_item_id = o.id AND b.removed_revision IS NULL)) ORDER BY o.id`).all();
  const items = db.prepare(`SELECT b.id AS box_id, b.destination_hash, i.order_item_id, i.quantity, d.shipping_json
    FROM order_packing_boxes b JOIN order_packing_items i ON i.box_id = b.id
    LEFT JOIN order_packing_box_delivery_revisions d ON d.revision_id = (
      SELECT revision_id FROM order_packing_box_delivery_revisions WHERE box_id = b.id ORDER BY revision_id DESC LIMIT 1
    )
    WHERE b.removed_revision IS NULL ORDER BY b.id, i.order_item_id`).all();
  const lastRevision = db.prepare('SELECT MAX(id) AS id FROM order_packing_revisions').get().id;
  const orders = new Map(rows.map(row => {
    const shipping = shippingDetailsFromSource(JSON.parse(row.source_json || '{}'));
    return [row.id, { id: row.id, provider: row.provider, productOrderId: row.product_order_id, orderId: row.order_id,
      productName: row.product_name, optionName: row.option_name, cleanedName: row.cleaned_name, skuBarcode: row.sku_barcode,
      namingStatus: row.naming_status, shipmentType: row.exchange_id != null ? 'exchange' : shipmentType(row.cleaned_name, row.original_name),
      state: row.state, quantity: row.quantity, registeredQuantity: row.registered_quantity, shipping, ...destination(shipping) }];
  }));
  const boxes = new Map();
  for (const item of items) {
    if (!boxes.has(item.box_id)) boxes.set(item.box_id, { id: item.box_id, destinationHash: item.destination_hash,
      deliveryOverride: item.shipping_json ? JSON.parse(item.shipping_json) : null, items: [] });
    boxes.get(item.box_id).items.push({ orderItemId: item.order_item_id, quantity: item.quantity });
  }
  const version = digest([lastRevision, rows.map(row => [row.id, row.state, row.quantity, row.review_revision, row.source_hash])]);
  return { orders, boxes, version };
}

function allocations(boxes) {
  const quantities = new Map();
  for (const box of boxes) {
    for (const item of box.items) quantities.set(item.orderItemId, (quantities.get(item.orderItemId) || 0) + item.quantity);
  }
  return quantities;
}

function publicPacking({ orders, boxes, version }) {
  const quantities = allocations(boxes.values());
  const destinations = new Map();
  const publicOrders = [...orders.values()].map(({ destinationHash, contact, shipping, registeredQuantity, ...order }) => {
    const allocatedQuantity = quantities.get(order.id) || 0;
    const availableQuantity = order.state === 'pending' ? Math.max(0, order.quantity - allocatedQuantity) : 0;
    if (destinationHash && !destinations.has(destinationHash)) destinations.set(destinationHash, destinations.size + 1);
    return { ...order, allocatedQuantity, availableQuantity, destinationReady: Boolean(destinationHash),
      destinationGroup: destinations.get(destinationHash) ?? null };
  });
  const publicBoxes = [...boxes.values()].map(({ destinationHash, deliveryOverride, ...box }) => {
    const active = box.items.every(({ orderItemId }) => {
      const order = orders.get(orderItemId);
      return order.state === 'pending' && order.quantity >= quantities.get(orderItemId);
    });
    const first = box.items[0], order = orders.get(first.orderItemId);
    const shipping = deliveryOverride ?? order.shipping;
    const separate = box.items.length === 1 && (quantities.get(first.orderItemId) > first.quantity || order.registeredQuantity > 0);
    const destinationReady = deliveryOverride ? Boolean(separate && destination(shipping).destinationHash && shippingContact(shipping).phone)
      : Boolean(destinationHash && box.items.every(({ orderItemId }) => orders.get(orderItemId).destinationHash === destinationHash));
    return { ...box, shipping: editableShipping(shipping), hasDeliveryOverride: Boolean(deliveryOverride), destinationReady,
      canEditDelivery: separate && active, needsReview: !active || !destinationReady };
  });
  return { version, orders: publicOrders, boxes: publicBoxes,
    summary: { boxCount: publicBoxes.length, reviewBoxCount: publicBoxes.filter(box => box.needsReview).length,
      allocatedQuantity: publicOrders.reduce((total, order) => total + order.allocatedQuantity, 0),
      unallocatedQuantity: publicOrders.reduce((total, order) => total + order.availableQuantity, 0) } };
}

export function getOrderPacking(db) {
  return publicPacking(readPacking(db));
}

// Called within the order deletion transaction, before marking the order deleted.
export function releasePackingForOrder(db, orderItemId, removedAt) {
  const boxes = db.prepare(`SELECT b.id FROM order_packing_items i JOIN order_packing_boxes b ON i.box_id = b.id
    WHERE i.order_item_id = ? AND b.removed_revision IS NULL`).all(orderItemId);
  if (!boxes.length) return 0;
  const revision = db.prepare('INSERT INTO order_packing_revisions (version_before, created_at) VALUES (?, ?)')
    .run(readPacking(db).version, removedAt).lastInsertRowid;
  const remove = db.prepare('UPDATE order_packing_boxes SET removed_revision = ? WHERE id = ?');
  for (const box of boxes) remove.run(revision, box.id);
  return boxes.length;
}

export function reviseBoxDelivery(db, id, { expectedVersion, shipping } = {}) {
  if (!positiveInteger(id)) throw error('수정할 상자를 찾을 수 없습니다.', 404);
  const patch = shippingEditPatch(shipping);
  if (!validVersion(expectedVersion) || !Object.keys(patch).length) throw error('현재 상자와 수정할 배송 정보를 확인해 주세요.');
  return transaction(db, () => {
    const current = readPacking(db);
    if (expectedVersion !== current.version) throw error('주문 또는 포장 구성이 변경되었습니다. 다시 조회해 주세요.', 409);
    const state = publicPacking(current), box = state.boxes.find(box => box.id === id);
    if (!box) throw error('수정할 출고 전 상자를 찾을 수 없습니다.', 404);
    if (!box.canEditDelivery) throw error('같은 상품주문을 나눈 출고 전 상자에서 배송 정보를 수정할 수 있습니다.', 409);
    if (Object.entries(patch).every(([key, value]) => value === box.shipping[key])) return state;
    const prior = current.boxes.get(id).deliveryOverride ?? current.orders.get(box.items[0].orderItemId).shipping;
    const { recipient, phone, baseAddress, detailedAddress, postalCode, memo } = { ...box.shipping, ...patch };
    const differentContact = recipient !== box.shipping.recipient || phone !== box.shipping.phone;
    const address = { ...prior, name: recipient, baseAddress, detailedAddress, zipCode: postalCode, memo,
      ...(differentContact ? { tel1: phone, tel2: '' } : {}) };
    if (!destination(address).destinationHash || !shippingContact(address).phone) {
      throw error('상자의 수취인·전화번호·기본 주소를 확인해 주세요.');
    }
    const revision = db.prepare('INSERT INTO order_packing_revisions (version_before, created_at) VALUES (?, ?)')
      .run(current.version, new Date().toISOString()).lastInsertRowid;
    db.prepare('INSERT INTO order_packing_box_delivery_revisions (revision_id, box_id, shipping_json) VALUES (?, ?, ?)')
      .run(revision, id, JSON.stringify(address));
    return getOrderPacking(db);
  });
}

export function reviseOrderPacking(db, { expectedVersion, removeBoxIds, boxes } = {}) {
  if (!validVersion(expectedVersion) || !distinctIds(removeBoxIds) || !Array.isArray(boxes) || (!removeBoxIds.length && !boxes.length)) {
    throw error('현재 포장 계획과 수정할 상자를 확인해 주세요.');
  }
  return transaction(db, () => {
    const current = readPacking(db);
    if (expectedVersion !== current.version || removeBoxIds.some(boxId => !current.boxes.has(boxId))) {
      throw error('주문 또는 포장 계획이 변경되었습니다. 다시 조회해 주세요.', 409);
    }
    const removed = new Set(removeBoxIds);
    const quantities = allocations([...current.boxes.values()].filter(box => !removed.has(box.id)));
    const plans = boxes.map(box => {
      if (!Array.isArray(box?.items) || !box.items.length) throw error('상자에 넣을 상품과 수량을 지정해 주세요.');
      const seen = new Set(), destinations = new Set();
      for (const item of box.items) {
        if (!positiveInteger(item?.orderItemId) || !positiveInteger(item.quantity) || seen.has(item.orderItemId)) {
          throw error('한 상자의 같은 주문 행은 한 번만 넣고 수량을 양의 정수로 지정해 주세요.');
        }
        const order = current.orders.get(item.orderItemId);
        if (!order || order.state !== 'pending') throw error('현재 포장 가능한 주문만 상자에 넣을 수 있습니다.');
        const previous = quantities.get(order.id) || 0;
        if (item.quantity > order.quantity - previous) throw error('상자에 배정한 수량이 주문의 잔여 수량을 초과합니다.');
        seen.add(order.id);
        destinations.add(order.destinationHash);
        quantities.set(order.id, previous + item.quantity);
      }
      if (seen.size > 1 && (destinations.size !== 1 || destinations.has(null))) {
        throw error('수취인과 전체 배송지가 모두 확인되고 서로 일치할 때만 합포장할 수 있습니다.');
      }
      return { destinationHash: [...destinations][0], items: box.items };
    });
    const revision = db.prepare('INSERT INTO order_packing_revisions (version_before, created_at) VALUES (?, ?)')
      .run(current.version, new Date().toISOString()).lastInsertRowid;
    const remove = db.prepare('UPDATE order_packing_boxes SET removed_revision = ? WHERE id = ?');
    const create = db.prepare('INSERT INTO order_packing_boxes (created_revision, destination_hash) VALUES (?, ?)');
    const add = db.prepare('INSERT INTO order_packing_items (box_id, order_item_id, quantity) VALUES (?, ?, ?)');
    for (const boxId of removeBoxIds) remove.run(revision, boxId);
    for (const plan of plans) {
      const { lastInsertRowid: boxId } = create.run(revision, plan.destinationHash);
      for (const item of plan.items) add.run(boxId, item.orderItemId, item.quantity);
    }
    return getOrderPacking(db);
  });
}

export function registerOrderDispatch(db, { expectedVersion, boxIds, orderItemIds } = {}, onRegistered) {
  if (!validVersion(expectedVersion) || !distinctIds(boxIds) || !distinctIds(orderItemIds)
    || (!boxIds.length && !orderItemIds.length)) throw error('출고 등록할 상자 또는 상품을 선택해 주세요.');
  return transaction(db, () => {
    const current = readPacking(db);
    if (expectedVersion !== current.version) throw error('주문 또는 포장 구성이 변경되었습니다. 다시 조회해 주세요.', 409);
    const state = publicPacking(current);
    const orders = new Map(state.orders.map(order => [order.id, order]));
    const boxes = new Map(state.boxes.map(box => [box.id, box]));
    const selected = boxIds.map(id => {
      const box = boxes.get(id);
      if (!box) throw error('이미 등록했거나 변경한 상자가 있습니다. 다시 조회해 주세요.', 409);
      if (box.needsReview) throw error('주문 상태나 배송지, 수량이 바뀐 상자는 구성을 확인해 주세요.');
      return box;
    });
    for (const id of orderItemIds) {
      const order = orders.get(id);
      if (!order || !order.availableQuantity) throw error('등록할 잔여 수량이 없는 상품이 있습니다. 다시 조회해 주세요.', 409);
      if (!order.destinationReady) throw error('배송지를 확인한 상품만 출고 등록할 수 있습니다.');
      selected.push({ id: null, items: [{ orderItemId: id, quantity: order.availableQuantity }] });
    }
    const now = new Date();
    const registeredAt = now.toISOString();
    const date = new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const day = date.replaceAll('-', '');
    let sequence = db.prepare(`SELECT COALESCE(MAX(CAST(substr(dispatch_number, 10) AS INTEGER)), 0) AS sequence
      FROM order_dispatch_boxes WHERE dispatch_number GLOB ?`).get(`${day}-*`).sequence;
    const revision = db.prepare('INSERT INTO order_packing_revisions (version_before, created_at) VALUES (?, ?)')
      .run(current.version, registeredAt).lastInsertRowid;
    const seal = db.prepare('UPDATE order_packing_boxes SET removed_revision = ? WHERE id = ?');
    const addBox = db.prepare(`INSERT INTO order_dispatch_boxes
      (packing_box_id, registered_at, recipient, contact_phone, contact_neighborhood, shipping_memo, shipping_json, dispatch_number)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const startCompletion = db.prepare('INSERT INTO order_dispatch_completions (dispatch_box_id, tracking_started_at) VALUES (?, ?)');
    const addItem = db.prepare(`INSERT INTO order_dispatch_items
      (dispatch_box_id, order_item_id, quantity, name, sku_barcode, provider, product_order_id, shipment_type)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    let registeredQuantity = 0;
    const dispatchBoxes = [];
    for (const box of selected) {
      const override = current.boxes.get(box.id)?.deliveryOverride;
      const { recipient, contact } = override ? destination(override) : current.orders.get(box.items[0].orderItemId);
      const dispatchNumber = `${day}-${String(++sequence).padStart(3, '0')}`;
      const { lastInsertRowid: dispatchId } = addBox.run(box.id, registeredAt, recipient,
        contact.phone ?? '', contact.neighborhood ?? '', override?.memo ?? null, override ? JSON.stringify(override) : null, dispatchNumber);
      startCompletion.run(dispatchId, registeredAt);
      dispatchBoxes.push({ id: dispatchId, dispatchNumber });
      for (const item of box.items) {
        const order = orders.get(item.orderItemId);
        const name = order.cleanedName || [order.productName, order.optionName].filter(Boolean).join(' · ');
        addItem.run(dispatchId, order.id, item.quantity, name, order.skuBarcode, order.provider, order.productOrderId, order.shipmentType);
        registeredQuantity += item.quantity;
      }
      if (box.id !== null) seal.run(revision, box.id);
    }
    onRegistered?.(dispatchBoxes.map(box => box.id));
    return { date, registeredCount: selected.length, registeredQuantity, dispatchBoxes };
  });
}

export function revertOrderDispatch(db, { boxId, dispatchNumber, ...unexpected } = {}, onTarget) {
  const byId = positiveInteger(boxId) && dispatchNumber === undefined;
  const byNumber = boxId === undefined && typeof dispatchNumber === 'string' && /^\d{8}-\d{3,}$/.test(dispatchNumber);
  if ((!byId && !byNumber) || Object.keys(unexpected).length) throw error('되돌릴 출고 상자 번호 하나를 지정해 주세요.');
  return transaction(db, () => {
    const box = db.prepare(`SELECT id, dispatch_number, packing_box_id, shipping_json, reverted_at FROM order_dispatch_boxes
      WHERE ${byId ? 'id' : 'dispatch_number'} = ?`).get(byId ? boxId : dispatchNumber);
    if (!box) throw error('선택한 출고 상자를 찾을 수 없습니다.', 404);
    const items = db.prepare('SELECT order_item_id, quantity FROM order_dispatch_items WHERE dispatch_box_id = ?').all(box.id);
    onTarget?.({ dispatchBoxIds: [box.id], orderItemIds: items.map(item => item.order_item_id) });
    if (box.reverted_at) throw error('이미 출고 등록을 되돌린 상자입니다.', 409);
    const blocked = dispatchRevertBlockReasons(db, [box.id]).get(box.id);
    if (blocked) throw error(blocked, 409);

    const revertedAt = new Date().toISOString();
    const restoredQuantity = items.reduce((sum, item) => sum + item.quantity, 0);
    const revision = db.prepare('INSERT INTO order_packing_revisions (version_before, created_at) VALUES (?, ?)')
      .run(readPacking(db).version, revertedAt).lastInsertRowid;
    db.prepare('UPDATE order_dispatch_boxes SET reverted_at = ? WHERE id = ?').run(revertedAt, box.id);
    let packingBoxId = null;
    if (box.packing_box_id !== null) {
      // The earlier packing box stays sealed because it identifies this dispatch in history.
      packingBoxId = db.prepare(`INSERT INTO order_packing_boxes (created_revision, destination_hash)
        SELECT ?, destination_hash FROM order_packing_boxes WHERE id = ?`).run(revision, box.packing_box_id).lastInsertRowid;
      db.prepare(`INSERT INTO order_packing_items (box_id, order_item_id, quantity)
        SELECT ?, order_item_id, quantity FROM order_dispatch_items WHERE dispatch_box_id = ?`).run(packingBoxId, box.id);
      if (box.shipping_json) {
        db.prepare('INSERT INTO order_packing_box_delivery_revisions (revision_id, box_id, shipping_json) VALUES (?, ?, ?)')
          .run(revision, packingBoxId, box.shipping_json);
      }
    }
    return { boxId: box.id, dispatchNumber: box.dispatch_number, packingBoxId, restoredQuantity, revertedAt };
  });
}
