import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { days, destination, json, launchScenario, multipart, naverOrder, workbook, workbookRows } from './fixtures/dispatch-carryover.mjs';

const intake = '/api/order-intake';
const management = intake + '?view=management';
const completion = '/api/dispatch-completion';
const invoice = '/api/invoices';
const dayStart = date => Date.parse(`${date}T00:10:00Z`);
const boardPath = date => `/api/shipping/board?date=${date}`;
const logenPath = date => `/api/shipping/logen-export?date=${date}`;
const completionQuery = date => ['read_dispatch_boxes', { date, query: null, offset: 0 }];
const managementQuery = workDate => ['read_order_management', { workDate, recipient: null, orderNumber: null, offset: 0 }];
const shippingQuery = date => ['get_shipping_board', { date, batchId: null, registeredAt: null, search: null }];
const fullAddress = `${destination.baseAddress} ${destination.detailedAddress}`;

function testNaver(products) {
  let incoming = products;
  const registeredTracking = new Map();
  return {
    setIncoming(orders) { incoming = orders; },
    confirmTracking(productOrderId, trackingNumber) { registeredTracking.set(productOrderId, trackingNumber); },
    async listNewOrders() { return { orders: incoming }; },
    async queryProductOrders(ids) {
      return products.filter(order => ids.includes(order.productOrderId)).map(order => {
        const trackingNumber = registeredTracking.get(order.productOrderId) || '';
        return { productOrderId: order.productOrderId, orderId: order.orderId, status: trackingNumber ? 'DELIVERING' : 'PAYED', placeOrderStatus: 'OK',
          remainQuantity: order.quantity, recipient: destination.name, phone: destination.tel1, address: destination.baseAddress,
          detailAddress: destination.detailedAddress, deliveryCompanyCode: trackingNumber ? 'KGB' : '', trackingNumber };
      });
    },
  };
}

function coupangFile(orderIds) {
  return workbook('가상 쿠팡 주문.xlsx', [
    ['주문번호', '묶음배송번호', '옵션ID', '등록상품명', '구매수(수량)', '수취인이름', '수취인주소', '우편번호',
      '수취인전화번호', '운송장번호', '출고일(발송일)'],
    ...orderIds.map((id, index) => [id, String(100001 + index), String(200001 + index), `가상 쿠팡 ${index + 1}`,
      1, destination.name, fullAddress, destination.zipCode, destination.tel1, '', '']),
  ]);
}

function printedFile(labels) {
  return workbook('가상 로젠 출력완료.xlsx', [
    ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'],
    ...labels.map(([tracking, reference]) => [tracking, reference, 1, '', 1, '10:00:00', destination.name, destination.tel1, fullAddress]),
  ]);
}

function naverFile(targets) {
  return workbook('가상 네이버 발송대기.xlsx', [
    ['상품주문번호', '주문번호', '상품명', '수량', '수취인명', '수취인연락처1', '통합배송지', '주문상태'],
    ...targets.map(order => [order.productOrderId, order.orderId, order.productName, order.quantity,
      destination.name, destination.tel1, fullAddress, 'PAYED']),
  ]);
}

async function register(read, match) {
  const packing = await read(intake + '/packing');
  const selected = packing.orders.filter(match);
  assert.ok(selected.length > 0, '출고 등록할 가상 상품주문이 있어야 합니다.');
  const { dispatchBoxes } = await read(intake + '/dispatch', json('POST', {
    expectedVersion: packing.version, boxIds: [], orderItemIds: selected.map(order => order.id),
  }));
  assert.equal(dispatchBoxes.length, selected.length);
  return new Map(dispatchBoxes.map((box, index) => [selected[index].productOrderId, box]));
}

function invoiceSnapshot(view) {
  return {
    target: view.run?.targetSource ?? view.targetSource,
    items: view.items.map(({ productOrderId, trackingNumber, decision }) => [productOrderId, trackingNumber, decision]).sort(),
    issueKinds: view.issues.map(issue => issue.kind).sort(),
  };
}

function naverRows(bytes) {
  const [header, ...rows] = workbookRows(bytes, '발송처리');
  assert.deepEqual(header, ['상품주문번호', '배송방법', '택배사', '송장번호']);
  return rows.map(row => [row[0], row[3]]).sort();
}

