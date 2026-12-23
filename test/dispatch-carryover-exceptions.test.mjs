import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { days, destination, json, launchScenario, multipart, naverOrder, workbook, workbookRows } from './fixtures/dispatch-carryover.mjs';

const intake = '/api/order-intake';
const invoices = '/api/invoices';
const fullAddress = [destination.baseAddress, destination.detailedAddress].filter(Boolean).join(' ');
const atMorning = day => Date.parse(day + 'T00:30:00.000Z');
const formatNumbers = bytes => workbookRows(bytes).slice(1).map(row => [row[0], row[3]]).sort();
const labels = Array.from({ length: 12 }, (_, index) => String(45686001001 + index));

function courier(entries) {
  return workbook('로젠 출력완료.xlsx', [
    ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'],
    ...entries.map(([tracking, reference, { round = 1, previous = '', issue = 1, time = '09:00:00' } = {}]) =>
      [tracking, reference, round, previous, issue, time, destination.name, destination.tel1, fullAddress]),
  ]);
}

function newTestOrders(count, overrides = {}) {
  return Array.from({ length: count }, (_, index) => naverOrder(index + 1, {
    date: days.d2, productName: `가상 예외 상품 ${index + 1}`, ...overrides[index],
  }));
}

async function prepare(t, orders, { states = new Map(), split = [], combined = [], shouldFail = () => false, listOrders = () => orders } = {}) {
  t.mock.timers.setTime(atMorning(days.d2));
  const queried = [];
  const client = { listNewOrders: async () => ({ orders: listOrders() }), async queryProductOrders(ids) {
    queried.push(ids);
    if (shouldFail()) throw new Error('가상 네이버 연결 실패');
    return orders.filter(order => ids.includes(order.productOrderId)).flatMap(order => {
      const state = states.get(order.productOrderId);
      if (state === null) return [];
      return [{ productOrderId: order.productOrderId, orderId: order.orderId, status: 'PAYED',
        remainQuantity: order.quantity, recipient: destination.name, phone: destination.tel1, address: destination.baseAddress,
        detailAddress: destination.detailedAddress, deliveryCompanyCode: '', trackingNumber: '', ...state }];
    });
  } };
  const session = await launchScenario(t, { naver: client });
  const { read } = session;
  await read(intake + '/collect', json('POST', { workDate: days.d2 }));
  const packing = await read(intake + '/packing');
  const byProductId = new Map(packing.orders.map(order => [order.productOrderId, order.id]));
  const ids = orders.map(order => byProductId.get(order.productOrderId));
  assert.ok(ids.every(Number.isSafeInteger));
  const grouped = [
    ...combined.map(group => ({ items: group.map(index => ({ orderItemId: ids[index], quantity: 1 })) })),
    ...split.flatMap(index => Array.from({ length: orders[index].quantity }, () => ({ items: [{ orderItemId: ids[index], quantity: 1 }] }))),
  ];
  const packed = grouped.length ? await read(intake + '/packing', json('PATCH', { expectedVersion: packing.version, removeBoxIds: [], boxes: grouped })) : packing;
  const assigned = new Set([...combined.flat(), ...split]);
  const result = await read(intake + '/dispatch', json('POST', { expectedVersion: packed.version,
    boxIds: packed.boxes.map(box => box.id), orderItemIds: ids.filter((_, index) => !assigned.has(index)) }));
  const { boxes } = await read('/api/dispatch-completion?date=' + days.d2);
  const refs = orders.map(order => boxes.filter(box => box.productOrderIds.includes(order.productOrderId)).map(box => dispatchReference(days.d2, box.id)));
  assert.equal(result.dispatchBoxes.length, boxes.length);
  assert.ok(refs.every(group => group.length));
  queried.length = 0;
  t.mock.timers.setTime(atMorning(days.d));
  return { ...session, refs, queried, boxes, orderItemIds: ids };
}

