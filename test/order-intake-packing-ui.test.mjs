import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = name => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
const packingSource = read('order-packing.js').replace(/^export /gm, '');
const exchangeSource = read('order-exchange.js').replace(/^export /gm, '');
const intakeSource = read('order-intake.js').replace(/^import .*\r?\n/gm, '');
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
  showModal() { this.open = true; }
  close() { this.open = false; this.listeners.close?.(); }
  querySelector() { return null; }
}

function render(orders, boxes, { packingOrders = orders, scopeOrderIds, dispatchBoxes = [], plan, version, hash, fetch, addressReviewEnabled } = {}) {
  const nodes = new Map();
  const get = id => {
    const rows = nodes.get('intake-rows');
    const rendered = rows && descendants(rows, node => node.id === id)[0];
    if (rendered) return rendered;
    if (!nodes.has(id)) nodes.set(id, new Node('div'));
    return nodes.get(id);
  };
  get('intake-table').tHead = { rows: [{ cells: ['주문 · 배송 정보', '상품 · 수량', '상태 · 작업', '상자에 담기'].map(textContent => ({ textContent })) }] };
  const context = vm.createContext({ document: { getElementById: get, createElement: tag => new Node(tag),
    createDocumentFragment: () => new Node('fragment'), querySelectorAll: () => [] },
    window: { confirm: () => true, location: { hash } }, AbortSignal, URLSearchParams, File, FormData, crypto: { randomUUID },
    Option: class extends Node {
      constructor(text, value) { super('option'); this.textContent = text; this.value = value; }
    }, fetch, orders, boxes, packingOrders, scopeOrderIds, dispatchBoxes, plan, version, addressReviewEnabled });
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
    editor.setState({ orders: packingOrders, boxes, plan, version, addressReviewEnabled }, scopeOrderIds);`, context);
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
const deliveryCell = row => row.cells[0];
const productCell = row => row.cells[1];
const statusCell = row => row.cells[2];
const packingCell = row => row.cells[3];
const findClass = (node, css) => descendants(node, child => child.classList.contains(css))[0];
const quantityText = row => findClass(productCell(row), 'intake-product-quantity').textContent;
const orderRows = (rows, id) => rows.filter(row => deliveryCell(row).textContent.includes(`test-order-${id}`));
const badges = rows => rows.flatMap(row => descendants(row, el => el.classList.contains('pack-kind')).map(el => el.textContent));
const planCards = get => get('packing-plan-boxes').children;
const planCard = (get, number) => planCards(get).find(card => card.dataset.boxNumber === number);
const action = (node, text) => descendants(node, el => el.tagName === 'button' && el.textContent === text)[0];

test('출고 등록 카드는 가려진 상세주소 때문에 빠진 수취인과 주문 및 사유를 표시한다', () => {
  const orders = Array.from({ length: 35 }, (_, index) => ({
    ...order(index + 1, 1, index < 4 ? 1 : 0), recipient: `가상 수취인 ${index + 1}`,
    availableQuantity: index < 4 ? 0 : 1,
  }));
  Object.assign(orders[34], { canEditDelivery: true, shipping: { detailedAddress: '507호 출입 안내 1234*' } });
  const packingOrders = orders.map(row => row.id === 35 ? {
    ...row, destinationReady: false, destinationIssue: '상세주소에 별표 등 확인이 필요한 문자가 있습니다.',
  } : row);
  const { get } = render(orders, [box(1, [1, 1], [2, 1]), box(2, [3, 1], [4, 1])],
    { packingOrders, scopeOrderIds: orders.map(row => row.id) });
  assert.equal(get('dispatch-available').textContent, '등록 가능 32상자');
  assert.equal(get('dispatch-exclusions').hidden, false);
  assert.equal(get('dispatch-excluded-count').textContent, '출고 등록에서 제외된 상품주문 1건');
  assert.match(get('dispatch-excluded-orders').textContent, /가상 수취인 35 · test-order-35.*상세주소에 별표 등 확인이 필요한 문자가 있습니다/);
  assert.doesNotMatch(get('dispatch-excluded-orders').textContent, /1234/);
  assert.equal(get('dispatch-excluded-orders').children.length, 1);
  action(get('dispatch-excluded-orders'), '배송 정보 수정').listeners.click();
  assert.equal(get('order-delivery').open, true);
  assert.equal(get('delivery-dispatch-hint').hidden, false);
  assert.equal(get('delivery-detailed-address').value, '507호 출입 안내 1234*');
});

test('출고 제외 주문만 있어도 카드에 보류 사유가 남고 취소된 주문은 제외 알림에 넣지 않는다', () => {
  const held = { ...order(1, 1, 0), dispatchHeld: true, state: 'hold', recipient: '가상 보류' };
  const canceled = { ...order(2, 1, 0), state: 'canceled', manuallyCanceled: true, recipient: '가상 취소' };
  const { get } = render([held, canceled], [], { packingOrders: [], scopeOrderIds: [1, 2] });
  assert.equal(get('dispatch-section').hidden, false);
  assert.equal(get('dispatch-available').textContent, '등록 가능 0상자');
  assert.equal(get('open-dispatch').disabled, true);
  assert.match(get('dispatch-excluded-orders').textContent, /가상 보류.*system0 출고 보류/);
  assert.doesNotMatch(get('dispatch-excluded-orders').textContent, /가상 취소/);
});

test('출고 전 주소 검토는 정상 상자를 남기고 선택한 주문과 상자의 배송지를 따로 확인한다', async () => {
  const orders = [1, 2, 3].map(id => ({ ...order(id, 1, id === 3 ? 1 : 0), recipient: `수취인 ${id}`,
    canEditDelivery: true, availableQuantity: id === 3 ? 0 : 1,
    shipping: { baseAddress: `원래 주소 ${id}`, detailedAddress: '', memo: '' } }));
  const boxes = [{ ...box(8, [3, 1]), canEditDelivery: true, hasDeliveryOverride: true,
    shipping: { baseAddress: '상자 배송지', detailedAddress: '202호' } }];
  const orderReview = { status: 'review', reason: '배송지 주소가 아닌 문장이 있습니다.', addressKey: 'order-address' };
  const boxReview = { status: 'review', reason: '우편번호 형식을 확인해 주세요.', addressKey: 'box-address' };
  const calls = [];
  const confirmed = new Set();
  const { get, run } = render(orders, boxes, { version: 'current', addressReviewEnabled: true, fetch: async (url, options) => {
    const fields = JSON.parse(options.body);
    calls.push([url, fields]);
    if (url.endsWith('/address-confirm')) confirmed.add(fields.addressKey);
    return { ok: true, json: async () => ({ version: 'current', addressReviewEnabled: true,
      orders: [orders[0], { ...orders[1], addressReview: confirmed.has('order-address') ? null : orderReview }, orders[2]],
      boxes: [{ ...boxes[0], addressReview: confirmed.has('box-address') ? null : boxReview }],
    }) };
  } });

  await get('open-dispatch').listeners.click();
  assert.deepEqual(calls, [['/api/order-intake/dispatch/address-check', { expectedVersion: 'current', boxIds: [8], orderItemIds: [1, 2] }]]);
  assert.equal(get('dispatch-available').textContent, '등록 가능 1상자');
  assert.equal(get('dispatch-choices').children.length, 1);
  assert.match(get('dispatch-choices').textContent, /상품 1/);
  assert.match(get('dispatch-excluded-orders').textContent, /수취인 2.*주소가 아닌 문장.*상자 8.*우편번호/);

  action(get('dispatch-excluded-orders'), '배송지 확인').listeners.click();
  assert.equal(get('order-delivery').open, true);
  assert.equal(get('delivery-base-address').value, '원래 주소 2');
  assert.equal(get('delivery-address-review').textContent, orderReview.reason);
  get('delivery-base-address').value = '직원이 입력한 새 주소';
  await run('confirmDispatchAddress()');
  assert.equal(calls.length, 1);
  assert.match(get('delivery-error').textContent, /저장/);
  get('delivery-base-address').value = '원래 주소 2';
  await run('confirmDispatchAddress()');
  assert.deepEqual(calls.at(-1), ['/api/order-intake/dispatch/address-confirm',
    { expectedVersion: 'current', addressKey: 'order-address', orderItemId: 2 }]);

  action(get('dispatch-excluded-orders'), '상자 8 배송지 확인').listeners.click();
  assert.equal(get('delivery-base-address').value, '상자 배송지');
  assert.equal(get('delivery-detailed-address').value, '202호');
  await run('confirmDispatchAddress()');
  assert.deepEqual(calls.at(-1), ['/api/order-intake/dispatch/address-confirm',
    { expectedVersion: 'current', addressKey: 'box-address', boxId: 8 }]);
  assert.equal(get('dispatch-available').textContent, '등록 가능 3상자');
  assert.equal(get('dispatch-exclusions').hidden, true);
});

test('포장계획에서 분리·합포장을 미리 보고 같은 저장 요청을 다시 보낼 수 있다', async () => {
  const orders = [1, 2].map(id => ({ ...order(id, 2, 0), availableQuantity: 2, destinationGroup: 'A',
    cleanedName: id === 1 ? '가상 커버' : '가상 본품' }));
  const shipping = { recipient: '수취인', baseAddress: '서울시 가상구 주문로 21', detailedAddress: '101호' };
  const listedOrders = orders.map(item => ({ ...item, shipping }));
  const requests = [];
  const responses = [
    { ok: false, status: 409, json: async () => ({ error: '포장 구성이 변경되었습니다.' }) },
    { ok: true, json: async () => ({
      version: 'new', plan: { id: 1, nextBoxNumber: 4 },
      orders: orders.map(item => ({ ...item, allocatedQuantity: 2, availableQuantity: 0 })),
      boxes: [
        { ...box(7, [2, 1]), displayNumber: '2-2' },
        { ...box(8, [1, 2], [2, 1]), displayNumber: '3', planOperation: { kind: 'merge', outputNumbers: ['3'] },
          sourceBoxes: [{ ...box(1, [1, 2]), displayNumber: '1' }, { ...box(6, [2, 1]), displayNumber: '2-1' }] },
      ],
    }) },
  ];
  const { get, readOrders } = render(listedOrders, [], { packingOrders: orders, version: 'before', fetch: async (route, options) => {
    assert.equal(route, '/api/order-intake/packing');
    requests.push({ method: options.method, body: JSON.parse(options.body) });
    return responses.shift();
  } });
  const toggle = () => get('packing-plan-toggle').listeners.click();
  assert.equal(get('packing-plan').hidden, true);
  assert.equal(readOrders().length, 2);
  toggle();
  assert.equal(get('packing-plan').hidden, false);
  assert.deepEqual(planCards(get).map(card => card.dataset.boxNumber), ['1', '2']);
  assert.equal(readOrders().length, 0);
  const destination = '수취인 서울시 가상구 주문로 21 101호';
  assert.deepEqual(planCards(get).map(card => findClass(card, 'pack-plan-delivery').textContent), [destination, destination]);
  assert.equal(get('packing-summary').textContent, '포장계획 2상자 · 배정 4개 · 미배정 0개');
  assert.equal(requests.length, 0);

  action(planCard(get, '2'), '포장 분할').listeners.click();
  const input = descendants(get('split-plan-quantities'), node => node.type === 'number');
  assert.deepEqual(input.map(field => field.value), ['1', '1']);
  input[0].value = '0';
  const split = () => get('split-plan-form').listeners.submit({ preventDefault() {} });
  split();
  assert.match(get('split-plan-error').textContent, /1개 이상.*2개/);
  assert.equal(get('split-plan-dialog').open, true);
  input[0].value = '1';
  split();
  assert.equal(get('split-plan-dialog').open, false);
  assert.deepEqual(planCards(get).map(card => card.dataset.boxNumber), ['1', '2-1', '2-2']);
  assert.deepEqual(planCards(get).map(card => findClass(card, 'pack-plan-delivery').textContent), [destination, destination, destination]);

  for (const number of ['1', '2-1']) {
    const selection = descendants(planCard(get, number), node => node.type === 'checkbox')[0];
    selection.checked = true;
    selection.listeners.change();
  }
  get('merge-plan-boxes').listeners.click();
  assert.deepEqual(planCards(get).map(card => card.dataset.boxNumber), ['3', '2-2']);
  const combined = planCard(get, '3');
  assert.equal(findClass(combined, 'pack-plan-delivery').textContent, destination);
  assert.equal(findClass(combined, 'pack-plan-badge').textContent, '[3: 1+2-1]');
  assert.deepEqual(descendants(combined, node => node.classList.contains('pack-plan-source')).map(node => node.textContent), ['1', '2-1']);
  assert.match(combined.textContent, /가상 커버.*2개.*가상 본품.*1개/);
  assert.ok(combined.classList.contains('pack-plan-combined'));
  assert.equal(findClass(combined, 'pack-plan-kind').textContent, '합배송');
  assert.ok(!planCard(get, '2-2').classList.contains('pack-plan-combined'));
  assert.equal(findClass(combined, 'pack-plan-kind-split').textContent, '분리배송');
  assert.equal(findClass(planCard(get, '2-2'), 'pack-plan-kind-split').textContent, '분리배송');
  assert.equal(descendants(combined, node => node.classList.contains('pack-plan-split')).length, 1);
  action(combined, '포장 분할').listeners.click();
  assert.match(get('intake-message').textContent, /합포장 되돌리기/);
  assert.equal(requests.length, 0);

  toggle();
  assert.equal(get('packing-plan').hidden, true);
  assert.equal(readOrders().length, 2);
  assert.equal(get('save-packing-plan').hidden, false);
  toggle();
  assert.equal(findClass(planCard(get, '3'), 'pack-plan-badge').textContent, '[3: 1+2-1]');
  await get('save-packing-plan').listeners.click();
  assert.match(get('pack-feedback').textContent, /포장 구성이 변경되었습니다/);
  assert.equal(findClass(planCard(get, '3'), 'pack-plan-badge').textContent, '[3: 1+2-1]');
  await get('save-packing-plan').listeners.click();
  assert.deepEqual(requests, Array.from({ length: 2 }, () => ({
    method: 'PATCH',
    body: { expectedVersion: 'before', planOps: [
      { kind: 'seed', orderItemIds: [1, 2] }, { kind: 'split', box: '2', quantities: [1, 1] },
      { kind: 'merge', boxes: ['1', '2-1'] },
    ] },
  })));
  assert.equal(get('save-packing-plan').hidden, true);
  assert.equal(findClass(planCard(get, '3'), 'pack-plan-badge').textContent, '[3: 1+2-1]');
  get('open-dispatch').listeners.click();
  assert.match(get('dispatch-choices').children[0].textContent, /상자 3.*가상 커버/);
  assert.match(get('dispatch-choices').children[1].textContent, /상자 2-2.*가상 본품/);
  toggle();
  assert.equal(get('row-count').textContent, '2건');
  assert.equal(readOrders().length, 3);
  const splitRows = orderRows(readOrders(), 2), [cover] = orderRows(readOrders(), 1);
  assert.deepEqual(splitRows.map(quantityText), ['1개', '1개']);
  assert.ok(splitRows.every(row => row.classList.contains('pack-group-split')));
  assert.match(packingCell(splitRows[0]).textContent, /상자 2-2 · 1개/);
  assert.match(packingCell(splitRows[1]).textContent, /상자 3 · 1개/);
  assert.equal(splitRows[0].classList.contains('pack-inner-combined'), false);
  assert.ok(splitRows[1].classList.contains('pack-inner-combined') && cover.classList.contains('pack-inner-combined'));
});

test('상자 일부만 저장한 주문은 미배정 수량과 주문 작업을 한 번씩 보여준다', () => {
  const partial = { ...order(1, 4, 2), availableQuantity: 2, destinationGroup: 'A', canEditDelivery: true, reviewVersion: 'ready' };
  const saved = ['1-1', '1-2'].map((displayNumber, index) => ({ ...box(index + 1, [1, 1]), displayNumber }));
  const { rows, count } = render([partial], saved, { plan: { id: 1, nextBoxNumber: 2 } });
  assert.equal(count, '1건');
  assert.deepEqual(rows.map(quantityText), ['1개', '1개', '2개']);
  assert.match(packingCell(rows[0]).textContent, /상자 1-1 · 1개/);
  assert.match(packingCell(rows[2]).textContent, /미배정 2개/);
  assert.equal(rows.filter(row => action(statusCell(row), '삭제')).length, 1);
});

test('포장계획은 채널과 목록 순서를 유지하며 새 상자 번호에도 그 순서를 쓴다', () => {
  const naver = id => ({ ...order(id, 1, 0), availableQuantity: 1, destinationGroup: 'A' });
  const first = naver(3), second = naver(1);
  const coupang = { ...naver(2), provider: 'coupang', orderId: 'coupang-2' };
  const listed = [coupang, first, second];
  const packed = [second, coupang, first];
  const numbers = ['test-order-3', 'test-order-1', 'coupang-2'];
  const findNumbers = nodes => nodes.map(row => numbers.find(number => row.textContent.includes(number)));
  const { get, readOrders } = render(listed, [], { packingOrders: packed });
  assert.deepEqual(findNumbers(readOrders()), numbers);
  get('packing-plan-toggle').listeners.click();
  assert.deepEqual(findNumbers(planCards(get)), numbers);
  assert.deepEqual(planCards(get).map(card => card.dataset.boxNumber), ['1', '2', '3']);
  get('packing-plan-toggle').listeners.click();
  assert.deepEqual(findNumbers(readOrders()), numbers);
  const saved = [coupang, second, first].map((item, index) => ({ ...box(index + 1, [item.id, 1]), displayNumber: String(index + 1) }));
  const reloaded = render(listed, saved, { packingOrders: packed.map(item => ({ ...item, availableQuantity: 0, allocatedQuantity: 1 })),
    plan: { id: 1, nextBoxNumber: 4 }, hash: '#packing' });
  assert.deepEqual(findNumbers(planCards(reloaded.get)), numbers);
});

test('포장계획은 상자 배송지의 수취인과 상세 주소를 우선 표시한다', () => {
  const packed = { ...order(1, 2, 2), availableQuantity: 0, destinationGroup: 'A' };
  const listed = { ...packed, shipping: { recipient: '원래 수취인', baseAddress: '가상구 원래로', detailedAddress: '101호' } };
  const actualShipping = { recipient: '별도 수취인', baseAddress: '가상구 변경로', detailedAddress: '201호' };
  const parent = { ...box(1, [1, 2]), displayNumber: '1', hasDeliveryOverride: true };
  const split = { kind: 'split', outputNumbers: ['1-1', '1-2'] };
  const saved = ['1-1', '1-2'].map((displayNumber, index) => ({ ...box(index + 2, [1, 1]), displayNumber,
    planOperation: split, sourceBoxes: [parent], hasDeliveryOverride: true, shipping: actualShipping }));
  const { get } = render([listed], saved, { packingOrders: [packed], plan: { id: 1, history: [parent] }, hash: '#packing' });
  const actual = '별도 수취인 가상구 변경로 201호';
  assert.deepEqual(planCards(get).map(card => findClass(card, 'pack-plan-delivery').textContent), [actual, actual]);
  action(planCard(get, '1-1'), '분리 되돌리기').listeners.click();
  assert.equal(findClass(planCard(get, '1'), 'pack-plan-delivery').textContent, actual);
});

test('저장한 합포장을 되돌린 뒤 저장한 분리를 되돌리는 순서로 미리 본다', async () => {
  const orders = [1, 2].map(id => ({ ...order(id, 2, 2), availableQuantity: 0, destinationGroup: 'A' }));
  const seed = (id, number) => ({ ...box(id, [id, 2]), displayNumber: number, planOperation: { kind: 'seed', outputNumbers: [number] } });
  const cover = seed(1, '1'), main = seed(2, '2');
  const split = { kind: 'split', outputNumbers: ['2-1', '2-2'] };
  const first = { ...box(3, [2, 1]), displayNumber: '2-1', planOperation: split, sourceBoxes: [main] };
  const second = { ...box(4, [2, 1]), displayNumber: '2-2', planOperation: split, sourceBoxes: [main] };
  const merged = { ...box(5, [1, 2], [2, 1]), displayNumber: '3', planOperation: { kind: 'merge', outputNumbers: ['3'] },
    sourceBoxes: [cover, { ...first, sourceBoxes: undefined }] };
  const requests = [];
  const { get, readOrders } = render(orders, [second, merged], {
    version: 'saved', plan: { id: 1, nextBoxNumber: 4, history: [cover, main, first] },
    fetch: async (_route, options) => {
      requests.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ version: 'undone', plan: { id: 1, nextBoxNumber: 4 }, orders, boxes: [cover, main] }) };
    },
  });
  assert.equal(get('row-count').textContent, '2건');
  assert.equal(readOrders().length, 3);
  get('packing-plan-toggle').listeners.click();
  assert.deepEqual(planCards(get).map(card => card.dataset.boxNumber), ['3', '2-2']);
  assert.equal(action(planCard(get, '2-2'), '분리 되돌리기'), undefined);
  action(planCard(get, '3'), '합포장 되돌리기').listeners.click();
  assert.deepEqual(planCards(get).map(card => card.dataset.boxNumber), ['1', '2-1', '2-2']);
  action(planCard(get, '2-1'), '분리 되돌리기').listeners.click();
  assert.deepEqual(planCards(get).map(card => card.dataset.boxNumber), ['1', '2']);
  assert.equal(requests.length, 0);
  await get('save-packing-plan').listeners.click();
  assert.deepEqual(requests, [{ expectedVersion: 'saved', planOps: [{ kind: 'undo', box: '3' }, { kind: 'undo', box: '2-1' }] }]);
});

test('디스코드 포장 링크는 포장계획을 열고 저장하지 않는다', () => {
  const ready = { ...order(1, 2, 0), availableQuantity: 2 };
  const { get } = render([ready], [], { hash: '#packing', fetch: () => assert.fail('포장 링크 진입만으로 저장할 수 없습니다.') });
  assert.equal(get('packing-plan').hidden, false);
  assert.deepEqual(planCards(get).map(card => card.dataset.boxNumber), ['1']);
  assert.equal(get('save-packing-plan').hidden, false);
});

test('주문 검색은 오늘을 종료일로 채우고 날짜 범위와 단일 검색어를 보낸다', async () => {
  const routes = [];
  const { get, run } = render([], [], { fetch: async route => {
    routes.push(route);
    return { ok: true, json: async () => ({ orders: [], boxes: [], summary: {} }) };
  } });
  const today = run('koreaToday()');
  run('setSearchFields()');
  assert.equal(get('search-start-date').value, '');
  assert.equal(get('search-end-date').value, today);
  get('search-keyword').value = '  아라  ';
  await run('searchOrders()');
  const defaultQuery = new URL(routes[0], 'https://system0.example').searchParams;
  assert.deepEqual(Object.fromEntries(defaultQuery), { endDate: today, keyword: '아라', view: 'management' });
  get('search-start-date').value = '2026-11-27';
  await run('searchOrders()');
  const searchRoutes = routes.filter(route => route.startsWith('/api/order-intake?'));
  assert.equal(searchRoutes.length, 2);
  const query = new URL(searchRoutes[1], 'https://system0.example').searchParams;
  assert.deepEqual(Object.fromEntries(query), { startDate: '2026-11-27', endDate: today, keyword: '아라', view: 'management' });
  run("setSearchFields(new URLSearchParams('workDate=2026-11-26'))");
  assert.equal(get('search-start-date').value, '2026-11-26');
  assert.equal(get('search-end-date').value, '2026-11-26');
});

test('주문 수집과 파일 업로드는 검색 작업일을 보내지 않고 서버 기본 날짜를 사용한다', async t => {
  const html = read('order-intake.html');
  assert.doesNotMatch(html, /id="collection-date"/);
  assert.match(html, /id="search-start-date"/);
  for (const action of ['collect', 'naver-file', 'coupang']) {
    await t.test(action, async () => {
      const requests = [];
      const isUpload = action !== 'collect';
      const { get, run } = render([], [], { fetch: async (route, options) => {
        if (route === '/api/order-intake/' + action) {
          requests.push(isUpload ? [...options.body.keys()] : JSON.parse(options.body));
        }
        return { ok: true, json: async () => ({ orders: [], boxes: [], summary: {},
          collection: { added: 0, updated: 0, unchanged: 0 } }) };
      } });
      get('collection-range').value = '7';
      get('search-start-date').value = '2025-12-01';
      run("activeSearch = 'startDate=2025-12-01&endDate=2025-12-03'");
      await run(`runIntake('${action}', ${isUpload ? "{ file: new File([], '가상주문.xlsx') }" : '{}'})`);
      assert.deepEqual(requests, [isUpload ? ['file'] : { lookbackDays: 7 }]);
    });
  }
});

test('수동 주문 폼에서 등록 상품과 임의 세트를 선택하고 실패 후 같은 요청으로 다시 저장한다', async () => {
  const barcode = '8800000000003', writes = [], saved = [], gets = [];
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
  const workDate = run('koreaToday()');
  const value = (id, text) => { get(id).value = text; };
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
  assert.equal(writes[1].workDate, workDate);
  assert.deepEqual(writes[1].product, { barcode, quantity: 1 });
  assert.equal(writes[1].shipping.recipient, '가상 수취인');
  assert.deepEqual(gets, ['/api/order-intake?view=management', '/api/order-intake/packing']);
  assert.match(deliveryCell(readOrders()[0]).textContent, /수동 주문.*입금 20,000원/);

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
  assert.match(statusCell(readOrders()[1]).textContent, /바코드 없음/);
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
  assert.equal(writes[0].body.workDate, run('koreaToday()'));
  assert.deepEqual(writes[0].body.product, { name: '가상 교환 세트', quantity: 1 });
  assert.equal(writes[0].body.originalItemId, 1);
  assert.equal(writes[0].body.originalBoxId, 18);
  assert.equal(writes[0].body.shipping.detailedAddress, '가상동 18호');
  assert.ok(!Object.hasOwn(writes[0].body, 'paymentAmount'));
  const row = readOrders()[0];
  assert.match(deliveryCell(row).textContent, /직접 교환.*원주문/);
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
  assert.deepEqual(split.map(quantityText), ['1개', '1개']);
  assert.match(packingCell(split[0]).textContent, /상자 4 · 1개/);
  assert.match(packingCell(split[1]).textContent, /상자 5 · 1개/);
  assert.ok(split.every(row => row.classList.contains('pack-group-split')));
  assert.ok(split[0].classList.contains('pack-group-start'));
  assert.ok(split[1].classList.contains('pack-group-end'));
  assert.deepEqual(badges(split), ['분리배송']);
  assert.deepEqual(split.map(row => descendants(productCell(row), el => el.classList.contains('intake-name-edit')).length), [1, 0]);
  assert.deepEqual(split.map(row => descendants(statusCell(row), el => el.classList.contains('intake-order-actions')).length), [1, 0]);
  assert.deepEqual(split.map(row => descendants(row, el => el.type === 'checkbox').length), [0, 1]);
  assert.match(packingCell(split[1]).textContent, /미배정 1개/);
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
  const cell = () => productCell(readOrders()[0]);
  const summary = findClass(cell(), 'intake-name-summary');
  const meta = findClass(cell(), 'intake-name-meta');
  const original = findClass(cell(), 'intake-original-product');
  assert.equal(readOrders()[0].cells.length, 4);
  assert.ok(summary.textContent.includes(saved.cleanedName));
  assert.ok(original.textContent.includes(saved.productName));
  assert.match(cell().textContent, /상품 1.*주문 원본 상품명/);
  assert.equal(findClass(meta, 'sku-barcode').textContent, saved.skuBarcode);
  assert.equal(findClass(meta, 'intake-name-edit').textContent, '수정');
  function edit(value) {
    findClass(cell(), 'intake-name-edit').listeners.click();
    const form = findClass(cell(), 'intake-name-editor');
    const input = findClass(form, 'intake-name-input');
    assert.equal(input.value, saved.cleanedName);
    input.value = value;
    input.listeners.input({ target: input });
    return form;
  }

  const discarded = edit('저장하지 않을 이름');
  descendants(discarded, node => node.tagName === 'button' && node.textContent === '취소')[0].listeners.click();
  assert.match(cell().textContent, /상품 1/);
  assert.equal(findClass(cell(), 'intake-name-editor'), undefined);
  assert.deepEqual(writes, []);

  const form = edit('  수정된 제품명  ');
  await form.listeners.submit({ preventDefault() {} });
  assert.deepEqual(writes, [{ route: '/api/order-intake/orders/1', body: { cleanedName: '수정된 제품명', expected: '2' } }]);
  assert.match(cell().textContent, /수정된 제품명.*0000000000000/);
  assert.match(findClass(cell(), 'intake-original-product').textContent, /주문 원본 상품명/);
  assert.equal(findClass(cell(), 'intake-name-editor'), undefined);

  const stale = edit('보관할 편집 내용');
  saved = { ...saved, cleanedName: '다른 곳에서 수정한 이름', reviewVersion: '4' };
  await stale.listeners.submit({ preventDefault() {} });
  assert.equal(saved.cleanedName, '다른 곳에서 수정한 이름');
  assert.equal(findClass(cell(), 'intake-name-input').value, '보관할 편집 내용');
  assert.equal(findClass(cell(), 'intake-name-error').hidden, false);
  assert.match(findClass(cell(), 'intake-name-error').textContent, /주문 상태가 변경되었습니다/);
});

test('상태 칸에서 주문 작업 버튼을 바로 누를 수 있고 취소 주문에는 복원과 삭제를 남긴다', () => {
  const pending = { ...order(1, 1, 0), reviewVersion: '2', canEditDelivery: true, canManuallyCancel: true };
  const canceled = { ...order(2, 1, 0), reviewVersion: '2', manuallyCanceled: true, canManuallyCancel: true };
  const { rows } = render([pending, canceled], []);
  const [active, inactive] = rows.map(row => {
    const groups = statusCell(row).children.filter(node => node.classList.contains('intake-order-actions'));
    assert.equal(groups.length, 1);
    const [actions] = groups;
    assert.equal(actions.tagName, 'div');
    assert.ok(actions.children.every(button => button.tagName === 'button'
      && button.classList.contains('intake-action') && !button.disabled && typeof button.listeners.click === 'function'));
    return actions.children.map(button => button.textContent).sort();
  });
  assert.deepEqual(active, ['바코드 연결', '배송 정보', '삭제', '수동 취소'].sort());
  assert.deepEqual(inactive, ['삭제', '취소 되돌리기'].sort());
  assert.equal(descendants(productCell(rows[1]), node => node.classList.contains('intake-name-edit')).length, 0);
});

test('분리된 상품이 다른 주문과 상자를 공유하면 해당 상자의 합배송도 표시한다', () => {
  const { rows } = render([order(1, 2, 2), order(2, 1, 1)], [box(4, [1, 1], [2, 1]), box(5, [1, 1])]);
  const split = orderRows(rows, 1);
  assert.deepEqual(badges(split), ['분리배송', '합배송']);
  assert.match(packingCell(split[0]).textContent, /합배송/);
  assert.doesNotMatch(packingCell(split[1]).textContent, /합배송/);
  assert.deepEqual(badges(orderRows(rows, 2)), ['합배송']);
});

test('출고 이력은 분리 테두리와 같은 상자의 안쪽 합배송 테두리를 겹쳐 표시한다', () => {
  const orders = [order(1, 2, 0), order(2, 2, 0), order(3, 1, 0)]
    .map(item => ({ ...item, quantity: 0, registeredQuantity: item.quantity, state: 'closed' }));
  const dispatched = (id, ...items) => ({ ...box(id, ...items), dispatchNumber: '20261211-00' + id });
  const shipments = [dispatched(1, [1, 1]), dispatched(2, [1, 1], [2, 2]), dispatched(3, [3, 1])];
  for (const hash of ['', '#packing']) {
    const { rows } = render(orders, [], { dispatchBoxes: shipments, hash });
    const [solo, packedMain] = orderRows(rows, 1), [packedCover] = orderRows(rows, 2);
    assert.ok(solo.classList.contains('pack-group-split') && packedMain.classList.contains('pack-group-split'));
    assert.equal(solo.classList.contains('pack-inner-combined'), false);
    assert.ok(packedMain.classList.contains('pack-inner-combined') && packedMain.classList.contains('pack-inner-start'));
    assert.equal(packedMain.classList.contains('pack-inner-end'), false);
    assert.ok(packedCover.classList.contains('pack-inner-combined') && packedCover.classList.contains('pack-inner-end'));
    assert.equal(packedCover.classList.contains('pack-inner-start'), false);
  }
  const { rows } = render([orders[0], orders[2], orders[1]], [], { dispatchBoxes: shipments });
  const [between] = orderRows(rows, 3);
  assert.equal(between.classList.contains('pack-inner-combined'), false);
  assert.ok(orderRows(rows, 1)[1].classList.contains('pack-inner-end'));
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
  assert.match(statusCell(rows[0]).textContent, /^출고 등록$/);
  assert.equal(descendants(rows[0], el => el.tagName === 'button' && !el.classList.contains('intake-status-button') || el.type === 'checkbox').length, 0);
  assert.match(statusCell(rows[1]).textContent, /부분 출고 등록.*등록 1개 · 남음 1개/);
  assert.equal(descendants(rows[1], el => el.type === 'checkbox').length, 1);
  assert.match(statusCell(rows[2]).textContent, /판매채널 취소/);
  assert.match(statusCell(rows[3]).textContent, /system0 출고 보류/);
  assert.equal(descendants(rows[3], el => el.type === 'checkbox').length, 0);
});

test('출고가 막힌 주문의 상태 바로 아래에 해당 주문의 사유를 표시한다', () => {
  const pendingAddress = { ...order(1, 1, 0), state: 'unverified', naverAddressRefreshPending: true };
  const ready = { ...order(2, 1, 0), availableQuantity: 1 };
  const missingAddress = { ...order(3, 1, 0), availableQuantity: 1, destinationReady: false };
  const { rows } = render([pendingAddress, ready, missingAddress], [], { packingOrders: [ready, missingAddress] });
  const notices = rows.map(row => descendants(statusCell(row), node => node.classList.contains('destination-attention')));
  assert.match(findClass(statusCell(rows[0]), 'intake-statuses').textContent, /배송지 확인 필요/);
  assert.match(notices[0][0].textContent, /네이버에서 변경된 배송지를 아직 확인하지 못했습니다/);
  assert.equal(notices[1].length, 0);
  assert.match(notices[2][0].textContent, /수취인과 기본 주소/);
});

test('출고 등록은 상자별 실제 수취인을 먼저 표시하고 합배송 상품별 수량과 주문번호를 구분한다', async () => {
  const orders = [
    { ...order(1, 2, 2), recipient: '원래 수취인' },
    { ...order(2, 2, 2), cleanedName: '추가 커버' },
    { ...order(3, 2, 0), provider: 'coupang', orderId: '쿠팡주문-33', availableQuantity: 2, recipient: '김가상' },
  ];
  const shipping = { recipient: '김가상', phone: '010-0000-1001', baseAddress: '서울 가상구 한길 1', detailedAddress: '301호', memo: '출입 안내 5678*' };
  const boxes = [
    { ...box(4, [1, 1], [2, 2]), shipping },
    { ...box(5, [1, 1]), hasDeliveryOverride: true, shipping: {
      recipient: '이실습', phone: '010-0000-2002', baseAddress: '서울 가상구 두길 2', detailedAddress: '302호' } },
  ];
  const listed = orders.map(item => ({ ...item, shipping: { ...shipping, phone: '010-0000-3003' } }));
  let request;
  const { get } = render(listed, boxes, { packingOrders: orders, version: 'current', fetch: async (url, options) => {
    request = [url, JSON.parse(options.body)];
    return { ok: false, json: async () => ({ error: '테스트 종료' }) };
  } });
  await get('open-dispatch').listeners.click();
  const [combined, separate, single] = get('dispatch-choices').children;
  const firstStrong = row => descendants(row, node => node.tagName === 'strong')[0].textContent;
  assert.deepEqual([combined, separate, single].map(firstStrong), ['김가상', '이실습', '김가상']);
  assert.match(combined.textContent, /010-0000-1001.*301호.*합배송.*분리배송.*상자 4 · 3개/);
  assert.match(combined.textContent, /상품 1.*네이버.*test-order-1.*1개.*추가 커버.*test-order-2.*2개/);
  assert.match(separate.textContent, /010-0000-2002.*서울 가상구 두길 2 302호.*분리배송/);
  assert.doesNotMatch(separate.textContent, /원래 수취인|한길 1/);
  assert.match(single.textContent, /010-0000-3003.*서울 가상구 한길 1.*상품 3.*쿠팡.*쿠팡주문-33.*2개/);
  assert.doesNotMatch(get('dispatch-choices').textContent, /5678|test-order-3/);
  assert.equal(get('dispatch-selected').textContent, '선택 3상자 · 상품 6개');
  const [check] = descendants(combined, node => node.type === 'checkbox');
  check.checked = false;
  check.listeners.change();
  assert.equal(get('dispatch-selected').textContent, '선택 2상자 · 상품 3개');
  await get('confirm-dispatch').listeners.click();
  assert.deepEqual(request, ['/api/order-intake/dispatch', { expectedVersion: 'current', boxIds: [5], orderItemIds: [3] }]);
});

test('검색에서 일부만 보이는 상자와 숨겨진 주문은 출고 선택에서 제외한다', () => {
  const first = { ...order(1, 2, 1), availableQuantity: 1 };
  const second = { ...order(2, 1, 1), availableQuantity: 0 };
  const third = { ...order(3, 1, 0), availableQuantity: 1 };
  const { get, rows } = render([first], [box(4, [1, 1], [2, 1])], { packingOrders: [first, second, third], scopeOrderIds: [1] });
  assert.match(packingCell(rows[0]).textContent, /상자 4 · 1개/);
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
  const summaries = rows => rows.flatMap(row => descendants(deliveryCell(row), el => el.classList.contains('intake-delivery-summary')));
  const [first, second] = orderRows(rows, 1);
  assert.match(summaries([first])[0]?.textContent, /박수취.*010-0000-1100.*서울시 테스트로 11 101호/);
  assert.match(summaries([second])[0]?.textContent, /최수취.*010-0000-3300.*경기도 테스트로 33 303호/);
  assert.match(packingCell(first).textContent, /상자 배송 정보/);
  assert.match(packingCell(second).textContent, /상자 배송 정보 별도 지정/);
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
  assert.deepEqual(split.map(quantityText), ['1개', '1개', '1개', '1개']);
  const boxLabels = split.map(row => packingCell(row).textContent).join(' ');
  assert.match(boxLabels, /상자 4 · 1개/);
  assert.match(boxLabels, /상자 11 · 1개/);
  assert.match(boxLabels, /출고 상자 20261202-001 · 1개/);
  assert.doesNotMatch(boxLabels, /상자 12 · 1개/);
  assert.ok(badges(split).includes('분리배송'));
  const old = split.filter(row => statusCell(row).textContent === '출고 등록');
  assert.equal(old.length, 2);
  assert.deepEqual(old.map(quantityText), ['1개', '1개']);
  const signed = old.find(row => deliveryCell(row).textContent.includes(shippedShipping.recipient));
  assert.ok(signed);
  assert.match(deliveryCell(signed).textContent, /등록 수취인.*010-0000-1200.*성남시 가상길 12 101호/);
  assert.deepEqual(split.map(row => descendants(row, el => el.type === 'checkbox').length), [0, 0, 0, 1]);
  assert.match(packingCell(split.at(-1)).textContent, /미배정 1개/);
  assert.equal(split.flatMap(row => descendants(row, el => el.tagName === 'button' && el.textContent === '상자 배송 정보')).length, 1);

  const combined = [...orderRows(rows, 2), ...orderRows(rows, 3)];
  assert.deepEqual(badges(combined), ['합배송']);
  assert.ok(combined.every(row => row.classList.contains('pack-group-combined')));
  for (const row of [...old, ...combined]) {
    assert.match(statusCell(row).textContent, /^출고 등록$/);
    assert.equal(descendants(row, el => el.tagName === 'button' && !el.classList.contains('intake-status-button') || el.type === 'checkbox').length, 0);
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
  assert.equal(quantityText(editable[0]), '2개');
  assert.match(packingCell(editable[0]).textContent, /미배정 2개/);
});

test('송장 연결·판매채널 송장 등록 완료를 합배송과 분리배송의 상자별 상태로 표시한다', () => {
  const [split, first, second, manual] = [1, 2, 3, 4].map(id => ({ ...order(id, 0, 0),
    orderId: `test-order-${id}`, provider: id === 1 ? 'coupang' : id === 4 ? 'manual' : 'naver',
    registeredQuantity: id === 1 ? 2 : 1 }));
  const dispatchBoxes = [
    { ...box(4, [1, 1]), tracking: { number: '45681000004', carrierName: '로젠택배' }, canComplete: true },
    { ...box(5, [1, 1]), tracking: { number: '45681000005', carrierName: '로젠택배' },
      completedAt: '2026-12-04T01:00:00.000Z', completionSource: 'manual', canUndo: true },
    { ...box(6, [2, 1], [3, 1]), canCheckNaver: true },
    { ...box(7, [4, 1]), completedAt: '2026-12-04T01:00:00.000Z', completionSource: 'manual' },
  ];
  const { rows } = render([split, first, second, manual], [], { dispatchBoxes });
  const completionButtons = row => descendants(row, node => node.classList.contains('dispatch-completion-action'));
  assert.deepEqual(orderRows(rows, 1).flatMap(completionButtons).map(button => button.textContent), ['판매채널 등록 확인', '완료 되돌리기']);
  assert.equal([...orderRows(rows, 2), ...orderRows(rows, 3)].flatMap(completionButtons).length, 1);
  assert.deepEqual(orderRows(rows, 1).map(row => statusCell(row).textContent), ['송장 연결', '판매채널 송장 등록 완료']);
  assert.equal(statusCell(orderRows(rows, 4)[0]).textContent, '출고 완료');
  const [pending, complete] = orderRows(rows, 1);
  assert.match(packingCell(pending).textContent, /로젠택배 45681000004.*쿠팡 등록 미확인/);
  assert.match(packingCell(complete).textContent, /로젠택배 45681000005/);
  assert.doesNotMatch(packingCell(complete).textContent, /등록 미확인/);
});

test('분리배송의 상태 버튼은 해당 출고 이력을 열고 완료 주문의 네이버 상태를 갱신한다', async () => {
  const product = { ...order(1, 0, 0), registeredQuantity: 2, state: 'closed' };
  const at = '2026-12-11T07:40:00.000Z';
  const shipments = [4, 5].map(id => ({ ...box(id, [1, 1]), dispatchNumber: `20261211-00${id}`, completedAt: at }));
  const claim = { code: 'RETURNING', label: '반품 처리 중', observedAt: at, highlight: true };
  const calls = [];
  let checked = false;
  const { get, readOrders } = render([product], [], { dispatchBoxes: shipments, fetch: async (url, options) => {
    calls.push([url, options.method]);
    let response;
    if (url.endsWith('/status-history?boxId=5')) response = { entries: [{ at, label: '판매채널 송장 등록 완료', dispatchNumber: shipments[1].dispatchNumber }],
      channelStatus: checked ? claim : undefined, canRefreshNaver: true };
    else if (url.endsWith('/channel-status/check')) { checked = true; response = {}; }
    else if (url === '/api/order-intake?view=management') response = { orders: [{ ...product, channelStatus: claim }], dispatchBoxes: shipments, summary: {} };
    else if (url === '/api/order-intake/packing') response = { boxes: [], orders: [] };
    else assert.fail(`예상하지 않은 경로 ${url}`);
    return { ok: true, json: async () => response };
  } });

  const secondStatus = findClass(statusCell(readOrders()[1]), 'intake-status-button');
  await secondStatus.listeners.click();
  assert.equal(get('order-status-history').open, true);
  assert.match(get('order-status-order').textContent, /test-order-1.*20261211-005/);
  assert.match(get('order-status-entries').textContent, /판매채널 송장 등록 완료.*20261211-005/);
  assert.doesNotMatch(get('order-status-entries').textContent, /20261211-004/);
  assert.equal(get('manual-tracking-form').hidden, true);
  assert.equal(get('order-status-naver-check').hidden, false);
  await get('order-status-naver-check').listeners.click();
  assert.deepEqual(calls, [
    ['/api/order-intake/orders/1/status-history?boxId=5', undefined],
    ['/api/order-intake/orders/1/channel-status/check', 'POST'],
    ['/api/order-intake?view=management', undefined], ['/api/order-intake/packing', undefined],
    ['/api/order-intake/orders/1/status-history?boxId=5', undefined],
  ]);
  assert.match(get('order-status-current').textContent, /반품 처리 중/);
  assert.match(get('order-status-entries').textContent, /판매채널 송장 등록 완료/);
  assert.ok(readOrders().every(row => findClass(statusCell(row), 'intake-status-button').textContent === '반품 처리 중'));
});

test('전화 주문 상자에 송장을 저장하고 실제 출고 확인은 별도 조작으로 남긴다', async () => {
  const product = { ...order(1, 0, 0), provider: 'manual', registeredQuantity: 1 };
  const shipment = { ...box(4, [1, 1]), dispatchNumber: '20261211-004' };
  const at = '2026-12-11T07:40:00.000Z', calls = [];
  const number = '01234567890';
  let attached = false;
  const { get, readOrders } = render([product], [], { dispatchBoxes: [shipment], fetch: async (url, options) => {
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push([url, body]);
    let response;
    if (url.endsWith('/status-history?boxId=4')) response = { entries: [{ at, label: attached ? '송장 연결' : '출고 등록' }],
      canRefreshNaver: false, manualTracking: attached ? undefined : { boxId: 4, carriers: [{ code: 'KGB', name: '로젠택배' }] } };
    else if (url === '/api/dispatch-completion/4/manual-tracking') { attached = true; response = {}; }
    else if (url === '/api/order-intake?view=management') response = { orders: [product],
      dispatchBoxes: [{ ...shipment, tracking: { number, carrierName: '로젠택배' }, canComplete: true }], summary: {} };
    else if (url === '/api/order-intake/packing') response = { boxes: [], orders: [] };
    else assert.fail(`예상하지 않은 경로 ${url}`);
    return { ok: true, json: async () => response };
  } });

  await findClass(statusCell(readOrders()[0]), 'intake-status-button').listeners.click();
  assert.equal(get('manual-tracking-form').hidden, false);
  assert.equal(get('order-status-naver-check').hidden, true);
  assert.equal(get('manual-tracking-carrier').children[0].textContent, '로젠택배');
  get('manual-tracking-carrier').value = 'KGB';
  get('manual-tracking-number').value = '123';
  get('manual-tracking-reason').value = '전화 주문의 실제 송장 확인';
  const submit = () => get('manual-tracking-form').listeners.submit({ preventDefault() {} });
  await submit();
  assert.equal(calls.length, 1);
  assert.match(get('order-status-feedback').textContent, /10~14자리/);
  get('manual-tracking-number').value = number;
  await submit();

  assert.deepEqual(calls[1], ['/api/dispatch-completion/4/manual-tracking', {
    carrierCode: 'KGB', trackingNumber: number, reason: '전화 주문의 실제 송장 확인',
  }]);
  assert.equal(get('manual-tracking-form').hidden, true);
  assert.match(get('order-status-entries').textContent, /송장 연결/);
  const [row] = readOrders();
  assert.equal(findClass(statusCell(row), 'intake-status-button').textContent, '송장 연결');
  assert.match(packingCell(row).textContent, /로젠택배 01234567890/);
  assert.equal(findClass(packingCell(row), 'dispatch-completion-action').textContent, '출고 확인');
});
