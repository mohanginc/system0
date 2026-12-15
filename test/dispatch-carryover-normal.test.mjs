import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchBoxId } from '../lib/dispatch-reference.mjs';
import { days, destination, json, launchScenario, multipart, naverOrder, workbook, workbookRows } from './fixtures/dispatch-carryover.mjs';

const intake = '/api/order-intake';
const packing = intake + '/packing';
const dispatchStatus = '/api/dispatch-completion';
const invoiceImport = '/api/invoices/import';
const logenExport = '/api/shipping/logen-export';
const clock = (date, time) => Date.parse(`${date}T${time}+09:00`);
const sheet = async (response, name) => workbookRows(Buffer.from(await response.arrayBuffer()), name);
const sorted = values => [...values].sort();

function dayOrders(date, naverCount, coupangCount) {
  const naver = Array.from({ length: naverCount }, (_, index) => naverOrder(index + 1, { date }));
  const prefix = date.replaceAll('-', '');
  const coupang = Array.from({ length: coupangCount }, (_, index) => ({ provider: 'coupang',
    productOrderId: `${prefix}830${index + 1}`, orderId: `${prefix}840${index + 1}` }));
  return { date, naver, coupang };
}

function coupangWorkbook({ date, coupang }) {
  return workbook(`쿠팡-${date}.xlsx`, [
    ['상품주문번호', '주문번호', '묶음배송번호', '옵션ID', '등록상품명', '구매수(수량)', '수취인이름', '수취인주소',
      '우편번호', '수취인전화번호', '운송장번호', '출고일(발송일)', '주문일'],
    ...coupang.map(item => [item.productOrderId, item.orderId, '100', '200', '가상 쿠팡 쿠션', 1, '가상 쿠팡 수취인',
      destination.baseAddress, destination.zipCode, destination.tel1, '', '', date]),
  ]);
}

function printedLabels(logenRows, date) {
  return workbook(`로젠-출력완료-${date}.xlsx`, [
    ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'],
    ...logenRows.map(({ orderRef, recipient, phone, address, tracking }) =>
      [tracking, orderRef, 1, '', 1, '10:00:00', recipient, phone, address]),
  ]);
}

function parseLogenRows([header, ...rows]) {
  return rows.map(row => {
    const orderRef = row[header.indexOf('주문번호')];
    assert.match(orderRef, /^\d{18}$/);
    return { orderRef, sellerOrderId: row[header.indexOf('체결번호')], recipient: row[header.indexOf('송화주')],
      phone: row[header.indexOf('전화번호')], address: row[header.indexOf('주소')],
      tracking: String(45684000000 + dispatchBoxId(orderRef)) };
  });
}

