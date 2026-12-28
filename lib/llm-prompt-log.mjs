import { AsyncLocalStorage } from 'node:async_hooks';
import { createCipheriv, createDecipheriv, createSecretKey, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { privateDirectory, appendLine } from './private-log.mjs';
import { redactDiscordCredentials } from './discord-trace.mjs';
import { maskPhones, entrySpans } from './private-contact.mjs';

const origin = new AsyncLocalStorage();
const logs = new WeakMap();
const dayMs = 86400000;
const koreanDay = now => new Date(now + 9 * 3600000).toISOString().slice(0, 10);
const directoryFor = filename => path.resolve(filename) + '.llm-prompts';
const logKey = key => createSecretKey(hkdfSync('sha256', key, '', 'system0/llm-prompts/v1', 32));
const safeId = value => typeof value === 'string' && /^[\w.:-]{1,128}$/.test(value) ? value : undefined;

// Express resolves the route template and work audit after this middleware.
// Never serialize request objects, URL values, authentication or query strings.
export function promptRequestContext(req, _res, next) {
  const id = randomUUID();
  origin.run(() => {
    const audit = req.workAudit;
    const discord = req.discordScope || req.route?.path?.startsWith('/api/discord/');
    return {
      source: audit?.source || (discord ? 'discord' : 'web'),
      api: req.method + ' ' + (req.route?.path || 'unknown'),
      requestId: audit?.requestId || id, action: audit?.action,
      traceId: safeId(audit?.traceId || (discord && req.get('X-System0-Discord-Trace'))),
    };
  }, next);
}

export function scheduledPromptContext(job, run) {
  const requestId = randomUUID();
  return origin.run(() => ({ source: 'schedule', job, requestId }), run);
}

// Daily files are independent of the orders database and its backups.
// Each line authenticates its date and is readable without opening the live SQLite file.
export function attachPromptLog(db, filename, key) {
  logs.set(db, { directory: directoryFor(filename), key: logKey(key) });
  prunePromptLogs(db);
}

export function prunePromptLogs(db) {
  const log = logs.get(db);
  if (!log || !existsSync(log.directory)) return;
  try {
    privateDirectory(log.directory);
    const oldest = koreanDay(Date.now() - 6 * dayMs);
    for (const file of readdirSync(log.directory, { withFileTypes: true })) {
      if (file.isFile() && /^\d{4}-\d\d-\d\d\.jsonl\.enc$/.test(file.name) && file.name.slice(0, 10) < oldest) {
        unlinkSync(path.join(log.directory, file.name));
      }
    }
  } catch { console.warn('system0 LLM 프롬프트 로그 보관 기간 정리 실패'); }
}

function append(log, day, record) {
  privateDirectory(log.directory);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', log.key, iv);
  cipher.setAAD(Buffer.from(day));
  const bytes = deflateRawSync(JSON.stringify(record), { level: 1 });
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
  const line = Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  appendLine(path.join(log.directory, day + '.jsonl.enc'), line + '\n');
}

export async function* readPromptLog(filename, key, day) {
  if (!/^\d{4}-\d\d-\d\d$/.test(day)) throw new Error('로그 날짜를 확인하세요.');
  yield* logEntries({ directory: directoryFor(filename), key: logKey(key) }, day);
}

async function* logEntries(log, day) {
  const input = createReadStream(path.join(log.directory, day + '.jsonl.enc'));
  const lines = createInterface({ input, crlfDelay: Infinity });
  let index = 0;
  try {
    for await (const line of lines) {
      index++;
      const bytes = Buffer.from(line, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', log.key, bytes.subarray(0, 12));
      decipher.setAAD(Buffer.from(day));
      decipher.setAuthTag(bytes.subarray(12, 28));
      const body = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
      yield JSON.parse(inflateRawSync(body).toString());
    }
  } catch (error) {
    if (error.code === 'ENOENT') throw error;
    throw new Error('로그 파일과 키를 확인하세요. 읽기 실패 행 ' + index);
  } finally { lines.close(); input.destroy(); }
}

export async function promptReport(records, { callId, issues, attemptId: selected } = {}) {
  const calls = new Map();
  const koreaTime = iso => new Date(Date.parse(iso) + 9 * 3600000).toISOString().replace('Z', '+09:00');
  for await (const { attemptId, at, event, prompt, ...fields } of records) {
    if ((selected && selected !== attemptId) || (callId && fields.callId !== callId)) continue;
    let row = calls.get(attemptId);
    if (!row) {
      row = { attemptId, status: 'unfinished', flags: [] };
      calls.set(attemptId, row);
    }
    Object.assign(row, fields);
    if (fields.startedAt) row.startedAt = koreaTime(fields.startedAt);
    const local = koreaTime(at);
    if (event === 'sending') {
      row.sendingAt = local;
      if (callId || selected) row.prompt = prompt;
    } else {
      row.finishedAt = local;
      if (!row.sendingAt && !['guard', 'client'].includes(row.failedAt)) row.flags.push('missing_prompt');
      if (selected) break;
    }
  }
  return [...calls.values()].filter(row => !issues || row.flags.length || row.status !== 'succeeded');
}

export async function promptLogView(db, day, attemptId) {
  const now = Date.now();
  const date = typeof day === 'string' && /^\d{4}-\d\d-\d\d$/.test(day) ? Date.parse(day) : NaN;
  if (!Number.isFinite(date) || koreanDay(date) !== day || day < koreanDay(now - 6 * dayMs) || day > koreanDay(now)
      || (attemptId !== undefined && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(attemptId))) {
    throw Object.assign(new Error('최근 7일 이내의 날짜와 호출 식별자를 확인해 주세요.'), { status: 400 });
  }
  const log = logs.get(db);
  let records = [];
  if (log) {
    try { records = await promptReport(logEntries(log, day), { attemptId }); }
    catch (error) {
      if (error.code !== 'ENOENT') throw new Error('프롬프트 로그 파일을 읽지 못했습니다.');
    }
  }
  if (!attemptId) return { enabled: Boolean(log), records };
  if (!records.length) throw Object.assign(new Error('해당 날짜에 일치하는 호출이 없습니다.'), { status: 404 });
  return { record: records[0] };
}

// A second, local inspection of the outbound snapshot. Signals are clues,
// never a claim that arbitrary free text is safe. Do not rewrite the payload.
function snapshot(request, guard) {
  const flags = new Set();
  if (!guard) flags.add('missing_guard');
  const prompt = {};
  let omittedReasoning = 0;
  for (const field of ['instructions', 'input', 'tools', 'text']) {
    if (request[field] === undefined) continue;
    const json = JSON.stringify(request[field], (key, value) => {
      if (key === 'encrypted_content') { omittedReasoning++; return undefined; }
      if (typeof value !== 'string') return value;
      // Schema descriptions and instructions mention passwords in prose.
      if (field !== 'input' && !/(?:\bsk-|\bBearer\s|(?:password|secret|token|key|비밀번호|암호)\s*[:=])/i.test(value)) return value;
      const clean = redactDiscordCredentials(value);
      if (clean !== value) flags.add('credential_redacted');
      return clean;
    });
    if (maskPhones(json) !== json) flags.add('phone');
    if (entrySpans(json.replace(/\[출입\d+\]/gu, '')).length) flags.add('access_code');
    if ((field !== 'input' || guard?.policy !== 'address_only')
      && /[가-힣\d]{2,24}(?:로|길|동|읍|면|리)\s*(?:산\s*)?\d{1,5}(?!\d)|\d{1,4}동\s*\d{1,5}호/u.test(json)) flags.add('address');
    prompt[field] = JSON.parse(json);
  }
  const input = JSON.stringify(prompt.input ?? '');
  return { guard: guard ?? null, flags: [...flags], omittedReasoning,
    maskMarkers: input.match(/\*{4}/g)?.length ?? 0, toolResults: Array.isArray(prompt.input)
      ? prompt.input.filter(item => item.type === 'function_call_output').length : 0, prompt };
}

export function beginPromptLog(db, info) {
  const log = logs.get(db);
  if (!log) return;
  const start = Date.now(), day = koreanDay(start), attemptId = randomUUID();
  const write = build => {
    try {
      const record = { ...info, attemptId, startedAt: new Date(start).toISOString(), ...(origin.getStore()?.() ?? { source: 'internal' }),
        at: new Date().toISOString(), ...build() };
      append(log, day, record);
      if (record.flags?.length) console.warn('system0 LLM 전송 점검', info.callId, record.flags.join(','));
    } catch {
      // A logging failure cannot disable the guard, retry the model or drop an order.
      console.warn('system0 LLM 프롬프트 로그 저장 실패', info.callId);
    }
  };
  return {
    sending(request, guard) {
      write(() => ({ event: 'sending', service: 'openai.responses', ...snapshot(request, guard) }));
    },
    finish(response, failedAt, error) {
      write(() => ({
        event: 'finished', status: !failedAt ? 'succeeded' : failedAt === 'guard' ? 'blocked' : 'failed',
        failedAt, httpStatus: Number.isInteger(error?.status) ? error.status : undefined,
        elapsedMs: Date.now() - start, responseModel: response?.model, providerRequestId: safeId(response?._request_id),
        inputTokens: response?.usage?.input_tokens, outputTokens: response?.usage?.output_tokens,
      }));
    },
  };
}
