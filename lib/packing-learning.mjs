import { createHash } from 'node:crypto';
import { transaction } from './database.mjs';
import { dispatchBoxTracking } from './invoices.mjs';
import { packingInvoiceHistory } from './packing-invoice-history.mjs';
import { shippingContact, shippingDetailsFromSource, shippingDestinationIssue, shippingPhoneIssue } from './shipping-contact.mjs';

const clean = value => String(value ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const day = at => new Date(Date.parse(at) + 9 * 3600000).toISOString().slice(0, 10);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const product = row => [clean(row.productName), clean(row.optionName), row.quantity];
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const sorted = layout => layout.sort((a, b) => compare(a.join(','), b.join(',')));
const refused = () => Object.assign(new Error('포장 조건이나 학습 대상이 변경되었습니다. 다시 조회해 주세요.'), { status: 409 });

// A layout is a multiset of quantity vectors. Coordinates follow the original
// products in canonical order, so box numbers and collection order have no weight.
function describe(rows) {
  for (const row of rows) {
    const order = JSON.parse(row.order_json);
    const source = JSON.parse(row.source_json || '{}'), first = JSON.parse(row.first_json || '{}');
    const raw = first.content?.productOrder ?? first.productOrder ?? first.columns ?? first;
    const current = source.content?.productOrder ?? source.productOrder ?? source.columns ?? source;
    const shipping = shippingDetailsFromSource(source), phone = shippingContact(shipping).phone;
    if (!row.order_id || row.is_deleted || row.manual_canceled || row.dispatch_hold || row.shipping_override_json
      || row.exchange_id || row.quantity <= 0 || !['pending', 'closed'].includes(row.state)
      || /^(return|cancel|exchange)/.test(row.code || '') || order.claimStatus || order.naverAddressRefreshPending
      || shippingDestinationIssue(shipping) || shippingPhoneIssue(phone)
      || Number(raw.initialQuantity ?? raw.remainQuantity ?? raw.quantity ?? row.quantity) !== row.quantity
      || raw.productClass && current.productClass && raw.productClass !== current.productClass) return;
    row.productName = raw.productName || row.product_name;
    row.optionName = raw.productOption ?? raw.optionName ?? row.option_name;
    if (!clean(row.productName) || !same(product(row), [clean(row.product_name), clean(row.option_name), row.quantity])) return;
    row.role = clean(raw.productClass || current.productClass);
    row.productId = clean(order.externalProductId || raw.productId);
    row.shippingGroup = clean(order.shippingGroupId || raw.packageNumber);
    row.contact = hash([shipping.name, shipping.baseAddress, shipping.detailedAddress, shipping.zipCode, shipping.country,
      shipping.state, shipping.city, phone.replace(/\D/g, ''), shipping.memo].map(clean));
    row.identity = [...product(row), row.role, row.productId, clean(order.externalOptionId || raw.itemNo)];
    row.key = JSON.stringify(row.identity);
  }
  rows.sort((a, b) => compare(a.key, b.key) || a.id - b.id);
  const [a, b] = rows;
  if (!rows.every(row => row.contact === a.contact)) return;
  const bundles = Map.groupBy(rows, row => row.shippingGroup);
  const mixed = bundles.size > 1;
  if (mixed && bundles.has('')) return;
  const simple = !mixed && a.provider === 'naver' && rows.length === 2 && a.quantity === 1 && b.quantity === 1
    && a.shippingGroup && a.productId && a.productId === b.productId
    && rows.some(row => row.role === '조합형옵션상품') && rows.some(row => row.role === '추가구성상품');
  const scope = [a.provider, a.store];
  const ids = rows.map(row => row.id);
  const features = rows.map(row => row.identity);
  // Bundle numbers change with each order. Match the products in each bundle,
  // but keep the actual numbers in the fingerprint for changes to this order.
  const exact = mixed
    ? hash([scope, 'bundles', [...bundles.values()].map(items => hash(items.map(row => row.identity))).sort()])
    : hash([scope, features]);
  const shipping = mixed ? rows.map(row => row.shippingGroup) : a.shippingGroup;
  return { rows, ids, firstId: Math.min(...ids), exact, mixed,
    fingerprint: hash([scope, a.order_id, ids, features, shipping, a.contact]),
    names: mixed ? exact : hash([scope, rows.map(row => clean(row.productName)).sort()]),
    legacy: hash([scope, rows.map(product)]),
    accessory: simple ? hash([scope, clean(rows.find(row => row.role === '추가구성상품').productName)]) : null,
    baseline: sorted(rows.map((row, i) => rows.map((_, j) => i === j ? row.quantity : 0))) };
}

// Include every sibling, even a held, canceled, already shipped or earlier row.
// A partial order must never become a new, smaller training example.
function groups(db, ids) {
  const rows = db.prepare(`WITH selected AS (
      SELECT provider,store,order_id FROM order_intake_items
      ${ids ? 'WHERE (provider,store,order_id) IN (SELECT provider,store,order_id FROM order_intake_items WHERE id IN (SELECT value FROM json_each(?)))' : ''}
      GROUP BY provider,store,order_id HAVING count(*) > 1 OR max(quantity) > 1
    )
    SELECT o.id,o.provider,o.store,o.order_id,o.product_name,o.option_name,o.quantity,o.state,o.order_json,
      o.is_deleted,o.manual_canceled,o.dispatch_hold,o.shipping_override_json,e.id AS exchange_id,h.code,
      (SELECT source_json FROM order_intake_snapshots WHERE item_id=o.id ORDER BY id LIMIT 1) AS first_json,
      (SELECT source_json FROM order_intake_snapshots WHERE item_id=o.id ORDER BY id DESC LIMIT 1) AS source_json
    FROM selected JOIN order_intake_items o USING(provider,store,order_id)
    LEFT JOIN order_exchanges e ON e.order_item_id=o.id
    LEFT JOIN order_channel_status_current c ON c.order_item_id=o.id
    LEFT JOIN order_channel_status_history h ON h.id=c.history_id
    WHERE o.provider IN ('naver','coupang') ORDER BY o.id`).all(...(ids ? [JSON.stringify(ids)] : []));
  return [...Map.groupBy(rows, row => JSON.stringify([row.provider, row.store, row.order_id])).values()].map(describe).filter(Boolean);
}

function layoutFor(group, boxes) {
  const layout = [];
  for (const box of boxes) {
    if (!box.items.some(item => group.ids.includes(item.orderItemId))) continue;
    if (box.hasDeliveryOverride || box.deliveryOverride || box.needsReview ||
      box.items.some(item => !group.ids.includes(item.orderItemId))) return;
    layout.push(group.ids.map(id => box.items.find(item => item.orderItemId === id)?.quantity || 0));
  }
  if (!layout.length) return group.baseline;
  if (group.rows.some((row, i) => row.quantity !== layout.reduce((sum, vector) => sum + vector[i], 0))) return;
  return sorted(layout);
}

function boxesFor(group, layout) {
  return layout.map(vector => ({ items: vector.flatMap((quantity, i) => quantity ? [{ orderItemId: group.ids[i], quantity }] : []) }));
}

function decision(db, group) {
  const row = db.prepare('SELECT * FROM packing_learning_cases WHERE first_item_id=?').get(group.firstId);
  if (!row) return null;
  return { ...row, valid: row.input_hash === group.fingerprint,
    prediction: JSON.parse(row.prediction_json), feedback: JSON.parse(row.feedback_json) };
}

// An exclusion belongs to one saved layout. Replacing or withdrawing the
// correction must not carry the old exclusion into a different layout.
function saveDecision(db, group, { prediction = null, feedback = null }) {
  db.prepare(`INSERT INTO packing_learning_cases(first_item_id,input_hash,item_ids,prediction_json,feedback_json,excluded,updated_at)
    VALUES (?,?,?,?,?,0,?) ON CONFLICT(first_item_id) DO UPDATE SET
    input_hash=excluded.input_hash,item_ids=excluded.item_ids,prediction_json=excluded.prediction_json,
    feedback_json=excluded.feedback_json,excluded=0,updated_at=excluded.updated_at`)
    .run(group.firstId, group.fingerprint, JSON.stringify(group.ids), JSON.stringify(prediction),
      JSON.stringify(feedback), new Date().toISOString());
}

function feedbackState(feedback, excluded, layout) {
  if (!feedback || !same(feedback, layout)) return 'none';
  return excluded ? 'excluded' : 'applied';
}

// Replay confirmed history and live staff corrections once per order. Re-reading
// the current source of truth retracts canceled, reverted and replaced labels.
function examples(db, openBoxes) {
  const all = groups(db), records = [], blocked = new Set();
  if (!all.length) return { records, blocked };
  const byItem = new Map(all.flatMap(group => group.ids.map(id => [id, group])));
  const shipped = new Map(), boxes = new Map();
  for (const row of db.prepare(`SELECT i.order_item_id AS id, i.quantity, b.id AS boxId, b.shipping_json, b.registered_at,
      x.dispatch_state, x.unverified
    FROM active_dispatch_items i JOIN active_dispatch_boxes b ON b.id=i.dispatch_box_id
    LEFT JOIN order_dispatch_cancellations x ON x.dispatch_box_id=b.id AND x.order_item_id=i.order_item_id
    WHERE b.id IN (SELECT dispatch_box_id FROM active_dispatch_items WHERE order_item_id IN (SELECT value FROM json_each(?)))`)
    .all(JSON.stringify([...byItem.keys()]))) {
    if (!boxes.has(row.boxId)) boxes.set(row.boxId, { ...row, items: [] });
    const box = boxes.get(row.boxId);
    box.invalid ||= row.shipping_json || row.unverified || (row.dispatch_state && row.dispatch_state !== 'ready');
    box.items.push({ orderItemId: row.id, quantity: row.quantity });
    const group = byItem.get(row.id);
    if (!group) continue;
    if (!shipped.has(group)) shipped.set(group, new Set());
    shipped.get(group).add(box);
  }
  const tracking = dispatchBoxTracking(db, [...new Set([...shipped.values()].flatMap(set => [...set].map(box => box.boxId)))]);
  for (const group of all) {
    const saved = decision(db, group);
    if (saved && (saved.excluded || !saved.valid)) continue;
    const dispatched = [...(shipped.get(group) || [])];
    if (dispatched.some(box => box.invalid)) continue;
    const layout = layoutFor(group, dispatched.length ? dispatched : openBoxes);
    if (!layout) continue;
    const manual = saved?.feedback && same(saved.feedback, layout);
    const auto = saved?.prediction?.status === 'auto' && !manual;
    if (auto || (saved?.feedback && !manual)) continue;
    const labels = dispatched.map(box => tracking.get(box.boxId));
    const verified = dispatched.length > 0 && labels.every(label => label?.number && !label.needsReview)
      && new Set(labels.map(label => label.number)).size === dispatched.length;
    if (!verified && !manual) {
      if (dispatched.length) blocked.add(group.names);
      continue;
    }
    if (!verified && group.rows.some(row => row.state !== 'pending')) continue;
    const at = verified ? dispatched.map(box => box.registered_at).sort().at(-1) : saved.updated_at;
    if (!Number.isFinite(Date.parse(at))) continue;
    if (layout.length > 1) blocked.add(group.names);
    records.push({ group, layout, at, verified, rejected: manual ? saved.prediction?.layout : null });
  }
  return { records: records.sort((a, b) => compare(a.at, b.at)), blocked };
}

// Structured perceptron over complete layouts. The exact component is replayed
// from the latest correction for each order. Shared features only change overnight.
function fitExact(group, samples) {
  const scores = new Map([[JSON.stringify(group.baseline), 0]]);
  const best = () => [...scores].reduce((winner, entry) => entry[1] > winner[1] ? entry : winner)[0];
  for (const { layout, rejected } of samples) {
    const target = JSON.stringify(layout), prior = rejected && !same(layout, rejected) ? JSON.stringify(rejected) : best();
    if (prior === target) continue;
    scores.set(target, (scores.get(target) || 0) + 1);
    scores.set(prior, (scores.get(prior) || 0) - 1);
  }
  return JSON.parse(best());
}

function fitShared(samples) {
  const weights = {};
  for (const { group: { accessory }, layout } of samples) {
    const weight = weights[accessory] || 0, merged = layout.length === 1;
    if ((weight > 0) !== merged) weights[accessory] = weight + (merged ? 1 : -1);
  }
  return weights;
}

function currentModel(db) {
  const row = db.prepare('SELECT weights_json FROM packing_learning_models WHERE promoted=1 ORDER BY day DESC LIMIT 1').get();
  return row ? JSON.parse(row.weights_json) : {};
}

function rebuild(db, date, records) {
  const samples = records.filter(r => r.verified && r.group.accessory && day(r.at) < date);
  const dates = [...new Set(samples.map(r => day(r.at)))].sort();
  const cutoff = dates[Math.floor(dates.length * 0.8)];
  const training = samples.filter(r => day(r.at) < cutoff);
  const test = samples.filter(r => day(r.at) >= cutoff);
  const previous = currentModel(db), candidate = fitShared(training);
  const errors = weights => test.filter(r => (weights[r.group.accessory] > 0) !== (r.layout.length === 1)).length;
  const metrics = { samples: samples.length, validation: test.length, errors: errors(candidate), previousErrors: errors(previous) };
  const promote = training.length > 0 && test.length > 0 && metrics.errors <= metrics.previousErrors;
  db.prepare('INSERT OR IGNORE INTO packing_learning_models(day,weights_json,metrics_json,promoted) VALUES (?,?,?,?)')
    .run(date, JSON.stringify(candidate), JSON.stringify(metrics), Number(promote));
}

export function refreshPackingModel(db, now = new Date()) {
  const date = day(now.toISOString());
  if (db.prepare('SELECT 1 FROM packing_learning_models WHERE day=?').get(date)) return;
  transaction(db, () => rebuild(db, date, examples(db, []).records));
}

function proposal(group, history, weights, legacy) {
  const exact = history.records.filter(r => r.group.exact === group.exact);
  let samples = exact, layout, reason;
  if (exact.length) {
    layout = fitExact(group, exact);
    if (same(layout, group.baseline) || !exact.some(r => same(layout, r.layout))) return;
    if (group.mixed && layout.length !== 1) return;
    // Never turn an unresolved dispatch or a conflicting layout into an automatic merge.
    if (layout.length === 1 && history.blocked.has(group.names)) return;
    samples = exact.filter(r => same(layout, r.layout));
    if (group.mixed) reason = '같은 구성의 주문에서 서로 다른 배송비 묶음을 한 상자에 담은 이력이 있습니다.';
    else reason = layout.length === 1 ? '같은 상품·옵션·수량의 합포장 이력이 있습니다.' : '동일 구성의 포장 이력과 직원 수정을 반영했습니다.';
  } else {
    if (group.mixed || history.blocked.has(group.names)) return;
    samples = history.records.filter(r => r.verified && r.group.accessory === group.accessory);
    if (group.accessory && weights[group.accessory] > 0 && samples.every(r => r.layout.length === 1)
      && new Set(samples.map(r => day(r.at))).size >= 2) {
      layout = [[1, 1]];
      reason = '같은 추가구성상품을 다른 옵션과 동봉한 이력이 있습니다.';
    } else {
      samples = legacy.filter(r => r.key === group.legacy);
      if (!samples.length || !samples.every(r => r.layout.length === 1)) return;
      layout = [group.rows.map(row => row.quantity)];
      reason = '기존 송장에서 동일 구성의 동봉을 확인했습니다.';
    }
  }
  // A single box covering the order is saved at intake. Splits still need staff review.
  const status = layout.length === 1 ? 'auto' : 'suggested';
  return { status, layout, reason, evidenceCount: samples.length, evidenceDays: new Set(samples.map(r => day(r.at))).size };
}

export function predictPacking(db, ids, state) {
  const fresh = new Set(ids);
  const candidates = groups(db, ids).filter(group => group.rows.every(row => fresh.has(row.id)
    && state.orders.get(row.id)?.state === 'pending' && !state.orders.get(row.id).registeredQuantity)
    && !decision(db, group) && ![...state.boxes.values()].some(box => box.items.some(item => group.ids.includes(item.orderItemId))));
  const decisions = new Map();
  if (!candidates.length) return decisions;
  const history = examples(db, [...state.boxes.values()]), date = day(new Date().toISOString());
  if (!db.prepare('SELECT 1 FROM packing_learning_models WHERE day=?').get(date)) rebuild(db, date, history.records);
  const weights = currentModel(db);
  const legacy = packingInvoiceHistory(db).map(({ rows, storeId, layout, at }) => ({
    key: hash([['naver', storeId], rows.map(product).sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)))]), layout, at,
  }));
  for (const group of candidates) {
    const prediction = proposal(group, history, weights, legacy);
    if (prediction) saveDecision(db, group, { prediction });
    decisions.set(group.firstId, prediction ? { ...prediction, boxes: boxesFor(group, prediction.layout) } : null);
  }
  return decisions;
}