async function matchAndExport(scenario, mode, date, carrierFile, targetFile) {
  if (mode === 'web') {
    const files = [['courierFiles', carrierFile], ...(targetFile ? [['naverFiles', targetFile]] : [])];
    const matched = await scenario.read(invoice + '/import', multipart({ sourceDate: date, deliveryCompanyCode: 'KGB' }, files), 201);
    assert.equal(matched.fileActions.create, false);
    assert.ok(matched.items.every(item => !item.statusFresh));
    const view = await scenario.read(`${invoice}/${matched.run.id}/check`, json('POST', {}));
    assert.equal(view.fileActions.create, true);
    const response = await scenario.web(`${invoice}/${view.run.id}/file`, json('POST', { mode: 'export', expectedVersion: view.viewVersion }));
    return { view, rows: naverRows(Buffer.from(await response.arrayBuffer())) };
  }

  let view;
  const reply = await scenario.bot('첨부한 출력완료 파일을 매칭하고 등록 상태를 확인한 뒤 네이버 등록용 엑셀을 만들어줘.', [
    ['import_invoice_files', { date }],
    result => {
      assert.equal(result.ok, true);
      assert.equal(result.fileActions.create, false);
      assert.ok(result.items.every(item => !item.statusFresh));
      view = result;
      return ['check_invoice_registration', { runId: result.runId, date, includeCarryover: false }];
    },
    result => { assert.equal(result.ok, true); return ['get_invoice_file', { runId: view.runId, mode: 'export' }]; },
    result => { assert.equal(result.attached, true); return '확인한 대상의 파일을 첨부했습니다.'; },
  ], targetFile ? [carrierFile, targetFile] : [carrierFile]);
  assert.equal(reply.files.length, 1);
  return { view, rows: naverRows(reply.files[0].attachment) };
}

function logenReferences(bytes) {
  const [header, ...rows] = workbookRows(bytes, 'rus00');
  return rows.map(row => row[header.indexOf('주문번호')]);
}

