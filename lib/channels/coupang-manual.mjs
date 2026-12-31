import { coupangInvoiceState } from './coupang.mjs';

function matchesOriginal(db, account, unit) {
  if (unit?.provider !== 'coupang' || account.id !== unit.accountId || account.store !== unit.store
    || unit.deliveryCompanyCode !== 'KGB' || !unit.orderId || !unit.externalOptionId || !unit.shippingGroupId || !unit.productOrderId
    || !Array.isArray(unit.boxIds) || !Array.isArray(unit.physical) || !unit.boxIds.length
    || unit.boxIds.length !== unit.physical.length || new Set(unit.boxIds).size !== unit.boxIds.length
    || new Set(unit.physical).size !== unit.physical.length || !Number.isSafeInteger(unit.quantity)
    || unit.quantity < unit.boxIds.length || unit.physical.some(n => typeof n !== 'string' || !/^\d{10,11}$/.test(n))) return false;

  const local = db.prepare("SELECT id,product_order_id,quantity,order_json FROM order_intake_items " +
    "WHERE provider='coupang' AND store=? AND order_id=? AND json_extract(order_json,'$.externalOptionId')=? " +
    "AND is_deleted=0 AND manual_canceled=0 AND source_method<>'exchange_entry'")
    .all(account.store, unit.orderId, unit.externalOptionId);
  if (local.length !== 1 || local[0].id !== unit.itemId || local[0].product_order_id !== unit.productOrderId
    || local[0].quantity !== unit.quantity) return false;
  const original = JSON.parse(local[0].order_json);
  return original.shippingGroupId === unit.shippingGroupId && !original.claimStatus && original.sequenceNo === unit.sequenceNo;
}

// 동일 옵션을 나눈 실물 상자 중 하나에 WING 대표 송장을 등록한다. 합포장된 상품도 각자 등록되어야 한다.
export async function verifyCoupangManualSplit(db, account, unit, boxId, trackingNumber, connected = [unit]) {
  if (account?.provider !== 'coupang' || !account.id || !account.store || !connected.includes(unit)
    || !connected.every(u => matchesOriginal(db, account, u)) || unit.boxIds.length < 2) return false;
  const index = unit.boxIds.indexOf(boxId);
  if (index < 0 || unit.physical[index] !== trackingNumber) return false;

  const labels = new Map();
  for (const member of connected) {
    for (const [i, id] of member.boxIds.entries()) {
      const number = member.physical[i];
      if (labels.has(id) && labels.get(id) !== number) return false;
      labels.set(id, number);
    }
  }
  const numbers = new Set(labels.values());
  if (numbers.size !== labels.size) return false;

  let rows;
  try { rows = await account.client.getOrderDetails(connected); }
  catch { return false; }
  if (!Array.isArray(rows) || rows.some(row => !connected.some(u => u.orderId === row?.orderId) ||
    row.store && row.store !== account.store)) return false;
  const verified = new Set();
  for (const member of connected) {
    const matches = rows.filter(row => row.orderId === member.orderId && row.externalOptionId === member.externalOptionId);
    if (matches.length !== 1 || verified.has(matches[0])) return false;
    const row = matches[0];
    if (!row.shippingGroupId || (member.sequenceNo && row.sequenceNo !== member.sequenceNo)
      || row.claimStatus || row.validQuantity !== true || row.quantity !== member.quantity
      || !member.physical.includes(row.trackingNumber)
      || coupangInvoiceState(row, { ...member, trackingNumber: row.trackingNumber }).state !== 'registered') return false;
    verified.add(row);
  }
  // 같은 송장이 공통 상자 밖의 다른 상품에 쓰였으면 자동으로 대상을 추정하지 않는다.
  return !rows.some(row => !verified.has(row) && numbers.has(row.trackingNumber));
}
