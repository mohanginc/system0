import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/database.mjs';
import { collectOrderIntake, reviseManualCancellation } from '../lib/order-intake.mjs';
import { getOrderPacking, registerOrderDispatch, reviseBoxDelivery, reviseOrderPacking, revertOrderDispatch } from '../lib/order-packing.mjs';
import { refreshPackingModel } from '../lib/packing-learning.mjs';

const address = { name: '가상 수령인', tel1: '010-1234-5678', baseAddress: '가상시 가상로 12', detailedAddress: '102호', zipCode: '12345' };
function item(orderId, index, { quantity = 1, option = index ? '커버' : '블루', phone, memo, store = 'shop',
  shippingGroupId = orderId, productId = '100', category = index ? '추가구성상품' : '조합형옵션상품',
  productName = index ? '추가 커버' : '본품' } = {}) {
  const shippingAddress = { ...address, ...(phone && { tel1: phone }) };
  return { productOrderId: orderId + '-' + index, orderId, store, productName, optionName: option, quantity,
    externalProductId: productId, shippingGroupId, sourcePayload: { content: { productOrder: {
      shippingAddress, shippingMemo: memo, productName, productOption: option, productClass: category, remainQuantity: quantity,
    } } } };
}
const pair = (id, main, extra) => [item(id, 0, main), item(id, 1, extra)];
const box = (...ids) => ({ items: ids.map(orderItemId => ({ orderItemId, quantity: 1 })) });

function scenario(t, enable = true) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const current = () => getOrderPacking(db), orders = new Map();
  async function collect(...rows) {
    for (const row of rows) orders.set(row.productOrderId, row);
    return collectOrderIntake(db, { naver: { listNewOrders: async () => ({ orders: [...orders.values()] }) }, client: null });
  }
  const save = patch => reviseOrderPacking(db, { expectedVersion: current().version, ...patch });
  const edit = (boxes, removeBoxIds = []) => save({ removeBoxIds, boxes });
  const act = (kind, orderItemId) => save({ learningAction: { kind, orderItemId } });
  const dispatch = boxIds => registerOrderDispatch(db, { expectedVersion: current().version, boxIds, orderItemIds: [] }).dispatchBoxes;
  if (enable) save({ automaticPackingEnabled: true });
  return { db, current, collect, edit, save, act, dispatch };
}

// Simulate a database from before learning was installed. All order and dispatch
// data uses normal business functions. Only the dates and tracking evidence are fixtures.
async function history(t, count = 2) {
  const s = scenario(t);
  const past = Array.from({ length: count }, (_, i) => pair('past' + (i + 1)));
  await s.collect(...past.flat());
  const state = s.edit(past.map((_, i) => box(2 * i + 1, 2 * i + 2)));
  const boxes = s.dispatch(state.boxes.map(row => row.id));
  s.db.exec('DELETE FROM packing_learning_cases; DELETE FROM packing_learning_models');
  for (const { id } of boxes) verify(s.db, id);
  return s;
}

async function historyWithSplit(t) {
  const s = await history(t);
  await s.collect(item('split-seed', 0, { quantity: 2 }));
  const saved = s.edit([box(5), box(5)]);
  for (const { id } of s.dispatch(saved.boxes.map(b => b.id))) verify(s.db, id);
  return s;
}

function verify(db, id, day = id) {
  const at = new Date(Date.UTC(2025, 8, day, 3)).toISOString();
  db.prepare('UPDATE order_dispatch_boxes SET registered_at=? WHERE id=?').run(at, id);
  db.prepare(`INSERT INTO order_dispatch_manual_tracking VALUES (?, 'KGB', '로젠택배', ?, ?, '가상 이력')`)
    .run(id, String(10000000000 + id), at);
}

test('동일한 합포장 송장 이력 한 건이면 수집 즉시 한 상자에 저장하고 직원이 풀면 다음 자동 합포장을 막는다', async t => {
  const { collect, current, act } = await history(t, 1);
  assert.deepEqual((await collect(...pair('new'))).autoPacking, { automatic: 1, suggested: 0 });
  const { boxes, learning: [entry] } = current();
  assert.equal(boxes.length, 1);
  assert.deepEqual(boxes[0].items, box(3, 4).items);
  assert.equal(entry.status, 'auto');
  assert.equal(entry.canRelease, true);
  assert.equal(entry.evidenceCount, 1);
  assert.equal(entry.evidenceDays, 1);
  assert.equal(entry.learningState, 'none');
  assert.throws(() => act('apply', 3), { status: 409 });
  assert.equal((await collect(...pair('new'))).autoPacking, undefined);
  assert.deepEqual(current().boxes, boxes);
  assert.equal(act('release', 3).boxes.length, 0);
  assert.equal((await collect(...pair('after-release'))).autoPacking, undefined);
});

