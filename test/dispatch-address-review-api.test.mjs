import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createApp } from './fixtures/business-app.mjs';
import { json, naverOrder } from './fixtures/dispatch-carryover.mjs';

const intake = '/api/order-intake';
const dispatch = intake + '/dispatch';
const packingPath = intake + '/packing';
const road = '서울특별시 강남구 테헤란로 123';
const lot = '서울특별시 강남구 역삼동 123-45';
const message = '경비실에 놓고 연락 주세요';
const privateValues = ['경비실', '가상 송장 수취인', '010-0000-9876', '12345', '4289#'];

async function fixture(t, inputs, getVerdicts) {
  const calls = [];
  const orders = inputs.map(({ baseAddress, detailedAddress, zipCode, phone = privateValues[2] }, index) => {
    const order = naverOrder(index + 1);
    const product = order.sourcePayload.content.productOrder;
    product.shippingAddress = { name: privateValues[1], tel1: phone, baseAddress, detailedAddress, zipCode };
    product.shippingMemo = '출입 ' + privateValues[4];
    return order;
  });
  const dispatchAddressClient = { responses: { async create(request) {
    const observations = JSON.parse(request.input);
    calls.push({ input: request.input, store: request.store, format: request.text.format.name });
    return { output_text: JSON.stringify({ items: observations.map(({ id }, index) => ({
      id, verdict: getVerdicts(calls.length)[index],
    })) }) };
  } } };
  const app = createApp({ databasePath: ':memory:', dispatchAddressClient, client: null, apiKey: '', discordConfig: null,
    naver: { listNewOrders: async () => ({ orders }), queryProductOrders: async () => [] } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); app.locals.db.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  async function read(path, options, expected = 200) {
    const response = await fetch(base + path, options);
    const body = await response.json();
    assert.equal(response.status, expected, `${path}: ${JSON.stringify(body)}`);
    return body;
  }
  await read(intake + '/collect', json('POST', {}));
  const find = (packing, index) => packing.orders.find(row => row.productOrderId === orders[index].productOrderId);
  const select = (packing, ...index) => ({ expectedVersion: packing.version, boxIds: [], orderItemIds: index.map(n => find(packing, n).id) });
  return { calls, read, find, select, db: app.locals.db, base };
}

test('출고 전 주소 형식을 확인해 정상 도로명·지번은 통과하고 의심 주소만 확인 뒤 등록한다', async t => {
  const h = await fixture(t, [
    { baseAddress: road, detailedAddress: '101호 출입 안내 4289#', zipCode: '12345' },
    { baseAddress: lot },
    { baseAddress: message, detailedAddress: '' },
  ], () => ['pass', 'pass', 'not_address']);
  const initial = await h.read(packingPath);
  assert.equal(initial.addressReviewEnabled, true);
  const checked = await h.read(dispatch + '/address-check', json('POST', h.select(initial, 0, 1, 2)));
  assert.equal(h.find(checked, 0).addressReview, undefined);
  assert.equal(h.find(checked, 1).addressReview, undefined);
  const pending = h.find(checked, 2);
  assert.match(pending.addressReview.addressKey, /^[a-f0-9]{64}$/);
  assert.match(pending.addressReview.reason, /주소|배송지/);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].store, false);
  assert.match(h.calls[0].input, /테헤란로 123/);
  assert.match(h.calls[0].input, /역삼동 123-45/);
  assert.match(h.calls[0].input, /101호/);
  assert.doesNotMatch(h.calls[0].input, /출입 안내/);
  for (const value of privateValues) assert.ok(!h.calls[0].input.includes(value), 'AI 입력에 원본 개인 정보가 있으면 안 됩니다.');

  const rejected = await h.read(dispatch, json('POST', h.select(checked, 0, 1, 2)), 409);
  assert.equal(rejected.code, 'dispatch_address_review_required');
  assert.deepEqual(rejected.addressReviews.map(row => row.orderItemId), [pending.id]);
  assert.equal(h.db.prepare('SELECT count(*) AS count FROM active_dispatch_boxes').get().count, 0);
  const normal = await h.read(dispatch, json('POST', h.select(checked, 0, 1)));
  assert.equal(normal.registeredCount, 2);
  const latest = await h.read(packingPath);
  const confirmed = await h.read(dispatch + '/address-confirm', json('POST', {
    expectedVersion: latest.version, orderItemId: pending.id, addressKey: pending.addressReview.addressKey,
  }));
  assert.equal(h.find(confirmed, 2).addressReview, undefined);
  assert.equal((await h.read(dispatch, json('POST', h.select(confirmed, 2)))).registeredCount, 1);
  assert.equal(h.calls.length, 1);
  const event = h.db.prepare("SELECT outcome FROM work_audit WHERE action = 'dispatch.address.confirm'").get();
  assert.equal(event.outcome, 'success');
});

