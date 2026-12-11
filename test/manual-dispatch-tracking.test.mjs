import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { openDatabase } from '../lib/database.mjs';
import { orderHandlers } from '../lib/discord-order-tools.mjs';
import { getDispatchCompletion, setDispatchCompletion } from '../lib/dispatch-completion.mjs';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { readManualDispatchTracking, setManualDispatchTracking } from '../lib/manual-dispatch-tracking.mjs';
import { createManualOrder } from '../lib/order-intake.mjs';
import { getOrderPacking, registerOrderDispatch } from '../lib/order-packing.mjs';

const carrier = { code: 'KGB', name: '로젠택배' };
const number = '04568600123';
const request = (trackingNumber = number) => ({ carrierCode: carrier.code, trackingNumber, reason: '실물 라벨 확인' });

function setup(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  function carton() {
    const { order } = createManualOrder(db, { requestId: randomUUID(), paymentAmount: 12500,
      shipping: { recipient: '가상 수취인', phone: '010-0000-1970', baseAddress: '가상시 가상로 1' },
      product: { name: '가상 수동 상품', quantity: 1 } });
    const packed = getOrderPacking(db);
    const { date, dispatchBoxes: [box] } = registerOrderDispatch(db, { expectedVersion: packed.version, boxIds: [], orderItemIds: [order.id] });
    return { ...box, orderId: order.id, reference: dispatchReference(date, box.id) };
  }
  const evidence = {
    findCarrier: code => code === carrier.code ? carrier : null,
    readTracking: ids => readManualDispatchTracking(db, ids),
    findLabelClaims: () => new Set(),
    readBoxLabels: () => ({ state: 'none' }),
  };
  const link = (box, input = request()) => setManualDispatchTracking(db, box.id, input, evidence);
  return { db, carton, evidence, link };
}

test('실물 송장의 직접 연결은 고유 상자에 한 번 저장하고 출고 완료와 분리한다', t => {
  const { db, carton, evidence, link } = setup(t);
  const box = carton(), other = carton();
  const first = link(box);
  assert.equal(first.changed, true);
  assert.deepEqual([first.tracking.number, first.tracking.carrierCode, first.tracking.carrierName], [number, carrier.code, carrier.name]);
  assert.ok(first.tracking.linkedAt);
  assert.equal(first.tracking.reason, undefined);
  assert.equal(getDispatchCompletion(db, [box.id]).get(box.id).completedAt, null);
  assert.deepEqual(link(box, { ...request(), reason: '동일 번호 재시도' }), { ...first, changed: false });
  assert.equal(readManualDispatchTracking(db, [box.id]).get(box.id).reason, '실물 라벨 확인');
  assert.throws(() => link(box, request('04568600124')), { code: 'manual_tracking_existing' });
  assert.throws(() => link(other), { code: 'manual_tracking_duplicate' });
  assert.throws(() => link(other, request(4568600123)), { status: 400 });
  assert.throws(() => link(other, { ...request(), reason: '가'.repeat(201) }), { status: 400 });
  const completed = setDispatchCompletion(db, { boxIds: [box.id], completed: true }, { readTracking: evidence.readTracking });
  assert.deepEqual(completed.changedBoxIds, [box.id]);
  assert.equal(completed.boxes[0].source, 'manual');
  assert.deepEqual(link(box), { ...first, changed: false });
});

test('주소 검토 상태에서 자체 상자의 로젠 원본을 검증하고 다른 증거와 출고 상태를 보호한다', t => {
  const { db, carton, evidence, link } = setup(t);
  const box = carton(), other = carton();
  evidence.readTracking = () => new Map([[box.id, { needsReview: true }]]);
  evidence.findLabelClaims = () => new Set([box.reference]);
  evidence.readBoxLabels = () => ({ state: 'review' });
  assert.throws(() => link(box), { code: 'manual_tracking_label_uncertain' });
  evidence.readBoxLabels = () => ({ state: 'unique', number, carrierCode: carrier.code });
  assert.throws(() => link(box, request('04568600124')), { code: 'manual_tracking_existing' });
  evidence.findLabelClaims = () => new Set([box.reference, other.reference]);
  assert.throws(() => link(box), { code: 'manual_tracking_duplicate' });
  evidence.findLabelClaims = () => new Set([box.reference]);
  assert.equal(link(box).changed, true);
  assert.equal(getDispatchCompletion(db, [box.id]).get(box.id).completedAt, null);

  const cancel = db.prepare('UPDATE order_intake_items SET manual_canceled = ? WHERE id = ?');
  const separateNumber = request('04568600125');
  cancel.run(1, other.orderId);
  assert.throws(() => link(other, separateNumber), { code: 'manual_tracking_box_ineligible' });
  cancel.run(0, other.orderId);
  db.prepare("UPDATE order_dispatch_items SET shipment_type = 'exchange' WHERE dispatch_box_id = ?").run(other.id);
  assert.throws(() => link(other, separateNumber), { code: 'manual_tracking_box_ineligible' });
});

test('디스코드는 직원이 지정한 실물 송장만 조회한 수동 상자에 연결하고 완료를 호출하지 않는다', async () => {
  const { dispatchNumber, boxId } = { dispatchNumber: '20261211-001', boxId: 41 };
  const box = { id: boxId, dispatchNumber, canEnterManualTracking: true, productOrderIds: ['M-fixture'], channels: [{ provider: 'manual' }] };
  const options = { boxId, carrierCode: carrier.code, trackingNumber: number, reason: null };
  const calls = [];
  const api = async (path, input) => {
    calls.push({ path, input });
    if (path.startsWith('/api/dispatch-completion?')) return { boxes: [box] };
    assert.equal(path, `/api/dispatch-completion/${boxId}/manual-tracking`);
    assert.equal(input.method, 'POST');
    assert.deepEqual(input.body, { carrierCode: carrier.code, trackingNumber: number, reason: '직원이 디스코드에서 지정한 실물 송장' });
    return { boxId, tracking: { number, carrierCode: carrier.code, carrierName: carrier.name }, changed: true };
  };
  const handlers = text => orderHandlers({ text, api, json: (method, body) => ({ method, body }), applied: [] });
  const ask = message => handlers(`${dispatchNumber} 로젠 송장 ${number} ${message}`);
  const query = actions => actions.read_dispatch_boxes({ date: '2026-12-11', query: dispatchNumber, offset: 0 });
  const action = ask('연결해줘');
  await assert.rejects(() => action.link_manual_dispatch_tracking(options), /먼저 조회/);
  await query(action);
  await assert.rejects(() => action.link_manual_dispatch_tracking({ ...options, trackingNumber: '04568600124' }), /실제 송장번호/);
  const inquiry = ask('등록해도 돼?');
  await query(inquiry);
  await assert.rejects(() => inquiry.link_manual_dispatch_tracking(options), /실제 송장번호/);
  assert.equal((await action.link_manual_dispatch_tracking(options)).changed, true);
  assert.deepEqual(calls.filter(call => call.input).map(call => call.path), [`/api/dispatch-completion/${boxId}/manual-tracking`]);
});
