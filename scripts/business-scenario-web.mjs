import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as XLSX from 'xlsx';
import { logenExport } from '../lib/logen-export.mjs';
import { getOrderManagement } from '../lib/order-intake.mjs';
import { shippingBoard } from '../lib/shipping.mjs';

const port = Number(process.argv[2] ?? 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('포트는 1~65535 사이여야 합니다.');
const invoicePrecheck = process.argv.includes('--invoice-precheck');
const date = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
const previousDate = new Date(Date.parse(date) - 86_400_000).toISOString().slice(0, 10);
const dateDigits = date.replaceAll('-', '');
const baseUrl = 'http://127.0.0.1:' + port;
const lounge = '역류방지 21도 분유전용 바닥용 수유쿠션 라운지';
const pillow = '완전밀착 새싹(면100수) D타입 High(13cm)';
const makeShipping = (recipient, number) => ({
  recipient, phone: '010-0000-' + String(number).padStart(4, '0'), baseAddress: '서울시 가상구 가상로 ' + number,
  detailedAddress: '101호', postalCode: '01234', memo: '가상 주문 테스트',
});
const together = makeShipping('가상 합포장', 1);
const split = makeShipping('가상 분리배송', 2);
const staffCancel = { ...makeShipping('가상 수동취소', 3), detailedAddress: undefined };
const mallCancel = makeShipping('가상 네이버취소', 4);
const reprintA = makeShipping('가상 재출력 두 행', 5);
const reprintB = makeShipping('가상 재출력 번호만', 6);
const conflict = makeShipping('가상 등록불일치', 7);

function naverOrder(line, parent, productName, shipping, quantity = 1, workDate = date) {
  const digits = workDate.replaceAll('-', '');
  const orderId = digits + '20' + String(parent).padStart(6, '0');
  return {
    productOrderId: digits + '10' + String(line).padStart(6, '0'), orderId, productName, quantity,
    status: 'PAYED', placeOrderStatus: 'NOT_YET', recipient: shipping.recipient, phone: shipping.phone,
    address: shipping.baseAddress, detailAddress: shipping.detailedAddress, remainQuantity: quantity,
    deliveryCompanyCode: '', trackingNumber: '', paidAt: workDate + 'T09:00:00+09:00',
    financial: { orderedQuantity: quantity, paymentAmount: 20000 * quantity },
    sourcePayload: { content: { order: { orderId }, productOrder: { shippingAddress: {
      name: shipping.recipient, tel1: shipping.phone, baseAddress: shipping.baseAddress, detailedAddress: shipping.detailedAddress,
      zipCode: shipping.postalCode,
    }, shippingMemo: shipping.memo, remainQuantity: quantity, remainProductAmount: 20000 * quantity } } },
  };
}

const orders = [
  naverOrder(1, 1, lounge, together), naverOrder(2, 1, '가상 합포장 커버', together),
  naverOrder(3, 2, pillow, split, 2), naverOrder(4, 3, pillow, staffCancel), naverOrder(5, 4, pillow, mallCancel),
  naverOrder(6, 5, pillow, reprintA), naverOrder(7, 6, pillow, reprintB), naverOrder(8, 7, pillow, conflict),
  naverOrder(9, 8, pillow, makeShipping('가상 오늘 출고', 9)),
];
const [combinedOrder, , , , lateCancelOrder, , , conflictingOrder] = orders;
const precheckCases = [
  ['미등록', 'PAYED', ''],
  ['동일 송장 등록 완료', 'DELIVERING', ''],
  ['취소 요청', 'PAYED', 'CANCEL_REQUEST'],
  ['취소 완료', 'CANCELED', 'CANCEL_DONE'],
  ['반품 요청', 'DELIVERING', 'RETURN_REQUEST'],
  ['반품 완료', 'RETURNED', 'RETURN_DONE'],
  ['다른 송장 등록', 'DELIVERING', ''],
].map(([label, status, claimStatus], index) => ({ label, status, claimStatus,
  order: naverOrder(101 + index, 101 + index, pillow, makeShipping('가상 ' + label, 101 + index)) }));
const precheckResults = new Map();
const precheckFiles = new Map();
const previousOrders = Array.from({ length: 19 }, (_, index) => naverOrder(21 + index, 21 + index, pillow,
  makeShipping(index === 18 ? '가상 네이버 이월' : `가상 출고 완료 ${index + 1}`, 21 + index), 1, previousDate));
const knownOrders = new Map([...orders, ...previousOrders, ...precheckCases.map(({ order }) => order)].map(order => [order.productOrderId, order]));
const registeredTracking = new Map();
let collectingPrevious = false;
const naver = {
  listNewOrders: async () => ({ orders: invoicePrecheck ? precheckCases.map(({ order }) => order) : collectingPrevious ? previousOrders : orders }),
  getProductOrderIds: async orderId => [...knownOrders.values()].filter(order => order.orderId === orderId).map(order => order.productOrderId),
  queryProductOrders: async (ids, options) => ids.map(id => knownOrders.get(id)).filter(Boolean).map(order => {
    if (order === lateCancelOrder) return { ...order, status: 'CANCELED', remainQuantity: 0 };
    if (options?.includeIntake) return order;
    if (precheckResults.has(order.productOrderId)) return precheckResults.get(order.productOrderId);
    if (registeredTracking.has(order.productOrderId)) return { ...order, status: 'DELIVERING', deliveryCompanyCode: 'KGB',
      trackingNumber: registeredTracking.get(order.productOrderId) };
    if (order === conflictingOrder) return { ...order, status: 'DELIVERING', deliveryCompanyCode: 'KGB', trackingNumber: '45680099999' };
    return order;
  }),
};
const client = { responses: { create: async request => ({
  output_text: JSON.stringify({ items: JSON.parse(request.input).map(({ id, productName, originalName }) => ({
    id, cleanedName: productName || originalName, needsAttention: false, note: '',
  })) }),
}) } };
const workDirectory = fileURLToPath(new URL('../.work/', import.meta.url));
mkdirSync(workDirectory, { recursive: true });
const testbedDirectory = mkdtempSync(join(workDirectory, 'business-testbed-'));
const databasePath = join(testbedDirectory, 'testbed.sqlite');
const disabledEnvFile = join(testbedDirectory, 'disabled.env');
process.env.SYSTEM0_ENV_FILE = disabledEnvFile;
process.env.DISCORD_ENV_FILE = disabledEnvFile;
const { createApp } = await import('../server.mjs');
const app = createApp({ isolatedTest: true, databasePath, naver, client, apiKey: '', discordConfig: null, publicOrigin: '', model: 'testbed' });
const db = app.locals.db;

function workbook(rows) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), '주문');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
}

