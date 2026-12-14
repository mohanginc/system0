import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../lib/database.mjs';
import { confirmDispatchAddress, dispatchAddressReview, reviewDispatchAddresses } from '../lib/dispatch-address-review.mjs';

const road = {
  baseAddress: '서울특별시 강남구 테헤란로 427', detailedAddress: '601호 출입 번호 9821#',
  name: '가상수취인', tel1: '010-9876-5432', zipCode: '06211', memo: '택배 메모 비밀값',
};
const anotherRoad = { ...road, baseAddress: '부산광역시 부산진구 중앙대로 100', detailedAddress: '301호', zipCode: '47221' };
const parcel = { ...road, baseAddress: '경기도 양평군 양서면 용담리 산 2-1번지', detailedAddress: '', zipCode: '' };
const instructions = { ...road, baseAddress: '전화 주시면 위치를 알려드립니다' };
const target = { orderItemId: 1 };
const mock = action => ({ responses: { create: action } });
const reply = items => ({ output_text: JSON.stringify({ items }) });

test('도로명·지번의 주소 부분만 보내고 근거 없는 정상 주소 보류를 무시한다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const requests = [];
  const client = mock(async request => {
    requests.push(request);
    const items = JSON.parse(request.input);
    return reply(items.map(({ id }) => ({ id, verdict: id === 2 ? 'incomplete_address' : 'not_address' })));
  });
  await reviewDispatchAddresses(db, [road, anotherRoad, parcel, instructions, road], client, 'mock');
  await reviewDispatchAddresses(db, [road, anotherRoad, parcel, instructions], client, 'mock');
  assert.equal(requests.length, 1);
  const [{ input, store }] = requests;
  assert.equal(store, false);
  assert.doesNotMatch(input, /9821|06211|47221|수취인|9876|택배 메모|알려드립니다|출입 번호/);
  assert.deepEqual(JSON.parse(input), [
    { id: 0, basePattern: 'road', postalCodeFormat: 'valid', distinctRegionLocations: false, hasStructuredUnit: true,
      baseAddress: '서울특별시 강남구 테헤란로 427', detailedUnit: '601호' },
    { id: 1, basePattern: 'road', postalCodeFormat: 'valid', distinctRegionLocations: false, hasStructuredUnit: true,
      baseAddress: '부산광역시 부산진구 중앙대로 100', detailedUnit: '301호' },
    { id: 2, basePattern: 'parcel', postalCodeFormat: 'missing', distinctRegionLocations: false, hasStructuredUnit: false,
      baseAddress: '경기도 양평군 양서면 용담리 산 2-1번지' },
    { id: 3, basePattern: 'instructions_only', postalCodeFormat: 'valid', distinctRegionLocations: false, hasStructuredUnit: true },
  ]);
  assert.deepEqual([road, anotherRoad, parcel, instructions].map(address => dispatchAddressReview(db, address, target).status),
    ['pass', 'pass', 'pass', 'review']);
});

test('기본주소에 섞인 연락처·수취인·출입 안내를 전달하지 않고 출처가 불명확한 조각도 생략한다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const addresses = [
    { ...road, baseAddress: road.baseAddress + ' (가상수취인 010-9876-5432 / 공동현관 8855#)',
      detailedAddress: '102동 601호 도어락 9922#' },
    { ...road, baseAddress: '서울특별시 수령구 가상로 333', name: '수령구', detailedAddress: '202호' },
    { ...road, baseAddress: '연락주세요 서울특별시 강남구 테헤란로 778', detailedAddress: '507호' },
    { ...road, baseAddress: '서울특별시 강남구 테헤란로 010-3456-7865', detailedAddress: '507호' },
    { ...road, baseAddress: '서울특별시 강남구 테헤란로 010 2345 7890', detailedAddress: '507호' },
    { ...road, baseAddress: '서울특별시 강남구 테헤란로 203', detailedAddress: '현관 7766# 701호' },
    { ...road, baseAddress: '서울특별시 01000001234구 테헤란로 123', detailedAddress: '507호' },
    { ...road, baseAddress: '서울특별시 강남구 현관비번2468로 123', detailedAddress: '507호' },
    { ...road, baseAddress: '서울특별시 010시 8888구 가상로 3333', tel2: '010-8888-3333', detailedAddress: '507호' },
    { ...road, baseAddress: '서울특별시 강남구 테헤란로 0502-1234 5678', detailedAddress: '507호' },
    { ...road, baseAddress: '서울특별시 강남구 테헤란로 0502 2222 3333', detailedAddress: '507호' },
    { ...road, baseAddress: '서울특별시 김민수구 가상로 222', name: '김-민수', detailedAddress: '507호' },
  ];
  let captured;
  await reviewDispatchAddresses(db, addresses, mock(async request => {
    captured = request.input;
    return reply(JSON.parse(request.input).map(({ id }) => ({ id, verdict: 'pass' })));
  }), 'mock');
  assert.doesNotMatch(captured, /가상수취인|9876|5432|8855|공동현관|도어락|9922|수령구|333|연락주세요|778|010|3456|7865|2345|7890|7766|701호|2468|8888|0502|5678|김민수/);
  const rows = JSON.parse(captured);
  assert.equal(rows[0].baseAddress, '서울특별시 강남구 테헤란로 427');
  assert.equal(rows[0].detailedUnit, '102동 601호');
  assert.ok(rows.slice(1, 5).every(row => row.baseAddress === undefined && row.detailedUnit === undefined));
  assert.equal(rows[5].baseAddress, '서울특별시 강남구 테헤란로 203');
  assert.equal(rows[5].detailedUnit, undefined);
  assert.ok(rows.slice(6).every(row => row.baseAddress === undefined && row.detailedUnit === undefined));
});

