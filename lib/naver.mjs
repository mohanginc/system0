import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { hashSync } from 'bcryptjs';

const apiRoot = 'https://api.commerce.naver.com/external';
const dayMs = 86400000;
const text = value => typeof value === 'string' ? value.trim() : '';
const amount = (...values) => values.find(value => Number.isSafeInteger(value)) ?? null;
export const shippedNaverStatuses = new Set(['DELIVERING', 'DELIVERED', 'PURCHASE_DECIDED', '배송중', '배송완료', '구매확정']);

function currentClaimFields(item, product) {
  const fields = { RETURN: 'return', EXCHANGE: 'exchange', CANCEL: 'cancel', ADMIN_CANCEL: 'cancel' };
  const productStatus = text(product.claimStatus), productId = text(product.claimId);
  const productType = text(product.claimType) || (productStatus.startsWith('RETURN_') || product.productOrderStatus === 'RETURNED' ? 'RETURN' : '');
  const current = item.currentClaim || {};
  const field = Object.hasOwn(fields, productType) ? fields[productType] : null;
  const inferredReturn = !productType && current.return && !current.cancel && !current.exchange
    && (!productStatus || ['COLLECTING', 'COLLECT_DONE'].includes(productStatus));
  const candidate = field ? current[field] ?? item[field] : inferredReturn ? current.return : null;
  const claim = candidate && (!productId || !text(candidate.claimId) || productId === text(candidate.claimId)) ? candidate : null;
  const claimStatus = productStatus || text(claim?.claimStatus);
  const claimTime = claimStatus === 'RETURN_DONE' || product.productOrderStatus === 'RETURNED' ? claim?.returnCompletedDate
    : claimStatus === 'COLLECT_DONE' ? claim?.collectCompletedDate
      : claimStatus === 'RETURN_HOLD' ? claim?.holdbackConfigDate
        : claimStatus === 'RETURN_REQUEST' ? claim?.claimRequestDate : '';
  const claimId = productId || text(claim?.claimId);
  return { claimStatus: claimStatus.slice(0, 80), claimType: (productType || (inferredReturn && claim ? 'RETURN' : '')).slice(0, 80),
    claimId: claimId.slice(0, 80), claimChangedAt: text(claimTime).slice(0, 80), claimRequestQuantity: amount(claim?.requestQuantity) };
}

function intakeFields(raw, product, order, lastChangedDate) {
  return {
    store: text(product.merchantChannelId), orderedAt: text(order.orderDate), paidAt: text(order.paymentDate),
    changedAt: text(lastChangedDate), status: text(product.productOrderStatus), placeOrderStatus: text(product.placeOrderStatus),
    claimStatus: text(product.claimStatus), claimType: text(product.claimType), giftReceivingStatus: text(product.giftReceivingStatus),
    externalProductId: text(product.productId), originalProductId: text(product.originalProductId),
    externalOptionId: text(product.itemNo), sellerProductCode: text(product.sellerProductCode),
    sellerOptionCode: text(product.optionManageCode), shippingGroupId: text(product.packageNumber),
    financial: {
      currency: 'KRW', orderedQuantity: amount(product.initialQuantity, product.quantity),
      unitPrice: amount(product.unitPrice), optionPrice: amount(product.optionPrice),
      initialProductAmount: amount(product.initialProductAmount, product.totalProductAmount),
      productAmount: amount(product.remainProductAmount),
      initialPaymentAmount: amount(product.initialPaymentAmount, product.totalPaymentAmount),
      paymentAmount: amount(product.remainPaymentAmount),
      initialProductDiscountAmount: amount(product.initialProductDiscountAmount, product.productDiscountAmount),
      productDiscountAmount: amount(product.remainProductDiscountAmount),
      initialSellerDiscountAmount: amount(product.initialSellerBurdenDiscountAmount, product.sellerBurdenDiscountAmount),
      sellerDiscountAmount: amount(product.remainSellerBurdenDiscountAmount), platformDiscountAmount: null,
      shippingFeeAmount: amount(product.deliveryFeeAmount), shippingExtraAmount: amount(product.sectionDeliveryFee),
      shippingDiscountAmount: amount(product.deliveryDiscountAmount),
      paymentCommissionAmount: amount(product.paymentCommission), saleCommissionAmount: amount(product.saleCommission),
      channelCommissionAmount: amount(product.channelCommission),
      expectedSettlementAmount: amount(product.expectedSettlementAmount), settlementAmount: null,
    },
    sourcePayload: raw,
  };
}

