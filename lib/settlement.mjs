import { shippingDayRange } from './shipping.mjs';
import { orderManagementDateRange } from './order-intake.mjs';
import { boxShippingFeeLookup, shipmentType } from './sku.mjs';

const providers = ['naver', 'coupang', 'manual'];
const rateKey = 'coupang_commission_rate';
const validRate = rate => rate === null || (Number.isFinite(rate) && rate >= 0 && rate <= 100 && Math.round(rate * 100) / 100 === rate);

export function coupangCommissionRate(db) {
  const saved = db.prepare('SELECT value FROM app_metadata WHERE key=?').get(rateKey);
  return saved ? Number(saved.value) : null;
}

export function setCoupangCommissionRate(db, { rate, expected } = {}) {
  if (!validRate(rate) || !validRate(expected)) throw new Error('쿠팡 수수료율은 0~100% 범위에서 소수 둘째 자리까지 입력해 주세요.');
  if (coupangCommissionRate(db) !== expected) {
    throw Object.assign(new Error('쿠팡 수수료율이 변경되었습니다. 다시 조회한 뒤 설정해 주세요.'), { status: 409 });
  }
  if (rate === expected) return { rate, changed: false };
  if (rate === null) db.prepare('DELETE FROM app_metadata WHERE key=?').run(rateKey);
  else db.prepare('INSERT INTO app_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(rateKey, String(rate));
  return { rate, changed: true };
}

const saleDate = "date(min(b.registered_at) FILTER (WHERE b.registered_at >= $start), '+9 hours')";

// If any amount is missing, the total for that field is unknown. Preserve a separate known subtotal.
function add(left, right) {
  if (left == null || right == null) return null;
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right) || !Number.isSafeInteger(left + right)) {
    throw new Error('판매 정산 금액이 계산 범위를 초과했습니다.');
  }
  return left + right;
}

function summary() {
  return { orderCount: 0, quantity: 0, productAmount: 0, discountAmount: 0, sellerDiscountAmount: 0,
    paymentAmount: 0, knownPaymentAmount: 0, missingPaymentCount: 0, shippingIncome: 0, salesAmount: 0,
    commission: 0, expectedSettlementAmount: 0, shippingCost: 0, boxCount: 0,
    productCost: 0, missingCostQuantity: 0, excludedCount: 0, reviewCount: 0 };
}

const statusColumns = `o.quantity, o.state, o.manual_canceled, h.code AS channelStatus, h.remain_quantity AS remainQuantity,
  json_extract(o.order_json,'$.status') AS status, json_extract(o.order_json,'$.claimStatus') AS claimStatus`;
const statusJoins = `LEFT JOIN order_channel_status_current c ON c.order_item_id=o.id
  LEFT JOIN order_channel_status_history h ON h.id=c.history_id`;

function saleState(row) {
  const { status, claimStatus, channelStatus, remainQuantity } = row;
  if (row.provider === 'coupang' && claimStatus === 'RETURN_DONE') return 'excluded';
  if (row.provider === 'coupang' && row.validQuantity === 0) return 'unverified';
  if (row.manual_canceled || row.quantity === 0 || /^(CANCELED|CANCELLED|CANCELED_BY_NOPAYMENT|RETURNED|PAYMENT_WAITING|취소|취소완료|반품완료|미결제|결제대기)$/.test(status)
      || ['return_completed', 'payment_waiting'].includes(channelStatus)
      || channelStatus === 'canceled' && !remainQuantity) return 'excluded';
  if (row.state === 'unverified' || row.dispatched > row.quantity || remainQuantity != null && remainQuantity !== row.quantity) return 'unverified';
  // Pending claims do not reverse a payment. Flag them until the channel confirms the outcome.
  if (channelStatus ? /^(return|cancel|exchange)_/.test(channelStatus) && !/_(completed|rejected)$/.test(channelStatus)
    : claimStatus && !/_(DONE|REJECT)$/.test(claimStatus) || /취소요청|반품요청|교환요청|처리중/.test(status)) return 'review';
  return 'sale';
}

function naverCommission(row, f) {
  const fee = value => Number.isSafeInteger(value) ? Math.abs(value) : null;
  if (row.source_method === 'file') return add(fee(f.paymentCommissionAmount), fee(f.saleCommissionAmount));
  // The API returns the shopping commission separately from the legacy saleCommission field.
  return add(add(fee(f.paymentCommissionAmount), fee(row.shoppingCommission)),
    add(fee(f.saleCommissionAmount ?? 0), fee(f.channelCommissionAmount ?? 0)));
}