async function match(session, source, file, verify = () => {}) {
  if (source === 'web') {
    const matched = await session.read(invoices + '/import', multipart({ sourceDate: days.d, deliveryCompanyCode: 'KGB' },
      [['courierFiles', file]]), 201);
    const runId = matched.run.id;
    const checked = await session.read(invoices + '/check-date', json('POST', { date: days.d }));
    assert.ok(checked.runIds.includes(runId));
    const view = await session.read(`${invoices}/${runId}`);
    verify(view);
    return runId;
  }
  let runId;
  await session.bot('이틀 전 출고까지 로젠 파일로 송장을 연결하고 네이버 등록 상태를 조회해줘.', [
    ['import_invoice_files', { date: days.d }], result => {
      assert.ok(result.ok, result.reason);
      assert.equal(result.targetSource, 'collected_orders');
      assert.equal(result.sourceDate, days.d);
      runId = result.runId;
      return ['check_invoice_registration', { runId: null, date: days.d, includeCarryover: true }];
    }, result => {
      assert.ok(result.runIds.includes(runId));
      return ['read_invoice', { runId }];
    }, result => {
      verify(result);
      return '이전 상자의 로젠 송장 연결과 등록 상태를 확인했습니다.';
    },
  ], [file]);
  assert.ok(runId);
  return runId;
}

async function download(session, source, runId, { mode = 'export' } = {}) {
  const url = `${invoices}/${runId}`;
  if (source === 'web') {
    const { viewVersion } = await session.read(url);
    const response = await session.web(url + '/file', json('POST', { mode, expectedVersion: viewVersion }), 200);
    return Buffer.from(await response.arrayBuffer());
  }
  const result = await session.bot(`송장 작업 #${runId}의 ${mode === 'saved' ? '보관본' : '네이버 등록용 파일'}을 줘.`, [
    ['read_invoice', { runId }], ['get_invoice_file', { runId, mode }], result => {
      assert.equal(result.ok, true, result.reason);
      assert.equal(result.attached, true);
      return '엑셀을 첨부했습니다.';
    },
  ]);
  assert.equal(result.files?.length, 1);
  return Buffer.from(result.files[0].attachment);
}

test('테스트11 네이버 등록 전·동일·불일치·취소·응답 누락·배송지·수량 변경을 웹과 봇에서 구분한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: atMorning(days.d2) });
  const orders = newTestOrders(7);
  const [ready, same, conflict, canceled, missing, addressChanged, quantityChanged] = orders;
  const states = new Map([
    [same.productOrderId, { status: 'DELIVERING', trackingNumber: labels[1], deliveryCompanyCode: 'KGB' }],
    [conflict.productOrderId, { status: 'DELIVERING', trackingNumber: labels[11], deliveryCompanyCode: 'KGB' }],
    [canceled.productOrderId, { status: 'CANCELED', remainQuantity: 0, claimStatus: 'CANCEL_DONE' }],
    [missing.productOrderId, null],
    [addressChanged.productOrderId, { address: '서울 강남구 바뀐 가상길 2' }],
    [quantityChanged.productOrderId, { remainQuantity: 2 }],
  ]);
  const outputs = [];
  for (const source of ['web', 'bot']) {
    const session = await prepare(t, orders, { states });
    const file = courier(session.refs.map(([ref], index) => [labels[index], ref]));
    const expectedStates = ['pending', 'complete', 'conflict', 'conflict', 'unchecked', 'conflict', 'conflict'];
    const runId = await match(session, source, file, result => {
      assert.deepEqual(result.items.map(item => item.registrationState), expectedStates);
      assert.equal(result.fileActions.pendingCount, 1);
      const notes = result.items.map(item => item.registrationNote || '');
      assert.match(notes[2], /다른 송장/);
      assert.match(notes[3], /취소/);
      assert.match(notes[4], /응답/);
      assert.match(notes[5], /수취/);
      assert.match(notes[6], /수량/);
    });
    assert.deepEqual(session.queried, [orders.map(order => order.productOrderId)]);
    const rows = formatNumbers(await download(session, source, runId));
    assert.deepEqual(rows, [[ready.productOrderId, labels[0]]]);
    const canceledBox = session.boxes.find(box => box.productOrderIds.includes(canceled.productOrderId));
    const today = await session.read('/api/shipping/board?date=' + days.d);
    assert.ok(!today.fulfillment.boxes.some(box => box.id === canceledBox.id));
    const original = await session.read('/api/shipping/board?date=' + days.d2);
    assert.equal(original.fulfillment.boxes.find(box => box.id === canceledBox.id).dispatchState, 'canceled');
    assert.deepEqual(session.queried, [orders.map(order => order.productOrderId)]);
    outputs.push(rows);
  }
  assert.deepEqual(outputs[0], outputs[1]);
});