// Keep the collection-time result separate from the mutable employee correction.
// Only a scored no_match is a possible missed combination. Disabled, ineligible
// and failed orders never count as negative predictions.
export function recordPackingIntake(db, ids, fallback, decisions = new Map()) {
  const rows = db.prepare(`SELECT id, provider, store, order_id, quantity,
    json_extract(order_json,'$.externalProductId') AS productId,
    json_extract(order_json,'$.externalOptionId') AS optionId,
    json_extract(order_json,'$.shippingGroupId') AS shippingGroupId
    FROM order_intake_items WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id`).all(JSON.stringify(ids));
  const orders = Map.groupBy(rows, row => JSON.stringify([row.provider, row.store, row.order_id || row.id]));
  const modelDay = decisions.size && db.prepare('SELECT max(day) AS day FROM packing_learning_models WHERE promoted=1').get().day;
  const at = new Date().toISOString();
  const insert = db.prepare(`INSERT INTO packing_intake_decisions
    (first_item_id, recorded_at, status, model_version, items_json, prediction_json)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(first_item_id) DO NOTHING`);
  for (const order of orders.values()) {
    const first = order[0].id, evaluated = decisions.has(first), prediction = decisions.get(first);
    const status = evaluated ? prediction?.status ?? 'no_match' : fallback;
    const items = order.map(({ id, quantity, productId, optionId, shippingGroupId }) =>
      ({ orderItemId: id, quantity, productId, optionId, shippingGroupId }));
    insert.run(first, at, status, evaluated ? 'perceptron-v2/' + (modelDay || 'base') : null,
      JSON.stringify(items), prediction ? JSON.stringify(prediction) : null);
  }
}