test('테스트7 쿠팡 송장 연결 여부와 웹·디스코드 완료·되돌리기', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: dayStart(days.d2) });
  const naverProduct = naverOrder(41);
  const app = await launchScenario(t, { naver: testNaver([naverProduct]) });
  const { read, bot } = app;
  const coupangIds = ['19104535100041', '19104535100042'];
  await read(intake + '/collect', json('POST', { workDate: days.d2 }));
  await read(intake + '/coupang', multipart({ workDate: days.d2 }, [['file', coupangFile(coupangIds)]]));
  await register(read, () => true);
  const initial = (await read(`${completion}?date=${days.d2}`)).boxes;
  const [linked, unprinted] = initial.filter(box => box.channels[0].provider === 'coupang');
  const naver = initial.find(box => box.channels[0].provider === 'naver');
  const tracking = '45682000401';
  await read(invoice + '/import', multipart({ sourceDate: days.d2, deliveryCompanyCode: 'KGB' }, [
    ['courierFiles', printedFile([[tracking, dispatchReference(days.d2, linked.id)], ['45682000402', dispatchReference(days.d2, naver.id)]])],
  ]), 201);
  const sameDay = await app.web(logenPath(days.d2));
  assert.deepEqual(logenReferences(await sameDay.arrayBuffer()).sort(),
    initial.map(box => dispatchReference(days.d2, box.id)).sort());
  t.mock.timers.setTime(dayStart(days.d));
  const queue = async () => (await read(management + '&dispatch=pending')).dispatchBoxes;
  const packingBoard = async () => (await read(boardPath(days.d))).fulfillment.boxes;
  assert.ok((await packingBoard()).some(box => box.id === linked.id && box.carriedOver && box.tracking?.number === tracking));
  const carried = await app.web(logenPath(days.d));
  assert.deepEqual(logenReferences(await carried.arrayBuffer()), [dispatchReference(days.d2, unprinted.id)]);
  assert.deepEqual((await queue()).filter(box => box.canComplete).map(box => [box.id, box.tracking.number]), [[linked.id, tracking]]);

  const invalid = await read(completion, json('PATCH', { boxIds: [unprinted.id], completed: true }), 409);
  assert.match(invalid.error, /송장번호/);
  const invalidNaver = await read(completion, json('PATCH', { boxIds: [naver.id], completed: true }), 409);
  assert.match(invalidNaver.error, /네이버.*조회/);
  await bot('쿠팡 출고 확인 대기를 보여줘. 송장 없는 상자도 완료할 수 있나?', [
    completionQuery(null), result => {
      assert.deepEqual(result.boxes.filter(box => box.canComplete).map(box => box.id), [linked.id]);
      assert.ok(!result.boxes.some(box => box.id === unprinted.id));
      return completionQuery(days.d2);
    }, result => {
      assert.equal(result.boxes.find(box => box.id === unprinted.id).canComplete, false);
      return ['set_dispatch_completion', { boxIds: [unprinted.id], completed: true, addressReviewKey: null }];
    }, result => {
      assert.equal(result.ok, false);
      assert.match(result.reason, /송장번호/);
      return '송장이 없는 상자는 완료할 수 없습니다.';
    },
  ]);

  const accepted = await read(completion, json('PATCH', { boxIds: [linked.id], completed: true }));
  assert.deepEqual(accepted.changedBoxIds, [linked.id]);
  assert.ok(!(await queue()).some(box => box.id === linked.id));
  assert.ok(!(await packingBoard()).some(box => box.id === linked.id));
  await bot('웹에서 확인한 쿠팡 출고를 찾아 완료 상태를 되돌려줘.', [
    completionQuery(days.d2), result => {
      const box = result.boxes.find(row => row.id === linked.id);
      assert.ok(box.completedAt && box.canUndo);
      assert.equal(box.tracking.number, tracking);
      return ['set_dispatch_completion', { boxIds: [linked.id], completed: false, addressReviewKey: null }];
    }, result => {
      assert.deepEqual(result.changedBoxIds, [linked.id]);
      assert.equal(result.boxes[0].completedAt, null);
      return '완료 상태를 되돌렸습니다.';
    },
  ]);
  assert.deepEqual((await queue()).filter(box => box.canComplete).map(box => [box.id, box.tracking.number]), [[linked.id, tracking]]);

  await bot('네이버 주문을 수동 완료할 수 있는지 확인하고, 쿠팡 송장은 판매채널 등록을 확인했으니 완료해줘.', [
    completionQuery(null), result => {
      assert.ok(result.boxes.find(box => box.id === naver.id).canCheckNaver);
      return ['set_dispatch_completion', { boxIds: [naver.id], completed: true, addressReviewKey: null }];
    }, result => {
      assert.equal(result.ok, false);
      assert.match(result.reason, /네이버.*조회/);
      return ['set_dispatch_completion', { boxIds: [linked.id], completed: true, addressReviewKey: null }];
    }, result => {
      assert.deepEqual(result.changedBoxIds, [linked.id]);
      assert.equal(result.boxes[0].source, 'manual');
      return '쿠팡 상자를 완료했습니다. 네이버 상자는 네이버 등록 조회가 필요합니다.';
    },
  ]);
  assert.ok(!(await queue()).some(box => box.id === linked.id));
  const restored = await read(completion, json('PATCH', { boxIds: [linked.id], completed: false }));
  assert.deepEqual(restored.changedBoxIds, [linked.id]);
  assert.ok((await packingBoard()).some(box => box.id === linked.id && box.carriedOver && box.tracking?.number === tracking));
  assert.deepEqual((await queue()).filter(box => box.canComplete).map(box => [box.id, box.tracking.number]), [[linked.id, tracking]]);
});

