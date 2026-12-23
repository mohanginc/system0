import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import officeCrypto from 'officecrypto-tool';
import { importFiles } from '../lib/excel.mjs';
import { createDiscordHandler } from '../lib/discord-bot.mjs';
import { dispatchReference } from '../lib/dispatch-reference.mjs';
import { collectOrderIntake, importCoupangOrders } from '../lib/order-intake.mjs';
import { getOrderPacking, registerOrderDispatch, reviseOrderPacking } from '../lib/order-packing.mjs';
import { checkDispatchCancellations } from '../lib/dispatch-cancellations.mjs';
import { shippingDayRange } from '../lib/shipping.mjs';
import { encryptedTestDatabase } from './fixtures/encrypted-test-db.mjs';
import { createApp } from '../server.mjs';
import { setupCode, staffRequest } from './fixtures/staff-request.mjs';

const recipient = '가상 수취인', phone = '010-0000-0012';
const baseAddress = '서울 강남구 가상로 100', detailedAddress = '101호';
const address = baseAddress + ' ' + detailedAddress;
const shippingAddress = { name: recipient, tel1: phone, baseAddress, detailedAddress, zipCode: '01234' };
const orderId = '2026112712345000', legacyOrderId = '2026112712346000';
const legacyRef = '202611271230000001', legacyTracking = '45670000004', coupangTracking = '45670000003';

function file(name, rows) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), '주문');
  return { originalname: name, buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) };
}

function workbookRows(bytes) {
  const book = XLSX.read(bytes, { type: 'buffer' });
  return XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1, raw: true });
}

async function responseBytes(response, status) {
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, status, response.ok ? undefined : bytes.toString('utf8'));
  return bytes;
}

const order = (suffix, productName, parent = orderId) => ({
  productOrderId: '202611271234500' + suffix, orderId: parent, status: 'PAYED', placeOrderStatus: 'NOT_YET',
  quantity: 1, productName,
  sourcePayload: { content: { order: { orderId: parent }, productOrder: { shippingAddress } } },
});

function pendingNaverOrders(products) {
  return async ids => products.filter(item => ids.includes(item.productOrderId)).map(item => ({
    productOrderId: item.productOrderId, orderId: item.orderId, recipient, phone,
    address: baseAddress, detailAddress: item.sourcePayload?.content?.productOrder?.shippingAddress?.detailedAddress ?? '',
    status: 'PAYED', remainQuantity: item.quantity, deliveryCompanyCode: '', trackingNumber: '',
  }));
}

async function checkNaver(request, route) {
  return JSON.parse(await responseBytes(await request(route + '/check', { method: 'POST' }), 200));
}

function naverWorkbook(products) {
  return file('네이버 발송대기.xlsx', [
    ['상품주문번호', '주문번호', '상품명', '수량', '수취인명', '수취인연락처1', '통합배송지', '주문상태'],
    ...products.map(item => {
      const shipping = item.sourcePayload?.content?.productOrder?.shippingAddress || shippingAddress;
      const fullAddress = [shipping.baseAddress, shipping.detailedAddress].filter(Boolean).join(' ');
      return [item.productOrderId, item.orderId, item.productName, item.quantity, recipient, phone, fullAddress, 'PAYED'];
    }),
  ]);
}

function courierWorkbook(issued) {
  return file('로젠 출력완료.xlsx', [
    ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'],
    ...issued.map(([tracking, reference, name = recipient, labelPhone = phone, labelAddress = address]) =>
      [tracking, reference, 1, '', 1, '16:00:00', name, labelPhone, labelAddress]),
  ]);
}

function appendFile(form, field, { originalname, buffer }) {
  form.append(field, new Blob([buffer]), originalname);
}

async function uploadFiles(request, date, naverFile, courierFile, naverPassword = '') {
  const body = new FormData();
  if (naverFile) appendFile(body, 'naverFiles', naverFile);
  appendFile(body, 'courierFiles', courierFile);
  body.append('sourceDate', date);
  body.append('deliveryCompanyCode', 'KGB');
  if (naverPassword) body.append('naverPassword', naverPassword);
  return JSON.parse(await responseBytes(await request('/api/invoices/import', { method: 'POST', body }), 201));
}

test('로젠 단독 매칭은 확인된 네이버 미등록만 새 엑셀에 담고 조회 실패에도 보관본을 보존한다', async t => {
  const firstDay = '2026-12-03', nextDay = '2026-12-04', sourceDate = '2026-12-05';
  const timeOn = day => Date.parse(day + 'T02:00:00.000Z');
  t.mock.timers.enable({ apis: ['Date'], now: timeOn(firstDay) });
  const products = Array.from({ length: 10 }, (_, index) => order(index + 1, '가상 이월 상품 ' + (index + 1), String(2026120300001000 + index)));
  const issued = [], queried = [];
  let incoming = [], explicitLookup = false, failLookup = false;
  const naver = { listNewOrders: async () => ({ orders: incoming }), async queryProductOrders(ids, options) {
    queried.push({ ids, options });
    if (failLookup) throw new Error('가상 네이버 조회 실패');
    return products.flatMap((product, index) => !ids.includes(product.productOrderId) || explicitLookup && index === 3 ? [] : [{
      productOrderId: product.productOrderId, orderId: product.orderId, recipient, phone, address: baseAddress, detailAddress: detailedAddress,
      status: explicitLookup ? ['PAYED', 'DELIVERING', 'CANCELED', '', 'PAYED', 'DELIVERING', 'DELIVERING', 'RETURNED', 'DELIVERING', 'PAYED'][index] : 'PAYED',
      remainQuantity: explicitLookup && index === 2 ? 0 : 1,
      deliveryCompanyCode: explicitLookup ? ({ 1: 'KGB', 5: 'KGB', 6: 'CJGLS' }[index] || '') : '',
      trackingNumber: explicitLookup ? ({ 1: issued[1][0], 5: '45687500998', 6: issued[6][0] }[index] || '') : '',
      ...(explicitLookup && index === 8 ? { claimType: 'RETURN', claimStatus: 'RETURN_REQUEST', address: '', recipient: '' } : {}),
      ...(explicitLookup && index === 9 ? { claimType: 'CANCEL', claimStatus: 'CANCEL_REQUEST' } : {}),
    }]);
  } };
  const { request } = await boot(t, naver);
  const json = (method, value) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  const read = async (path, options, status = 200) => JSON.parse(await responseBytes(await request(path, options), status));
  for (const [workDate, items] of [[firstDay, products.slice(0, 4)], [nextDay, products.slice(4)]]) {
    t.mock.timers.setTime(timeOn(workDate));
    incoming = items;
    await read('/api/order-intake/collect', json('POST', { workDate }));
    const packing = await read('/api/order-intake/packing');
    const itemIds = items.map(product => packing.orders.find(item => item.productOrderId === product.productOrderId).id);
    const dispatch = await read('/api/order-intake/dispatch', json('POST', { expectedVersion: packing.version, boxIds: [], orderItemIds: itemIds }));
    for (const box of dispatch.dispatchBoxes) issued.push([String(45687500001 + issued.length), dispatchReference(workDate, box.id)]);
  }
  t.mock.timers.setTime(timeOn(sourceDate));
  queried.length = 0;
  const courier = courierWorkbook([...issued, ['45687500999', dispatchReference(firstDay, 999)]]);
  const matched = await uploadFiles(request, sourceDate, null, courier);
  assert.equal(matched.run.targetSource, 'collected_orders');
  assert.deepEqual(matched.files.map(({ kind }) => kind), ['courier']);
  assert.deepEqual(matched.items.map(item => item.sourceDate), [...Array(4).fill(firstDay), ...Array(6).fill(nextDay)]);
  assert.ok(matched.items.every(item => item.registrationState === 'unchecked' && !item.statusFresh));
  assert.equal(matched.fileActions.create, false);
  assert.equal(matched.fileActions.pendingCount, 0);
  assert.deepEqual(queried, []);
  assert.equal(matched.unmatchedCouriers.length, 1);
  assert.ok(matched.run.rematchAvailable);

  const url = '/api/invoices/' + matched.run.id;
  const savedOriginal = await read(url + '/rematch', json('POST', {}), 201);
  assert.equal(savedOriginal.run.id, matched.run.id);
  assert.ok(savedOriginal.items.every(item => item.registrationState === 'unchecked'));
  const download = async (view, status = 200, mode = 'export') => responseBytes(await request(url + '/file',
    json('POST', { mode, expectedVersion: view.viewVersion })), status);
  const expectedRows = indexes => indexes.map(index => [products[index].productOrderId, issued[index][0]]);
  const productRows = bytes => workbookRows(Buffer.from(bytes)).slice(1).map(row => [row[0], row[3]]);
  await download(savedOriginal, 400);
  const unchecked = await read(url + '/additional-files', json('POST', { expectedVersion: savedOriginal.viewVersion,
    productOrderIds: [products[3].productOrderId], mode: 'pending' }));
  assert.equal(unchecked.file, null);
  assert.deepEqual(unchecked.included, []);
  const preview = await read(url + '/additional-files', json('POST', { expectedVersion: savedOriginal.viewVersion,
    productOrderIds: null, mode: 'all', validateOnly: true }));
  assert.deepEqual(preview.included.map(item => item.productOrderId), products.map(item => item.productOrderId));
  assert.deepEqual(queried, []);
  const allPending = await read(url + '/check', json('POST', {}));
  assert.ok(allPending.items.every(item => item.registrationPrecheck === 'pending'));
  const firstWorkbook = await download(allPending);
  assert.deepEqual(productRows(firstWorkbook), expectedRows(products.map((_, index) => index)));

  explicitLookup = true;
  const result = await read(url + '/check', json('POST', {}));
  assert.deepEqual(result.items.map(item => item.registrationPrecheck),
    ['pending', 'complete', 'conflict', 'failed', 'pending', 'conflict', 'conflict', 'conflict', 'conflict', 'conflict']);
  assert.ok(result.items[2].registrationProblems.includes('claim'));
  assert.deepEqual([2, 7, 8, 9].map(index => result.items[index].naverRegistration.channelStatus.label),
    ['취소 완료', '반품 완료', '반품 요청', '취소 요청']);
  assert.match(result.items[3].registrationNote, /응답/);
  assert.deepEqual(queried.at(-1), { ids: products.map(item => item.productOrderId), options: { allowMissing: true } });
  assert.equal(result.fileActions.pendingCount, 2);
  await download(allPending, 409);
  const selected = await read(url + '/additional-files', json('POST', { expectedVersion: result.viewVersion,
    productOrderIds: [products[3].productOrderId, products[4].productOrderId], mode: 'pending' }));
  assert.deepEqual(productRows(await responseBytes(await request(url + '/additional-files/' + selected.file.id), 200)), expectedRows([4]));
  const [header, ...rows] = workbookRows(await download(await read(url)));
  assert.deepEqual(header, ['상품주문번호', '배송방법', '택배사', '송장번호']);
  assert.deepEqual(rows.map(row => [row[0], row[3]]), expectedRows([0, 4]));

  failLookup = true;
  await read(url + '/check', json('POST', {}), 400);
  const failed = await read(url);
  assert.match(failed.run.targetStatusError, /조회하지 못했습니다/);
  assert.equal(failed.fileActions.saved, true);
  assert.equal(failed.fileActions.pendingCount, 0);
  await download(failed, 400);
  assert.equal(queried.length, 3);
  assert.deepEqual(await responseBytes(await request(url + '/download'), 200), firstWorkbook);
});

