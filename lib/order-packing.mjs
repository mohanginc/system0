import { createHash } from 'node:crypto';
import { exchangeReturnHoldSql, transaction } from './database.mjs';
import { dispatchRevertBlockReasons } from './invoices.mjs';
import { confirmDispatchAddress, dispatchAddressReview, reviewDispatchAddresses } from './dispatch-address-review.mjs';
import { editableShipping, shippingContact, shippingDestinationIssue, shippingDetailsFromSource, shippingEditPatch, shippingPhoneIssue } from './shipping-contact.mjs';
import { shipmentType } from './sku.mjs';
import { attachPackingLearning, learningAction, packingFeedback, predictPacking, recordPackingIntake } from './packing-learning.mjs';

const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const compact = value => typeof value === 'string' ? value.normalize('NFC').trim().replace(/\s+/gu, ' ') : '';
const error = (message, status = 400) => Object.assign(new Error(message), { status });
const validVersion = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const distinctIds = ids => Array.isArray(ids) && ids.every(positiveInteger) && new Set(ids).size === ids.length;
const registeredQuantitiesSql = 'SELECT order_item_id, sum(quantity) AS quantity FROM active_dispatch_items GROUP BY order_item_id';
const activePlanSql = 'SELECT id, next_box_number AS nextBoxNumber FROM order_packing_plans WHERE closed_at IS NULL';
const displayNumber = value => typeof value === 'string' && /^[1-9]\d*(?:-[1-9]\d*)*$/.test(value);

export function registeredOrderQuantities(db) {
  return new Map(db.prepare(registeredQuantitiesSql).all().map(row => [row.order_item_id, row.quantity]));
}

function destination(shipping) {
  const recipient = compact(shipping.name), base = compact(shipping.baseAddress), detail = compact(shipping.detailedAddress);
  const parts = [recipient, base, detail, ...['zipCode', 'country', 'state', 'city'].map(field => compact(shipping[field]))];
  const contact = shippingContact(shipping), destinationIssue = shippingDestinationIssue(shipping);
  const phoneIssue = shippingPhoneIssue(contact.phone);
  return { recipient, destinationHash: destinationIssue ? null : digest(parts), destinationIssue, contact, ...(phoneIssue ? { phoneIssue } : {}) };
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
  const items = db.prepare(`SELECT b.id AS box_id, b.destination_hash, b.plan_id, b.display_number, i.order_item_id, i.quantity, d.shipping_json
    FROM order_packing_boxes b JOIN order_packing_items i ON i.box_id = b.id
    LEFT JOIN order_packing_box_delivery_revisions d ON d.revision_id = (
      SELECT revision_id FROM order_packing_box_delivery_revisions WHERE box_id = b.id ORDER BY revision_id DESC LIMIT 1
    )
    WHERE b.removed_revision IS NULL ORDER BY b.id, i.order_item_id`).all();
  const lastRevision = db.prepare('SELECT MAX(id) AS id FROM order_packing_revisions').get().id;
  const plan = db.prepare(activePlanSql).get() || null;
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
      planId: item.plan_id, displayNumber: item.display_number, deliveryOverride: item.shipping_json ? JSON.parse(item.shipping_json) : null, items: [] });
    boxes.get(item.box_id).items.push({ orderItemId: item.order_item_id, quantity: item.quantity });
  }
  const setting = db.prepare("SELECT value FROM app_metadata WHERE key='packing_automatic'").get();
  const automaticPackingEnabled = setting?.value === 'on';
  const version = digest([lastRevision, plan, automaticPackingEnabled,
    rows.map(row => [row.id, row.state, row.quantity, row.review_revision, row.source_hash])]);
  return { orders, boxes, plan, version, automaticPackingEnabled };
}

function allocations(boxes) {
  const quantities = new Map();
  for (const box of boxes) {
    for (const item of box.items) quantities.set(item.orderItemId, (quantities.get(item.orderItemId) || 0) + item.quantity);
  }
  return quantities;
}

function packingRevision(db, version, now, operation, undoTarget = null) {
  return db.prepare(`INSERT INTO order_packing_revisions (version_before, created_at, operation, undo_target)
    VALUES (?, ?, ?, ?)`).run(version, now, operation, undoTarget).lastInsertRowid;
}

function closeEmptyPlan(db, now) {
  db.prepare(`UPDATE order_packing_plans SET closed_at = ? WHERE closed_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM order_packing_boxes b WHERE b.plan_id = order_packing_plans.id AND b.removed_revision IS NULL)`).run(now);
}