test('기존 출고와 송장으로 학습해 신규 주문만 자동 합포장하고 무수정 자동 결과는 정답에서 제외한다', async t => {
  const { db, current, collect, act, dispatch } = await history(t);
  const result = await collect(...pair('new').reverse());
  assert.deepEqual(result.autoPacking, { automatic: 1, suggested: 0 });
  const state = current(), [entry] = state.learning;
  assert.equal(entry.status, 'auto');
  assert.equal(entry.learningState, 'none');
  assert.throws(() => act('exclude', entry.orderItemIds[0]), { status: 409 });
  assert.equal(current().version, state.version);
  assert.equal(entry.canRelease, true);
  assert.equal(entry.evidenceCount, 2);
  assert.equal(entry.evidenceDays, 2);
  assert.deepEqual(state.summary, { boxCount: 1, reviewBoxCount: 0, allocatedQuantity: 2, unallocatedQuantity: 0 });
  assert.equal((await collect(...pair('new'))).autoPacking, undefined);
  assert.equal(current().boxes.length, 1);
  const [first] = dispatch([state.boxes[0].id]);
  assert.equal(current().orders.length, 0);
  const reverted = revertOrderDispatch(db, { boxId: first.id });
  assert.equal(current().learning[0].canRelease, true);
  const [second] = dispatch([reverted.packingBoxId]);
  verify(db, second.id);
  await collect(...pair('next'));
  assert.equal(current().learning[0].evidenceCount, 2);
  const id = current().orders[0].id;
  const released = act('release', id);
  assert.equal(released.boxes.length, 0);
  assert.equal(released.learning[0].status, 'edited');
  assert.equal(released.learning[0].learningState, 'applied');
  assert.equal((await collect(...pair('conflict'))).autoPacking, undefined);
  assert.equal(act('exclude', id).learning[0].learningState, 'excluded');
  assert.throws(() => act('exclude', id), { status: 409 });
  assert.equal((await collect(...pair('after-exclude'))).autoPacking.automatic, 1);
  assert.equal(act('include', id).learning[0].learningState, 'applied');
  assert.throws(() => act('include', id), { status: 409 });
  assert.equal((await collect(...pair('after-include'))).autoPacking, undefined);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM packing_learning_cases').all()), /가상시|1234-5678|수령인/);
});

for (const releaseFirst of [false, true]) {
  test(`자동 포장을 풀고 같은 구성으로 ${releaseFirst ? '따로' : '한 번에'} 저장하면 직원 재포장으로 표시하고 중복 학습하지 않는다`, async t => {
    const { db, collect, current, edit, act, dispatch } = await history(t);
    await collect(...pair('new'));
    const original = current().boxes[0].id;
    if (releaseFirst) {
      const released = edit([], [original]).learning[0];
      assert.equal(released.status, 'edited');
      assert.equal(released.predictionStatus, 'auto');
      assert.equal((await collect(...pair('conflict'))).autoPacking, undefined);
      assert.equal(act('exclude', 6).learning[0].learningState, 'excluded');
    }
    const repacked = edit([box(6, 5)], releaseFirst ? [] : [original]);
    const [entry] = repacked.learning;
    assert.equal(entry.status, 'edited');
    assert.equal(entry.predictionStatus, 'auto');
    assert.equal(entry.learningState, 'none');
    assert.match(entry.reason, /처음 자동 포장/);
    assert.ok(!entry.canRelease);
    assert.equal(entry.evidenceCount, 2);
    assert.equal(entry.evidenceDays, 2);
    assert.throws(() => act('exclude', 5), { status: 409 });
    assert.throws(() => act('include', 5), { status: 409 });
    assert.equal(current().version, repacked.version);
    const [first] = dispatch([repacked.boxes[0].id]);
    const restored = revertOrderDispatch(db, { boxId: first.id });
    assert.equal(current().learning[0].status, 'edited');
    assert.equal(current().learning[0].learningState, 'none');
    const [second] = dispatch([restored.packingBoxId]);
    verify(db, second.id);
    assert.equal((await collect(...pair('after'))).autoPacking.automatic, 1);
    const [next] = current().learning;
    assert.equal(next.status, 'auto');
    assert.equal(next.evidenceCount, 2);
    assert.equal(next.evidenceDays, 2);
  });
}

