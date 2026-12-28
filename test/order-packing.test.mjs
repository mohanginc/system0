import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/database.mjs';
import { collectOrderIntake, getOrderManagement, reviseManualCancellation, reviseOrderDelivery } from '../lib/order-intake.mjs';
import { getOrderPacking, registerOrderDispatch, revertOrderDispatch, reviseBoxDelivery, reviseOrderPacking } from '../lib/order-packing.mjs';

const defaultAddress = { name: '가상 수취인', tel1: '010-0000-1723', baseAddress: '가상시 가상로 10',
  detailedAddress: '101호', zipCode: '12345' };

function item(number, { shippingAddress = defaultAddress, quantity = 2, status = 'PAYED', claimStatus = '' } = {}) {
  const productOrderId = `20261129000000${number}`, orderId = `20261129000001${number}`;
  return { productOrderId, orderId, status, placeOrderStatus: 'NOT_YET', claimStatus, quantity,
    productName: `가상 상품 ${number}`, optionName: `옵션 ${number}`, financial: { paymentAmount: 10_000, unitPrice: 5000 },
    sourcePayload: { productOrderId, content: { productOrder: { shippingAddress, remainQuantity: quantity } } } };
}

async function collect(db, orders, missing = []) {
  await collectOrderIntake(db, { naver: { listNewOrders: async () => ({ orders }), queryProductOrders: async () => missing } });
}

const packed = (orderItemId, quantity) => ({ orderItemId, quantity });

test('포장 조회가 상세주소 가림 사유를 제공하고 상세주소가 생략된 주문은 등록할 수 있다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  await collect(db, [
    item(1, { quantity: 1, shippingAddress: { ...defaultAddress, detailedAddress: '***호' } }),
    item(2, { quantity: 1, shippingAddress: { ...defaultAddress, detailedAddress: null } }),
  ]);
  const { orders } = getOrderPacking(db);
  assert.deepEqual(orders.map(({ destinationReady, destinationIssue }) => [destinationReady, destinationIssue]),
    [[false, '상세주소에 별표 등 확인이 필요한 문자가 있습니다.'], [true, '']]);
});

test('같은 배송지의 두 주문을 합포장했다가 수량별로 나누고 원본과 이전 상자 구성을 보존한다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const empty = getOrderPacking(db);
  assert.match(empty.version, /^[a-f0-9]{64}$/);
  assert.deepEqual(empty.orders, []);
  assert.deepEqual(empty.summary, { boxCount: 0, reviewBoxCount: 0, allocatedQuantity: 0, unallocatedQuantity: 0 });
  await collect(db, [item(1, { quantity: 3 }), item(2, { quantity: 1 })]);
  const first = getOrderPacking(db), [left, right] = first.orders;
  assert.equal(left.recipient, '가상 수취인');
  assert.equal(left.destinationReady, true);
  assert.equal(left.cleanedName, '');
  assert.equal(left.namingStatus, 'pending');
  assert.equal(left.skuBarcode, null);
  assert.doesNotMatch(JSON.stringify(first), /가상시|101호|12345|destinationHash/);
  assert.equal(first.summary.unallocatedQuantity, 4);
  const original = db.prepare('SELECT id, quantity, order_json FROM order_intake_items ORDER BY id').all();
  const merged = reviseOrderPacking(db, { expectedVersion: first.version, removeBoxIds: [],
    boxes: [{ items: [packed(left.id, 3), packed(right.id, 1)] }] });
  assert.deepEqual(merged.summary, { boxCount: 1, reviewBoxCount: 0, allocatedQuantity: 4, unallocatedQuantity: 0 });
  assert.equal(merged.boxes[0].needsReview, false);
  const combinedBox = merged.boxes[0].id;
  const split = reviseOrderPacking(db, { expectedVersion: merged.version, removeBoxIds: [combinedBox],
    boxes: [{ items: [packed(left.id, 1), packed(right.id, 1)] }, { items: [packed(left.id, 1)] }] });
  assert.notEqual(split.version, merged.version);
  assert.deepEqual(split.summary, { boxCount: 2, reviewBoxCount: 0, allocatedQuantity: 3, unallocatedQuantity: 1 });
  assert.deepEqual(split.orders.map(order => [order.allocatedQuantity, order.availableQuantity]), [[2, 1], [1, 0]]);
  assert.ok(!split.boxes.some(box => box.id === combinedBox));
  assert.deepEqual(db.prepare('SELECT order_item_id AS orderItemId, quantity FROM order_packing_items WHERE box_id=? ORDER BY order_item_id')
    .all(combinedBox).map(row => ({ ...row })), [packed(left.id, 3), packed(right.id, 1)]);
  assert.deepEqual(db.prepare('SELECT id, quantity, order_json FROM order_intake_items ORDER BY id').all(), original);
  assert.throws(() => reviseOrderPacking(db, { expectedVersion: merged.version, removeBoxIds: [combinedBox], boxes: [] }), { status: 409 });
  assert.throws(() => reviseOrderPacking(db, { expectedVersion: split.version, removeBoxIds: [],
    boxes: [{ items: [packed(left.id, 2)] }] }), /잔여 수량/);
  assert.deepEqual(getOrderPacking(db), split);
});

