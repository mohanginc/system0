import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createDiscordHandler } from '../lib/discord-bot.mjs';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { days, destination, json, multipart, naverOrder, workbook, workbookRows } from './fixtures/dispatch-carryover.mjs';
import { createApp } from './fixtures/business-app.mjs';

const date = days.d2;
const intakePath = '/api/order-intake';
const invoicesPath = '/api/invoices';
const boxesPath = '/api/dispatch-completion?date=' + date;
const savedAddress = [destination.baseAddress, destination.detailedAddress].join(' ');
const maskedAddress = '서울 가상구 가상길 **** (가상아파트)';
const typedCourierAddress = '서울 가상구 실습대로 41 102호';
const discordScope = { guildId: '111111111111111111', channelId: '222222222222222222', userId: '333333333333333333' };
const discordConfig = { secret: 'invoice-address-review-test', guildId: discordScope.guildId, channelIds: [discordScope.channelId],
  userIds: [discordScope.userId], plainMessageChannelIds: [discordScope.channelId], publicOrigin: 'https://system0.example' };

function printedFile(boxes) {
  return workbook('가상 로젠 출력완료.xlsx', [
    ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'],
    ...boxes.map(box => [box.trackingNumber, dispatchReference(date, box.id), 1, box.originalNumber || '', 1, '10:00:00',
      box.courierRecipient ?? destination.name, destination.tel1, box.courierAddress ?? maskedAddress]),
  ]);
}