test('테스트12 네이버 전체 조회 실패는 웹·봇에서 엑셀을 막고 재조회 성공 후 생성한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: atMorning(days.d2) });
  const orders = newTestOrders(2);
  const productOrderIds = orders.map(order => order.productOrderId);
  const expected = orders.map((order, index) => [order.productOrderId, labels[index]]);
  for (const source of ['web', 'bot']) {
    let fail = true;
    const session = await prepare(t, orders, { shouldFail: () => fail });
    const file = courier(session.refs.map(([ref], index) => [labels[index], ref]));
    const runId = await match(session, source, file, result => {
      assert.match(result.targetStatusError || result.run.targetStatusError, /조회하지 못했습니다/);
      assert.ok(result.items.every(item => item.registrationState === 'unchecked'));
      assert.equal(result.fileActions.create, false);
      assert.equal(result.fileActions.pendingCount, 0);
      assert.equal(result.fileActions.saved, false);
    });
    if (source === 'web') {
      const { viewVersion } = await session.read(`${invoices}/${runId}`);
      await session.web(`${invoices}/${runId}/file`, json('POST', { mode: 'export', expectedVersion: viewVersion }), 400);
    } else {
      const reply = await session.bot('네이버 등록용 엑셀을 줘.', [
        ['read_invoice', { runId }], ['get_invoice_file', { runId, mode: 'export' }], result => {
          assert.equal(result.ok, false);
          assert.equal(result.attached, undefined);
          return '네이버 등록 상태를 다시 확인해 주세요.';
        },
      ]);
      assert.equal(reply.files?.length || 0, 0);
    }
    assert.deepEqual(session.queried, [productOrderIds]);
    fail = false;
    if (source === 'web') {
      const result = await session.read(invoices + '/check-date', json('POST', { date: days.d }));
      assert.deepEqual(result.runIds, [runId]);
      assert.equal(result.summary.succeeded, 1);
    } else {
      await session.bot('오늘 로젠 송장 작업의 네이버 조회를 다시 해줘.', [
        ['check_invoice_registration', { runId: null, date: days.d, includeCarryover: true }], result => {
          assert.equal(result.ok, true);
          assert.deepEqual(result.runIds, [runId]);
          assert.equal(result.summary.succeeded, 1);
          return '네이버 등록 상태를 다시 확인했습니다.';
        },
      ]);
    }
    const verified = await session.read(`${invoices}/${runId}`);
    assert.ok(verified.items.every(item => item.registrationState === 'pending' && item.statusFresh));
    const archived = await download(session, source, runId);
    assert.deepEqual(formatNumbers(archived), expected);
    assert.deepEqual(await download(session, source, runId, { mode: 'saved' }), archived);
    assert.deepEqual(session.queried, [productOrderIds, productOrderIds]);
  }
});

