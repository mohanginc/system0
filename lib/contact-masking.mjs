import { createHash } from 'node:crypto';
import { detectAddressSpans } from './local-address-ner.mjs';
import { entrySpans, phoneSpans, maskPhones } from './private-contact.mjs';

// Cache offsets, never the message or the replacement table, across agent steps.
const offsets = new Map();
async function locate(text) {
  const key = createHash('sha256').update(text).digest('hex');
  if (!offsets.has(key)) {
    if (offsets.size >= 512) offsets.delete(offsets.keys().next().value);
    const result = detectAddressSpans(text).catch(error => { offsets.delete(key); throw error; });
    offsets.set(key, result);
  }
  return offsets.get(key);
}

const label = /(?:^|[\s,;])((?:기본|상세)?[ \t]*주소|배송지|우편번호)(?:[ \t]*[:：=][ \t]*|[ \t]+)([^\n;]+?)(?=(?:[,;]?[ \t]*(?:기본\s*주소|상세\s*주소|수취인|연락처|휴대폰|전화(?:번호)?|우편번호|배송\s*(?:메모|요청)|메모|제품명?|상품명?|수량|입금액?|결제금액|공동현관|비번)(?:[ \t:=：]|$)|\n|;|$))/gu;
const addressCue = /[가-힣]{2,}(?:아파트|길|동)(?:$|[ ,(])|[가-힣](?:시|군|구|읍|면|동|리)[가-힣]{2,}(?:로|길|동|리)|[가-힣](?:대로|번길|길|로|시|도|구|군|동|읍|면|리)\s*\d|[가-힣]{2,}(?:시|도|구|군|읍|면|동)\s+[가-힣]|아파트|빌라|빌딩|[0-9]\s*(?:동|호|층|번지)|도로명|지번/u;
// Exclude a following product with an explicit quantity, and structured instructions.
const orderTail = /(?:\s+[^\s,;]+\s+\d+\s*(?:개|장|세트|상자)(?=[\s,;]|$)|\s+(?:상품명?|수량|입금액?|결제금액|송장번호|주문번호)\s*[:：=])/u;
const overlap = (a, b) => a.start < b.end && b.start < a.end;
const localOrderId = /(?<![\w-])[MX]-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\w-])/gi;

