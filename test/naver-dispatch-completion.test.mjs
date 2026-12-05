import assert from 'node:assert/strict';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { openDatabase } from '../lib/database.mjs';
import { getDispatchCompletion } from '../lib/dispatch-completion.mjs';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { CARRIERS, checkNaverDispatchBox, findNaverDispatchRun, importInvoiceFiles, invoiceDetail, refreshInvoiceStatus } from '../lib/invoices.mjs';
import { collectOrderIntake } from '../lib/order-intake.mjs';
import { getOrderPacking, registerOrderDispatch, reviseOrderPacking } from '../lib/order-packing.mjs';

const recipient = '가상 수취인', phone = '010-0000-0012';
const address = '서울 강남구 가상로 100', detailAddress = '101호';

function file(name, rows) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), '주문');
  return { originalname: name, buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) };
}

test('네이버 출고 확인은 한 상자의 주문만 조회하고 분리 배송의 대표 상자만 완료한다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const products = [2, 1].map((quantity, index) => ({ quantity, productName: '가상 제품 ' + index,
    productOrderId: '202611271234510' + index, orderId: '202611271234610' + index, status: 'PAYED', placeOrderStatus: 'NOT_YET',
    sourcePayload: { content: { productOrder: { shippingAddress: {
      name: recipient, tel1: phone, baseAddress: address, detailedAddress: detailAddress, zipCode: '01234',
    } } } },
  }));
  const [split, unrelated] = products;
  const remote = new Map();
  const queried = [];
  const naver = { listNewOrders: async () => ({ orders: products }), queryProductOrders: async ids => {
    queried.push(ids);
    return ids.map(id => remote.get(id));
  } };
  await collectOrderIntake(db, { naver });
  const initial = getOrderPacking(db);
  const byProduct = product => initial.orders.find(row => row.productOrderId === product.productOrderId).id;
  const packed = reviseOrderPacking(db, { expectedVersion: initial.version, removeBoxIds: [], boxes: [split, split, unrelated]
    .map(product => ({ items: [{ orderItemId: byProduct(product), quantity: 1 }] })) });
  const registered = registerOrderDispatch(db, { expectedVersion: packed.version, boxIds: packed.boxes.map(box => box.id), orderItemIds: [] });
  const boxIds = registered.dispatchBoxes.map(box => box.id);
  const [representative, secondary, other] = boxIds;
  const numbers = ['45682010001', '45682010002', '45682010003'];
  const imported = importInvoiceFiles(db, { sourceDate: registered.date, carrier: CARRIERS[0], naverFiles: [file('네이버 발송대기.xlsx', [
    ['상품주문번호', '주문번호', '상품명', '수량', '수취인명', '수취인연락처1', '통합배송지', '주문상태'],
    ...products.map(product => [product.productOrderId, product.orderId, product.productName, product.quantity, recipient, phone, address + ' ' + detailAddress, 'PAYED']),
  ])], courierFiles: [file('로젠 출력완료.xlsx', [
    ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'],
    ...boxIds.map((id, index) => [numbers[index], dispatchReference(registered.date, id), 1, '', 1, '16:00:00', recipient, phone, address + ' ' + detailAddress]),
  ])] });
  const runId = imported.run.id;
  assert.equal(findNaverDispatchRun(db, representative), runId);
  assert.equal(findNaverDispatchRun(db, secondary), runId);
  const updateRemote = (product, status, trackingNumber) => remote.set(product.productOrderId, { productOrderId: product.productOrderId,
    orderId: product.orderId, status, remainQuantity: product.quantity, recipient, phone, address, detailAddress,
    trackingNumber, deliveryCompanyCode: trackingNumber ? 'KGB' : '' });
  updateRemote(split, 'PAYED', '');
  updateRemote(unrelated, 'DELIVERING', numbers[2]);
  await refreshInvoiceStatus(db, runId, naver);
  const baseline = invoiceDetail(db, runId);
  const unrelatedState = detail => detail.items.find(item => item.productOrderId === unrelated.productOrderId);
  assert.equal(unrelatedState(baseline).registrationState, 'complete');
  assert.equal(getDispatchCompletion(db, boxIds).get(other).source, 'naver');
  queried.length = 0;

  await assert.rejects(checkNaverDispatchBox(db, secondary, naver, runId), { code: 'dispatch_naver_nonrepresentative' });
  assert.deepEqual(queried, []);
  const pending = await checkNaverDispatchBox(db, representative, naver, runId);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.completed, false);
  updateRemote(split, 'DELIVERING', numbers[1]);
  assert.equal((await checkNaverDispatchBox(db, representative, naver, runId)).status, 'conflict');
  updateRemote(split, 'DELIVERING', numbers[0]);
  const confirmed = await checkNaverDispatchBox(db, representative, naver, runId);
  assert.equal(confirmed.status, 'complete');
  assert.equal(confirmed.completed, true);
  assert.deepEqual(queried, Array.from({ length: 3 }, () => [split.productOrderId]));
  const after = invoiceDetail(db, runId);
  assert.equal(after.run.statusCheckedAt, baseline.run.statusCheckedAt);
  assert.deepEqual(unrelatedState(after).naverRegistration, unrelatedState(baseline).naverRegistration);
  const completions = getDispatchCompletion(db, boxIds);
  assert.equal(completions.get(representative).source, 'naver');
  assert.equal(completions.get(secondary).completedAt, null);
});