function readPlanHistory(db, planId) {
  const boxes = new Map(), inputs = new Map(), outputs = new Map(), origins = new Map(), activeByOrigin = new Map();
  const editedLineage = new Set();
  const rows = db.prepare(`SELECT b.id, b.display_number AS displayNumber, b.destination_hash AS destinationHash,
    b.created_revision AS revision, b.removed_revision AS removed, b.restored_from_box_id AS restored,
    r.operation AS kind, d.shipping_json AS shippingJson, dr.operation = 'delivery' AS deliveryEdited,
    i.order_item_id AS orderItemId, i.quantity
    FROM order_packing_boxes b JOIN order_packing_revisions r ON r.id = b.created_revision
    JOIN order_packing_items i ON i.box_id = b.id
    LEFT JOIN order_packing_box_delivery_revisions d ON d.revision_id = (
      SELECT revision_id FROM order_packing_box_delivery_revisions WHERE box_id = b.id ORDER BY revision_id DESC LIMIT 1
    ) LEFT JOIN order_packing_revisions dr ON dr.id = d.revision_id
    WHERE b.plan_id = ? ORDER BY b.id, i.order_item_id`).all(planId);
  for (const { orderItemId, quantity, ...record } of rows) {
    if (!boxes.has(record.id)) boxes.set(record.id, { ...record, items: [] });
    boxes.get(record.id).items.push({ orderItemId, quantity });
  }
  for (const box of boxes.values()) {
    if (!outputs.has(box.revision)) outputs.set(box.revision, []);
    outputs.get(box.revision).push(box);
    if (box.removed !== null) {
      if (!inputs.has(box.removed)) inputs.set(box.removed, []);
      inputs.get(box.removed).push(box);
    }
    const origin = origins.get(box.restored) || box;
    origins.set(box.id, origin);
    if (box.deliveryEdited || editedLineage.has(box.restored)) editedLineage.add(box.id);
    if (box.removed === null) activeByOrigin.set(origin.id, box);
  }
  const brief = box => {
    const origin = origins.get(box.id);
    const planOperation = { kind: origin.kind, outputNumbers: outputs.get(origin.revision).map(row => row.displayNumber),
      ...(editedLineage.has(box.id) ? { undoBlocked: true } : {}) };
    return { id: box.id, displayNumber: box.displayNumber, items: box.items, hasDeliveryOverride: Boolean(box.shippingJson), planOperation };
  };
  const describe = box => ({ ...brief(box), sourceBoxes: (inputs.get(origins.get(box.id).revision) || []).map(brief) });
  const undo = (id, ready) => {
    const origin = origins.get(id);
    if (!origin || !['split', 'merge'].includes(origin.kind)) return null;
    const sources = inputs.get(origin.revision) || [];
    const active = outputs.get(origin.revision).map(box => activeByOrigin.get(box.id));
    if (!sources.length || active.some(box => !box || editedLineage.has(box.id))) return null;
    // 합포장을 풀면 원래 상자별로 출고 가능 여부를 다시 판정한다.
    // 분리된 상자를 다시 합칠 때는 모든 상자가 정상이어야 한다.
    if (origin.kind === 'split' && active.some(box => !ready.has(box.id))) return null;
    return { revision: origin.revision, kind: origin.kind, sources, active };
  };
  return { boxes, describe, undo };
}