// Round cumulative amounts so a split order's daily shares add up to the original won amount.
function collectAmount(summary, row, f) {
  const { provider, packed, prior, quantity } = row;
  const share = amount => {
    if (amount == null || packed === quantity) return amount;
    return Math.round(amount * (prior + packed) / quantity) - Math.round(amount * prior / quantity);
  };
  const gross = provider === 'coupang' && f.unitPrice != null ? f.unitPrice * packed : share(f.productAmount);
  const payment = share(f.paymentAmount);
  summary.quantity += packed;
  summary.productAmount = add(summary.productAmount, gross);
  summary.discountAmount = add(summary.discountAmount, share(f.productDiscountAmount));
  summary.sellerDiscountAmount = add(summary.sellerDiscountAmount, share(f.sellerDiscountAmount ?? (f.productDiscountAmount === 0 ? 0 : null)));
  summary.paymentAmount = add(summary.paymentAmount, payment);
  if (payment == null) summary.missingPaymentCount++;
  else summary.knownPaymentAmount = add(summary.knownPaymentAmount, payment);
  if (provider === 'naver') {
    summary.commission = add(summary.commission, share(naverCommission(row, f)));
    summary.expectedSettlementAmount = add(summary.expectedSettlementAmount, share(f.expectedSettlementAmount));
  }
  const cost = row.unit_cost_krw == null ? null : row.unit_cost_krw * packed;
  summary.productCost = add(summary.productCost, cost);
  if (cost == null) summary.missingCostQuantity += packed;
  return { payment, cost };
}

// The customer's delivery fee belongs to a shipping group, even when repeated on each product.
function deliveryIncome(rows) {
  const billed = new Set(rows.filter(row => row.prior).map(row => row.group));
  const fees = new Map();
  for (const { group, financial: f } of rows) {
    if (!group && rows.length > 1) return null;
    if (billed.has(group)) continue;
    const fee = add(f.shippingFeeAmount, f.shippingExtraAmount ?? 0);
    if (fee == null || fees.has(group) && fees.get(group) !== fee) return null;
    fees.set(group, fee);
  }
  return [...fees.values()].reduce(add, 0);
}

function addBoxCosts(db, sales, channels, start, end) {
  const items = db.prepare(`SELECT i.dispatch_box_id, i.order_item_id, i.provider, i.sku_barcode AS skuBarcode, i.name
    FROM active_dispatch_boxes b JOIN order_dispatch_items i ON i.dispatch_box_id=b.id
    WHERE b.registered_at >= ? AND b.registered_at < ? AND i.shipment_type <> 'exchange'
    ORDER BY i.dispatch_box_id, i.order_item_id`).all(start, end).filter(item => sales.has(item.order_item_id));
  const feeForBox = boxShippingFeeLookup(db);
  for (const box of Object.values(Object.groupBy(items, item => item.dispatch_box_id))) {
    // Attribute a mixed-channel box once, to its first sale in stable item order.
    const channel = channels[box[0].provider];
    channel.boxCount++;
    channel.shippingCost = add(channel.shippingCost, feeForBox(box));
  }
}