test('합포장은 전체 배송지와 수취인이 일치해야 하고 원본 변경이나 취소가 발생하면 이전 계획을 검토 대상으로 둔다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const sameNameOtherAddress = { ...defaultAddress, detailedAddress: '202호' };
  const maskedAddress = { ...defaultAddress, name: '가* 수취인' };
  const sameAddressOtherName = { ...defaultAddress, name: '다른 수취인' };
  const one = item(1), two = item(2, { shippingAddress: sameNameOtherAddress });
  const three = item(3, { shippingAddress: maskedAddress }), four = item(4, { shippingAddress: sameAddressOtherName });
  await collect(db, [one, two, three, four, item(5, { claimStatus: 'CANCEL_REQUEST' })]);
  const initial = getOrderPacking(db), [left, right, masked, differentName] = initial.orders;
  assert.equal(initial.orders.length, 4);
  assert.equal(masked.destinationReady, false);
  for (const candidate of [right, masked, differentName]) {
    assert.throws(() => reviseOrderPacking(db, { expectedVersion: initial.version, removeBoxIds: [], boxes: [
      { items: [packed(masked.id, 1)] }, { items: [packed(left.id, 1), packed(candidate.id, 1)] },
    ] }), /전체 배송지/);
  }
  assert.deepEqual(getOrderPacking(db), initial);
  const planned = reviseOrderPacking(db, { expectedVersion: initial.version, removeBoxIds: [],
    boxes: [{ items: [packed(left.id, 2)] }, { items: [packed(masked.id, 1)] }] });
  assert.deepEqual(planned.boxes.map(box => box.needsReview), [false, true]);
  await collect(db, [item(1, { shippingAddress: sameNameOtherAddress }), two, three, four]);
  const moved = getOrderPacking(db);
  assert.equal(moved.boxes[0].needsReview, true);
  assert.equal(moved.summary.reviewBoxCount, 2);
  assert.deepEqual(moved.boxes[0].items, planned.boxes[0].items);
  assert.notEqual(moved.version, planned.version);
  await collect(db, [two, three, four], [item(1, { status: 'CANCELED', quantity: 0 })]);
  const canceled = getOrderPacking(db);
  assert.equal(canceled.orders.find(order => order.id === left.id).state, 'closed');
  assert.equal(canceled.orders.find(order => order.id === left.id).availableQuantity, 0);
  assert.equal(canceled.boxes[0].needsReview, true);
  assert.throws(() => reviseOrderPacking(db, { expectedVersion: canceled.version, removeBoxIds: [canceled.boxes[0].id],
    boxes: [{ items: [packed(left.id, 1)] }] }), /포장 가능한 주문/);
  assert.equal(getOrderPacking(db).boxes.length, 2);
});

