import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createCoupangClient, coupangGroupIssue, coupangInvoiceState } from '../lib/channels/coupang.mjs';

const today = '2026-12-28', range = { from: '2026-12-01', to: today };
const config = { vendorId: 'A00123456', accessKey: 'access-test', secretKey: 'secret-test',
  now: () => Date.parse(today + 'T08:30:00+09:00'), wait: async () => {} };
const group = '123456789012345678', other = '123456789012345679', tracking = '04566668901';
const won = units => ({ currencyCode: 'KRW', units, nanos: 0 });
const item = { vendorItemId: 202, sequenceNo: '001', sellerProductName: '가상 쿠션', sellerProductItemName: '흰색',
  vendorItemName: '가상 쿠션 흰색', shippingCount: 2, cancelCount: 0, holdCountForCancel: 0,
  salesPrice: won(10000), orderPrice: won(20000), discountPrice: won(2500), coupangDiscount: won(500) };
const sheet = { shipmentBoxId: JSON.rawJSON(group), orderId: 1234, status: 'INSTRUCT', shipmentType: 'THIRD_PARTY',
  orderedAt: '2026-12-24T00:00:01', paidAt: '2026-12-24T00:00:02', orderItems: [item], shippingPrice: won(0), remotePrice: null,
  receiver: { name: '가상', safeNumber: '0502-1234-5678', addr1: '서울 가상구 시험로 1', addr2: '402호', postCode: '01234' },
  orderer: { email: 'private@example.test' }, parcelPrintMessage: '경비실에 맡겨 주세요', overseaShippingInfoDto: { otpNumber: 'private-otp' } };
const unit = { orderId: '1234', productOrderId: 'item1', externalOptionId: '202', shippingGroupId: group, quantity: 2,
  trackingNumber: tracking, deliveryCompanyCode: 'KGB' };
const data = (rows, nextToken = '') => Response.json({ code: 200, data: rows, nextToken });
const change = (responseList, responseCode = 0) => data({ responseCode, responseList });
const ok = shipmentBoxId => ({ shipmentBoxId, succeed: true, resultCode: 'OK' });
function mock(handle) {
  const calls = [];
  const api = createCoupangClient({ ...config, request: async (url, opts) => {
    const { pathname: path, searchParams } = new URL(url);
    const call = { path, query: Object.fromEntries(searchParams), ...opts };
    calls.push(call);
    return handle(call, calls.length);
  } });
  return { api, calls };
}

async function details(sheets, claim = () => []) {
  const { api } = mock(({ path, query }) => data(path.endsWith('/returnRequests') ? claim(query) : sheets));
  return api.getOrderDetails([unit]);
}

test('쿠팡 일자 조회의 UTC 서명과 KST 날짜, 짧은 페이지·상태 이동·18자리 ID·원본 금액·안심번호 보존', async () => {
  const { api, calls } = mock(({ query }) => {
    if (query.status === 'ACCEPT' && !query.nextToken) return data([{ ...sheet, status: 'ACCEPT' }], 'aa+/=');
    if (query.status === 'ACCEPT') return data([{ ...sheet, status: 'ACCEPT', shipmentBoxId: JSON.rawJSON(other) }]);
    return data(query.status === 'INSTRUCT' ? [sheet] : []);
  });
  const rows = await api.collectOrders(range);
  assert.equal(calls[0].path, '/v2/providers/openapi/apis/api/v5/vendors/A00123456/ordersheets');
  assert.equal(calls[0].headers.Authorization, 'CEA algorithm=HmacSHA256, access-key=access-test, signed-date=261227T233000Z, signature=b4afd063fafbd127e89b844f38563b8f8107551bfe3ba746eff7066332d361ad');
  assert.equal(calls[0].query.createdAtFrom, '2026-12-01+09:00');
  assert.equal(calls[1].query.nextToken, 'aa+/=');
  assert.ok(calls.every(call => call.redirect === 'error' && call.method === 'GET'));
  assert.deepEqual(rows.map(row => [row.shippingGroupId, row.state, row.canConfirm]),
    [[group, 'pending', false], [other, 'hold', true]]);
  const [first] = rows;
  assert.equal(first.productOrderId, 'cp-' + createHash('sha256').update('["1234","123456789012345678","202"]').digest('hex'));
  assert.equal(first.orderedAt, '2026-12-23T15:00:01.000Z');
  assert.equal(first.shippingAddress.tel1, sheet.receiver.safeNumber);
  assert.equal(first.sourcePayload.shippingAddress.detailedAddress, '402호');
  assert.equal(first.sourcePayload.shippingMemo, sheet.parcelPrintMessage);
  assert.equal(first.financial.paymentAmount, 18000);
  assert.equal(first.financial.sellerDiscountAmount, 2000);
  assert.equal(first.financial.shippingFeeAmount, 0);
  assert.equal(first.financial.shippingExtraAmount, null);
  assert.doesNotMatch(JSON.stringify(rows), /private|secret-test|access-test/);
});

