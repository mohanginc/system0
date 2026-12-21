import assert from 'node:assert/strict';
import test from 'node:test';
import * as XLSX from 'xlsx';
import officeCrypto from 'officecrypto-tool';
import { createApp } from './fixtures/business-app.mjs';
import { listWorkAuditByRequest } from '../lib/work-audit.mjs';

const date = '2026-12-02';
const filename = '스마트스토어_전체주문발주발송관리_20261202_0930.xlsx';
const fields = ['상품주문번호', '주문번호', '수취인명', '주문상태', '주문세부상태', '상품명', '옵션정보',
  '수량', '통합배송지', '수취인연락처1', '우편번호', '배송메세지', '결제일', '송장번호', '발송일', '발송처리일',
  '상품가격', '옵션가격', '최종 상품별 총 주문금액', '정산예정금액'];
const orderId = index => '202612020010000' + index;
const productId = index => '202612020020000' + index;

function row(index, overrides = {}) {
  const values = {
    상품주문번호: productId(index), 주문번호: orderId(index), 수취인명: '모의 파일 수취인 ' + index,
    주문상태: '발송대기', 주문세부상태: '발주확인', 상품명: '모의 상품 ' + index, 옵션정보: '모의 옵션',
    수량: 2, 통합배송지: '서울특별시 가상구 가상로 22 201호', 수취인연락처1: '0500-0000-0099',
    우편번호: '01234', 배송메세지: '문 앞 모의 배송', 결제일: '2026-12-02 09:31:00', 발송일: '2026-12-03',
    상품가격: 20000, 옵션가격: 1000, '최종 상품별 총 주문금액': 40000, 정산예정금액: 37500,
    ...overrides,
  };
  return fields.map(field => values[field] ?? '');
}

function workbook(rows, headings = fields, bookType = 'xlsx') {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['네이버 주문 내역'], headings, ...rows]), '발주발송관리');
  return XLSX.write(book, { type: 'buffer', bookType });
}

function form(buffer, password, name = filename) {
  const data = new FormData();
  data.append('file', new Blob([buffer]), name);
  data.append('workDate', date);
  if (password !== undefined) data.append('naverPassword', password);
  return { method: 'POST', body: data };
}

const json = (method, value) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });

async function boot(t, naver) {
  const client = { responses: { create: async request => ({
    output_text: JSON.stringify({ items: JSON.parse(request.input).map(({ id, originalName }) => ({
      id, cleanedName: originalName, needsAttention: false, note: '',
    })) }),
  }) } };
  const app = createApp({ databasePath: ':memory:', client, naver, discordConfig: null, publicOrigin: '' });
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    app.locals.db.close();
  });
  const request = async (route, options, status = 200) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + route, options);
    assert.equal(response.status, status, route);
    return response;
  };
  return { db: app.locals.db, request };
}