test('상세 조회의 부분 취소는 배송지 연결과 기존 상자를 보존하고 수량을 초과한 상자만 검토 대상으로 표시한다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const one = item(1, { quantity: 3 }), two = item(2, { quantity: 1 });
  await collect(db, [one, two]);
  const initial = getOrderPacking(db), [left, right] = initial.orders;
  const planned = reviseOrderPacking(db, { expectedVersion: initial.version, removeBoxIds: [], boxes: [
    { items: [packed(left.id, 2)] }, { items: [packed(right.id, 1)] },
  ] });
  const detail = { ...one, quantity: 1, claimStatus: 'CANCEL_DONE',
    sourcePayload: { productOrder: { shippingAddress: defaultAddress, remainQuantity: 1 } } };
  await collect(db, [two], [detail]);
  const after = getOrderPacking(db), changed = after.orders.find(o => o.id === left.id);
  assert.equal(changed.destinationReady, true);
  assert.equal(changed.state, 'pending');
  assert.equal(changed.quantity, 1);
  assert.equal(changed.allocatedQuantity, 2);
  assert.equal(changed.availableQuantity, 0);
  assert.equal(after.summary.reviewBoxCount, 1);
  assert.deepEqual(after.boxes, [{ ...planned.boxes[0], needsReview: true }, planned.boxes[1]]);
});

test('목록에서 포장계획으로 옮긴 수동 합포장만 풀어도 나머지 상자와 출고 수량이 유지된다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  await collect(db, [item(1, { quantity: 1 }), item(2, { quantity: 1 }), item(3, { quantity: 1 })]);
  const save = patch => reviseOrderPacking(db, { expectedVersion: getOrderPacking(db).version, ...patch });
  const combined = save({ boxes: [{ items: [packed(1, 1), packed(2, 1)] }], removeBoxIds: [] });
  const seeded = save({ planOps: [{ kind: 'seed', boxIds: [combined.boxes[0].id], orderItemIds: [3] }] });
  const [first, other] = seeded.boxes;
  assert.throws(() => save({ removeBoxIds: [first.id], boxes: [{ items: [packed(1, 2)] }] }), /수량/);
  assert.deepEqual(getOrderPacking(db), seeded);
  const changed = save({ removeBoxIds: [first.id], boxes: [] });
  assert.deepEqual(changed.boxes, [other]);
  assert.deepEqual(changed.orders.map(o => o.availableQuantity), [1, 1, 0]);
  const last = save({ removeBoxIds: [other.id], boxes: [] });
  assert.equal(last.plan, null);
  assert.equal(last.summary.unallocatedQuantity, 3);
  const sent = registerOrderDispatch(db, { expectedVersion: last.version, boxIds: [], orderItemIds: [1, 2, 3] });
  assert.equal(sent.registeredQuantity, 3);
  assert.equal(sent.registeredCount, 3);
});