function publicPacking(db, { orders, boxes, plan, version, automaticPackingEnabled }) {
  const quantities = allocations(boxes.values());
  const destinations = new Map();
  const publicOrders = [...orders.values()].map(({ destinationHash, contact, shipping, registeredQuantity, ...order }) => {
    const allocatedQuantity = quantities.get(order.id) || 0;
    const availableQuantity = order.state === 'pending' ? Math.max(0, order.quantity - allocatedQuantity) : 0;
    if (destinationHash && !destinations.has(destinationHash)) destinations.set(destinationHash, destinations.size + 1);
    const addressReview = destinationHash && !order.phoneIssue && availableQuantity > 0
      ? dispatchAddressReview(db, shipping, { orderItemId: order.id }) : null;
    return { ...order, allocatedQuantity, availableQuantity, destinationReady: Boolean(destinationHash),
      ...(addressReview?.status === 'review' ? { addressReview } : {}),
      destinationGroup: destinations.get(destinationHash) ?? null };
  });
  const publicBoxes = [...boxes.values()].map(({ destinationHash, deliveryOverride, planId, displayNumber, ...box }) => {
    const active = box.items.every(({ orderItemId }) => {
      const order = orders.get(orderItemId);
      return order.state === 'pending' && order.quantity >= quantities.get(orderItemId);
    });
    const first = box.items[0], order = orders.get(first.orderItemId);
    const shipping = deliveryOverride ?? order.shipping;
    const separate = box.items.length === 1 && (quantities.get(first.orderItemId) > first.quantity || order.registeredQuantity > 0);
    const delivery = deliveryOverride ? destination(shipping) : order;
    const destinationReady = deliveryOverride ? Boolean(separate && delivery.destinationHash && delivery.contact.phone)
      : Boolean(destinationHash && box.items.every(({ orderItemId }) => orders.get(orderItemId).destinationHash === destinationHash));
    const addressReview = active && destinationReady && !delivery.phoneIssue ? dispatchAddressReview(db, shipping, { boxId: box.id }) : null;
    return { ...box, ...(planId !== null ? { displayNumber } : {}), shipping: editableShipping(shipping), hasDeliveryOverride: Boolean(deliveryOverride), destinationReady,
      ...(addressReview?.status === 'review' ? { addressReview } : {}),
      ...(delivery.destinationIssue ? { destinationIssue: delivery.destinationIssue } : {}),
      ...(delivery.phoneIssue ? { phoneIssue: delivery.phoneIssue } : {}),
      canEditDelivery: separate && active, needsReview: !active || !destinationReady };
  });
  const history = plan ? readPlanHistory(db, plan.id) : null;
  if (history) {
    const ready = new Set(publicBoxes.filter(box => !box.needsReview).map(box => box.id));
    for (const box of publicBoxes.filter(box => box.displayNumber)) {
      Object.assign(box, history.describe(history.boxes.get(box.id)), { canUndo: Boolean(history.undo(box.id, ready)) });
    }
  }
  return attachPackingLearning(db, { version, automaticPackingEnabled,
    plan: plan ? { ...plan, history: [...history.boxes.values()].map(history.describe) } : null, orders: publicOrders, boxes: publicBoxes,
    summary: { boxCount: publicBoxes.length, reviewBoxCount: publicBoxes.filter(box => box.needsReview).length,
      allocatedQuantity: publicOrders.reduce((total, order) => total + order.allocatedQuantity, 0),
      unallocatedQuantity: publicOrders.reduce((total, order) => total + order.availableQuantity, 0) } });
}

export function getOrderPacking(db) {
  return publicPacking(db, readPacking(db));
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
  closeEmptyPlan(db, removedAt);
  return boxes.length;
}

export function reviseBoxDelivery(db, id, { expectedVersion, shipping } = {}) {
  if (!positiveInteger(id)) throw error('수정할 상자를 찾을 수 없습니다.', 404);
  const patch = shippingEditPatch(shipping);
  if (!validVersion(expectedVersion) || !Object.keys(patch).length) throw error('현재 상자와 수정할 배송 정보를 확인해 주세요.');
  return transaction(db, () => {
    const current = readPacking(db);
    if (expectedVersion !== current.version) throw error('주문 또는 포장 구성이 변경되었습니다. 다시 조회해 주세요.', 409);
    const state = publicPacking(db, current), box = state.boxes.find(box => box.id === id);
    if (!box) throw error('수정할 출고 전 상자를 찾을 수 없습니다.', 404);
    if (!box.canEditDelivery) throw error('같은 상품주문을 나눈 출고 전 상자에서 배송 정보를 수정할 수 있습니다.', 409);
    if (Object.entries(patch).every(([key, value]) => value === box.shipping[key])) return state;
    const prior = current.boxes.get(id).deliveryOverride ?? current.orders.get(box.items[0].orderItemId).shipping;
    const { recipient, phone, baseAddress, detailedAddress, postalCode, memo } = { ...box.shipping, ...patch };
    const differentContact = recipient !== box.shipping.recipient || phone !== box.shipping.phone;
    const address = { ...prior, name: recipient, baseAddress, detailedAddress, zipCode: postalCode, memo,
      ...(differentContact ? { tel1: phone, tel2: '' } : {}) };
    const { destinationIssue, phoneIssue } = destination(address);
    if (destinationIssue || phoneIssue) throw error(destinationIssue || phoneIssue);
    const revision = packingRevision(db, current.version, new Date().toISOString(), 'delivery');
    db.prepare('INSERT INTO order_packing_box_delivery_revisions (revision_id, box_id, shipping_json) VALUES (?, ?, ?)')
      .run(revision, id, JSON.stringify(address));
    return getOrderPacking(db);
  });
}

function newPlanNumber(db, planId) {
  const { number } = db.prepare(`UPDATE order_packing_plans SET next_box_number = next_box_number + 1
    WHERE id = ? RETURNING next_box_number - 1 AS number`).get(planId);
  return String(number);
}

