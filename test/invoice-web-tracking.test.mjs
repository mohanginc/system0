import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../public/invoices.js', import.meta.url), 'utf8');
class Node {
  constructor(tag = 'div') {
    this.tagName = tag; this.children = []; this.dataset = {}; this.files = []; this.value = '';
    const tokens = () => (this.className || '').split(/\s+/).filter(Boolean);
    this.classList = {
      add: (...names) => { this.className = [...new Set([...tokens(), ...names])].join(' '); },
      remove: (...names) => { this.className = tokens().filter(token => !names.includes(token)).join(' '); },
      contains: name => tokens().includes(name),
      toggle: (name, on = !tokens().includes(name)) => {
        if (on) this.classList.add(name);
        else this.classList.remove(name);
        return on;
      },
    };
    this.listeners = new Map();
  }
  append(...nodes) { this.children.push(...nodes); }
  add(option) { this.children.push(option); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute() {}
  addEventListener(type, callback) { this.listeners.set(type, callback); }
  showModal() { this.open = true; }
  close() { this.open = false; }
  click() { this.clicked = true; }
  remove() {}
}
const reviewGroup = (changes = {}) => ({ key: 'shipment-1', internalId: 'mock-internal-1', orderId: 'mock-order-1', recipient: '모의 수취인',
  itemIds: [1, 2], productOrderIds: ['mock-product-1', 'mock-product-2'],
  candidates: [{ trackingNumber: '001234567001', round: '1', valid: true, currentFile: false },
    { trackingNumber: '001234567002', round: '2', valid: true, currentFile: true }],
  selectedTrackingNumber: '', mode: null, needsSelection: true, replacementTrackingNumber: '001234567002', replacementEligible: true, ...changes });
const readyToExport = { create: true, pendingCount: 1 };
const needsPrecheck = { create: false, pendingCount: 0, reason: '네이버 등록 상태를 확인한 뒤 엑셀을 만들어 주세요.' };
const detail = (changes = {}) => ({ run: { id: 8, matchingVersion: 'mock-version', generatedAt: null, savedFileAvailable: false }, viewVersion: 'version-1',
  items: [1, 2].map(id => ({ id, decision: 'include', note: '', registrationState: 'unchecked', blockingIssueKeys: [] })),
  orders: [], issues: [], fileActions: { ...needsPrecheck, reason: '송장 선택 1건이 남았습니다.' },
  trackingReview: { groups: [reviewGroup()], pendingCount: 1, replacementCount: 1 }, ...changes });
function harness(initial = detail()) {
  const nodes = new Map(), calls = [], confirms = [];
  const getNode = id => { if (!nodes.has(id)) nodes.set(id, new Node()); return nodes.get(id); };
  const context = vm.createContext({ console, URL, URLSearchParams, AbortSignal, setTimeout, clearTimeout,
    document: { body: getNode('body'), getElementById: getNode, createElement: tag => new Node(tag), createTextNode: text => Object.assign(new Node('#text'), { textContent: text }),
      createDocumentFragment: () => new Node('fragment'), querySelectorAll: () => [] },
    window: { location: { search: '' }, addEventListener() {}, confirm: text => { confirms.push(text); return true; } },
    Option: class extends Node { constructor(text, value) { super('option'); this.textContent = text; this.value = value; } },
    fetch: () => new Promise(() => {}), fixture: initial,
    mockApi: async (url, options) => { calls.push({ url, body: JSON.parse(options.body) }); return initial; },
  });
  vm.runInContext(source, context);
  vm.runInContext(`const renderItemsForTest = renderItems, renderOutsideTargetForTest = renderOutsideTarget, showRunForTest = showRun, apiForTest = api;
    current = fixture; busy = false;
    api = (...args) => mockApi(...args);
    renderItems = () => {
      exportChecks.clear();
      for (const item of current.items) appendExportChoice(element('td'), {}, [item]);
    };
    renderItems(); renderIssues = () => {}; loadHistory = async () => {};
    showRun = data => { current = data; itemChanges.clear(); issueChanges.clear(); trackingChanges.clear(); };`, context);
  const fileButton = () => childrenWith(nodes.get('registration-rows'), 'button').find(node => node.classList.contains('registration-file'));
  const fileCount = () => childrenWith(nodes.get('registration-rows'), 'span').find(node => node.classList.contains('registration-count')).textContent;
  return { context, calls, nodes, fileButton, fileCount, confirms, run: code => vm.runInContext(code, context),
    plain: code => JSON.parse(JSON.stringify(vm.runInContext(code, context))) };
}

const childrenWith = (node, tag) => [node, ...node.children.flatMap(child => childrenWith(child, tag))].filter(child => child.tagName === tag);
const submit = h => h.nodes.get('invoice-action-form').onsubmit({ preventDefault() {} });

test('송장 작업 카드는 파일 정보만 표시하고 해당 작업을 연다', () => {
  const h = harness();
  h.run(`const opened = []; loadRun = id => opened.push(id);
    runs = [{ id: 7, fileCreatedAt: '2026-12-07T01:00:00Z', carrierName: '로젠택배',
      files: [{ name: '로젠 출력완료.xlsx' }], registrationState: 'conflict', registrationSummary: { complete: 27, total: 28 } }];
    renderHistory();`);
  const [card] = childrenWith(h.nodes.get('run-list'), 'button');
  assert.deepEqual(card.children.map(child => child.tagName), ['strong', 'small', 'small']);
  assert.deepEqual(card.children.slice(1).map(child => child.textContent), ['로젠택배', '파일: 로젠 출력완료.xlsx']);
  card.listeners.get('click')();
  assert.deepEqual(h.plain('opened'), [7]);
});

test('다른 처리일에 만든 송장 카드의 처리일을 표시하고 현재 날짜에서 연다', () => {
  const h = harness();
  h.run(`const opened = []; loadRun = (...args) => opened.push(args);
    selectedSourceDate = '2026-12-14';
    runs = [{ id: 7, sourceDate: '2026-12-13', fileCreatedAt: '2026-12-14T00:48:00Z', carrierName: '로젠택배', files: [] }];
    renderHistory();`);
  const [card] = childrenWith(h.nodes.get('run-list'), 'button');
  assert.equal(card.children[2].textContent, '작업일 2026-12-13');
  card.listeners.get('click')();
  assert.deepEqual(h.plain('opened'), [[7, { preserveDate: true }]]);
});

test('저장한 원본의 재매칭은 첨부 없이 공용 API를 호출하고 새 작업을 연다', async () => {
  const prior = detail({ run: { id: 8, rematchAvailable: true } });
  const h = harness(prior), next = detail({ run: { id: 9, rematchAvailable: false } });
  h.context.mockApi = async (url, options) => {
    h.calls.push({ url, method: options.method, body: JSON.parse(options.body) });
    return next;
  };
  h.run("refreshControls(); $('saved-naver-password').value = 'test-password'; saveItemDraft(current.items[0], {note: '미저장 검토'}); refreshControls();");
  assert.equal(h.nodes.get('rematch-saved-form').hidden, false);
  assert.equal(h.nodes.get('rematch-saved-button').disabled, true);
  const submitRematch = () => h.nodes.get('rematch-saved-form').listeners.get('submit')({ preventDefault() {} });
  await submitRematch();
  assert.equal(h.calls.length, 0);
  h.run('itemChanges.clear(); refreshControls();');
  await submitRematch();
  assert.deepEqual(h.calls, [{ url: '/api/invoices/8/rematch', method: 'POST', body: { naverPassword: 'test-password' } }]);
  assert.equal(h.run('current.run.id'), 9);
  assert.equal(h.nodes.get('saved-naver-password').value, '');
  assert.equal(h.nodes.get('rematch-saved-form').hidden, true);
});

test('잠긴 상품주문의 후보를 실제 송장 확인으로 미리보고 두 상품의 송장을 정해진 범위에 저장한다', async () => {
  const candidates = [{ trackingNumber: '001234567001', internalId: 'parcel-a', valid: null },
    { trackingNumber: '001234567002', internalId: 'parcel-b', valid: true },
    { trackingNumber: '001234567003', internalId: 'parcel-a', valid: null }];
  const groups = ['13cm', '15cm', '20cm'].map((productName, index) => ({ recipient: '모의 수취인', orderId: index < 2 ? 'order-1' : 'order-2',
    productOrderId: `product-${index + 1}`, productName, modes: ['separate', 'combined', 'replace', 'split'], candidates }));
  const h = harness(detail({ manualTracking: { groups } }));
  h.context.mockApi = async (url, options) => {
    const body = JSON.parse(options.body); h.calls.push({ url, body });
    return { ...h.context.fixture, changed: body.resolutions.length, confirmations: body.resolutions.map(resolution => ({ ...resolution,
      productName: groups.find(group => group.productOrderId === resolution.productOrderId).productName })) };
  };
  h.run('openManualTracking(current.manualTracking.groups[0]);');
  const fields = childrenWith(h.nodes.get('invoice-action-fields'), 'fieldset');
  assert.equal(fields.length, 2);
  const choose = (field, trackingNumber) => {
    const [number, mode] = childrenWith(field, 'select');
    number.value = trackingNumber; number.listeners.get('change')();
    mode.value = 'separate'; mode.listeners.get('change')();
  };
  assert.match(childrenWith(fields[0], 'option')[1].textContent, /001234567001.*사용 여부 확인 필요/);
  choose(fields[0], '001234567001'); choose(fields[1], '001234567002');
  childrenWith(fields[0], 'select')[2].value = 'unused';
  await submit(h);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].url, '/api/invoices/8/confirm-tracking');
  assert.deepEqual(h.calls[0].body, { expectedVersion: 'version-1', validateOnly: true, resolutions: [
    { productOrderId: 'product-1', trackingNumber: '001234567001', mode: 'separate', unusedTrackingNumbers: ['001234567003'], usedTrackingNumbers: [] },
    { productOrderId: 'product-2', trackingNumber: '001234567002', mode: 'separate', unusedTrackingNumbers: [], usedTrackingNumbers: [] },
  ] });
  assert.match(childrenWith(h.nodes.get('invoice-action-preview'), 'li')[0].textContent, /미사용 001234567003/);
  await submit(h);
  assert.deepEqual(h.calls[1].body, { ...h.calls[0].body, validateOnly: false });
  assert.equal(h.nodes.get('invoice-action-dialog').open, false);
});