test('추천과 같은 수량을 직접 저장해도 추천 적용과 동일하게 한 번만 학습한다', async t => {
  const { collect, current, edit, act } = scenario(t);
  const lot = id => item(id, 0, { quantity: 3 });
  const recommendation = () => current().learning.find(row => row.status === 'suggested');
  await collect(lot('a'));
  edit([box(1), { items: [{ orderItemId: 1, quantity: 2 }] }]);
  await collect(lot('b'));
  const suggestion = recommendation();
  assert.equal(suggestion.evidenceCount, 1);
  assert.equal(suggestion.learningState, 'none');
  assert.throws(() => act('exclude', 2), { status: 409 });
  const manual = edit(suggestion.boxes.toReversed()).learning.find(row => row.orderItemIds.includes(2));
  assert.equal(manual.status, 'edited');
  assert.equal(manual.learningState, 'applied');
  assert.equal(manual.predictionStatus, 'suggested');
  assert.match(manual.reason, /추천과 같은 구성/);
  assert.ok(!manual.canRelease);
  await collect(lot('c'));
  assert.equal(recommendation().evidenceCount, 2);
  const applied = act('apply', 3).learning.find(row => row.orderItemIds.includes(3));
  assert.equal(applied.status, 'edited');
  assert.equal(applied.learningState, 'applied');
  assert.equal(applied.predictionStatus, 'suggested');
  assert.match(applied.reason, /추천 구성을 적용/);
  assert.equal(applied.canRelease, true);
  await collect(lot('d'));
  assert.equal(recommendation().evidenceCount, 3);
});

test('학습 제외는 같은 포장 구성에만 유지하고 수량 구성을 바꾸면 새 구성 하나만 반영한다', async t => {
  const { collect, current, edit, act } = scenario(t);
  const lot = id => item(id, 0, { quantity: 4 });
  const split = quantities => quantities.map(quantity => ({ items: [{ orderItemId: 1, quantity }] }));
  await collect(lot('a'));
  const initial = edit(split([1, 3]));
  assert.equal(initial.learning[0].learningState, 'applied');
  const excluded = act('exclude', 1);
  assert.deepEqual(excluded.boxes, initial.boxes);
  const same = edit(split([3, 1]), initial.boxes.map(b => b.id));
  assert.equal(same.learning[0].learningState, 'excluded');
  assert.equal((await collect(lot('b'))).autoPacking, undefined);
  const changed = edit(split([2, 2]), same.boxes.map(b => b.id));
  assert.equal(changed.learning[0].learningState, 'applied');
  assert.throws(() => act('include', 1), { status: 409 });
  assert.equal((await collect(lot('c'))).autoPacking.suggested, 1);
  const suggestion = current().learning.find(entry => entry.status === 'suggested');
  assert.equal(suggestion.evidenceCount, 1);
  assert.deepEqual(suggestion.boxes.map(b => b.items[0].quantity), [2, 2]);
});

test('이전 버전에서 학습할 내용 없이 제외한 자동 포장과 추천도 다음 수정은 학습한다', async t => {
  const { db, collect, current, act } = await historyWithSplit(t);
  await collect(...pair('auto'), item('suggestion', 0, { quantity: 2 }));
  db.exec('UPDATE packing_learning_cases SET excluded=1');
  assert.deepEqual(current().learning.map(e => [e.status, e.learningState]), [['auto', 'none'], ['suggested', 'none']]);
  assert.throws(() => act('include', 6), { status: 409 });
  assert.throws(() => act('exclude', 8), { status: 409 });
  assert.equal(act('release', 6).learning[0].learningState, 'applied');
  assert.equal(act('apply', 8).learning[1].learningState, 'applied');
  assert.equal((await collect(...pair('next'))).autoPacking, undefined);
});