async function scenario(t, naverOrders, { discord = false } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(date + 'T01:00:00Z') });
  const addressCalls = [], sellerReads = [], sellerRegistered = new Map();
  let modelSteps, modelFailure, previousBotMessageId, callId = 0, eventId = 666666666666666660n;
  const addressReviewRequests = [];
  const client = { responses: { async create(request) {
    if (!request.text?.format.name) {
      try {
        assert.equal(request.store, false);
        const sent = JSON.stringify(request.input.filter(item => item.role !== 'user'));
        assert.ok(!sent.includes(typedCourierAddress));
        for (const value of [destination.name, destination.baseAddress, destination.tel1, maskedAddress]) {
          assert.ok(!sent.includes(value), '업무 에이전트에게 배송지나 연락처 원문을 보내지 않습니다.');
        }
        const step = modelSteps.shift();
        assert.ok(step, '예정된 도구 호출만 실행해야 합니다.');
        const previous = request.input.findLast(item => item.type === 'function_call_output');
        const next = typeof step === 'function' ? step(JSON.parse(previous.output)) : step;
        if (typeof next === 'string') return { output_text: next };
        const [name, args] = next;
        assert.ok(request.tools.some(tool => tool.name === name), name);
        const call_id = 'address_review_' + ++callId;
        return { output: [{ type: 'function_call', call_id, id: 'fc_' + callId, name, arguments: JSON.stringify(args) }] };
      } catch (error) {
        modelFailure = error;
        throw error;
      }
    }
    const rows = JSON.parse(request.input);
    if (request.text?.format.name === 'invoice_addresses') {
      addressCalls.push(...rows);
      return { output_text: JSON.stringify({ items: rows.map(({ id }) => ({ id, verdict: 'uncertain' })) }) };
    }
    assert.equal(request.text?.format.name, 'product_names');
    return { output_text: JSON.stringify({ items: rows.map(({ id, originalName }) => ({
      id, cleanedName: originalName, needsAttention: false, note: '',
    })) }) };
  } } };
  const naver = { listNewOrders: async () => ({ orders: naverOrders }), confirmProductOrders: async ids => ({ confirmedIds: ids }),
    queryProductOrders: async ids => {
      sellerReads.push(ids);
      return naverOrders.filter(order => ids.includes(order.productOrderId)).map(order => {
        const trackingNumber = sellerRegistered.get(order.productOrderId) || '';
        return { ...order, remainQuantity: 1, status: trackingNumber ? 'DELIVERING' : 'PAYED', trackingNumber,
          deliveryCompanyCode: trackingNumber ? 'KGB' : '', recipient: destination.name, phone: destination.tel1,
          address: destination.baseAddress, detailAddress: destination.detailedAddress };
      });
    } };
  const app = createApp({ databasePath: ':memory:', client, model: 'fixture', naver, apiKey: '', discordConfig: discord ? discordConfig : null });
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    app.locals.db.close();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const handleDiscord = discord && createDiscordHandler({ config: { ...discordConfig, baseUrl: base }, fetcher(url, options) {
    const target = new URL(url);
    assert.equal(target.origin, base);
    if (target.pathname.endsWith('/address-reviews') && options.method === 'POST') {
      addressReviewRequests.push({ path: target.pathname, body: JSON.parse(options.body) });
    }
    return fetch(url, options);
  } });
  async function bot(text, steps) {
    modelSteps = [...steps];
    modelFailure = null;
    const id = String(eventId++), botMessageId = String(eventId++);
    const reply = await handleDiscord({ ...discordScope, id, botMessageId, replyToId: previousBotMessageId, kind: 'message', text });
    previousBotMessageId = botMessageId;
    if (modelFailure) throw modelFailure;
    assert.equal(modelSteps.length, 0, reply?.content);
    return reply.content;
  }
  async function request(path, input, status = 200) {
    const response = await fetch(base + path, input);
    assert.equal(response.status, status, response.status === status ? path : `${path} ${await response.clone().text()}`);
    return response;
  }
  const read = async (...args) => (await request(...args)).json();
  const collect = () => read(intakePath + '/collect', json('POST', { workDate: date, lookbackDays: 7 }));
  const pack = () => read(intakePath + '/packing');
  async function register(order, carrierEvidence) {
    const packing = await pack();
    const packed = packing.orders.find(item => item.productOrderId === order.productOrderId);
    assert.ok(packed, order.productOrderId);
    const { dispatchBoxes: [box] } = await read(intakePath + '/dispatch', json('POST', {
      expectedVersion: packing.version, boxIds: [], orderItemIds: [packed.id],
    }));
    return { ...box, order, ...carrierEvidence };
  }
  async function manual(name, carrierEvidence) {
    const { order } = await read(intakePath + '/manual', json('POST', {
      requestId: randomUUID(), workDate: date, product: { name, quantity: 1 }, paymentAmount: 10000,
      shipping: { recipient: destination.name, phone: destination.tel1, baseAddress: destination.baseAddress,
        detailedAddress: destination.detailedAddress },
    }));
    return register(order, carrierEvidence);
  }
  async function coupang(carrierEvidence) {
    const file = workbook('가상 쿠팡 주문.xlsx', [
      ['주문번호', '묶음배송번호', '옵션ID', '등록상품명', '구매수(수량)', '수취인이름', '수취인주소', '우편번호',
        '수취인전화번호', '운송장번호', '출고일(발송일)'],
      ['19104535100001', '100001', '200001', '가상 쿠팡 쿠션', 1, '가상 수취인', '서울 가상구 가상동 31 101호',
        destination.zipCode, destination.tel1, '', ''],
    ]);
    await read(intakePath + '/coupang', multipart({ workDate: date }, [['file', file]]));
    const order = (await pack()).orders.find(item => item.provider === 'coupang');
    return register(order, carrierEvidence);
  }
  const upload = boxes => read(invoicesPath + '/import', multipart({ sourceDate: date, deliveryCompanyCode: 'KGB' },
    [['courierFiles', printedFile(boxes)]]), 201);
  const dispatchBox = async id => (await read(boxesPath)).boxes.find(box => box.id === id);
  return { request, read, collect, register, manual, coupang, upload, dispatchBox, addressCalls, sellerReads, sellerRegistered,
    bot, addressReviewRequests };
}

const runPath = view => invoicesPath + '/' + view.run.id;
const resolve = (read, view, key, decision, status = 200) => read(runPath(view) + '/address-reviews',
  json('POST', { key, decision, expectedVersion: view.viewVersion }), status);