async function boot(t, naver, { client = null, discordConfig = null } = {}) {
  const adminSetupToken = setupCode();
  const storage = process.env.SYSTEM0_TEST_ENCRYPTED === '1' ? encryptedTestDatabase() : { databasePath: ':memory:' };
  const app = createApp({ ...storage, adminSetupToken, publicOrigin: '', naver, apiKey: '', client, discordConfig, model: 'local-mock' });
  const db = app.locals.db;
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close(); storage.dispose?.(); });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const request = await staffRequest(baseUrl, adminSetupToken, discordConfig?.userIds[0]);
  return { db, request, baseUrl, scheduledNaverCheck: app.locals.runNaverDispatchSchedule };
}

test('배송지 확인은 엑셀에 반영하고 네이버 송장 일치는 주소 보류 상자의 이월을 끝낸다', async t => {
  const workDate = '2026-12-06', date = '2026-12-07';
  t.mock.timers.enable({ apis: ['Date'], now: new Date(workDate + 'T07:41:00Z') });
  const products = Array.from({ length: 8 }, (_, index) => order(index + 1, '가상 주소 검토 ' + (index + 1),
    String(2026120602501000 + index)));
  const [normal, web, discord, manual, scheduled, wrongNumber, manualHold, unsafe] = products;
  const tracking = item => String(45675002000 + products.indexOf(item));
  const registered = new Map();
  const naver = {
    listNewOrders: async () => ({ orders: products }),
    queryProductOrders: async ids => products.filter(item => ids.includes(item.productOrderId)).map(item => {
      const number = registered.get(item.productOrderId);
      return { productOrderId: item.productOrderId, orderId: item.orderId, recipient, phone, address: baseAddress,
        detailAddress: detailedAddress, status: number ? 'DELIVERING' : 'PAYED', remainQuantity: 1,
        deliveryCompanyCode: number ? 'KGB' : '', trackingNumber: number || '' };
    }),
  };
  const scope = { guildId: '111111111111111111', channelId: '222222222222222222', userId: '333333333333333333' };
  const config = { secret: 'address-confirmation-test-key', guildId: scope.guildId, channelIds: [scope.channelId],
    userIds: [scope.userId], publicOrigin: 'https://system0.example' };
  let runId;
  const client = { responses: { create: async input => {
    if (input.text?.format?.name === 'invoice_addresses') {
      return { output_text: JSON.stringify({ items: JSON.parse(input.input).map(({ id }) => ({ id, verdict: 'uncertain' })) }) };
    }
    const results = input.input.filter(entry => entry.type === 'function_call_output').map(entry => JSON.parse(entry.output));
    if (results.length === 2) {
      assert.equal(results[1].ok, true);
      return { output: [], output_text: '배송지가 같다는 확인을 저장했습니다.' };
    }
    const name = !results.length ? 'read_invoice' : 'confirm_invoice_address';
    const args = !results.length ? { runId } : { runId, productOrderId: discord.productOrderId,
      key: results[0].issues.find(issue => issue.productOrderIds.includes(discord.productOrderId) && issue.addressConfirmable).key };
    assert.ok(input.tools.some(tool => tool.name === name));
    return { output: [{ type: 'function_call', id: 'fc_' + name, call_id: 'call_' + name, name, arguments: JSON.stringify(args) }] };
  } } };
  const { request, baseUrl, scheduledNaverCheck } = await boot(t, naver, { client, discordConfig: config });
  const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const read = async (url, options, status = 200) => JSON.parse(await responseBytes(await request(url, options), status));
  await read('/api/order-intake/collect', json('POST', { workDate }));
  const packing = await read('/api/order-intake/packing');
  const { dispatchBoxes } = await read('/api/order-intake/dispatch', json('POST', {
    expectedVersion: packing.version, boxIds: [],
    orderItemIds: products.map(item => packing.orders.find(row => row.productOrderId === item.productOrderId).id),
  }));
  const boxFor = item => dispatchBoxes[products.indexOf(item)];
  const courier = courierWorkbook(products.map(item => [tracking(item), dispatchReference(workDate, boxFor(item).id), recipient,
    item === unsafe ? '010-9999-9999' : '010-****-0012',
    item === normal ? address : '서울특별시 강남구 가상길 ** (가상동 ****) ****']));
  t.mock.timers.setTime(Date.parse(date + 'T00:25:00Z'));
  let view = await uploadFiles(request, date, null, courier);
  runId = view.run.id;
  const url = '/api/invoices/' + runId;
  const issueFor = item => view.issues.find(issue => issue.productOrderId === item.productOrderId && issue.kind === 'box_recipient_mismatch');
  const itemFor = item => view.items.find(row => row.productOrderId === item.productOrderId);
  const patch = (body, status) => read(url + '/items', json('PATCH', { ...body, expectedVersion: view.viewVersion }), status);
  const resultRows = bytes => workbookRows(bytes).slice(1).map(row => [row[0], row[3]]);
  view = await read(url + '/check', json('POST', {}));
  assert.equal(view.fileActions.pendingCount, 1);
  const archived = await responseBytes(await request(url + '/file', json('POST', { mode: 'auto', expectedVersion: view.viewVersion })), 200);
  assert.deepEqual(resultRows(archived), [[normal.productOrderId, tracking(normal)]]);

  view = await read(url);
  view = await patch({ issueResolutions: [{ key: issueFor(manual).key }] });
  assert.equal(itemFor(manual).decision, 'hold');
  assert.equal(view.fileActions.pendingCount, 1);
  await patch({ issueResolutions: [{ key: issueFor(unsafe).key, addressConfirmed: true }] }, 400);
  view = await patch({ issueResolutions: [{ key: issueFor(web).key, addressConfirmed: true }] });
  assert.equal(itemFor(web).decision, 'include');
  assert.equal(issueFor(web).addressConfirmed, true);

  const handle = createDiscordHandler({ config: { ...config, baseUrl }, fetcher: (url, options) => {
    assert.equal(new URL(url).origin, baseUrl);
    return fetch(url, options);
  } });
  const reply = await handle({ ...scope, id: '555555555555557701', kind: 'message',
    text: `송장 작업 #${runId}의 상품주문번호 ${discord.productOrderId}은 실제 배송지가 같으니 확인해서 엑셀에 포함해줘` });
  assert.match(reply.content, /배송지.*확인/);
  view = await read(url);
  assert.equal(itemFor(discord).decision, 'include');
  assert.equal(itemFor(discord).registrationPrecheck, 'unchecked');
  assert.equal(itemFor(web).registrationPrecheck, 'unchecked');
  assert.equal(view.fileActions.pendingCount, 1);
  view = await read(url + '/check', json('POST', {}));
  const additional = await read(url + '/additional-files', json('POST', {
    expectedVersion: view.viewVersion, mode: 'pending',
    productOrderIds: [web, discord, manual, scheduled].map(item => item.productOrderId),
  }));
  const bytes = await responseBytes(await request(url + '/additional-files/' + additional.file.id), 200);
  assert.deepEqual(resultRows(bytes), [web, discord].map(item => [item.productOrderId, tracking(item)]));
  assert.deepEqual(additional.skipped.map(item => item.productOrderId), [manual, scheduled].map(item => item.productOrderId));

  view = await patch({ changes: [{ id: itemFor(manualHold).id, decision: 'hold', note: '직원이 별도 사유로 보류' }] });
  const boxes = () => read('/api/dispatch-completion?date=' + workDate).then(result => result.boxes);
  const packingTargets = () => read('/api/shipping/board?date=' + date).then(data => data.fulfillment.boxes);
  assert.ok((await packingTargets()).some(box => box.id === boxFor(manual).id));
  const linkedCarryovers = await packingTargets();
  for (const product of [web, discord]) {
    const pending = linkedCarryovers.find(box => box.id === boxFor(product).id);
    assert.equal(pending?.carriedOver, true);
    assert.equal(pending?.tracking?.number, tracking(product));
  }

  for (const item of [normal, web, discord, manual, manualHold, unsafe]) registered.set(item.productOrderId, tracking(item));
  registered.set(wrongNumber.productOrderId, '45675002999');
  view = await read(url + '/check', json('POST', {}));
  assert.equal(itemFor(manual).registrationState, 'complete');
  assert.equal(itemFor(manual).decision, 'hold');
  assert.equal(view.currentOrders.find(row => row.itemIds.includes(itemFor(manual).id)).state, 'complete');
  const afterManual = await boxes();
  assert.ok(afterManual.find(box => box.id === boxFor(manual).id).completedAt);
  assert.ok(afterManual.find(box => box.id === boxFor(manualHold).id).completedAt == null);
  assert.ok(afterManual.find(box => box.id === boxFor(unsafe).id).completedAt == null);
  assert.equal(itemFor(wrongNumber).registrationState, 'conflict');
  assert.ok((await packingTargets()).every(box => box.id !== boxFor(manual).id));

  registered.set(scheduled.productOrderId, tracking(scheduled));
  t.mock.timers.setTime(Date.parse(date + 'T14:55:00Z'));
  assert.ok((await scheduledNaverCheck()).complete >= 1);
  const afterScheduled = await boxes();
  assert.ok(afterScheduled.find(box => box.id === boxFor(scheduled).id).completedAt);
  assert.ok(afterScheduled.find(box => box.id === boxFor(wrongNumber).id).completedAt == null);
  assert.ok((await packingTargets()).every(box => box.id !== boxFor(scheduled).id));
  const original = await responseBytes(await request(url + '/download'), 200);
  assert.ok(original.equals(archived));
});