test('AM021은 배송비 묶음 구성이 같으면 수동 합포장 한 건으로 자동 합포장하고 자동 결과는 다시 학습하지 않는다', async t => {
  const { db, collect, current, edit, act, dispatch } = scenario(t);
  const trio = (id, groups = 'ABB') => ['패드', '쿠션', '손수건'].map((productName, i) => item(id, i, {
    productName, productId: String(100 + i), category: '조합형옵션상품', shippingGroupId: id + groups[i],
  }));
  assert.equal((await collect(...trio('AM021'))).autoPacking, undefined);
  assert.equal(edit([box(1, 2, 3)]).learning?.[0].learningState, 'applied');
  assert.equal(act('exclude', 2).learning[0].learningState, 'excluded');
  assert.equal((await collect(...trio('excluded'))).autoPacking, undefined);
  assert.equal(act('include', 3).learning[0].learningState, 'applied');
  for (const day of [1, 2]) {
    const result = await collect(...trio('repeat' + day, 'BAA').reverse());
    assert.deepEqual(result.autoPacking, { automatic: 1, suggested: 0 });
    const packed = current();
    const entry = packed.learning.find(row => row.status === 'auto');
    assert.equal(entry.evidenceCount, 1);
    assert.equal(entry.evidenceDays, 1);
    assert.equal(entry.learningState, 'none');
    for (const { id } of dispatch(packed.boxes.map(b => b.id))) verify(db, id, day);
  }

  const other = trio('elsewhere');
  other[2].sourcePayload.content.productOrder.shippingAddress.detailedAddress = '103호';
  assert.equal((await collect(...trio('same', 'AAA'), ...trio('regrouped', 'AAB'), ...other)).autoPacking, undefined);
  assert.deepEqual((await collect(...trio('next'))).autoPacking, { automatic: 1, suggested: 0 });
  const { boxes, orders, learning: [automatic] } = current();
  assert.equal(automatic.evidenceDays, 1);
  assert.deepEqual(boxes[0].items, box(...orders.filter(o => o.orderId === 'next').map(o => o.id)).items);
  assert.equal(act('release', automatic.orderItemIds[0]).learning[0].learningState, 'applied');
  assert.equal((await collect(...trio('after-release'))).autoPacking, undefined);
});

test('같은 묶음 이력을 다른 배송 요청·연락처·묶음 구성·스토어, 이월 주문, 미확정 송장에 자동 적용하지 않는다', async t => {
  const { db, collect, current } = await history(t);
  const result = await collect(...pair('contact', {}, { phone: '010-8888-8888' }), ...pair('memo', {}, { memo: '따로' }),
    ...pair('bundle', {}, { shippingGroupId: 'separate' }), ...pair('store', { store: 'second' }, { store: 'second' }),
    ...pair('role', {}, { category: '조합형옵션상품' }), ...pair('other', {}, { productId: '101' }), item('later', 0));
  assert.equal(result.autoPacking, undefined);
  assert.equal((await collect(item('later', 1))).autoPacking, undefined);
  db.exec('DELETE FROM order_dispatch_manual_tracking WHERE dispatch_box_id=1');
  const oneDay = await collect(...pair('one-day'));
  assert.equal(oneDay.autoPacking, undefined);
  assert.equal(current().boxes.length, 0);
});

