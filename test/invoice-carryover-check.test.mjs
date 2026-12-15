import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { destination, json, launchScenario, multipart, naverOrder, workbook, workbookRows } from './fixtures/dispatch-carryover.mjs';

const saturday = '2026-12-12', sunday = '2026-12-13', monday = '2026-12-14';
const clock = (date, hour) => Date.parse(date + 'T' + hour + ':00:00+09:00');
const intake = '/api/order-intake';
const checkDate = '/api/invoices/check-date';
const logen = ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'];

async function weekend(t) {
  t.mock.timers.enable({ apis: ['Date'], now: clock(saturday, '08') });
  const source = [], remote = new Map(), calls = [];
  const naver = {
    listNewOrders: async () => ({ orders: source }),
    confirmProductOrders: async ids => ({ confirmedIds: ids }),
    queryProductOrders: async ids => {
      calls.push(ids);
      return ids.map(id => remote.get(id)).filter(Boolean);
    },
  };
  const h = await launchScenario(t, { naver });
  const advance = (date, hour = '08') => t.mock.timers.setTime(clock(date, hour));
  async function register(date, serials) {
    advance(date);
    const orders = serials.map(serial => naverOrder(serial, { date }));
    source.splice(0, source.length, ...orders);
    await h.read(intake + '/collect', json('POST', { workDate: date, lookbackDays: 7 }));
    const packing = await h.read(intake + '/packing');
    const orderItemIds = orders.map(order => packing.orders.find(row => row.productOrderId === order.productOrderId).id);
    const { dispatchBoxes } = await h.read(intake + '/dispatch', json('POST', { expectedVersion: packing.version, boxIds: [], orderItemIds }));
    return dispatchBoxes.map((box, index) => ({ ...box, date, order: orders[index], number: String(45699001230 + serials[index]) }));
  }
  async function match(sourceDate, boxes) {
    const file = workbook('로젠-출력완료.xlsx', [logen, ...boxes.map(box => [
      box.number, dispatchReference(box.date, box.id), 1, '', 1, '08:00:00',
      destination.name, destination.tel1, destination.baseAddress + ' ' + destination.detailedAddress,
    ])]);
    return h.read('/api/invoices/import', multipart({ sourceDate, deliveryCompanyCode: 'KGB' }, [['courierFiles', file]]), 201);
  }
  function status(box, state = 'DELIVERING', overrides = {}) {
    const trackingNumber = state === 'PAYED' ? '' : box.number;
    remote.set(box.order.productOrderId, { ...box.order, status: state, remainQuantity: 1, trackingNumber,
      deliveryCompanyCode: trackingNumber ? 'KGB' : '', recipient: destination.name, phone: destination.tel1,
      address: destination.baseAddress, detailAddress: destination.detailedAddress, ...overrides });
  }
  async function board() {
    return (await h.read('/api/shipping/board?date=' + monday)).fulfillment.boxes;
  }
  return { ...h, advance, register, match, status, board, calls };
}

test('이미 배송된 네이버 주문은 송장이 일치하면 수취 정보 차이와 관계없이 이월 목록과 업로드 엑셀에서 빠진다', async t => {
  const h = await weekend(t);
  const boxes = await h.register(sunday, [11, 12, 13, 14, 15, 16]);
  const [entryMemo, privateContact, otherOrder, otherCarrier, otherNumber, pending] = boxes;
  const matched = await h.match(sunday, boxes);
  const run = '/api/invoices/' + matched.run.id;
  h.advance(monday);
  assert.equal((await h.board()).length, boxes.length);

  h.status(entryMemo, 'DELIVERING', { detailAddress: destination.detailedAddress + ' (공동출입 1234*)' });
  h.status(privateContact, 'DELIVERED', { recipient: '', phone: '', address: '', detailAddress: '' });
  h.status(otherOrder, 'DELIVERED', { orderId: pending.order.orderId });
  h.status(otherCarrier, 'DELIVERED', { deliveryCompanyCode: 'CJGLS' });
  h.status(otherNumber, 'DELIVERED', { trackingNumber: '45699009999' });
  h.status(pending, 'PAYED');

  const checkedBox = await h.read('/api/dispatch-completion/' + entryMemo.id + '/naver-check', json('POST', {}));
  assert.equal(checkedBox.completed, true);
  assert.deepEqual(h.calls.at(-1), [entryMemo.order.productOrderId]);
  const checked = await h.read(run + '/check', json('POST', {}));
  const states = new Map(checked.items.map(item => [item.productOrderId, item.registrationPrecheck]));
  assert.deepEqual(boxes.map(box => states.get(box.order.productOrderId)),
    ['complete', 'complete', 'conflict', 'conflict', 'conflict', 'pending']);
  assert.deepEqual((await h.board()).map(box => box.id).sort(), [otherOrder.id, otherCarrier.id, otherNumber.id, pending.id].sort());

  const file = await h.web(run + '/file', json('POST', { mode: 'export', expectedVersion: checked.viewVersion }));
  const rows = workbookRows(await file.arrayBuffer(), '발송처리').slice(1);
  assert.deepEqual(rows.map(row => [row[0], row[3]]), [[pending.order.productOrderId, pending.number]]);
});