test('웹과 디스코드 재매칭은 배송지 판정을 공유하고 주소가 다르거나 불분명한 송장을 보류한다', async t => {
  const date = '2026-12-05', scope = { guildId: '111111111111111111', channelId: '222222222222222222', userId: '333333333333333333' };
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(date + 'T02:00:00Z') });
  const text = '저장된 오늘 로젠 파일로 다시 매칭해줘';
  const config = { secret: 'address-review-test-key', guildId: scope.guildId, channelIds: [scope.channelId],
    userIds: [scope.userId], plainMessageChannelIds: [scope.channelId], publicOrigin: 'https://system0.example' };
  const storedAddress = '서울특별시 테스트구 가상동 301 모형아파트';
  const saved = storedAddress + ' 101동 301호';
  const same = '서울 테스트구 시험로 ** (가상동, 모형아파트) 101동 301호';
  const different = '서울 테스트구 다른로 50 (다른동, 다름아파트) 101동 301호';
  const uncertain = '서울 테스트구 시험로 **** (가상동 ****) *******';
  const alteredUnit = storedAddress + ' (****) 101동 309호';
  const products = Array.from({ length: 6 }, (_, i) => {
    const item = order(i + 1, '가상 제품 ' + i, String(2026120500042000 + i));
    item.sourcePayload.content.productOrder.shippingAddress = { ...shippingAddress, baseAddress: storedAddress, detailedAddress: '101동 301호' };
    return item;
  });
  const verdicts = new Map([[same, 'same'], [different, 'different'], [uncertain, 'uncertain']]);
  let failing = true, addressCalls = 0, priorRun, resolvedRun;
  const client = { responses: { create: async input => {
    if (input.text?.format?.name === 'invoice_addresses') {
      addressCalls++;
      assert.equal(input.store, false);
      const rows = JSON.parse(input.input);
      assert.equal(rows.length, 3);
      for (const { id, dispatchAddress, courierAddress, ...rest } of rows) {
        assert.ok(Number.isInteger(id));
        assert.equal(dispatchAddress, saved);
        assert.ok(verdicts.has(courierAddress));
        assert.deepEqual(rest, {});
      }
      if (failing) throw new Error('가상 AI 연결 실패');
      return { output_text: JSON.stringify({ items: rows.map(({ id, courierAddress }) => ({ id, verdict: verdicts.get(courierAddress) })) }) };
    }
    assert.equal(JSON.parse(input.input[0].content).text, text);
    const outputs = input.input.filter(entry => entry.type === 'function_call_output').map(entry => JSON.parse(entry.output));
    if (outputs.length === 2) {
      const result = outputs[1];
      assert.equal(result.ok, true);
      assert.equal(result.sourceRunId, priorRun);
      resolvedRun = result.runId;
      return { output: [], output_text: '저장된 파일로 다시 매칭했습니다.' };
    }
    const name = outputs.length ? 'rematch_invoice_files' : 'list_invoice_runs';
    if (outputs.length) assert.ok(outputs[0].runs.some(run => run.runId === priorRun));
    assert.ok(input.tools.some(tool => tool.name === name));
    return { output: [{ type: 'function_call', id: 'fc_' + name, call_id: 'call_' + name,
      name, arguments: JSON.stringify(outputs.length ? { runId: priorRun } : { date }) }] };
  } } };
  const naver = { listNewOrders: async () => ({ orders: products }), queryProductOrders: async ids => products
    .filter(product => ids.includes(product.productOrderId)).map(product => ({
      productOrderId: product.productOrderId, orderId: product.orderId, recipient, phone, address: storedAddress,
      detailAddress: '101동 301호', status: 'PAYED', remainQuantity: 1, deliveryCompanyCode: '', trackingNumber: '',
    })) };
  const { db, request, baseUrl } = await boot(t, naver, { client, discordConfig: config });
  const read = async (route, status = 200, options) => JSON.parse(await responseBytes(await request(route, options), status));
  await collectOrderIntake(db, { naver });
  const lookup = t.mock.method(naver, 'queryProductOrders');
  const packing = getOrderPacking(db);
  const { dispatchBoxes } = registerOrderDispatch(db, { expectedVersion: packing.version, boxIds: [],
    orderItemIds: products.map(product => packing.orders.find(item => item.productOrderId === product.productOrderId).id) });
  const labels = [same, different, uncertain, same, alteredUnit, saved].map((value, index) => [
    String(45675001000 + index), dispatchReference(date, dispatchBoxes[index].id), recipient,
    index === 3 ? '010-9999-9999' : '010-****-0012', value,
  ]);
  const courier = courierWorkbook(labels);
  const issueFor = (view, index) => view.issues.find(issue => issue.kind === 'box_recipient_mismatch'
    && issue.productOrderId === products[index].productOrderId);
  const before = await uploadFiles(request, date, null, courier);
  priorRun = before.run.id;
  assert.match(issueFor(before, 0).message, /같은 배송지인지 확인/);
  assert.equal(addressCalls, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM invoice_address_reviews').get().count, 0);
  const archived = db.prepare('SELECT issues_json FROM invoice_runs WHERE id = ?').get(priorRun).issues_json;
  failing = false;
  const calledRoutes = [];
  const handle = createDiscordHandler({ config: { ...config, baseUrl }, fetcher: (url, options) => {
    assert.equal(new URL(url).origin, baseUrl);
    calledRoutes.push(new URL(url).pathname);
    return fetch(url, options);
  } });
  const reply = await handle({ ...scope, id: '555555555555555555', botMessageId: '666666666666666666', kind: 'message', text });
  assert.ok(resolvedRun > priorRun, reply.content);
  assert.ok(calledRoutes.includes('/api/invoices/' + priorRun + '/rematch'));
  const after = await read('/api/invoices/' + resolvedRun);
  assert.equal(issueFor(after, 0), undefined);
  assert.match(issueFor(after, 1).message, /다릅니다/);
  assert.match(issueFor(after, 2).message, /같은 배송지인지 확인/);
  assert.match(issueFor(after, 3).message, /다릅니다/);
  assert.match(issueFor(after, 4).message, /다릅니다/);
  assert.equal(issueFor(after, 5), undefined);
  assert.equal(after.items.find(item => item.productOrderId === products[0].productOrderId).decision, 'include');
  assert.equal(db.prepare('SELECT issues_json FROM invoice_runs WHERE id = ?').get(priorRun).issues_json, archived);
  const management = await read('/api/order-intake?view=management&dispatch=1&workDate=' + date);
  const box = index => management.dispatchBoxes.find(row => row.id === dispatchBoxes[index].id);
  assert.equal(box(0).tracking.number, labels[0][0]);
  assert.deepEqual([1, 2, 3, 4].map(index => box(index).tracking), Array(4).fill({ needsReview: true }));
  assert.equal(box(5).tracking.number, labels[5][0]);
  const reused = await uploadFiles(request, date, null, courier);
  assert.equal(reused.run.id, resolvedRun);
  assert.equal(lookup.mock.callCount(), 0);
  const refreshed = await read('/api/invoices/' + resolvedRun + '/check', 200, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(lookup.mock.callCount(), 1);
  const excel = await responseBytes(await request('/api/invoices/' + resolvedRun + '/file', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'auto', expectedVersion: refreshed.viewVersion }),
  }), 200);
  assert.deepEqual(workbookRows(excel).slice(1).map(row => [row[0], row[3]]),
    [0, 5].map(index => [products[index].productOrderId, labels[index][0]]));
  const twoFiles = await uploadFiles(request, date, naverWorkbook(products), courier);
  assert.deepEqual(products.map((_, i) => Boolean(issueFor(twoFiles, i))), [false, true, true, true, true, false]);
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(addressCalls, 2);
});

async function prepare(t, { sameParent = true, priorFailure = false, checkCancellation = false } = {}) {
  const [pillow, cover, extra] = [order(1, '수유쿠션'),
    order(2, '방수커버', sameParent ? orderId : '2026112712347000'), order(3, '예비커버')];
  const naver = {
    listNewOrders: async () => ({ orders: [pillow, cover, extra] }),
    queryProductOrders: pendingNaverOrders([pillow, cover, extra]),
  };
  const { db, request } = await boot(t, naver);

  await collectOrderIntake(db, { naver });
  const coupangUpload = await importCoupangOrders(db, { file: file('쿠팡 주문.xlsx', [
    ['주문번호', '묶음배송번호', '옵션ID', '등록상품명', '구매수(수량)', '수취인이름', '수취인주소',
      '우편번호', '수취인전화번호', '운송장번호', '출고일(발송일)'],
    ['19104535100000', '100001', '100002', '쿠팡 수유쿠션', 1, '가상 쿠팡 수취인', address, '01234', phone, '', ''],
  ]) });
  const initial = getOrderPacking(db);
  const byProduct = new Map(initial.orders.map(item => [item.productOrderId, item.id]));
  const packingItems = [pillow, cover].map(item => ({ orderItemId: byProduct.get(item.productOrderId), quantity: 1 }));
  const packed = reviseOrderPacking(db, { expectedVersion: initial.version, removeBoxIds: [], boxes: [{ items: packingItems }] });
  const { date } = registerOrderDispatch(db, { expectedVersion: packed.version, boxIds: [packed.boxes[0].id],
    orderItemIds: [byProduct.get(extra.productOrderId), coupangUpload.orders.find(item => item.provider === 'coupang').id] });

  const legacy = order(4, '기존 출고 쿠션', legacyOrderId);
  naver.queryProductOrders = pendingNaverOrders([pillow, cover, extra, legacy]);
  const saved = importFiles(db, [file('상품명 정리 주문.xlsx', [
    ['원상품명', '주문번호', '체결번호', '송화주', '전화번호', '주소', '수량', '쇼핑몰'],
    [legacy.productName, legacyRef, legacyOrderId, recipient, phone, address, 1, '네이버'],
  ])]);
  db.prepare('UPDATE batches SET created_at = ? WHERE id = ?').run(date + 'T01:00:00.000Z', saved.batch.id);
  db.prepare("UPDATE rows SET cleaned_name = original_name, status = 'confirmed' WHERE batch_id = ?").run(saved.batch.id);

  const logen = workbookRows(await responseBytes(await request('/api/shipping/logen-export?date=' + date), 200));
  const [head, ...boxes] = logen;
  const findBox = (...names) => {
    const box = boxes.find(row => names.every(name => row[head.indexOf('원상품명')].includes(name)));
    assert.ok(box, names.join(' + '));
    return { reference: box[head.indexOf('주문번호')], parent: box[head.indexOf('체결번호')] };
  };
  const combined = findBox(pillow.productName, cover.productName);
  const split = findBox(extra.productName);
  const coupang = findBox('쿠팡 수유쿠션');
  assert.equal(combined.parent, sameParent ? orderId : '');
  assert.equal(split.parent, orderId);
  assert.equal(new Set([combined.reference, split.reference, coupang.reference, legacyRef]).size, 4);
  const combinedTracking = '45670000001', splitTracking = '45670000002';
  const products = [pillow, cover, extra, legacy];
  const issued = [[combinedTracking, combined.reference], [splitTracking, split.reference],
    [coupangTracking, coupang.reference, '가상 쿠팡 수취인'], [legacyTracking, legacyRef]];
  const naverFile = naverWorkbook(products), courierFile = courierWorkbook(issued);
  const upload = () => uploadFiles(request, date, naverFile, courierFile);
  function historicalRun(id) {
    return [db.prepare('SELECT * FROM invoice_runs WHERE id = ?').get(id),
      db.prepare('SELECT * FROM invoice_items WHERE run_id = ? ORDER BY id').all(id)];
  }
  let failed, history;
  if (priorFailure) {
    // Model the failed match before the registered box evidence is available to the importer.
    const registrations = db.prepare('SELECT * FROM order_dispatch_items').all();
    db.exec('DELETE FROM order_dispatch_items');
    failed = await upload();
    assert.equal(failed.currentSummary.connected, 1);
    history = historicalRun(failed.run.id);
    const restore = db.prepare(`INSERT INTO order_dispatch_items
      (dispatch_box_id, order_item_id, quantity, name, sku_barcode, provider, product_order_id, shipment_type)
      VALUES ($dispatch_box_id, $order_item_id, $quantity, $name, $sku_barcode, $provider, $product_order_id, $shipment_type)`);
    for (const item of registrations) restore.run(item);
  }
  const preserved = ['order_intake_snapshots', 'order_dispatch_boxes', 'order_dispatch_items', 'order_dispatch_cancellations', 'rows', 'source_files'];
  const snapshot = () => preserved.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const beforeImport = snapshot();
  let imported = await upload();
  const route = '/api/invoices/' + imported.run.id;
  assert.deepEqual(snapshot(), beforeImport);
  if (checkCancellation) {
    imported = await checkNaver(request, route);
    // The printed carrier file and matched draft already exist when confirmation arrives.
    const [from, to] = shippingDayRange(date);
    const result = await checkDispatchCancellations(db, from, to, { queryProductOrders: async () =>
      [pillow, cover, extra].map(item => ({ ...item, status: item === extra ? 'CANCELED' : 'PAYED', remainQuantity: item === extra ? 0 : 1 })) });
    assert.equal(result.canceledCount, 1);
  }
  const before = snapshot();
  return { request, route, imported, expected: [combinedTracking, combinedTracking, splitTracking, legacyTracking], products,
    unchanged: () => {
      assert.deepEqual(snapshot(), before);
      if (failed) {
        assert.notEqual(imported.run.id, failed.run.id);
        assert.deepEqual(historicalRun(failed.run.id), history);
      }
    } };
}

test('같은 날 출고 등록 상자와 상품명 정리 작업을 함께 매칭하고 해당 네이버 송장만 엑셀로 만든다', async t => {
  const { request, route, imported, expected, products, unchanged } = await prepare(t, { priorFailure: true });
  assert.equal(imported.currentSummary.total, 4);
  assert.equal(imported.currentSummary.connected, 4);
  assert.deepEqual(products.map(product => imported.items.find(item => item.productOrderId === product.productOrderId).trackingNumber), expected);
  assert.deepEqual(imported.unmatchedCouriers.map(parcel => [parcel.trackingNumber, parcel.state, parcel.providers]),
    [[coupangTracking, 'unsupported_mall', ['coupang']]]);
  const view = await checkNaver(request, route);
  const download = await request(route + '/file', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'auto', expectedVersion: view.viewVersion }) });
  const excel = workbookRows(await responseBytes(download, 200));
  assert.deepEqual(excel[0], ['상품주문번호', '배송방법', '택배사', '송장번호']);
  assert.deepEqual(excel.slice(1).map(row => [row[0], row[3]]).sort(),
    products.map((product, index) => [product.productOrderId, expected[index]]).sort());
  unchanged();
});

