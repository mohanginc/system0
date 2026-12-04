import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = name => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
const packingSource = read('order-packing.js').replace(/^export /gm, '');
const exchangeSource = read('order-exchange.js').replace(/^export /gm, '');
const intakeSource = read('order-intake.js').replace(/^import .*\n/gm, '');
const isChannelHeading = row => row.classList.contains('intake-channel-row');

class Node {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.dataset = {};
    this.classes = new Set();
    this.listeners = {};
    this.classList = {
      add: (...names) => names.forEach(name => this.classes.add(name)),
      contains: name => this.classes.has(name),
      toggle: (name, value) => value ? this.classes.add(name) : this.classes.delete(name),
    };
  }
  set className(value) { this.classes = new Set(value.split(' ')); }
  set textContent(value) { this.text = value ?? ''; this.children = []; }
  get textContent() { return (this.text || '') + this.children.map(child => child.textContent).join(' '); }
  get cells() { return this.children; }
  append(...nodes) { this.children.push(...nodes.flatMap(node => node.tagName === 'fragment' ? node.children : [node])); }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  insertCell() {
    const cell = new Node('td');
    cell.cellIndex = this.children.length;
    this.append(cell);
    return cell;
  }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  setAttribute() {}
  focus() { this.focused = true; }
  select() {}
  querySelector() { return null; }
}

function render(orders, boxes, { packingOrders = orders, scopeOrderIds, dispatchBoxes = [], fetch } = {}) {
  const nodes = new Map();
  const get = id => {
    const rows = nodes.get('intake-rows');
    const rendered = rows && descendants(rows, node => node.id === id)[0];
    if (rendered) return rendered;
    if (!nodes.has(id)) nodes.set(id, new Node('div'));
    return nodes.get(id);
  };
  get('intake-table').tHead = { rows: [{ cells: ['채널', '원본', '정리', '수량', '상태', '상자에 담기'].map(textContent => ({ textContent })) }] };
  const context = vm.createContext({ document: { getElementById: get, createElement: tag => new Node(tag),
    createDocumentFragment: () => new Node('fragment'), querySelectorAll: () => [] },
    window: { confirm: () => true }, AbortSignal, URLSearchParams, File, FormData, crypto: { randomUUID },
    Option: class extends Node {
      constructor(text, value) { super('option'); this.textContent = text; this.value = value; }
    }, fetch, orders, boxes, packingOrders, scopeOrderIds, dispatchBoxes });
  const end = intakeSource.indexOf('\ninitIntakeFreeze();');
  assert.ok(end > 0);
  vm.runInContext(`const { createPackingEditor, orderNumber } = (() => {
      ${packingSource}
      return { createPackingEditor, orderNumber };
    })();
    const { createExchangeManager } = (() => {
      ${exchangeSource}
      return { createExchangeManager };
    })();
    ${intakeSource.slice(0, end)}
    ordersData = { orders, dispatchBoxes, summary: {} };
    editor.setState({ orders: packingOrders, boxes }, scopeOrderIds);`, context);
  const readOrders = () => get('intake-rows').children.filter(row => !isChannelHeading(row));
  return { rows: readOrders(), count: get('row-count').textContent, get, readOrders, run: code => vm.runInContext(code, context),
    rerender(nextOrders) {
      context.nextOrders = nextOrders;
      vm.runInContext('ordersData = { ...ordersData, orders: nextOrders }; renderOrders();', context);
      return readOrders();
    } };
}

const order = (id, quantity, allocatedQuantity) => ({ id, provider: 'naver', productOrderId: `test-order-${id}`, quantity,
  allocatedQuantity, state: 'pending', destinationReady: true, namingStatus: 'confirmed', skuBarcode: '0000000000000', cleanedName: `상품 ${id}` });
const box = (id, ...items) => ({ id, items: items.map(([orderItemId, quantity]) => ({ orderItemId, quantity })) });
const descendants = (node, predicate) => [node, ...node.children.flatMap(child => descendants(child, predicate))].filter(predicate);
const orderRows = (rows, id) => rows.filter(row => row.cells[0].textContent.includes(`test-order-${id}`));
const badges = rows => rows.flatMap(row => descendants(row, el => el.classList.contains('pack-kind')).map(el => el.textContent));