export function packingFeedback(db, state, ids) {
  if (!ids.length) return;
  for (const group of groups(db, ids)) {
    const saved = decision(db, group);
    const layout = layoutFor(group, state.boxes);
    const prediction = saved?.valid ? saved.prediction : null;
    const original = prediction?.status === 'auto' ? prediction.layout : group.baseline;
    if (!layout || group.rows.some(row => !state.orders.some(order => order.id === row.id && order.quantity === row.quantity))) {
      if (saved) saveDecision(db, group, { prediction });
      continue;
    }
    // Evaluate each order's final boxes independently. An undo can precede
    // other edits in the same save, leaving only untouched plan boxes here.
    const untouched = !state.boxes.some(box => box.planOperation?.kind !== 'seed'
      && box.items.some(item => group.ids.includes(item.orderItemId)));
    const restored = same(original, layout) && (prediction?.status === 'auto' || untouched);
    if (!saved && restored) continue;
    const feedback = restored ? null : layout;
    if (saved?.valid && same(saved.feedback, feedback)) continue;
    saveDecision(db, group, { prediction, feedback });
  }
}

export function learningAction(db, state, action, onTargets) {
  if (!action || !['apply', 'exclude', 'include'].includes(action.kind) || !Number.isSafeInteger(action.orderItemId)
    || Object.keys(action).some(key => !['kind', 'orderItemId'].includes(key))) {
    throw Object.assign(new Error('포장 학습 작업과 상품주문을 확인해 주세요.'), { status: 400 });
  }
  const [group] = groups(db, [action.orderItemId]);
  if (!group || group.rows.some(row => row.state !== 'pending' || !state.orders.has(row.id) || state.orders.get(row.id).registeredQuantity)) throw refused();
  const saved = decision(db, group);
  if (!saved?.valid) throw refused();
  if (action.kind === 'apply') {
    if (!state.automaticPackingEnabled || saved.prediction?.status !== 'suggested' || saved.feedback ||
      [...state.boxes.values()].some(box => box.items.some(item => group.ids.includes(item.orderItemId)))) throw refused();
  } else {
    const current = feedbackState(saved.feedback, saved.excluded, layoutFor(group, state.boxes.values()));
    if (current !== (action.kind === 'include' ? 'excluded' : 'applied')) throw refused();
  }
  onTargets?.({ orderItemIds: group.ids, details: { packingLearning: action.kind } });
  if (action.kind === 'apply') return boxesFor(group, saved.prediction.layout);
  db.prepare('UPDATE packing_learning_cases SET excluded=? WHERE first_item_id=?').run(Number(action.kind === 'exclude'), group.firstId);
}

