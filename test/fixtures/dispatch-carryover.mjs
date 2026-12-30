import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as XLSX from 'xlsx';
import { createDiscordHandler } from '../../lib/discord-bot.mjs';

process.env.SYSTEM0_ENV_FILE = join(tmpdir(), 'absent-system0-' + randomUUID());
process.env.DISCORD_ENV_FILE = process.env.SYSTEM0_ENV_FILE;
const { createApp } = await import('./business-app.mjs');

export const days = { d2: '2026-12-03', d1: '2026-12-04', d: '2026-12-05' };
export const destination = { name: '가상 수취인', tel1: '010-0000-1234', zipCode: '01234',
  baseAddress: '서울 가상구 가상로 1', detailedAddress: '101호' };

export function naverOrder(serial, { date = days.d2, ...overrides } = {}) {
  const prefix = date.replaceAll('-', ''), suffix = String(serial).padStart(5, '0');
  const order = { productOrderId: prefix + '100' + suffix, orderId: prefix + '200' + suffix,
    quantity: 1, productName: '가상 상품 ' + serial, status: 'PAYED', placeOrderStatus: 'NOT_YET', ...overrides };
  order.sourcePayload ??= { content: { order: { orderId: order.orderId },
    productOrder: { shippingAddress: destination, remainQuantity: order.quantity } } };
  return order;
}

export function workbook(name, rows) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), '가상 주문');
  return { name, originalname: name, buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) };
}

export function workbookRows(bytes, sheetName) {
  const book = XLSX.read(Buffer.from(bytes), { type: 'buffer' });
  return XLSX.utils.sheet_to_json(book.Sheets[sheetName || book.SheetNames[0]], { header: 1, raw: true });
}

export const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export function multipart(fields, files) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  for (const [field, file] of files) form.append(field, new Blob([file.buffer]), file.name);
  return { method: 'POST', body: form };
}

const scope = { guildId: '111111111111111111', channelId: '222222222222222222', userId: '333333333333333333' };
const discordConfig = { secret: 'carryover-scenario-local', guildId: scope.guildId, channelIds: [scope.channelId],
  userIds: [scope.userId], plainMessageChannelIds: [scope.channelId], publicOrigin: 'https://system0.example' };

export async function launchScenario(t, { naver, logen } = {}) {
  let steps, step, failure, eventId = 666666666666666660n;
  const model = { responses: { async create(request) {
    if (request.text?.format.name === 'product_names') {
      return { output_text: JSON.stringify({ items: JSON.parse(request.input).map(({ id, originalName }) => ({
        id, cleanedName: originalName, needsAttention: false, note: '',
      })) }) };
    }
    try {
      assert.equal(request.store, false);
      const action = steps[step++];
      assert.ok(action, '예정된 도구 호출만 처리합니다.');
      const output = request.input.filter(item => item.type === 'function_call_output').at(-1);
      const next = typeof action === 'function' ? action(JSON.parse(output.output)) : action;
      if (typeof next === 'string') return { output_text: next };
      const [name, args] = next;
      assert.ok(request.tools.some(tool => tool.name === name), name);
      return { output: [{ type: 'function_call', id: 'fc_' + step, call_id: 'call_' + step, name, arguments: JSON.stringify(args) }] };
    } catch (error) {
      failure = error;
      throw error;
    }
  } } };
  const app = createApp({ databasePath: ':memory:', client: model, model: 'local-mock', naver, logen, apiKey: '', discordConfig,
    publicOrigin: '' });
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    app.locals.db.close();
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const uploaded = new Map();
  const handle = createDiscordHandler({ config: { ...discordConfig, baseUrl }, fetcher(url, options) {
    if (uploaded.has(url)) return Promise.resolve(new Response(uploaded.get(url)));
    assert.equal(new URL(url).origin, baseUrl);
    return fetch(url, options);
  } });
  const web = async (route, options, status = 200) => {
    const response = await fetch(baseUrl + route, options);
    assert.equal(response.status, status, response.status === status ? route : `${route} ${await response.clone().text()}`);
    return response;
  };
  const read = async (...args) => (await web(...args)).json();
  const bot = async (text, actions, files = []) => {
    steps = actions;
    step = 0;
    failure = null;
    const id = String(eventId++);
    const attachments = files.map(({ name, buffer }, index) => {
      const url = `https://cdn.discordapp.com/attachments/${scope.channelId}/${id}/${index}.xlsx`;
      uploaded.set(url, buffer);
      return { url, name, size: buffer.length };
    });
    try {
      const reply = await handle({ ...scope, id, kind: 'message', text, attachments });
      if (failure) throw failure;
      assert.equal(step, steps.length, reply.content);
      return reply;
    } finally {
      uploaded.clear();
    }
  };
  return { app, baseUrl, web, read, bot, scheduledNaverCheck: app.locals.runNaverDispatchSchedule };
}