test('주문 수집과 파일 업로드는 기본 날짜를 갱신하고 직접 지정한 날짜는 유지한다', async t => {
  for (const action of ['collect', 'naver-file', 'coupang']) {
    await t.test(action, async () => {
      const workDates = [];
      const isUpload = action !== 'collect';
      const { get, run } = render([], [], { fetch: async (route, options) => {
        if (route === '/api/order-intake/' + action) {
          workDates.push(isUpload ? options.body.get('workDate') : JSON.parse(options.body).workDate);
        }
        return { ok: true, json: async () => ({ orders: [], boxes: [], summary: {},
          collection: { added: 0, updated: 0, unchanged: 0 } }) };
      } });
      const date = get('collection-date');
      const today = run('koreaToday()');
      const collect = () => run(`runIntake('${action}', ${isUpload ? "{ file: new File([], '가상주문.xlsx') }" : '{}'})`);
      date.reportValidity = () => true;
      date.value = '2025-12-01';
      await collect();
      assert.equal(date.value, today);
      date.value = '2025-12-02';
      date.listeners.input({ currentTarget: date });
      await collect();
      assert.equal(date.value, '2025-12-02');
      assert.deepEqual(workDates, [today, '2025-12-02']);
    });
  }
});

test('수동 주문 폼에서 등록 상품과 임의 세트를 선택하고 실패 후 같은 요청으로 다시 저장한다', async () => {
  const barcode = '8800000000003', workDate = '2025-12-01', writes = [], saved = [], gets = [];
  const ok = value => ({ ok: true, json: async () => value });
  const api = async (route, options) => {
    if (route === '/api/products') return ok({ products: [{ barcode, name: '등록 바코드 상품' }, { barcode: '8800000000010', name: '다른 상품' }] });
    if (route === '/api/order-intake/manual') {
      const body = JSON.parse(options.body);
      writes.push(body);
      if (writes.length === 1) throw new Error('연결이 끊겼습니다.');
      const item = { ...order(saved.length + 1, body.product.quantity, 0), provider: 'manual', orderId: `M-${saved.length + 1}`,
        workDate: body.workDate, shipping: body.shipping, cleanedName: body.product.name || '등록 바코드 상품',
        skuBarcode: body.product.barcode ?? null, financial: { paymentAmount: body.paymentAmount } };
      saved.push(item);
      return ok({ order: item });
    }
    gets.push(route);
    if (route === '/api/order-intake/packing') return ok({ orders: saved, boxes: [] });
    return ok({ orders: saved, summary: {} });
  };
  const { get, readOrders, run } = render([], [], { fetch: api });
  const value = (id, text) => { get(id).value = text; };
  get('collection-date').reportValidity = () => true;
  value('collection-date', workDate);
  get('manual-order-form').reset = () => {
    for (const name of ['product-query', 'product-barcode', 'detailed-address', 'postal-code']) value(`manual-${name}`, '');
    value('manual-product-kind', 'barcode');
  };
  const dialog = get('manual-order-dialog');
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const submit = () => run('saveManualOrder({ preventDefault() {} })');
  const fill = () => {
    value('manual-recipient', '  가상 수취인  ');
    value('manual-phone', '0500-0000-0001');
    value('manual-base-address', '서울특별시 가상구');
    value('manual-memo', '문 앞');
    get('manual-product-quantity').valueAsNumber = 1;
    get('manual-payment-amount').valueAsNumber = 20000;
  };

  await run('openManualOrder()');
  assert.ok(dialog.open);
  assert.ok(get('manual-order-date').textContent.includes(workDate));
  value('manual-product-query', '등록바코드');
  run('showManualProducts()');
  assert.deepEqual(get('manual-product-barcode').children.map(option => option.value), ['', barcode]);
  value('manual-product-query', barcode);
  run('showManualProducts()');
  assert.deepEqual(get('manual-product-barcode').children.map(option => option.value), ['', barcode]);
  value('manual-product-barcode', barcode);
  fill();
  await submit();
  assert.ok(dialog.open);
  assert.equal(get('manual-recipient').value, '  가상 수취인  ');
  assert.equal(get('manual-order-error').hidden, false);
  await submit();
  assert.equal(dialog.open, false);
  assert.deepEqual(writes[0], writes[1]);
  assert.deepEqual(writes[1].product, { barcode, quantity: 1 });
  assert.equal(writes[1].shipping.recipient, '가상 수취인');
  assert.deepEqual(gets, [`/api/order-intake?workDate=${workDate}&view=management`, '/api/order-intake/packing']);
  assert.match(readOrders()[0].cells[0].textContent, /수동 주문.*입금 20,000원/);

  await run('openManualOrder()');
  value('manual-product-kind', 'name');
  run('switchManualProductKind()');
  assert.ok(get('manual-product-barcode').disabled);
  assert.ok(!get('manual-product-name').disabled);
  value('manual-product-name', '쿠션 + 손수건 세트');
  fill();
  await submit();
  assert.deepEqual(writes[2].product, { name: '쿠션 + 손수건 세트', quantity: 1 });
  assert.notEqual(writes[2].requestId, writes[1].requestId);
  assert.match(readOrders()[1].cells[4].textContent, /바코드 없음/);
});