export function salesSettlement(db, { startDate, endDate } = {}) {
  if (!startDate || !endDate) throw new Error('시작일과 종료일을 모두 입력해 주세요.');
  orderManagementDateRange(startDate, endDate);
  const channels = Object.fromEntries(providers.map(provider => [provider, summary()]));
  channels.manual.shippingIncome = null;
  const [start] = shippingDayRange(startDate), [, end] = shippingDayRange(endDate);
  // Include earlier boxes of the selected orders only to allocate partial sales and shared delivery fees.
  const orders = new Map(), sales = new Set(), products = new Map(), reviews = [];
  const rows = db.prepare(`SELECT o.id, o.provider, o.store, o.order_id, o.product_order_id, o.source_method,
      o.unit_cost_krw, o.sku_barcode, o.cleaned_name, o.original_name, o.option_name,
      p.name AS catalogName, ${statusColumns}, ${saleDate} AS saleDay,
      coalesce(json_extract(o.order_json,'$.billingGroupId'),json_extract(o.order_json,'$.shippingGroupId')) AS "group",
      json_extract(o.order_json,'$.financial') AS financial, json_extract(o.order_json,'$.validQuantity') AS validQuantity,
      CASE WHEN o.provider='naver' AND o.source_method IN ('list','detail') THEN
        (SELECT coalesce(json_extract(s.source_json,'$.productOrder.knowledgeShoppingSellingInterlockCommission'),
           json_extract(s.source_json,'$.content.productOrder.knowledgeShoppingSellingInterlockCommission'))
         FROM order_intake_snapshots s WHERE s.item_id=o.id AND s.source_method IN ('list','detail') ORDER BY s.id DESC LIMIT 1)
      END AS shoppingCommission,
      sum(i.quantity) AS dispatched,
      sum(CASE WHEN b.registered_at < $start THEN i.quantity ELSE 0 END) AS prior,
      sum(CASE WHEN b.registered_at >= $start AND b.registered_at < $end THEN i.quantity ELSE 0 END) AS packed
    FROM order_intake_items o
    JOIN order_dispatch_items i ON i.order_item_id=o.id
    JOIN active_dispatch_boxes b ON b.id=i.dispatch_box_id
    LEFT JOIN sku_products p ON p.barcode=o.sku_barcode
    ${statusJoins}
    WHERE o.is_deleted=0 AND o.source_method<>'exchange_entry' AND i.shipment_type<>'exchange'
      AND (o.provider,o.store,o.order_id) IN (
        SELECT s.provider,s.store,s.order_id FROM active_dispatch_boxes d
        JOIN order_dispatch_items x ON x.dispatch_box_id=d.id JOIN order_intake_items s ON s.id=x.order_item_id
        WHERE d.registered_at >= $start AND d.registered_at < $end)
    GROUP BY o.id`).all({ start, end });
  for (const row of rows) {
    const channel = channels[row.provider];
    if (!channel || shipmentType(row.cleaned_name, row.original_name) === 'exchange') continue;
    const state = saleState(row);
    if (state === 'excluded') { if (row.packed) channel.excludedCount++; continue; }
    if (!row.packed && (!row.prior || state === 'unverified')) continue;
    const f = JSON.parse(row.financial || '{}');
    const name = row.catalogName || row.cleaned_name || [row.original_name, row.option_name].filter(Boolean).join(' · ');
    if (row.packed && (state !== 'sale' || f.paymentAmount == null)) {
      channel.reviewCount++;
      const reason = state === 'unverified' ? '상태·잔여 수량 미확인 · 집계 제외'
        : f.paymentAmount == null ? '결제액 누락' : '취소·반품·교환 진행 중 · 결제액 포함';
      reviews.push({ provider: row.provider, productOrderId: row.product_order_id, date: row.saleDay, name, reason });
      if (state === 'unverified') continue;
    }
    const key = JSON.stringify([row.provider, row.store, row.order_id]);
    if (!orders.has(key)) orders.set(key, []);
    orders.get(key).push({ provider: row.provider, group: row.group, financial: f, prior: row.prior, packed: row.packed });
    if (!row.packed) continue;
    sales.add(row.id);
    const { payment, cost } = collectAmount(channel, row, f);
    const productKey = JSON.stringify([row.provider, row.sku_barcode, name]);
    if (!products.has(productKey)) products.set(productKey, { provider: row.provider, name, barcode: row.sku_barcode,
      quantity: 0, paymentAmount: 0, productCost: 0 });
    const product = products.get(productKey);
    product.quantity += row.packed;
    product.paymentAmount = add(product.paymentAmount, payment);
    product.productCost = add(product.productCost, cost);
  }
  for (const items of orders.values()) {
    if (!items.some(item => item.packed)) continue;
    const provider = items[0].provider, channel = channels[provider];
    channel.orderCount++;
    if (provider !== 'manual') channel.shippingIncome = add(channel.shippingIncome, deliveryIncome(items));
  }
  addBoxCosts(db, sales, channels, start, end);
  const rate = coupangCommissionRate(db);
  const { coupang, manual } = channels;
  if (coupang.orderCount) {
    // Round once on the selected period's merchandise payments, excluding delivery.
    if (rate === null || coupang.paymentAmount === null) {
      coupang.commission = null;
      coupang.expectedSettlementAmount = null;
    } else {
      const basisPoints = Math.round(rate * 100);
      coupang.commission = Math.round(coupang.paymentAmount * basisPoints / 10000);
      coupang.expectedSettlementAmount = coupang.paymentAmount - coupang.commission;
    }
  }
  manual.expectedSettlementAmount = manual.paymentAmount;
  const total = summary();
  for (const [provider, channel] of Object.entries(channels)) {
    channel.salesAmount = provider === 'manual' ? channel.paymentAmount : add(channel.paymentAmount, channel.shippingIncome);
    for (const field of Object.keys(total)) {
      if (field === 'shippingIncome' && provider === 'manual') continue;
      total[field] = add(total[field], channel[field]);
    }
  }
  return { startDate, endDate, coupangCommissionRate: rate, channels, total, reviews,
    products: [...products.values()].sort((a, b) => (b.paymentAmount ?? -1) - (a.paymentAmount ?? -1) || a.name.localeCompare(b.name, 'ko')) };
}