function insertPlanBox(db, revision, planId, number, box, version, now) {
  const id = db.prepare(`INSERT INTO order_packing_boxes (created_revision, destination_hash, plan_id, display_number, restored_from_box_id)
    VALUES (?, ?, ?, ?, ?)`).run(revision, box.destinationHash, planId, number, box.restoredFromBoxId ?? null).lastInsertRowid;
  const add = db.prepare('INSERT INTO order_packing_items (box_id, order_item_id, quantity) VALUES (?, ?, ?)');
  for (const item of box.items) add.run(id, item.orderItemId, item.quantity);
  if (box.deliveryOverride) {
    const snapshot = packingRevision(db, version, now, 'delivery_snapshot');
    db.prepare('INSERT INTO order_packing_box_delivery_revisions (revision_id, box_id, shipping_json) VALUES (?, ?, ?)')
      .run(snapshot, id, JSON.stringify(box.deliveryOverride));
  }
  return id;
}

function validatePlanOperation(operation) {
  if (!operation || typeof operation !== 'object') throw error('포장 작업을 확인해 주세요.');
  const { kind, box, boxes, quantities, boxIds = [], orderItemIds = [] } = operation;
  const fields = { seed: ['orderItemIds', 'boxIds'], split: ['box', 'quantities'], merge: ['boxes'], undo: ['box'] };
  const allowed = Object.hasOwn(fields, kind) && fields[kind];
  if (!allowed || Object.keys(operation).some(key => key !== 'kind' && !allowed.includes(key))) {
    throw error('포장 작업을 확인해 주세요.');
  }
  if (kind === 'seed' && distinctIds(orderItemIds) && distinctIds(boxIds) && orderItemIds.length + boxIds.length > 0) return;
  if (kind === 'split' && displayNumber(box) && Array.isArray(quantities) && quantities.length >= 2
    && quantities.every(positiveInteger)) return;
  if (kind === 'merge' && Array.isArray(boxes) && boxes.length >= 2 && boxes.every(displayNumber) && new Set(boxes).size === boxes.length) return;
  if (kind === 'undo' && displayNumber(box)) return;
  throw error('포장 작업에 사용할 상자와 상품 수량을 확인해 주세요.');
}