test('직접 교환은 출고한 원주문에서 상자 배송지를 선택하고 회수와 입출금을 공용 API로 저장한다', async () => {
  const source = { ...order(1, 0, 0), orderId: '원주문번호', registeredQuantity: 2, exchangeEligible: true };
  const boxes = [17, 18].map(id => ({ ...box(id, [source.id, 1]), shipping: {
    recipient: '가상 수취인', phone: '0500-0000-0001', baseAddress: '서울특별시 가상구', detailedAddress: `가상동 ${id}호`, memo: '이전 배송 메모',
  } }));
  boxes[1].dispatchNumber = '20261202-001';
  const child = { ...order(10, 1, 0), orderId: '교환번호', provider: 'manual', exchangeId: 3,
    exchangeOriginalOrderId: source.orderId, exchangeOriginalProductOrderId: source.productOrderId, exchangeAwaitingReturn: true };
  const writes = [];
  let exchange = { id: child.exchangeId, orderId: child.orderId, originalOrderId: source.orderId, productName: '가상 교환 세트',
    workDate: '2025-12-01', quantity: 1, registeredQuantity: 0, releaseMode: 'after_return', reason: '옵션 변경',
    recovery: 'pending', version: '1', movements: [], dispatchBoxes: [] };
  const path = '/api/order-intake/exchanges';
  const api = async (route, options) => {
    const ok = value => ({ ok: true, json: async () => value });
    if (route === '/api/products') return ok({ products: [] });
    if (route === path + '/3' && !options.method) return ok({ exchange });
    if (route === path + '/settlement?month=2025-12') return ok({ productSalesAdjustment: -1000, shippingIncome: 2500, shippingExpense: 3000, movementCount: 3 });
    if (options.method) {
      const body = JSON.parse(options.body);
      writes.push({ route, body });
      if (route.endsWith('/recovery')) exchange = { ...exchange, recovery: body.recovery, version: '2' };
      if (route.endsWith('/movements')) exchange = { ...exchange, movements: [{ id: 1, version: '1', ...body }] };
      if (route.endsWith('/movements/1')) exchange = { ...exchange, movements: exchange.movements.map(movement => ({ ...movement, ...body, version: '2' })) };
      return ok({ exchange });
    }
    if (route === '/api/order-intake/packing') return ok({ orders: [child], boxes: [] });
    return ok({ orders: [child], summary: {} });
  };
  const { get, rows, readOrders, run } = render([source], [], { dispatchBoxes: boxes, fetch: api });
  const value = (id, text) => { get(id).value = text; };
  for (const id of ['manual-order-form', 'exchange-movement-form', 'exchange-tracking-form']) get(id).reset = () => {};
  for (const id of ['manual-order-dialog', 'exchange-management', 'exchange-settlement']) {
    get(id).showModal = () => { get(id).open = true; };
    get(id).close = () => { get(id).open = false; };
  }
  get('collection-date').reportValidity = () => true;
  value('collection-date', exchange.workDate);
  value('manual-product-query', '');
  const create = rows.flatMap(row => descendants(row, node => node.tagName === 'button' && node.textContent === '교환 출고 만들기'));
  assert.equal(create.length, 1);
  await create[0].listeners.click();
  assert.ok(get('exchange-origin-box').required);
  assert.deepEqual(get('exchange-origin-box').children.map(option => option.textContent),
    ['상자 선택', '상자 17 · 1개 · 가상동 17호', '출고 상자 20261202-001 · 1개 · 가상동 18호']);
  value('exchange-origin-box', '18');
  run('fillExchangeDestination()');
  assert.equal(get('manual-detailed-address').value, '가상동 18호');
  assert.equal(get('manual-memo').value, '');
  assert.ok(get('manual-payment-amount').disabled);
  value('manual-product-kind', 'name');
  value('manual-product-name', '가상 교환 세트');
  value('exchange-reason', exchange.reason);
  value('exchange-release-mode', 'after_return');
  get('manual-product-quantity').valueAsNumber = 1;
  await run('saveManualOrder({ preventDefault() {} })');
  assert.equal(writes[0].route, path);
  assert.deepEqual(writes[0].body.product, { name: '가상 교환 세트', quantity: 1 });
  assert.equal(writes[0].body.originalItemId, 1);
  assert.equal(writes[0].body.originalBoxId, 18);
  assert.equal(writes[0].body.shipping.detailedAddress, '가상동 18호');
  assert.ok(!Object.hasOwn(writes[0].body, 'paymentAmount'));
  const row = readOrders()[0];
  assert.match(row.cells[0].textContent, /직접 교환.*원주문/);
  assert.equal(descendants(row, node => node.tagName === 'a')[0].href, '/?orderNumber=test-order-1');
  const button = descendants(row, node => node.tagName === 'button' && node.textContent === '교환 관리')[0];
  exchange.dispatchBoxes = [{ id: 20, trackingNumber: '123456789000' }, { id: 21, dispatchNumber: '20261202-002' }];
  await button.listeners.click();
  assert.deepEqual(get('exchange-tracking-list').children.map(node => node.textContent),
    ['상자 20 · 123456789000', '출고 상자 20261202-002 · 송장 연결 전']);
  value('exchange-recovery', 'received');
  await get('exchange-recovery-form').listeners.submit({ preventDefault() {} });
  assert.deepEqual(writes[1], { route: path + '/3/recovery', body: { expectedVersion: '1', recovery: 'received' } });
  value('exchange-movement-kind', 'price_received');
  get('exchange-agreed-amount').valueAsNumber = 5000;
  value('exchange-settled-amount', '');
  value('exchange-settled-date', '');
  await get('exchange-movement-form').listeners.submit({ preventDefault() {} });
  assert.equal(writes[2].route, path + '/3/movements');
  assert.equal(writes[2].body.agreedAmount, 5000);
  assert.equal(writes[2].body.settledAmount, null);
  assert.match(get('exchange-movement-list').textContent, /상품 차액 수취.*5,000원.*처리 전/);
  const settle = descendants(get('exchange-movement-list'), node => node.tagName === 'button' && node.textContent === '처리 확인')[0];
  settle.listeners.click();
  value('exchange-settled-amount', '4500');
  get('exchange-settled-amount').valueAsNumber = 4500;
  value('exchange-settled-date', '2025-12-02');
  await get('exchange-movement-form').listeners.submit({ preventDefault() {} });
  assert.deepEqual(writes[3], { route: path + '/3/movements/1', body: { expectedVersion: '1', settledAmount: 4500, settledDate: '2025-12-02' } });
  assert.match(get('exchange-movement-list').textContent, /예정 5,000원.*실제 4,500원/);
  await run("exchangeManager.openSettlement('2025-12')");
  assert.equal(get('exchange-settlement-sales').textContent, '-1,000원');
  assert.equal(get('exchange-settlement-income').textContent, '2,500원');
  assert.equal(get('exchange-settlement-expense').textContent, '3,000원');
});