test('선택한 합배송 상품주문만 등록용 엑셀로 요청하며 같은 주문이 두 행에 있어도 중복되지 않는다', async () => {
  const items = [1, 2, 3].map(id => ({ id, productOrderId: 'product-' + id, trackingNumber: '00123456700' + id,
    decision: 'include', registrationPrecheck: 'pending', canExport: true, issues: [] }));
  const order = { state: 'ready', channels: ['naver'], trackingNumbers: ['001234567001'], source: {}, recipient: '모의 박수취인' };
  const h = harness(detail({ items, fileActions: { create: true, pendingCount: 3 }, trackingReview: { groups: [] },
    orders: [{ ...order, itemIds: [1, 2] }, { ...order, itemIds: [2] }, { ...order, itemIds: [3], recipient: '모의 김수취인' }] }));
  h.run(`renderItems = renderItemsForTest; renderOutsideTarget = () => {}; renderUnmatched = () => {};
    $('item-filter').value = 'all'; renderItems();`);
  const checkboxes = () => childrenWith(h.nodes.get('item-rows'), 'input').filter(input => input.classList.contains('invoice-export-check'));
  assert.deepEqual(h.plain('selectedExportIds()'), ['product-1', 'product-2', 'product-3']);
  const first = checkboxes()[0];
  first.checked = false; first.listeners.get('change')();
  assert.equal(checkboxes()[1].checked, false);
  assert.equal(h.nodes.get('export-select-all').indeterminate, true);
  assert.deepEqual(h.plain('selectedExportIds()'), ['product-3']);
  first.checked = true; first.listeners.get('change')();
  h.run("$('search').value = '박수취인'; renderItems();");
  assert.deepEqual(h.plain('selectedExportIds()'), ['product-1', 'product-2']);
  h.context.mockApi = async (url, options) => {
    h.calls.push({ url, body: JSON.parse(options.body) });
    return { file: { id: 22 }, skipped: [] };
  };
  h.context.fetch = async url => {
    h.calls.push({ url }); return { ok: false, json: async () => ({ error: '전송 실패' }) };
  };
  await h.fileButton().listeners.get('click')();
  assert.deepEqual(h.calls, [
    { url: '/api/invoices/8/additional-files', body: { expectedVersion: 'version-1', mode: 'pending', productOrderIds: ['product-1', 'product-2'] } },
    { url: '/api/invoices/8/additional-files/22' },
  ]);
  assert.equal(h.nodes.get('message').textContent, '전송 실패');
  assert.equal(h.fileButton().disabled, false);
});

test('전체 확인용 엑셀은 선택과 무관하게 미리보기 후 내려받는다', async () => {
  const h = harness(detail({ items: [{ id: 1, productOrderId: 'product-1' }, { id: 2, productOrderId: 'product-2' }] }));
  const file = { id: 22, filename: '확인.xlsx', mode: 'all', productOrderIds: ['product-2'] };
  h.context.mockApi = async (url, options) => {
    if (!options) return { files: [file] };
    const body = JSON.parse(options.body); h.calls.push({ url, body });
    return { viewVersion: 'version-1', file: body.validateOnly ? null : file,
      included: [{ productOrderId: 'product-2', trackingNumber: '001234567002' }],
      skipped: [{ productOrderId: 'product-1', code: 'hold', reason: '보류' }] };
  };
  h.run('openFullExport()'); await submit(h);
  assert.match(childrenWith(h.nodes.get('invoice-action-preview'), 'li')[1].textContent, /product-1.*\n보류/);
  await submit(h);
  assert.deepEqual(h.calls, [true, false].map(validateOnly => ({ url: '/api/invoices/8/additional-files', body: {
    expectedVersion: 'version-1', mode: 'all', productOrderIds: null, validateOnly } })));
  const link = h.nodes.get('body').children[0];
  assert.equal(link.href, '/api/invoices/8/additional-files/22'); assert.equal(link.clicked, true);
});

test('화면의 송장 선택은 교체·분할 모드를 구분해 새 업무 API로 저장한다', async () => {
  for (const mode of ['replace', 'split']) {
    const h = harness();
    h.run(`saveTrackingDraft(current.trackingReview.groups[0], { trackingNumber: '001234567002', mode: '${mode}' });`);
    await h.run('saveReview()');
    assert.deepEqual(h.calls, [{ url: '/api/invoices/8/tracking', body: { expectedVersion: 'version-1',
      choices: [{ key: 'shipment-1', trackingNumber: '001234567002', mode }] } }]);
  }
});

test('처리 방식을 고르지 않은 송장은 저장하지 않고 선택 초안을 유지한다', async () => {
  const h = harness();
  h.run("saveTrackingDraft(current.trackingReview.groups[0], { trackingNumber: '001234567002' });");
  await h.run('saveReview()');
  assert.equal(h.calls.length, 0); assert.equal(h.run('trackingChanges.size'), 1);
  assert.match(h.nodes.get('message').textContent, /교체·분할/);
});

test('원송장 행 없이 번호만 있는 재출력도 두 후보를 표시하고 라벨 확인 뒤 저장한다', async () => {
  const group = reviewGroup({ kind: 'reprint_reference', replaceEligible: true, replacementEligible: false,
    candidates: [{ trackingNumber: '001234567001', role: 'original', referenceOnly: true, valid: null, selectable: true },
      { trackingNumber: '001234567002', role: 'reprint', selectable: true }] });
  const h = harness(detail({ trackingReview: { groups: [group], pendingCount: 1 } }));
  const controls = () => h.run("trackingChoices({recipient:'모의 수취인',trackingNumbers:[]},current.items)").children[0];
  const select = controls().children[0].children[0];
  assert.deepEqual(Array.from(select.children.slice(1), option => option.textContent),
    ['원송장 (번호만 있음) · 001234567001', '재출력 송장 · 001234567002']);
  assert.equal(select.children[1].disabled, false);
  select.value = '001234567001'; select.listeners.get('change')();
  await h.run('saveReview()');
  assert.equal(h.calls.length, 0);
  const check = controls().children[1].children[0];
  check.checked = true; check.listeners.get('change')();
  await h.run('saveReview()');
  assert.deepEqual(h.calls[0].body.choices, [{ key: group.key, trackingNumber: '001234567001', mode: 'replace', acknowledgeOriginal: true }]);
});