test('상자별 수량 분리를 즉시 학습하고 같은 수정·제외·취소·복원·추천 적용과 별도 배송지를 구분한다', async t => {
  const { db, current, collect, edit, act } = scenario(t);
  const lot = id => item(id, 0, { quantity: 3 });
  const split = id => [box(id), { items: [{ orderItemId: id, quantity: 2 }] }];
  await collect(lot('a'));
  const first = edit(split(1));
  const again = edit(split(1).reverse(), first.boxes.map(b => b.id));
  assert.equal(again.learning[0].status, 'edited');
  const stale = again.version;
  act('exclude', 1);
  assert.throws(() => reviseOrderPacking(db, { expectedVersion: stale, learningAction: { kind: 'include', orderItemId: 1 } }), { status: 409 });
  assert.equal((await collect(lot('b'))).autoPacking, undefined);
  act('include', 1);
  const revision = db.prepare('SELECT review_revision FROM order_intake_items WHERE id=1').get().review_revision;
  const canceled = reviseManualCancellation(db, 1, { expected: String(revision), canceled: true });
  assert.equal((await collect(lot('c'))).autoPacking, undefined);
  reviseManualCancellation(db, 1, { expected: canceled.reviewVersion, canceled: false });
  assert.deepEqual((await collect(lot('d'))).autoPacking, { automatic: 0, suggested: 1 });
  const suggestion = current().learning.find(row => row.status === 'suggested');
  assert.equal(suggestion.evidenceCount, 1);
  assert.deepEqual(suggestion.boxes, split(4));
  assert.throws(() => act('apply', 2), { status: 409 });
  const applied = act('apply', 4);
  assert.equal(applied.summary.allocatedQuantity, 6);
  assert.throws(() => act('apply', 4), { status: 409 });
  act('exclude', 4);
  const delivery = reviseBoxDelivery(db, again.boxes[0].id, { expectedVersion: current().version, shipping: { recipient: '다른 수령인' } });
  assert.equal(delivery.boxes[0].hasDeliveryOverride, true);
  assert.ok(!delivery.learning?.some(entry => entry.orderItemIds.includes(1)));
  assert.throws(() => act('exclude', 1), { status: 409 });
  assert.equal((await collect(lot('e'))).autoPacking, undefined);
});

test('전체 포장계획 시작은 학습하지 않고 실제 합포장과 되돌리기만 반영한다', async t => {
  const { db, collect, save } = scenario(t);
  await collect(...pair('a'), ...pair('b'));
  const merged = save({ planOps: [{ kind: 'seed', orderItemIds: [1, 2, 3, 4] }, { kind: 'merge', boxes: ['1', '2'] }] });
  assert.deepEqual(merged.learning.map(entry => entry.orderItemIds), [[1, 2]]);
  assert.equal(db.prepare('SELECT count(*) n FROM packing_learning_cases').get().n, 1);
  assert.equal((await collect(...pair('c'))).autoPacking.automatic, 1);
  save({ planOps: [{ kind: 'undo', box: '5' }] });
  assert.equal((await collect(...pair('d'))).autoPacking, undefined);
});

test('포장계획 기본 상자는 수정으로 잡지 않고 두 주문의 되돌리기와 합포장을 각각 반영한다', async t => {
  const { collect, save } = scenario(t);
  await collect(...pair('a'), ...pair('b'));
  const plan = save({ planOps: [{ kind: 'seed', orderItemIds: [1, 2, 3, 4] }] });
  assert.equal(plan.learning, undefined);
  const merged = save({ planOps: [{ kind: 'merge', boxes: ['1', '2'] }] });
  assert.deepEqual(merged.learning.map(e => e.orderItemIds), [[1, 2]]);
  const changed = save({ planOps: [{ kind: 'undo', box: '5' }, { kind: 'merge', boxes: ['3', '4'] }] });
  assert.deepEqual(changed.learning.map(e => [e.orderItemIds, e.learningState]), [[[3, 4], 'applied']]);
});

test('포장계획에 넣은 자동 상자는 다른 주문과 합쳤다가 되돌려도 자동 상태와 학습 근거를 보존한다', async t => {
  const { collect, current, save, act } = await history(t);
  await collect(...pair('auto'), item('single', 0), ...pair('unmatched', { option: '분홍' }, { productId: '101' }));
  const initial = current();
  const seeded = save({ planOps: [{ kind: 'seed', boxIds: [initial.boxes[0].id], orderItemIds: [7, 8, 9] }] });
  assert.deepEqual(seeded.learning, [initial.learning.find(e => e.status === 'auto')]);
  assert.equal(seeded.learning[0].learningState, 'none');
  assert.throws(() => act('exclude', 8), { status: 409 });
  const mixed = save({ planOps: [{ kind: 'merge', boxes: ['1', '2'] }] });
  assert.equal(mixed.learning, undefined);
  const undone = save({ planOps: [{ kind: 'undo', box: '5' }] });
  assert.deepEqual(undone.learning, seeded.learning);
  assert.equal(undone.learning[0].canRelease, true);
  assert.throws(() => act('exclude', 5), { status: 409 });
  assert.equal((await collect(...pair('next'))).autoPacking.automatic, 1);
  assert.equal(current().learning.find(e => e.orderItemIds.includes(10)).evidenceCount, 2);
});