test('분리배송은 상자별 수량과 그룹을 표시하며 주문 건수나 편집 버튼을 중복시키지 않는다', () => {
  const { rows, count } = render([{ ...order(1, 3, 2), reviewVersion: '1' }, order(2, 1, 0), order(3, 1, 1), order(4, 2, 2)],
    [box(4, [1, 1]), box(5, [1, 1]), box(6, [3, 1], [4, 2])]);
  assert.equal(count, '4건');
  assert.equal(rows.length, 5);
  const split = orderRows(rows, 1);
  assert.equal(split.length, 2);
  assert.deepEqual(split.map(row => row.cells[3].textContent), ['1개', '1개']);
  assert.match(split[0].cells[5].textContent, /상자 4 · 1개/);
  assert.match(split[1].cells[5].textContent, /상자 5 · 1개/);
  assert.ok(split.every(row => row.classList.contains('pack-group-split')));
  assert.ok(split[0].classList.contains('pack-group-start'));
  assert.ok(split[1].classList.contains('pack-group-end'));
  assert.deepEqual(badges(split), ['분리배송']);
  assert.deepEqual(split.map(row => descendants(row.cells[2], el => el.classList.contains('intake-name-edit')).length), [1, 0]);
  assert.deepEqual(split.map(row => descendants(row.cells[4], el => el.classList.contains('intake-order-actions')).length), [1, 0]);
  assert.deepEqual(split.map(row => descendants(row, el => el.type === 'checkbox').length), [0, 1]);
  assert.match(split[1].cells[5].textContent, /미배정 1개/);
  const plain = orderRows(rows, 2);
  assert.equal(plain.length, 1);
  assert.deepEqual(badges(plain), []);
  const combined = [...orderRows(rows, 3), ...orderRows(rows, 4)];
  assert.deepEqual(badges(combined), ['합배송']);
  assert.ok(combined.every(row => row.classList.contains('pack-group') && !row.classList.contains('pack-group-split')));
  assert.ok(combined[0].classList.contains('pack-group-start'));
  assert.ok(combined[1].classList.contains('pack-group-end'));
});