test('출고 등록 상자에 서로 다른 네이버 주문번호가 섞이면 네이버 엑셀 생성에서 자동 확정하지 않는다', async t => {
  const { request, route, imported, products, unchanged } = await prepare(t, { sameParent: false });
  const targets = new Set(products.slice(0, 2).map(item => item.productOrderId));
  assert.ok(imported.issues.some(issue => issue.kind === 'center_required' && issue.blocking));
  assert.ok(imported.items.filter(item => targets.has(item.productOrderId)).every(item => item.decision !== 'include'));
  const download = await request(route + '/file', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'auto', expectedVersion: imported.viewVersion }) });
  assert.equal(download.status, 400);
  unchanged();
});

test('매칭 뒤 취소 확인된 출고 상자는 이미 연결한 송장 엑셀에도 자동 포함하지 않는다', async t => {
  const { request, route, imported, products, unchanged } = await prepare(t, { checkCancellation: true });
  assert.equal(imported.fileActions.create, true);
  const downloadFrom = view => request(route + '/file', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'auto', expectedVersion: view.viewVersion }) });
  assert.equal((await downloadFrom(imported)).status, 409);
  const view = JSON.parse(await responseBytes(await request(route), 200));
  const canceled = view.items.find(item => item.productOrderId === products[2].productOrderId);
  assert.ok(view.issues.some(issue => issue.blocking && /취소/.test(issue.message)
    && (issue.productOrderId === canceled.productOrderId || issue.internalId === canceled.internalId)));
  const remaining = workbookRows(await responseBytes(await downloadFrom(view), 200)).slice(1).map(row => row[0]);
  assert.deepEqual(remaining.sort(), products.filter(item => item !== products[2]).map(item => item.productOrderId).sort());
  unchanged();
});

test('한 상품주문의 등록 상자 두 개는 첫 송장을 대표로 쓰고 실물 송장을 모두 보존한다', async t => {
  const product = { ...order(5, '두 개 주문한 쿠션'), quantity: 2 };
  const naver = { listNewOrders: async () => ({ orders: [product] }), queryProductOrders: pendingNaverOrders([product]) };
  const { db, request } = await boot(t, naver);
  await collectOrderIntake(db, { naver });
  const initial = getOrderPacking(db);
  const packed = reviseOrderPacking(db, { expectedVersion: initial.version, removeBoxIds: [],
    boxes: Array.from({ length: 2 }, () => ({ items: [{ orderItemId: initial.orders[0].id, quantity: 1 }] })) });
  const { date, dispatchBoxes } = registerOrderDispatch(db, { expectedVersion: packed.version,
    boxIds: packed.boxes.map(box => box.id), orderItemIds: [] });
  const [headers, ...boxes] = workbookRows(await responseBytes(await request('/api/shipping/logen-export?date=' + date), 200));
  assert.equal(boxes.length, 2);
  const trackingNumbers = ['45670000101', '45670000102'];
  const issued = boxes.map((row, index) => [trackingNumbers[index], row[headers.indexOf('주문번호')]]);
  const orders = naverWorkbook([product]);
  const upload = parcels => uploadFiles(request, date, orders, courierWorkbook(parcels));
  const action = (view, endpoint, body) => request('/api/invoices/' + view.run.id + endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, expectedVersion: view.viewVersion }),
  });

  const partial = await upload(issued.slice(0, 1));
  assert.equal(partial.fileActions.create, false);
  assert.equal((await action(partial, '/file', { mode: 'auto' })).status, 400);

  const imported = await upload(issued);
  assert.equal(imported.trackingReview.pendingCount, 0);
  assert.equal(imported.fileActions.create, false);
  assert.equal(imported.items[0].trackingNumber, trackingNumbers[0]);
  assert.deepEqual(imported.items[0].physicalShipments.map(parcel => [parcel.trackingNumber, parcel.valid]).sort(),
    trackingNumbers.map(number => [number, true]));
  const ready = await checkNaver(request, '/api/invoices/' + imported.run.id);
  const excel = workbookRows(await responseBytes(await action(ready, '/file', { mode: 'auto' }), 200));
  assert.deepEqual(excel.slice(1).map(row => [row[0], row[3]]), [[product.productOrderId, trackingNumbers[0]]]);

  naver.queryProductOrders = async () => [{ productOrderId: product.productOrderId, orderId: product.orderId,
    recipient, phone, address: baseAddress, detailAddress: detailedAddress, remainQuantity: 2,
    status: 'DELIVERING', deliveryCompanyCode: 'KGB', trackingNumber: trackingNumbers[0] }];
  const checked = JSON.parse(await responseBytes(await request(`/api/invoices/${imported.run.id}/check`, { method: 'POST' }), 200));
  assert.equal(checked.items[0].registrationState, 'complete');
  const completion = JSON.parse(await responseBytes(await request('/api/dispatch-completion?date=' + date), 200));
  assert.deepEqual(completion.boxes.map(box => [box.id, box.completionSource]), [[dispatchBoxes[0].id, 'naver'], [dispatchBoxes[1].id, null]]);

  const [naverHeaders, naverRow] = workbookRows(orders.buffer);
  naverRow[naverHeaders.indexOf('주문상태')] = 'DELIVERING';
  const registered = await uploadFiles(request, date, file(orders.originalname, [
    [...naverHeaders, '송장번호', '택배사'], [...naverRow, trackingNumbers[1], 'KGB'],
  ]), courierWorkbook(issued));
  assert.equal(registered.items[0].trackingNumber, trackingNumbers[1]);
  assert.equal(registered.items[0].sourceRegistered, true);
  assert.equal(registered.fileActions.create, false);
});

test('혼합 포장은 합포장 상자와 단독 상자의 실물 송장 및 상품별 대표 송장을 독립적으로 확인한다', async t => {
  for (const fromCollection of [true, false]) await t.test(fromCollection ? '로젠 파일만' : '네이버 주문과 로젠 파일', async t => {
    const date = '2026-12-10';
    t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T03:00:00Z') });
    const [pillow, cover] = [order(50, '가상 혼합 쿠션'), { ...order(51, '가상 혼합 커버'), quantity: 2 }];
    const products = [pillow, cover], [aNumber, bNumber] = ['04567000050', '04567000051'];
    const remote = new Map(), queries = [];
    const naver = { listNewOrders: async () => ({ orders: products }), async queryProductOrders(ids) {
      queries.push([...ids].sort());
      return products.filter(item => ids.includes(item.productOrderId)).map(item => {
        const trackingNumber = remote.get(item.productOrderId) || '';
        return { productOrderId: item.productOrderId, orderId: item.orderId, recipient, phone,
          address: baseAddress, detailAddress: detailedAddress, remainQuantity: item.quantity,
          status: trackingNumber ? 'DELIVERING' : 'PAYED', deliveryCompanyCode: trackingNumber ? 'KGB' : '', trackingNumber };
      });
    } };
    const { request, db, scheduledNaverCheck } = await boot(t, naver);
    const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const read = async (url, options, status = 200) => JSON.parse(await responseBytes(await request(url, options), status));
    const packingPath = '/api/order-intake/packing';
    await read('/api/order-intake/collect', json('POST', { workDate: date }));
    const prep = await read(packingPath);
    const allocation = item => ({ orderItemId: prep.orders.find(row => row.productOrderId === item.productOrderId).id, quantity: 1 });
    const packed = await read(packingPath, json('PATCH', { expectedVersion: prep.version, removeBoxIds: [],
      boxes: [{ items: products.map(allocation) }, { items: [allocation(cover)] }],
    }));
    const dispatch = await read('/api/order-intake/dispatch', json('POST', { expectedVersion: packed.version,
      boxIds: packed.boxes.map(box => box.id), orderItemIds: [] }));
    assert.deepEqual([dispatch.registeredCount, dispatch.registeredQuantity], [2, 3]);
    const [a, b] = dispatch.dispatchBoxes;
    const issued = [[aNumber, dispatchReference(date, a.id)], [bNumber, dispatchReference(date, b.id)]];
    const upload = rows => uploadFiles(request, date, fromCollection ? null : naverWorkbook(products), courierWorkbook(rows));
    const partial = await upload(issued.slice(0, 1));
    assert.ok(partial.issues.some(issue => issue.productOrderId === cover.productOrderId && issue.kind === 'missing_dispatch_label'));

    const matched = await upload(fromCollection ? issued : [...issued].reverse());
    const route = '/api/invoices/' + matched.run.id, completeBox = box => '/api/dispatch-completion/' + box.id + '/naver-check';
    const proofFor = box => db.prepare('SELECT completed_at, naver_proof_json FROM order_dispatch_completions WHERE dispatch_box_id=?').get(box.id);
    assert.deepEqual(matched.items.map(item => [item.productOrderId, item.trackingNumber]),
      [[pillow.productOrderId, aNumber], [cover.productOrderId, bNumber]]);
    assert.deepEqual(matched.items.find(item => item.productOrderId === cover.productOrderId).physicalShipments
      .map(parcel => [parcel.trackingNumber, parcel.valid]).sort(), [[aNumber, true], [bNumber, true]]);
    assert.deepEqual(queries, []);
    const ready = await checkNaver(request, route);
    const archive = await responseBytes(await request(route + '/file', json('POST', { mode: 'auto', expectedVersion: ready.viewVersion })), 200);
    assert.deepEqual(workbookRows(archive).slice(1).map(row => [row[0], row[3]]),
      [[pillow.productOrderId, aNumber], [cover.productOrderId, bNumber]]);
    assert.deepEqual(queries, [products.map(item => item.productOrderId).sort()]);

    remote.set(pillow.productOrderId, aNumber);
    remote.set(cover.productOrderId, aNumber);
    const conflict = await read(completeBox(a), { method: 'POST' });
    assert.deepEqual([conflict.status, conflict.completed], ['conflict', false]);
    assert.deepEqual(queries.at(-1), products.map(item => item.productOrderId).sort());
    assert.equal(proofFor(a).completed_at, null);
    remote.set(cover.productOrderId, bNumber);
    const confirmed = await read(completeBox(a), { method: 'POST' });
    assert.deepEqual([confirmed.status, confirmed.completed], ['complete', true]);
    assert.equal(proofFor(b).completed_at, null);
    assert.deepEqual(JSON.parse(proofFor(a).naver_proof_json).products.map(row => row.representative), [aNumber, bNumber]);
    if (fromCollection) {
      t.mock.timers.setTime(Date.parse(date + 'T14:55:00Z'));
      const night = await scheduledNaverCheck();
      assert.deepEqual([night.eligible, night.complete], [1, 1]);
    } else await read(route + '/check', { method: 'POST' });
    assert.ok(proofFor(b).completed_at);
    assert.equal(JSON.parse(proofFor(b).naver_proof_json).trackingNumber, bNumber);

    const reuploaded = await upload(fromCollection ? [...issued].reverse() : issued);
    assert.deepEqual(reuploaded.items.map(item => item.trackingNumber), [aNumber, bNumber]);
    const count = queries.length;
    assert.equal((await read(completeBox(a), { method: 'POST' })).completed, true);
    assert.equal(queries.length, count);
    assert.deepEqual(await responseBytes(await request(route + '/download'), 200), Buffer.from(archive));
  });
});