test('쿠팡 결제액은 판매자 할인만 차감하며 할인 부담이 불명확하면 추정하지 않는다', async () => {
  for (const [total, platform, expected] of [[0,0,20000],[2500,2500,20000],[2500,0,17500],[2500,3000,null],[2500,null,null]]) {
    const [order] = await details([{ ...sheet, orderItems: [{ ...item,
      discountPrice: won(total), coupangDiscount: platform === null ? null : won(platform) }] }]);
    assert.equal(order.financial.paymentAmount, expected);
    assert.equal(order.financial.productDiscountAmount, total);
    assert.equal(order.financial.platformDiscountAmount, platform);
  }
});

test('쿠팡 상세 400은 해당 주문만 격리하며 묶음·옵션·전량 증거가 일치해야 반품으로 확정한다', async () => {
  const target = { ...unit, orderId: '8901', shippingGroupId: other, productOrderId: 'item2' };
  const full = { shipmentBoxId: other, vendorItemId: 202, purchaseCount: 2, cancelCount: 2 };
  for (const [overrides, proven] of [[{},true],[{ shipmentBoxId: group },false],[{ vendorItemId: 203 },false],
    [{ cancelCount: 1 },false],[{ purchaseCount: 1 },false],[{ shipmentBoxId: null },false]]) {
    const { api, calls } = mock(({ path, query }) => {
      if (path.endsWith('/8901/ordersheets')) return new Response(null, { status: 400 });
      if (path.endsWith('/1234/ordersheets')) return data([sheet]);
      return data(query.status === 'CC' ? [{ orderId: 8901, receiptStatus: 'RETURNS_COMPLETED', receiptType: 'RETURN',
        returnItems: [{ ...full, ...overrides }] }] : []);
    });
    const rows = await api.getOrderDetails([target,unit]);
    assert.equal(coupangInvoiceState(rows.find(r => r.orderId === unit.orderId), unit).state, 'unregistered');
    const result = coupangInvoiceState(rows.find(r => r.orderId === target.orderId), target);
    assert.equal(result.state, proven ? 'returned' : 'unknown');
    if (proven) assert.equal(result.claimOnly, true);
    assert.ok(calls.every(c => c.method === 'GET'));
  }
  const sent = { ...sheet, status: 'FINAL_DELIVERY', invoiceNumber: tracking, deliveryCompanyCode: 'KGB' };
  const [partial] = await details([sent], q => q.status === 'CC' ? [{ orderId: 1234, receiptType: 'RETURN',
    receiptStatus: 'RETURNS_COMPLETED', returnItems: [{ ...full, shipmentBoxId: group, cancelCount: 1 }] }] : []);
  assert.equal(partial.claimStatus, 'CLAIM_REVIEW');
  assert.equal(coupangInvoiceState(partial, unit).state, 'hold');
});

test('조회 기간 분할과 429 읽기 재시도, 페이지 토큰 반복·잘못된 날짜·업체 불일치는 성공 처리하지 않는다', async () => {
  const { api, calls } = mock((_, n) => n === 1 ? new Response(null, { status: 429 }) : data([]));
  await api.collectOrders({ from: '2026-11-27', to: today });
  assert.deepEqual(calls.filter(c => c.query.status === 'INSTRUCT').map(c => [c.query.createdAtFrom, c.query.createdAtTo]),
    [['2026-11-27+09:00', '2026-12-27+09:00'], ['2026-12-28+09:00', '2026-12-28+09:00']]);
  await assert.rejects(api.collectOrders({ from: '2026-02-30', to: today }), /조회 기간/);
  for (const handle of [() => data([], 'repeated'), () => data({}), () => data([{ ...sheet, vendorId: 'A99999' }])]) {
    await assert.rejects(mock(handle).api.collectOrders(range), /응답/);
  }
});

test('수집 후 ACCEPT만 50개 단위로 발주하며 부분 실패·누락을 구분하고 18자리 숫자를 손실 없이 쓴다', async () => {
  const seen = [];
  const { api, calls } = mock(({ body }, n) => {
    seen.push(JSON.parse(body, (_, value, ctx) => typeof value === 'number' ? ctx.source : value).shipmentBoxIds);
    return n === 1 ? change([ok(JSON.rawJSON(group)), { shipmentBoxId: JSON.rawJSON(other), succeed: false, resultCode: 'INVALID_STATUS' }], 1) : change([ok(51)]);
  });
  const ids = [group, other, ...Array.from({ length: 49 }, (_, i) => String(i + 3))];
  const orders = ids.map(shippingGroupId => ({ shippingGroupId, status: 'ACCEPT', canConfirm: true, quantity: 2 }));
  const result = await api.confirmOrders([...orders, ...orders, { ...orders[0], shippingGroupId: '53', status: 'INSTRUCT' }]);
  assert.deepEqual(seen.map(rows => rows.length), [50, 1]);
  assert.ok(calls.every(c => c.method === 'PATCH' && c.path.endsWith('/ordersheets/acknowledgement')));
  assert.deepEqual(seen.flat(), ids);
  assert.equal(result.get(group), 'accepted');
  assert.equal(result.get(other), 'rejected');
  assert.equal(result.get('3'), 'unknown');
  assert.equal(result.get('51'), 'accepted');
});