test('네이버와 쿠팡 주문을 순서대로 묶고 여러 채널의 합배송과 수동 취소를 함께 표시한다', () => {
  const manuallyCanceled = { ...order(1, 2, 2), manuallyCanceled: true };
  const marketCanceled = { ...order(2, 0, 0), state: 'closed', canceled: true };
  const coupang = { ...order(3, 1, 0), provider: 'coupang', orderId: 'test-order-3' };
  const naverInMixedBox = order(4, 1, 1);
  const coupangInMixedBox = { ...order(5, 1, 1), provider: 'coupang', orderId: 'test-order-5' };
  const orders = [coupang, coupangInMixedBox, marketCanceled, manuallyCanceled, naverInMixedBox];
  const { count, get, rerender } = render(orders, [box(11, [1, 1]), box(12, [1, 1]), box(13, [4, 1], [5, 1])]);
  const all = get('intake-rows').children;
  const headings = all.filter(isChannelHeading);
  assert.equal(count, '5건');
  assert.deepEqual(headings.map(row => row.textContent.trim().replace(/^[NC]\s+/, '')), ['네이버', '쿠팡', '여러 판매채널 합배송']);
  assert.deepEqual(headings.slice(0, 2).map(row =>
    descendants(row, el => el.classList.contains('intake-channel-icon'))[0]?.textContent), ['N', 'C']);

  const naverRows = all.slice(all.indexOf(headings[0]) + 1, all.indexOf(headings[1]));
  const split = orderRows(naverRows, 1);
  assert.equal(split.length, 2);
  assert.ok(split[0].classList.contains('pack-group-start') && split[1].classList.contains('pack-group-end'));
  assert.ok(split.every(row => row.classList.contains('intake-manual-canceled')));
  assert.ok(!orderRows(naverRows, 2)[0].classList.contains('intake-manual-canceled'));

  const coupangRows = all.slice(all.indexOf(headings[1]) + 1, all.indexOf(headings[2]));
  assert.equal(coupangRows.length, 1);
  assert.equal(orderRows(coupangRows, 3).length, 1);
  const mixed = all.slice(all.indexOf(headings[2]) + 1);
  assert.equal(mixed.length, 2);
  assert.ok(mixed.every(row => row.classList.contains('pack-group-combined')));
  assert.ok(mixed[0].classList.contains('pack-group-start') && mixed[1].classList.contains('pack-group-end'));
  assert.equal(orderRows(mixed, 4).length, 1);
  assert.equal(orderRows(mixed, 5).length, 1);

  const restored = rerender(orders.map(item => item === manuallyCanceled ? { ...item, manuallyCanceled: false } : item));
  assert.ok(orderRows(restored, 1).every(row => !row.classList.contains('intake-manual-canceled')));
});

test('목록에서 이름만 저장하고 취소 또는 저장 충돌을 행에서 처리한다', async () => {
  let saved = { ...order(1, 1, 0), reviewVersion: '2', productName: '주문 원본 상품명', manualSkuBarcode: '0000000000000' };
  const writes = [];
  const api = async (route, options) => {
    if (options.method === 'PATCH') {
      const body = JSON.parse(options.body);
      writes.push({ route, body });
      if (body.expected !== saved.reviewVersion) {
        return { ok: false, status: 409, json: async () => ({ error: '주문 상태가 변경되었습니다.' }) };
      }
      saved = { ...saved, cleanedName: body.cleanedName, reviewVersion: '3' };
    } else if (route === '/api/order-intake/packing') {
      return { ok: true, json: async () => ({ orders: [saved], boxes: [] }) };
    } else assert.match(route, /^\/api\/order-intake\?view=management$/);
    return { ok: true, json: async () => ({ orders: [saved], summary: {} }) };
  };
  const { readOrders } = render([saved], [], { fetch: api });
  const cell = () => readOrders()[0].cells[2];
  const find = (parent, css) => descendants(parent, node => node.classList.contains(css))[0];
  const [summary, meta] = cell().children;
  assert.ok(summary.classList.contains('intake-name-summary'));
  assert.equal(summary.textContent, saved.cleanedName);
  assert.ok(meta.classList.contains('intake-name-meta'));
  assert.equal(find(meta, 'sku-barcode').textContent, saved.skuBarcode);
  assert.equal(find(meta, 'intake-name-edit').textContent, '수정');
  function edit(value) {
    find(cell(), 'intake-name-edit').listeners.click();
    const form = find(cell(), 'intake-name-editor');
    const input = find(form, 'intake-name-input');
    assert.equal(input.value, saved.cleanedName);
    input.value = value;
    input.listeners.input({ target: input });
    return form;
  }

  const discarded = edit('저장하지 않을 이름');
  descendants(discarded, node => node.tagName === 'button' && node.textContent === '취소')[0].listeners.click();
  assert.match(cell().textContent, /상품 1/);
  assert.equal(find(cell(), 'intake-name-editor'), undefined);
  assert.deepEqual(writes, []);

  const form = edit('  수정된 제품명  ');
  await form.listeners.submit({ preventDefault() {} });
  assert.deepEqual(writes, [{ route: '/api/order-intake/orders/1', body: { cleanedName: '수정된 제품명', expected: '2' } }]);
  assert.match(cell().textContent, /수정된 제품명.*0000000000000/);
  assert.match(readOrders()[0].cells[1].textContent, /주문 원본 상품명/);
  assert.equal(find(cell(), 'intake-name-editor'), undefined);

  const stale = edit('보관할 편집 내용');
  saved = { ...saved, cleanedName: '다른 곳에서 수정한 이름', reviewVersion: '4' };
  await stale.listeners.submit({ preventDefault() {} });
  assert.equal(saved.cleanedName, '다른 곳에서 수정한 이름');
  assert.equal(find(cell(), 'intake-name-input').value, '보관할 편집 내용');
  assert.equal(find(cell(), 'intake-name-error').hidden, false);
  assert.match(find(cell(), 'intake-name-error').textContent, /주문 상태가 변경되었습니다/);
});

