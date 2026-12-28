import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import multer from 'multer';
import OpenAI from 'openai';
import * as XLSX from 'xlsx';
import { createDiscordHandler } from '../lib/discord-bot.mjs';
import { readDiscordConfig } from '../lib/discord-config.mjs';
import { dispatchReference } from '../lib/dispatch-reference.mjs';

const { values } = parseArgs({ options: {
  port: { type: 'string', default: '4184' }, 'model-env': { type: 'string' }, 'discord-test-env': { type: 'string' },
  'resume-session': { type: 'string' },
} });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('포트는 1~65535 사이로 지정해 주세요.');
const baseUrl = 'http://127.0.0.1:' + port;
const modelEnv = values['model-env'] ? parseEnv(readFileSync(values['model-env'], 'utf8')) : {};
const modelKey = modelEnv.OPENAI_API_KEY;
const model = modelEnv.OPENAI_MODEL || 'gpt-6.1-sol';
const liveModel = modelKey ? new OpenAI({ apiKey: modelKey, baseURL: 'https://api.openai.com/v1', maxRetries: 0, timeout: 90000 }) : null;

const discordTest = values['discord-test-env'] ? parseEnv(readFileSync(values['discord-test-env'], 'utf8')) : null;
if (discordTest && !liveModel) throw new Error('디스코드 연결에는 --model-env도 필요합니다.');
if (discordTest && !['BOT_TOKEN', 'GUILD_ID', 'CHANNEL_ID', 'USER_ID'].every(key => discordTest['DISCORD_TEST_' + key])) {
  throw new Error('실습 전용 DISCORD_TEST_BOT_TOKEN, DISCORD_TEST_GUILD_ID, DISCORD_TEST_CHANNEL_ID, DISCORD_TEST_USER_ID를 지정해 주세요.');
}
if (discordTest && !['GUILD_ID', 'CHANNEL_ID', 'USER_ID'].every(key => /^\d{17,20}$/.test(discordTest['DISCORD_TEST_' + key]))) {
  throw new Error('실습 서버와 채널, 사용자 ID는 각각 하나씩 넣어 주세요.');
}
const scope = {
  guildId: discordTest?.DISCORD_TEST_GUILD_ID || '111111111111111111',
  channelId: discordTest?.DISCORD_TEST_CHANNEL_ID || '222222222222222222',
  userId: discordTest?.DISCORD_TEST_USER_ID || '333333333333333333',
};
const local = fileURLToPath(new URL('../.work/', import.meta.url));
mkdirSync(local, { recursive: true });
const resume = values['resume-session'];
const sessionPath = resume ? realpathSync(resume) : mkdtempSync(join(local, 'discord-weekend-'));
if (resume && (dirname(sessionPath) !== realpathSync(local) || !/^discord-weekend-[A-Za-z0-9]{6}$/.test(basename(sessionPath)))) {
  throw new Error('현재 워크트리의 .work 아래에서 생성한 디스코드 실습 폴더를 지정해 주세요.');
}
const logenName = '가상_토일_로젠_출력완료.xlsx';
const workbookPath = join(sessionPath, logenName);
const databasePath = join(sessionPath, 'practice.sqlite');
let practiceWorkbook;
if (resume) {
  if (realpathSync(workbookPath) !== workbookPath || realpathSync(databasePath) !== databasePath) {
    throw new Error('실습 엑셀과 DB가 지정한 폴더 안에 있어야 합니다.');
  }
  practiceWorkbook = readFileSync(workbookPath);
}
const disabledEnv = join(sessionPath, 'absent-' + randomBytes(8).toString('hex') + '.env');
const botEnv = {
  DISCORD_BOT_TOKEN: discordTest?.DISCORD_TEST_BOT_TOKEN || '', DISCORD_REGISTER_SLASH_COMMANDS: '0',
  DISCORD_API_SECRET: randomBytes(32).toString('hex'), DISCORD_GUILD_ID: scope.guildId, DISCORD_CHANNEL_IDS: scope.channelId,
  DISCORD_USER_IDS: scope.userId, DISCORD_PLAIN_MESSAGE_CHANNEL_IDS: scope.channelId, DISCORD_NAVER_FILE_PASSWORD: '',
  DISCORD_API_BASE: baseUrl, SYSTEM0_PUBLIC_ORIGIN: baseUrl, SYSTEM0_ENV_FILE: disabledEnv, DISCORD_ENV_FILE: disabledEnv,
  STATE_DIRECTORY: sessionPath,
};
const config = readDiscordConfig(botEnv, { worker: Boolean(discordTest) });
process.env.SYSTEM0_ENV_FILE = disabledEnv;
process.env.DISCORD_ENV_FILE = disabledEnv;
const { createApp } = await import('../server.mjs');