const logenHeaders = ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'];
const naverHeaders = ['상품주문번호', '주문번호', '상품명', '수량', '수취인명', '수취인연락처1', '통합배송지', '주문상태',
  '우편번호', '배송메시지', '최종 상품별 총 주문금액'];
function naverRow(order, shipping, quantity) {
  return [order.productOrderId, order.orderId, order.productName, quantity, shipping.recipient, shipping.phone,
    [shipping.baseAddress, shipping.detailedAddress].filter(Boolean).join(' '), 'PAYED', shipping.postalCode, shipping.memo, quantity * 20000];
}

const coupangFile = workbook([
  ['주문번호', '묶음배송번호', '옵션ID', '등록상품명', '구매수(수량)', '수취인이름', '수취인주소',
    '우편번호', '수취인전화번호', '운송장번호', '출고일(발송일)', '배송메세지'],
  [dateDigits + '80000001', '100001', '100002', '[coupang]' + pillow, 1, '가상 쿠팡', '서울시 가상구 가상로 8 101호',
    '01234', '010-0000-0008', '', '', '가상 쿠팡 메모'],
]);
const collectionFile = workbook([naverHeaders, naverRow(combinedOrder, together, 1)]);

function sendWorkbook(response, name, bytes) {
  response.set('Cache-Control', 'no-store');
  response.attachment(name).send(bytes);
}