test('상태 칸에서 주문 작업 버튼을 바로 누를 수 있고 취소 주문에는 복원과 삭제를 남긴다', () => {
  const pending = { ...order(1, 1, 0), reviewVersion: '2', canEditDelivery: true, canManuallyCancel: true };
  const canceled = { ...order(2, 1, 0), reviewVersion: '2', manuallyCanceled: true, canManuallyCancel: true };
  const { rows } = render([pending, canceled], []);
  const [active, inactive] = rows.map(row => {
    const groups = row.cells[4].children.filter(node => node.classList.contains('intake-order-actions'));
    assert.equal(groups.length, 1);
    const [actions] = groups;
    assert.equal(actions.tagName, 'div');
    assert.ok(actions.children.every(button => button.tagName === 'button'
      && button.classList.contains('intake-action') && !button.disabled && typeof button.listeners.click === 'function'));
    return actions.children.map(button => button.textContent).sort();
  });
  assert.deepEqual(active, ['바코드 연결', '배송 정보', '삭제', '수동 취소'].sort());
  assert.deepEqual(inactive, ['삭제', '취소 되돌리기'].sort());
  assert.equal(descendants(rows[1].cells[2], node => node.classList.contains('intake-name-edit')).length, 0);
});

test('분리된 상품이 다른 주문과 상자를 공유하면 해당 상자의 합배송도 표시한다', () => {
  const { rows } = render([order(1, 2, 2), order(2, 1, 1)], [box(4, [1, 1], [2, 1]), box(5, [1, 1])]);
  const split = orderRows(rows, 1);
  assert.deepEqual(badges(split), ['분리배송', '합배송']);
  assert.match(split[0].cells[5].textContent, /합배송/);
  assert.doesNotMatch(split[1].cells[5].textContent, /합배송/);
  assert.deepEqual(badges(orderRows(rows, 2)), ['합배송']);
});

test('포장 작업 바에서 수량을 확인하고 같은 배송지 상자를 만들며 저장 실패는 작업 바에 남긴다', async () => {
  const orders = [1, 2, 3].map(id => ({ ...order(id, 1, 0), availableQuantity: 1, destinationGroup: id < 3 ? 'A' : 'B' }));
  const requests = [];
  const { get, readOrders } = render(orders, [], { fetch: async (_route, options) => {
    requests.push(JSON.parse(options.body));
    return { ok: false, status: 409, json: async () => ({ error: '포장 상태가 변경되었습니다.' }) };
  } });
  const check = (id, value) => {
    const [control] = descendants(orderRows(readOrders(), id)[0], node => node.type === 'checkbox');
    control.checked = value;
    control.listeners.change();
  };
  const makeBox = () => get('pack-form').listeners.submit({ preventDefault() {} });
  assert.equal(get('packing-toolbar').hidden, true);
  check(1, true);
  check(3, true);
  assert.equal(get('packing-toolbar-summary').textContent, '선택 상품 2건 · 총 2개');
  makeBox();
  assert.match(get('pack-feedback').textContent, /배송지가 다릅니다/);
  assert.equal(get('packing-toolbar-summary').textContent, '선택 상품 2건 · 총 2개');

  check(3, false);
  check(2, true);
  makeBox();
  assert.equal(get('add-box').hidden, true);
  assert.equal(get('packing-toolbar-summary').textContent, '저장 대기 상자 1개');
  assert.deepEqual(badges(readOrders()), ['합배송']);
  await get('save-packing').listeners.click();
  assert.deepEqual(requests[0].boxes, [{ items: [{ orderItemId: 1, quantity: 1 }, { orderItemId: 2, quantity: 1 }] }]);
  assert.match(get('pack-feedback').textContent, /포장 상태가 변경되었습니다/);
  assert.equal(get('packing-toolbar-summary').textContent, '저장 대기 상자 1개');
  assert.equal(get('save-packing').disabled, false);
});