for (const change of ['수동 취소', '배송지 변경']) {
  test(`합포장 후 ${change} 시 합포장을 되돌려 정상 주문만 먼저 출고하고 나머지는 확인 전까지 막는다`, async t => {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    await collect(db, [item(1, { quantity: 1 }), item(2, { quantity: 1 })]);
    const save = (...planOps) => reviseOrderPacking(db, { expectedVersion: getOrderPacking(db).version, planOps });
    const send = id => registerOrderDispatch(db, { expectedVersion: getOrderPacking(db).version, boxIds: [id], orderItemIds: [] });
    const merged = save({ kind: 'seed', orderItemIds: [1, 2] }, { kind: 'merge', boxes: ['1', '2'] });
    const expected = getOrderManagement(db).orders.find(order => order.id === 1).reviewVersion;
    const changed = change === '수동 취소' ? reviseManualCancellation(db, 1, { expected, canceled: true })
      : reviseOrderDelivery(db, 1, { expected, shipping: { detailedAddress: '202호' } });
    const [blocked] = getOrderPacking(db).boxes;
    assert.ok(blocked.needsReview && blocked.canUndo);
    assert.throws(() => send(blocked.id), /구성을 확인/);
    assert.throws(() => reviseOrderPacking(db, { expectedVersion: merged.version, planOps: [{ kind: 'undo', box: '3' }] }), { status: 409 });
    const [first, second] = save({ kind: 'undo', box: '3' }).boxes;
    assert.deepEqual([first.items, second.items], [[packed(1, 1)], [packed(2, 1)]]);
    assert.ok(first.needsReview && !second.needsReview);
    assert.throws(() => send(first.id), /구성을 확인/);
    assert.equal(send(second.id).registeredQuantity, 1);
    assert.deepEqual(getOrderPacking(db).boxes.map(box => box.id), [first.id]);
    if (change === '수동 취소') {
      reviseManualCancellation(db, 1, { expected: changed.reviewVersion, canceled: false });
      assert.equal(send(first.id).registeredQuantity, 1);
      assert.equal(getOrderPacking(db).boxes.length, 0);
    } else {
      assert.equal(first.shipping.detailedAddress, '202호');
      assert.equal(second.shipping.detailedAddress, '101호');
      assert.throws(() => send(first.id), /구성을 확인/);
    }
  });
}

test('작업으로 가져온 상자를 분리·합포장하고 저장된 번호와 이력을 따라 되돌린다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  await collect(db, [item(1, { quantity: 1 }), item(2), item(3, { quantity: 1, shippingAddress: { ...defaultAddress, detailedAddress: '202호' } })]);
  const initial = getOrderPacking(db), [one, two, other] = initial.orders;
  const legacy = reviseOrderPacking(db, { expectedVersion: initial.version, removeBoxIds: [], boxes: [{ items: [packed(one.id, 1)] }] });
  const save = (state, ...planOps) => reviseOrderPacking(db, { expectedVersion: state.version, planOps });
  const final = save(legacy, { kind: 'seed', boxIds: [legacy.boxes[0].id], orderItemIds: [two.id] },
    { kind: 'split', box: '2', quantities: [1, 1] }, { kind: 'merge', boxes: ['1', '2-1'] });
  assert.deepEqual(final.boxes.map(box => box.displayNumber), ['2-2', '3']);
  assert.equal(final.plan.nextBoxNumber, 4);
  assert.deepEqual(final.boxes[1].sourceBoxes.map(({ displayNumber, items }) => [displayNumber, items]), [
    ['1', [packed(one.id, 1)]], ['2-1', [packed(two.id, 1)]],
  ]);
  assert.deepEqual(final.boxes.map(box => box.canUndo), [false, true]);
  assert.deepEqual(final.boxes[0].planOperation, { kind: 'split', outputNumbers: ['2-1', '2-2'] });
  assert.deepEqual(getOrderPacking(db), final);
  assert.throws(() => reviseOrderPacking(db, { expectedVersion: final.version, removeBoxIds: [final.boxes[1].id], boxes: [] }), { status: 409 });
  assert.throws(() => save(legacy, { kind: 'undo', box: '3' }), { status: 409 });
  assert.throws(() => save(final, { kind: 'seed', orderItemIds: [other.id] }, { kind: 'merge', boxes: ['3', '4'] }), /전체 배송지/);
  assert.deepEqual(getOrderPacking(db), final, '두 번째 작업이 실패하면 상자와 번호를 모두 되돌립니다.');
  const restored = save(final, { kind: 'undo', box: '3' }, { kind: 'undo', box: '2-1' });
  assert.deepEqual(restored.boxes.map(box => [box.displayNumber, box.items]), [
    ['1', [packed(one.id, 1)]], ['2', [packed(two.id, 2)]],
  ]);
  assert.ok(restored.boxes.every(box => !box.canUndo));
  assert.equal(restored.plan.nextBoxNumber, 4);
  const splitAgain = save(restored, { kind: 'split', box: '2', quantities: [1, 1] });
  assert.deepEqual(splitAgain.boxes.map(box => box.displayNumber), ['1', '2-1', '2-2']);
  const registered = registerOrderDispatch(db, { expectedVersion: splitAgain.version, boxIds: splitAgain.boxes.map(box => box.id), orderItemIds: [] });
  assert.deepEqual(registered.dispatchBoxes.map(box => [box.packingBoxId, box.displayNumber]), splitAgain.boxes.map(box => [box.id, box.displayNumber]));
  assert.equal(getOrderPacking(db).plan, null);
  const reversed = revertOrderDispatch(db, { boxId: registered.dispatchBoxes[1].id });
  assert.equal(reversed.displayNumber, '2-1');
  assert.notEqual(reversed.packingBoxId, registered.dispatchBoxes[1].packingBoxId);
  const reopened = getOrderPacking(db);
  assert.equal(reopened.plan.id, final.plan.id);
  assert.equal(reopened.boxes[0].canUndo, false, '다른 분리 상자가 이미 출고되어 원래 상자로 합칠 수 없습니다.');
  assert.deepEqual(reopened.boxes[0].sourceBoxes.map(box => box.displayNumber), ['2']);
  registerOrderDispatch(db, { expectedVersion: reopened.version, boxIds: [reopened.boxes[0].id], orderItemIds: [] });
  const nextPlan = save(getOrderPacking(db), { kind: 'seed', orderItemIds: [other.id] });
  assert.notEqual(nextPlan.plan.id, reopened.plan.id);
  const restoredInNextPlan = revertOrderDispatch(db, { boxId: registered.dispatchBoxes[0].id });
  assert.equal(restoredInNextPlan.displayNumber, '2');
  assert.equal(getOrderPacking(db).plan.id, nextPlan.plan.id);
  assert.deepEqual(getOrderPacking(db).boxes.map(box => box.displayNumber), ['1', '2']);
});