test('전화번호는 서버에서 형식만 검증하고 주소 모델에는 전송하지 않는다', async t => {
  const h = await fixture(t, [
    { baseAddress: road, phone: '0502-0000-9876' },
    { baseAddress: lot, phone: '+82 (0)2-345-6789' },
    { baseAddress: road, phone: '010-123' },
  ], call => call === 1 ? ['pass', 'pass'] : ['pass']);
  const initial = await h.read(packingPath);
  const invalid = h.find(initial, 2);
  assert.equal(h.find(initial, 0).phoneIssue, undefined);
  assert.equal(h.find(initial, 1).phoneIssue, undefined);
  assert.match(invalid.phoneIssue, /전화번호 형식/);
  await h.read(dispatch, json('POST', h.select(initial, 2)), 400);
  assert.equal(h.calls.length, 0);
  const checked = await h.read(dispatch + '/address-check', json('POST', h.select(initial, 0, 1)));
  assert.equal(checked.orders.filter(order => order.addressReview).length, 0);
  assert.equal((await h.read(dispatch, json('POST', h.select(checked, 0, 1)))).registeredCount, 2);
  assert.equal(h.calls.length, 1);
  assert.doesNotMatch(h.calls[0].input, /0502|9876|345-6789|010-123/);
  const saved = (await h.read(intake + '?view=management')).orders.find(order => order.id === invalid.id);
  await h.read(intake + '/orders/' + saved.id + '/delivery', json('PATCH', {
    expected: saved.reviewVersion, shipping: { phone: '010-1234-7654' },
  }));
  const updated = await h.read(packingPath);
  assert.equal(h.find(updated, 2).phoneIssue, undefined);
  assert.equal((await h.read(dispatch, json('POST', h.select(updated, 2)))).registeredCount, 1);
  assert.equal(h.calls.length, 1);
});

test('직원이 의심 주소를 수정하면 새 주소를 다시 검사하고 이전 확인 근거를 사용할 수 없다', async t => {
  const h = await fixture(t, [{ baseAddress: message, detailedAddress: '' }],
    call => call === 1 ? ['not_address'] : ['pass']);
  const initial = await h.read(packingPath);
  const blocked = await h.read(dispatch, json('POST', h.select(initial, 0)), 409);
  const [review] = blocked.addressReviews;
  const orders = await h.read(intake + '?view=management');
  await h.read(intake + '/orders/' + review.orderItemId + '/delivery', json('PATCH', {
    expected: orders.orders[0].reviewVersion, shipping: { baseAddress: road, detailedAddress: '305호' },
  }));
  const updated = await h.read(packingPath);
  await h.read(dispatch + '/address-confirm', json('POST', {
    expectedVersion: updated.version, orderItemId: review.orderItemId, addressKey: review.addressKey,
  }), 409);
  assert.equal((await h.read(dispatch, json('POST', h.select(updated, 0)))).registeredCount, 1);
  assert.equal(h.calls.length, 2);
});