test('합포장 상자에 송장이 두 장이면 적용 송장만 고르고 기존 검토 저장 버튼으로 저장한다', async () => {
  const group = reviewGroup({ kind: 'box_representative', replaceEligible: true, splitEligible: false, replacementEligible: false,
    candidates: ['001234567001', '001234567002'].map(trackingNumber => ({ trackingNumber, valid: null, selectable: true })) });
  const h = harness(detail({ trackingReview: { groups: [group], pendingCount: 1 } }));
  const controls = h.run("trackingChoices({recipient:'모의 수취인',trackingNumbers:[]},current.items)").children[0];
  const select = controls.children[0].children[0];
  assert.deepEqual(Array.from(select.children.slice(1), option => [option.value, option.disabled]),
    [['001234567001', false], ['001234567002', false]]);
  assert.equal(childrenWith(controls, 'select').length, 1);
  select.value = '001234567002'; select.listeners.get('change')();
  await h.run('saveReview()');
  assert.deepEqual(h.calls[0].body.choices, [{ key: group.key, trackingNumber: '001234567002', mode: 'replace' }]);
});

test('등록용 엑셀은 등록할 주문이 없으면 비활성화된다', () => {
  const group = reviewGroup({ kind: 'reprint_reference', mode: 'replace', needsSelection: false });
  const initial = detail({ run: { id: 8, generatedAt: '2026-11-23T00:53:00Z', savedFileAvailable: true },
    fileActions: readyToExport, trackingReview: { groups: [group], pendingCount: 0 } });
  initial.items[0].registrationState = 'complete';
  Object.assign(initial.items[1], { canExport: true, productOrderId: 'product-2' });
  const h = harness(initial);
  h.run('refreshControls()');
  assert.equal(h.fileButton().disabled, false);
  assert.equal(h.fileCount(), '1건 선택');
  h.run("current.items[1].registrationState = 'complete'; current.fileActions = { create: true, pendingCount: 0, reason: '동일 송장이 이미 등록되어 있습니다.' }; refreshControls();");
  assert.equal(h.fileButton().disabled, true);
  assert.equal(h.nodes.get('export-select-all').hidden, true);
  assert.equal(h.nodes.get('full-export-button').disabled, false);
  assert.match(h.nodes.get('export-note').textContent, /이미 등록/);
});

test('확인한 미등록 주문의 엑셀을 다운로드할 때 네이버를 다시 조회하지 않는다', async () => {
  const initial = detail({
    run: { id: 8, targetSource: 'collected_orders', createdAt: '2026-12-07T01:00:00Z' },
    items: [{ id: 1, productOrderId: 'product-1', canExport: true, decision: 'include', registrationState: 'pending', statusFresh: true, registrationPrecheck: 'pending', blockingIssueKeys: [] }],
    fileActions: readyToExport, trackingReview: { groups: [], pendingCount: 0 }, rematchRequired: false,
  });
  const h = harness(initial);
  h.context.setTimeout = () => {};
  h.context.URL = { createObjectURL: () => 'blob:invoice-test' };
  h.context.fetch = async (url, options) => {
    h.calls.push({ url, method: options.method, body: JSON.parse(options.body) });
    return { ok: true, blob: async () => ({ size: 1 }), headers: { get: () => '' } };
  };
  h.context.mockApi = async url => {
    h.calls.push({ url });
    return { ...initial, run: { ...initial.run, generatedAt: '2026-12-07T01:01:00Z' } };
  };
  h.run('refreshControls()');
  const button = h.fileButton();
  assert.equal(button.disabled, false);
  assert.equal(h.fileCount(), '1건 선택');
  await button.listeners.get('click')();
  assert.deepEqual(h.calls, [
    { url: '/api/invoices/8/file', method: 'POST', body: { mode: 'export', expectedVersion: 'version-1' } },
    { url: '/api/invoices/8' },
  ]);
  assert.equal(h.nodes.get('body').children[0].clicked, true);
  assert.equal(h.nodes.get('check-button').disabled, false);
  assert.equal(h.run('current.items[0].registrationState'), 'pending');
});

test('이전 경고 확인과 실제 배송지 확인을 구분하고 체크한 주문만 저장한다', async () => {
  const issue = { key: 'address-1', kind: 'box_recipient_mismatch', message: '로젠 파일의 주소를 확인하세요.',
    blocking: true, resolved: true, addressConfirmable: true, addressConfirmed: false };
  const h = harness(detail({
    fileActions: readyToExport,
    items: [
      { id: 1, decision: 'hold', issues: [issue.key] },
      { id: 2, decision: 'hold', issues: ['address-2'] },
      { id: 3, productOrderId: 'product-3', canExport: true, decision: 'include', issues: [], registrationState: 'pending' },
    ],
    issues: [issue, { ...issue, key: 'address-2', resolved: false }],
    trackingReview: { groups: [], pendingCount: 0 },
  }));
  h.run('refreshControls()');
  assert.equal(h.fileButton().disabled, false);
  const warning = h.run('warningReview([current.issues[0]])');
  const [checkbox] = childrenWith(warning, 'input');
  assert.equal(checkbox.checked, false);
  assert.equal(checkbox.disabled, false);
  assert.equal(childrenWith(warning, 'label')[0].children[1].textContent, '실제 배송지가 같습니다');
  checkbox.checked = true; checkbox.listeners.get('change')();
  assert.equal(h.fileButton().disabled, true);
  await h.run('saveReview()');
  assert.deepEqual(h.calls, [{ url: '/api/invoices/8/items', body: {
    expectedVersion: 'version-1', changes: [], issueResolutions: [{ key: 'address-1', note: '', addressConfirmed: true }],
  } }]);
});