const download = async response => Buffer.from(await response.arrayBuffer());
const shippingRows = buffer => workbookRows(buffer, '발송처리').slice(1).map(row => [row[0], row[3]]);

test('주소 판단 보류는 같은 원본 송장만 연결하고 네이버 엑셀과 판매채널 완료를 분리한다', async t => {
  const knownOrder = naverOrder(1), reviewOrder = naverOrder(2);
  const { request, read, collect, register, manual, coupang, upload, dispatchBox, addressCalls, sellerReads, sellerRegistered } =
    await scenario(t, [knownOrder, reviewOrder]);
  await collect();
  const known = await register(knownOrder, { trackingNumber: '45689000001', courierAddress: savedAddress });
  const reviewedNaver = await register(reviewOrder, { trackingNumber: '45689000002' });
  const reviewedManual = await manual('가상 수동 쿠션', { trackingNumber: '45689000003' });
  const reviewedCoupang = await coupang({ trackingNumber: '45689000004' });
  const different = await manual('수취인 불일치 주문', { trackingNumber: '45689000005', courierRecipient: '다른 수취인' });
  const matchedManual = await manual('정상 연결된 수동 주문', { trackingNumber: '45689000006', courierAddress: savedAddress });
  const unknown = { id: 999990, trackingNumber: '45689000007', courierAddress: savedAddress };
  const callsBeforeReview = sellerReads.length;
  let view = await upload([known, reviewedNaver, reviewedManual, reviewedCoupang, different, matchedManual, unknown]);
  assert.ok(addressCalls.length > 0, 'LLM이 주소를 실제로 미확정으로 판정해야 합니다.');

  const reviewFor = box => view.addressReviews.find(review => review.boxId === box.id);
  const resolvedFor = box => view.resolvedAddressReviews.find(review => review.boxId === box.id);
  assert.deepEqual(view.addressReviews.map(review => review.boxId).sort(), [reviewedNaver.id, reviewedManual.id, reviewedCoupang.id].sort());
  assert.deepEqual(view.resolvedAddressReviews, []);
  assert.equal(reviewFor(different), undefined);
  const knownFor = box => view.knownDispatchOrders.find(order => order.source.dispatchBoxId === box.id);
  assert.deepEqual(view.knownDispatchOrders.map(order => [order.source.dispatchBoxId, order.state]), [
    [reviewedManual.id, 'hold'], [reviewedCoupang.id, 'hold'], [different.id, 'hold'], [matchedManual.id, 'ready'],
  ]);
  assert.deepEqual(knownFor(matchedManual).trackingNumbers, [matchedManual.trackingNumber]);
  assert.ok(view.knownDispatchOrders.every(order => order.sourceType === 'registered_dispatch' && !order.itemIds.length));
  const represented = new Set(view.knownDispatchOrders.flatMap(order => order.courierRowKeys));
  assert.deepEqual(view.unmatchedCouriers.filter(row => !represented.has(row.key)).map(row => row.trackingNumber), [unknown.trackingNumber]);
  assert.equal(knownFor(unknown), undefined);
  assert.ok(view.currentOrders.every(order => !order.channels.includes('manual') && !order.channels.includes('coupang')));
  for (const [box, provider] of [[reviewedManual, 'manual'], [reviewedNaver, 'naver'], [reviewedCoupang, 'coupang']]) {
    const review = reviewFor(box);
    assert.deepEqual([review.provider, review.boxId, review.trackingNumber, review.carrierCode, review.courierAddress],
      [provider, box.id, box.trackingNumber, 'KGB', maskedAddress]);
    assert.ok(review.dispatchAddress && review.key && review.source);
    assert.equal((await dispatchBox(box.id)).tracking?.number, undefined);
  }
  await request(runPath(view) + '/file', json('POST', { mode: 'auto', expectedVersion: view.viewVersion }), 400);
  assert.equal(sellerReads.length, callsBeforeReview);
  const check = () => read(runPath(view) + '/check', json('POST', {}));
  view = await check();
  const saved = await download(await request(runPath(view) + '/file', json('POST', { mode: 'auto', expectedVersion: view.viewVersion })));
  assert.deepEqual(shippingRows(saved), [[knownOrder.productOrderId, known.trackingNumber]]);

  view = await read(runPath(view));
  const before = view;
  const manualKey = reviewFor(reviewedManual).key;
  view = await resolve(read, view, manualKey, 'hold');
  assert.equal(view.viewVersion, before.viewVersion);
  assert.equal(reviewFor(reviewedManual).key, manualKey);
  assert.equal((await dispatchBox(reviewedManual.id)).tracking?.number, undefined);
  assert.equal(view.fileActions.pendingCount, before.fileActions.pendingCount);

  for (const box of [reviewedManual, reviewedCoupang]) {
    const key = reviewFor(box).key;
    const prior = view;
    view = await resolve(read, view, key, 'confirm');
    assert.equal(reviewFor(box), undefined);
    assert.equal(resolvedFor(box).key, key);
    assert.equal(resolvedFor(box).trackingNumber, box.trackingNumber);
    assert.deepEqual([knownFor(box).state, knownFor(box).trackingNumbers], ['ready', [box.trackingNumber]]);
    const updated = await dispatchBox(box.id);
    assert.equal(updated.tracking.number, box.trackingNumber);
    assert.equal(view.unmatchedCouriers.find(row => row.trackingNumber === box.trackingNumber)?.trackingLinked, true);
    assert.equal(updated.completedAt, null);
    assert.equal(view.fileActions.pendingCount, prior.fileActions.pendingCount);
    await resolve(read, prior, key, 'confirm', 409);
  }

  view = await resolve(read, view, reviewFor(reviewedNaver).key, 'confirm');
  assert.equal(view.addressReviews.length, 0);
  const resolved = view.resolvedAddressReviews;
  assert.deepEqual(resolved.map(review => review.boxId).sort(), [reviewedNaver.id, reviewedManual.id, reviewedCoupang.id].sort());
  view = await read(runPath(view));
  assert.deepEqual(view.resolvedAddressReviews, resolved);
  const afterNaver = await dispatchBox(reviewedNaver.id);
  assert.equal(afterNaver.tracking.number, reviewedNaver.trackingNumber);
  assert.equal(afterNaver.completedAt, null);
  assert.equal(sellerReads.length, callsBeforeReview + 1, '주소 확인만으로 네이버 등록 상태를 조회하지 않습니다.');
  const itemFor = order => view.items.find(item => item.productOrderId === order.productOrderId);
  assert.equal(itemFor(reviewOrder).registrationPrecheck, 'unchecked');
  const beforeCheck = await download(await request(runPath(view) + '/file',
    json('POST', { mode: 'export', expectedVersion: view.viewVersion })));
  assert.deepEqual(shippingRows(beforeCheck), [[knownOrder.productOrderId, known.trackingNumber]]);

  sellerRegistered.set(knownOrder.productOrderId, known.trackingNumber);
  view = await check();
  assert.deepEqual(sellerReads.at(-1).sort(), [knownOrder.productOrderId, reviewOrder.productOrderId].sort());
  assert.deepEqual([itemFor(knownOrder).registrationPrecheck, itemFor(reviewOrder).registrationPrecheck], ['complete', 'pending']);
  assert.equal(view.fileActions.pendingCount, 1);

  const regenerated = await download(await request(runPath(view) + '/file',
    json('POST', { mode: 'export', expectedVersion: view.viewVersion })));
  assert.deepEqual(shippingRows(regenerated), [[reviewOrder.productOrderId, reviewedNaver.trackingNumber]]);
  assert.equal(sellerReads.length, callsBeforeReview + 2);
  const original = await download(await request(runPath(view) + '/download'));
  assert.deepEqual(original, saved);
  assert.equal((await dispatchBox(different.id)).tracking?.number, undefined);
});