test('완료 추적 이전 쿠팡 송장은 웹과 봇의 확인 대기에만 복원되고 확인하면 빠진다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: dayStart(days.d2) });
  const { app, read, bot } = await launchScenario(t, { naver: testNaver([naverOrder(45)]) });
  const ids = ['19104535100045', '19104535100046', '19104535100047'];
  await read(intake + '/collect', json('POST', { workDate: days.d2 }));
  await read(intake + '/coupang', multipart({ workDate: days.d2 }, [['file', coupangFile(ids)]]));
  await register(read, () => true);
  const { boxes } = await read(completion + '?date=' + days.d2);
  const [linked, canceled, unprinted] = boxes.filter(box => box.channels[0].provider === 'coupang');
  const printed = boxes.filter(box => box !== unprinted);
  await read(invoice + '/import', multipart({ sourceDate: days.d2, deliveryCompanyCode: 'KGB' }, [
    ['courierFiles', printedFile(printed.map(box => [String(45682000500 + box.id), dispatchReference(days.d2, box.id)]))],
  ]), 201);
  const { orders } = await read(management + '&workDate=' + days.d2);
  const cancelOrder = orders.find(order => order.productOrderId === canceled.productOrderIds[0]);
  await read(intake + '/orders/' + cancelOrder.id + '/cancellation', json('PATCH', { expected: cancelOrder.reviewVersion, canceled: true }));
  const db = app.locals.db;
  db.prepare('DELETE FROM order_dispatch_completions').run();
  t.mock.timers.setTime(dayStart(days.d));
  const queue = async (query = '') => (await read(management + '&dispatch=pending' + query)).dispatchBoxes.map(box => box.id);
  assert.deepEqual(await queue(), [linked.id]);
  assert.deepEqual(await queue('&startDate=' + days.d2 + '&endDate=' + days.d1), [linked.id]);
  assert.deepEqual(await queue('&startDate=' + days.d1 + '&endDate=' + days.d), []);
  assert.deepEqual((await read(completion + '?pending=1&date=' + days.d1)).boxes, []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM order_dispatch_completions').get().n, 0);
  assert.deepEqual((await read(boardPath(days.d))).fulfillment.boxes, []);
  await bot('예전 쿠팡 등록 확인 대기 상자를 찾아줘.', [
    completionQuery(null), result => {
      assert.deepEqual(result.boxes.map(box => box.id), [linked.id]);
      assert.equal(result.boxes[0].canComplete, true);
      return '쿠팡 등록 확인 대기 1상자입니다.';
    },
  ]);
  await read(completion, json('PATCH', { boxIds: [linked.id], completed: true }));
  assert.deepEqual(await queue(), []);
  assert.deepEqual((await read(completion + '?pending=1')).boxes, []);
});

test('테스트8 오늘 전체 로젠 엑셀은 미연결 이월을 포함하고 개별 작업과 등록 전 주문을 구분한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: dayStart(days.d2) });
  const [unregistered, carryover, current] = [51, 52, 53].map((id, index) => naverOrder(id, { date: index === 2 ? days.d : days.d2 }));
  const naver = testNaver([unregistered, carryover, current]);
  naver.setIncoming([unregistered, carryover]);
  const { read, web, bot } = await launchScenario(t, { naver });
  await read(intake + '/collect', json('POST', { workDate: days.d2 }));
  const old = (await register(read, order => order.productOrderId === carryover.productOrderId)).get(carryover.productOrderId);
  t.mock.timers.setTime(dayStart(days.d));
  naver.setIncoming([current]);
  await read(intake + '/collect', json('POST', { workDate: days.d }));
  const today = (await register(read, order => order.productOrderId === current.productOrderId)).get(current.productOrderId);

  const { orders } = await read(management);
  assert.deepEqual(orders.map(item => item.productOrderId).sort(), [unregistered.productOrderId, current.productOrderId].sort());
  const { fulfillment, dispatchJobs, logenExportableCount } = await read(boardPath(days.d));
  assert.deepEqual(fulfillment.boxes.map(box => [box.id, box.dispatchDate, box.carriedOver]), [[old.id, days.d2, true], [today.id, days.d, false]]);
  const expected = [dispatchReference(days.d2, old.id), dispatchReference(days.d, today.id)];
  const downloaded = await web(logenPath(days.d));
  assert.deepEqual(logenReferences(await downloaded.arrayBuffer()), expected);
  assert.equal(logenExportableCount, expected.length);
  const job = await web(logenPath(days.d) + '&registeredAt=' + encodeURIComponent(dispatchJobs[0].registeredAt));
  assert.deepEqual(logenReferences(await job.arrayBuffer()), [expected[1]]);
  const original = await web(logenPath(days.d2));
  assert.deepEqual(logenReferences(await original.arrayBuffer()), [expected[0]]);

  const reply = await bot('오늘 포장 목록과 등록 전 주문을 구분해서 보고, 오늘 출고분 로젠 업로드 파일도 줘.', [
    managementQuery(null), result => {
      assert.deepEqual(result.rows.map(row => row.productOrderId).sort(), orders.map(row => row.productOrderId).sort());
      assert.equal(result.rows.find(row => row.productOrderId === unregistered.productOrderId).registeredQuantity, 0);
      return shippingQuery(days.d);
    }, result => {
      assert.equal(result.registered.boxCount, 2);
      assert.deepEqual(result.registered.groups.flatMap(group => group.carryovers || []), [{ dispatchDate: days.d2, dispatchNumber: old.dispatchNumber }]);
      return ['get_logen_export', { date: days.d, registeredAt: null }];
    }, result => {
      assert.equal(result.boxCount, 2);
      assert.equal(result.carriedOverBoxCount, 1);
      return '오늘 로젠 업로드 파일의 링크를 확인했습니다.';
    },
  ]);
  assert.match(reply.content, /logen-export\?date=2026-12-05/);
  const attached = await bot('오늘 전체 로젠 업로드 엑셀을 여기 첨부해줘.', [
    ['attach_logen_export', { date: days.d, registeredAt: null }],
    result => { assert.equal(result.attached, true); return '파일을 첨부했습니다.'; },
  ]);
  assert.deepEqual(logenReferences(attached.files[0].attachment), expected);
});