test('형식 오류와 서로 다른 주소는 검토하며 직원 확인은 해당 주문이나 상자와 원래 주소에만 적용한다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const wrongPostalCode = { ...road, zipCode: '한글' };
  const conflict = { ...road, baseAddress: road.baseAddress + ' / ' + anotherRoad.baseAddress };
  const data = [wrongPostalCode, conflict, road];
  await reviewDispatchAddresses(db, data, mock(async request => reply(JSON.parse(request.input).map(row => ({
    id: row.id, verdict: row.distinctRegionLocations ? 'conflicting_address' : 'postal_code_format',
  })))), 'mock');
  const review = dispatchAddressReview(db, wrongPostalCode, target);
  assert.equal(review.status, 'review');
  assert.match(review.reason, /우편번호/);
  assert.match(dispatchAddressReview(db, conflict, target).reason, /서로 다른 지역/);
  assert.equal(dispatchAddressReview(db, road, target).status, 'pass');

  assert.throws(() => confirmDispatchAddress(db, road, target, review.addressKey), { status: 409 });
  const confirmed = confirmDispatchAddress(db, wrongPostalCode, target, review.addressKey);
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.reason, review.reason);
  assert.ok(Date.parse(confirmed.confirmedAt));
  assert.deepEqual(confirmDispatchAddress(db, wrongPostalCode, target, review.addressKey), confirmed);
  for (const anotherTarget of [{ orderItemId: 2 }, { boxId: 1 }]) {
    assert.equal(dispatchAddressReview(db, wrongPostalCode, anotherTarget).status, 'review');
  }
  const edited = { ...wrongPostalCode, detailedAddress: '701호' };
  assert.equal(dispatchAddressReview(db, edited, target), undefined);
  assert.throws(() => confirmDispatchAddress(db, edited, target, review.addressKey), { status: 409 });
});

test('LLM 오류에도 온전한 주소는 통과하고 의심 주소는 확인·재검토로 풀 수 있다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const suspectPostalCode = { ...anotherRoad, zipCode: '형식오류' };
  const addresses = [road, parcel, instructions, suspectPostalCode];
  await reviewDispatchAddresses(db, addresses, null, 'mock');
  assert.equal(dispatchAddressReview(db, road, target), undefined);
  await reviewDispatchAddresses(db, addresses, mock(async () => reply([])), 'mock');
  assert.equal(dispatchAddressReview(db, road, target).status, 'pass');
  assert.equal(dispatchAddressReview(db, parcel, target).status, 'pass');
  const failed = dispatchAddressReview(db, instructions, target);
  assert.match(failed.reason, /검토를 완료하지 못했습니다/);
  assert.equal(failed.status, 'review');
  assert.equal(dispatchAddressReview(db, suspectPostalCode, target).status, 'review');
  const approved = confirmDispatchAddress(db, instructions, target, failed.addressKey);
  await reviewDispatchAddresses(db, addresses, mock(async request => reply(
    JSON.parse(request.input).map(({ id }) => ({ id, verdict: 'pass' })),
  )), 'mock');
  assert.deepEqual(dispatchAddressReview(db, instructions, target), approved);
  assert.equal(dispatchAddressReview(db, suspectPostalCode, target).status, 'pass');
  assert.deepEqual(db.prepare("SELECT status FROM llm_calls WHERE purpose_code = 'dispatch_addresses' ORDER BY id")
    .all().map(row => row.status), ['failed', 'succeeded']);
});