test('일요일 작업의 등록 확인에서 토요일 보류 송장만 찾아 조회하고 웹과 봇에 같은 결과를 남긴다', async t => {
  const h = await weekend(t);
  const [carryover, previouslyConfirmed, noResponse] = await h.register(saturday, [1, 2, 3]);
  const separate = await h.match(saturday, [carryover, previouslyConfirmed, noResponse]);
  h.status(previouslyConfirmed);
  await h.read('/api/dispatch-completion/' + previouslyConfirmed.id + '/naver-check', json('POST', {}));
  const [latest, noTracking] = await h.register(sunday, [4, 5]);
  h.advance(monday);
  const current = await h.match(sunday, [latest]);
  h.status(carryover);
  h.status(latest, 'PAYED');
  h.calls.length = 0;

  const result = await h.read(checkDate, json('POST', { date: sunday }));
  assert.deepEqual(result.results.map(run => run.runId), [current.run.id]);
  assert.ok(result.runIds.includes(separate.run.id));
  assert.deepEqual(result.boxSummary, { complete: 1, pending: 1, conflict: 0, failed: 1 });
  assert.equal(result.boxes.find(box => box.boxId === carryover.id).status, 'complete');
  assert.equal(result.boxes.find(box => box.boxId === noResponse.id).status, 'failed');
  assert.ok(result.errors.some(error => error.boxId === noResponse.id && error.error.includes('누락')));
  assert.deepEqual(h.calls.flat().sort(), [latest, noResponse, carryover].map(box => box.order.productOrderId).sort());
  assert.deepEqual((await h.board()).map(box => box.id).sort(), [latest.id, noTracking.id, noResponse.id].sort());

  h.advance(monday, '09');
  h.status(latest); h.status(noResponse);
  h.calls.length = 0;
  await h.bot('12월 13일 네이버 송장 등록 확인하고 아직 남은 이전 출고 주문도 확인해줘.', [
    ['check_invoice_registration', { runId: null, date: sunday, includeCarryover: true }],
    result => {
      assert.deepEqual(result.boxSummary, { complete: 2, pending: 0, conflict: 0, failed: 0 });
      assert.deepEqual(result.boxes.map(box => box.boxId).sort(), [latest.id, noResponse.id].sort());
      return '네이버와 같은 송장 두 상자를 확인했습니다.';
    },
  ]);
  assert.deepEqual(h.calls.flat().sort(), [latest.order.productOrderId, noResponse.order.productOrderId].sort());
  assert.deepEqual((await h.board()).map(box => box.id), [noTracking.id]);
  const events = h.app.locals.db.prepare("SELECT source, details_json FROM work_audit WHERE action = 'invoice.registration.check_date' ORDER BY id").all();
  assert.deepEqual(events.map(row => row.source), ['web', 'discord']);
  assert.deepEqual(JSON.parse(events[1].details_json).boxSummary, { complete: 2, pending: 0, conflict: 0, failed: 0 });
});

test('토요일·일요일 상자를 같은 파일로 연결하면 주말 양쪽 주문을 한 번에 확인한다', async t => {
  const h = await weekend(t);
  const [previous] = await h.register(saturday, [6]);
  const [later] = await h.register(sunday, [7]);
  h.advance(monday);
  const current = await h.match(sunday, [previous, later]);
  h.status(previous); h.status(later);
  h.calls.length = 0;

  const checked = await h.read(checkDate, json('POST', { date: sunday }));
  assert.deepEqual(checked.runIds, [current.run.id]);
  assert.deepEqual(checked.boxSummary, { complete: 2, pending: 0, conflict: 0, failed: 0 });
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.calls[0].sort(), [previous.order.productOrderId, later.order.productOrderId].sort());
  assert.deepEqual(await h.board(), []);
});

test('열린 송장 작업은 자기 행을 확인하고 이월 요청 시 이전 상자도 별도로 확인한다', async t => {
  for (const channel of ['웹', '디스코드']) await t.test(channel, async subtest => {
    const h = await weekend(subtest);
    const [older] = await h.register(saturday, [8]);
    const previous = await h.match(saturday, [older]);
    const [newer] = await h.register(sunday, [9]);
    h.advance(monday);
    const { run: { id: runId } } = await h.match(sunday, [newer]);
    h.status(older);
    h.status(newer, 'PAYED');
    h.calls.length = 0;

    async function checkRun(includeCarryover) {
      if (channel === '웹') return h.read('/api/invoices/' + runId + '/check', json('POST', { includeCarryover }));
      let checked;
      const request = includeCarryover ? '이 작업과 토요일 이월 상자의 네이버 등록 상태를 확인해줘.' : '이 작업의 네이버 등록 상태만 확인해줘.';
      const reply = await h.bot(`송장 작업 #${runId} ${request}`, [
        ['read_invoice', { runId }],
        ['check_invoice_registration', { runId, date: sunday, includeCarryover }],
        result => { checked = result; return '네이버 등록 상태를 확인했습니다.'; },
      ]);
      assert.match(reply.content, /네이버 등록 조회/);
      return checked;
    }

    const currentOnly = await checkRun(false);
    assert.equal(currentOnly.registrationCheck, undefined);
    assert.equal(currentOnly.items[0].registrationPrecheck, 'pending');
    assert.deepEqual(h.calls.flat(), [newer.order.productOrderId]);
    assert.deepEqual((await h.board()).map(box => box.id).sort(), [older.id, newer.id].sort());

    h.advance(monday, '09');
    h.calls.length = 0;
    const confirmed = await checkRun(true);
    assert.equal(confirmed.runId ?? confirmed.run.id, runId);
    assert.equal(confirmed.items[0].registrationPrecheck, 'pending');
    assert.deepEqual(confirmed.registrationCheck.boxSummary, { complete: 1, pending: 1, conflict: 0, failed: 0 });
    assert.ok(confirmed.registrationCheck.runIds.includes(previous.run.id));
    assert.deepEqual(h.calls.flat().sort(), [older.order.productOrderId, newer.order.productOrderId].sort());
    assert.deepEqual((await h.board()).map(box => box.id), [newer.id]);
  });
});