test('출고와 판매채널 취소를 표시하고 부분 출고의 남은 수량만 포장한다', () => {
  const revised = { ...order(1, 0, 0), registeredQuantity: 2, canEditDelivery: false };
  const partial = { ...order(2, 1, 0), registeredQuantity: 1, availableQuantity: 1 };
  const canceled = { ...order(3, 0, 0), state: 'closed', canceled: true };
  const held = { ...order(4, 1, 0), state: 'hold', dispatchHeld: true, canEditDelivery: true };
  const { rows } = render([revised, partial, canceled, held], [], { packingOrders: [partial] });
  assert.match(rows[0].cells[4].textContent, /^출고 등록$/);
  assert.equal(descendants(rows[0], el => el.tagName === 'button' || el.type === 'checkbox').length, 0);
  assert.match(rows[1].cells[4].textContent, /부분 출고 등록.*등록 1개 · 남음 1개/);
  assert.equal(descendants(rows[1], el => el.type === 'checkbox').length, 1);
  assert.match(rows[2].cells[4].textContent, /판매채널 취소/);
  assert.match(rows[3].cells[4].textContent, /system0 출고 보류/);
  assert.equal(descendants(rows[3], el => el.type === 'checkbox').length, 0);
});

test('출고가 막힌 주문의 상태 바로 아래에 해당 주문의 사유를 표시한다', () => {
  const pendingAddress = { ...order(1, 1, 0), state: 'unverified', naverAddressRefreshPending: true };
  const ready = { ...order(2, 1, 0), availableQuantity: 1 };
  const missingAddress = { ...order(3, 1, 0), availableQuantity: 1, destinationReady: false };
  const { rows } = render([pendingAddress, ready, missingAddress], [], { packingOrders: [ready, missingAddress] });
  const notices = rows.map(row => descendants(row.cells[4], node => node.classList.contains('destination-attention')));
  assert.match(rows[0].cells[4].children[0].textContent, /배송지 확인 필요/);
  assert.match(notices[0][0].textContent, /네이버에서 변경된 배송지를 아직 확인하지 못했습니다/);
  assert.equal(notices[1].length, 0);
  assert.match(notices[2][0].textContent, /수취인과 기본 주소/);
});

test('검색에서 일부만 보이는 상자와 숨겨진 주문은 출고 선택에서 제외한다', () => {
  const first = { ...order(1, 2, 1), availableQuantity: 1 };
  const second = { ...order(2, 1, 1), availableQuantity: 0 };
  const third = { ...order(3, 1, 0), availableQuantity: 1 };
  const { get, rows } = render([first], [box(4, [1, 1], [2, 1])], { packingOrders: [first, second, third], scopeOrderIds: [1] });
  assert.match(rows[0].cells[5].textContent, /상자 4 · 1개/);
  assert.equal(get('saved-section').hidden, true);
  get('open-dispatch').listeners.click();
  assert.equal(get('dispatch-choices').children.length, 1);
  const choice = get('dispatch-choices').children[0].textContent;
  assert.match(choice, /test-order-1/);
  assert.doesNotMatch(choice, /상자 4|test-order-3/);
});

test('목록에서 수취인·연락처·전체 주소를 보고 갱신한 배송 정보를 확인한다', () => {
  const shipping = { recipient: '박수취', phone: '010-0000-1100', baseAddress: '서울시 테스트로 11', detailedAddress: '101호' };
  const boxShipping = { recipient: '최수취', phone: '010-0000-3300', baseAddress: '경기도 테스트로 33', detailedAddress: '303호' };
  const split = { ...order(1, 2, 2), recipient: shipping.recipient, shipping };
  const shipped = { ...order(2, 0, 0), registeredQuantity: 1, recipient: '이수취', shipping: { ...shipping, recipient: '이수취' } };
  const boxes = [{ ...box(4, [1, 1]), canEditDelivery: true },
    { ...box(5, [1, 1]), canEditDelivery: true, hasDeliveryOverride: true, shipping: boxShipping }];
  const { rows, rerender } = render([split, shipped], boxes, { packingOrders: [split] });
  const summaries = rows => rows.flatMap(row => descendants(row.cells[0], el => el.classList.contains('intake-delivery-summary')));
  const [first, second] = orderRows(rows, 1);
  assert.match(summaries([first])[0]?.textContent, /박수취.*010-0000-1100.*서울시 테스트로 11 101호/);
  assert.match(summaries([second])[0]?.textContent, /최수취.*010-0000-3300.*경기도 테스트로 33 303호/);
  assert.match(first.cells[5].textContent, /상자 배송 정보/);
  assert.match(second.cells[5].textContent, /상자 배송 정보 별도 지정/);
  assert.match(summaries(orderRows(rows, 2))[0]?.textContent, /이수취.*서울시 테스트로 11 101호/);

  const updated = { ...shipping, recipient: '김수취', phone: '010-0000-2200', baseAddress: '서울시 테스트길 22', detailedAddress: '202호' };
  const [changed, preserved] = summaries(orderRows(rerender([{ ...split, recipient: updated.recipient, shipping: updated }, shipped]), 1));
  assert.match(changed?.textContent, /김수취.*010-0000-2200.*서울시 테스트길 22 202호/);
  assert.doesNotMatch(changed.textContent, /박수취|010-0000-1100|테스트로 11|101호/);
  assert.match(preserved?.textContent, /최수취.*010-0000-3300.*경기도 테스트로 33 303호/);
});