const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
function practiceDates() {
  if (practiceWorkbook) {
    const book = XLSX.read(practiceWorkbook, { type: 'buffer' });
    const rows = book.Sheets.로젠 ? XLSX.utils.sheet_to_json(book.Sheets.로젠) : [];
    const dates = [...new Set(rows.map(row => {
      const parts = /^([0-9]{4})([0-9]{2})([0-9]{2})9[0-9]{9}$/.exec(row.주문번호);
      return parts?.slice(1).join('-');
    }))].sort();
    if (dates.length !== 2 || new Date(dates[0]).getUTCDay() !== 6 || Date.parse(dates[1]) - Date.parse(dates[0]) !== 86400000) {
      throw new Error('기존 로젠 실습 파일에서 토·일 출고 날짜를 확인할 수 없습니다.');
    }
    return dates;
  }
  const day = Date.parse(today);
  const sunday = day - (new Date(day).getUTCDay() || 7) * 86400000;
  return [sunday - 86400000, sunday].map(date => new Date(date).toISOString().slice(0, 10));
}
const [saturday, sunday] = practiceDates();
const training = [
  ['가상 토요일 별도 이월', saturday, 'complete'], ['가상 토요일 미등록', saturday, 'pending'],
  ['가상 토요일 송장 없음', saturday, 'no_label'], ['가상 일요일 동일 송장', sunday, 'complete'],
  ['가상 일요일 취소', sunday, 'canceled'], ['가상 일요일 발송 후 반품', sunday, 'returned'],
  ['가상 일요일 배송지 보류', sunday, 'address'], ['가상 일요일 재출력', sunday, 'reprint'],
  ['가상 일요일 다른 송장', sunday, 'conflict'],
].map(([recipient, date, state], index) => {
  const id = date.replaceAll('-', '') + String(index + 1).padStart(8, '0');
  const phone = '010-0000-' + String(index + 1).padStart(4, '0');
  const address = '서울 가상구 주말실습로 ' + (index + 101);
  const detailAddress = '101호';
  const order = { productOrderId: id, orderId: id, recipient, phone, address, detailAddress, productName: '가상 수유쿠션',
    quantity: 1, remainQuantity: 1, status: 'PAYED', placeOrderStatus: 'NOT_YET', trackingNumber: '', deliveryCompanyCode: '',
    sourcePayload: { content: { order: { orderId: id }, productOrder: {
      remainQuantity: 1, shippingAddress: { name: recipient, tel1: phone, baseAddress: address, detailedAddress: detailAddress, zipCode: '01234' },
    } } },
  };
  return { order, date, state, trackingNumber: String(45694170001 + index), original: String(45694171001 + index) };
});
let intakeDate = saturday;
const remote = new Map(training.map(({ order }) => [order.productOrderId, order]));
const naver = {
  listNewOrders: async () => ({ orders: training.filter(row => row.date === intakeDate).map(row => row.order) }),
  confirmProductOrders: async ids => ({ confirmedIds: ids }),
  queryProductOrders: async ids => ids.map(id => remote.get(id)).filter(Boolean),
};
const fixtureClient = { responses: { create: async request => {
  const task = request.text?.format?.name;
  if (task === 'product_names') return { output_text: JSON.stringify({ items: JSON.parse(request.input).map(({ id, originalName }) =>
    ({ id, cleanedName: originalName, needsAttention: false, note: '' })) }) };
  if (task === 'invoice_addresses') return { output_text: JSON.stringify({ items: JSON.parse(request.input).map(({ id }) =>
    ({ id, verdict: 'uncertain' })) }) };
  throw new Error('자연어 실습을 실행하려면 --model-env로 OpenAI 모델 설정을 지정해 주세요.');
} } };
const client = purpose => purpose === 'discord_requests' && liveModel ? liveModel : fixtureClient;
const server = createServer();
server.listen(port, '127.0.0.1');
await once(server, 'listening');
const app = createApp({ isolatedTest: true, databasePath, naver, client, dispatchAddressClient: null,
  apiKey: '', discordConfig: config, model, publicOrigin: '' });