async function desk(t, source, datasets) {
  let incoming = [];
  const platformTracking = new Map();
  const naverOrders = datasets.flatMap(data => data.naver);
  const fakeNaver = {
    listNewOrders: async () => ({ orders: incoming }),
    confirmProductOrders: async ids => ({ confirmedIds: ids }),
    queryProductOrders: async ids => naverOrders.filter(order => ids.includes(order.productOrderId)).map(order => {
      const trackingNumber = platformTracking.get(order.productOrderId) || '';
      const shipping = order.sourcePayload.content.productOrder.shippingAddress;
      return { ...order, recipient: shipping.name, phone: shipping.tel1, address: shipping.baseAddress,
        detailAddress: shipping.detailedAddress || '', remainQuantity: order.quantity,
        status: trackingNumber ? 'DELIVERING' : 'PAYED', deliveryCompanyCode: trackingNumber ? 'KGB' : '', trackingNumber };
    }),
  };
  const { app, bot, web, read, scheduledNaverCheck } = await launchScenario(t, { naver: fakeNaver });
  const viaDiscord = source === 'discord';
  const setClock = (date, time) => t.mock.timers.setTime(clock(date, time));
  const bySellerOrder = new Map(datasets.flatMap(data => [
    ...data.naver.map(item => ({ ...item, provider: 'naver' })), ...data.coupang,
  ]).map(item => [item.orderId, item]));

  async function callBot(message, name, args, files = []) {
    let output;
    const reply = await bot(message, [[name, args], result => {
      assert.equal(result.ok, true, JSON.stringify(result));
      output = result;
      return '가상 업무를 처리했습니다.';
    }], files);
    assert.ok(output, `${name} 응답 없음: ${reply.content}`);
    return output;
  }

  async function collect(data) {
    setClock(data.date, '09:00:00');
    incoming = data.naver;
    const file = coupangWorkbook(data);
    const naver = viaDiscord ? await callBot('오늘 새 네이버 주문 수집해줘.', 'collect_naver_orders', { lookbackDays: 7, workDate: null })
      : await read(intake + '/collect', json('POST', { lookbackDays: 7 }));
    const coupang = viaDiscord ? await callBot('첨부한 쿠팡 주문을 오늘 작업으로 수집해줘.', 'import_coupang_orders', { workDate: null }, [file])
      : await read(intake + '/coupang', multipart({}, [['file', file]]));
    return [naver.collection.added, coupang.collection.added];
  }

  async function workDateOrders(date) {
    const orders = viaDiscord ? (await callBot(`${date} 수집 내역을 알려줘.`, 'read_order_management',
      { workDate: date, recipient: null, orderNumber: null, offset: 0 })).rows
      : (await read(`${intake}?view=management&workDate=${date}`)).orders;
    return orders.map(({ provider, productOrderId, workDate }) => [provider, productOrderId, workDate]).sort();
  }

  async function register(data, ids, time) {
    setClock(data.date, time);
    const find = orders => ids.map(productOrderId => {
      const item = orders.find(order => order.productOrderId === productOrderId);
      assert.ok(item?.id, `출고 등록 대상 ${productOrderId} 없음`);
      return item.id;
    });
    let result;
    if (viaDiscord) {
      const reply = await bot(`${data.date} 지정 상품을 상자별로 출고 등록해줘.`, [
        ['read_order_packing', { query: null, offset: 0 }],
        prep => ['register_order_dispatch', { boxIds: [], orderItemIds: find(prep.orders) }],
        registered => { assert.equal(registered.ok, true, JSON.stringify(registered)); result = registered; return '지정 출고를 등록했습니다.'; },
      ]);
      assert.ok(result, reply.content);
    } else {
      const prep = await read(packing);
      result = await read(intake + '/dispatch', json('POST', { expectedVersion: prep.version, boxIds: [], orderItemIds: find(prep.orders) }));
    }
    assert.equal(result.registeredCount, ids.length);
    assert.equal(result.registeredQuantity, ids.length);
    return result.dispatchBoxes.map(item => item.dispatchNumber);
  }

  async function logen(date, time, count) {
    const registeredAt = new Date(clock(date, time)).toISOString();
    const route = logenExport + '?' + new URLSearchParams({ date, registeredAt });
    if (viaDiscord) {
      const reply = await bot(`${date} ${time}의 로젠 업로드 파일 링크를 줘.`, [
        ['get_shipping_board', { date, registeredAt: null, search: null, batchId: null }],
        result => {
          assert.ok(result.dispatchJobs.some(job => job.registeredAt === registeredAt));
          return ['get_logen_export', { date, registeredAt }];
        },
        result => { assert.equal(result.boxCount, count); return '요청한 로젠 파일을 확인했습니다.'; },
      ]);
      const href = reply.content.match(/\]\((https:\/\/system0\.example\/api\/shipping\/logen-export\?[^)]+)\)/)?.[1];
      assert.ok(href, reply.content);
      const link = new URL(href);
      assert.equal(link.pathname + link.search, route);
    }
    const rows = parseLogenRows(await sheet(await web(route), 'rus00'));
    assert.equal(rows.length, count);
    return rows;
  }

  async function match(date, printed) {
    const attach = printedLabels(printed, date);
    const expected = printed.filter(row => bySellerOrder.get(row.sellerOrderId).provider === 'naver')
      .map(row => [bySellerOrder.get(row.sellerOrderId).productOrderId, '택배,등기,소포', '로젠택배', row.tracking]).sort();
    let output;
    if (viaDiscord) {
      let runId;
      const reply = await bot(`첨부 로젠 출력완료 파일을 ${date} 작업으로 매칭하고 네이버 등록 상태를 조회한 뒤 등록용 엑셀을 만들어줘.`, [
        ['import_invoice_files', { date }],
        result => {
          assert.equal(result.ok, true, JSON.stringify(result));
          assert.equal(result.targetSource, 'collected_orders');
          assert.equal(result.fileActions.pendingCount, 0);
          runId = result.runId;
          return ['check_invoice_registration', { runId: null, date, includeCarryover: true }];
        },
        result => {
          assert.ok(result.runIds.includes(runId));
          assert.equal(result.summary.succeeded, 1);
          return ['read_invoice', { runId }];
        },
        result => {
          assert.equal(result.fileActions.pendingCount, expected.length);
          return ['get_invoice_file', { runId, mode: 'export' }];
        },
        result => { assert.equal(result.attached, true, JSON.stringify(result)); return '네이버 등록용 엑셀을 첨부했습니다.'; },
      ], [attach]);
      assert.equal(reply.files?.length, 1, reply.content);
      output = workbookRows(reply.files[0].attachment, '발송처리');
    } else {
      const matched = await read(invoiceImport, multipart({ sourceDate: date, deliveryCompanyCode: 'KGB' }, [['courierFiles', attach]]), 201);
      assert.equal(matched.run.targetSource, 'collected_orders');
      assert.equal(matched.fileActions.pendingCount, 0);
      const preview = await read(`/api/invoices/${matched.run.id}/check`, json('POST', {}));
      assert.equal(preview.fileActions.pendingCount, expected.length);
      const response = await web(`/api/invoices/${preview.run.id}/file`, json('POST', { mode: 'export', expectedVersion: preview.viewVersion }));
      output = await sheet(response, '발송처리');
    }
    const [header, ...rows] = output;
    assert.deepEqual(header, ['상품주문번호', '배송방법', '택배사', '송장번호']);
    assert.deepEqual(rows.sort(), expected);
    return rows;
  }

  async function status(date = null) {
    const boxes = viaDiscord ? (await callBot(date ? `${date} 상자의 등록 상태를 알려줘.` : '날짜 전체에서 판매채널 등록 확인을 기다리는 상자를 알려줘.',
      'read_dispatch_boxes', { date, query: null, offset: 0 })).boxes
      : (await read(dispatchStatus + '?' + new URLSearchParams(date ? { date } : { pending: '1' }))).boxes;
    return boxes.map(box => ({ number: box.dispatchNumber, day: box.dispatchDate, carriedOver: box.carriedOver,
      provider: box.channels[0].provider, pid: box.productOrderIds[0], tracking: box.tracking?.number || null,
      completed: Boolean(box.completedAt), canComplete: box.canComplete, canCheckNaver: box.canCheckNaver }))
      .sort((left, right) => left.number.localeCompare(right.number));
  }

  async function board(date) {
    const result = viaDiscord ? (await callBot(`${date}의 출고보드 작업과 이월분을 알려줘.`,
      'get_shipping_board', { date, registeredAt: null, batchId: null, search: null })).registered
      : (await read('/api/shipping/board?date=' + date)).fulfillment;
    const carryovers = viaDiscord ? result.groups.flatMap(group => group.carryovers || [])
      : result.boxes.filter(item => item.carriedOver).map(({ dispatchDate, dispatchNumber }) => ({ dispatchDate, dispatchNumber }));
    const packingNumbers = viaDiscord ? result.groups.flatMap(group => group.dispatchNumbers || [])
      : result.boxes.filter(box => box.dispatchState === 'ready' && !box.completedAt).map(box => box.dispatchNumber);
    const event = app.locals.db.prepare("SELECT source, details_json FROM work_audit WHERE action = 'shipping.board.view' ORDER BY id DESC LIMIT 1").get();
    const evidence = JSON.parse(event.details_json).board;
    assert.equal(event.source, source);
    assert.equal(evidence.date, date);
    assert.equal(evidence.totals.readyBoxCount, result.boxCount);
    assert.equal(evidence.totals.carryoverReadyBoxCount, result.carriedOverBoxCount);
    assert.deepEqual(evidence.boxes.filter(box => box.boardState === 'ready' && box.dispatchDate !== date)
      .map(({ dispatchNumber }) => dispatchNumber).sort(), carryovers.map(({ dispatchNumber }) => dispatchNumber).sort());
    return { boxCount: result.boxCount, carriedOver: result.carriedOverBoxCount, completed: result.completedBoxCount,
      awaiting: result.awaitingConfirmationBoxCount, packingNumbers: packingNumbers.sort(),
      carryovers: carryovers.sort((a, b) => a.dispatchNumber.localeCompare(b.dispatchNumber)) };
  }

  async function confirmNaver(date, rows) {
    for (const [pid, , , tracking] of rows) platformTracking.set(pid, tracking);
    setClock(date, '23:55:00');
    return scheduledNaverCheck();
  }

  return { source, collect, workDateOrders, register, logen, match, status, board, confirmNaver };
}