// This runs before dispatch validation as well as GET. Any changed source fields
// invalidate an untouched automatic box until staff remove or repack it.
export function attachPackingLearning(db, state) {
  if (!state.orders.length) return state;
  const rows = db.prepare(`SELECT * FROM packing_learning_cases
    WHERE first_item_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(state.orders.map(o => o.id)));
  if (!rows.length) return state;
  // Seed, undo and dispatch reversion retain the original box lineage. A new
  // manual box containing the same items must never inherit an automatic lock.
  const generated = new Set(db.prepare(`WITH RECURSIVE lineage(active, id, prior, revision) AS (
      SELECT id,id,restored_from_box_id,created_revision FROM order_packing_boxes WHERE removed_revision IS NULL
      UNION ALL
      SELECT l.active,b.id,b.restored_from_box_id,b.created_revision
      FROM lineage l JOIN order_packing_boxes b ON b.id=l.prior
    )
    SELECT active FROM lineage JOIN order_packing_revisions r ON r.id=lineage.revision
    WHERE r.operation IN ('automatic','recommended')`).all().map(row => row.active));
  const active = new Map(groups(db, rows.map(r => r.first_item_id)).map(group => [group.firstId, group]));
  const learning = [];
  for (const row of rows) {
    const group = active.get(row.first_item_id), prediction = JSON.parse(row.prediction_json), feedback = JSON.parse(row.feedback_json);
    const ids = JSON.parse(row.item_ids);
    const boxes = state.boxes.filter(box => box.items.some(item => ids.includes(item.orderItemId)));
    const canRelease = boxes.length === prediction?.layout.length && boxes.every(box => generated.has(box.id)
      && !box.hasDeliveryOverride && box.items.every(item => ids.includes(item.orderItemId)));
    if (group?.fingerprint !== row.input_hash) {
      if (canRelease) {
        for (const box of boxes) box.needsReview = true;
        learning.push({ orderItemIds: ids, status: feedback ? 'edited' : prediction.status, predictionStatus: prediction.status,
          needsReview: true, canRelease, learningState: 'none',
          evidenceCount: 0, evidenceDays: 0, boxes: boxes.map(({ items }) => ({ items })),
          reason: '주문이나 배송 조건이 바뀌었습니다. 포장을 풀고 다시 확인해 주세요.' });
      }
      continue;
    }
    if (group.rows.some(row => !state.orders.some(o => o.id === row.id && o.quantity === row.quantity))) continue;
    const layout = layoutFor(group, boxes);
    if (!layout || (!feedback && !prediction)) continue;
    const learningState = feedbackState(feedback, row.excluded, layout);
    if (feedback && learningState === 'none') continue;
    if (!feedback && prediction.status === 'suggested' && (!state.automaticPackingEnabled || boxes.length)) continue;
    if (!feedback && prediction.status === 'auto' && !same(layout, prediction.layout)) continue;
    // Returning to the automatic layout clears the training delta. Box lineage
    // still distinguishes a staff repack from the original automatic box.
    const manualRepack = !feedback && prediction.status === 'auto' && !canRelease;
    const status = learningState === 'excluded' ? 'excluded' : feedback || manualRepack ? 'edited' : prediction.status;
    let reason = prediction?.reason;
    if (learningState === 'excluded') reason = '이 포장 구성은 학습에서 제외했습니다.';
    else if (manualRepack) reason = '처음 자동 포장한 구성으로 돌아왔습니다.';
    else if (feedback && prediction?.status === 'suggested' && same(feedback, prediction.layout)) {
      reason = canRelease ? '추천 구성을 적용했습니다.' : '추천과 같은 구성을 저장했습니다.';
    } else if (feedback) reason = boxes.length ? '직원이 포장 구성을 저장했습니다.' : '합포장을 풀었습니다.';
    learning.push({ orderItemIds: ids, status, learningState, ...(prediction && { predictionStatus: prediction.status }),
      ...(canRelease && { canRelease }), boxes: boxesFor(group, feedback || prediction.layout),
      evidenceCount: prediction?.evidenceCount ?? 0, evidenceDays: prediction?.evidenceDays ?? 0, reason });
  }
  if (learning.length) state.learning = learning;
  state.summary.reviewBoxCount = state.boxes.filter(box => box.needsReview).length;
  return state;
}