test('테스트13 합포장·분리배송의 대표 송장은 보존하고 누락·재출력·중복은 웹과 봇에서 보류한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: atMorning(days.d2) });
  const orders = newTestOrders(9, { 1: { orderId: naverOrder(1, { date: days.d2 }).orderId }, 2: { quantity: 2 }, 3: { quantity: 2 } });
  const [togetherA, togetherB, split, missing, reprint, duplicateA, duplicateB, validReprint, unknownOriginal] = orders;
  for (const source of ['web', 'bot']) {
    const session = await prepare(t, orders, { combined: [[0, 1]], split: [2, 3] });
    const [[combinedRef], , splitRefs, [missingBox], [reprintBox], [duplicateBoxA], [duplicateBoxB], [replacedBox], [unknownBox]] = session.refs;
    const file = courier([[labels[0], combinedRef], [labels[2], splitRefs[1]], [labels[1], splitRefs[0]],
      [labels[3], missingBox], [labels[4], reprintBox], [labels[5], reprintBox], [labels[6], duplicateBoxA], [labels[6], duplicateBoxB],
      [labels[7], replacedBox], [labels[8], replacedBox, { previous: labels[7], issue: 2, time: '10:00:00' }],
      [labels[9], unknownBox, { previous: labels[10], issue: 2, time: '10:00:00' }]]);
    const runId = await match(session, source, file, result => {
      const items = new Map(result.items.map(item => [item.productOrderId, item]));
      for (const order of [togetherA, togetherB]) assert.equal(items.get(order.productOrderId).trackingNumber, labels[0]);
      assert.equal(items.get(split.productOrderId).trackingNumber, labels[2]);
      assert.equal(items.get(validReprint.productOrderId).trackingNumber, labels[8]);
      assert.ok(result.issues.some(issue => issue.kind === 'missing_dispatch_label' && issue.blocking));
      assert.ok(result.issues.some(issue => issue.kind === 'reprint_uncertain' && issue.blocking));
      for (const order of [missing, reprint, duplicateA, duplicateB, unknownOriginal]) assert.equal(items.get(order.productOrderId).decision, 'hold');
      assert.equal(result.fileActions.pendingCount, 4);
    });
    const view = await session.read(`${invoices}/${runId}`);
    const splitItem = view.items.find(item => item.productOrderId === split.productOrderId);
    assert.deepEqual(splitItem.physicalShipments.filter(shipment => shipment.valid).map(shipment => shipment.trackingNumber).sort(), labels.slice(1, 3));
    const reprintedItem = view.items.find(item => item.productOrderId === validReprint.productOrderId);
    assert.deepEqual(reprintedItem.physicalShipments.map(parcel => [parcel.trackingNumber, parcel.valid, parcel.replacedBy]),
      [[labels[7], false, labels[8]], [labels[8], true, null]]);
    const expected = [[togetherA.productOrderId, labels[0]], [togetherB.productOrderId, labels[0]], [split.productOrderId, labels[2]],
      [validReprint.productOrderId, labels[8]]].sort();
    assert.deepEqual(formatNumbers(await download(session, source, runId)), expected);
  }
});

test('테스트15 웹과 봇에서 취소·복원 뒤 같은 로젠 원본을 다시 매칭하고 기존 엑셀을 보존한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: atMorning(days.d2) });
  const orders = newTestOrders(2), expectedRows = orders.map((order, index) => [order.productOrderId, labels[index]]);
  for (const source of ['web', 'bot']) await t.test(source, async () => {
    const session = await prepare(t, orders);
    const file = courier(session.refs.map(([ref], index) => [labels[index], ref]));
    const originalRun = await match(session, source, file, view => assert.equal(view.fileActions.pendingCount, 2));
    const archived = await download(session, source, originalRun);
    assert.deepEqual(formatNumbers(archived), expectedRows);
    const repeated = await match(session, source, file);
    assert.equal(repeated, originalRun);

    const blockedOrder = orders[1];
    await session.bot('두 번째 상품주문을 system0에서 수동 취소해줘.', [
      ['handoff_work_to_web', { task: 'order_manual_cancel' }], result => {
        assert.match(result.reason, /수동 취소/);
        assert.equal(result.webTarget.page, 'intake');
        return '주문 수집 및 관리에서 해당 주문을 수동 취소해 주세요.';
      },
    ]);
    const list = `${intake}?view=management&workDate=${days.d2}`;
    const { orders: current } = await session.read(list);
    const order = current.find(item => item.productOrderId === blockedOrder.productOrderId);
    const cancellation = `${intake}/orders/${order.id}/cancellation`;
    const { order: canceled } = await session.read(cancellation, json('PATCH', { expected: order.reviewVersion, canceled: true }));

    const blockedRun = await match(session, source, file, view => {
      assert.equal(view.fileActions.pendingCount, 1);
      assert.ok(view.issues.some(issue => issue.kind === 'dispatch_on_hold' && issue.blocking));
    });
    assert.notEqual(blockedRun, originalRun);
    const blockedArchive = await download(session, source, blockedRun);
    assert.deepEqual(formatNumbers(blockedArchive), [expectedRows[0]]);
    const { boxes } = await session.read(`/api/dispatch-completion?date=${days.d2}`);
    assert.equal(boxes.length, 2);
    await session.read(cancellation, json('PATCH', { expected: canceled.reviewVersion, canceled: false }));
    const restored = await match(session, source, file, view => assert.equal(view.fileActions.pendingCount, 2));
    assert.ok(restored > blockedRun);
    assert.equal(await match(session, source, file), restored);
    assert.deepEqual(formatNumbers(await download(session, source, restored)), expectedRows);
    assert.equal(await match(session, source, file), restored);
    assert.deepEqual(await download(session, source, originalRun, { mode: 'saved' }), archived);
    assert.deepEqual(await download(session, source, blockedRun, { mode: 'saved' }), blockedArchive);
    const { runs } = await session.read(`${invoices}?date=${days.d}`);
    assert.deepEqual(runs.map(run => run.id), [restored, blockedRun, originalRun]);
  });
});