test('이미 완료한 상자의 새 로젠 송장은 다시 확인하며 기존 완료 시각과 보관 파일을 유지한다', async t => {
  const date = '2026-12-10', product = order(52, '가상 재출력 쿠션');
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T03:00:00Z') });
  const [original, reprint] = ['04567000052', '04567000053'];
  let remote = '';
  const naver = { listNewOrders: async () => ({ orders: [product] }), queryProductOrders: async () => [{
    productOrderId: product.productOrderId, orderId: product.orderId, recipient, phone, address: baseAddress, detailAddress: detailedAddress,
    remainQuantity: 1, status: remote ? 'DELIVERING' : 'PAYED', deliveryCompanyCode: remote ? 'KGB' : '', trackingNumber: remote,
  }] };
  const { request, db } = await boot(t, naver);
  await collectOrderIntake(db, { naver, workDate: date });
  const packing = getOrderPacking(db);
  const { dispatchBoxes: [box] } = registerOrderDispatch(db, { expectedVersion: packing.version, boxIds: [], orderItemIds: [packing.orders[0].id] });
  const ref = dispatchReference(date, box.id);
  const read = async (url, options) => JSON.parse(await responseBytes(await request(url, options), 200));
  const originalRun = await uploadFiles(request, date, null, courierWorkbook([[original, ref]]));
  const originalRoute = '/api/invoices/' + originalRun.run.id;
  const ready = await read(originalRoute + '/check', { method: 'POST' });
  const archive = await responseBytes(await request(originalRoute + '/file', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'auto', expectedVersion: ready.viewVersion }),
  }), 200);
  const checkBox = () => read('/api/dispatch-completion/' + box.id + '/naver-check', { method: 'POST' });
  const state = () => db.prepare('SELECT completed_at, naver_proof_json FROM order_dispatch_completions WHERE dispatch_box_id=?').get(box.id);
  remote = original;
  assert.equal((await checkBox()).completed, true);
  const before = state();
  assert.equal(JSON.parse(before.naver_proof_json).trackingNumber, original);

  t.mock.timers.setTime(Date.parse(date + 'T06:00:00Z'));
  const headers = workbookRows(courierWorkbook([[original, ref]]).buffer)[0];
  const updated = await uploadFiles(request, date, null, file('로젠_재출력.xlsx', [headers,
    [original, ref, 1, '', 1, '16:00:00', recipient, phone, address],
    [reprint, ref, 1, original, 2, '16:05:00', recipient, phone, address],
  ]));
  assert.equal(updated.items[0].trackingNumber, reprint);
  assert.equal(updated.items[0].registrationPrecheck, 'unchecked');
  assert.equal(updated.fileActions.pendingCount, 0);
  await responseBytes(await request(`/api/invoices/${updated.run.id}/file`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'export', expectedVersion: updated.viewVersion }),
  }), 400);
  assert.deepEqual(updated.items[0].physicalShipments.map(parcel => [parcel.trackingNumber, parcel.valid, parcel.replacedBy]).sort(),
    [[original, false, reprint], [reprint, true, null]]);
  assert.deepEqual(await checkBox().then(value => [value.status, value.completed]), ['conflict', false]);
  assert.deepEqual(state(), before);
  remote = reprint;
  assert.deepEqual(await checkBox().then(value => [value.status, value.completed]), ['complete', true]);
  const after = state();
  assert.equal(after.completed_at, before.completed_at);
  assert.equal(JSON.parse(after.naver_proof_json).trackingNumber, reprint);
  assert.deepEqual(await responseBytes(await request(originalRoute + '/download'), 200), archive);
});

test('다른 작업의 쿠팡 상자에서 같은 로젠 번호가 나오면 이전 네이버 작업도 검토한다', async t => {
  const date = '2026-12-10';
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date + 'T03:00:00Z') });
  const first = order(53, '가상 중복 검토'), other = order(54, '가상 대조 주문', '2026112712345054');
  const naver = { listNewOrders: async () => ({ orders: [first, other] }) };
  const { request, db } = await boot(t, naver);
  await collectOrderIntake(db, { naver, workDate: date });
  const coupang = await importCoupangOrders(db, { file: file('쿠팡 가상.xlsx', [
    ['주문번호', '묶음배송번호', '옵션ID', '등록상품명', '구매수(수량)', '수취인이름', '수취인주소',
      '우편번호', '수취인전화번호', '운송장번호', '출고일(발송일)'],
    ['19104535100055', '100501', '100502', '가상 쿠팡 상품', 1, recipient, address, '01234', phone, '', ''],
  ]) });
  const packing = getOrderPacking(db);
  const ids = [first, other].map(product => packing.orders.find(item => item.productOrderId === product.productOrderId).id);
  const { dispatchBoxes } = registerOrderDispatch(db, { expectedVersion: packing.version, boxIds: [],
    orderItemIds: [...ids, coupang.orders.find(row => row.provider === 'coupang').id] });
  const refs = dispatchBoxes.map(box => dispatchReference(date, box.id));
  const [shared, distinct] = ['04567000054', '04567000055'];
  const firstRun = await uploadFiles(request, date, null, courierWorkbook([[shared, refs[0]]]));
  assert.ok(firstRun.items.every(item => item.trackingNumber === shared && item.decision === 'include'));

  await uploadFiles(request, date, null, courierWorkbook([[distinct, refs[1]], [shared, refs[2]]]));
  const previous = JSON.parse(await responseBytes(await request('/api/invoices/' + firstRun.run.id), 200));
  assert.equal(previous.items[0].superseded, false);
  assert.ok(previous.issues.some(issue => issue.kind === 'dispatch_tracking_conflict' && issue.internalId === refs[0] && issue.blocking));
  assert.equal(previous.fileActions.create, false);
  const board = JSON.parse(await responseBytes(await request('/api/shipping/board?date=' + date), 200));
  assert.equal(board.registered.boxes.find(box => box.id === dispatchBoxes[0].id).tracking.needsReview, true);
  assert.equal(board.registered.boxes.find(box => box.id === dispatchBoxes[1].id).tracking.number, distinct);

  const contactConflict = await uploadFiles(request, date, null, courierWorkbook([[distinct, refs[1], '다른 가상 수취인']]));
  assert.ok(contactConflict.issues.some(issue => issue.kind === 'dispatch_contact_conflict'
    && issue.internalId === refs[1] && issue.blocking));
  assert.equal(contactConflict.fileActions.create, false);
});

test('같은 합포장 상자에서 동일 차수로 출력한 송장은 직원이 고른 번호를 두 상품에 적용한다', async t => {
  const date = '2026-11-27';
  t.mock.timers.enable({ apis: ['Date'], now: new Date(`${date}T03:00:00Z`) });
  const products = [order(40, '가상 합포장 쿠션'), order(41, '가상 합포장 방수커버')];
  const productIds = products.map(product => product.productOrderId);
  const [firstLabel, selectedLabel] = ['45670000401', '45670000402'];
  const scope = { guildId: '111111111111111111', channelId: '222222222222222222', userId: '333333333333333333' };
  const config = { secret: 'representative-box-test-secret', guildId: scope.guildId, channelIds: [scope.channelId],
    userIds: [scope.userId], publicOrigin: 'https://system0.example' };
  let runId, reviewOnly = true;
  const client = { responses: { create: async input => {
    const outputs = input.input.filter(entry => entry.type === 'function_call_output').map(entry => JSON.parse(entry.output));
    if (outputs.length === 2) {
      assert.equal(outputs[1].ok, true);
      if (reviewOnly) {
        assert.equal(outputs[1].trackingRows[0].kind, 'box_representative');
        assert.equal(outputs[1].trackingRows[0].originalTrackingNumber, null);
        assert.equal(outputs[1].trackingRows[0].reprintTrackingNumber, null);
        assert.ok(outputs[1].trackingRows[0].candidates.every(candidate => candidate.sources.length));
      } else assert.equal(outputs[1].changed, 1);
      return { output: [], output_text: reviewOnly ? '같은 상자에 사용할 번호를 골라 주세요.' : '대표 송장을 적용했습니다.' };
    }
    const name = outputs.length ? reviewOnly ? 'review_invoice_tracking' : 'apply_invoice_tracking' : 'read_invoice';
    const args = !outputs.length ? { runId } : reviewOnly ? { runId, bulkReplacement: false }
      : { runId, selections: [{ productOrderId: productIds[0], trackingNumber: selectedLabel, mode: 'replace' }], all: null };
    return { output: [{ type: 'function_call', id: 'fc_' + name, call_id: 'call_' + name, name, arguments: JSON.stringify(args) }] };
  } } };
  let remoteTracking = '';
  const queried = [];
  const naver = { listNewOrders: async () => ({ orders: products }), async queryProductOrders(ids) {
    queried.push(ids);
    return products.filter(product => ids.includes(product.productOrderId)).map(product => ({
      productOrderId: product.productOrderId, orderId: product.orderId, recipient, phone, address: baseAddress,
      detailAddress: detailedAddress, remainQuantity: 1, status: remoteTracking ? 'DELIVERING' : 'PAYED',
      deliveryCompanyCode: remoteTracking ? 'KGB' : '', trackingNumber: remoteTracking,
    }));
  } };
  const { request, baseUrl } = await boot(t, naver, { client, discordConfig: config });
  const json = (method, value) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  const read = async (path, options, status = 200) => JSON.parse(await responseBytes(await request(path, options), status));
  const packingPath = '/api/order-intake/packing';
  await read('/api/order-intake/collect', json('POST', { workDate: date }));
  const packing = await read(packingPath);
  assert.equal(packing.orders.length, 2);
  const packed = await read(packingPath, json('PATCH', { expectedVersion: packing.version, removeBoxIds: [],
    boxes: [{ items: packing.orders.map(item => ({ orderItemId: item.id, quantity: 1 })) }],
  }));
  const dispatch = await read('/api/order-intake/dispatch', json('POST', { expectedVersion: packed.version,
    boxIds: [packed.boxes[0].id], orderItemIds: [],
  }));
  assert.deepEqual([dispatch.registeredCount, dispatch.registeredQuantity], [1, 2]);
  const [box] = dispatch.dispatchBoxes;
  const [headers, ...rows] = workbookRows(await responseBytes(await request(`/api/shipping/logen-export?date=${date}`), 200));
  assert.equal(rows.length, 1);
  const ref = rows[0][headers.indexOf('주문번호')];
  const uploaded = await uploadFiles(request, date, null, courierWorkbook([[firstLabel, ref], [selectedLabel, ref]]));
  runId = uploaded.run.id;
  const route = `/api/invoices/${runId}`, sellerCheck = `/api/dispatch-completion/${box.id}/naver-check`;
  assert.deepEqual(uploaded.items.map(item => item.productOrderId).sort(), [...productIds].sort());
  assert.ok(uploaded.items.every(item => !item.trackingNumber));
  assert.equal(uploaded.fileActions.create, false);
  assert.equal(uploaded.trackingReview.pendingCount, 1);
  assert.deepEqual(queried, []);
  await read(sellerCheck, { method: 'POST' }, 409);

  const [review] = uploaded.trackingReview.groups.filter(group => group.needsSelection);
  assert.deepEqual([...review.productOrderIds].sort(), [...productIds].sort());
  assert.deepEqual(review.candidates.map(parcel => [parcel.trackingNumber, parcel.round]).sort(), [[firstLabel, '1'], [selectedLabel, '1']]);
  assert.equal(review.replaceEligible, true, uploaded.issues.map(issue => `${issue.kind}: ${issue.message}`).join('\n'));
  assert.equal(review.replacementEligible, false);
  const writes = [];
  const handle = createDiscordHandler({ config: { ...config, baseUrl }, fetcher: (url, options) => {
    assert.equal(new URL(url).origin, baseUrl);
    if (new URL(url).pathname === route + '/tracking') writes.push(JSON.parse(options.body));
    return fetch(url, options);
  } });
  const offered = await handle({ ...scope, id: '555555555555500401', kind: 'message',
    text: `송장 작업 #${runId}에서 상품주문번호 ${productIds[0]}와 ${productIds[1]}의 선택 후보를 알려줘` });
  const menus = offered.components.flatMap(row => row.components).filter(component => component.type === 3);
  assert.equal(menus.length, 1);
  assert.deepEqual(menus[0].options.map(option => option.label).sort(), [firstLabel, selectedLabel].map(number => `대표 송장 · ${number}`));
  assert.match(offered.content, /같은 상자의 송장/);
  assert.doesNotMatch(offered.content, /원송장|재출력/);
  assert.deepEqual(writes, []);

  await read(route + '/tracking', json('POST', { expectedVersion: uploaded.viewVersion,
    choices: [{ key: review.key, trackingNumber: '45670000499', mode: 'replace' }],
  }), 400);
  assert.equal((await read(route)).viewVersion, uploaded.viewVersion);
  const webSelected = await read(route + '/tracking', json('POST', { expectedVersion: uploaded.viewVersion,
    choices: [{ key: review.key, trackingNumber: firstLabel, mode: 'replace' }],
  }));
  assert.ok(webSelected.items.every(item => item.trackingNumber === firstLabel));

  reviewOnly = false;
  const applied = await handle({ ...scope, id: '555555555555500402', kind: 'message',
    text: `송장 작업 #${runId}에서 상품주문번호 ${productIds[0]}와 ${productIds[1]}에 ${selectedLabel}를 대표 송장으로 적용해줘` });
  assert.match(applied.content, /완료/);
  assert.deepEqual(writes.map(write => [Boolean(write.validateOnly), write.choices]), [true, false].map(validateOnly =>
    [validateOnly, [{ key: review.key, trackingNumber: selectedLabel, mode: 'replace' }]]));
  const selected = await read(route);
  assert.equal(selected.trackingReview.pendingCount, 0);
  for (const item of selected.items) {
    assert.equal(item.trackingNumber, selectedLabel);
    assert.deepEqual(item.physicalShipments.map(parcel => parcel.trackingNumber).sort(), [firstLabel, selectedLabel]);
    assert.equal(item.physicalShipments.find(parcel => parcel.trackingNumber === selectedLabel).valid, true);
    const unselected = item.physicalShipments.find(parcel => parcel.trackingNumber === firstLabel);
    assert.equal(unselected.replacedBy, null);
    assert.equal(unselected.valid, null);
    assert.ok(item.physicalShipments.every(parcel => parcel.sources.length > 0));
  }

  const checked = await read(route + '/check', { method: 'POST' });
  assert.ok(checked.items.every(item => item.registrationState === 'pending'));
  const [excelHeader, ...excelRows] = workbookRows(await responseBytes(await request(route + '/file',
    json('POST', { mode: 'auto', expectedVersion: checked.viewVersion })), 200));
  assert.deepEqual(excelHeader, ['상품주문번호', '배송방법', '택배사', '송장번호']);
  assert.deepEqual(excelRows.map(row => [row[0], row[3]]).sort(), productIds.map(id => [id, selectedLabel]).sort());

  remoteTracking = firstLabel;
  const mismatch = await read(sellerCheck, { method: 'POST' });
  assert.deepEqual([mismatch.status, mismatch.completed], ['conflict', false]);
  remoteTracking = selectedLabel;
  const confirmed = await read(sellerCheck, { method: 'POST' });
  assert.deepEqual([confirmed.status, confirmed.completed], ['complete', true]);
  assert.deepEqual([...confirmed.productOrderIds].sort(), [...productIds].sort());
  assert.deepEqual([...queried.at(-1)].sort(), [...productIds].sort());
  const { boxes } = await read(`/api/dispatch-completion?date=${date}`);
  assert.deepEqual(boxes.map(entry => [entry.id, entry.tracking.number, entry.completionSource]), [[box.id, selectedLabel, 'naver']]);
});