test('테스트9 토요일·일요일 상자를 월요일에 처음 송장 연결하면 네이버 등록 확인까지 이월 포장에 남는다', async t => {
  const saturday = '2026-12-12', sunday = '2026-12-13', monday = '2026-12-14';
  t.mock.timers.enable({ apis: ['Date'], now: dayStart(saturday) });
  const products = [naverOrder(61, { date: saturday }), naverOrder(62, { date: sunday })];
  const expected = products.map((order, index) => [order.productOrderId, String(45682000611 + index)]).sort();
  const results = [];
  for (const mode of ['web', 'discord']) {
    const naver = testNaver(products);
    const query = t.mock.method(naver, 'queryProductOrders');
    const scenario = await launchScenario(t, { naver });
    const issued = [], boxes = [];
    for (const [index, date] of [saturday, sunday].entries()) {
      t.mock.timers.setTime(dayStart(date));
      const { productOrderId } = products[index];
      naver.setIncoming([products[index]]);
      await scenario.read(intake + '/collect', json('POST', { workDate: date }));
      const box = (await register(scenario.read, order => order.productOrderId === productOrderId)).get(productOrderId);
      boxes.push(box);
      issued.push([String(45682000611 + index), dispatchReference(date, box.id)]);
    }
    t.mock.timers.setTime(dayStart(monday));
    const download = await scenario.web(logenPath(monday));
    const references = logenReferences(await download.arrayBuffer());
    assert.deepEqual(references, issued.map(([, reference]) => reference));
    const carrier = printedFile(issued.map(([number], index) => [number, references[index]]));
    const checksBefore = query.mock.callCount();
    const before = (await scenario.read(boardPath(monday))).fulfillment;
    assert.equal(before.boxCount, 2);
    assert.equal(before.carriedOverBoxCount, 2);
    assert.ok(before.boxes.every(box => !box.tracking?.number));
    const all = await matchAndExport(scenario, mode, monday, carrier);
    const after = (await scenario.read(boardPath(monday))).fulfillment;
    assert.equal(after.boxCount, 2);
    assert.equal(after.carriedOverBoxCount, 2);
    assert.equal((await scenario.read(boardPath(monday))).logenExportableCount, 0);
    await scenario.web(logenPath(monday), undefined, 404);
    assert.deepEqual(after.boxes.map(box => [box.id, box.dispatchDate, box.tracking?.number]),
      [[boxes[0].id, saturday, issued[0][0]], [boxes[1].id, sunday, issued[1][0]]]);
    await scenario.bot('월요일 포장 대상에 지난 주말 송장 연결 상자가 있는지 확인해줘.', [
      shippingQuery(monday), result => {
        assert.equal(result.registered.boxCount, 2);
        assert.deepEqual(result.registered.groups.flatMap(group => group.carryovers || []).map(box => box.dispatchDate).sort(), [saturday, sunday]);
        return '토요일과 일요일 상자가 월요일 포장 대상에 있습니다.';
      },
    ]);
    const selected = await matchAndExport(scenario, mode, monday, carrier, naverFile([products[1]]));
    assert.equal(query.mock.callCount(), checksBefore + 2);
    assert.deepEqual(all.rows, expected);
    assert.deepEqual(selected.rows, [expected[1]]);
    assert.equal(invoiceSnapshot(all.view).target, 'collected_orders');
    assert.equal(invoiceSnapshot(selected.view).target, 'naver_file');
    naver.confirmTracking(products[1].productOrderId, issued[1][0]);
    const confirmed = await scenario.read(completion + '/' + boxes[1].id + '/naver-check', json('POST', {}));
    assert.equal(confirmed.status, 'complete');
    const remaining = (await scenario.read(boardPath(monday))).fulfillment;
    assert.equal(remaining.carriedOverBoxCount, 1);
    assert.deepEqual(remaining.boxes.map(box => box.id), [boxes[0].id]);
    const originalDay = (await scenario.read(boardPath(sunday))).fulfillment;
    assert.equal(originalDay.completedBoxCount, 1);
    assert.deepEqual(originalDay.boxes.map(box => box.id), [boxes[1].id]);
    results.push([invoiceSnapshot(all.view), invoiceSnapshot(selected.view)]);
  }
  assert.deepEqual(results[1], results[0]);
});