if (invoicePrecheck) {
  app.get('/invoice-precheck', (_request, response) => response.set('Cache-Control', 'no-store').type('html').send(`<!doctype html>
<html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>네이버 송장 등록 확인 실습</title>
<main>
  <h1>네이버 송장 등록 확인 실습</h1>
  <p>${date} 작업에 가상 주문 ${precheckCases.length}건이 출고 등록되어 있습니다.</p>
  <ol>
    <li><a href="/invoice-precheck/logen-printed.xlsx">가상 로젠 출력완료 엑셀 받기</a></li>
    <li><a href="/invoices.html?date=${date}">송장 처리</a>에서 로젠 파일을 올리고 <strong>파일 매칭하기</strong>를 누릅니다.</li>
    <li><strong>등록 상태 확인</strong>을 누르면 아래 결과가 각 주문 행에 표시됩니다.</li>
    <li><strong>네이버 등록용 엑셀</strong>을 내려받아 ‘가상 미등록’ 주문만 들어 있는지 확인합니다.</li>
  </ol>
  <ul>${precheckCases.map(({ label, order }) => `<li>${order.recipient} · ${order.productOrderId}</li>`).join('')}</ul>
  <p>두 파일 방식은 로젠 파일과 <a href="/invoice-precheck/naver-target.xlsx">가상 네이버 발송 대상 엑셀</a>을 함께 올리면 됩니다.</p>
  <p><a href="/shipping-board.html?date=${date}">출고 보드</a></p>
</main></html>`));
  app.get('/invoice-precheck/:file', (request, response) => {
    const file = precheckFiles.get(request.params.file);
    if (!file) return response.sendStatus(404);
    sendWorkbook(response, file.name, file.bytes);
  });
}

app.get('/testbed', (_request, response) => response.set('Cache-Control', 'no-store').type('html').send(`<!doctype html>
<html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>system0 가상 업무 실습</title>
<main>
  <h1>system0 가상 업무 실습</h1>
  <p>작업일 ${date} · 실행할 때마다 새 가상 주문 DB를 만듭니다.</p>
  <h2>출고 이월 확인</h2>
  <p>${previousDate}에 등록한 20상자 중 18상자는 출고 완료 상태입니다. 나머지 2상자에는 송장이 연결되어 있어 주문 관리의 출고 확인 대기에 표시됩니다.</p>
  <ol>
    <li><a href="/shipping-board.html?date=${date}">오늘 출고보드</a>에서 신규 작업 1상자와 출고 확인 대기 2상자를 확인합니다.</li>
    <li><a href="/?dispatch=pending#intake-results">주문 수집 및 관리의 출고 확인 대기</a>에서 가상 네이버 이월의 등록 상태를 조회하거나, 가상 쿠팡 이월의 실제 출고를 수동 확인합니다. 쿠팡 완료를 되돌리려면 전날 출고 상자를 조회합니다.</li>
    <li><a href="/shipping-board.html?date=${previousDate}">전날 출고보드</a>에서 완료한 상자와 원래 작업을 확인합니다.</li>
  </ol>
  <h2>주문 수집부터 송장 매칭까지</h2>
  <ol>
    <li><a href="/">주문 수집 및 관리</a>에서 가상 합포장 두 품목을 한 상자에 담고, 가상 분리배송 2개는 1개씩 두 상자에 담습니다. 분리 상자 한 개의 배송지를 바꿔 봅니다.</li>
    <li>가상 수동취소를 취소했다가 되돌리고, 상세주소 없이 기본 주소만으로 출고합니다. 주문을 두 차례 출고 등록합니다. 가상 네이버취소 주문도 출고에 포함시키면 이후 취소 상태 확인에서 빠집니다.</li>
    <li><a href="/shipping-board.html">출고 보드</a>에서 작업별 로젠 업로드 엑셀을 비교합니다. 합포장된 라운지 상자는 4,500원, 일반 상자는 3,800원입니다.</li>
    <li>출고 등록 후 아래 두 가상 파일을 받아 <a href="/invoices.html">송장 처리</a>에 올립니다. 가상 재출력 두 행과 가상 재출력 번호만이 모두 있으면 원송장과 새 송장 근거를 비교할 수 있습니다.</li>
    <li>송장 결과에서 등록 상태 확인을 누르면 가상 등록불일치 주문에서 서로 다른 송장번호가 표시됩니다. 이미 출고한 주문으로 직접 교환을 접수해 회수 확인과 교환 정산도 실습할 수 있습니다.</li>
  </ol>
  <ul>
    <li><a href="/testbed/naver-order.xlsx">중복 수집용 가상 네이버 주문 엑셀</a></li>
    <li><a href="/testbed/coupang-order.xlsx">중복 수집용 가상 쿠팡 주문 엑셀</a></li>
    <li><a href="/testbed/naver-target.xlsx">현재 출고의 가상 네이버 발송 대상 엑셀</a></li>
    <li><a href="/testbed/logen-printed.xlsx">현재 출고의 가상 로젠 출력완료 엑셀</a></li>
  </ul>
</main></html>`));