test('쿠팡 결제단계 취소와 출고중지·반품 접수, 환불 대기 수량을 중복 차감하지 않는다', async () => {
  const prior = mock(({ query }) => {
    if (query.status === 'ACCEPT') return data([{ ...sheet, status: 'ACCEPT' }]);
    if (query.status === 'RU' && query.createdAtTo === today) return data([{ orderId: 1234, returnItems: [{ vendorItemId: 202 }] }]);
    return data([]);
  });
  const [priorOrder] = await prior.api.collectOrders({ from: '2026-12-24', to: '2026-12-24' });
  assert.equal(priorOrder.canConfirm, false);
  assert.equal(priorOrder.claimStatus, 'RELEASE_STOP_UNCHECKED');
  for (const filter of ['RU', 'UC', 'CANCEL']) {
    const { api, calls } = mock(({ path, query }) => {
      if (path.endsWith('/ordersheets')) return data([sheet]);
      return data((query.cancelType || query.status) === filter ? [{ orderId: 1234, returnItems: [{ vendorItemId: 202, cancelCount: 1 }] }] : []);
    });
    const [order] = await api.getOrderDetails([unit]);
    assert.equal(calls[0].path, '/v2/providers/openapi/apis/api/v5/vendors/A00123456/1234/ordersheets');
    assert.ok(calls.some(c => c.query.cancelType === 'CANCEL' && !c.query.status && !c.query.orderId));
    assert.equal(coupangInvoiceState(order, unit).state, 'hold');
    assert.ok(coupangGroupIssue([order], [unit]));
  }
  for (const [overrides, quantity, state] of [
    [{ shippingCount: 5, holdCountForCancel: 1, cancelCount: 2 }, 2, 'hold'],
    [{ shippingCount: 5, cancelCount: 2 }, 3, 'pending'],
    [{ cancelCount: 2 }, 0, 'closed'], [{ cancelCount: 3 }, 0, 'hold'], [{ cancelCount: null }, 0, 'hold'],
  ]) {
    const [row] = await details([{ ...sheet, orderItems: [{ ...item, ...overrides }] }]);
    assert.equal(row.quantity, quantity);
    assert.equal(row.state, state);
    assert.equal(row.financial.paymentAmount, null);
    if (state === 'closed') assert.equal(coupangInvoiceState(row, unit).state, 'cancelled');
  }
});

test('원천옵션 수량을 다시 곱하지 않으며 알 수 없는 배송유형·가린 배송지·어긋난 구성은 보류한다', async () => {
  const bundle = { ...item, upBundleItem: true, upBundleSize: 2, upBundleVendorItemId: 800, upBundleVendorItemName: '쿠션 2개' };
  const [row] = await details([{ ...sheet, orderItems: [bundle] }]);
  assert.equal(row.quantity, 2);
  assert.equal(row.sourcePayload.columns.upBundleSize, 2);
  assert.equal(row.state, 'pending');
  for (const overrides of [{ status: 'UNKNOWN' }, { status: 'NONE_TRACKING' }, { shipmentType: 'ROCKET_GROWTH' },
    { invoiceNumber: 4566668901 },
    { receiver: { ...sheet.receiver, addr2: '****' } }, { orderItems: [{ ...bundle, shippingCount: 1 }] }]) {
    const [held] = await details([{ ...sheet, ...overrides }]);
    assert.equal(held.state, 'hold');
    assert.equal(coupangInvoiceState(held, unit).state, 'hold');
  }
  await assert.rejects(details([{ ...sheet, orderItems: [item, { ...item, sequenceNo: '002' }] }]), /같은 옵션/);
});