test('계획 편입된 자동 상자도 배송 조건 변경 시 출고를 차단하고 풀어 수동 재포장할 수 있다', async t => {
  const { db, current, collect, save, act, edit, dispatch } = await history(t);
  await collect(...pair('new'));
  const planned = save({ planOps: [{ kind: 'seed', boxIds: [current().boxes[0].id] }] });
  assert.equal(planned.learning[0].canRelease, true);
  await collect(item('new', 1, { memo: '이번만 분리' }));
  assert.equal(current().summary.reviewBoxCount, 1);
  assert.equal(current().learning[0].learningState, 'none');
  assert.throws(() => act('exclude', 5), { status: 409 });
  assert.throws(() => dispatch([planned.boxes[0].id]), /구성을 확인/);
  assert.equal(act('release', 5).boxes.length, 0);
  const manual = edit([box(5), box(6)]);
  assert.equal(manual.summary.reviewBoxCount, 0);
  assert.equal(dispatch(manual.boxes.map(b => b.id)).length, 2);
  assert.equal(db.prepare('SELECT sum(quantity) AS n FROM active_dispatch_items').get().n, 6);
});

test('공통 특징은 검증된 날에 한 번만 갱신하고 다른 옵션도 동봉 판단이 나오면 즉시 합포장한다', async t => {
  const { db, collect, current } = await history(t);
  refreshPackingModel(db);
  refreshPackingModel(db);
  const models = db.prepare('SELECT * FROM packing_learning_models').all();
  assert.equal(models.length, 1);
  assert.equal(models[0].promoted, 1);
  assert.equal(JSON.parse(models[0].metrics_json).validation, 1);
  assert.deepEqual((await collect(...pair('variant', { option: '레드' }))).autoPacking, { automatic: 1, suggested: 0 });
  assert.match(current().learning[0].reason, /추가구성상품/);
  assert.equal(current().learning[0].status, 'auto');
  assert.equal(current().boxes.length, 1);
});

test('자동 저장 실패 시 수집은 보존하고 일부 상자와 예측 기록은 남기지 않는다', async t => {
  const { db, collect, current } = await history(t);
  db.exec(`CREATE TRIGGER test_abort BEFORE INSERT ON order_packing_items WHEN NEW.order_item_id=6
    BEGIN SELECT RAISE(ABORT, '가상 장애'); END`);
  assert.deepEqual((await collect(...pair('new'))).autoPacking, { failed: true, automatic: 0, suggested: 0 });
  assert.equal(current().orders.length, 2);
  assert.equal(current().boxes.length, 0);
  assert.equal(current().learning, undefined);
  const row = db.prepare('SELECT * FROM packing_intake_decisions WHERE first_item_id=5').get();
  assert.equal(row.status, 'failed');
  assert.equal(row.prediction_json, null);
});

