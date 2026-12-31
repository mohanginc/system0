import { createHmac } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { closedCoupangClaim, normalizeCoupangOrders } from './coupang-normalize.mjs';

export { coupangGroupIssue, coupangInvoiceState } from './coupang-normalize.mjs';
export const coupangConfirmationLimit = 50;

const day = 86400000;
const kst = value => new Date(value + 9 * 3600000).toISOString().slice(0, 10);
const badResponse = () => new Error('쿠팡 응답에서 주문·배송 식별자 또는 처리 결과를 확인할 수 없습니다.');

// WING은 최대 18자리 배송번호도 JSON 숫자로 보낸다. Number를 거친 값은 복구할 수 없다.
function parseBody(raw) {
  return JSON.parse(raw, (_, value, context) => typeof value === 'number' && !Number.isSafeInteger(value)
    && /^-?\d+$/.test(context.source) ? context.source : value);
}

function id(value) {
  if (!(Number.isSafeInteger(value) || typeof value === 'string') || !/^\d{1,19}$/.test(value) || /^0+$/.test(value)) throw badResponse();
  return String(value);
}

function wireId(value) {
  const digits = id(value);
  return digits.startsWith('0') ? digits : JSON.rawJSON(digits);
}

function* ranges(from, to) {
  const parse = value => {
    const time = Date.parse(value + 'T00:00:00Z');
    if (!Number.isFinite(time) || kst(time) !== value) throw new Error('쿠팡 주문 조회 기간을 확인해 주세요.');
    return time;
  };
  const start = parse(from), end = parse(to);
  if (start > end) throw new Error('쿠팡 주문 조회 기간을 확인해 주세요.');
  for (let date = start; date <= end; date += 31 * day) {
    yield { createdAtFrom: kst(date), createdAtTo: kst(Math.min(date + 30 * day, end)) };
  }
}

function outcomes(response, groupIds) {
  const result = new Map(groupIds.map(group => [group, 'unknown']));
  const rows = response?.data?.responseList, code = response?.data?.responseCode;
  if (!Array.isArray(rows) || ![0, 1, 99].includes(code) || rows.some(row => !result.has(String(row?.shipmentBoxId)))) return result;
  for (const group of groupIds) {
    const matches = rows.filter(row => String(row.shipmentBoxId) === group);
    if (matches.length !== 1) continue;
    const { succeed, resultCode } = matches[0];
    if (code !== 99 && succeed === true && resultCode === 'OK') result.set(group, 'accepted');
    if (code !== 0 && succeed === false && typeof resultCode === 'string' && resultCode && resultCode !== 'OK') result.set(group, 'rejected');
  }
  return result;
}