test('20상자 중 등록 일치 18상자를 완료하고 남은 네이버·쿠팡만 중복 없이 이월한다', async t => {
  const workDate = '2026-11-27', nextDay = '2026-11-28', later = '2026-12-02';
  t.mock.timers.enable({ apis: ['Date'], now: new Date(workDate + 'T02:00:00.000Z') });
  const products = Array.from({ length: 19 }, (_, index) => ({ ...order(index + 10, '가상 이월 쿠션'),
    productOrderId: String(2026112700010000n + BigInt(index)), orderId: String(2026112700020000n + BigInt(index)) }));
  const remoteTracking = new Map();
  const naver = { listNewOrders: async () => ({ orders: products }), async queryProductOrders(ids) {
    return products.filter(item => ids.includes(item.productOrderId)).map(item => ({ ...item,
      recipient, phone, address: baseAddress, detailAddress: detailedAddress, remainQuantity: 1,
      status: remoteTracking.has(item.productOrderId) ? 'DELIVERING' : 'PAYED',
      deliveryCompanyCode: remoteTracking.has(item.productOrderId) ? 'KGB' : '', trackingNumber: remoteTracking.get(item.productOrderId) || '',
    }));
  } };
  const { db, request, scheduledNaverCheck } = await boot(t, naver);
  const read = async (route, status = 200, method, body) => JSON.parse(await responseBytes(await request(route, method ? {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : undefined), status));
  await read('/api/order-intake/collect', 200, 'POST', { workDate });
  const coupang = await importCoupangOrders(db, { workDate, file: file('쿠팡 주문.xlsx', [
    ['주문번호', '묶음배송번호', '옵션ID', '등록상품명', '구매수(수량)', '수취인이름', '수취인주소', '우편번호', '수취인전화번호', '운송장번호', '출고일(발송일)'],
    ['19104535100000', '100001', '100002', '가상 이월 쿠션', 1, '가상 쿠팡 이월', address, '01234', phone, '', ''],
  ]) });
  const initial = await read('/api/order-intake/packing');
  const coupangId = coupang.orders.find(item => item.provider === 'coupang').id;
  const selectedIds = products.map(product => initial.orders.find(item => item.productOrderId === product.productOrderId).id);
  const registrations = await read('/api/order-intake/dispatch', 200, 'POST', {
    expectedVersion: initial.version, boxIds: [], orderItemIds: [...selectedIds, coupangId],
  });
  const [waitingNaver, waitingCoupang] = registrations.dispatchBoxes.slice(-2);
  const managementPath = '/api/order-intake?view=management&dispatch=1&workDate=';
  const queuePath = '/api/order-intake?view=management&dispatch=pending';
  const prior = await read(managementPath + workDate);
  assert.ok(prior.dispatchBoxes.every(box => !box.tracking));
  assert.deepEqual((await read(queuePath)).orders, []);
  assert.deepEqual((await read('/api/dispatch-completion?pending=1')).boxes, []);
  await read('/api/dispatch-completion', 409, 'PATCH', { boxIds: [waitingCoupang.id], completed: true });
  const logenPath = '/api/shipping/logen-export?date=';
  const [headers, ...boxes] = workbookRows(await responseBytes(await request(logenPath + workDate), 200));
  assert.equal(boxes.length, 20);
  const issued = boxes.map((row, index) => [String(45670000200 + index), row[headers.indexOf('주문번호')], row[headers.indexOf('송화주')]]);
  for (const [index, item] of products.slice(0, 18).entries()) remoteTracking.set(item.productOrderId, issued[index][0]);
  const run = await uploadFiles(request, workDate, naverWorkbook(products), courierWorkbook(issued));
  assert.equal(run.currentSummary.connected, 19);
  const matched = await read(managementPath + workDate);
  assert.deepEqual(matched.dispatchBoxes.slice(-2).map(box => [box.id, box.tracking?.number, box.completedAt]),
    [[waitingNaver.id, issued[18][0], null], [waitingCoupang.id, issued[19][0], null]]);
  assert.ok(matched.dispatchBoxes.every(box => box.tracking?.carrierName === '로젠택배' && !box.completedAt));
  const checked = await read(`/api/invoices/${run.run.id}/check`, 200, 'POST', {});
  assert.equal(checked.items.filter(item => item.registrationState === 'complete').length, 18);
  assert.ok(checked.items.every(item => item.channels.includes('naver')));
  const board = date => read('/api/shipping/board?date=' + date);
  assert.equal((await board(workDate)).fulfillment.completedBoxCount, 18);
  const outstandingIds = [waitingNaver.id, waitingCoupang.id];
  const list = date => read('/api/dispatch-completion?date=' + date);
  const complete = (boxIds, completed, status = 200) => read('/api/dispatch-completion', status, 'PATCH', { boxIds, completed });
  assert.equal((await read(logenPath + workDate + '&format=summary')).boxCount, 2);
  await complete([registrations.dispatchBoxes[0].id], false, 409);
  await complete([waitingNaver.id], true, 409);
  assert.equal((await board(workDate)).fulfillment.completedBoxCount, 18);

  // Model an original box registered before completion tracking was installed.
  db.prepare('DELETE FROM order_dispatch_completions WHERE dispatch_box_id = ?').run(waitingNaver.id);

  t.mock.timers.setTime(Date.parse(nextDay + 'T02:00:00.000Z'));
  assert.equal((await board(nextDay)).fulfillment.awaitingConfirmationBoxCount, 0);
  await read(`/api/invoices/${run.run.id}/check`, 200, 'POST', {});
  const next = await board(nextDay);
  assert.equal(next.fulfillment.boxCount, 2);
  assert.equal(next.fulfillment.carriedOverBoxCount, 2);
  assert.equal(next.fulfillment.awaitingConfirmationBoxCount, 0);
  assert.deepEqual(next.fulfillment.boxes.map(box => [box.id, box.tracking.number, box.carriedOver]),
    [[waitingNaver.id, issued[18][0], true], [waitingCoupang.id, issued[19][0], true]]);
  const queued = (await read(queuePath)).dispatchBoxes;
  assert.deepEqual(queued.map(box => box.id).sort(), outstandingIds.sort());
  assert.deepEqual(queued.map(box => [box.canCheckNaver, box.canComplete]), [[true, false], [false, true]]);
  assert.deepEqual((await read('/api/dispatch-completion?pending=1')).boxes.map(box => box.id).sort(), outstandingIds.sort());
  assert.equal(next.registered.totalBoxCount, 0);
  assert.equal((await request(logenPath + nextDay)).status, 404);
  const manualTarget = (await list(nextDay)).boxes.find(box => box.id === waitingCoupang.id);
  assert.ok(manualTarget.canComplete);
  assert.equal(manualTarget.tracking.number, issued[19][0]);
  assert.deepEqual(manualTarget.channels.map(x => x.provider), ['coupang']);
  const naverCheck = `/api/dispatch-completion/${waitingNaver.id}/naver-check`;
  assert.equal((await read(naverCheck, 200, 'POST', {})).status, 'pending');
  await complete([waitingCoupang.id], true);
  assert.deepEqual((await board(nextDay)).fulfillment.boxes.map(box => box.id), [waitingNaver.id]);
  assert.deepEqual((await read(queuePath)).dispatchBoxes.map(box => box.id), [waitingNaver.id]);
  assert.ok((await list(nextDay)).boxes.some(box => box.id === waitingCoupang.id && box.canUndo));
  await complete([waitingCoupang.id], false);
  assert.deepEqual((await board(nextDay)).fulfillment.boxes.map(box => box.id), outstandingIds);
  assert.deepEqual((await read(queuePath)).dispatchBoxes.map(box => box.id).sort(), outstandingIds);

  t.mock.timers.setTime(Date.parse(nextDay + 'T14:55:00.000Z'));
  assert.deepEqual(await scheduledNaverCheck(), { eligible: 1, complete: 0, pending: 1, conflict: 0, skipped: 0, failed: 0 });

  t.mock.timers.setTime(Date.parse(later + 'T14:54:59.000Z'));
  assert.equal((await board(later)).fulfillment.awaitingConfirmationBoxCount, 0);
  remoteTracking.set(products.at(-1).productOrderId, issued[18][0]);
  const query = naver.queryProductOrders;
  const queried = [];
  naver.queryProductOrders = ids => { queried.push(ids); return query(ids); };
  assert.equal(await scheduledNaverCheck(), null);
  assert.deepEqual(queried, []);
  t.mock.timers.setTime(Date.parse(later + 'T14:55:00.000Z'));
  assert.deepEqual(await scheduledNaverCheck(), { eligible: 1, complete: 1, pending: 0, conflict: 0, skipped: 0, failed: 0 });
  assert.deepEqual(queried, [[products.at(-1).productOrderId]]);
  assert.equal(await scheduledNaverCheck(), null);
  assert.deepEqual((await read(queuePath)).dispatchBoxes.map(box => box.id), [waitingCoupang.id]);
  assert.deepEqual((await board(later)).fulfillment.boxes.map(box => box.id), [waitingCoupang.id]);
  await complete([waitingCoupang.id], true);
  const done = await board(later);
  assert.equal(done.fulfillment.boxCount, 0);
  assert.equal(done.fulfillment.completedBoxCount, 0);
  assert.deepEqual(done.fulfillment.groups, []);
  assert.equal((await board(workDate)).fulfillment.completedBoxCount, 20);
  naver.queryProductOrders = async () => [];
  const missing = await read(`/api/invoices/${run.run.id}/check`, 200, 'POST', {});
  assert.equal(missing.fileActions.pendingCount, 0);
  assert.ok(missing.items.every(item => item.registrationPrecheck === 'failed'));
  assert.equal((await board(later)).fulfillment.totalBoxCount, 0);
  assert.equal((await board(workDate)).fulfillment.completedBoxCount, 20);
  const [, reference, receiver] = issued[19];
  await uploadFiles(request, workDate, naverWorkbook(products), courierWorkbook([...issued, ['45679999020', reference, receiver]]));
  const reviewed = await read(managementPath + workDate);
  assert.deepEqual(reviewed.dispatchBoxes.find(box => box.id === waitingCoupang.id).tracking, { needsReview: true });
});

test('배송지가 다른 분리 상자는 각 송장을 검증하고 파일에서 먼저 나온 송장을 대표로 쓴다', async t => {
  const product = { ...order(9, '가상 네이버 09'), quantity: 2 };
  Object.assign(product.sourcePayload.content.productOrder, { remainQuantity: 2, remainProductAmount: 18000 });
  const naver = { listNewOrders: async () => ({ orders: [product] }), queryProductOrders: pendingNaverOrders([product]) };
  const { request } = await boot(t, naver);
  const json = (method, data) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const read = async (path, options, status = 200) => JSON.parse(await responseBytes(await request(path, options), status));
  const packingPath = '/api/order-intake/packing';

  await read('/api/order-intake/collect', json('POST', {}));
  const initial = await read(packingPath);
  const [{ id }] = initial.orders;
  const packed = await read(packingPath, json('PATCH', { expectedVersion: initial.version, removeBoxIds: [],
    boxes: Array.from({ length: 2 }, () => ({ items: [{ orderItemId: id, quantity: 1 }] })) }));
  assert.ok(packed.boxes.every(box => box.canEditDelivery));
  const [first, second] = packed.boxes;
  const shipping = { recipient: '가상 분리 수취인', phone: '010-0000-1209', baseAddress: '경기 성남시 분당구 가상길 9',
    detailedAddress: '909호', postalCode: '13579', memo: '문 앞 요청' };
  const override = (box, version) => read(`${packingPath}/boxes/${box.id}/delivery`, json('PATCH', { expectedVersion: version, shipping }));
  const revised = await override(second, packed.version);
  assert.notEqual(revised.version, packed.version);
  assert.deepEqual(revised.boxes.find(box => box.id === first.id).shipping, first.shipping);
  const changed = revised.boxes.find(box => box.id === second.id);
  assert.deepEqual(Object.fromEntries(Object.keys(shipping).map(field => [field, changed.shipping[field]])), shipping);
  assert.deepEqual(changed.items, second.items);
  assert.equal(changed.needsReview, false);
  const { orders: [savedOrder] } = await read('/api/order-intake?view=management');
  assert.deepEqual([savedOrder.recipient, savedOrder.shipping.phone, savedOrder.shipping.baseAddress, savedOrder.shipping.detailedAddress],
    [recipient, phone, baseAddress, detailedAddress]);

  const dispatched = await read('/api/order-intake/dispatch', json('POST', { expectedVersion: revised.version,
    boxIds: [first.id, second.id], orderItemIds: [] }));
  const { date } = dispatched;
  assert.equal(dispatched.registeredQuantity, 2);
  const board = await read('/api/shipping/board?date=' + date);
  const shipments = board.registered.groups.flatMap(group => group.shipments);
  assert.deepEqual(shipments.map(box => [box.recipient, box.phone, box.neighborhood]).sort(), [
    [recipient, phone, '서울 강남구'], [shipping.recipient, shipping.phone, '경기 성남시 분당구'],
  ].sort());

  const [headers, ...boxes] = workbookRows(await responseBytes(await request('/api/shipping/logen-export?date=' + date), 200));
  const map = row => Object.fromEntries(headers.map((name, index) => [name, row[index]]));
  const exports = boxes.map(map);
  const labelFields = row => [row['송화주'], row['전화번호'], row['주소'], row['우편번호'], row['가격'], row['체결번호']];
  assert.deepEqual(exports.map(labelFields).sort(), [
    [recipient, phone, address, shippingAddress.zipCode, '9000', product.orderId],
    [shipping.recipient, shipping.phone, `${shipping.baseAddress} ${shipping.detailedAddress}`, shipping.postalCode, '9000', product.orderId],
  ].sort());
  assert.equal(boxes.find(row => row[0] === shipping.recipient)[6], shipping.memo);
  const trackingNumbers = ['45670000111', '45670000112'];
  const labels = exports.sort((a, b) => b['주문번호'].localeCompare(a['주문번호']))
    .map((row, index) => [trackingNumbers[1 - index], row['주문번호'], row['송화주'], row['전화번호'], row['주소']]);
  assert.ok(labels[0][1] > labels[1][1]);
  const upload = parcels => uploadFiles(request, date, naverWorkbook([product]), courierWorkbook(parcels));
  const missing = await upload(labels.slice(1));
  assert.equal(missing.fileActions.create, false);

  const imported = await upload(labels);
  const [representative] = labels[0];
  assert.equal(imported.trackingReview.pendingCount, 0);
  assert.equal(imported.fileActions.create, false);
  assert.equal(imported.items[0].trackingNumber, representative);
  const invoicePath = '/api/invoices/' + imported.run.id;
  assert.deepEqual(imported.items[0].physicalShipments.map(parcel => [parcel.trackingNumber, parcel.valid]).sort(),
    trackingNumbers.map(number => [number, true]));
  const ready = await checkNaver(request, invoicePath);
  const excel = workbookRows(await responseBytes(await request(invoicePath + '/file',
    json('POST', { expectedVersion: ready.viewVersion, mode: 'auto' })), 200));
  assert.deepEqual(excel.slice(1).map(row => [row[0], row[3]]), [[product.productOrderId, representative]]);

  const mismatch = await upload(labels.map((label, index) => [...label.slice(0, 2), ...labels[1 - index].slice(2)]));
  assert.ok(mismatch.issues.some(issue => issue.kind === 'box_recipient_mismatch' && issue.blocking));
  assert.ok(mismatch.issues.some(issue => issue.kind === 'dispatch_contact_conflict' && issue.blocking));
  assert.equal(mismatch.fileActions.create, false);
});

test('가상 주문 수집부터 네이버 송장 엑셀까지 합배송·분리배송과 상세주소 없는 주문의 수동 취소·복원을 검증한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-27T03:00:00Z') });
  const combined = [order(30, '가상 쿠션'), order(31, '가상 방수커버')];
  const split = { ...order(32, '가상 분리 쿠션', '2026112712345032'), quantity: 2 };
  const extra = order(33, '가상 취소 주문', '2026112712345033');
  extra.sourcePayload.content.productOrder.shippingAddress = { name: recipient, tel1: phone, baseAddress, zipCode: '01234' };
  const products = [...combined, split, extra];
  const naver = { listNewOrders: async () => ({ orders: products }), queryProductOrders: pendingNaverOrders(products) };
  const { request } = await boot(t, naver);
  const base = '/api/order-intake', packingPath = base + '/packing';
  const json = (method, value) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  const read = async (path, options, status = 200) => JSON.parse(await responseBytes(await request(path, options), status));
  await read(base + '/collect', json('POST', {}));
  const collected = await read(base + '?view=management');
  assert.deepEqual(collected.orders.map(item => [item.productOrderId, item.quantity]).sort(), products.map(item => [item.productOrderId, item.quantity]).sort());
  const byProduct = new Map(collected.orders.map(item => [item.productOrderId, item]));
  const member = item => ({ orderItemId: byProduct.get(item.productOrderId).id, quantity: 1 });
  const initial = await read(packingPath);
  assert.equal(initial.orders.find(item => item.id === member(extra).orderItemId).destinationReady, true);
  const packed = await read(packingPath, json('PATCH', { expectedVersion: initial.version, removeBoxIds: [], boxes: [
    { items: combined.map(member) }, { items: [member(split)] }, { items: [member(split)] },
  ] }));
  const [shared, splitA, splitB] = packed.boxes;
  assert.deepEqual(shared.items.map(item => item.orderItemId).sort(), combined.map(item => member(item).orderItemId).sort());
  const alternate = { recipient: '가상 분리 수취인', phone: '010-0000-9032', baseAddress: '경기 성남시 가상길 32', detailedAddress: '302호' };
  await read(`${packingPath}/boxes/${splitB.id}/delivery`, json('PATCH', { expectedVersion: packed.version, shipping: alternate }));

  const extraOrder = byProduct.get(extra.productOrderId);
  const toggle = (item, canceled) => read(`${base}/orders/${item.id}/cancellation`, json('PATCH', { expected: item.reviewVersion, canceled }));
  const { order: canceled } = await toggle(extraOrder, true);
  assert.equal(canceled.manuallyCanceled, true);
  const dispatch = async (boxIds, orderItemIds, status) => read(base + '/dispatch', json('POST', {
    expectedVersion: (await read(packingPath)).version, boxIds, orderItemIds,
  }), status);
  const boxIds = [shared.id, splitA.id, splitB.id];
  await dispatch(boxIds, [extraOrder.id], 409);
  const dispatched = await dispatch(boxIds, []);
  const { date } = dispatched;
  assert.equal(date, '2026-11-27');
  assert.deepEqual([dispatched.registeredCount, dispatched.registeredQuantity], [3, 4]);
  assert.equal((await read('/api/shipping/board?date=' + date)).registered.boxCount, 3);

  const logen = async () => {
    const [headers, ...rows] = workbookRows(await responseBytes(await request('/api/shipping/logen-export?date=' + date), 200));
    return rows.map(row => Object.fromEntries(headers.map((header, index) => [header, row[index]])));
  };
  const exported = await logen();
  assert.equal(exported.length, 3);
  assert.ok(exported.every(row => row['체결번호'] !== extra.orderId));
  const sharedRow = exported.find(row => row['체결번호'] === combined[0].orderId);
  for (const item of combined) assert.ok(sharedRow['원상품명'].includes(item.productName));
  const splitRows = exported.filter(row => row['체결번호'] === split.orderId);
  assert.deepEqual(splitRows.map(row => [row['송화주'], row['전화번호'], row['주소']]), [
    [recipient, phone, address], [alternate.recipient, alternate.phone, `${alternate.baseAddress} ${alternate.detailedAddress}`],
  ]);
  assert.equal(new Set(exported.map(row => row['주문번호'])).size, 3);
  const label = (tracking, row) => [tracking, row['주문번호'], row['송화주'], row['전화번호'], row['주소']];
  const [sharedNumber, laterNumber, firstNumber, restoredNumber] = ['45670000301', '45670000302', '45670000303', '45670000304'];
  const issued = [label(firstNumber, splitRows[1]), label(sharedNumber, sharedRow), label(laterNumber, splitRows[0])];
  const upload = (items, parcels) => uploadFiles(request, date, naverWorkbook(items), courierWorkbook(parcels));
  const imported = await upload([...combined, split], issued);
  assert.deepEqual(imported.items.filter(item => combined.some(product => product.productOrderId === item.productOrderId))
    .map(item => [item.internalId, item.trackingNumber]), Array(2).fill([sharedRow['주문번호'], sharedNumber]));
  const splitItem = imported.items.find(item => item.productOrderId === split.productOrderId);
  assert.deepEqual(splitItem.physicalShipments.map(parcel => [parcel.internalId, parcel.trackingNumber, parcel.valid]).sort(),
    [[splitRows[0]['주문번호'], laterNumber, true], [splitRows[1]['주문번호'], firstNumber, true]]);
  assert.equal(splitItem.trackingNumber, firstNumber);
  const rows = bytes => workbookRows(bytes).slice(1).map(row => [row[0], row[3]]);
  const create = async view => {
    const route = '/api/invoices/' + view.run.id;
    const ready = await checkNaver(request, route);
    return responseBytes(await request(route + '/file', json('POST', { expectedVersion: ready.viewVersion, mode: 'auto' })), 200);
  };
  const expected = [...combined.map(item => [item.productOrderId, sharedNumber]), [split.productOrderId, firstNumber]];
  const archived = await create(imported);
  assert.deepEqual(rows(archived), expected);

  assert.equal((await toggle(canceled, false)).order.manuallyCanceled, false);
  assert.equal((await dispatch([], [extraOrder.id])).registeredQuantity, 1);
  const restored = await logen();
  assert.equal(restored.length, 4);
  const restoredRow = restored.find(row => row['체결번호'] === extra.orderId);
  assert.equal(restoredRow['주소'], baseAddress);
  const complete = await upload(products, [...issued, label(restoredNumber, restoredRow)]);
  assert.deepEqual(rows(await create(complete)), [...expected, [extra.productOrderId, restoredNumber]]);
  assert.notEqual(complete.run.id, imported.run.id);
  const preserved = await responseBytes(await request(`/api/invoices/${imported.run.id}/download`), 200);
  assert.ok(preserved.equals(archived), '보관 엑셀의 바이트가 기존과 같아야 합니다.');
});

