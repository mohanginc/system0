import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../lib/database.mjs';
import { invoiceAddressVerdict, reviewInvoiceAddresses } from '../lib/invoice-address-review.mjs';
import { reviewDispatchAddresses } from '../lib/dispatch-address-review.mjs';
import { entrySpans, phoneSpans, scrubEntry, maskPhones, stripAddressExtras } from '../lib/private-contact.mjs';
import { destination } from './fixtures/dispatch-carryover.mjs';

const address = [destination.baseAddress, destination.detailedAddress].join(' ');

test('연락처의 끝 네 자리만 가리고 주문·송장번호와 원본 위치는 유지한다', () => {
  const text = '☎ 010-0000-1234 / 0502 1234 4567 / 02-123-8989 / +82 10 1234 5678 / 01012345678 / ０１０－１２３４－５６７８';
  const masked = '☎ 010-0000-**** / 0502 1234 **** / 02-123-**** / +82 10 1234 **** / 0101234**** / ０１０－１２３４－****';
  assert.equal(maskPhones(text), masked);
  assert.equal(maskPhones(masked), masked);
  assert.deepEqual(phoneSpans(text).map(({ start, end }) => text.slice(start, end)), text.slice(2).split(' / '));
  const other = '202612240101234567 45689000004 20261224-011 #1234';
  assert.equal(scrubEntry(maskPhones(other)), other);
});

test('출입번호만 가리고 이어지는 주문 수량을 보존한다', () => {
  for (const [marker, code] of [['공동 현관', '00종4561'], ['도어락', '#0807*'], ['비번', '4835#'],
    ['출입 번호', '8042'], ['현관종', '3298'], ['공동현관 비밀번호는', '*1234#'], ['', '*1234#']]) {
    const text = [marker, code, '2개 주문 등록'].join(' ');
    assert.equal(scrubEntry(text), [marker, '****', '2개 주문 등록'].join(' '));
    assert.deepEqual(entrySpans(text).map(({ start, end }) => text.slice(start, end)), [code]);
    assert.equal(stripAddressExtras(address + ' ' + text), address);
  }
});

test('주소 검토 요청에서는 양쪽 출입정보·연락처·메모를 제거하고 비교 근거가 사라진 쌍은 승인하지 않는다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const requests = [];
  const client = { responses: { async create(request) {
    const input = JSON.parse(request.input);
    requests.push({ input, store: request.store });
    return { output_text: JSON.stringify({ items: input.map(({ id }) => ({ id, verdict:
      request.text.format.name === 'dispatch_addresses' ? 'pass' : 'same' })) }) };
  } } };
  const raw = { courierAddress: address + ' (' + destination.name + ' ' + destination.tel1 + ')',
    dispatchAddress: address + ' 공동현관 *8529# 문앞', recipient: destination.name, phone: destination.tel1, memo: '보호할 내용' };
  const saved = structuredClone(raw);
  const pairs = new Map([
    ['empty', { ...raw, courierAddress: destination.tel1 }],
    ['both', raw],
    ['lateUnit', { ...raw, courierAddress: [destination.baseAddress, destination.tel1, destination.detailedAddress].join(' ') }],
    ['invalid', { ...raw, dispatchAddress: '현관 비번 4567' }],
    ['note', { courierAddress: address + ' 배송메모 부재시 경비실', dispatchAddress: address + ' ' + destination.tel1 }],
  ]);
  await reviewInvoiceAddresses(db, pairs, client, 'mock');
  assert.deepEqual(requests[0], { store: false, input: [0, 1].map(id => ({ id, courierAddress: address, dispatchAddress: address })) });
  assert.deepEqual(raw, saved);
  for (const key of ['empty', 'lateUnit', 'invalid']) assert.equal(invoiceAddressVerdict(db, key), 'uncertain');
  for (const key of ['both', 'note']) assert.equal(invoiceAddressVerdict(db, key), 'same');
  await reviewDispatchAddresses(db, [{ ...destination, detailedAddress: destination.detailedAddress + ' 출입번호 5248#' }], client, 'mock');
  assert.equal(requests[1].input[0].detailedUnit, destination.detailedAddress);
  assert.equal(requests[1].input[0].baseAddress, destination.baseAddress);
  assert.doesNotMatch(JSON.stringify(requests), /8529|5248|4567|1234|보호할 내용|수취인|전화|경비실/);
});

test('배송지 비교 전송을 전부 차단한 묶음도 검토로 남기고 뒤의 정상 묶음을 처리한다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const invalid = { courierAddress: destination.tel1, dispatchAddress: address };
  const pairs = new Map(Array.from({ length: 20 }, (_, i) => ['held-' + i, invalid]));
  pairs.set('next', { courierAddress: address, dispatchAddress: address });
  const calls = [];
  await reviewInvoiceAddresses(db, pairs, { responses: { async create(request) {
    calls.push(JSON.parse(request.input));
    return { output_text: JSON.stringify({ items: [{ id: 0, verdict: 'same' }] }) };
  } } }, 'mock');
  assert.deepEqual(calls, [[{ id: 0, courierAddress: address, dispatchAddress: address }]]);
  for (let i = 0; i < 20; i++) assert.equal(invoiceAddressVerdict(db, 'held-' + i), 'uncertain');
  assert.equal(invoiceAddressVerdict(db, 'next'), 'same');
});