test('출고보드 단건 등록 확인에서 전량 취소된 상자만 이월에서 제외하고 합배송 일부 취소는 보류한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: atMorning(days.d2) });
  const orders = newTestOrders(3, { 2: { orderId: naverOrder(2).orderId } });
  const canceled = { status: 'CANCELED', claimStatus: 'CANCEL_DONE', remainQuantity: 0 };
  const states = new Map(orders.slice(0, 2).map(order => [order.productOrderId, canceled]));
  const { read, refs, boxes } = await prepare(t, orders, { states, combined: [[1, 2]] });
  const file = courier([[labels[0], refs[0][0]], [labels[1], refs[1][0]]]);
  await read(invoices + '/import', multipart({ sourceDate: days.d, deliveryCompanyCode: 'KGB' }, [['courierFiles', file]]), 201);
  const board = async date => (await read('/api/shipping/board?date=' + date)).fulfillment;
  const check = box => read('/api/dispatch-completion/' + box.id + '/naver-check', json('POST', {}));
  assert.equal((await board(days.d)).boxCount, 2);
  const single = await check(boxes.find(box => box.productOrderIds.length === 1));
  assert.equal(single.completed, false);
  assert.equal(single.dispatchState, 'canceled');
  const mixed = await check(boxes.find(box => box.productOrderIds.length === 2));
  assert.equal(mixed.completed, false);
  assert.equal(mixed.dispatchState, 'hold');
  const current = await board(days.d);
  assert.equal(current.boxCount, 0);
  assert.deepEqual(current.boxes.map(box => box.dispatchState), ['hold']);
  const original = await board(days.d2);
  assert.equal(original.canceledBoxCount, 1);
  assert.equal(original.heldBoxCount, 1);
  assert.ok(original.boxes.every(box => !box.completedAt));
});

test('주문 상태 재확인은 분리된 전 상자에 전량 취소만 반영하고 같은 취소 이력을 중복 생성하지 않는다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: atMorning(days.d2) });
  const orders = newTestOrders(1, { 0: { quantity: 2 } });
  const states = new Map();
  const { read, orderItemIds: [id] } = await prepare(t, orders, { states, split: [0] });
  const check = async state => {
    states.set(orders[0].productOrderId, state);
    await read(intake + '/orders/' + id + '/channel-status/check', json('POST', {}));
    return (await read('/api/shipping/board?date=' + days.d)).fulfillment.boxes.length;
  };
  const completed = { status: 'PAYED', claimStatus: 'CANCEL_DONE', remainQuantity: 0 };
  assert.equal(await check({ ...completed, claimStatus: 'CANCEL_REQUEST' }), 2);
  assert.equal(await check({ ...completed, remainQuantity: 1, changedAt: days.d + 'T00:20:00Z' }), 2);
  assert.equal(await check({ ...completed, changedAt: days.d + 'T00:10:00Z' }), 2);
  assert.equal(await check(completed), 0);
  assert.equal(await check(completed), 0);
  assert.equal((await read('/api/shipping/board?date=' + days.d2)).fulfillment.canceledBoxCount, 2);
  const history = await read(intake + '/orders/' + id + '/status-history');
  assert.equal(history.entries.filter(event => event.label === '취소 완료').length, 1);
});