app.get('/testbed/naver-order.xlsx', (_request, response) => sendWorkbook(response, '가상 네이버 주문.xlsx', collectionFile));
app.get('/testbed/coupang-order.xlsx', (_request, response) => sendWorkbook(response, '가상 쿠팡 주문.xlsx', coupangFile));
app.get('/testbed/naver-target.xlsx', (_request, response) => {
  const readyIds = new Set(shippingBoard(db, date).registered.boxes.filter(box => box.dispatchState === 'ready')
    .flatMap(box => box.items.filter(item => item.provider === 'naver' && !item.directExchange).map(item => item.productOrderId)));
  const { orders: managed } = getOrderManagement(db, { workDate: date, provider: 'naver' });
  const rows = managed.filter(item => readyIds.has(item.productOrderId) && knownOrders.has(item.productOrderId))
    .map(item => naverRow(knownOrders.get(item.productOrderId), item.shipping, item.registeredQuantity));
  if (!rows.length) return response.status(409).type('text').send('먼저 주문 수집 및 관리에서 가상 네이버 주문을 출고 등록해 주세요.');
  sendWorkbook(response, '가상 네이버 발송 대상.xlsx', workbook([naverHeaders, ...rows]));
});

app.get('/testbed/logen-printed.xlsx', (_request, response) => {
  let exported;
  try { exported = logenExport(db, date); }
  catch (error) { return response.status(error.status ?? 400).type('text').send(error.message); }
  const book = XLSX.read(exported.buffer, { type: 'buffer' });
  const [headers, ...rows] = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1, raw: true });
  const index = Object.fromEntries(headers.map((name, position) => [name, position]));
  const labels = rows.flatMap((row, offset) => {
    const recipient = row[index.송화주];
    const number = String(45681000001 + offset);
    const original = String(45680000001 + offset);
    const fields = [row[index.주문번호], 1];
    const delivery = [recipient, row[index.전화번호], row[index.주소]];
    const first = [original, ...fields, '', 1, '09:00:00', ...delivery];
    const reprint = [number, ...fields, original, 2, '11:00:00', ...delivery];
    if (recipient === reprintA.recipient) return [first, reprint];
    if (recipient === reprintB.recipient) return [reprint];
    return [[number, ...fields, '', 1, '09:00:00', ...delivery]];
  });
  sendWorkbook(response, '가상 로젠 출력완료.xlsx', workbook([
    logenHeaders, ...labels,
  ]));
});

const asJson = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
async function seed(route, options) {
  const response = await fetch(baseUrl + route, options);
  const result = await response.json();
  if (!response.ok || result.namingError) throw new Error(result.error || result.namingError);
  return result;
}

async function registerOrders(productOrderIds, extraItems = []) {
  const packing = await seed('/api/order-intake/packing');
  const items = packing.orders.filter(order => productOrderIds.includes(order.productOrderId)).map(order => order.id);
  if (items.length !== productOrderIds.length) throw new Error('출고 실습 대상 주문을 확인할 수 없습니다.');
  return seed('/api/order-intake/dispatch', asJson({ expectedVersion: packing.version, boxIds: [], orderItemIds: [...items, ...extraItems] }));
}

async function prepareInvoicePrecheck() {
  await seed('/api/order-intake/collect', asJson({ workDate: date }));
  await registerOrders(precheckCases.map(({ order }) => order.productOrderId));
  const book = XLSX.read(logenExport(db, date).buffer, { type: 'buffer' });
  const exported = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { raw: true });
  if (exported.length !== precheckCases.length) throw new Error('실습 출고 상자 수가 가상 주문과 다릅니다.');
  const labels = precheckCases.map(({ label, status, claimStatus, order }, index) => {
    const row = exported.find(row => row.송화주 === order.recipient);
    if (!row) throw new Error('실습 출고 상자를 찾을 수 없습니다. ' + label);
    const number = String(45691000001 + index);
    const trackingNumber = status === 'DELIVERING' || status === 'RETURNED' ? label === '다른 송장 등록' ? '45691999999' : number : '';
    precheckResults.set(order.productOrderId, { ...order, status, claimStatus,
      claimType: claimStatus.split('_')[0], remainQuantity: ['CANCELED', 'RETURNED'].includes(status) ? 0 : 1,
      deliveryCompanyCode: trackingNumber ? 'KGB' : '', trackingNumber });
    return [number, row.주문번호, 1, '', 1, '10:00:00', row.송화주, row.전화번호, row.주소];
  });
  precheckFiles.set('logen-printed.xlsx', { name: '가상 송장확인 로젠 출력완료.xlsx', bytes: workbook([logenHeaders, ...labels]) });
  precheckFiles.set('naver-target.xlsx', { name: '가상 송장확인 네이버 발송 대상.xlsx', bytes: workbook([naverHeaders, ...precheckCases.map(({ order }) =>
    naverRow(order, { recipient: order.recipient, phone: order.phone, baseAddress: order.address, detailedAddress: order.detailAddress, postalCode: '01234' }, 1))]) });
}