export function createCoupangClient({ vendorId, accessKey, secretKey, fetchImpl = fetch, request = fetchImpl,
  now = Date.now, wait = pause } = {}) {
  const vendorPath = version => '/v2/providers/openapi/apis/api/v' + version + '/vendors/' + vendorId;

  async function call(method, path, query = {}, body) {
    if (!/^[A-Za-z0-9]+$/.test(vendorId || '') || !accessKey?.trim() || !secretKey?.trim()) {
      throw new Error('쿠팡 업체코드와 API 키 설정을 확인해 주세요.');
    }
    const params = new URLSearchParams(query).toString();
    const url = 'https://api-gateway.coupang.com' + path + (params ? '?' + params : '');
    for (let attempt = 0; ; attempt++) {
      const date = new Date(now()).toISOString().slice(2, 19).replace(/[-:]/g, '') + 'Z';
      const signature = createHmac('sha256', secretKey).update(date + method + path + params).digest('hex');
      const authorization = 'CEA algorithm=HmacSHA256, access-key=' + accessKey + ', signed-date=' + date + ', signature=' + signature;
      let response;
      try {
        response = await request(url, { method, redirect: 'error', signal: AbortSignal.timeout(20000),
          headers: { Authorization: authorization, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: body && JSON.stringify(body) });
      } catch {
        // 요청이나 원문 예외에는 인증값이 들어갈 수 있으므로 사용자·감사 기록에 넘기지 않는다.
        throw new Error('쿠팡 연결에 실패했습니다. 실제 처리 여부를 다시 조회해 주세요.');
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (method === 'GET' && (response.status === 429 || response.status >= 500) && attempt < 2) {
          const seconds = Number(response.headers?.get('retry-after'));
          if (seconds <= 10) {
            await wait((seconds > 0 ? seconds : 2 ** attempt) * 1000);
            continue;
          }
        }
        if (response.status === 400 && method === 'GET' && /\/\d+\/ordersheets$/.test(path)) return { data: [] };
        throw new Error('쿠팡 API 요청 실패 (HTTP ' + response.status + '). 인증·허용 IP·호출 제한을 확인해 주세요.');
      }
      let result;
      try { result = parseBody(await response.text()); } catch { throw badResponse(); }
      if (String(result?.code) !== '200') throw badResponse();
      return result;
    }
  }

  async function pages(path, fields) {
    const result = [], tokens = new Set();
    let token;
    do {
      const page = await call('GET', path, { ...fields, maxPerPage: 50, ...(token ? { nextToken: token } : {}) });
      if (!Array.isArray(page.data)) throw badResponse();
      result.push(...page.data);
      token = page.nextToken;
      if (token != null && (typeof token !== 'string' || tokens.has(token))) throw badResponse();
      tokens.add(token);
    } while (token);
    return result;
  }

  // 결제 단계 취소는 status 및 orderId가 없어야 한다. 상품준비중 출고 중지는 RU와 UC에서 모두 확인한다.
  async function listClaims({ from, to }) {
    const result = [];
    for (const range of ranges(from, to)) {
      for (const filter of [{ cancelType: 'CANCEL' }, { status: 'RU' }, { status: 'UC' }, { status: 'CC' }, { status: 'PR' }]) {
        for (const claim of await pages(vendorPath(6) + '/returnRequests', { ...range, ...filter })) {
          id(claim?.orderId);
          result.push({ ...claim, filter: filter.status || filter.cancelType });
        }
      }
    }
    return result;
  }

  function validateSheet(sheet, orderId) {
    if (sheet?.vendorId && sheet.vendorId !== vendorId) throw badResponse();
    if (id(sheet?.orderId) !== orderId || !sheet.orderItems?.length || !Array.isArray(sheet.orderItems)) throw badResponse();
    for (const item of sheet.orderItems) id(item?.vendorItemId);
    return id(sheet.shipmentBoxId);
  }

  async function collectOrders({ from, to }) {
    const boxes = new Map();
    for (const range of ranges(from, to)) {
      for (const status of ['ACCEPT', 'INSTRUCT']) {
        const sheets = await pages(vendorPath(5) + '/ordersheets', {
          createdAtFrom: range.createdAtFrom + '+09:00', createdAtTo: range.createdAtTo + '+09:00', status });
        for (const sheet of sheets) {
          const group = validateSheet(sheet, id(sheet?.orderId)), saved = boxes.get(group);
          if (saved && (String(saved.orderId) !== String(sheet.orderId)
            || (saved.status === sheet.status && JSON.stringify(saved) !== JSON.stringify(sheet)))) throw badResponse();
          if (!saved || (saved.status === 'ACCEPT' && sheet.status === 'INSTRUCT')) boxes.set(group, sheet);
          else if (saved.status !== sheet.status && sheet.status !== 'ACCEPT') throw badResponse();
        }
      }
    }
    // 과거 주문도 선택 기간이 끝난 뒤 출고중지·취소를 접수할 수 있다.
    const today = kst(now());
    const claims = await listClaims({ from, to: to < today ? today : to });
    return normalizeCoupangOrders([...boxes.values()], claims);
  }

  async function getOrderDetails(orders) {
    const sheets = [], seen = new Set();
    for (const orderId of new Set(orders.map(order => id(order.orderId)))) {
      const result = await call('GET', vendorPath(5) + '/' + orderId + '/ordersheets');
      if (!Array.isArray(result.data)) throw badResponse();
      for (const sheet of result.data) {
        const shipment = validateSheet(sheet, orderId);
        if (seen.has(shipment)) throw badResponse();
        seen.add(shipment);
        sheets.push(sheet);
      }
    }
    if (!orders.length) return [];
    const today = kst(now());
    const missing = orders.filter(order => !sheets.some(sheet => String(sheet.orderId) === order.orderId));
    const days = sheets.map(sheet => String(sheet.orderedAt || '').slice(0, 10)).filter(Boolean);
    for (const order of missing) {
      const time = Date.parse(order.orderedAt || order.registeredAt);
      days.push(kst(Number.isFinite(time) ? time : now() - 30 * day));
    }
    const earliest = days.sort()[0];
    const from = earliest && earliest <= today ? earliest : kst(now() - 30 * day);
    const claims = await listClaims({ from, to: today });
    const rows = normalizeCoupangOrders(sheets, claims);
    for (const order of missing) {
      const closed = closedCoupangClaim(order, claims);
      if (closed) rows.push(closed);
    }
    return rows;
  }

  async function confirmOrders(orders) {
    const groups = new Map(), results = new Map();
    for (const row of orders) {
      const group = id(row.shippingGroupId);
      groups.set(group, groups.get(group) !== false && row.status === 'ACCEPT' && row.canConfirm === true
        && row.quantity > 0 && !row.trackingNumber && !row.claimStatus);
    }
    const ids = [...groups.keys()].filter(key => groups.get(key));
    for (let start = 0; start < ids.length; start += coupangConfirmationLimit) {
      const batch = ids.slice(start, start + coupangConfirmationLimit);
      const response = await call('PATCH', vendorPath(4) + '/ordersheets/acknowledgement', {},
        { vendorId, shipmentBoxIds: batch.map(wireId) });
      for (const [group, result] of outcomes(response, batch)) results.set(group, result);
    }
    return results;
  }

  async function registerInvoices(units) {
    if (!units?.length || new Set(units.map(row => row.productOrderId)).size !== units.length
      || new Set(units.map(row => id(row.externalOptionId))).size !== units.length) throw badResponse();
    const group = id(units[0].shippingGroupId), order = id(units[0].orderId);
    const preSplitShipped = units[0].preSplitShipped === true;
    const splitShipping = preSplitShipped || new Set(units.map(row => row.trackingNumber)).size > 1;
    if (units.some(unit => id(unit.orderId) !== order || id(unit.shippingGroupId) !== group
      || (unit.preSplitShipped === true) !== preSplitShipped || !unit.productOrderId
      || !Number.isSafeInteger(unit.quantity) || unit.quantity < 1 || unit.deliveryCompanyCode !== 'KGB'
      || !/^\d{10,11}$/.test(unit.trackingNumber) || (unit.split === true && !splitShipping))) {
      throw new Error('쿠팡 묶음배송번호·수량·분리배송·로젠 송장을 확인해 주세요.');
    }
    const orderSheetInvoiceApplyDtos = units.map(unit => ({
      shipmentBoxId: wireId(group), orderId: wireId(order), vendorItemId: wireId(unit.externalOptionId),
      deliveryCompanyCode: unit.deliveryCompanyCode, invoiceNumber: unit.trackingNumber,
      splitShipping, preSplitShipped, estimatedShippingDate: '',
    }));
    const response = await call('POST', vendorPath(4) + '/orders/invoices', {}, { vendorId, orderSheetInvoiceApplyDtos });
    const result = outcomes(response, [group]).get(group);
    return new Map(units.map(unit => [unit.productOrderId, result]));
  }

  return { collectOrders, confirmOrders, getOrderDetails, listClaims, registerInvoices };
}