test('재수집에서 목록에 없던 주문은 상세 조회로 취소가 확정된 상자만 이월에서 제외한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: atMorning(days.d2) });
  const orders = newTestOrders(3);
  const [canceled, missing, other] = orders;
  const states = new Map([[canceled.productOrderId, { status: 'CANCELED', remainQuantity: 0, claimStatus: 'CANCEL_DONE' }],
    [missing.productOrderId, null], [other.productOrderId, { orderId: 'wrong', status: 'CANCELED', remainQuantity: 0 }]]);
  let listed = orders;
  const { read, boxes, queried } = await prepare(t, orders, { states, listOrders: () => listed });
  listed = [];
  await read(intake + '/collect', json('POST', { workDate: days.d }));
  assert.equal(queried.length, 1);
  const { fulfillment } = await read('/api/shipping/board?date=' + days.d);
  const kept = boxes.filter(box => !box.productOrderIds.includes(canceled.productOrderId));
  assert.deepEqual(fulfillment.boxes.map(box => box.id).sort(), kept.map(box => box.id).sort());
});

test('23시 55분에 전량 취소된 이월 상자는 재확인 대기와 다음 날 포장 대상에서 빠진다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: atMorning(days.d2) });
  const orders = newTestOrders(2);
  const states = new Map([[orders[0].productOrderId, { status: 'CANCELED', remainQuantity: 0, claimStatus: 'CANCEL_DONE' }]]);
  const { read, refs, scheduledNaverCheck, boxes } = await prepare(t, orders, { states });
  const file = courier(refs.map(([ref], index) => [labels[index], ref]));
  await read(invoices + '/import', multipart({ sourceDate: days.d, deliveryCompanyCode: 'KGB' }, [['courierFiles', file]]), 201);
  t.mock.timers.setTime(Date.parse(days.d + 'T14:55:00Z'));
  const summary = await scheduledNaverCheck();
  assert.equal(summary.failed, 0);
  assert.equal(summary.complete, 0);
  assert.equal(summary.pending, 1);
  const pending = await read(intake + '?view=management&dispatch=pending');
  assert.deepEqual(pending.orders.map(row => row.productOrderId), [orders[1].productOrderId]);
  t.mock.timers.setTime(atMorning(days.d) + 86400000);
  const { fulfillment } = await read('/api/shipping/board?date=2026-12-06');
  assert.deepEqual(fulfillment.boxes.map(box => box.id), [boxes.find(box => box.productOrderIds.includes(orders[1].productOrderId)).id]);
});

test('출고보드의 등록 확인은 취소와 출고 완료를 구분하여 바로 갱신한다', {
  skip: !process.env.SYSTEM0_TEST_BROWSER_MODULE,
}, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: atMorning(days.d2) });
  const orders = newTestOrders(1);
  const states = new Map([[orders[0].productOrderId, { status: 'CANCELED', remainQuantity: 0, claimStatus: 'CANCEL_DONE' }]]);
  const { read, refs, baseUrl } = await prepare(t, orders, { states });
  const file = courier([[labels[0], refs[0][0]]]);
  await read(invoices + '/import', multipart({ sourceDate: days.d, deliveryCompanyCode: 'KGB' }, [['courierFiles', file]]), 201);
  const { chromium } = await import(process.env.SYSTEM0_TEST_BROWSER_MODULE);
  const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.clock.setFixedTime(new Date());
  await page.goto(baseUrl + '/shipping-board.html?date=' + days.d);
  const card = page.locator('#registered-groups .shipment-card');
  await card.locator('summary').click();
  await page.getByRole('button', { name: '판매채널 등록 확인', exact: true }).click();
  await page.getByText(/네이버 주문 취소 완료/).waitFor();
  assert.equal(await card.count(), 0);
});