test('테스트10 송장 누락·무효 키·중복 번호는 유효한 행과 따로 처리한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: dayStart(days.d2) });
  const products = [71, 72, 73, 74, 75].map(id => naverOrder(id));
  const knownNumber = '45682000711', duplicateNumber = '45682000712', unknownNumber = '45682000713';
  const results = [];
  for (const mode of ['web', 'discord']) {
    t.mock.timers.setTime(dayStart(days.d2));
    const naver = testNaver(products);
    const query = t.mock.method(naver, 'queryProductOrders');
    const scenario = await launchScenario(t, { naver });
    await scenario.read(intake + '/collect', json('POST', { workDate: days.d2 }));
    const boxes = await register(scenario.read, () => true);
    const [valid, absent, blank, conflictA, conflictB] = products.map(order => boxes.get(order.productOrderId));
    const ref = box => dispatchReference(days.d2, box.id);
    const labels = [[knownNumber, ref(valid)], [knownNumber, ref(valid)], ['', ref(blank)], [duplicateNumber, ref(conflictA)],
      [duplicateNumber, ref(conflictB)], [unknownNumber, dispatchReference(days.d2, 999)], ['45682000714', '1.5E+17']];
    t.mock.timers.setTime(dayStart(days.d));
    const checksBefore = query.mock.callCount();
    const { view, rows } = await matchAndExport(scenario, mode, days.d, printedFile(labels));
    assert.equal(query.mock.callCount(), checksBefore + 1);
    assert.deepEqual(rows, [[products[0].productOrderId, knownNumber]]);
    assert.ok(!view.items.some(item => item.productOrderId === products[1].productOrderId));
    assert.equal(view.items.find(item => item.productOrderId === products[2].productOrderId).decision, 'hold');
    assert.ok(view.issues.some(issue => issue.kind === 'invalid_courier_id'));
    assert.ok(view.issues.some(issue => issue.kind === 'dispatch_tracking_conflict'));
    if (mode === 'discord') {
      assert.ok(view.sourceNotes.some(note => note.trackingNumbers.includes(unknownNumber)));
    } else {
      assert.ok(view.unmatchedCouriers.some(row => row.trackingNumber === unknownNumber && row.state === 'missing_saved_order'));
      const repeated = view.items.find(item => item.productOrderId === products[0].productOrderId);
      assert.deepEqual(repeated.physicalShipments.map(({ trackingNumber, sources }) => [trackingNumber, sources.length]), [[knownNumber, 2]]);
    }
    const { fulfillment } = await scenario.read(boardPath(days.d));
    assert.ok(fulfillment.boxes.some(box => box.id === absent.id && box.carriedOver));
    const remaining = await scenario.web(logenPath(days.d));
    assert.deepEqual(logenReferences(await remaining.arrayBuffer()).sort(), [ref(absent), ref(blank)].sort(),
      '미발급 상자만 포함하고 중복 번호로 검토 중인 상자는 다시 출력하지 않는다.');
    assert.ok(!(await scenario.read(`${completion}?pending=1`)).boxes.some(box => box.id === absent.id));
    await scenario.bot('이월 포장 목록에서 로젠에 없는 상자가 남아 있는지 확인해줘.', [
      shippingQuery(days.d), result => {
        assert.ok(result.registered.groups.flatMap(group => group.carryovers || []).some(box => box.dispatchNumber === absent.dispatchNumber));
        return '송장 파일에 없던 상자가 포장 대상에 남아 있습니다.';
      },
    ]);
    results.push(invoiceSnapshot(view));
  }
  assert.deepEqual(results[1], results[0]);
});