async function prepareCarryover() {
  mock.timers.enable({ apis: ['Date'], now: new Date(previousDate + 'T02:00:00.000Z') });
  collectingPrevious = true;
  try {
    await seed('/api/order-intake/collect', asJson({ workDate: previousDate }));
    const previousCoupang = workbook([
      ['주문번호', '묶음배송번호', '옵션ID', '등록상품명', '구매수(수량)', '수취인이름', '수취인주소', '우편번호', '수취인전화번호', '운송장번호', '출고일(발송일)'],
      [previousDate.replaceAll('-', '') + '80000001', '200001', '200002', pillow, 1, '가상 쿠팡 이월', '서울시 가상구 가상로 41 101호', '01234', '010-0000-0041', '', ''],
    ]);
    const form = new FormData();
    form.append('file', new Blob([previousCoupang]), '가상 쿠팡 이월.xlsx');
    form.append('workDate', previousDate);
    await seed('/api/order-intake/coupang', { method: 'POST', body: form });
    const { orders: packedOrders } = await seed('/api/order-intake/packing');
    const coupang = packedOrders.find(order => order.provider === 'coupang');
    await registerOrders(previousOrders.map(order => order.productOrderId), [coupang.id]);
    const { buffer } = logenExport(db, previousDate);
    const book = XLSX.read(buffer, { type: 'buffer' });
    const exported = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { raw: true });
    const issued = exported.map((row, index) => {
      const trackingNumber = String(45682000001 + index);
      const order = previousOrders.find(order => order.recipient === row.송화주);
      if (order && order !== previousOrders.at(-1)) registeredTracking.set(order.productOrderId, trackingNumber);
      return [trackingNumber, row.주문번호, 1, '', 1, '11:15:00', row.송화주, row.전화번호, row.주소];
    });
    const uploaded = new FormData();
    uploaded.append('naverFiles', new Blob([workbook([naverHeaders, ...previousOrders.map(order => naverRow(order, {
      recipient: order.recipient, phone: order.phone, baseAddress: order.address, detailedAddress: order.detailAddress, postalCode: '01234',
    }, 1))])]), '전날 가상 네이버 발송 대상.xlsx');
    uploaded.append('courierFiles', new Blob([workbook([
      ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'], ...issued,
    ])]), '전날 가상 로젠 출력완료.xlsx');
    uploaded.append('sourceDate', previousDate);
    uploaded.append('deliveryCompanyCode', 'KGB');
    const matched = await seed('/api/invoices/import', { method: 'POST', body: uploaded });
    const checked = await seed(`/api/invoices/${matched.run.id}/check`, asJson({}));
    if (checked.items.filter(item => item.registrationState === 'complete').length !== 18
      || shippingBoard(db, previousDate).fulfillment.completedBoxCount !== 18) throw new Error('전날 가상 출고 완료 18상자를 확인할 수 없습니다.');
  } finally {
    collectingPrevious = false;
    mock.timers.reset();
  }
}

const server = app.listen(port, '127.0.0.1');
try {
  await once(server, 'listening');
  if (invoicePrecheck) await prepareInvoicePrecheck();
  else {
    await prepareCarryover();
    await seed('/api/order-intake/collect', asJson({ workDate: date }));
    await registerOrders([orders.at(-1).productOrderId]);
    const form = new FormData();
    form.append('file', new Blob([coupangFile]), '가상 쿠팡 주문.xlsx');
    form.append('workDate', date);
    await seed('/api/order-intake/coupang', { method: 'POST', body: form });
    await seed('/api/order-intake/manual', asJson({ requestId: randomUUID(), workDate: date, shipping: makeShipping('가상 수동 주문', 9),
      product: { name: '가상 쿠션과 손수건 세트', quantity: 1 }, paymentAmount: 15000 }));
    app.locals.startNaverDispatchSchedule();
  }
  console.log('system0 가상 업무 실습: ' + baseUrl + (invoicePrecheck ? '/invoice-precheck' : '/testbed'));
  console.log('주문 수집 및 관리: ' + baseUrl + '/');
  console.log('가상 주문 DB: ' + databasePath);
} catch (error) {
  server.close();
  db.close();
  throw error;
}
