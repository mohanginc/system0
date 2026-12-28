import { maskFields, maskText } from './contact-masking.mjs';
import { stripAddressExtras } from './private-contact.mjs';

function blocked() {
  throw Object.assign(new Error('개인정보 보호 검사를 통과하지 못해 AI 요청을 중단했습니다.'), { code: 'llm_guard_blocked' });
}

function dispatchLocation(row) {
  const { id, basePattern, postalCodeFormat, distinctRegionLocations, hasStructuredUnit, baseAddress, detailedUnit } = row;
  if (!['road', 'parcel', 'instructions_only', 'non_address', 'partial_location', 'unstructured'].includes(basePattern)
    || !['valid', 'invalid', 'foreign', 'missing'].includes(postalCodeFormat)
    || typeof distinctRegionLocations !== 'boolean' || typeof hasStructuredUnit !== 'boolean') blocked();
  const safe = { id, basePattern, postalCodeFormat, distinctRegionLocations, hasStructuredUnit };
  if (baseAddress != null) {
    if (typeof baseAddress !== 'string' || stripAddressExtras(baseAddress) !== baseAddress || /[\r\n]/.test(baseAddress)) blocked();
    safe.baseAddress = baseAddress;
  }
  if (detailedUnit != null) {
    if (typeof detailedUnit !== 'string' || !/^(?:(?:지하\s*|[Bb])?\d{1,4}\s*[동호층]\s*){1,3}$/u.test(detailedUnit)) blocked();
    safe.detailedUnit = detailedUnit;
  }
  return safe;
}

function comparisonLocation(raw) {
  if (typeof raw !== 'string') blocked();
  const address = stripAddressExtras(raw);
  if (!address) return null;
  if (address !== raw && (!/(?:대로|로|길|동|읍|면|리|가)\s*(?:산\s*)?\d/u.test(address)
    || /\d+\s*(?:동|호|층|번지)/u.test(raw.trim().slice(address.length)))) return null;
  return address;
}

// Only an address review with its matching output schema may send address text.
// Renumber accepted pairs so the model never controls the mapping to order IDs.
function addressInput(purpose, request, context) {
  const rows = request.input;
  if (request.tools || request.text?.format?.name !== purpose || !Array.isArray(rows) || !rows.length
    || rows.some((row, i) => row?.id !== i)) blocked();
  if (purpose === 'dispatch_addresses') return rows.map(dispatchLocation);
  const pairs = [];
  context.pairIndexes = [];
  for (const row of rows) {
    const courierAddress = comparisonLocation(row.courierAddress);
    const dispatchAddress = comparisonLocation(row.dispatchAddress);
    if (!courierAddress || !dispatchAddress) continue;
    context.pairIndexes.push(row.id);
    pairs.push({ id: pairs.length, courierAddress, dispatchAddress });
  }
  if (!pairs.length) blocked();
  return pairs;
}

// Tool results and previous arguments are untrusted, even after a successful API call.
export async function outputGuardrail(item) {
  if (!item || (item.id != null && !/^[\w-]+$/.test(item.id))) blocked();
  if (item.type === 'reasoning') {
    if (typeof item.encrypted_content !== 'string' || !/^[\w+/=-]+$/.test(item.encrypted_content)) blocked();
    return { type: 'reasoning', id: item.id, encrypted_content: item.encrypted_content,
      summary: await maskFields(item.summary ?? []) };
  }
  const { type, call_id } = item;
  if (!/^[\w-]+$/.test(call_id || '')) blocked();
  const key = type === 'function_call_output' ? 'output' : type === 'function_call' ? 'arguments' : null;
  if (!key || typeof item[key] !== 'string') blocked();
  let data;
  try { data = JSON.parse(item[key]); } catch { blocked(); }
  const result = { type, call_id, [key]: JSON.stringify(await maskFields(data)) };
  if (type === 'function_call') {
    if (!/^[\w-]+$/.test(item.name || '')) blocked();
    Object.assign(result, { name: item.name, id: item.id });
  }
  return result;
}

async function agentInput([first, ...steps], context) {
  if (first?.role !== 'user') blocked();
  const content = first.content;
  const wrapped = typeof content === 'object' && content !== null;
  const message = wrapped ? content.text : content;
  if (typeof message !== 'string') blocked();
  const text = await maskText(message, context.references);
  let user = text;
  if (wrapped) {
    const { attachments, conversation } = content;
    user = JSON.stringify({ text, ...await maskFields({ attachments, conversation }) });
  }
  return [{ role: 'user', content: user }, ...await Promise.all(steps.map(outputGuardrail))];
}

const requestKeys = new Set(['model', 'input', 'store', 'instructions', 'text', 'max_output_tokens',
  'tools', 'parallel_tool_calls', 'include', 'service_tier', 'prompt_cache_options']);

// Only the exact object returned by the guard carries this evidence. Never send it to the model.
const inspected = new WeakMap();
export const guardEvidence = request => inspected.get(request);