test('같은 주문 목록에서 주소 검토를 하고 연결 후 같은 자리에 일반 행을 표시한다', async () => {
  const review = { key: 'exact-label-key', recipient: '가상 수취인', productName: '가상 쿠션', dispatchNumber: '20261211-003',
    trackingNumber: '012345678901', dispatchAddress: '서울 가상구 테스트로 10 201호', courierAddress: '서울 가상구 테스트동 10-1 201호',
    boxId: 3, internalId: '202612110000000003', source: { fileHash: 'file-a', sourceSheet: '출력완료', sourceRow: 2 }, issueKeys: ['address-1'] };
  const issue = { key: 'address-1', kind: 'box_recipient_mismatch', message: '로젠 파일의 주소를 확인하세요.',
    blocking: true, addressConfirmable: true };
  const courier = { ...review, state: 'unsupported_mall', reason: '원본 검토 안내' };
  const otherRow = { ...courier, reason: '다른 원본 행', source: { ...courier.source, sourceRow: 3 } };
  const dispatch = (id, recipient, provider, itemIds, state, courierRowKeys = []) => ({ key: `dispatch-${id}`, sourceType: 'registered_dispatch',
    source: { dispatchBoxId: id, batchCreatedAt: '2026-12-11T04:00:00.000Z' }, dispatchBoxes: [{ id, dispatchNumber: `20261211-00${id}` }],
    channels: [provider], recipient, cleanedName: '가상 쿠션', state, itemIds, issues: id === 3 ? ['address-1'] : [],
    trackingNumbers: [id === 3 ? review.trackingNumber : `01234567890${id}`], courierRowKeys });
  const naverPending = dispatch(3, '가상 수취인', 'naver', [1], 'hold'), naverReady = dispatch(5, '네이버 수취인', 'naver', [2], 'ready');
  const manual = dispatch(4, '전화 수취인', 'manual', [], 'ready', ['manual-courier']);
  const coupang = dispatch(6, '쿠팡 수취인', 'coupang', [], 'ready', ['coupang-courier']);
  const initial = detail({ summary: {}, addressReviews: [review], orders: [naverPending, naverReady], knownDispatchOrders: [coupang, manual],
    trackingReview: { groups: [], pendingCount: 0 },
    unmatchedCouriers: [courier, otherRow, { ...courier, key: 'manual-courier' }, { ...courier, key: 'coupang-courier' }], issues: [issue], items: [
    { id: 1, productOrderId: 'naver-1', decision: 'hold', note: '', registrationState: 'unchecked', issues: ['address-1'], blockingIssueKeys: ['address-1'] },
    { id: 2, productOrderId: 'naver-2', decision: 'include', note: '', registrationState: 'unchecked', issues: [], blockingIssueKeys: [] },
  ] });
  const h = harness(initial);
  h.context.mockApi = async (url, options) => {
    const body = JSON.parse(options.body);
    h.calls.push({ url, body });
    return body.decision === 'hold' ? initial : { ...initial, viewVersion: 'version-2', addressReviews: [], resolvedAddressReviews: [review],
      orders: [{ ...naverPending, state: 'ready' }, naverReady],
      items: [{ ...initial.items[0], decision: 'include', blockingIssueKeys: [] }, initial.items[1]],
      issues: [{ ...issue, resolved: true, blocking: false, addressConfirmed: true }] };
  };
  h.run(`showRun = showRunForTest; renderPreview = () => {}; renderRegistrationResult = () => {};
    renderHistory = () => {}; loadArchivedFiles = () => {}; renderItems = renderItemsForTest; renderOutsideTarget = () => {};
    saveItemDraft(current.items[0], { note: '이 주문의 메모' });
    saveItemDraft(current.items[1], { decision: 'exclude', note: '다른 주문의 검토' });
    $('item-filter').value = 'all'; renderItems();`);
  const list = h.nodes.get('item-rows');
  const orderRows = () => list.children[0].children.filter(row => row.children[0]?.tagName === 'td');
  const caseCard = () => childrenWith(orderRows()[0], 'article')[0];
  const linkedBadges = row => childrenWith(row.children[3], 'span').filter(node => node.classList.contains('is-linked'));
  const expectRowOrder = () => {
    assert.equal(orderRows().length, 4);
    assert.deepEqual(orderRows().slice(1).map(row => row.children[0].children[0].textContent), ['전화 수취인', '네이버 수취인', '쿠팡 수취인']);
  };
  expectRowOrder();
  assert.equal(orderRows()[0].children.length, 1);
  h.run("$('item-filter').value = 'include'; renderItems();");
  assert.deepEqual(orderRows().map(row => row.children[0].children[0].textContent), ['전화 수취인', '네이버 수취인', '쿠팡 수취인']);
  h.run("$('item-filter').value = 'all'; renderItems();");
  assert.equal(orderRows()[0].children[0].colSpan, 5);
  assert.deepEqual(childrenWith(caseCard(), 'dd').map(node => node.textContent), [review.dispatchAddress, review.courierAddress]);
  assert.ok(childrenWith(caseCard(), 'strong').some(node => node.textContent === `로젠 송장번호 ${review.trackingNumber}`));
  assert.equal(childrenWith(caseCard(), 'input').length, 0);
  const pendingWarning = h.run('warningReview([current.issues[0]])');
  assert.equal(childrenWith(pendingWarning, 'input').length, 0);
  assert.deepEqual(childrenWith(h.nodes.get('unmatched-rows'), 'tr').map(row => row.children[4].children.at(-1).textContent), ['다른 원본 행']);
  h.run("$('search').value = '012345678901'; renderItems();");
  assert.equal(orderRows().length, 1);
  assert.ok(caseCard());
  h.run("$('search').value = ''; renderItems();");

  const button = label => childrenWith(caseCard(), 'button').find(node => node.textContent === label);
  const holding = button('보류').listeners.get('click')();
  await button('이 송장 연결').listeners.get('click')();
  assert.equal(h.calls.length, 1);
  await holding;
  assert.equal(button('보류').disabled, true);
  assert.equal(childrenWith(caseCard(), 'span')[0].textContent, '보류');
  assert.equal(h.run('current.addressReviews.length'), 1);
  assert.match(h.nodes.get('address-review-feedback').textContent, /보류했습니다/);
  await button('이 송장 연결').listeners.get('click')();
  assert.deepEqual(h.calls, ['hold', 'confirm'].map(decision => ({ url: '/api/invoices/8/address-reviews',
    body: { key: review.key, expectedVersion: 'version-1', decision } })));
  assert.deepEqual(h.plain('[...itemChanges.values()]'), [
    { id: 1, decision: 'include', note: '이 주문의 메모' },
    { id: 2, decision: 'exclude', note: '다른 주문의 검토' },
  ]);
  const expectLinkedInPlace = () => {
    expectRowOrder();
    assert.equal(caseCard(), undefined);
    assert.equal(orderRows()[0].children.length, 5);
    assert.equal(orderRows()[0].children[0].children[0].textContent, '가상 수취인');
    const badges = orderRows().map(row => linkedBadges(row).map(badge => badge.textContent));
    assert.deepEqual(badges, Array.from({ length: 4 }, () => ['송장 연결']));
    assert.ok(childrenWith(orderRows()[0].children[2], 'strong').some(node => node.textContent === review.trackingNumber));
    assert.deepEqual(childrenWith(orderRows()[0].children[1], 'dd').map(node => node.textContent), [review.dispatchAddress, review.courierAddress]);
    assert.deepEqual(childrenWith(h.nodes.get('unmatched-rows'), 'tr').map(row => row.children[4].children.at(-1).textContent), ['다른 원본 행']);
  };
  expectLinkedInPlace();
  assert.match(h.nodes.get('address-review-feedback').textContent, /연결했습니다/);
  h.run('showRun(JSON.parse(JSON.stringify(current)));');
  expectLinkedInPlace();
});

test('저장된 전화·쿠팡 상자만 있으면 네이버 등록 영역을 접고 미확인 또는 혼합 파일에서는 표시한다', () => {
  const manual = { state: 'unsupported_mall', providers: ['manual'], dispatchBoxes: [{ id: 4 }] };
  const coupang = { state: 'unsupported_mall', providers: ['coupang'], dispatchBoxes: [{ id: 5 }] };
  const run = { id: 8, targetSource: 'collected_orders', matchingVersion: 'version-1' };
  const known = detail({ items: [], orders: [], summary: { total: 0 }, run, unmatchedCouriers: [manual, coupang] });
  const mixed = { ...known, items: [{ ...detail().items[0], productOrderId: 'product-1', canExport: true }], summary: { total: 1 }, fileActions: { create: true, pendingCount: 1 } };
  for (const [name, input, hidden] of [
    ['저장된 전화·쿠팡 상자', known, true],
    ['연결된 저장 상자가 없는 행', { ...known, unmatchedCouriers: [{ ...manual, dispatchBoxes: [] }] }, false],
    ['번호를 확인하지 못한 행', { ...known, unmatchedCouriers: [manual, { ...coupang, state: 'invalid_id' }] }, false],
    ['선택 범위의 네이버 주문', { ...known, orders: [{ sourceType: 'naver_only' }] }, false],
    ['네이버가 함께 있는 파일', mixed, false],
  ]) {
    const h = harness(input);
    h.run(`renderPreview = () => {}; renderRegistrationResult = () => {}; renderHistory = () => {};
      loadArchivedFiles = () => {}; showRunForTest(current);`);
    assert.equal(h.nodes.get('naver-result-section').hidden, hidden, name);
    assert.equal(h.nodes.get('naver-result-note').hidden, !hidden, name);
    if (input === mixed) assert.equal(h.fileButton().disabled, false);
  }
});

test('송장 선택이 남으면 새 파일 생성을 막고 정확한 남은 건수를 표시한다', () => {
  const h = harness(); h.run('refreshControls()');
  assert.equal(h.fileButton().disabled, true);
  assert.equal(h.nodes.get('tracking-review-count').textContent, '송장 선택 남음 1건');
  assert.match(h.nodes.get('export-note').textContent, /송장 선택 1건/);
});

test('이번 파일 교체는 확인 후 교체 가능한 미결 그룹만 함께 적용한다', async () => {
  const eligible = reviewGroup(), blocked = reviewGroup({ key: 'blocked', replacementEligible: false }), done = reviewGroup({ key: 'done', needsSelection: false });
  const h = harness(detail({ trackingReview: { groups: [eligible, blocked, done], pendingCount: 2 } }));
  await h.run('replaceCurrentTracking()');
  assert.equal(h.confirms.length, 1); assert.match(h.confirms[0], /내부 출고 1건 · 상품주문 2건/);
  assert.deepEqual(h.calls[0].body.choices, [{ key: 'shipment-1', trackingNumber: '001234567002', mode: 'replace' }]);
  const cancelled = harness(); cancelled.context.window.confirm = () => false;
  await cancelled.run('replaceCurrentTracking()'); assert.equal(cancelled.calls.length, 0);
});

test('버전이 바뀌어 저장이 거절되면 송장 선택 초안을 지우지 않는다', async () => {
  const h = harness(); h.context.mockApi = async () => { throw new Error('최신 화면을 확인해 주세요.'); };
  h.run("saveTrackingDraft(current.trackingReview.groups[0], { trackingNumber: '001234567002', mode: 'replace' });");
  await h.run('saveReview()');
  assert.equal(h.run('trackingChanges.size'), 1); assert.equal(h.run('current.viewVersion'), 'version-1');
});