test('다른 출고에서 같은 로젠 송장이 확인되면 이전 주소 확인을 저장할 수 없다', async t => {
  const knownOrder = naverOrder(3);
  const { read, collect, register, manual, upload, dispatchBox } = await scenario(t, [knownOrder]);
  await collect();
  const known = await register(knownOrder, { trackingNumber: '45689000100', courierAddress: savedAddress });
  const first = await manual('가상 수동 상자', { trackingNumber: '45689000101' });
  const other = await manual('다른 가상 상자', { trackingNumber: first.trackingNumber, courierAddress: savedAddress });
  const alreadyLinked = await manual('주문 관리에서 송장을 연결한 상자', { trackingNumber: '45689000102' });
  const conflicting = await manual('연결 후 중복 송장이 확인된 상자', { trackingNumber: alreadyLinked.trackingNumber, courierAddress: savedAddress });
  const prior = await upload([known, first, alreadyLinked]);
  const review = prior.addressReviews.find(candidate => candidate.boxId === first.id);
  assert.ok(review);
  const key = prior.addressReviews.find(candidate => candidate.boxId === alreadyLinked.id).key;
  await read(`/api/dispatch-completion/${alreadyLinked.id}/manual-tracking`, json('POST', {
    carrierCode: 'KGB', trackingNumber: alreadyLinked.trackingNumber, reason: '등록 배송지 확인',
  }));
  const reopened = await read(runPath(prior));
  assert.deepEqual(reopened.resolvedAddressReviews.map(candidate => [candidate.boxId, candidate.key]), [[alreadyLinked.id, key]]);

  await upload([known, other, conflicting]);
  const latest = await read(runPath(prior));
  assert.equal(latest.addressReviews.some(candidate => candidate.boxId === first.id), false);
  assert.deepEqual(latest.resolvedAddressReviews, []);
  assert.notEqual(latest.unmatchedCouriers.find(row => row.trackingNumber === alreadyLinked.trackingNumber)?.trackingLinked, true);
  await resolve(read, latest, review.key, 'confirm', 409);
  assert.equal((await dispatchBox(first.id)).tracking?.number, undefined);
  assert.equal((await dispatchBox(other.id)).tracking?.number, undefined);
});

