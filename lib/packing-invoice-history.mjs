const text = value => typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ') : '';

function readJson(value) {
  try { return JSON.parse(value); } catch { return null; }
}

// 구형 송장에는 상자별 배정 수량이 없으므로 상품주문 1개당 한 점, 유효 송장 한 장만 인정한다.
function invoiceExample(items) {
  const first = items[0], rows = [], boxes = new Map();
  let destination;
  for (const item of items) {
    if (item.run_id !== first.run_id || !item.product_order_id || !item.internal_id || !item.tracking_number
      || item.decision !== 'include' || item.registration_state !== 'complete') return;
    const expected = readJson(item.expected_json), shipments = readJson(item.shipments_json);
    if (expected?.quantity !== 1 || !text(expected.productName) || expected.registrationRecheck
      || !Array.isArray(shipments)) return;
    const active = shipments.filter(parcel => parcel?.valid !== false);
    if (active.length !== 1 || active[0]?.valid !== true || active[0].internalId !== item.internal_id
      || active[0].trackingNumber !== item.tracking_number) return;
    if (item.status_json) {
      const status = readJson(item.status_json);
      if (status?.trackingNumber !== item.tracking_number || status.deliveryCompanyCode !== item.carrier_code
        || status.outboundReturn || status.claimType || status.claimStatus) return;
    }

    const contact = [text(expected.recipient), text(expected.address), text(expected.phone).replace(/\D/g, '')];
    if (!contact.every(Boolean)) return;
    destination ??= JSON.stringify(contact);
    if (destination !== JSON.stringify(contact)) return;
    if (!boxes.has(item.internal_id)) boxes.set(item.internal_id, Array(items.length).fill(0));
    boxes.get(item.internal_id)[rows.length] = 1;
    rows.push({ productName: text(expected.productName), optionName: text(expected.optionName), quantity: 1 });
  }
  return { at: first.created_at, storeId: first.store, rows, layout: [...boxes.values()] };
}

export function packingInvoiceHistory(db) {
  // 최신 행을 먼저 선정한다. 최신 작업이 보류·미등록이어도 예전 완료 건으로 대체하지 않는다.
  const items = db.prepare(`WITH latest AS (
    SELECT max(i.id) AS id FROM invoice_items i JOIN invoice_runs r ON r.id = i.run_id
    WHERE r.mall = 'naver' GROUP BY r.store, i.product_order_id
  )
  SELECT r.store, r.created_at, r.carrier_code, i.run_id, i.product_order_id, i.order_id, i.internal_id,
    i.tracking_number, i.expected_json, i.shipments_json, i.decision, i.registration_state, i.status_json
  FROM latest JOIN invoice_items i ON i.id = latest.id JOIN invoice_runs r ON i.run_id = r.id
  ORDER BY i.id`).all();
  const collected = db.prepare("SELECT order_id, product_order_id FROM order_intake_items WHERE provider = 'naver'").all();
  const orderIds = new Set(collected.map(row => row.order_id)), productIds = new Set(collected.map(row => row.product_order_id));
  const groups = new Map(), byBox = new Map(), byLabel = new Map();
  for (const item of items) {
    const key = JSON.stringify([item.store, item.order_id]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
    // 한 내부출고에 여러 송장이 있거나 같은 송장이 다른 출고·주문에 쓰인 경우 양쪽 모두 보류한다.
    const label = JSON.stringify([item.carrier_code, item.tracking_number]);
    const box = JSON.stringify([item.store, item.internal_id]);
    for (const [map, id, other] of [[byBox, box, label], [byLabel, label, box]]) {
      const prior = map.get(id);
      if (prior && (prior.other !== other || prior.key !== key)) {
        orderIds.add(prior.orderId);
        orderIds.add(item.order_id);
      }
      map.set(id, { key, other, orderId: item.order_id });
    }
  }
  const examples = [];
  for (const group of groups.values()) {
    if (group.length < 2 || group.some(row => !row.order_id || orderIds.has(row.order_id) || productIds.has(row.product_order_id))) continue;
    const example = invoiceExample(group);
    if (example) examples.push(example);
  }
  return examples;
}