test('송장 저장 뒤 다른 검토 저장이 실패하면 남은 초안으로 재시도하고 송장은 중복 저장하지 않는다', async () => {
  const h = harness(), saved = detail({ viewVersion: 'version-2', trackingReview: { groups: [reviewGroup({ mode: 'replace', needsSelection: false,
    selectedTrackingNumber: '001234567002' })], pendingCount: 0 } });
  let failed = false;
  h.context.mockApi = async (url, options) => {
    h.calls.push({ url, body: JSON.parse(options.body) });
    if (url.endsWith('/items') && !failed) { failed = true; throw new Error('검토 저장 실패'); }
    return saved;
  };
  h.run("saveTrackingDraft(current.trackingReview.groups[0], { trackingNumber: '001234567002', mode: 'replace' }); saveItemDraft(current.items[0], {note: '가상 검토'});");
  await h.run('saveReview()');
  assert.equal(h.run('trackingChanges.size'), 0); assert.equal(h.run('itemChanges.size'), 1);
  assert.equal(h.run('current.viewVersion'), 'version-2'); assert.match(h.nodes.get('message').textContent, /송장 선택은 저장/);
  await h.run('saveReview()');
  assert.equal(h.calls.filter(call => call.url.endsWith('/tracking')).length, 1);
  assert.equal(h.run('itemChanges.size'), 0);
});

test('저장이 완료된 뒤 내역 목록 조회만 실패하면 저장된 초안을 되살리지 않는다', async () => {
  const h = harness();
  h.run("loadHistory = async () => { throw new Error('목록 조회 실패'); }; saveTrackingDraft(current.trackingReview.groups[0], {trackingNumber:'001234567002',mode:'replace'}); saveItemDraft(current.items[0],{note:'가상 검토'});");
  await h.run('saveReview()');
  assert.equal(h.run('isDirty()'), false);
});

test('과거 첨부의 송장으로 바꾸면 교체 모드를 그대로 적용하지 않고 처리 방식을 다시 고르게 한다', () => {
  const h = harness();
  h.run("saveTrackingDraft(current.trackingReview.groups[0],{trackingNumber:'001234567002',mode:'replace'}); saveTrackingDraft(current.trackingReview.groups[0],{trackingNumber:'001234567001'});");
  assert.equal(h.run("trackingChanges.get('shipment-1').mode"), '');
});

test('기존 보관본과 추가·전체 파일을 같은 다시 받기 목록에 모은다', async () => {
  const h = harness(detail({ run: { id: 8, generatedAt: '2026-11-13T00:00:00Z', savedFileAvailable: true },
    trackingReview: { groups: [reviewGroup({ mode: 'replace', needsSelection: false, selectedTrackingNumber: '001234567002' })], pendingCount: 0 } }));
  h.context.mockApi = async () => ({ files: [
    { id: 2, mode: 'all', productOrderIds: ['p1', 'p2'], filename: '전체.xlsx' },
    { id: 1, mode: 'pending', productOrderIds: ['p2'], filename: '추가.xlsx' },
  ] });
  await h.run('loadArchivedFiles(current.run)');
  const links = childrenWith(h.nodes.get('invoice-file-list'), 'a');
  assert.deepEqual(links.map(link => link.href), ['/api/invoices/8/download', '/api/invoices/8/additional-files/2', '/api/invoices/8/additional-files/1']);
  assert.match(links[0].textContent, /기존 보관본/);
  assert.match(links[1].textContent, /전체 확인용.*2건/);
  assert.match(links[2].textContent, /등록용 추가본.*1건/);
  h.context.mockApi = async () => ({ files: [] });
  await h.run('current.run.savedFileAvailable = false; loadArchivedFiles(current.run)');
  assert.equal(h.nodes.get('invoice-file-history').hidden, true);
  assert.equal(childrenWith(h.nodes.get('invoice-file-list'), 'a').length, 0);
});

test('송장 선택과 메모를 함께 저장할 때 선택 전의 보류 상태로 되돌리지 않는다', async () => {
  const initial = detail(); initial.items.forEach(item => { item.decision = 'hold'; });
  const h = harness(initial), saved = detail({ viewVersion: 'version-2', trackingReview: { groups: [reviewGroup({ mode: 'replace', needsSelection: false })], pendingCount: 0 } });
  h.context.mockApi = async (url, options) => { h.calls.push({ url, body: JSON.parse(options.body) }); return saved; };
  h.run("saveItemDraft(current.items[0],{note:'가상 메모'}); saveTrackingDraft(current.trackingReview.groups[0],{trackingNumber:'001234567002',mode:'replace'});");
  await h.run('saveReview()');
  assert.deepEqual(h.calls[1].body, { expectedVersion: 'version-2', issueResolutions: [],
    changes: [{ id: 1, decision: 'include', note: '가상 메모' }] });
});

test('네이버 등록용 버튼은 최신 매칭을 저장한 뒤에도 등록용 파일 모드만 요청한다', async () => {
  const initial = detail({ run: { id: 8, generatedAt: '2026-11-13T00:00:00Z', savedFileAvailable: true },
    fileActions: readyToExport, trackingReview: { groups: [reviewGroup({ mode: 'replace', needsSelection: false })], pendingCount: 0 } });
  Object.assign(initial.items[0], { productOrderId: 'product-1', canExport: true });
  const h = harness(initial), calls = [];
  h.run('refreshControls()');
  assert.equal(h.fileButton().disabled, false);
  h.context.fetch = async (url, options) => {
    calls.push({ url, method: options.method, body: JSON.parse(options.body) });
    return { ok: false, json: async () => ({ error: '최신 작업을 확인해 주세요.' }) };
  };
  await h.fileButton().listeners.get('click')();
  assert.deepEqual(calls, [{ url: '/api/invoices/8/file', method: 'POST',
    body: { mode: 'export', expectedVersion: 'version-1' } }]);
});

test('저장한 분할 대표 송장을 같은 화면에서 정정하고 무효 송장은 선택하지 못한다', async () => {
  const group = reviewGroup({ needsSelection: false, mode: 'split', selectedTrackingNumber: '001234567001', splitEligible: true, replaceEligible: true });
  group.candidates.push({ trackingNumber: '001234567000', valid: false, currentFile: false });
  const h = harness(detail({ trackingReview: { groups: [group], pendingCount: 0 } }));
  const controls = h.run("trackingChoices({recipient:'모의 수취인',trackingNumbers:['001234567001','001234567002']},current.items)");
  const descendants = node => [node, ...node.children.flatMap(descendants)];
  const selects = descendants(controls).filter(node => node.tagName === 'select');
  assert.equal(selects.length, 2, '안전한 분할 선택은 저장 후에도 정정할 수 있습니다.');
  assert.equal(selects[0].value, '001234567001'); assert.equal(selects[1].value, 'split');
  assert.equal(selects[0].children.find(option => option.value === '001234567000').disabled, true);
  selects[0].value = '001234567002'; selects[0].listeners.get('change')();
  await h.run('saveReview()');
  assert.deepEqual(h.calls[0].body.choices, [{ key: 'shipment-1', trackingNumber: '001234567002', mode: 'split' }]);
});

const assignmentGroups = () => [1, 2].map(id => reviewGroup({ key: `product-${id}`, kind: 'assignment', assignEligible: true,
  itemIds: [id], productOrderIds: [`mock-product-${id}`], replacementEligible: false, replaceEligible: false, splitEligible: false,
  candidates: [{ internalId: 'shipment-13cm', trackingNumber: '001234567001', valid: true },
    { internalId: 'shipment-15cm', trackingNumber: '001234567002', valid: true }] }));
const descendants = node => [node, ...node.children.flatMap(descendants)];

test('같은 네이버 주문의 분리 배송은 상품주문마다 다른 송장을 선택하고 함께 저장한다', async () => {
  const h = harness(detail({ trackingReview: { groups: assignmentGroups(), pendingCount: 2 } }));
  for (const [index, trackingNumber] of ['001234567001', '001234567002'].entries()) {
    const controls = h.run(`trackingChoices({recipient:'모의 수취인',trackingNumbers:[]},[current.items[${index}]])`);
    const selects = descendants(controls).filter(node => node.tagName === 'select');
    assert.equal(selects.length, 1, '개별 출고 연결에는 교체·분할 방식을 다시 묻지 않습니다.');
    selects[0].value = trackingNumber; selects[0].listeners.get('change')();
  }
  assert.equal(h.run("trackingChanges.get('product-1').trackingNumber"), '001234567001');
  assert.equal(h.run("trackingChanges.get('product-2').trackingNumber"), '001234567002');
  await h.run('saveReview()');
  assert.deepEqual(h.calls, [{ url: '/api/invoices/8/tracking', body: { expectedVersion: 'version-1', choices: [
    { key: 'product-1', trackingNumber: '001234567001', mode: 'assign' },
    { key: 'product-2', trackingNumber: '001234567002', mode: 'assign' },
  ] } }]);
});