test('네이버 주문 파일은 API 수집과 중복 없이 저장되고 출고 등록과 로젠 엑셀에 연결된다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T02:00:00.000Z') });
  const range = { from: '2026-11-25T02:00:00.000Z', to: date + 'T02:00:00.000Z' };
  const existing = { productOrderId: productId(1), orderId: orderId(1), store: 'naver-store-1',
    productName: 'API로 모은 상품', quantity: 1, status: 'PAYED', placeOrderStatus: 'NOT_YET' };
  let queried = [], details = [];
  const naver = {
    listNewOrders: async () => ({ ...range, orders: [existing] }),
    queryProductOrders: async ids => { queried = ids; return details; },
  };
  const { db, request } = await boot(t, naver);
  const intake = '/api/order-intake', upload = intake + '/naver-file';
  await request(intake + '/collect', json('POST', { workDate: '2026-12-01' }));

  const file = workbook([row(1), row(2), row(3, { 송장번호: '45663541003' }), row(4, { 주문상태: '취소완료' })]);
  const imported = await request(upload, form(file)).then(result => result.json());
  assert.equal(imported.collection.added, 3);
  assert.equal(imported.collection.unchanged, 1);
  assert.equal(imported.collection.held, 1);
  assert.equal(imported.collection.closed, 1);
  assert.equal(imported.from, range.from);
  assert.equal(imported.to, range.to);
  assert.ok(!JSON.stringify(imported).includes('모의 파일 수취인'));

  const list = () => request(intake + '?view=management&workDate=' + date).then(result => result.json());
  const before = await list();
  const added = before.orders.find(order => order.productOrderId === productId(2));
  assert.equal(added.collectionMethod, 'file');
  assert.equal(added.workDate, date);
  assert.equal(added.state, 'pending', '발송일이 적힌 발주확인 주문도 출고 대기입니다.');
  assert.equal(added.shipping.recipient, '모의 파일 수취인 2');
  assert.equal(added.shipping.phone, '0500-0000-0099');
  assert.equal(added.shipping.memo, '문 앞 모의 배송');
  assert.equal(added.financial.paymentAmount, 40000);
  assert.equal(added.financial.expectedSettlementAmount, 37500);
  assert.equal(before.orders.find(order => order.productOrderId === productId(3)).state, 'hold');
  assert.equal(before.orders.find(order => order.productOrderId === productId(4)).state, 'closed');
  assert.ok(before.orders.every(order => order.productOrderId !== productId(1)));
  assert.equal(db.prepare('SELECT product_name FROM order_intake_items WHERE product_order_id = ?').get(productId(1)).product_name, existing.productName);

  const repeat = await request(upload, form(file, undefined, '이름을 바꾼 주문.xlsx')).then(result => result.json());
  assert.equal(repeat.collection.added, 0);
  assert.equal(repeat.collection.unchanged, 4);
  assert.equal(db.prepare('SELECT count(*) AS n FROM order_intake_snapshots').get().n, 4);

  await request(intake + '/collect', json('POST', { workDate: date }));
  assert.ok(queried.includes(productId(2)));
  assert.equal((await list()).orders.find(order => order.id === added.id).state, 'pending');

  const packing = await request(intake + '/packing').then(result => result.json());
  assert.ok(packing.orders.find(order => order.id === added.id).destinationReady);
  const sent = await request(intake + '/dispatch', json('POST', {
    expectedVersion: packing.version, boxIds: [], orderItemIds: [added.id],
  })).then(result => result.json());
  const exportFile = await request('/api/shipping/logen-export?date=' + sent.date);
  const book = XLSX.read(Buffer.from(await exportFile.arrayBuffer()), { type: 'buffer' });
  const [, exported] = XLSX.utils.sheet_to_json(book.Sheets.rus00, { header: 1, raw: true });
  assert.equal(exported[0], '모의 파일 수취인 2');
  assert.equal(exported[2], '0500-0000-0099');
  assert.equal(exported[3], '서울특별시 가상구 가상로 22 201호');
  assert.equal(exported[6], '문 앞 모의 배송');
  assert.equal(exported[15], orderId(2));

  details = [{ ...existing, productOrderId: productId(2), orderId: orderId(2), productName: added.productName,
    quantity: 2, placeOrderStatus: 'OK' }];
  await request(intake + '/collect', json('POST', { workDate: date }));
  const refreshed = (await list()).orders.find(order => order.id === added.id);
  assert.equal(refreshed.store, 'naver-store-1');
  assert.equal(refreshed.collectionMethod, 'file');
  assert.equal(refreshed.state, 'pending');
  details = [{ ...details[0], status: 'CANCELED' }];
  await request(intake + '/collect', json('POST', { workDate: date }));
  assert.equal((await list()).orders.find(order => order.id === added.id).state, 'closed');
});

test('암호·서식·중복 행 오류는 주문을 저장하지 않고 보호 엑셀과 구형 xls를 올릴 수 있다', async t => {
  const { db, request } = await boot(t, {});
  const upload = '/api/order-intake/naver-file', password = 'synthetic-file-password';
  const encrypted = await officeCrypto.encrypt(workbook([row(1)]), { password });
  const count = () => db.prepare('SELECT count(*) AS n FROM order_intake_items').get().n;
  for (const [input, code] of [[undefined, 'naver_order_password_required'], ['incorrect', 'naver_order_password_invalid']]) {
    const rejected = await request(upload, form(encrypted, input), 400);
    assert.equal((await rejected.json()).code, code);
    const [logged] = listWorkAuditByRequest(db, rejected.headers.get('x-request-id'));
    assert.equal(logged.reasonCode, code);
    assert.doesNotMatch(JSON.stringify(logged), /synthetic-file-password|incorrect/);
    assert.equal(count(), 0);
  }
  const trackingFile = workbook([[productId(1), '45612345678']], ['상품주문번호', '송장번호']);
  await request(upload, form(trackingFile), 400);
  await request(upload, form(workbook([row(1), row(2), row(1)])), 400);
  assert.equal(count(), 0);
  await request(upload, form(encrypted, password));
  await request(upload, form(workbook([row(2)], fields, 'biff8'), undefined, '네이버 주문.xls'));
  assert.equal(count(), 2);
});