test('쿠팡 묶음의 누락·단일 옵션 분리·수량 변화 차단, 승인된 서로 다른 옵션은 배송번호별로 한 요청만 전송', async () => {
  const units = [unit, { ...unit, productOrderId: 'item2', externalOptionId: '203', trackingNumber: '04566668902' }];
  const orders = await details([{ ...sheet, ableSplitShipping: true, orderItems: [item, { ...item, vendorItemId: 203 }] }]);
  assert.ok(coupangGroupIssue(orders, [unit]));
  assert.ok(coupangGroupIssue(orders, [unit, unit]));
  assert.ok(coupangGroupIssue(orders, [{ ...unit, quantity: 1 }, units[1]]));
  assert.ok(coupangGroupIssue(orders.map(row => ({ ...row, ableSplitShipping: false })), units));
  assert.equal(coupangGroupIssue(orders, units), null);
  const { api, calls } = mock(() => change([ok(JSON.rawJSON(group))]));
  await assert.rejects(api.registerInvoices([unit, unit]));
  await assert.rejects(api.registerInvoices([{ ...unit, split: true }]));
  assert.equal(calls.length, 0);
  assert.deepEqual([...(await api.registerInvoices(units)).values()], ['accepted', 'accepted']);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.path, '/v2/providers/openapi/apis/api/v4/vendors/A00123456/orders/invoices');
  assert.equal(call.method, 'POST');
  assert.equal(call.body.match(/"shipmentBoxId":123456789012345678/g).length, 2);
  const dtos = JSON.parse(call.body).orderSheetInvoiceApplyDtos;
  assert.deepEqual(dtos.map(row => [row.splitShipping, row.preSplitShipped, row.vendorItemId, row.invoiceNumber]),
    [[true, false, 202, tracking], [true, false, 203, '04566668902']]);
});

test('분리 후 바뀐 배송번호는 원주문 상세로 대조하고 실제 택배사·번호·발송 상태가 일치해야 등록으로 인정한다', async () => {
  const sent = { ...sheet, shipmentBoxId: JSON.rawJSON(other), splitShipping: true, status: 'DEPARTURE',
    invoiceNumber: tracking, deliveryCompanyName: '로젠택배', receiver: { name: '***' } };
  const [order] = await details([sent]);
  assert.equal(order.shippingGroupId, other);
  assert.equal(coupangInvoiceState(order, unit).state, 'registered');
  assert.equal(coupangInvoiceState({ ...order, splitShipping: false }, unit).state, 'unknown');
  assert.equal(coupangInvoiceState({ ...order, shipmentType: 'ROCKET_GROWTH' }, unit).state, 'hold');
  assert.equal(coupangInvoiceState({ ...order, deliveryCompanyCode: 'CJGLS' }, unit).state, 'mismatch');
  assert.equal(coupangInvoiceState({ ...order, trackingNumber: '04566668902' }, unit).state, 'mismatch');
  assert.equal(coupangInvoiceState({ ...order, trackingNumber: '' }, unit).state, 'unknown');
  assert.equal(coupangInvoiceState({ ...order, status: 'INSTRUCT' }, unit).state, 'hold');
  const [returned] = await details([sent], q => q.status === 'CC' ? [{ orderId: 1234,
    receiptType: 'RETURN', receiptStatus: 'RETURNS_COMPLETED',
    returnItems: [{ vendorItemId: 202, shipmentBoxId: other, purchaseCount: 2, cancelCount: 2 }] }] : []);
  assert.equal(coupangInvoiceState(returned, unit).state, 'returned');
  const [left] = await details([{ ...sheet, splitShipping: true, orderItems: [{ ...item, vendorItemId: 203 }] }]);
  const next = { ...unit, externalOptionId: '203', preSplitShipped: true, split: true };
  assert.equal(coupangGroupIssue([order, left], [next]), null);
  const { api, calls } = mock(() => change([ok(JSON.rawJSON(group))]));
  await api.registerInvoices([next]);
  assert.equal(JSON.parse(calls[0].body).orderSheetInvoiceApplyDtos[0].preSplitShipped, true);
});

test('응답 중복·누락과 HTTP 200 부분 거절을 구분하며 인증정보·응답 본문을 노출하거나 쓰기를 재시도하지 않는다', async () => {
  const entry = ok(JSON.rawJSON(group));
  for (const [rows, code, result] of [[[], 0, 'unknown'], [[entry, entry], 0, 'unknown'], [[ok(222)], 0, 'unknown'],
    [[entry], 99, 'unknown'], [[{ ...entry, succeed: false, resultCode: 'INVALID_STATUS' }], 99, 'rejected']]) {
    const { api } = mock(() => change(rows, code));
    assert.equal((await api.registerInvoices([unit])).get(unit.productOrderId), result);
  }
  for (const handle of [() => new Response(config.secretKey, { status: 500 }), () => new Response(config.secretKey),
    () => { throw new Error('URL ' + config.accessKey); }]) {
    const { api, calls } = mock(handle);
    await assert.rejects(api.registerInvoices([unit]), error => {
      assert.doesNotMatch(error.message, /secret-test|access-test/);
      return true;
    });
    assert.equal(calls.length, 1);
  }
});
