import { createHash } from 'node:crypto';
import { shippingPhoneIssue } from '../shipping-contact.mjs';

const text = value => typeof value === 'string' ? value.trim() : '';
const shipped = new Set(['DEPARTURE', 'DELIVERING', 'FINAL_DELIVERY']);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

function date(value) {
  if (!text(value)) return null;
  const local = text(value).replace(' ', 'T');
  const ms = Date.parse(local + (/([+-]\d\d:\d\d|Z)$/.test(local) ? '' : '+09:00'));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// 국내 API의 기존 숫자 필드와 신규 Money 응답을 함께 읽는다. 환산·반올림·부분취소 비례 배분은 하지 않는다.
function won(value) {
  if (value?.currencyCode === 'KRW' && (value.nanos === 0 || value.nanos === undefined)) return count(value.units);
  return count(value);
}

function amounts(sheet, item, quantity) {
  const unitPrice = won(item.salesPrice), initialProductAmount = won(item.orderPrice);
  const initialProductDiscountAmount = won(item.discountPrice), platformDiscountAmount = won(item.coupangDiscount);
  const consistent = initialProductAmount !== null && initialProductDiscountAmount !== null
    && initialProductDiscountAmount <= initialProductAmount
    && (unitPrice == null || unitPrice * item.shippingCount === initialProductAmount)
    && (platformDiscountAmount != null ? platformDiscountAmount <= initialProductDiscountAmount : initialProductDiscountAmount === 0);
  // WING 엑셀 결제액은 판매자 부담만 차감한다. 쿠팡 지원금은 총 할인에 이미 포함돼 있다.
  const sellerDiscount = consistent ? initialProductDiscountAmount - (platformDiscountAmount ?? 0) : null;
  const initialPaymentAmount = consistent ? initialProductAmount - sellerDiscount : null;
  const full = quantity === item.shippingCount;
  return {
    currency: 'KRW', orderedQuantity: count(item.shippingCount), unitPrice,
    initialProductAmount, initialPaymentAmount, initialProductDiscountAmount,
    productAmount: full ? initialProductAmount : null, paymentAmount: full ? initialPaymentAmount : null,
    productDiscountAmount: full ? initialProductDiscountAmount : null, platformDiscountAmount: full ? platformDiscountAmount : null,
    sellerDiscountAmount: full ? sellerDiscount : null,
    shippingFeeAmount: won(sheet.shippingPrice), shippingExtraAmount: won(sheet.remotePrice),
  };
}

function fullClaim(entry, group, quantity) {
  return String(entry.shipmentBoxId) === group && Number.isSafeInteger(quantity) && quantity > 0
    && entry.purchaseCount === quantity && entry.cancelCount === quantity;
}

function claimFor(claims, option, group, item, sent) {
  for (const claim of claims) {
    const items = claim.returnItems;
    const ambiguous = !Array.isArray(items) || !items.length || items.some(entry => !entry?.vendorItemId);
    if (!ambiguous && !items.some(entry => String(entry.vendorItemId) === option)) continue;
    if (ambiguous) return 'CLAIM_REVIEW';
    const matches = items.filter(entry => String(entry.vendorItemId) === option);
    if (matches.every(entry => entry.shipmentBoxId && String(entry.shipmentBoxId) !== group)) continue;
    if (claim.receiptType === 'CANCEL' || claim.filter === 'CANCEL') {
      // 이미 구매 수량에서 차감한 확정 취소를 다시 차감하지 않는다.
      if (item.cancelCount > 0 && !item.holdCountForCancel && item.cancelCount < item.shippingCount
          && matches.length === 1 && String(matches[0].shipmentBoxId) === group && matches[0].cancelCount === item.cancelCount) continue;
      return 'CANCEL_REQUEST';
    }
    if (claim.receiptStatus === 'RELEASE_STOP_UNCHECKED' || claim.filter === 'RU') return 'RELEASE_STOP_UNCHECKED';
    if (claim.receiptStatus === 'RETURNS_COMPLETED' || claim.filter === 'CC') {
      return sent && matches.length === 1 && fullClaim(matches[0], group, item.shippingCount)
        ? 'RETURN_DONE' : 'CLAIM_REVIEW';
    }
    if (claim.receiptStatus === 'RETURNS_UNCHECKED' || claim.filter === 'UC') return sent ? 'RETURN_REQUEST' : 'RETURNS_UNCHECKED';
    return 'CLAIM_REVIEW';
  }
  return '';
}

function holdReason(row) {
  if (!row.validQuantity || (!row.quantity && !row.claimStatus)) return '쿠팡 주문·취소·환불 대기 수량 확인 필요';
  if (row.claimStatus) {
    if (row.claimStatus === 'RELEASE_STOP_UNCHECKED' || row.claimStatus === 'RETURNS_UNCHECKED') return '쿠팡 출고중지·반품 접수 확인 필요';
    if (row.claimStatus === 'CANCEL_REQUEST') return '쿠팡 취소·환불 대기';
    return '쿠팡 취소·반품 처리 상태 확인 필요';
  }
  if (row.shipmentType && row.shipmentType !== 'THIRD_PARTY') return '쿠팡 판매자 직접배송 대상이 아닙니다.';
  if (row.bundleIssue) return '쿠팡 자동생성 옵션 구성·수량 확인 필요';
  if (row.trackingNumber || row.invoiceUploaded) return '쿠팡에 입력된 송장 확인 필요';
  if (row.status === 'ACCEPT') return '쿠팡 상품준비중 처리 후 배송지 재조회 필요';
  if (row.status !== 'INSTRUCT') return '쿠팡 배송 상태 확인 필요';
  const { name, tel1, baseAddress, detailedAddress, zipCode } = row.shippingAddress;
  if (!name || !baseAddress || shippingPhoneIssue(tel1) || [name, tel1, baseAddress, detailedAddress, zipCode].some(value => /\*{2}|＊{2}/u.test(value))) {
    return '쿠팡 최신 수취인·전화번호·배송지 확인 필요';
  }
  return '';
}

function normalize(sheet, item, claims) {
  const orderId = String(sheet.orderId), shippingGroupId = String(sheet.shipmentBoxId);
  const externalOptionId = String(item.vendorItemId), sequenceNo = text(item.sequenceNo);
  const productOrderId = 'cp-' + digest([orderId, shippingGroupId, externalOptionId]);
  const shippingCount = count(item.shippingCount), cancelCount = count(item.cancelCount), holdCountForCancel = count(item.holdCountForCancel);
  const validQuantity = shippingCount > 0 && cancelCount !== null && holdCountForCancel !== null
    && shippingCount >= cancelCount + holdCountForCancel && (item.canceled !== true || shippingCount === cancelCount);
  const quantity = validQuantity ? shippingCount - cancelCount - holdCountForCancel : 0;
  const status = text(sheet.status) || 'UNKNOWN', sent = shipped.has(status);
  const cancelled = validQuantity && cancelCount === shippingCount;
  const claimStatus = cancelled ? 'CANCEL_DONE' : holdCountForCancel ? 'CANCEL_REQUEST' : claimFor(claims, externalOptionId, shippingGroupId, item, sent);
  const receiver = sheet.receiver || {};
  const shippingAddress = { name: text(receiver.name), tel1: text(receiver.safeNumber) || text(receiver.receiverNumber),
    baseAddress: text(receiver.addr1), detailedAddress: text(receiver.addr2), zipCode: text(receiver.postCode) };
  const originalName = text(item.sellerProductName) || text(item.vendorItemName);
  if (!originalName) throw new Error('쿠팡 등록상품명 또는 노출상품명이 누락되었습니다.');
  const carrier = text(sheet.deliveryCompanyName);
  const deliveryCompanyCode = text(sheet.deliveryCompanyCode) || (/^로젠(?:\s*택배)?$/.test(carrier) ? 'KGB' : carrier);
  const row = {
    productOrderId, nativeProductOrderId: '', orderId, shippingGroupId, externalOptionId, sequenceNo,
    originalName, productName: originalName, optionName: text(item.sellerProductItemName),
    externalProductId: item.productId ? String(item.productId) : '', sellerProductCode: text(item.externalVendorSkuCode),
    shippingAddress, shippingMemo: text(sheet.parcelPrintMessage), orderedAt: date(sheet.orderedAt), paidAt: date(sheet.paidAt),
    status, claimStatus, placeOrderStatus: status === 'ACCEPT' ? 'NOT_YET' : sent || status === 'INSTRUCT' ? 'OK' : '',
    validQuantity, shippingCount, holdCountForCancel, cancelCount, quantity, financial: amounts(sheet, item, quantity),
    trackingNumber: text(sheet.invoiceNumber), deliveryCompanyCode,
    invoiceUploaded: Boolean(text(item.invoiceNumberUploadDate)) || (sheet.invoiceNumber != null && typeof sheet.invoiceNumber !== 'string'),
    splitShipping: sheet.splitShipping === true, ableSplitShipping: sheet.ableSplitShipping === true,
    shipmentType: text(sheet.shipmentType),
    bundleIssue: item.upBundleItem === true && (!item.upBundleVendorItemId || !count(item.upBundleSize)
      || shippingCount % item.upBundleSize !== 0 || quantity % item.upBundleSize !== 0),
  };
  row.holdReason = sent || cancelled ? '' : holdReason(row);
  row.state = sent || cancelled ? 'closed' : row.holdReason ? 'hold' : 'pending';
  row.canConfirm = status === 'ACCEPT' && validQuantity && quantity > 0 && !claimStatus && !row.bundleIssue
    && !row.trackingNumber && !row.invoiceUploaded && (!row.shipmentType || row.shipmentType === 'THIRD_PARTY');
  // 주문자 연락처, 통관정보, 반품지 원문은 저장하지 않는다.
  const columns = { orderId, shippingGroupId, externalOptionId, sequenceNo, status, claimStatus, shippingCount,
    cancelCount, holdCountForCancel, originalName, optionName: row.optionName, vendorItemName: text(item.vendorItemName),
    sellerProductId: String(item.sellerProductId ?? ''), trackingNumber: row.trackingNumber, carrier,
    upBundleItem: item.upBundleItem === true, upBundleSize: count(item.upBundleSize),
    upBundleVendorItemId: String(item.upBundleVendorItemId ?? ''), upBundleVendorItemName: text(item.upBundleVendorItemName),
    shippingFeeType: text(item.deliveryChargeTypeName), instantCouponDiscount: won(item.instantCouponDiscount),
    downloadableCouponDiscount: won(item.downloadableCouponDiscount), splitShipping: row.splitShipping,
    ableSplitShipping: row.ableSplitShipping, shipmentType: row.shipmentType };
  row.sourcePayload = { shippingAddress, shippingMemo: row.shippingMemo, columns, evidenceHash: digest([row, columns]) };
  return row;
}

export function normalizeCoupangOrders(sheets, claims) {
  const claimMap = new Map(), rows = [];
  for (const claim of claims) {
    const key = String(claim.orderId);
    if (!claimMap.has(key)) claimMap.set(key, []);
    claimMap.get(key).push(claim);
  }
  for (const sheet of sheets) {
    const ids = new Set();
    for (const item of sheet.orderItems) {
      const row = normalize(sheet, item, claimMap.get(String(sheet.orderId)) || []);
      if (ids.has(row.productOrderId)) throw new Error('쿠팡 묶음 내 같은 옵션이 여러 행입니다. WING에서 주문 수량을 확인해 주세요.');
      ids.add(row.productOrderId);
      rows.push(row);
    }
  }
  return rows;
}

// 전량 반품·취소된 주문은 발주서 조회에서 사라질 수 있다. 조회 오류 자체는 완료 근거가 아니다.
export function closedCoupangClaim(order, claims) {
  const { orderId, shippingGroupId, externalOptionId, productOrderId, quantity } = order;
  if (!shippingGroupId || !externalOptionId || !productOrderId) return;
  const matching = claims.filter(c => String(c.orderId) === orderId && c.returnItems?.some(entry =>
    String(entry?.vendorItemId) === externalOptionId && String(entry.shipmentBoxId) === shippingGroupId));
  if (matching.length !== 1) return;
  const [claim] = matching;
  if (claim.receiptStatus !== 'RETURNS_COMPLETED' || !['RETURN','CANCEL'].includes(claim.receiptType)) return;
  const items = claim.returnItems.filter(entry => String(entry?.vendorItemId) === externalOptionId
    && String(entry.shipmentBoxId) === shippingGroupId);
  if (items.length !== 1 || !fullClaim(items[0], shippingGroupId, quantity)) return;
  const returned = claim.receiptType === 'RETURN';
  return { orderId, shippingGroupId, externalOptionId, productOrderId, claimOnly: true, state: 'closed',
    status: returned ? 'RETURNED' : 'CANCELED', claimStatus: returned ? 'RETURN_DONE' : 'CANCEL_DONE',
    validQuantity: true, quantity: returned ? quantity : 0, shippingCount: quantity, cancelCount: returned ? 0 : quantity,
    holdCountForCancel: 0, canConfirm: false, receiptId: String(claim.receiptId ?? '') };
}

const state = (state, reason) => ({ state, reason });
export function coupangInvoiceState(order, unit) {
  if (!order || !unit || order.orderId !== unit.orderId || order.externalOptionId !== unit.externalOptionId
    || (order.sequenceNo && unit.sequenceNo && order.sequenceNo !== unit.sequenceNo)
    || (order.shippingGroupId !== unit.shippingGroupId && !order.splitShipping)) {
    return state('unknown', '쿠팡 주문·옵션 대응 확인 필요');
  }
  if (order.claimStatus === 'CANCEL_DONE' && order.quantity === 0 && order.validQuantity) {
    return state('cancelled', '쿠팡 취소 완료');
  }
  if (order.claimOnly && order.claimStatus === 'RETURN_DONE') {
    return { state: 'returned', reason: '쿠팡 전량 반품 완료 · 발송 송장 미확인', claimOnly: true };
  }
  if (order.trackingNumber && (order.trackingNumber !== unit.trackingNumber
    || (order.deliveryCompanyCode && order.deliveryCompanyCode !== unit.deliveryCompanyCode))) {
    return state('mismatch', '쿠팡 등록 송장·택배사 불일치');
  }
  if (shipped.has(order.status)) {
    if (order.bundleIssue || order.shipmentType && order.shipmentType !== 'THIRD_PARTY') {
      return state('hold', '쿠팡 배송유형·자동생성 옵션 확인 필요');
    }
    if (!order.trackingNumber || !order.deliveryCompanyCode || order.deliveryCompanyCode !== unit.deliveryCompanyCode) {
      return state('unknown', '쿠팡 발송 송장·택배사 확인 필요');
    }
    if (order.claimStatus === 'RETURN_REQUEST' || order.claimStatus === 'RETURN_DONE') {
      return state('returned', order.claimStatus === 'RETURN_DONE' ? '쿠팡 발송 후 반품 완료' : '쿠팡 발송 후 반품 요청');
    }
    if (order.claimStatus || order.validQuantity === false || order.quantity !== unit.quantity) {
      return state('hold', '쿠팡 발송 수량·클레임 확인 필요');
    }
    return state('registered', '쿠팡 동일 송장 등록 완료');
  }
  if (order.status !== 'INSTRUCT' || order.state !== 'pending' || order.holdReason || order.claimStatus
    || order.trackingNumber || order.invoiceUploaded || order.validQuantity === false || order.quantity !== unit.quantity
    || !order.quantity || order.shippingGroupId !== unit.shippingGroupId) {
    return state('hold', order.holdReason || '쿠팡 상품준비중 상태·배송번호·잔량 확인 필요');
  }
  if (unit.deliveryCompanyCode !== 'KGB' || !/^\d{10,11}$/.test(unit.trackingNumber)) {
    return state('hold', '쿠팡 등록용 로젠 송장번호 확인 필요');
  }
  return state('unregistered', '쿠팡 미등록');
}

export function coupangGroupIssue(orders, units) {
  if (!units?.length) return '쿠팡 등록할 상품이 없습니다.';
  const { orderId, shippingGroupId } = units[0];
  if (units.some(unit => unit.orderId !== orderId || unit.shippingGroupId !== shippingGroupId)) return '쿠팡 배송번호별로 묶음을 확인해 주세요.';
  if (new Set(units.map(unit => unit.externalOptionId)).size !== units.length) return '쿠팡 한 옵션은 여러 상자로 분리 등록할 수 없습니다.';
  const sameOrder = orders.filter(row => row.orderId === orderId);
  const group = sameOrder.filter(row => row.shippingGroupId === shippingGroupId);
  if (group.length !== units.length) return '쿠팡 묶음배송 상품과 수량을 모두 확인해 주세요.';
  for (const unit of units) {
    const rows = group.filter(row => row.externalOptionId === unit.externalOptionId);
    if (rows.length !== 1) return '쿠팡 동일 옵션·배송번호 확인 필요';
    const result = coupangInvoiceState(rows[0], unit);
    if (result.state !== 'unregistered') return result.reason;
  }
  const split = new Set(units.map(unit => unit.trackingNumber)).size > 1;
  const priorSplit = sameOrder.some(row => row.splitShipping);
  if (units.some(unit => (unit.preSplitShipped === true) !== priorSplit)) return '쿠팡 기존 분리배송 이력을 확인해 주세요.';
  if (split && (!priorSplit && group.some(row => !row.ableSplitShipping)
    || sameOrder.some(row => shipped.has(row.status) && !row.splitShipping))) return '쿠팡 분리배송 불가 또는 이미 일반 발송한 주문입니다.';
  if (!split && !priorSplit && units.some(unit => unit.split)) return '쿠팡 단일 옵션 분리배송은 지원하지 않습니다.';
  return null;
}