test('안전하게 연결할 수 없는 분리 배송은 선택을 막는다', () => {
  const group = assignmentGroups()[0]; group.assignEligible = false;
  const h = harness(detail({ trackingReview: { groups: [group], pendingCount: 1 } }));
  const controls = h.run("trackingChoices({recipient:'모의 수취인',trackingNumbers:[]},[current.items[0]])");
  const selects = descendants(controls).filter(node => node.tagName === 'select');
  assert.equal(selects.length, 1); assert.equal(selects[0].disabled, true);
});

test('저장한 분리 배송 송장은 정정할 수 있고 선택을 비우면 처리 방식도 해제한다', () => {
  const group = assignmentGroups()[0]; Object.assign(group, { selectedTrackingNumber: '001234567001', mode: 'assign', needsSelection: false });
  const h = harness(detail({ trackingReview: { groups: [group], pendingCount: 0 } }));
  const controls = h.run("trackingChoices({recipient:'모의 수취인',trackingNumbers:['001234567001']},[current.items[0]])");
  const selects = descendants(controls).filter(node => node.tagName === 'select');
  assert.equal(selects.length, 1); assert.equal(selects[0].value, '001234567001');
  selects[0].value = ''; selects[0].listeners.get('change')();
  assert.equal(h.run("trackingChanges.get('product-1').mode"), '');
});

test('네이버 등록 후에도 정정 가능한 분리 배송 송장을 웹에서 다시 선택해 저장한다', async () => {
  for (const state of ['complete', 'conflict']) {
    const group = assignmentGroups()[0]; Object.assign(group, { selectedTrackingNumber: '001234567001', mode: 'assign', needsSelection: false });
    const initial = detail({ trackingReview: { groups: [group], pendingCount: 0 } });
    initial.items[0].registrationState = state; initial.items[0].sourceRegistered = state === 'complete';
    const h = harness(initial);
    const controls = h.run("trackingChoices({recipient:'모의 수취인',trackingNumbers:['001234567001']},[current.items[0]])");
    const select = descendants(controls).find(node => node.tagName === 'select');
    assert.ok(select); assert.equal(select.disabled, false);
    select.value = '001234567002'; select.listeners.get('change')();
    await h.run('saveReview()');
    assert.deepEqual(h.calls[0].body.choices, [{ key: group.key, trackingNumber: '001234567002', mode: 'assign' }]);
  }
});

test('확정한 재출력은 송장 수정에서 네이버 번호를 골라 해당 출고만 저장할 수 있다', async () => {
  const [original, reprint] = ['001234567001', '001234567002'];
  const group = reviewGroup({ kind: 'reprint_reference', needsSelection: false, mode: 'replace', selectedTrackingNumber: original,
    replaceEligible: true, replacementEligible: false, itemIds: [1],
    candidates: [{ trackingNumber: original, role: 'original', referenceOnly: true, selectable: true },
      { trackingNumber: reprint, role: 'reprint', selectable: true }] });
  const initial = detail({ trackingReview: { groups: [group], pendingCount: 0 } });
  initial.run.carrierCode = 'KGB';
  initial.items[0].naverRegistration = { trackingNumber: reprint, carrierCode: 'KGB', fresh: true, matches: false };
  const h = harness(initial);
  const controls = () => h.run("trackingChoices({recipient:'모의 수취인',trackingNumbers:['001234567001']},[current.items[0]])");
  const edit = descendants(controls()).find(node => node.className === 'tracking-edit');
  assert.equal(edit.open, false);
  assert.equal(edit.children[0].textContent, '송장 수정');
  const select = descendants(edit).find(node => node.tagName === 'select');
  assert.ok(select.children.some(option => option.value === reprint && option.textContent.endsWith('네이버 등록')));
  select.value = reprint;
  select.listeners.get('change')();
  assert.equal(descendants(controls()).find(node => node.className === 'tracking-edit').open, true);
  await h.run('saveReview()');
  assert.deepEqual(h.calls, [{ url: '/api/invoices/8/tracking', body: { expectedVersion: 'version-1',
    choices: [{ key: group.key, trackingNumber: reprint, mode: 'replace' }] } }]);

  group.candidates[1].selectable = false;
  assert.ok(!descendants(controls()).some(node => node.className === 'tracking-edit'));
});

test('하나의 내부 출고를 재출력한 경우는 두 상품행의 선택을 계속 연동한다', () => {
  const h = harness();
  const first = h.run("trackingChoices({recipient:'모의 수취인',trackingNumbers:[]},[current.items[0]])");
  const selects = descendants(first).filter(node => node.tagName === 'select');
  assert.equal(selects.length, 2);
  selects[0].value = '001234567002'; selects[0].listeners.get('change')();
  const second = h.run("trackingChoices({recipient:'모의 수취인',trackingNumbers:[]},[current.items[1]])");
  assert.equal(descendants(second).find(node => node.tagName === 'select').value, '001234567002');
  assert.equal(h.run('trackingChanges.size'), 1);
});

test('분리 배송 상품행은 원래 작업의 일반 주문과 함께 표시하고 송장은 독립 선택한다', () => {
  const origin = { batchId: 14, batchCreatedAt: '2026-11-14T03:43:38Z', sourceFile: '토요일 주문.xls', sourceSheet: '주문' };
  const orders = [{ key: 'saved-3', rowId: 3, batchId: 14, sourceType: 'saved', itemIds: [3],
    cleanedName: '일반 쿠션', trackingNumbers: ['001234567003'], state: 'ready', issues: [], source: { ...origin, sourceRow: 21 } },
  ...[1, 2].map(id => ({ key: `product-${id}`, rowId: null, batchId: 14, sourceType: 'saved_product', itemIds: [id],
    recipient: '모의 수취인', cleanedName: '쿠션 High(13cm)', optionName: id === 1 ? '높이 13cm' : '높이 15cm',
    trackingNumbers: [], state: 'hold', issues: [], source: { ...origin, sourceRow: 21 + id } }))];
  const initial = detail({ orders, batches: [{ id: 14, name: origin.sourceFile, createdAt: origin.batchCreatedAt }],
    trackingReview: { groups: assignmentGroups(), pendingCount: 2 } });
  initial.items.forEach((item, index) => { item.sourceRows = [{ ...origin, rowId: 22 + index, sourceRow: 22 + index }]; });
  initial.items.push({ id: 3, productOrderId: 'mock-product-3', decision: 'include', issues: [], blockingIssueKeys: [] });
  const h = harness(initial);
  h.run("renderOutsideTarget = () => {}; renderUnmatched = () => {}; $('item-filter').value = 'all'; renderItemsForTest();");
  const rendered = descendants(h.nodes.get('item-rows'));
  const headings = rendered.filter(node => node.classList.contains('order-group-header'));
  assert.equal(headings.length, 1, '네이버 파일 별도 그룹 대신 원래 작업 그룹에 함께 표시합니다.');
  const headingText = descendants(headings[0]).map(node => node.textContent || '').join(' ');
  assert.match(headingText, /작업 11\. 14\./); assert.match(headingText, /토요일 주문\.xls/);
  assert.doesNotMatch(headingText, /네이버 주문파일/);
  const optionTexts = rendered.map(node => node.textContent || '').filter(value => value.startsWith('선택 옵션:'));
  assert.deepEqual(optionTexts, ['선택 옵션: 높이 13cm', '선택 옵션: 높이 15cm']);
  const productRows = rendered.filter(node => node.tagName === 'tr' && node.children[0]?.tagName === 'td');
  assert.equal(productRows.length, 3);
  for (const [index, row] of productRows.slice(1).entries()) {
    const select = descendants(row.children[2]).find(node => node.tagName === 'select');
    assert.ok(select); select.value = `00123456700${index + 1}`; select.listeners.get('change')();
  }
  assert.equal(h.run("trackingChanges.get('product-1').trackingNumber"), '001234567001');
  assert.equal(h.run("trackingChanges.get('product-2').trackingNumber"), '001234567002');
  h.run(`previewOrders = current.items.flatMap(item => item.sourceRows || []).map(source => ({ rowId: source.rowId, source }));
    renderOutsideTargetForTest();`);
  assert.equal(h.nodes.get('outside-target-count').textContent, '0행', '주문표에 연결한 원본행은 파일 밖 주문으로 중복 표시하지 않습니다.');
});

