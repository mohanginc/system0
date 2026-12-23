// node scripts/partial-cancel-practice.mjs 4188
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mock } from 'node:test';
import express from 'express';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { destination, json, multipart, naverOrder, workbook } from '../test/fixtures/dispatch-carryover.mjs';
import { createApp } from '../test/fixtures/business-app.mjs';

const port = Number(process.argv[2] || 4188);
const origin = 'http://127.0.0.1:' + port;
const output = new URL('../outputs/partial-cancel/', import.meta.url);
const intake = '/api/order-intake';
const headers = ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'];
const client = { responses: { async create(request) {
  if (request.text?.format.name !== 'product_names') throw new Error('실습에서는 상품명 정리만 지원합니다.');
  const items = JSON.parse(request.input).map(({ id, originalName }) => ({ id, cleanedName: originalName, needsAttention: false, note: '' }));
  return { output_text: JSON.stringify({ items }) };
} } };

function example(date, serial, name, product) {
  const tracking = String(45693301000 + serial);
  const address = { ...destination, name, tel1: '010-0000-418' + serial, detailedAddress: serial + '01호' };
  const orderId = naverOrder(serial, { date }).orderId;
  const orders = ['A ' + product, 'B 방수커버'].map((productName, index) => {
    const row = naverOrder(serial * 10 + index, { date, productName, orderId });
    row.sourcePayload.content.productOrder.shippingAddress = address;
    return { ...row, recipient: name, phone: address.tel1, address: address.baseAddress, detailAddress: address.detailedAddress };
  });
  return { date, tracking, orders, address };
}

async function setup() {
  const date = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  const previous = new Date(Date.parse(date) - 86400000).toISOString().slice(0, 10);
  const held = example(previous, 1, '가상 바로확인', '수유쿠션');
  const upload = example(date, 2, '가상 직접업로드', '아기베개');
  const orders = [], answers = new Map();
  const naver = {
    listNewOrders: async () => ({ orders }),
    queryProductOrders: async ids => ids.map(id => answers.get(id)).filter(Boolean),
  };
  const app = createApp({ databasePath: ':memory:', naver, client, model: 'practice', apiKey: '', discordConfig: null,
    publicOrigin: '', dispatchAddressClient: null, resolveWebActor: () => ({ provider: 'local', id: 'practice', staffId: 'practice' }) });
  const seed = app.listen(0, '127.0.0.1');
  await once(seed, 'listening');
  async function api(route, init) {
    const response = await fetch('http://127.0.0.1:' + seed.address().port + route, init);
    const data = await response.json();
    if (!response.ok || data.namingError) throw new Error(data.error || data.namingError || route);
    return data;
  }
  async function register(sample) {
    const { date, tracking, address } = sample;
    orders.push(...sample.orders);
    await api(intake + '/collect', json('POST', { workDate: date }));
    const packing = await api(intake + '/packing');
    const items = sample.orders.map(order => ({
      orderItemId: packing.orders.find(row => row.productOrderId === order.productOrderId).id, quantity: 1,
    }));
    const packed = await api(intake + '/packing', json('PATCH', { expectedVersion: packing.version, removeBoxIds: [], boxes: [{ items }] }));
    const { dispatchBoxes: [box] } = await api(intake + '/dispatch', json('POST', {
      expectedVersion: packed.version, boxIds: packed.boxes.map(box => box.id), orderItemIds: [],
    }));
    const [a, b] = sample.orders;
    answers.set(a.productOrderId, { ...a, status: 'DELIVERING', remainQuantity: 1, deliveryCompanyCode: 'KGB', trackingNumber: tracking });
    answers.set(b.productOrderId, { ...b, status: 'CANCELED', claimStatus: 'CANCEL_DONE', quantity: 0, remainQuantity: 0,
      deliveryCompanyCode: '', trackingNumber: '' });
    return workbook('가상_로젠_합배송_일부취소_' + date + '.xlsx', [headers,
      [tracking, dispatchReference(date, box.id), 1, '', 1, '10:00:00', address.name, address.tel1,
        address.baseAddress + ' ' + address.detailedAddress]]);
  }
  try {
    mock.timers.enable({ apis: ['Date'], now: new Date(previous + 'T01:00:00Z') });
    try {
      const readyFile = await register(held);
      const { run } = await api('/api/invoices/import', multipart({ sourceDate: previous, deliveryCompanyCode: 'KGB' }, [['courierFiles', readyFile]]));
      await api('/api/invoices/' + run.id + '/check', json('POST', {}));
    } finally { mock.timers.reset(); }
    const file = await register(upload);
    const { fulfillment } = await api('/api/shipping/board?date=' + date);
    if (fulfillment.boxCount !== 1 || fulfillment.heldBoxCount !== 1) throw new Error('가상 출고와 이월 보류 수량을 확인하세요.');
    mkdirSync(output, { recursive: true });
    writeFileSync(new URL(file.name, output), file.buffer);
    return { app, file, date, held, upload };
  } catch (error) {
    app.locals.db.close();
    throw error;
  } finally { seed.close(); seed.closeAllConnections(); }
}