function settings() {
  const file = process.env.SYSTEM0_ENV_FILE || path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'system0', '.env');
  let config = {};
  try { config = parseEnv(readFileSync(file, 'utf8')); } catch { /* 설정이 없으면 갱신 시 안내합니다. */ }
  return { clientId: text(process.env.NAVER_CLIENT_ID) || text(config.NAVER_CLIENT_ID),
    clientSecret: text(process.env.NAVER_CLIENT_SECRET) || text(config.NAVER_CLIENT_SECRET) };
}

// 발주·발송 요청은 조회용 자동 재시도 경로를 쓰지 않는다.
export function createNaverClient({ clientId, clientSecret, fetchImpl = fetch, now = Date.now, wait = pause } = {}) {
  if (clientId === undefined && clientSecret === undefined) ({ clientId, clientSecret } = settings());
  let token = '', expiresAt = 0, lastRequestAt = 0;

  async function request(endpoint, options, label, retry = false) {
    for (let attempt = 0; ; attempt++) {
      const delay = 350 - (now() - lastRequestAt);
      if (delay > 0) await wait(delay);
      lastRequestAt = now();
      let response;
      try { response = await fetchImpl(apiRoot + endpoint, { ...options, redirect: 'error', signal: AbortSignal.timeout(20000) }); }
      catch { throw new Error(`${label}: 네이버에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요.`); }
      if (retry && (response.status === 429 || response.status >= 500) && attempt < 2) {
        await response.body?.cancel();
        await wait(1000 * 2 ** attempt);
        continue;
      }
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const error = new Error(`${label}: HTTP ${response.status}. 네이버 인증 설정·권한 또는 호출 제한을 확인해 주세요.`);
        error.status = response.status;
        throw error;
      }
      if (!body || typeof body !== 'object') throw new Error(`${label}: 네이버 응답 형식을 확인할 수 없습니다.`);
      return body;
    }
  }

  async function accessToken() {
    if (token && now() < expiresAt) return token;
    if (!clientId || !clientSecret) throw new Error('네이버 API 설정이 없습니다. 로컬 설정의 NAVER_CLIENT_ID와 NAVER_CLIENT_SECRET을 확인하고 서버를 다시 시작해 주세요.');
    const timestamp = String(now());
    let signature;
    try { signature = Buffer.from(hashSync(`${clientId}_${timestamp}`, clientSecret)).toString('base64'); }
    catch { throw new Error('네이버 API 시크릿으로 인증할 수 없습니다. 설정을 확인해 주세요.'); }
    const auth = await request('/v1/oauth2/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ client_id: clientId, timestamp, grant_type: 'client_credentials', client_secret_sign: signature, type: 'SELF' }),
    }, '네이버 인증');
    if (!text(auth.access_token)) throw new Error('네이버 인증 응답에 토큰이 없습니다.');
    token = auth.access_token;
    expiresAt = now() + Math.max(0, (Number(auth.expires_in) || 3600) - 60) * 1000;
    return token;
  }

  return {
    async registerInvoices(units) {
      const ids = new Set(units.map(unit => unit.productOrderId));
      if (!units.length || units.length > 30 || ids.size !== units.length ||
        units.some(unit => !/^\d{1,80}$/.test(unit.productOrderId) || unit.deliveryCompanyCode !== 'KGB' || !/^\d{11}$/.test(unit.trackingNumber))) {
        throw new Error('네이버 상품주문번호, 로젠 송장 및 요청 수량을 확인해 주세요.');
      }
      const credential = await accessToken();
      const dispatchDate = new Date(now() + 9 * 3600000).toISOString().replace('Z', '+09:00');
      const dispatchProductOrders = units.map(({ productOrderId, deliveryCompanyCode, trackingNumber }) =>
        ({ productOrderId, deliveryMethod: 'DELIVERY', deliveryCompanyCode, trackingNumber, dispatchDate }));
      const { data } = await request('/v1/pay-order/seller/product-orders/dispatch', {
        method: 'POST', headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ dispatchProductOrders }),
      }, '네이버 송장 등록');
      const ok = data?.successProductOrderIds ?? [];
      const errors = data?.failProductOrderInfos ?? [];
      if (!Array.isArray(ok) || !Array.isArray(errors)) throw new Error('네이버 발송 결과 확인이 필요합니다.');
      const failed = errors.map(item => item?.productOrderId);
      const all = [...ok, ...failed];
      if (new Set(all).size !== all.length || all.some(id => !ids.has(id))) throw new Error('네이버 발송 응답 범위를 확인해 주세요.');
      return new Map([...ids].map(id => [id, ok.includes(id) ? 'accepted' : failed.includes(id) ? 'rejected' : 'unknown']));
    },
    async getProductOrderIds(orderId) {
      if (typeof orderId !== 'string' || orderId !== orderId.trim() || !/^[A-Za-z0-9_-]{1,80}$/.test(orderId)) {
        throw new Error('조회할 주문번호를 확인해 주세요.');
      }
      const read = async () => request(`/v1/pay-order/seller/orders/${encodeURIComponent(orderId)}/product-order-ids`, {
        method: 'GET', headers: { Authorization: `Bearer ${await accessToken()}`, Accept: 'application/json' },
      }, '상품주문번호 조회', true);
      let result;
      try { result = await read(); }
      catch (error) {
        if (error.status !== 401) throw error;
        token = ''; expiresAt = 0;
        result = await read();
      }
      if (!Array.isArray(result.data)
        || result.data.some(id => typeof id !== 'string' || id !== id.trim() || !/^[A-Za-z0-9_-]{1,80}$/.test(id))
        || new Set(result.data).size !== result.data.length) {
        throw new Error('네이버 상품주문번호 목록 응답을 확인할 수 없습니다.');
      }
      // 빈 목록은 등록 완료를 뜻하지 않습니다. 호출자는 미확인 상태로 유지합니다.
      return result.data;
    },
    async queryProductOrders(productOrderIds, { includeIntake = false, allowMissing = false } = {}) {
      if (!Array.isArray(productOrderIds) || !productOrderIds.length || productOrderIds.length > 10000
        || productOrderIds.some(id => typeof id !== 'string' || !id.trim() || id !== id.trim() || id.length > 80)
        || new Set(productOrderIds).size !== productOrderIds.length) {
        throw new Error('조회할 상품주문번호를 확인해 주세요.');
      }
      const orders = [];
      for (let offset = 0; offset < productOrderIds.length; offset += 300) {
        const ids = productOrderIds.slice(offset, offset + 300), expected = new Set(ids);
        // POST /query는 조회 전용입니다. 발주 확인·발송 API는 호출하지 않습니다.
        const read = async () => request('/v1/pay-order/seller/product-orders/query', {
          method: 'POST', headers: { Authorization: `Bearer ${await accessToken()}`, Accept: 'application/json',
            'Content-Type': 'application/json' },
          body: JSON.stringify({ productOrderIds: ids, quantityClaimCompatibility: true }),
        }, '송장 등록 상태 조회', true);
        let result;
        try { result = await read(); }
        catch (error) {
          if (error.status !== 401) throw error;
          token = ''; expiresAt = 0;
          result = await read();
        }
        if (!Array.isArray(result.data)) throw new Error('네이버 상품주문 상세 응답을 확인할 수 없습니다.');
        const seen = new Set();
        for (const item of result.data) {
          const product = item.productOrder, order = item.order;
          const productOrderId = text(product?.productOrderId), orderId = text(order?.orderId);
          const claim = product ? currentClaimFields(item, product) : null;
          const returnEvidence = product?.productOrderStatus === 'RETURNED' || claim?.claimType === 'RETURN' && Boolean(claim.claimStatus);
          const needsQuantity = !returnEvidence && (includeIntake || !shippedNaverStatuses.has(product?.productOrderStatus));
          const remainQuantity = Number.isSafeInteger(product?.remainQuantity) && product.remainQuantity >= 0 ? product.remainQuantity : undefined;
          if (!productOrderId || !orderId || !expected.has(productOrderId) || seen.has(productOrderId)
            || !text(product.productOrderStatus) || needsQuantity && remainQuantity === undefined) {
            throw new Error('네이버 상품주문번호·상태·잔여 수량 응답을 확인할 수 없습니다.');
          }
          seen.add(productOrderId);
          const address = product.shippingAddress || {}, delivery = item.delivery || {};
          if (!returnEvidence && delivery.trackingNumber != null && typeof delivery.trackingNumber !== 'string') {
            throw new Error('네이버 송장번호 응답의 문자 형식을 확인해 주세요.');
          }
          orders.push({ productOrderId, orderId, status: product.productOrderStatus,
            store: text(product.merchantChannelId),
            ...(product.logisticsCompanyId || product.deliveryAttributeType === 'ARRIVAL_GUARANTEE'
              || product.fulfillment === true ? { externalFulfillment: true } : {}),
            placeOrderStatus: text(product.placeOrderStatus), remainQuantity,
            trackingNumber: text(delivery.trackingNumber), deliveryCompanyCode: text(delivery.deliveryCompany),
            deliveryMethod: text(delivery.deliveryMethod), deliveryStatus: text(delivery.deliveryStatus),
            ...(returnEvidence && text(delivery.sendDate) ? { sentAt: text(delivery.sendDate) } : {}),
            isWrongTrackingNumber: delivery.isWrongTrackingNumber === true,
            recipient: text(address.name), phone: text(address.tel1) || text(address.tel2),
            address: text(address.baseAddress), detailAddress: text(address.detailedAddress),
            ...(includeIntake ? { ...intakeFields(item, product, order, item.lastChangedDate),
              originalName: text(product.productName), productName: text(product.productName), optionName: text(product.productOption),
              quantity: product.remainQuantity } : {}),
            changedAt: (text(item.lastChangedDate) || text(product.lastChangedDate)).slice(0, 80),
            ...claim });
        }
        if (!allowMissing && seen.size !== expected.size) throw new Error('네이버에서 일부 상품주문을 조회하지 못했습니다. 완료 상태로 처리하지 않았습니다.');
      }
      return orders;
    },
    async confirmProductOrders(productOrderIds) {
      if (!Array.isArray(productOrderIds) || !productOrderIds.length || productOrderIds.length > 10000
        || productOrderIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id))
        || new Set(productOrderIds).size !== productOrderIds.length) {
        throw new Error('발주 확인할 상품주문번호를 확인해 주세요.');
      }
      const confirmedIds = [], addressChangedIds = [], failed = [];
      for (let offset = 0; offset < productOrderIds.length; offset += 30) {
        const ids = productOrderIds.slice(offset, offset + 30);
        const write = credential => request('/v1/pay-order/seller/product-orders/confirm', {
          method: 'POST', headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ productOrderIds: ids }),
        }, '네이버 발주 확인');
        let result;
        try {
          const credential = await accessToken();
          try { result = await write(credential); }
          catch (error) {
            if (error.status !== 401) throw error;
            token = ''; expiresAt = 0;
            result = await write(await accessToken());
          }
        } catch (error) {
          // 연결 오류나 5xx를 받으면 발주 확인이 이미 실행되었을 수 있으므로 재전송하지 않습니다.
          const code = error.status >= 400 && error.status < 500 ? `http_${error.status}` : 'unverified';
          for (const productOrderId of ids) failed.push({ productOrderId, code, message: error.message });
          continue;
        }
        const data = result.data, expected = new Set(ids), outcomes = new Map();
        const successes = data?.successProductOrderInfos ?? [], failures = data?.failProductOrderInfos ?? [];
        const remember = (item, outcome) => {
          const id = item?.productOrderId;
          if (expected.has(id)) outcomes.set(id, outcomes.has(id) ? null : outcome);
        };
        if (Array.isArray(successes) && Array.isArray(failures)) {
          for (const item of successes) {
            const changed = item?.isReceiverAddressChanged;
            remember(item, changed === undefined || typeof changed === 'boolean'
              ? { confirmed: true, addressChanged: changed === true } : null);
          }
          for (const item of failures) {
            const code = text(item?.code);
            remember(item, { code: /^[0-9]{4,10}$/.test(code) ? code : 'naver_rejected',
              message: '네이버에서 해당 상품주문의 발주 확인을 처리하지 못했습니다.' });
          }
        }
        for (const productOrderId of ids) {
          const outcome = outcomes.get(productOrderId);
          if (outcome?.confirmed) {
            confirmedIds.push(productOrderId);
            if (outcome.addressChanged) addressChangedIds.push(productOrderId);
          } else {
            failed.push({ productOrderId, ...(outcome || { code: 'unverified', message: '네이버 발주 확인 결과를 확인하지 못했습니다.' }) });
          }
        }
      }
      return { confirmedIds, addressChangedIds, failed };
    },
    async listNewOrders({ includeIntake = false, lookbackDays = 7 } = {}) {
      if (!Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 180) {
        throw new Error('조회 기간은 1일에서 180일까지 지정할 수 있습니다.');
      }
      const end = now(), start = end - lookbackDays * dayMs;
      const orders = new Map();
      for (let from = start; from < end; from += dayMs) {
        for (let page = 1; ; page++) {
          if (page > 1000) throw new Error('네이버 조회 페이지가 너무 많아 완료하지 못했습니다. 이전 조회 결과를 확인해 주세요.');
          const query = new URLSearchParams({ from: new Date(from).toISOString(), to: new Date(Math.min(from + dayMs, end)).toISOString(),
            rangeType: 'PAYED_DATETIME', productOrderStatuses: 'PAYED', placeOrderStatusType: 'NOT_YET',
            quantityClaimCompatibility: 'true', page: String(page), pageSize: '300' });
          const read = async () => request(`/v1/pay-order/seller/product-orders?${query}`, {
            method: 'GET', headers: { Authorization: `Bearer ${await accessToken()}`, Accept: 'application/json' },
          }, '신규 주문 조회', true);
          let result;
          try { result = await read(); }
          catch (error) {
            if (error.status !== 401) throw error;
            token = ''; expiresAt = 0;
            result = await read();
          }
          const data = result.data;
          if (!Array.isArray(data?.contents) || typeof data.pagination?.hasNext !== 'boolean'
            || (data.pagination.hasNext && !data.contents.length)) throw new Error('네이버 주문 목록·페이지 응답을 확인할 수 없습니다.');
          for (const item of data.contents) {
            const product = item.content?.productOrder, order = item.content?.order;
            if (!product || !order || !text(product.productOrderStatus) || !text(product.placeOrderStatus)) {
              throw new Error('네이버 주문 상태 응답을 확인할 수 없습니다.');
            }
            const productOrderId = text(product.productOrderId), orderId = text(order.orderId);
            if (!productOrderId || !orderId || productOrderId !== text(item.productOrderId)) {
              throw new Error('네이버 주문번호·상품주문번호를 확인할 수 없습니다.');
            }
            const key = includeIntake ? JSON.stringify([text(product.merchantChannelId), productOrderId]) : productOrderId;
            if (product.productOrderStatus !== 'PAYED' || product.placeOrderStatus !== 'NOT_YET') {
              orders.delete(key); continue;
            }
            if (!Number.isSafeInteger(product.remainQuantity) || product.remainQuantity < 0 || !text(product.productName)) {
              throw new Error('네이버 상품주문번호·상품명·잔여 수량을 확인할 수 없습니다.');
            }
            if (!product.remainQuantity) { orders.delete(key); continue; }
            const address = product.shippingAddress || {};
            orders.set(key, { productOrderId, orderId, originalName: product.productName.trim(),
              productName: product.productName.trim(), optionName: text(product.productOption), quantity: product.remainQuantity,
              recipient: text(address.name), phone: text(address.tel1) || text(address.tel2), address: text(address.baseAddress),
              ...(includeIntake ? intakeFields(item, product, order, item.lastChangedDate ?? product.lastChangedDate) : {}) });
          }
          if (!data.pagination.hasNext) break;
        }
      }
      return { from: new Date(start).toISOString(), to: new Date(end).toISOString(), orders: [...orders.values()] };
    },
  };
}