const pids = orders => orders.map(order => order.productOrderId);
const sellerIds = orders => orders.map(order => order.orderId);
const sellerRows = rows => rows.map(row => row.sellerOrderId);
const expectedCompletion = count => ({ eligible: count, complete: count, pending: 0, conflict: 0, skipped: 0, failed: 0 });

test('3일 출고 시나리오와 웹·디스코드 결과 비교', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: clock(days.d2, '09:00:00') });
  const d2 = dayOrders(days.d2, 15, 5), d1 = dayOrders(days.d1, 8, 2), d = dayOrders(days.d, 1, 1);
  const preparedD2 = [...d2.naver.slice(0, 13), d2.coupang[0]], waitingD2 = [...d2.naver.slice(13), ...d2.coupang.slice(1)];
  const preparedD1 = [...d1.naver.slice(0, 7), d1.coupang[0]], waitingD1 = [d1.naver[7], d1.coupang[1]];
  const desks = [await desk(t, 'web', [d2, d1, d]), await desk(t, 'discord', [d2, d1, d])];
  const outcomes = new Map(desks.map(entry => [entry, {}]));
  let interrupted = false;
  const step = async (title, callback) => t.test(title, { skip: interrupted && '이전 단계 실패' }, async () => {
    try {
      const snapshots = [];
      for (const entry of desks) snapshots.push(await callback(entry, outcomes.get(entry)));
      assert.deepEqual(snapshots[1], snapshots[0], '웹과 디스코드는 같은 주문과 송장 결과를 반환합니다.');
    } catch (error) {
      interrupted = true;
      throw error;
    }
  });

  await step('테스트1 · D-2 두 채널에서 20건을 수집하고 재수집해도 중복되지 않는다', async entry => {
    assert.deepEqual(await entry.collect(d2), [15, 5]);
    assert.deepEqual(await entry.collect(d2), [0, 0]);
    const orders = await entry.workDateOrders(d2.date);
    assert.deepEqual(orders, [...d2.naver.map(item => ['naver', item.productOrderId, d2.date]),
      ...d2.coupang.map(item => ['coupang', item.productOrderId, d2.date])].sort());
    return orders;
  });

  await step('테스트2 · D-2 준비된 로젠 14행과 네이버 등록용 13행을 비교한다', async (entry, state) => {
    await entry.register(d2, pids(preparedD2), '09:20:00');
    state.oldNumbers = await entry.register(d2, pids(waitingD2), '09:21:00');
    const printed = await entry.logen(d2.date, '09:20:00', 14);
    assert.deepEqual(sorted(sellerRows(printed)), sorted(sellerIds(preparedD2)));
    state.d2Export = await entry.match(d2.date, printed);
    assert.equal(state.d2Export.length, 13);
    const status = await entry.status(d2.date);
    assert.equal(status.length, 20);
    const coop = status.find(box => box.pid === d2.coupang[0].productOrderId);
    assert.equal(coop.tracking, printed.find(row => row.sellerOrderId === d2.coupang[0].orderId).tracking);
    assert.equal(coop.completed, false);
    return { printed, sheets: state.d2Export, status };
  });

  await step('테스트3 · D-2 네이버 13건을 완료하고 송장이 연결된 쿠팡 상자를 당일 출고보드에 유지한다', async (entry, state) => {
    assert.deepEqual(await entry.confirmNaver(d2.date, state.d2Export), expectedCompletion(13));
    const status = await entry.status(d2.date), awaiting = await entry.status();
    assert.deepEqual(sorted(status.filter(box => box.completed).map(box => box.pid)), sorted(pids(preparedD2.slice(0, 13))));
    assert.deepEqual(sorted(status.filter(box => !box.tracking).map(box => box.pid)), sorted(pids(waitingD2)));
    assert.deepEqual(awaiting.map(box => [box.pid, box.canComplete, box.canCheckNaver]), [[d2.coupang[0].productOrderId, true, false]]);
    const board = await entry.board(d2.date);
    assert.equal(board.completed, 13);
    const coupangNumber = status.find(box => box.pid === d2.coupang[0].productOrderId).number;
    state.originalBoardNumbers = [...state.oldNumbers, coupangNumber].sort();
    assert.equal(board.boxCount, 7);
    assert.equal(board.awaiting, 0);
    assert.deepEqual(board.packingNumbers, state.originalBoardNumbers);
    const registeredExport = await entry.logen(d2.date, '09:20:00', 1);
    assert.deepEqual(sellerRows(registeredExport), sellerIds([d2.coupang[0]]));
    return { status, awaiting, board, registeredExport };
  });

  await step('테스트4 · 송장 연결 상자도 판매채널 완료 전에는 이월 포장에 포함한다', async (entry, state) => {
    assert.deepEqual(await entry.collect(d1), [8, 2]);
    const previousBoard = await entry.board(d2.date);
    assert.equal(previousBoard.completed, 13);
    assert.equal(previousBoard.awaiting, 0);
    assert.deepEqual(previousBoard.packingNumbers, state.originalBoardNumbers);
    await entry.register(d1, pids(preparedD1), '14:20:00');
    await entry.register(d1, pids(waitingD1), '14:21:00');
    const board = await entry.board(d1.date), status = await entry.status(d1.date);
    assert.equal(board.boxCount, 17);
    assert.equal(board.carriedOver, 7);
    assert.equal(board.awaiting, 0);
    assert.deepEqual(board.carryovers.map(box => [box.dispatchDate, box.dispatchNumber]), state.originalBoardNumbers.map(number => [d2.date, number]).sort());
    const unlabelled = status.filter(box => !box.tracking);
    assert.equal(unlabelled.filter(box => box.provider === 'naver').length, 10);
    assert.equal(unlabelled.filter(box => box.provider === 'coupang').length, 6);
    return { board, status };
  });

  await step('테스트5 · D-1 오후 출고와 이월 로젠 9행을 매칭하고 당일 밤에 네이버 8건을 확인한다', async (entry, state) => {
    const newLabels = await entry.logen(d1.date, '14:20:00', 8);
    assert.deepEqual(sorted(sellerRows(newLabels)), sorted(sellerIds(preparedD1)));
    const oldLabels = await entry.logen(d2.date, '09:21:00', 6);
    const old = oldLabels.find(row => row.sellerOrderId === d2.naver[13].orderId);
    assert.ok(old);
    const printed = [...newLabels, old];
    assert.deepEqual([...new Set(printed.map(row => row.orderRef.slice(0, 8)))].sort(), ['20261203', '20261204']);
    state.d1Export = await entry.match(d1.date, printed);
    assert.equal(state.d1Export.length, 8);
    assert.deepEqual(await entry.confirmNaver(d1.date, state.d1Export), expectedCompletion(8));
    const pending = await entry.status();
    assert.deepEqual(sorted(pending.map(box => box.pid)), sorted(pids([d2.coupang[0], d1.coupang[0]])));
    assert.equal(pending.find(box => box.pid === d1.coupang[0].productOrderId).tracking,
      printed.find(row => row.sellerOrderId === d1.coupang[0].orderId).tracking);
    return { printed, exported: state.d1Export, pending };
  });

  await step('테스트6 · 이월 포장 9상자 중 2상자는 판매채널 등록 확인도 기다린다', async entry => {
    t.mock.timers.setTime(clock(d.date, '08:50:00'));
    const board = await entry.board(d.date), status = await entry.status(d.date), pending = await entry.status();
    const completed = [...await entry.status(d2.date), ...await entry.status(d1.date)].filter(box => box.completed);
    assert.equal(completed.length, 21);
    assert.ok(completed.every(box => box.provider === 'naver'));
    assert.equal(board.boxCount, 9);
    assert.equal(board.carriedOver, 9);
    assert.equal(board.awaiting, 0);
    assert.equal(status.filter(box => !box.tracking && box.provider === 'naver').length, 2);
    assert.equal(status.filter(box => !box.tracking && box.provider === 'coupang').length, 5);
    assert.equal(pending.length, 2);
    assert.deepEqual(await entry.collect(d), [1, 1]);
    await entry.register(d, pids([...d.naver, ...d.coupang]), '09:20:00');
    const printed = await entry.logen(d.date, '09:20:00', 2);
    assert.deepEqual(sorted(sellerRows(printed)), sorted(sellerIds([...d.naver, ...d.coupang])));
    const exported = await entry.match(d.date, printed);
    assert.deepEqual(exported.map(row => row[0]), pids(d.naver));
    const after = await entry.board(d.date);
    assert.equal(after.carriedOver, 9);
    return { board, completed, pending, printed, exported, after };
  });
});