function revisePlanPacking(db, expectedVersion, planOps, onTargets, touched) {
  if (!validVersion(expectedVersion) || !Array.isArray(planOps) || !planOps.length || planOps.length > 100) {
    throw error('현재 포장 계획과 수정할 상자를 확인해 주세요.');
  }
  for (const operation of planOps) validatePlanOperation(operation);
  return transaction(db, () => {
    let current = readPacking(db);
    const orderItemIds = new Set();
    const scopeItems = boxes => { for (const { items } of boxes) for (const item of items) orderItemIds.add(item.orderItemId); };
    for (const operation of planOps) {
      for (const id of operation.orderItemIds || []) if (current.orders.has(id)) orderItemIds.add(id);
      scopeItems([...current.boxes.values()].filter(box => (operation.boxIds || []).includes(box.id)
        || box.planId === current.plan?.id && (operation.box === box.displayNumber || (operation.boxes || []).includes(box.displayNumber))));
    }
    onTargets?.({ orderItemIds: [...orderItemIds] });
    if (expectedVersion !== current.version) throw error('주문 또는 포장 계획이 변경되었습니다. 다시 조회해 주세요.', 409);
    const now = new Date().toISOString(), operations = [];
    const remove = db.prepare('UPDATE order_packing_boxes SET removed_revision = ? WHERE id = ?');
    for (const operation of planOps) {
      let planId = current.plan?.id, inputs = [], outputs = [], undoTarget = null;
      const state = publicPacking(db, current), ready = new Set(state.boxes.filter(box => !box.needsReview).map(box => box.id));
      const { kind } = operation;
      const target = label => {
        const box = [...current.boxes.values()].find(row => row.planId === planId && row.displayNumber === label);
        if (!box) throw error('포장 작업에서 현재 상자를 찾을 수 없습니다. 다시 조회해 주세요.', 409);
        return box;
      };
      if (kind === 'seed') {
        const { boxIds = [], orderItemIds: selected = [] } = operation;
        inputs = boxIds.map(id => current.boxes.get(id));
        if (inputs.some(box => !box || box.planId !== null || !ready.has(box.id))) {
          throw error('기존 상자의 구성이나 배송지를 확인한 뒤 포장 작업에 넣어 주세요.', 409);
        }
        const available = new Map(state.orders.map(order => [order.id, order]));
        outputs = [...inputs.map(box => ({ ...box, restoredFromBoxId: box.id })), ...selected.map(id => {
          const order = available.get(id);
          if (!order?.availableQuantity || !order.destinationReady) throw error('포장 가능한 잔여 수량과 배송지를 확인해 주세요.', 409);
          return { destinationHash: current.orders.get(id).destinationHash, items: [{ orderItemId: id, quantity: order.availableQuantity }] };
        })];
        planId ??= db.prepare('INSERT INTO order_packing_plans (created_at) VALUES (?)').run(now).lastInsertRowid;
      } else if (kind === 'split') {
        const box = target(operation.box);
        inputs = [box];
        if (!ready.has(box.id) || box.items.length !== 1 || operation.quantities.reduce((sum, quantity) => sum + quantity, 0) !== box.items[0].quantity) {
          throw error('상품 한 종류가 든 상자에서 전체 수량을 맞춰 나눠 주세요.');
        }
        outputs = operation.quantities.map((quantity, index) => ({ destinationHash: box.destinationHash, deliveryOverride: box.deliveryOverride,
          displayNumber: `${box.displayNumber}-${index + 1}`, items: [{ orderItemId: box.items[0].orderItemId, quantity }] }));
      } else if (kind === 'merge') {
        inputs = operation.boxes.map(target);
        const destinationHash = inputs[0].destinationHash;
        if (!destinationHash || inputs.some(box => !ready.has(box.id) || box.deliveryOverride || box.destinationHash !== destinationHash)) {
          throw error('수취인과 전체 배송지가 같은 상자만 합포장할 수 있습니다. 배송지를 따로 지정한 상자는 합칠 수 없습니다.');
        }
        const items = [...allocations(inputs)].map(([orderItemId, quantity]) => ({ orderItemId, quantity }));
        outputs = [{ destinationHash, items }];
      } else {
        const box = target(operation.box);
        const undo = readPlanHistory(db, planId).undo(box.id, ready);
        if (!undo) throw error('후속 변경이나 출고 등록이 있는 포장 작업은 되돌릴 수 없습니다.', 409);
        undoTarget = undo.revision;
        inputs = undo.active;
        outputs = undo.sources.map(row => ({ ...row, restoredFromBoxId: row.id,
          deliveryOverride: row.shippingJson ? JSON.parse(row.shippingJson) : null }));
      }
      scopeItems([...inputs, ...outputs]);
      if (kind !== 'seed') {
        for (const box of inputs) for (const item of box.items) touched.add(item.orderItemId);
      }
      onTargets?.({ orderItemIds: [...orderItemIds] });
      const revision = packingRevision(db, current.version, now, kind, undoTarget);
      for (const box of inputs) remove.run(revision, box.id);
      const outputNumbers = outputs.map(box => {
        const number = kind === 'seed' || kind === 'merge' ? newPlanNumber(db, planId) : box.displayNumber;
        insertPlanBox(db, revision, planId, number, box, current.version, now);
        return number;
      });
      operations.push({ kind, inputNumbers: inputs.flatMap(box => box.displayNumber ? [box.displayNumber] : []), outputNumbers });
      current = readPacking(db);
    }
    onTargets?.({ orderItemIds: [...orderItemIds], details: { packingPlanId: current.plan.id, operations } });
    return publicPacking(db, current);
  });
}