test('분리 상자의 별도 배송지를 복사하고 후속 배송지 변경이 있으면 분리 되돌리기를 막는다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  await collect(db, [item(1, { quantity: 3, shippingAddress: { ...defaultAddress, tel1: '010-0000-1000' } })]);
  const initial = getOrderPacking(db);
  const save = (state, ...planOps) => reviseOrderPacking(db, { expectedVersion: state.version, planOps });
  const split = save(initial, { kind: 'seed', orderItemIds: [initial.orders[0].id] }, { kind: 'split', box: '1', quantities: [2, 1] });
  const delivery = reviseBoxDelivery(db, split.boxes[0].id, { expectedVersion: split.version, shipping: { detailedAddress: '201호' } });
  assert.ok(delivery.boxes.every(box => !box.canUndo));
  assert.equal(delivery.boxes[0].planOperation.undoBlocked, true);
  assert.throws(() => save(delivery, { kind: 'undo', box: '1-2' }), { status: 409 });
  assert.throws(() => save(delivery, { kind: 'merge', boxes: ['1-1', '1-2'] }), /따로 지정/);
  const resplit = save(delivery, { kind: 'split', box: '1-1', quantities: [1, 1] });
  assert.deepEqual(resplit.boxes.map(box => [box.displayNumber, box.shipping.detailedAddress]), [
    ['1-2', '101호'], ['1-1-1', '201호'], ['1-1-2', '201호'],
  ]);
  const [parent] = resplit.boxes[1].sourceBoxes;
  assert.deepEqual([parent.hasDeliveryOverride, parent.planOperation.undoBlocked], [true, true]);
  assert.doesNotMatch(JSON.stringify(resplit.plan.history), /201호|가상시/);
  const restored = save(resplit, { kind: 'undo', box: '1-1-1' });
  assert.deepEqual(restored.boxes.map(box => [box.displayNumber, box.shipping.detailedAddress]), [['1-2', '101호'], ['1-1', '201호']]);
  assert.ok(restored.boxes.every(box => !box.canUndo));
});