let session = await setup(), resetting = false;
const web = express();
web.use((req, res, next) => {
  if (req.get('host') !== '127.0.0.1:' + port) return res.sendStatus(403);
  if (resetting) return res.status(503).send('실습을 다시 준비하고 있습니다.');
  res.set('Cache-Control', 'no-store');
  next();
});
web.post('/practice/reset', async (req, res) => {
  if (req.get('origin') !== origin) return res.sendStatus(403);
  resetting = true;
  try {
    const previous = session;
    session = await setup();
    previous.app.locals.db.close();
    res.redirect(303, '/practice');
  } finally { resetting = false; }
});
web.get('/practice/logen.xlsx', (req, res) => res.attachment(session.file.name).send(session.file.buffer));
web.get('/practice', (req, res) => {
  const { date, held, upload } = session;
  const board = '/shipping-board.html?date=' + date;
  res.type('html').send(`<!doctype html>
<html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>합배송 일부 취소 실습 · system0</title>
<style>
body{font:15px/1.65 system-ui,sans-serif;color:#0C1534;margin:36px auto;max-width:720px;padding:0 20px;word-break:keep-all}
h1{font-size:23px}h2{font-size:18px;margin-top:0}section{padding:18px 0;border-top:1px solid #ddd}
p{margin:8px 0}small{color:#545a72}a{color:#0C1534;text-decoration-color:#E84D85;text-underline-offset:4px;font-weight:600}
button,.download{display:inline-flex;align-items:center;box-sizing:border-box;font:inherit;height:40px;padding:0 16px;border:1px solid #92928f;background:white;color:#0C1534;border-radius:20px;cursor:pointer}
.download{background:#0C1534;border-color:#0C1534;color:white;text-decoration:none}
</style><main>
<small>system0 · 가상 네이버 주문 · ${date}</small>
<h1>합배송 일부 취소 실습</h1>
<section><h2>1. 로젠 파일부터 시작하기</h2>
<p>${upload.address.name} · 송장 ${upload.tracking}</p>
<a class="download" href="/practice/logen.xlsx" download>가상 로젠 출력완료 엑셀 받기</a>
<ol><li><a href="/invoices.html?date=${date}">송장 처리</a>에서 받은 파일만 선택하고 <b>파일 매칭하기</b>를 누릅니다.</li>
<li><b>등록 상태 확인</b>을 누르면 A 아기베개는 등록 완료, B 방수커버는 취소 완료로 표시됩니다.</li>
<li><a href="${board}">출고보드</a>에서 아기베개 합배송 카드를 펼쳐 <b>출고 완료</b>를 누릅니다.</li></ol></section>
<section><h2>2. 보류된 이월 상자로 바로 확인하기</h2>
<p>${held.address.name} · 송장 ${held.tracking}</p>
<p><a href="${board}">출고보드</a>에서 어제 등록한 수유쿠션 합배송 카드를 펼쳐 <b>출고 완료</b>를 누릅니다. 완료한 이월 상자는 오늘 목록에서 빠집니다.</p>
</section><section><h2>주문별 이력</h2>
<p><a href="/?orderNumber=${upload.orders[0].orderId}">아기베개 주문</a> 또는 <a href="/?orderNumber=${held.orders[0].orderId}">수유쿠션 주문</a>의 상태를 눌러 A의 출고 완료와 B의 취소 유지를 확인하세요.</p>
</section><form method="post" action="/practice/reset"><button>가상 주문 처음부터 다시 시작</button></form>
</main></html>`);
});
web.use((req, res) => session.app(req, res));
web.listen(port, '127.0.0.1', () => console.log(origin + '/practice'));