test('원본 작업이 없는 네이버 단독행은 기존 네이버 파일 그룹을 유지한다', () => {
  const h = harness(detail({ orders: [{ key: 'naver-only', sourceType: 'naver_only', batchId: null, itemIds: [1],
    source: { sourceFile: '네이버.xlsx' }, trackingNumbers: [], optionName: '높이 15cm' }] }));
  const groups = h.run('orderGroups(displayedOrders())');
  assert.equal(groups.length, 1); assert.equal(groups[0].sourceType, 'naver_only');
  const heading = h.run('groupHeading(orderGroups(displayedOrders())[0], 5)');
  assert.ok(descendants(heading).some(node => node.textContent === '① 네이버 주문파일'));
});

function registrationRow(item, changes = {}) {
  const order = { key: 'product-1', rowId: null, batchId: 14, sourceType: 'saved_product', itemIds: [item.id],
    cleanedName: '검증 쿠션', trackingNumbers: [item.trackingNumber], state: 'ready', issues: [], source: {}, ...changes };
  const h = harness(detail({ items: [item], orders: [order], trackingReview: { groups: [], pendingCount: 0 } }));
  h.run("renderOutsideTarget = () => {}; renderUnmatched = () => {}; $('item-filter').value = 'all'; renderItemsForTest();");
  return descendants(h.nodes.get('item-rows')).find(node => node.tagName === 'tr' && node.children[0]?.tagName === 'td');
}

function registrationView(item, changes) {
  return descendants(registrationRow(item, changes).children[4]).map(node => node.textContent || '').filter(Boolean);
}

test('단독 행 등록 상태는 번호 중복 없이 불일치·이전 조회를 구분한다', () => {
  const item = { id: 1, productOrderId: 'mock-product-1', trackingNumber: '45500000001', decision: 'include',
    registrationState: 'unchecked', issues: [], blockingIssueKeys: [] };
  const remote = { trackingNumber: '45500000002', carrierCode: 'KGB', status: 'DELIVERING', checkedAt: '2026-11-16T03:24:00Z', fresh: true, matches: false };
  const mismatch = registrationView({ ...item, registrationPrecheck: 'conflict', naverRegistration: remote });
  assert.deepEqual(mismatch, ['송장 불일치', '네이버: 45500000002']);
  const mismatchRow = registrationRow({ ...item, registrationState: 'conflict', registrationPrecheck: 'conflict',
    registrationProblems: ['tracking_conflict'], naverRegistration: remote }, { state: 'attention' });
  assert.ok(mismatchRow.classList.contains('needs-review'));
  assert.ok(mismatchRow.children[3].children.some(node => node.classList.contains('invoice-review-status') && node.textContent === '송장 불일치'));
  const same = registrationView({ ...item, registrationPrecheck: 'complete', naverRegistration: { ...remote, trackingNumber: item.trackingNumber, matches: true } });
  assert.deepEqual(same, ['네이버 등록 확인 완료']);
  const wrongCarrier = registrationView({ ...item, registrationPrecheck: 'conflict',
    naverRegistration: { ...remote, trackingNumber: item.trackingNumber, carrierCode: 'OTHER' } });
  assert.deepEqual(wrongCarrier, ['택배사 불일치']);
  const unchecked = registrationView({ ...item, naverRegistration: null });
  assert.deepEqual(unchecked, ['등록 미조회']);
  const stale = registrationView({ ...item, naverRegistration: { ...remote, fresh: false, matches: null } });
  assert.ok(stale.some(value => value.startsWith('이전 조회')));
  assert.ok(stale.includes('네이버: 45500000002')); assert.ok(!stale.some(value => ['송장 일치', '송장 다름'].includes(value)));
  const pending = registrationView({ ...item, registrationPrecheck: 'pending', naverRegistration: { ...remote, trackingNumber: '', matches: null } });
  assert.deepEqual(pending, ['미등록']);
  const unverified = registrationView({ ...item, registrationPrecheck: 'failed', registrationNote: '네이버 응답에서 상품주문을 찾지 못했습니다.' });
  assert.deepEqual(unverified, ['네이버 조회 실패', '네이버 응답에서 상품주문을 찾지 못했습니다.']);
  const returned = registrationView({ ...item, registrationPrecheck: 'conflict', registrationNote: '취소·클레임 확인 필요',
    naverRegistration: { ...remote, status: 'RETURNED', trackingNumber: item.trackingNumber, matches: true } }, { state: 'returned' });
  assert.deepEqual(returned, ['반품 완료', '취소·클레임 확인 필요']);
});

test('네이버에서 확인한 클레임의 단계만 주문 행에 표시한다', () => {
  const item = { id: 1, productOrderId: 'naver-claim', trackingNumber: '45500000001', decision: 'include',
    registrationState: 'conflict', registrationPrecheck: 'conflict', registrationProblems: ['claim'], registrationNote: '취소·클레임 확인 필요', issues: [] };
  for (const [code, label, rowClass, completedState] of [
    ['cancel_requested', '취소 요청', 'is-canceled'], ['canceled', '취소 완료', 'is-canceled', 'canceled'],
    ['return_requested', '반품 요청', 'is-returned'], ['return_completed', '반품 완료', 'is-returned', 'returned'],
    ['exchange_requested', '교환 요청', 'needs-review'],
  ]) {
    const naverRegistration = { fresh: true, status: 'DELIVERED', trackingNumber: '', channelStatus: { code, label } };
    assert.deepEqual(registrationView({ ...item, naverRegistration }), [label]);
    const record = { ...item, naverRegistration };
    const view = completedState ? { state: completedState, latestStatus: { readonly: true, registrationState: 'conflict',
      products: [{ productOrderId: record.productOrderId, naverRegistration, appliedTrackingNumber: record.trackingNumber }] } } : { state: 'attention' };
    const row = registrationRow(record, view);
    assert.ok(row.classList.contains(rowClass), label);
    assert.ok(row.children[3].children.some(node => node.classList.contains('invoice-review-status') && node.textContent === label), label);
    const historical = registrationView({ ...item, registrationPrecheck: 'unchecked', checkedAt: '2026-12-11T01:00:00Z',
      registrationNote: '', naverRegistration: { ...naverRegistration, fresh: false } });
    assert.ok(historical.includes('등록 재확인 필요'));
    assert.ok(!historical.includes(label), '이전 조회의 클레임을 현재 상태로 표시하지 않습니다.');
  }
});