async function mixedCancellation(t, normal = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: atMorning(days.d2) });
  const orders = newTestOrders(2, { 1: { orderId: naverOrder(1).orderId } });
  const states = new Map([
    [orders[0].productOrderId, { status: 'DELIVERING', trackingNumber: labels[0], deliveryCompanyCode: 'KGB', ...normal }],
    [orders[1].productOrderId, { status: 'CANCELED', claimStatus: 'CANCEL_DONE', remainQuantity: 0 }],
  ]);
  const session = await prepare(t, orders, { states, combined: [[0, 1]] });
  const { read, refs, boxes: [box] } = session;
  const file = courier([[labels[0], refs[0][0]]]);
  await read(invoices + '/import', multipart({ sourceDate: days.d, deliveryCompanyCode: 'KGB' }, [['courierFiles', file]]), 201);
  const url = '/api/dispatch-completion/' + box.id;
  const board = async (day = days.d) => (await read('/api/shipping/board?date=' + day)).fulfillment;
  const confirm = (key, status = 200) => read(url + '/partial-cancellation', json('POST', { reviewKey: key, confirmed: true }), status);
  assert.equal((await read(url + '/naver-check', json('POST', {}))).dispatchState, 'hold');
  return { ...session, orders, states, board, box, confirm };
}

test('합배송 일부 취소는 담당자 확인으로 한 번만 출고하고 정상·취소 주문에 각자의 이력을 남긴다', async t => {
  const { app, read, orders, board, box, confirm, orderItemIds, queried } = await mixedCancellation(t);
  await read(invoices + '/check-date', json('POST', { date: days.d }));
  const before = await board();
  assert.equal(before.heldBoxCount, 1);
  const review = before.groups[0].shipments[0].partialCancellation;
  assert.deepEqual(review.items.map(item => [item.productOrderId, item.canceled]), orders.map((order, i) => [order.productOrderId, i === 1]));
  const calls = queried.length;
  await confirm('0'.repeat(64), 409);
  assert.equal((await board()).heldBoxCount, 1);
  assert.equal((await confirm(review.key)).completed, true);
  await confirm(review.key, 409);
  assert.equal(queried.length, calls);
  assert.equal((await board()).boxes.length, 0);
  const original = await board(days.d2);
  assert.equal(original.boxCount, 0);
  assert.equal(original.heldBoxCount, 0);
  assert.equal(original.completedBoxCount, 1);
  assert.equal(original.boxes[0].tracking.number, labels[0]);
  const history = id => read(intake + '/orders/' + id + '/status-history');
  const [a, b] = await Promise.all(orderItemIds.map(history));
  assert.ok(a.entries.some(e => e.label === '출고 완료' && e.dispatchNumber === box.dispatchNumber));
  assert.ok(b.entries.some(e => e.label === '취소 완료'));
  assert.ok(b.entries.some(e => e.label === '합배송 출고 처리 · 취소 유지' && e.dispatchNumber === box.dispatchNumber));
  assert.ok(!b.entries.some(e => ['판매채널 송장 등록 완료', '출고 완료'].includes(e.label)));
  assert.equal(b.channelStatus.code, 'canceled');
  const rows = app.locals.db.prepare(`SELECT a.id, o.order_item_id FROM work_audit a JOIN work_audit_orders o ON o.event_id=a.id
    WHERE a.action='dispatch.completion.partial_cancel' AND a.outcome='success'`).all();
  assert.equal(new Set(rows.map(row => row.id)).size, 1);
  assert.deepEqual(rows.map(row => row.order_item_id).sort(), orderItemIds.toSorted());
  await read('/api/shipping/cancellations/check', json('POST', { date: days.d2 }));
  await read(invoices + '/check-date', json('POST', { date: days.d }));
  assert.equal((await board(days.d2)).completedBoxCount, 1);
  assert.equal((await board(days.d2)).heldBoxCount, 0);
  assert.equal((await board()).boxes.length, 0);
});