test('등록한 합배송·분리배송은 읽기 전용으로 남고 부분 출고의 남은 수량만 포장할 수 있다', () => {
  const shipping = { recipient: '현재 수취인', phone: '010-0000-1100', baseAddress: '서울시 가상길 11', detailedAddress: '101호' };
  const shippedShipping = { ...shipping, recipient: '등록 수취인', phone: '010-0000-1200', baseAddress: '성남시 가상길 12' };
  const shared = { ...box(6, [2, 1], [3, 2]), packingBoxId: 13, shipping };
  const first = { ...box(4, [1, 1]), packingBoxId: 11, shipping };
  const second = { ...box(5, [1, 1]), packingBoxId: 12, dispatchNumber: '20261202-001', shipping: shippedShipping, hasDeliveryOverride: true };
  const partial = { ...order(1, 2, 1), registeredQuantity: 2, availableQuantity: 1, canEditDelivery: false, shipping };
  const shipped = [2, 3].map(id => ({ ...order(id, 0, 0), registeredQuantity: id - 1, canEditDelivery: false }));
  const { rows, count, get } = render([partial, ...shipped], [{ ...box(4, [1, 1]), canEditDelivery: true, shipping }],
    { packingOrders: [partial], dispatchBoxes: [first, second, shared] });
  assert.equal(count, '3건');

  const split = orderRows(rows, 1);
  assert.equal(split.length, 4);
  assert.deepEqual(split.map(row => row.cells[3].textContent), ['1개', '1개', '1개', '1개']);
  const boxLabels = split.map(row => row.cells[5].textContent).join(' ');
  assert.match(boxLabels, /상자 4 · 1개/);
  assert.match(boxLabels, /상자 11 · 1개/);
  assert.match(boxLabels, /출고 상자 20261202-001 · 1개/);
  assert.doesNotMatch(boxLabels, /상자 12 · 1개/);
  assert.ok(badges(split).includes('분리배송'));
  const old = split.filter(row => row.cells[4].textContent === '출고 등록');
  assert.equal(old.length, 2);
  assert.deepEqual(old.map(row => row.cells[3].textContent), ['1개', '1개']);
  const signed = old.find(row => row.cells[0].textContent.includes(shippedShipping.recipient));
  assert.match(signed?.cells[0].textContent, /등록 수취인.*010-0000-1200.*성남시 가상길 12 101호/);
  assert.deepEqual(split.map(row => descendants(row, el => el.type === 'checkbox').length), [0, 0, 0, 1]);
  assert.match(split.at(-1).cells[5].textContent, /미배정 1개/);
  assert.equal(split.flatMap(row => descendants(row, el => el.tagName === 'button' && el.textContent === '상자 배송 정보')).length, 1);

  const combined = [...orderRows(rows, 2), ...orderRows(rows, 3)];
  assert.deepEqual(badges(combined), ['합배송']);
  assert.ok(combined.every(row => row.classList.contains('pack-group-combined')));
  for (const row of [...old, ...combined]) {
    assert.match(row.cells[4].textContent, /^출고 등록$/);
    assert.equal(descendants(row, el => el.tagName === 'button' || el.type === 'checkbox').length, 0);
  }

  get('open-dispatch').listeners.click();
  const candidates = get('dispatch-choices').children;
  assert.equal(candidates.length, 2);
  const candidateLabels = candidates.map(candidate => candidate.textContent).join(' ');
  assert.match(candidateLabels, /상자 4 · 1개/);
  assert.doesNotMatch(candidateLabels, /상자 1[123]|20261202-001/);

  const unpacked = { ...partial, allocatedQuantity: 0, availableQuantity: 2 };
  const unassigned = render([unpacked], [], { dispatchBoxes: [first, second] }).rows;
  assert.equal(unassigned.length, 3);
  const editable = unassigned.filter(row => descendants(row, el => el.type === 'checkbox').length);
  assert.equal(editable.length, 1);
  assert.equal(editable[0].cells[3].textContent, '2개');
  assert.match(editable[0].cells[5].textContent, /미배정 2개/);
});