function savePacking(db, { expectedVersion, removeBoxIds, boxes, planOps }, onTargets, touched, origin = null) {
  if (planOps !== undefined) {
    if (removeBoxIds !== undefined || boxes !== undefined) throw error('포장 작업과 기존 상자 수정은 따로 저장해 주세요.');
    return revisePlanPacking(db, expectedVersion, planOps, onTargets, touched);
  }
  if (!validVersion(expectedVersion) || !distinctIds(removeBoxIds) || !Array.isArray(boxes) || (!removeBoxIds.length && !boxes.length)) {
    throw error('현재 포장 계획과 수정할 상자를 확인해 주세요.');
  }
  return transaction(db, () => {
    const current = readPacking(db);
    if (expectedVersion !== current.version || removeBoxIds.some(boxId => !current.boxes.has(boxId))) {
      throw error('주문 또는 포장 계획이 변경되었습니다. 다시 조회해 주세요.', 409);
    }
    const planned = removeBoxIds.filter(boxId => current.boxes.get(boxId).planId !== null);
    if (planned.length) {
      const history = readPlanHistory(db, current.plan.id);
      // An imported box has no split/merge operation to undo. Keep derived
      // boxes on the existing guarded plan-undo path.
      if (planned.some(id => history.describe(history.boxes.get(id)).planOperation.kind !== 'seed')) {
        throw error('포장계획의 분리·합포장 작업을 먼저 되돌려 주세요.', 409);
      }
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
    const revision = packingRevision(db, current.version, new Date().toISOString(), origin);
    const remove = db.prepare('UPDATE order_packing_boxes SET removed_revision = ? WHERE id = ?');
    const create = db.prepare('INSERT INTO order_packing_boxes (created_revision, destination_hash) VALUES (?, ?)');
    const add = db.prepare('INSERT INTO order_packing_items (box_id, order_item_id, quantity) VALUES (?, ?, ?)');
    for (const boxId of removeBoxIds) remove.run(revision, boxId);
    if (planned.length) closeEmptyPlan(db, new Date().toISOString());
    for (const plan of plans) {
      const { lastInsertRowid: boxId } = create.run(revision, plan.destinationHash);
      for (const item of plan.items) add.run(boxId, item.orderItemId, item.quantity);
    }
    return getOrderPacking(db);
  });
}

export function reviseOrderPacking(db, input = {}, onTargets) {
  return transaction(db, () => {
    const before = readPacking(db);
    if (Object.hasOwn(input, 'automaticPackingEnabled')) {
      const enabled = input.automaticPackingEnabled;
      if (typeof enabled !== 'boolean' || Object.keys(input).some(key => !['expectedVersion', 'automaticPackingEnabled'].includes(key))) {
        throw error('자동 포장 설정은 다른 포장 작업과 따로 저장해 주세요.');
      }
      if (input.expectedVersion !== before.version) throw error('포장 설정이나 주문이 변경되었습니다. 다시 조회해 주세요.', 409);
      onTargets?.({ details: { automaticPackingEnabled: enabled } });
      if (enabled === before.automaticPackingEnabled) return publicPacking(db, before);
      db.prepare(`INSERT INTO app_metadata(key, value) VALUES ('packing_automatic', ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(enabled ? 'on' : 'off');
      packingRevision(db, before.version, new Date().toISOString(), enabled ? 'automatic_on' : 'automatic_off');
      return getOrderPacking(db);
    }
    let origin = null;
    if (input.learningAction !== undefined) {
      if (Object.keys(input).some(key => !['expectedVersion', 'learningAction'].includes(key))) {
        throw error('학습 작업과 포장 수정은 따로 저장해 주세요.');
      }
      if (input.expectedVersion !== before.version) throw error('포장 구성이 변경되었습니다. 다시 조회해 주세요.', 409);
      if (input.learningAction?.kind === 'release') {
        const action = input.learningAction;
        const entry = publicPacking(db, before).learning?.find(row => row.canRelease && row.orderItemIds.includes(action.orderItemId));
        if (!entry || Object.keys(action).length !== 2) throw error('포장을 풀 수 없습니다. 주문과 상자를 다시 확인해 주세요.', 409);
        onTargets?.({ orderItemIds: entry.orderItemIds, details: { packingLearning: 'release' } });
        const now = new Date().toISOString();
        for (const id of entry.orderItemIds) releasePackingForOrder(db, id, now);
        packingFeedback(db, getOrderPacking(db), entry.orderItemIds);
        return getOrderPacking(db);
      }
      const boxes = learningAction(db, before, input.learningAction, onTargets);
      if (!boxes) {
        packingRevision(db, before.version, new Date().toISOString(), 'learning');
        return getOrderPacking(db);
      }
      input = { expectedVersion: before.version, removeBoxIds: [], boxes };
      origin = 'recommended';
    }
    const touched = new Set();
    const state = savePacking(db, input, onTargets, touched, origin);
    if (!input.planOps) {
      const boxes = [...input.removeBoxIds.map(id => before.boxes.get(id)), ...input.boxes];
      for (const box of boxes) for (const item of box.items) touched.add(item.orderItemId);
    }
    packingFeedback(db, state, [...touched]);
    return getOrderPacking(db);
  });
}

export function packCollectedOrders(db, newIds, confirmation) {
  if (!newIds.length) return {};
  try {
    return transaction(db, () => {
      const state = readPacking(db);
      if (!state.automaticPackingEnabled) {
        recordPackingIntake(db, newIds, 'disabled');
        return {};
      }
      const failed = new Set(confirmation?.failures.map(row => row.productOrderId));
      const eligible = newIds.filter(id => !failed.has(state.orders.get(id)?.productOrderId));
      const assessed = predictPacking(db, eligible, state);
      recordPackingIntake(db, newIds, 'skipped', assessed);
      const decisions = [...assessed.values()].filter(Boolean);
      if (!decisions.length) return {};
      const automatic = decisions.filter(row => row.status === 'auto');
      if (automatic.length) {
        savePacking(db, { expectedVersion: state.version, removeBoxIds: [], boxes: automatic.flatMap(row => row.boxes) },
          undefined, undefined, 'automatic');
      }
      return { autoPacking: { automatic: automatic.length, suggested: decisions.length - automatic.length } };
    });
  } catch {
    // Intake was already committed. Never retry or lose orders due to a failed prediction.
    try { transaction(db, () => recordPackingIntake(db, newIds, 'failed')); }
    catch { /* The same storage failure can prevent recording the failure. */ }
    return { autoPacking: { automatic: 0, suggested: 0, failed: true } };
  }
}

export function dispatchSelectionIds(db, input) {
  const { selected } = dispatchSelection(db, input);
  return [...new Set(selected.flatMap(box => box.items.map(item => item.orderItemId)))];
}

function dispatchSelection(db, { expectedVersion, boxIds, orderItemIds } = {}) {
  if (!validVersion(expectedVersion) || !distinctIds(boxIds) || !distinctIds(orderItemIds)
    || (!boxIds.length && !orderItemIds.length)) throw error('출고 등록할 상자 또는 상품을 선택해 주세요.');
  const current = readPacking(db);
  if (expectedVersion !== current.version) throw error('주문 또는 포장 구성이 변경되었습니다. 다시 조회해 주세요.', 409);
  const state = publicPacking(db, current);
  const orders = new Map(state.orders.map(order => [order.id, order]));
  const boxes = new Map(state.boxes.map(box => [box.id, box]));
  const selected = boxIds.map(id => {
    const box = boxes.get(id);
    if (!box) throw error('이미 등록했거나 변경한 상자가 있습니다. 다시 조회해 주세요.', 409);
    if (box.needsReview) throw error('주문 상태나 배송지, 수량이 바뀐 상자는 구성을 확인해 주세요.');
    if (box.phoneIssue) throw error(box.phoneIssue);
    return box;
  });
  for (const id of orderItemIds) {
    const order = orders.get(id);
    if (!order || !order.availableQuantity) throw error('등록할 잔여 수량이 없는 상품이 있습니다. 다시 조회해 주세요.', 409);
    if (!order.destinationReady) throw error('배송지를 확인한 상품만 출고 등록할 수 있습니다.');
    if (order.phoneIssue) throw error(order.phoneIssue);
    selected.push({ id: null, items: [{ orderItemId: id, quantity: order.availableQuantity }], addressReview: order.addressReview });
  }
  return { current, orders, selected };
}

const dispatchAddress = (packing, box) => packing.boxes.get(box.id)?.deliveryOverride ?? packing.orders.get(box.items[0].orderItemId).shipping;
const dispatchAddressTarget = box => box.id === null ? { orderItemId: box.items[0].orderItemId } : { boxId: box.id };

export async function checkDispatchSelectionAddresses(db, input, client, model) {
  const { current, selected } = dispatchSelection(db, input);
  if (client) {
    const addresses = selected.flatMap(box => {
      const address = dispatchAddress(current, box);
      return dispatchAddressReview(db, address, dispatchAddressTarget(box))?.status === 'confirmed' ? [] : [address];
    });
    // reviewDispatchAddresses builds the approved address-only payload.
    await reviewDispatchAddresses(db, addresses, client, model);
  }
  if (readPacking(db).version !== current.version) throw error('주소를 확인하는 동안 주문이나 포장 구성이 변경되었습니다. 다시 조회해 주세요.', 409);
  return { orderItemIds: [...new Set(selected.flatMap(box => box.items.map(item => item.orderItemId)))] };
}

export function confirmDispatchSelectionAddress(db, { expectedVersion, boxId, orderItemId, addressKey } = {}, onConfirmed) {
  if ((boxId === undefined) === (orderItemId === undefined) || !validVersion(addressKey)) {
    throw error('확인할 상품주문 또는 상자 하나와 배송지를 지정해 주세요.');
  }
  const input = { expectedVersion, boxIds: boxId === undefined ? [] : [boxId], orderItemIds: orderItemId === undefined ? [] : [orderItemId] };
  return transaction(db, () => {
    const { current, selected: [box] } = dispatchSelection(db, input);
    confirmDispatchAddress(db, dispatchAddress(current, box), dispatchAddressTarget(box), addressKey);
    onConfirmed?.({ orderItemIds: box.items.map(item => item.orderItemId) });
    return getOrderPacking(db);
  });
}

export function registerOrderDispatch(db, input, onRegistered) {
  return transaction(db, () => {
    const { current, orders, selected } = dispatchSelection(db, input);
    const addressReviews = selected.filter(box => box.addressReview).map(box => ({
      ...dispatchAddressTarget(box), ...box.addressReview, orderItemIds: box.items.map(item => item.orderItemId),
    }));
    if (addressReviews.length) {
      throw Object.assign(error('배송지 확인이 필요한 주문이 있습니다. 확인하거나 수정한 뒤 다시 출고 등록해 주세요.', 409),
        { code: 'dispatch_address_review_required', addressReviews });
    }
    const now = new Date();
    const registeredAt = now.toISOString();
    const date = new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const day = date.replaceAll('-', '');
    let sequence = db.prepare(`SELECT COALESCE(MAX(CAST(substr(dispatch_number, 10) AS INTEGER)), 0) AS sequence
      FROM order_dispatch_boxes WHERE dispatch_number GLOB ?`).get(`${day}-*`).sequence;
    const revision = packingRevision(db, current.version, registeredAt, 'dispatch');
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
      dispatchBoxes.push({ id: dispatchId, dispatchNumber, packingBoxId: box.id, displayNumber: box.displayNumber ?? null });
      for (const item of box.items) {
        const order = orders.get(item.orderItemId);
        const name = order.cleanedName || [order.productName, order.optionName].filter(Boolean).join(' · ');
        addItem.run(dispatchId, order.id, item.quantity, name, order.skuBarcode, order.provider, order.productOrderId, order.shipmentType);
        registeredQuantity += item.quantity;
      }
      if (box.id !== null) seal.run(revision, box.id);
    }
    closeEmptyPlan(db, registeredAt);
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
    // 쿠팡 일부 취소·배송지 변경 시 예전 상자 구성을 복원하면 취소 상품이나 과거 배송지까지 되살아난다.
    const repack = db.prepare(`SELECT 1 FROM order_dispatch_cancellations
      WHERE dispatch_box_id=? AND reason LIKE '쿠팡 수집 · %'`).get(box.id);
    const restoredQuantity = repack ? db.prepare(`SELECT COALESCE(sum(min(d.quantity, o.quantity)),0) AS total
      FROM order_dispatch_items d JOIN order_intake_items o ON o.id=d.order_item_id
      WHERE d.dispatch_box_id=? AND o.state='pending' AND o.manual_canceled=0 AND o.is_deleted=0`).get(box.id).total
      : items.reduce((sum, item) => sum + item.quantity, 0);
    const current = readPacking(db);
    const revision = packingRevision(db, current.version, revertedAt, 'dispatch_revert');
    db.prepare('UPDATE order_dispatch_boxes SET reverted_at = ? WHERE id = ?').run(revertedAt, box.id);
    let packingBoxId = null, displayNumber;
    if (repack) {
      db.prepare(`UPDATE order_intake_items SET dispatch_hold=1,review_revision=review_revision+1
        WHERE provider='coupang' AND shipping_override_json IS NOT NULL AND state='pending'
          AND id IN (SELECT order_item_id FROM order_dispatch_cancellations WHERE dispatch_box_id=?
            AND reason LIKE '쿠팡 수집 · 출고 등록 후 %')`).run(box.id);
    }
    if (box.packing_box_id !== null && !repack) {
      // The earlier packing box stays sealed because it identifies this dispatch in history.
      const prior = db.prepare(`SELECT plan_id, display_number, destination_hash FROM order_packing_boxes WHERE id = ?`).get(box.packing_box_id);
      if (prior.plan_id !== null) {
        const planId = current.plan?.id ?? prior.plan_id;
        if (!current.plan) db.prepare('UPDATE order_packing_plans SET closed_at = NULL WHERE id = ?').run(planId);
        displayNumber = planId === prior.plan_id ? prior.display_number : newPlanNumber(db, planId);
        packingBoxId = insertPlanBox(db, revision, planId, displayNumber, {
          restoredFromBoxId: box.packing_box_id, destinationHash: prior.destination_hash,
          deliveryOverride: box.shipping_json ? JSON.parse(box.shipping_json) : null,
          items: items.map(item => ({ orderItemId: item.order_item_id, quantity: item.quantity })),
        }, current.version, revertedAt);
      } else {
        packingBoxId = db.prepare('INSERT INTO order_packing_boxes (created_revision, destination_hash, restored_from_box_id) VALUES (?, ?, ?)')
          .run(revision, prior.destination_hash, box.packing_box_id).lastInsertRowid;
        db.prepare(`INSERT INTO order_packing_items (box_id, order_item_id, quantity)
          SELECT ?, order_item_id, quantity FROM order_dispatch_items WHERE dispatch_box_id = ?`).run(packingBoxId, box.id);
        if (box.shipping_json) {
          db.prepare('INSERT INTO order_packing_box_delivery_revisions (revision_id, box_id, shipping_json) VALUES (?, ?, ?)')
            .run(revision, packingBoxId, box.shipping_json);
        }
      }
    }
    return { boxId: box.id, dispatchNumber: box.dispatch_number, packingBoxId, restoredQuantity, revertedAt,
      ...(displayNumber ? { displayNumber } : {}) };
  });
}