test('현재 작업 조회가 끝나면 같은 행에서 상품주문별 결과를 표시하고 새 등록용 엑셀을 활성화한다', async () => {
  const items = [1, 2, 3, 4].map(id => ({ id, productOrderId: `naver-${id}`, trackingNumber: '45500000001', decision: 'include',
    registrationPrecheck: 'unchecked', registrationState: 'unchecked', blockingIssueKeys: [] }));
  const order = { key: 'same-box', itemIds: [1, 2, 4], recipient: '합배송 모의 주문', channels: ['naver'], state: 'ready',
    source: {}, sourceType: 'registered_dispatch', trackingNumbers: ['45500000001'] };
  const missing = { ...order, key: 'missing-box', itemIds: [3], recipient: '응답 누락 모의 주문' };
  const manual = { ...order, key: 'manual-box', itemIds: [], recipient: '전화 모의 주문', channels: ['manual'], trackingNumbers: ['45500000002'] };
  const initial = detail({ items, orders: [order, missing], knownDispatchOrders: [manual], summary: {}, fileActions: needsPrecheck,
    trackingReview: { groups: [], pendingCount: 0 } });
  const updated = { ...initial, viewVersion: 'checked-version', fileActions: readyToExport, registrationCheck: {
    runIds: [8], summary: { succeeded: 1 }, boxSummary: { complete: 1, pending: 0, conflict: 1, failed: 0 },
    boxes: [{ dispatchNumber: '20261210-001', status: 'complete' },
      { dispatchNumber: '20261210-002', status: 'conflict', reason: '네이버 송장 불일치' }],
  }, items: [
    { ...items[0], canExport: true, registrationPrecheck: 'pending', registrationState: 'pending', statusFresh: true },
    { ...items[1], registrationPrecheck: 'complete', registrationState: 'complete', statusFresh: true },
    { ...items[2], registrationPrecheck: 'failed', registrationNote: '네이버 응답에서 상품주문을 찾지 못했습니다.' },
    { ...items[3], registrationPrecheck: 'conflict', registrationState: 'conflict', statusFresh: true,
      registrationProblems: ['claim'], naverRegistration: { fresh: true, channelStatus: { code: 'return_requested', label: '반품 요청' } } },
  ] };
  const h = harness(initial);
  h.run(`showRun = showRunForTest; renderItems = renderItemsForTest; renderPreview = () => {}; renderOutsideTarget = () => {};
    renderUnmatched = () => {}; loadArchivedFiles = () => {}; $('item-filter').value = 'all'; showRun(current);`);
  const rows = () => childrenWith(h.nodes.get('item-rows'), 'tr').filter(row => row.children.length === 5);
  const rowOrder = () => rows().map(row => row.children[0].children[0].textContent);
  const cells = row => row.children[4].children.map(child => child.textContent);
  const previousOrder = rowOrder();
  let respond;
  h.context.mockApi = (url, options) => {
    h.calls.push({ url, method: options?.method, body: JSON.parse(options.body) });
    return new Promise(resolve => { respond = resolve; });
  };
  assert.deepEqual(cells(rows()[0]), ['naver-1', '등록 미조회', 'naver-2', '등록 미조회', 'naver-4', '등록 미조회']);
  assert.equal(h.fileButton().disabled, true);
  assert.equal(h.nodes.get('export-select-all').hidden, true);
  assert.equal(h.nodes.get('full-export-button').disabled, false);
  const check = h.nodes.get('check-button').listeners.get('click')();
  assert.equal(h.nodes.get('check-button').textContent, '조회 중…');
  assert.equal(h.fileButton().disabled, true);
  respond(updated); await check;
  assert.deepEqual(h.calls, [{ url: '/api/invoices/8/check', method: 'POST', body: { includeCarryover: true } }]);
  assert.deepEqual(rowOrder(), previousOrder);
  assert.deepEqual(cells(rows()[0]), ['naver-1', '미등록', 'naver-2', '네이버 등록 확인 완료', 'naver-4', '반품 요청',
    'system0: 45500000001', '네이버: 송장 정보 없음']);
  const reviewBadges = rows()[0].children[3].children.filter(node => node.classList.contains('invoice-review-status'));
  assert.deepEqual(reviewBadges.map(node => node.textContent), ['송장 연결', '동일 송장 등록 완료', '반품 요청']);
  assert.ok(reviewBadges[1].classList.contains('is-registered'));
  assert.match(h.nodes.get('registration-result').textContent, /출고 상자 · 확인 완료 1 · 미등록 0 · 확인 필요 1 · 조회 실패 0/);
  assert.match(h.nodes.get('registration-result').textContent, /20261210-002 · 네이버 송장 불일치/);
  assert.deepEqual(cells(rows().find(row => row.children[0].children[0].textContent === missing.recipient)),
    ['네이버 조회 실패', '네이버 응답에서 상품주문을 찾지 못했습니다.']);
  assert.deepEqual(cells(rows().find(row => row.children[0].children[0].textContent === manual.recipient)), ['—']);
  assert.equal(h.fileButton().disabled, false);
  assert.equal(h.nodes.get('export-select-all').checked, true);
  assert.deepEqual(h.plain('selectedExportIds()'), ['naver-1']);
});

test('조회 전체가 실패하면 서버가 반환한 실패 상태를 표시하고 새 등록용 엑셀을 다시 막는다', async () => {
  const initial = detail({ fileActions: readyToExport });
  const failedView = { ...initial, fileActions: needsPrecheck, items: initial.items.map(item => ({ ...item, registrationPrecheck: 'failed' })) };
  const h = harness(initial);
  h.run('api = apiForTest; refreshControls();');
  h.context.fetch = async (url, options) => {
    h.calls.push({ url, method: options.method });
    return { ok: false, status: 400, json: async () => ({ error: '네이버 API 응답 오류', view: failedView }) };
  };
  await h.nodes.get('check-button').listeners.get('click')();
  assert.deepEqual(h.calls, [{ url: '/api/invoices/8/check', method: 'POST' }]);
  assert.equal(h.run('current.items[0].registrationPrecheck'), 'failed');
  assert.equal(h.fileButton().disabled, true);
  assert.equal(h.nodes.get('export-select-all').hidden, true);
  assert.equal(h.nodes.get('full-export-button').disabled, false);
  assert.match(h.nodes.get('registration-result').textContent, /네이버 API 응답 오류/);
});

test('작업을 열지 않은 날짜 화면만 날짜별 등록 상태를 확인한다', async () => {
  const h = harness();
  h.context.mockApi = async (url, options) => {
    h.calls.push({ url, body: JSON.parse(options.body) });
    return { runIds: [7, 8], errors: [] };
  };
  h.run("current = null; dateCheckAvailable = true; selectedSourceDate = '2026-12-11'; loadPreview = async () => {};");
  await h.nodes.get('date-check-button').listeners.get('click')();
  assert.deepEqual(h.calls, [{ url: '/api/invoices/check-date', body: { date: '2026-12-11' } }]);
});

test('기존 검토 내역은 주문 원본에서 보고 처리가 필요한 경고는 행에 표시한다', () => {
  const issues = [
    { key: 'old', kind: 'reprint_uncertain', message: '이전 재출력 경고', resolved: true, blocking: true, note: '라벨 확인' },
    { key: 'active', kind: 'recipient_mismatch', message: '수취 정보 확인 필요', resolved: false, blocking: true, note: '' },
  ];
  const item = { id: 1, productOrderId: 'mock-product-1', trackingNumber: '45500000001', decision: 'hold',
    registrationState: 'conflict', issues: ['old', 'active'], blockingIssueKeys: ['active'] };
  const order = { key: 'product-1', sourceType: 'naver_only', itemIds: [1], issues: item.issues,
    cleanedName: '검증 쿠션', trackingNumbers: [item.trackingNumber], state: 'attention' };
  const h = harness(detail({ items: [item], orders: [order], issues, trackingReview: { groups: [], pendingCount: 0 } }));
  h.run("renderOutsideTarget = () => {}; renderUnmatched = () => {}; $('item-filter').value = 'all'; renderItemsForTest();");
  const row = descendants(h.nodes.get('item-rows')).find(node => node.tagName === 'tr' && node.children[0]?.tagName === 'td');
  const review = row.children[3];
  const details = row.children[1].children.find(node => node.tagName === 'details');
  assert.equal(details.open, false);
  assert.ok(descendants(details).some(node => node.textContent === '검토 내역'));
  assert.ok(!descendants(review).some(node => node.textContent === '검토 내역'));
  assert.ok(descendants(details).some(node => node.textContent === '이전 재출력 경고'));
  assert.ok(!descendants(details).some(node => node.textContent === '수취 정보 확인 필요'));
  assert.ok(review.children.some(node => node.className === 'record-warning'
    && descendants(node).some(child => child.textContent === '수취 정보 확인 필요')));
});

test('이전 날짜의 조회 전용 행에서도 최신 상품주문별 적용 송장과 네이버 번호를 비교한다', () => {
  const remote = { trackingNumber: '45500000004', carrierCode: 'KGB', status: 'DELIVERING', checkedAt: '2026-11-16T03:24:00Z', fresh: true, matches: false };
  const text = registrationView({ id: 1, productOrderId: 'old-product', trackingNumber: '45500000000',
    decision: 'include', issues: [], naverRegistration: null }, { latestStatus: { readonly: true, registrationState: 'conflict', products: [
      { productOrderId: 'latest-product-1', appliedTrackingNumber: '45500000003', naverRegistration: remote },
      { productOrderId: 'latest-product-2', appliedTrackingNumber: '45500000005', naverRegistration: { ...remote, trackingNumber: '45500000005', matches: true } },
      { productOrderId: 'latest-product-3', appliedTrackingNumber: '45500000006', naverRegistration: { ...remote, matches: null,
        trackingNumber: '', channelStatus: { code: 'return_requested', label: '반품 요청' } } },
    ] } });
  for (const value of ['latest-product-1', 'latest-product-2', 'system0: 45500000003', '네이버: 45500000004',
    'system0: 45500000005', '네이버: 45500000005', '송장 다름', '송장 일치']) assert.ok(text.includes(value), value);
  assert.equal(text[text.indexOf('latest-product-3') + 1], '반품 요청');
  assert.ok(!text.includes('system0: 45500000000'), '과거 행에 남은 적용 번호를 최신 비교에 사용하지 않습니다.');
});
