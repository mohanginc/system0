// Indices refer to the original UTF-16 string so the caller can restore a local value.
const separator = String.raw`[ \t().\-\u2010-\u2015]*`;
const phone = new RegExp(
  String.raw`(?<!\d)(?:(?:0|(?:\+82|0082)` + separator + '0?)(?:2|1[016789]|3[1-3]|4[1-4]|50\\d?|5[1-5]|6[1-4]|70|80)' +
  separator + String.raw`[\d*]{3,4}|1[568]\d{2})` + separator + String.raw`[\d*]{4}(?!\d)`, 'gu');
const entry = /(?:(?:공동\s*)?현관(?:문|종)?|공동문|출입(?:문|구)?|도어\s*락|비밀\s*번호|비번|공동\s*(?:비번|비밀번호)|문\s*비번|경비실)/u;
const entryCode = new RegExp(entry.source +
  String.raw`(?:[ \t:：=()/,-]|은|는|이|가|을|를|에서|에|비밀|비번|번호|암호|출입|호출|종|키|벨){0,28}((?:(?:[*#]|별표|우물정자)[ \t]*)?\d{1,8}(?:(?:[ \t]*[*#종벨키-][ \t]*\d{1,8}|[ \t]+\d{2,4})(?!\d|개|원|상자|건|장|동|호)){0,3}(?:[ \t]*(?:[*#]|별표|우물정자))?)(?!\d)`, 'gu');
const bareCode = /(?<![\d*])(?:[*]\d{3,8}[*#]?|#?\d{3,8}[*#])(?![\d*])/gu;

// Width conversion preserves offsets, including full-width digits and symbols.
const narrow = text => text.replace(/[０-９＋－＊＃（）]/gu, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

export function phoneSpans(text) {
  const input = narrow(text);
  const spans = [...input.matchAll(phone)].map(m => ({ start: m.index, end: m.index + m[0].length }));
  for (const m of input.matchAll(/(?<!\d)(?:\+|00)[1-9]\d{0,2}(?:[ .()-]*\d){7,14}(?!\d)/gu)) {
    const start = m.index;
    const suffix = input.slice(m.index + m[0].length);
    const number = /^\s*(?:개|상자|세트|장|원|건|동|호)/.test(suffix) ? m[0].replace(/[ \t]+\d+$/, '') : m[0];
    const end = start + number.length;
    if (!spans.some(s => s.start < end && start < s.end)) spans.push({ start, end });
  }
  return spans.sort((a, b) => a.start - b.start);
}

export function entrySpans(text) {
  const input = narrow(text);
  const spans = [...input.matchAll(entryCode)].map(m => {
    const end = m.index + m[0].length;
    return { start: end - m[1].length, end };
  });
  for (const m of input.matchAll(bareCode)) {
    const start = m.index, end = start + m[0].length;
    if (!spans.some(s => s.start < end && start < s.end)) spans.push({ start, end });
  }
  return spans.sort((a, b) => a.start - b.start);
}

function redact(text, spans, replacement) {
  for (const { start, end } of spans.reverse()) text = text.slice(0, start) + replacement + text.slice(end);
  return text;
}

export function maskPhones(text) {
  const input = narrow(text);
  return redact(text, phoneSpans(text).map(({ start, end }) => {
    const digits = [...input.slice(start, end).matchAll(/[\d*]/g)];
    return { start: start + digits.at(-4).index, end };
  }), '****');
}

export function scrubEntry(text) {
  return redact(text, entrySpans(text), '****');
}

const instructions = /수취인|받는\s*(?:분|사람)|연락처|전화|휴대폰|핸드폰|배송\s*(?:메모|요청|메시지|메세지)|택배\s*(?:메모|기사|함)|문\s*앞|부재\s*시|배송\s*전|벨\s*(?:누르|누르지)|놓아\s*주|놔\s*주|연락\s*주|주문\s*번호|송장\s*번호/u;

// Only the two address-review tasks may use address text. Drop instructions and
// extras rather than treating their numbers as evidence of a matching location.
export function stripAddressExtras(text) {
  const value = narrow(text).trim();
  const cut = [value.search(entry), value.search(instructions), value.search(/\d{7,}/u),
    phoneSpans(value)[0]?.start, entrySpans(value)[0]?.start].filter(n => n >= 0);
  if (!cut.length) return value;
  return value.slice(0, Math.min(...cut)).replace(/\([^)]*$/u, '').replace(/[\s,;:/\[\-]+$/gu, '');
}