// Every outbound request passes here exactly once. Server-defined schemas and
// instructions are separate from customer data, which belongs only in input.
export async function inputGuardrail(purpose, request) {
  const context = { references: [] };
  let input = request.input;
  if (Object.keys(request).some(key => !requestKeys.has(key))) blocked();
  if (purpose === 'invoice_addresses' || purpose === 'dispatch_addresses') {
    input = JSON.stringify(addressInput(purpose, request, context));
  } else if (request.tools) {
    if (!Array.isArray(input)) blocked();
    input = await agentInput(input, context);
  } else if (input !== undefined) {
    // Keep structured fields intact until the policy has been applied.
    if (typeof input === 'string' && /^\s*[\[{]/.test(input)) {
      try { input = JSON.parse(input); } catch { blocked(); }
    }
    const safe = await maskFields(input);
    input = typeof safe === 'string' ? safe : JSON.stringify(safe);
  }
  const outbound = { ...request, input, store: false };
  const addressOnly = purpose === 'invoice_addresses' || purpose === 'dispatch_addresses';
  inspected.set(outbound, { version: 1, policy: addressOnly ? 'address_only' : request.tools ? 'agent' : 'fields' });
  return { request: outbound, context };
}

// Only values from the current source message can be recovered. History and
// API outputs are redacted without generating references.
const deliveryTools = new Set(['create_manual_order', 'save_order_delivery', 'save_box_delivery']);
const allowedFields = {
  전화: ['phone'], 기본주소: ['baseAddress'], 상세주소: ['detailedAddress'], 주소: ['baseAddress', 'detailedAddress'],
  우편번호: ['postalCode'], 출입: ['memo'],
};
const invalidDelivery = () => {
  throw new Error('현재 요청의 배송 정보와 일치하지 않습니다. 한 주문의 연락처와 주소를 구분해 다시 입력해 주세요.');
};
const normalizedPhone = value => value.normalize('NFKC').replace(/[^\d*]/g, '');

function restoreDelivery(fields, source, references, creating) {
  if (!fields || !Array.isArray(references)) invalidDelivery();
  const parts = references.map(({ start, end, kind, token, labeled }) => {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > source.length
      || !Object.hasOwn(allowedFields, kind) || typeof token !== 'string') invalidDelivery();
    return { kind, token, labeled, value: source.slice(start, end) };
  });
  const used = new Set();
  function resolve(field, token) {
    const matches = parts.filter(part => allowedFields[part.kind].includes(field) && (field === 'phone'
      ? normalizedPhone(part.token) === normalizedPhone(token) || part.value === token
      : token === part.token || token === part.token.slice(4) || token === '****'));
    if (matches.length !== 1 || used.has(matches[0]) || (source.includes(token) && token.includes('****'))) invalidDelivery();
    used.add(matches[0]);
    return matches[0].value;
  }
  if (fields.phone) {
    fields.phone = resolve('phone', fields.phone);
    if (/[*＊]/.test(fields.phone)) invalidDelivery();
  }
  for (const key of ['baseAddress', 'detailedAddress', 'postalCode', 'memo']) {
    if (!fields[key]) continue;
    fields[key] = fields[key].replace(/(?:\*{4})?\[(?:기본주소|상세주소|주소|우편번호|출입)\d+\]|\*{4}/gu,
      token => resolve(key, token));
    if (key !== 'memo' && (!source.includes(fields[key].trim()) || fields[key].includes('****'))) invalidDelivery();
  }
  const joined = [fields.baseAddress, fields.detailedAddress].filter(Boolean).join(' ');
  for (const { kind, labeled, value } of parts) {
    if (kind === '전화') continue;
    const field = allowedFields[kind][0];
    if (kind === '출입') {
      if (creating && !fields.memo?.includes(value)) invalidDelivery();
    } else if (kind === '주소') {
      const editing = fields.baseAddress || fields.detailedAddress;
      if ((creating || editing) && (labeled ? joined !== value : !joined.includes(value))) invalidDelivery();
    } else if ((creating || fields[field] != null) && fields[field]?.trim() !== value) invalidDelivery();
  }
}

// Authorization happens with the channel's offered schema on the server.
// The executor validates the restored, local copy again before dispatch.
export function toolGuardrail(name, args, schema, valid, source, references) {
  if (!schema || !valid(args, schema)) throw new Error('도구의 입력값을 확인해 주세요.');
  if (deliveryTools.has(name)) {
    const creating = name === 'create_manual_order';
    restoreDelivery(creating ? args.shipping : args, source, references, creating);
    if (!valid(args, schema)) invalidDelivery();
  }
  return args;
}

export function permittedCall(call, available, valid) {
  const offered = available.find(tool => tool.name === call.name);
  if (!offered) {
    throw Object.assign(new Error('이 채널에서는 주문 관련 업무만 처리할 수 있습니다.'),
      { discordWorkflow: true, code: 'discord_scope_denied', httpStatus: 403 });
  }
  let args;
  try { args = JSON.parse(call.arguments); } catch { blocked(); }
  if (!valid(args, offered.parameters)) throw new Error('도구의 입력값을 확인해 주세요.');
  return deliveryTools.has(call.name);
}