test('디스코드는 직원이 지정한 배송지 후보만 웹과 같은 API로 보류하거나 연결한다', async t => {
  const [first, second, normal] = [naverOrder(11), naverOrder(12), naverOrder(13)];
  const { bot, read, collect, register, upload, dispatchBox, addressReviewRequests, sellerReads } =
    await scenario(t, [first, second, normal], { discord: true });
  await collect();
  const target = await register(first, { trackingNumber: '45689000201', courierAddress: typedCourierAddress });
  const other = await register(second, { trackingNumber: '45689000202' });
  const clean = await register(normal, { trackingNumber: '45689000203', courierAddress: savedAddress, originalNumber: '45689010203' });
  const view = await upload([target, other, clean]);
  const { id: runId } = view.run;
  assert.ok(view.trackingReview.groups.some(group => group.originalTrackingNumber === clean.originalNumber));
  const reviews = [target, other].map(box => view.addressReviews.find(candidate => candidate.boxId === box.id));
  assert.ok(reviews.every(Boolean));
  const [selected, wrong] = reviews;
  const beforeReads = sellerReads.length;
  const readInvoice = ['read_invoice', { runId }];
  const runLabel = '송장 작업 #' + runId;
  const targetLabel = '상품주문번호 ' + first.productOrderId;

  await bot(runLabel + ' 배송지 확인이 필요한 상품주문 목록을 보여줘.', [readInvoice, result => {
    assert.equal(result.ok, true);
    assert.deepEqual(result.addressReviews.map(review => review.key).sort(), reviews.map(review => review.key).sort());
    for (const review of result.addressReviews) {
      const actual = reviews.find(candidate => candidate.key === review.key);
      assert.equal(review.trackingNumber, actual.trackingNumber);
      assert.equal(review.dispatchNumber, actual.dispatchNumber);
      for (const key of ['dispatchAddress', 'courierAddress', 'recipient']) assert.ok(!Object.hasOwn(review, key));
    }
    return '두 상자의 배송지 확인이 필요합니다.';
  }]);
  assert.equal(addressReviewRequests.length, 0);

  const correctRequest = runLabel + '의 ' + targetLabel + '에 대해 같은 배송지라고 확인했어. 송장 '
    + target.trackingNumber + '만 연결해줘.';
  await bot(correctRequest, [
    readInvoice,
    ['resolve_invoice_address_review', { runId, key: wrong.key, decision: 'confirm' }],
    result => {
      assert.equal(result.ok, false);
      return '요청에 적힌 주문이 필요합니다.';
    },
  ]);
  await bot(runLabel + '의 상품주문번호 ' + normal.productOrderId + ' 배송지는 같다고 확인했어. 이 주문에 로젠 송장 '
    + target.trackingNumber + '을 연결해줘.', [
    readInvoice,
    ['resolve_invoice_address_review', { runId, key: selected.key, decision: 'confirm' }],
    result => {
      assert.equal(result.ok, false);
      return '지정한 상품주문과 송장이 같은 후보인지 확인해 주세요.';
    },
  ]);
  assert.equal(addressReviewRequests.length, 0);
  assert.equal((await read(runPath(view))).viewVersion, view.viewVersion);

  const holdReply = await bot(runLabel + '의 ' + targetLabel + '은 배송지 확인을 보류해줘.', [
    readInvoice,
    ['resolve_invoice_address_review', { runId, key: selected.key, decision: 'hold' }],
    result => {
      assert.equal(result.ok, true);
      return '선택한 상자의 검토를 보류했습니다.';
    },
  ]);
  assert.ok(holdReply.includes(destination.name + '(' + first.productOrderId + ')'), holdReply);
  assert.ok(!holdReply.includes(savedAddress) && !holdReply.includes(maskedAddress));
  assert.equal((await read(runPath(view))).viewVersion, view.viewVersion);
  assert.equal((await dispatchBox(target.id)).tracking?.number, undefined);

  const addressRequest = runLabel + '에서 ' + typedCourierAddress + ' 건은 내가 두 주소를 대조해 같은 배송지임을 확인했어. 이 송장을 연결해줘.';
  const connected = await bot(addressRequest, [
    readInvoice,
    result => {
      assert.deepEqual(result.addressReviews.filter(review => review.matchesAddressInRequest).map(review => review.key), [selected.key]);
      return ['resolve_invoice_address_review', { runId, key: wrong.key, decision: 'confirm' }];
    },
    result => {
      assert.equal(result.ok, false);
      return ['resolve_invoice_address_review', { runId, key: selected.key, decision: 'confirm' }];
    },
    result => {
      assert.equal(result.ok, true);
      return '지정한 로젠 송장을 연결했습니다.';
    },
  ]);
  assert.match(connected, /송장 연결/);
  assert.doesNotMatch(connected, /송장 적용 내역|송장 선택 후보|45689000203/);
  const updated = await read(runPath(view));
  assert.deepEqual(updated.addressReviews.map(candidate => candidate.boxId), [other.id]);
  assert.deepEqual(updated.resolvedAddressReviews.map(candidate => candidate.boxId), [target.id]);
  assert.deepEqual(addressReviewRequests, ['hold', 'confirm'].map(decision => ({
    path: runPath(view) + '/address-reviews', body: { key: selected.key, expectedVersion: view.viewVersion, decision },
  })));
  assert.equal((await dispatchBox(target.id)).tracking.number, target.trackingNumber);
  assert.equal((await dispatchBox(other.id)).tracking?.number, undefined);
  assert.equal(updated.items.find(item => item.productOrderId === first.productOrderId).registrationPrecheck, 'unchecked');
  assert.equal(sellerReads.length, beforeReads);
});
