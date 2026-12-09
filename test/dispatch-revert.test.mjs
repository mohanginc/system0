import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { listWorkAuditByOrder } from '../lib/work-audit.mjs';
import { days, destination, json, launchScenario, multipart, naverOrder, workbook, workbookRows } from './fixtures/dispatch-carryover.mjs';

const date = days.d;
const intake = '/api/order-intake';
const packingPath = intake + '/packing';
const dispatchPath = intake + '/dispatch';
const revertPath = dispatchPath + '/revert';
const labelsPath = '/api/shipping/logen-export?date=' + date;
const boardPath = '/api/shipping/board?date=' + date;
const invoicePath = '/api/invoices';
const tracking = ['45687501001', '45687501002', '45687501003'];
const numbers = (rows, header) => rows.map(row => row[header.indexOf('주문번호')]);
const ref = box => dispatchReference(date, box.id);
const item = orderItemId => ({ orderItemId, quantity: 1 });

function courier(rows) {
  return workbook('가상 로젠 출력완료.xlsx', [
    ['운송장번호', '주문번호', '차수', '수취인명', '전화번호', '주소'],
    ...rows.map(([number, box]) => [number, ref(box), 1, destination.name, destination.tel1,
      destination.baseAddress + ' ' + destination.detailedAddress]),
  ]);
}