test('수집 당시 미추천과 판정 제외를 구분하고 직원의 재포장과 재수집으로 판단 근거가 바뀌지 않는다', async t => {
  const { db, collect, edit, act, current } = scenario(t);
  const read = () => db.prepare('SELECT * FROM packing_intake_decisions ORDER BY first_item_id').all();
  const mixed = id => pair(id, { shippingGroupId: 'a' }, { shippingGroupId: 'b' });
  await collect(...mixed('one'), item('solo', 0), ...pair('other', {}, { memo: '따로' }));
  const first = read();
  assert.deepEqual(first.map(row => row.status), ['no_match', 'skipped', 'skipped']);
  assert.match(first[0].model_version, /^perceptron-v2\//);
  assert.equal(first[0].prediction_json, null);
  assert.deepEqual(JSON.parse(first[0].items_json).map(i => [i.orderItemId, i.productId, i.quantity, i.shippingGroupId]),
    [[1, '100', 1, 'a'], [2, '100', 1, 'b']]);
  edit([box(1, 2)]);
  assert.equal(current().learning[0].learningState, 'applied');
  await collect(...mixed('two'));
  const next = read();
  assert.deepEqual(next.slice(0, 3), first);
  assert.equal(next[3].status, 'auto');
  assert.equal(JSON.parse(next[3].prediction_json).boxes[0].items.length, 2);
  act('release', 6);
  act('exclude', 6);
  await collect(...mixed('two'));
  assert.deepEqual(read(), next);
  assert.doesNotMatch(JSON.stringify(next), /가상시|1234-5678|수령인|따로/);
});

test('설정이 없을 때 자동 포장은 꺼져 있고 그동안 저장한 합포장 이력은 켠 뒤 신규 주문부터 사용한다', async t => {
  const { db, current, collect, save, edit } = scenario(t, false);
  assert.equal(current().automaticPackingEnabled, false);
  await collect(...pair('first'));
  const manual = edit([box(1, 2)]);
  assert.equal(manual.learning[0].learningState, 'applied');
  assert.equal((await collect(...pair('paused'))).autoPacking, undefined);
  save({ automaticPackingEnabled: true });
  assert.deepEqual(current().boxes, manual.boxes);
  assert.deepEqual((await collect(...pair('new'))).autoPacking, { automatic: 1, suggested: 0 });
  const automatic = current().learning.find(row => row.status === 'auto');
  assert.deepEqual(automatic.orderItemIds.toSorted(), [5, 6]);
  assert.equal(automatic.evidenceCount, 1);
  const log = db.prepare('SELECT status FROM packing_intake_decisions ORDER BY first_item_id').all();
  assert.deepEqual(log.map(row => row.status), ['disabled', 'disabled', 'auto']);
});

test('자동 포장 끄기는 기존 상자를 보존하고 새 추천·자동 배정·과거 추천 적용을 모두 차단한다', async t => {
  const { current, collect, save, act, edit } = await historyWithSplit(t);
  await collect(...pair('on'), item('variant', 0, { quantity: 2 }));
  const original = current();
  assert.equal(original.automaticPackingEnabled, true);
  assert.deepEqual(original.learning.map(row => row.status), ['auto', 'suggested']);
  assert.throws(() => save({ automaticPackingEnabled: 'false' }), { status: 400 });
  assert.throws(() => save({ automaticPackingEnabled: false, boxes: [] }), { status: 400 });
  const off = save({ automaticPackingEnabled: false });
  assert.equal(off.automaticPackingEnabled, false);
  assert.deepEqual(off.boxes, original.boxes);
  assert.deepEqual(off.learning.map(row => row.status), ['auto']);
  assert.throws(() => save({ expectedVersion: original.version, automaticPackingEnabled: true }), { status: 409 });
  assert.throws(() => act('apply', 8), { status: 409 });
  assert.equal((await collect(...pair('paused'), item('manual', 0, { quantity: 2 }))).autoPacking, undefined);
  const manual = edit([box(11), box(11)]);
  assert.equal(manual.automaticPackingEnabled, false);
  assert.ok(manual.learning.some(row => row.status === 'edited' && row.orderItemIds.includes(11) && row.learningState === 'applied'));
  const enabled = save({ automaticPackingEnabled: true });
  assert.equal(enabled.automaticPackingEnabled, true);
  assert.deepEqual(enabled.boxes, manual.boxes);
  assert.equal((await collect(...pair('paused'))).autoPacking, undefined);
  const next = await collect(...pair('resumed'), item('learned', 0, { quantity: 2 }));
  assert.deepEqual(next.autoPacking, { automatic: 1, suggested: 1 });
  assert.ok(current().orders.filter(o => [9, 10].includes(o.id)).every(o => o.availableQuantity === 1));
});

test('네이버 발주확인 실패가 포함된 주문은 일부만 포장하지 않는다', async t => {
  const { db, current } = await history(t);
  const orders = [...pair('past1'), ...pair('past2'), ...pair('failed'), ...pair('ok')];
  const result = await collectOrderIntake(db, { naver: {
    listNewOrders: async () => ({ orders }),
    confirmProductOrders: async ids => ({ confirmedIds: ids.filter(id => id !== 'failed-0') }),
  } });
  assert.equal(result.confirmation.failedCount, 1);
  assert.deepEqual(result.autoPacking, { automatic: 1, suggested: 0 });
  assert.deepEqual(current().boxes[0].items, box(7, 8).items);
  const log = db.prepare('SELECT status FROM packing_intake_decisions WHERE first_item_id >= 5 ORDER BY first_item_id').all();
  assert.deepEqual(log.map(row => row.status), ['skipped', 'auto']);
});
