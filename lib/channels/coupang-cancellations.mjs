const lineKey = row => JSON.stringify([row.orderId, row.shippingGroupId, row.externalOptionId]);
const unknown = reason => ({ state: 'hold', reason, unverified: true });

function cancellation(order, rows) {
  if (rows?.length !== 1) return unknown('쿠팡 주문·배송번호·옵션 대조 필요');
  const [latest] = rows;
  if (latest.sequenceNo && order.sequenceNo && latest.sequenceNo !== order.sequenceNo) {
    return unknown('쿠팡 주문 순번 대조 필요');
  }
  if (latest.validQuantity === false || !Number.isSafeInteger(latest.quantity) || latest.quantity < 0) {
    return unknown('쿠팡 취소 수량 확인 필요');
  }
  if (latest.claimStatus === 'CANCEL_DONE' && latest.quantity === 0 && latest.validQuantity === true) {
    return { state: 'canceled', reason: '쿠팡 취소 완료' };
  }
  if (latest.claimStatus === 'CANCEL_REQUEST' || latest.holdCountForCancel > 0) {
    return { state: 'hold', reason: '쿠팡 취소·환불 요청' };
  }
  if (latest.claimStatus) return { state: 'hold', reason: '쿠팡 출고중지·취소·반품 확인 필요' };
  if (latest.quantity !== order.quantity) {
    return { state: 'hold', reason: '쿠팡 일부 취소 또는 출고 수량 변경' };
  }
  if (latest.status === 'CANCELED' || !latest.quantity) return unknown('쿠팡 취소 상태 확인 필요');
}

// 읽기 전용 경고다. 쿠팡의 발송 상태나 송장번호만으로 출고를 완료하거나 중지하지 않는다.
export async function checkCoupangCancellations(db, account, boxIds) {
  const alerts = [];
  let unverifiedCount = 0;
  if (!boxIds.length) return { alerts, unverifiedCount };
  const statement = db.prepare(`SELECT b.id AS boxId, b.registered_at AS registeredAt, o.id AS itemId,
    o.order_id AS orderId, o.product_order_id AS productOrderId, o.ordered_at AS orderedAt,
    json_extract(o.order_json,'$.shippingGroupId') AS shippingGroupId,
    json_extract(o.order_json,'$.externalOptionId') AS externalOptionId,
    json_extract(o.order_json,'$.sequenceNo') AS sequenceNo, o.source_hash, x.checked_at, c.completed_at,
    max(o.quantity, (SELECT sum(i.quantity) FROM active_dispatch_items i WHERE i.order_item_id=o.id)) AS quantity,
    (SELECT count(*) FROM order_dispatch_items i WHERE i.dispatch_box_id=b.id) AS members
    FROM active_dispatch_boxes b JOIN order_dispatch_items d ON d.dispatch_box_id=b.id
    JOIN order_intake_items o ON o.id=d.order_item_id
    LEFT JOIN order_dispatch_completions c ON c.dispatch_box_id=b.id
    LEFT JOIN order_dispatch_cancellations x ON x.dispatch_box_id=b.id AND x.order_item_id=o.id
    WHERE b.id IN (SELECT value FROM json_each(?)) AND o.provider='coupang' AND o.store=?
      AND o.manual_canceled=0 AND o.is_deleted=0 AND d.shipment_type<>'exchange'
      AND (c.completed_at IS NULL OR EXISTS (SELECT 1 FROM invoice_unpacked_history u
        WHERE u.box_id=b.id AND u.cleared_at IS NULL AND u.expires_at>?))
      AND coalesce(x.dispatch_state,'')<>'canceled'
    ORDER BY b.id,o.id`);
  const targets = () => statement.all(JSON.stringify(boxIds), account.store, new Date().toISOString());
  const before = targets();
  if (!before.length) return { alerts, unverifiedCount };
  // 분리배송은 상품 하나로 요청하고 주문번호별 조회와 클레임 일괄 조회는 기존 클라이언트에 맡긴다.
  const orders = [...new Map(before.map(row => [row.itemId, row])).values()];
  const details = await account.client.getOrderDetails(orders);
  const lines = Map.groupBy(details.filter(row => !row.store || row.store === account.store), lineKey);
  const original = new Set(before.map(row => JSON.stringify(row)));
  for (const [boxId, items] of Map.groupBy(targets(), row => row.boxId)) {
    const issues = [];
    for (const item of items) {
      if (!original.has(JSON.stringify(item))) continue;
      const issue = cancellation(item, lines.get(lineKey(item)));
      if (issue) issues.push({ boxId, orderNumber: item.orderId || item.productOrderId, ...issue });
    }
    if (!issues.length) continue;
    if (issues.some(issue => issue.unverified)) unverifiedCount++;
    const canceled = issues.filter(issue => issue.state === 'canceled');
    if (canceled.length && canceled.length < items[0].members) {
      alerts.push({ ...canceled[0], state: 'hold', reason: '쿠팡 합배송 일부 상품 취소 완료' });
    } else alerts.push(issues.find(issue => !issue.unverified) || issues[0]);
  }
  return { alerts, unverifiedCount };
}