test('웹과 디스코드에서 출고 등록을 되돌리고 합포장·분리배송을 다시 등록한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T01:00:00.000Z') });
  const firstProduct = naverOrder(1);
  const orders = [firstProduct, naverOrder(2, { orderId: firstProduct.orderId }), naverOrder(3, { quantity: 2 }), naverOrder(4)];
  const { app, read, web, bot } = await launchScenario(t, { naver: {
    async listNewOrders() { return { orders }; },
    async queryProductOrders(ids) {
      return orders.filter(order => ids.includes(order.productOrderId)).map(order => ({
        productOrderId: order.productOrderId, orderId: order.orderId, status: 'PAYED', remainQuantity: order.quantity,
        recipient: destination.name, phone: destination.tel1, address: destination.baseAddress, detailAddress: destination.detailedAddress,
        deliveryCompanyCode: '', trackingNumber: '',
      }));
    },
  } });
  const bytes = async path => Buffer.from(await (await web(path)).arrayBuffer());
  const readRefs = data => {
    const [header, ...rows] = workbookRows(data);
    return numbers(rows, header).sort();
  };
  const match = file => read(invoicePath + '/import', multipart({ sourceDate: date, deliveryCompanyCode: 'KGB' }, [
    ['courierFiles', file],
  ]), 201);
  const botRevert = (box, verify) => bot(`${box.dispatchNumber} 상자를 주문 관리로 돌려보내줘.`, [
    ['revert_order_dispatch', { dispatchNumber: box.dispatchNumber, boxId: null }],
    verify,
  ]);

  await read(intake + '/collect', json('POST', {}));
  const before = await read(packingPath);
  const [first, second, split, linked] = orders.map(({ productOrderId }) => before.orders.find(row => row.productOrderId === productOrderId).id);
  const packed = await read(packingPath, json('PATCH', { expectedVersion: before.version, removeBoxIds: [], boxes: [
    { items: [item(first), item(second)] }, { items: [item(split)] }, { items: [item(split)] },
  ] }));
  const shipTo = { recipient: '가상 분리 수취인', baseAddress: '서울 가상구 이사로 22', detailedAddress: '202호' };
  const addressed = await read(`${packingPath}/boxes/${packed.boxes[1].id}/delivery`, json('PATCH', { expectedVersion: packed.version, shipping: shipTo }));
  const dispatch = await read(dispatchPath, json('POST', { expectedVersion: addressed.version,
    boxIds: addressed.boxes.map(box => box.id), orderItemIds: [linked] }));
  const [combinedBox, splitBox, otherSplitBox, linkedBox] = dispatch.dispatchBoxes;
  assert.equal(dispatch.registeredCount, 4);
  const originalLogen = await bytes(labelsPath);
  assert.deepEqual(readRefs(originalLogen), dispatch.dispatchBoxes.map(ref).sort());
  const originalMatch = await match(courier([[tracking[0], linkedBox]]));
  const oldInvoice = `${invoicePath}/${originalMatch.run.id}`;
  await read(oldInvoice + '/check', json('POST', {}));
  const archived = await bytes(oldInvoice + '/export');
  const linkedOrderId = orders.at(-1).productOrderId;
  assert.deepEqual(workbookRows(archived).slice(1).map(row => [row[0], row[3]]), [[linkedOrderId, tracking[0]]]);

  const initialBoard = await read(boardPath);
  const actionable = initialBoard.registered.groups.flatMap(group => group.shipments)
    .filter(row => row.canRevertDispatch).map(row => row.boxId).sort();
  assert.deepEqual(actionable, [combinedBox.id, splitBox.id, otherSplitBox.id].sort());
  const denied = await read(revertPath, json('POST', { boxId: linkedBox.id }), 409);
  assert.match(denied.error, /송장/);
  await botRevert(linkedBox, result => {
    assert.equal(result.ok, false);
    assert.match(result.reason || result.error, /송장/);
    return '송장이 연결되어 되돌릴 수 없습니다.';
  });

  const returned = await read(revertPath, json('POST', { boxId: splitBox.id }));
  assert.deepEqual([returned.dispatchNumber, returned.restoredQuantity], [splitBox.dispatchNumber, 1]);
  const repeat = await read(revertPath, json('POST', { dispatchNumber: splitBox.dispatchNumber }), 409);
  assert.match(repeat.error, /이미/);
  await botRevert(combinedBox, result => {
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual([result.dispatchNumber, result.restoredQuantity], [combinedBox.dispatchNumber, 2]);
    return '선택한 합포장 상자를 주문 수집 및 관리로 돌려보냈습니다.';
  });

  const changed = await read(boardPath);
  assert.deepEqual(changed.registered.boxes.map(box => box.id), [otherSplitBox.id, linkedBox.id]);
  assert.deepEqual(readRefs(await bytes(labelsPath)), [ref(otherSplitBox), ref(linkedBox)].sort());
  const managed = await read(intake + '?view=management&workDate=' + date);
  assert.equal(managed.orders.find(order => order.id === split).registeredQuantity, 1);
  assert.ok(managed.orders.filter(order => [first, second].includes(order.id)).every(order => order.registeredQuantity === 0));
  const restored = await read(packingPath);
  const restoredSplit = restored.boxes.find(box => box.items[0].orderItemId === split);
  assert.deepEqual(restoredSplit.items, [item(split)]);
  assert.equal(restoredSplit.hasDeliveryOverride, true);
  assert.equal(restoredSplit.shipping.baseAddress, shipTo.baseAddress);
  const restoredCombined = restored.boxes.find(box => box.items.length === 2);
  assert.deepEqual(restoredCombined.items, [item(first), item(second)]);
  const registeredAgain = await read(dispatchPath, json('POST', { expectedVersion: restored.version,
    boxIds: [restoredCombined.id, restoredSplit.id], orderItemIds: [] }));
  const [newCombined, newSplit] = registeredAgain.dispatchBoxes;
  assert.ok(registeredAgain.dispatchBoxes.every(box => dispatch.dispatchBoxes.every(old => old.dispatchNumber !== box.dispatchNumber)));
  assert.deepEqual(readRefs(await bytes(labelsPath)), [otherSplitBox, linkedBox, newCombined, newSplit].map(ref).sort());

  const retiredAndCurrent = courier([[tracking[1], combinedBox], [tracking[2], newCombined]]);
  const rematched = await match(retiredAndCurrent);
  const rematch = await read(`${invoicePath}/${rematched.run.id}/check`, json('POST', {}));
  assert.ok(rematch.issues.some(issue => issue.kind === 'reverted_dispatch'));
  assert.equal(rematch.fileActions.pendingCount, 2, JSON.stringify({
    issues: rematch.issues.map(({ kind, message, internalId }) => ({ kind, message, internalId })),
    items: rematch.items.map(({ productOrderId, decision, registrationState, trackingNumber }) => ({
      productOrderId, decision, registrationState, trackingNumber,
    })),
  }));
  const refreshed = await bytes(`${invoicePath}/${rematch.run.id}/export`);
  assert.deepEqual(workbookRows(refreshed).slice(1).map(row => [row[0], row[3]]).sort(),
    orders.slice(0, 2).map(order => [order.productOrderId, tracking[2]]).sort());
  const naverFile = workbook('가상 네이버 발송대기.xlsx', [
    ['상품주문번호', '주문번호', '상품명', '수량', '수취인명', '수취인연락처1', '통합배송지', '주문상태'],
    ...orders.slice(0, 2).map(order => [order.productOrderId, order.orderId, order.productName, 1, destination.name,
      destination.tel1, destination.baseAddress + ' ' + destination.detailedAddress, 'PAYED']),
  ]);
  const twoFile = await read(invoicePath + '/import', multipart({ sourceDate: date, deliveryCompanyCode: 'KGB' },
    [['naverFiles', naverFile], ['courierFiles', retiredAndCurrent]]), 201);
  assert.ok(twoFile.issues.some(issue => issue.kind === 'reverted_dispatch'));
  assert.ok(twoFile.items.every(row => row.trackingNumber !== tracking[1]));
  assert.deepEqual(await bytes(oldInvoice + '/download'), archived);
  assert.deepEqual(readRefs(originalLogen), dispatch.dispatchBoxes.map(ref).sort());
  const audit = order => listWorkAuditByOrder(app.locals.db, order.productOrderId).filter(event => event.action === 'dispatch.register.revert')
    .map(event => [event.source, event.outcome]);
  assert.deepEqual(audit(orders[0]), [['discord', 'success']]);
  assert.deepEqual(audit(orders[1]), [['discord', 'success']]);
  assert.deepEqual(audit(orders[2]), [['web', 'success'], ['web', 'failed']]);
  assert.deepEqual(audit(orders[3]), [['web', 'failed'], ['discord', 'failed']]);
});