test('합배송 정상 주문의 송장이 다르거나 확인 뒤 상태가 바뀌면 완료할 수 없다', async t => {
  const { read, orders, states, board, confirm } = await mixedCancellation(t, { trackingNumber: labels[3] });
  assert.equal((await board()).boxes[0].partialCancellation, undefined);
  const check = () => read(invoices + '/check-date', json('POST', { date: days.d }));
  const a = states.get(orders[0].productOrderId);
  a.trackingNumber = labels[0];
  await check();
  const review = (await board()).boxes[0].partialCancellation;
  assert.ok(review?.key);
  a.claimStatus = 'RETURN_REQUEST';
  await check();
  await confirm(review.key, 409);
  assert.equal((await board()).heldBoxCount, 1);
});

test('합배송 보류 상자를 디스코드에서 확인하면 웹에서도 주문별 결과가 유지된다', async t => {
  const { bot, box, board, orders } = await mixedCancellation(t);
  await bot('취소 상품은 취소 유지하고 나머지는 실제 발송 확인했어. 이 합배송 상자를 완료해줘.', [
    ['read_dispatch_boxes', { date: days.d, query: null, offset: 0 }],
    result => {
      assert.deepEqual(result.boxes[0].partialCancellation.items.map(item => item.canceled), [false, true]);
      return ['confirm_partial_cancellation', { boxId: box.id, confirmed: true }];
    },
    result => {
      assert.deepEqual(result.shippedProductOrderIds, [orders[0].productOrderId]);
      assert.deepEqual(result.canceledProductOrderIds, [orders[1].productOrderId]);
      return '출고 확인했습니다.';
    },
  ]);
  assert.equal((await board()).boxes.length, 0);
  assert.equal((await board(days.d2)).completedBoxCount, 1);
});

test('합배송 보류 카드에서 취소와 출고를 확인한 뒤 주문별 상태와 이력을 열어 본다', {
  skip: !process.env.SYSTEM0_TEST_BROWSER_MODULE,
}, async t => {
  const { baseUrl, board, orders } = await mixedCancellation(t);
  const { chromium } = await import(process.env.SYSTEM0_TEST_BROWSER_MODULE);
  const browser = await chromium.launch({ executablePath: process.env.SYSTEM0_TEST_CHROME_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1040, height: 900 } });
  page.setDefaultTimeout(6500);
  await page.clock.setFixedTime(new Date());
  await page.goto(baseUrl + '/shipping-board.html?date=' + days.d);
  const card = page.locator('#registered-groups .shipment-card');
  await card.locator('summary').click();
  assert.match(await card.locator('.bundle-number').innerText(), /1\s*보류/);
  assert.match(await page.locator('#invoice-status').innerText(), /합배송 일부 취소/);
  const review = card.locator('.partial-cancel-review');
  for (const order of orders) assert.ok((await review.innerText()).includes(order.productOrderId));
  const complete = review.getByRole('button', { name: '출고 완료' });
  page.once('dialog', dialog => dialog.dismiss());
  await complete.click();
  assert.equal((await board()).heldBoxCount, 1);
  page.once('dialog', dialog => dialog.accept());
  await complete.click();
  await card.waitFor({ state: 'detached' });
  await page.goto(baseUrl + '/?orderNumber=' + orders[0].orderId);
  for (const [i, expected] of ['출고 완료', '취소 완료'].entries()) {
    const status = page.locator('tr').filter({ hasText: orders[i].productOrderId }).locator('.intake-status-button').first();
    assert.equal(await status.innerText(), expected);
    await status.click();
    await page.locator('#order-status-entries').getByText(i ? '합배송 출고 처리 · 취소 유지' : expected, { exact: true }).first().waitFor();
    await page.locator('#close-order-status').click();
  }
});