server.on('request', app);
const upload = multer({ limits: { fileSize: 10 * 1024 * 1024, files: 2, fields: 6 } }).array('files', 2);
const uploads = new Map();
const handle = createDiscordHandler({ config, fetcher(url, options) {
  if (uploads.has(url)) return new Response(uploads.get(url));
  if (new URL(url).origin === baseUrl) return fetch(url, options);
  throw new Error('실습에서는 브라우저에 첨부한 가상 파일만 사용합니다.');
} });
let nextSnowflake = BigInt(Date.now()) << 22n;
const pageRoot = fileURLToPath(new URL('./', import.meta.url));
app.get('/discord-practice', (_request, response) => response.set('Cache-Control', 'no-store').sendFile('discord-weekend-testbed.html', { root: pageRoot }));
app.get('/discord-practice/info', (_request, response) => response.json({
  today, saturday, sunday, modelReady: Boolean(liveModel), discordUrl: discordTest ? 'https://discord.com/channels/' + scope.guildId + '/' + scope.channelId : null,
}));
app.get('/discord-practice/logen.xlsx', (_request, response) => response.set('Cache-Control', 'no-store').attachment(logenName).send(practiceWorkbook));
app.post('/discord-practice/chat', (request, response) => upload(request, response, async error => {
  if (error) return response.status(400).json({ error: '엑셀은 각 10MB까지 두 파일을 첨부할 수 있습니다.' });
  if (!liveModel) return response.status(503).json({ error: '실습 서버를 --model-env로 다시 실행해 주세요.' });
  const text = request.body.text?.trim();
  const buttonId = request.body.buttonId;
  if ((!text && !buttonId) || text?.length > 2000) return response.status(400).json({ error: '2,000자 이내의 요청을 입력해 주세요.' });
  const id = String(nextSnowflake++);
  const botMessageId = String(nextSnowflake++);
  const attachments = request.files.map((file, index) => {
    const url = 'https://cdn.discordapp.com/attachments/' + scope.channelId + '/' + id + '/' + index + '.xlsx';
    uploads.set(url, file.buffer);
    const name = Buffer.from(file.originalname, 'latin1').toString('utf8');
    return { url, name, size: file.size };
  });
  try {
    const { messageId } = request.body;
    const event = buttonId ? { id, ...scope, kind: 'component', buttonId, sourceMessageId: messageId,
      values: request.body.value ? [request.body.value] : undefined }
      : { id, ...scope, kind: 'message', text, attachments, botMessageId, replyToId: messageId || undefined };
    const output = await handle(event);
    response.json({ content: output?.content || '', components: output?.components || [],
      files: (output?.files || []).map(file => ({ name: file.name, data: Buffer.from(file.attachment).toString('base64') })),
      messageId: buttonId ? messageId : botMessageId,
    });
  } catch {
    response.status(500).json({ error: '실습 응답을 가져오지 못했습니다. 잠시 후 다시 요청해 주세요.' });
  } finally {
    for (const { url } of attachments) uploads.delete(url);
  }
}));

const asJson = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
async function api(route, options) {
  const response = await fetch(baseUrl + route, options);
  const result = await response.json();
  if (!response.ok || result.namingError) throw new Error(result.error || result.namingError || '가상 출고 준비 실패');
  return result;
}
const columns = ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'];
function workbook(labels) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([columns, ...labels]), '로젠');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
}
function label(row) {
  const { order, trackingNumber, state } = row;
  const address = state === 'address' ? '서울 가상구 주말역앞길 **** (가상동 ****)' : order.address + ' ' + order.detailAddress;
  return [trackingNumber, dispatchReference(row.date, row.boxId), 1, state === 'reprint' ? row.original : '',
    state === 'reprint' ? 2 : 1, '09:00:00', order.recipient, order.phone, address];
}
async function linkEarlier(row) {
  const form = new FormData();
  form.append('sourceDate', row.date);
  form.append('deliveryCompanyCode', 'KGB');
  form.append('courierFiles', new Blob([workbook([label(row)])]), '가상_토요일_별도_로젠.xlsx');
  await api('/api/invoices/import', { method: 'POST', body: form });
}

if (!resume) {
  mock.timers.enable({ apis: ['Date'], now: new Date(saturday + 'T09:00:00+09:00') });
  try {
    for (const date of [saturday, sunday]) {
      mock.timers.setTime(Date.parse(date + 'T09:00:00+09:00'));
      intakeDate = date;
      await api('/api/order-intake/collect', asJson({ workDate: date, lookbackDays: 7 }));
      const packing = await api('/api/order-intake/packing');
      const rows = training.filter(row => row.date === date);
      const orderItemIds = rows.map(row => packing.orders.find(order => order.productOrderId === row.order.productOrderId).id);
      const { dispatchBoxes } = await api('/api/order-intake/dispatch', asJson({ orderItemIds, boxIds: [], expectedVersion: packing.version }));
      for (const [index, row] of rows.entries()) row.boxId = dispatchBoxes[index].id;
      if (date === saturday) await linkEarlier(rows[0]);
    }
  } finally {
    mock.timers.reset();
  }
  practiceWorkbook = workbook(training.slice(1).filter(row => row.state !== 'no_label').map(label));
  writeFileSync(workbookPath, practiceWorkbook);
}
for (const { order, state, trackingNumber } of training) {
  if (state === 'complete' || state === 'conflict' || state === 'returned') {
    remote.set(order.productOrderId, { ...order, status: 'DELIVERING', deliveryCompanyCode: 'KGB',
      trackingNumber: state === 'conflict' ? '45694179999' : trackingNumber,
      ...(state === 'returned' ? { claimType: 'RETURN', claimStatus: 'RETURN_REQUEST' } : {}) });
  } else if (state === 'canceled') {
    remote.set(order.productOrderId, { ...order, status: 'CANCELED', remainQuantity: 0, claimType: 'CANCEL', claimStatus: 'CANCEL_DONE' });
  }
}
if (discordTest) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./discord-bot.mjs', import.meta.url))], {
    env: { ...process.env, ...botEnv }, stdio: 'inherit', windowsHide: true,
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { child.kill(); server.close(); });
}
console.log('실습 화면 ' + baseUrl + '/discord-practice');
console.log('가상 로젠 파일 ' + workbookPath);
console.log('가상 토요일 ' + saturday + ' · 일요일 ' + sunday + ' · 실습 처리일 ' + today);
if (!liveModel) console.log('자연어 실습에는 --model-env로 모델 설정을 지정해 주세요.');
