const text = value => value == null ? '' : String(value).normalize('NFC').trim();
const shippingFields = { recipient: 100, phone: 40, baseAddress: 300, detailedAddress: 300, postalCode: 12, memo: 500 };

export function neighborhood(address) {
  const source = text(address);
  const regions = /^(서울(?:특별시)?|부산(?:광역시)?|대구(?:광역시)?|인천(?:광역시)?|광주(?:광역시)?|대전(?:광역시)?|울산(?:광역시)?|세종(?:특별자치시)?|경기(?:도)?|강원(?:도|특별자치도)?|충북|충청북도|충남|충청남도|전북|전라북도|전북특별자치도|전남|전라남도|경북|경상북도|경남|경상남도|제주(?:도|특별자치도)?)$/;
  const administrative = /^[가-힣][가-힣0-9·]*(시|군|구|읍|면|동)$/;
  const building = /아파트|빌딩|건물|센터|타워|상가|관리동|기숙사/;
  const parts = [];
  for (const token of source.replace(/\([^)]*\)/g, ' ').split(/\s+/).filter(Boolean)) {
    if ((regions.test(token) || administrative.test(token)) && !building.test(token)) parts.push(token);
    else break;
  }
  for (const match of source.matchAll(/\(\s*([가-힣][가-힣0-9·]*동)(?=\s*[,)]|\s*$)/g)) {
    if (!building.test(match[1])) parts.push(match[1]);
  }
  return [...new Set(parts)].join(' ');
}

export function shippingAddressFromSource(source) {
  return source?.content?.productOrder?.shippingAddress ?? source?.productOrder?.shippingAddress ?? source?.shippingAddress;
}

export function shippingContact(address) {
  return { phone: text(address?.tel1) || text(address?.tel2), neighborhood: neighborhood(address?.baseAddress) };
}

export function shippingPhoneIssue(phone) {
  const value = text(phone).normalize('NFKC');
  if (!value) return '전화번호가 없습니다.';
  const issue = '전화번호 형식을 확인해 주세요.';
  const number = value.replace(/[\s().\-\u2010-\u2015]/gu, '');
  if (!/^\+?\d+$/u.test(number)) return issue;
  const national = number.replace(/^(?:\+82|0082)0?/u, '0');
  if (/^02\d{7,8}$/u.test(national) || /^(?:01\d|0[3-8]\d)\d{7,8}$/u.test(national)
    || /^050\d{9}$/u.test(national) || /^1[568]\d{6}$/u.test(national)) return '';
  if (national === number && /^(?:\+|00)[1-9]\d{7,14}$/u.test(number)) return '';
  return issue;
}

export function shippingDetailsFromSource(source) {
  const product = source?.content?.productOrder ?? source?.productOrder ?? source?.columns;
  return { ...shippingAddressFromSource(source), memo: text(source?.shippingMemo) || text(product?.shippingMemo) };
}

export function editableShipping(address) {
  return { recipient: text(address?.name), phone: shippingContact(address).phone, baseAddress: text(address?.baseAddress),
    detailedAddress: text(address?.detailedAddress), postalCode: text(address?.zipCode), memo: text(address?.memo) };
}

export function shippingDestinationIssue(address) {
  const { name, baseAddress, detailedAddress, zipCode, country, state, city } = address;
  if (typeof name !== 'string' || !name.trim()) return '수취인 이름이 없습니다.';
  if (typeof baseAddress !== 'string' || !baseAddress.trim()) return '기본주소가 없습니다.';
  if (detailedAddress != null && typeof detailedAddress !== 'string') return '상세주소 형식을 확인해 주세요.';
  const fields = [[name, '수취인 이름'], [baseAddress, '기본주소'], [detailedAddress, '상세주소'], [zipCode, '우편번호'],
    [country, '국가'], [state, '지역'], [city, '도시']];
  const masked = fields.find(([value]) => typeof value === 'string' && /[*＊●•]/u.test(value));
  return masked ? `${masked[1]}에 별표 등 확인이 필요한 문자가 있습니다.` : '';
}

export function hasUsableShippingDestination(address) {
  return !shippingDestinationIssue(address);
}

export function splitDoorEntryInstruction(address) {
  const detail = text(address.detailedAddress);
  const match = /^(.*?\d+\s*호)(\s+.+|[（(,;:/].+)$/u.exec(detail);
  if (!match) return null;
  const [, detailedAddress, tail] = match;
  const instruction = tail.trim();
  if (!/[*＊]/u.test(instruction) || /[*＊]{2}|[●•]|\d\s*(?:동|층|호|번지|길|로)(?:\s|$|[),])/u.test(instruction)
    || (instruction.match(/\d/g)?.length || 0) < 3) return null;
  if (!hasUsableShippingDestination({ ...address, detailedAddress })) return null;
  const previousMemo = text(address.memo);
  const memo = previousMemo.includes(instruction) ? previousMemo : [previousMemo, instruction].filter(Boolean).join('\n');
  return memo.length <= shippingFields.memo ? { detailedAddress, memo } : null;
}

export function shippingEditPatch(shipping) {
  if (shipping && typeof shipping === 'object' && !Array.isArray(shipping)) {
    const entries = Object.entries(shipping);
    if (entries.every(([key, value]) => Object.hasOwn(shippingFields, key) && typeof value === 'string'
      && value.trim().length <= shippingFields[key] && (!['recipient', 'phone', 'baseAddress'].includes(key) || value.trim()))) {
      return Object.fromEntries(entries.map(([key, value]) => [key, value.trim()]));
    }
  }
  throw Object.assign(new Error('수정할 배송 정보를 확인해 주세요.'), { status: 400 });
}

export function dispatchContactSnapshots(db, from, to, { includeComplete = false, includeBoxIds = [] } = {}) {
  return db.prepare(`SELECT b.id, b.recipient, b.contact_phone, b.contact_neighborhood, b.shipping_memo,
      i.provider, i.product_order_id, s.source_json
    FROM active_dispatch_boxes b
    JOIN order_dispatch_items i ON i.dispatch_box_id = b.id AND i.order_item_id = (
      SELECT min(first.order_item_id) FROM order_dispatch_items first WHERE first.dispatch_box_id = b.id
    )
    LEFT JOIN order_intake_snapshots s ON s.id = (
      SELECT snapshot.id FROM order_intake_snapshots snapshot WHERE snapshot.item_id = i.order_item_id
        AND snapshot.recorded_at <= b.registered_at ORDER BY snapshot.recorded_at DESC, snapshot.id DESC LIMIT 1
    )
    WHERE ((b.registered_at >= ? AND b.registered_at < ?) OR b.id IN (SELECT value FROM json_each(?)))
      AND (? OR NULLIF(b.contact_phone, '') IS NULL OR b.contact_neighborhood IS NULL)
    ORDER BY b.id`).all(from, to, JSON.stringify(includeBoxIds), Number(includeComplete));
}