export async function maskText(text, references) {
  const ranges = [];
  function add(start, end, kind) {
    const part = { start, end, kind };
    if (end <= start) return false;
    for (let i = ranges.length - 1; i >= 0; i--) {
      if (!overlap(ranges[i], part)) continue;
      if (kind !== '주소' || ranges[i].kind !== '주소' || ranges[i].labeled) return false;
      part.start = Math.min(part.start, ranges[i].start);
      part.end = Math.max(part.end, ranges[i].end);
      ranges.splice(i, 1);
    }
    ranges.push(part);
    return true;
  }
  for (const r of phoneSpans(text)) add(r.start, r.end, '전화');
  for (const r of entrySpans(text)) add(r.start, r.end, '출입');
  for (const m of text.matchAll(label)) {
    const start = m.index + m[0].length - m[2].length;
    const value = m[2].split(orderTail)[0].replace(/[\s,.]+$/u, '');
    const kind = m[1].replace(/\s/g, '');
    if (kind === '우편번호' ? /^\d{5}$/.test(value) : addressCue.test(value) || /[:：=]/.test(m[0].slice(0, -m[2].length))) {
      const end = start + value.length;
      if (add(start, end, kind === '배송지' ? '주소' : kind)) ranges.at(-1).labeled = true;
    }
  }
  // Run inference on the gaps separately so one prediction cannot swallow
  // a phone number, a labeled field or part of the following order.
  async function freeText(start, end) {
    let gap = text.slice(start, end);
    if (!addressCue.test(gap)) return;
    const tail = gap.search(orderTail);
    const beforeProduct = tail > 0 && addressCue.test(gap.slice(0, tail)) && !addressCue.test(gap.slice(tail));
    if (beforeProduct) gap = gap.slice(0, tail);
    const predictions = await locate(gap);
    // A delivery block directly between the phone and the next item can end
    // in a building or business name that the token classifier missed.
    const leading = gap.slice(0, predictions[0]?.start).trimStart();
    const startsInsidePlace = /^[가-힣]{4,}$/.test(leading) && /[가-힣\d]/.test(gap[predictions[0]?.start] || '');
    if (beforeProduct && predictions.length && ranges.some(r => r.kind === '전화' && r.end === start)
        && (!leading || startsInsidePlace) && !/[;\n]/.test(gap.trim())) {
      add(start + gap.length - gap.trimStart().length, start + gap.trimEnd().length, '주소');
      return;
    }
    for (const r of predictions) {
      const part = gap.slice(r.start, r.end).trimStart();
      const offset = gap.indexOf(part, r.start);
      const value = part.trimEnd()
        .replace(/(?<=\d|[동호층])(?:으로|로)?\s*(?:배송|발송|보내|바꿔|변경|수정|등록|주문).*$/u, '')
        .replace(/(?<=\d|[동호층])(?:으로|로)$/u, '').trimEnd();
      if (value && !/^\d+(?:개|장|세트|상자|원)$/.test(value)) add(start + offset, start + offset + value.length, '주소');
    }
    for (const m of gap.matchAll(/(?<![\d-])(?:\d{1,5}\s*(?:동|호|층|번지)(?:\s*\d{1,5}\s*호)?|\d{2,4}-\d{3,4}(?![\d-]))/gu)) {
      add(start + m.index, start + m.index + m[0].length, '주소');
    }
  }
  let from = 0;
  for (const r of ranges.toSorted((a, b) => a.start - b.start)) {
    await freeText(from, r.start);
    from = r.end;
  }
  await freeText(from, text.length);
  let result = '', cursor = 0;
  const counts = {};
  const orderIds = [...text.matchAll(localOrderId)];
  for (const { start, end, kind, labeled } of ranges.sort((a, b) => a.start - b.start)) {
    // A UUID fragment such as “46-815” can look like a lot number.
    if (kind === '주소' && !labeled && orderIds.some(id => id.index <= start && end <= id.index + id[0].length)) continue;
    const original = text.slice(start, end);
    counts[kind] = (counts[kind] || 0) + 1;
    const token = kind === '전화' ? maskPhones(original) : references ? '****[' + kind + counts[kind] + ']' : '****';
    // Only offsets into this message are returned to the local tool executor.
    references?.push({ kind, token, start, end, labeled });
    result += text.slice(cursor, start) + token;
    cursor = end;
  }
  return result + text.slice(cursor);
}


const privateField = /^(?:(?:base|detail|detailed|courier|dispatch|shipping|delivery|recipient|order|road|jibun)?address\d*|addressDetail|detailedUnit|postalCode|zipCode|neighborhood|(?:shipping|delivery)?memo|배송지|주소|상세주소|배송메모)$/i;
const phoneField = /^(?:phone|tel[12]?|mobile|contactPhone|phoneNumber|전화번호|연락처)$/i;
const identifiers = /^(?:orderIds?|productOrderIds?|trackingNumbers?|barcode)$/i;

export async function maskFields(value, key = '') {
  if (value == null || value === '') return value;
  if (privateField.test(key)) return '****';
  if (phoneField.test(key)) return typeof value === 'string' && phoneSpans(value).length ? maskPhones(value) : '****';
  if (Array.isArray(value)) return Promise.all(value.map(item => maskFields(item, key)));
  if (typeof value === 'object') {
    const entries = await Promise.all(Object.entries(value).map(async ([k, v]) => [k, await maskFields(v, k)]));
    return Object.fromEntries(entries);
  }
  if (typeof value !== 'string' || (identifiers.test(key) && /^[\w-]+$/.test(value))) return value;
  return maskText(value);
}