test('디스코드에서 27일 실패 작업을 다시 요청하면 보관 원본으로만 26건 엑셀을 만들고 기존 파일과 검토를 보존한다', async t => {
  const date = '2026-11-27', password = 'synthetic-naver-excel-password';
  const requestText = '27일 실패한 송장 작업 다시 매칭하고 네이버 등록 상태를 확인해서 미등록 엑셀 만들어줘';
  const scope = { guildId: '111111111111111111', channelId: '222222222222222222', userId: '333333333333333333' };
  const config = { secret: 'registered-dispatch-test-key', guildId: scope.guildId, channelIds: [scope.channelId],
    userIds: [scope.userId], plainMessageChannelIds: [scope.channelId], publicOrigin: 'https://system0.example' };
  const products = Array.from({ length: 26 }, (_, index) => {
    const suffix = String(index + 1).padStart(2, '0');
    return order(suffix, '가상 배송 상품 ' + suffix, '20261127123460' + suffix);
  });
  const labels = products.map((_, index) => [String(45670001001 + index), dispatchReference(date, index + 1)]);
  const archiveOrder = order(98, '보존할 기존 작업 상품', legacyOrderId);
  const naver = { listNewOrders: async () => ({ orders: products }), queryProductOrders: pendingNaverOrders([...products, archiveOrder]) };
  let failedId, rematchedId, modelCalls = 0;
  const client = { responses: { create: async request => {
    modelCalls++;
    const user = JSON.parse(request.input[0].content);
    assert.equal(user.text, requestText);
    assert.equal(user.attachments, undefined);
    assert.ok(!JSON.stringify(request.input).includes(password));
    const outputs = request.input.filter(entry => entry.type === 'function_call_output').map(entry => JSON.parse(entry.output));
    let name, args;
    if (!outputs.length) {
      name = 'list_invoice_runs'; args = { date };
    } else if (outputs.length === 1) {
      assert.equal(outputs[0].ok, true);
      const source = outputs[0].runs.find(run => run.sourceDate === date && run.generatedAt === null);
      assert.equal(source?.runId, failedId);
      name = 'rematch_invoice_files'; args = { runId: source.runId };
    } else if (outputs.length === 2) {
      const result = outputs[1];
      assert.equal(result.ok, true);
      assert.equal(result.sourceRunId, failedId);
      assert.equal(result.fileActions.create, false);
      assert.notEqual(result.runId, failedId);
      rematchedId = result.runId;
      name = 'check_invoice_registration'; args = { runId: rematchedId, date, includeCarryover: false };
    } else if (outputs.length === 3) {
      assert.equal(outputs[2].ok, true);
      assert.equal(outputs[2].fileActions.pendingCount, products.length);
      name = 'get_invoice_file'; args = { runId: rematchedId, mode: 'export' };
    } else {
      assert.equal(outputs.length, 4);
      assert.equal(outputs[3].attached, true);
      return { output: [], output_text: '저장된 두 원본으로 네이버 엑셀을 만들었습니다.' };
    }
    assert.ok(request.tools.some(tool => tool.name === name), '공용 업무 도구를 모델에 제공해야 합니다.');
    return { output: [{ type: 'function_call', id: 'fc_' + modelCalls, call_id: 'call_' + modelCalls,
      name, arguments: JSON.stringify(args) }] };
  } } };
  const { db, request, baseUrl } = await boot(t, naver, { client, discordConfig: config });
  const json = (method, data) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const legacy = importFiles(db, [file('상품명 정리 주문.xlsx', [
    ['원상품명', '주문번호', '체결번호', '송화주', '전화번호', '주소', '수량', '쇼핑몰'],
    [archiveOrder.productName, legacyRef, archiveOrder.orderId, recipient, phone, address, 1, '네이버'],
  ])]);
  db.prepare('UPDATE batches SET created_at = ? WHERE id = ?').run('2026-11-26T01:00:00.000Z', legacy.batch.id);
  const archived = await uploadFiles(request, '2026-11-26', naverWorkbook([archiveOrder]), courierWorkbook([[legacyTracking, legacyRef]]));
  const archiveRoute = '/api/invoices/' + archived.run.id;
  const archiveReady = await checkNaver(request, archiveRoute);
  const archive = await responseBytes(await request(archiveRoute + '/file', json('POST', { mode: 'auto', expectedVersion: archiveReady.viewVersion })), 200);
  const beforeUpload = naverWorkbook(products);
  const encrypted = { ...beforeUpload, buffer: officeCrypto.encrypt(beforeUpload.buffer, { password }) };
  const failed = await uploadFiles(request, date, encrypted, courierWorkbook(labels), password);
  failedId = failed.run.id;
  const failureRoute = '/api/invoices/' + failedId;
  assert.equal(failed.currentSummary.connected, 0);
  assert.equal(failed.fileActions.create, false);
  const reviewed = JSON.parse(await responseBytes(await request(failureRoute + '/items', json('PATCH', {
    expectedVersion: failed.viewVersion, changes: [{ id: failed.items[0].id, decision: 'hold', note: '다시 확인할 첫 번째 상품' }],
  })), 200));
  assert.equal(reviewed.items[0].note, '다시 확인할 첫 번째 상품');
  const snapshot = id => [db.prepare('SELECT * FROM invoice_runs WHERE id = ?').get(id),
    db.prepare('SELECT * FROM invoice_items WHERE run_id = ? ORDER BY id').all(id),
    db.prepare('SELECT * FROM invoice_files WHERE run_id = ? ORDER BY id').all(id),
    db.prepare('SELECT * FROM invoice_revisions WHERE item_id IN (SELECT id FROM invoice_items WHERE run_id = ?) ORDER BY id').all(id)];
  const savedFailure = snapshot(failedId), savedArchive = snapshot(archived.run.id);

  await collectOrderIntake(db, { naver });
  const packing = getOrderPacking(db);
  const orderItemIds = products.map(product => packing.orders.find(item => item.productOrderId === product.productOrderId).id);
  assert.equal(registerOrderDispatch(db, { expectedVersion: packing.version, boxIds: [], orderItemIds }).registeredCount, 26);
  db.prepare('UPDATE order_intake_snapshots SET recorded_at = ?').run(date + 'T05:00:00.000Z');
  db.prepare('UPDATE order_dispatch_boxes SET registered_at = ?').run(date + 'T06:00:00.000Z');
  const beforeRetry = db.prepare('SELECT count(*) AS n FROM invoice_runs').get().n;
  const missingPassword = await request(failureRoute + '/rematch', json('POST', {}));
  const passwordError = JSON.parse(await responseBytes(missingPassword, 400));
  assert.equal(passwordError.code, 'invoice_source_password_required');
  assert.match(passwordError.error, /암호/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM invoice_runs').get().n, beforeRetry);

  const calls = [];
  const handle = createDiscordHandler({ config: { ...config, baseUrl, naverPassword: password }, fetcher: (url, options) => {
    assert.equal(new URL(url).origin, baseUrl);
    calls.push([options?.method || 'GET', new URL(url).pathname]);
    return fetch(url, options);
  } });
  const result = await handle({ ...scope, id: '555555555555555555', botMessageId: '666666666666666666', kind: 'message', text: requestText });
  assert.equal(modelCalls, 5, result.content);
  assert.equal(result.files?.length, 1, result.content);
  assert.ok(calls.some(call => call[0] === 'POST' && call[1] === failureRoute + '/rematch'));
  assert.ok(calls.some(call => call[0] === 'POST' && call[1] === '/api/invoices/' + rematchedId + '/check'));
  assert.ok(!calls.some(call => call[1] === '/api/invoices/import'));
  const output = result.files[0].attachment;
  const excel = workbookRows(Buffer.from(output));
  assert.deepEqual(excel[0], ['상품주문번호', '배송방법', '택배사', '송장번호']);
  assert.deepEqual(excel.slice(1).map(row => [row[0], row[3]]), products.map((item, index) => [item.productOrderId, labels[index][0]]));
  const retried = await request(failureRoute + '/rematch', json('POST', { naverPassword: password }));
  assert.ok(retried.ok, await retried.clone().text());
  assert.equal((await retried.json()).run.id, rematchedId);
  assert.equal(db.prepare('SELECT count(*) AS n FROM invoice_runs').get().n, beforeRetry + 1);
  const history = JSON.parse(await responseBytes(await request('/api/invoices/drafts?date=' + date + '&includeHistory=true'), 200));
  assert.ok(history.drafts.some(draft => draft.id === failedId));
  assert.deepEqual(await responseBytes(await request('/api/invoices/' + rematchedId + '/download'), 200), output);
  assert.deepEqual(await responseBytes(await request(archiveRoute + '/download'), 200), archive);
  assert.deepEqual(snapshot(failedId), savedFailure);
  assert.deepEqual(snapshot(archived.run.id), savedArchive);
});
