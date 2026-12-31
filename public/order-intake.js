import { appendManualPayment, createPackingEditor, orderNumber } from './order-packing.js';
import { createExchangeManager } from './order-exchange.js';

const $ = id => document.getElementById(id);
const count = value => Number(value || 0).toLocaleString('ko-KR');
const collectedAt = value => new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', dateStyle: 'medium', timeStyle: 'short',
}).format(new Date(value));
const paidDate = value => new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'medium' }).format(new Date(value));
const workDay = (timestamp = Date.now()) => new Date(new Date(timestamp).getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
const koreaToday = () => workDay();
const providerNames = { naver: '네이버', coupang: '쿠팡', manual: '수동 주문' };
const providerIcons = { naver: 'N', coupang: 'C' };
const mixedChannels = Symbol('mixed channels');
const deliveryFields = {
  recipient: 'delivery-recipient', phone: 'delivery-phone', baseAddress: 'delivery-base-address',
  detailedAddress: 'delivery-detailed-address', postalCode: 'delivery-postal-code', memo: 'delivery-memo',
};
let busy = false, editedName = null, barcodeOrder = null, editedDelivery = null, ordersData = null, activeSearch = '', dispatchNavigation = false;
let pendingNaverFile = null, manualOrder = null, manualSubmission = null;
let statusInspection = null;
let accounts = [];
const editor = createPackingEditor({ api, providerNames, isBusy: () => busy, setBusy, message, renderOrders, reloadOrders: () => loadOrders(),
  isEditingName: () => editedName && $(`intake-name-${editedName.id}`),
  getOrders: () => ordersData ? [...new Set(orderListEntries(ordersData).map(({ order }) => order))] : [],
  onPlanDelivery: (order, box) => openDelivery(order, box),
  onManualEdit: editManualOrder,
  onExcludedDelivery: (order, box, addressReview) => openDelivery(order, box, {
    fromDispatchExclusion: !addressReview && Boolean(order.doorEntrySuggestion || /[*＊●•]/u.test((box?.shipping || order.shipping)?.detailedAddress || '')),
    addressReview,
  }),
  onDispatch: () => { dispatchNavigation = true; } });
const exchangeManager = createExchangeManager({ $, element, api, canUpdateOrders, setBusy, refreshAfterWrite });
const orderLookup = number => new URLSearchParams({ orderNumber: number }).toString();

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

async function api(route, options = {}) {
  const response = await fetch(route, { cache: 'no-store',
    signal: AbortSignal.timeout(options.method === 'POST' ? 300000 : 30000), ...options });
  const data = await response.json();
  if (!response.ok) {
    const message = data.error || '주문을 처리하지 못했습니다.';
    throw Object.assign(new Error(data.requestId ? message + ' (요청 ID ' + data.requestId + ')' : message),
      { status: response.status, code: data.code });
  }
  return data;
}

function message(text, error = false) {
  const node = $('intake-message');
  node.setAttribute('role', error ? 'alert' : 'status');
  node.textContent = text;
  node.hidden = !text;
  node.classList.toggle('error', error);
}

const legacyNaver = () => !accounts.length || $('collection-account').value === 'legacy-naver';

function setBusy(value, collectLabel = legacyNaver() ? '네이버 수집·발주확인' : '주문 수집·발주확인') {
  busy = value;
  $('intake-results').setAttribute('aria-busy', String(value));
  $('collect-button').textContent = collectLabel;
  for (const control of document.querySelectorAll('.intake-heading button, .intake-heading input, .intake-heading select, #intake-search button, #intake-search input, .intake-views button, #retry-button, #naver-password-dialog button, #naver-password-dialog input, #order-review button, #order-review select, #order-delivery button, #order-delivery input, #order-delivery textarea, .intake-name-edit, .intake-name-editor input, .intake-name-editor button, .intake-order-actions button, .intake-status-button, .dispatch-completion-action')) {
    control.disabled = value;
  }
  syncCollectionButtons();
  editor.syncControls();
}

function canUpdateOrders() {
  if (busy) return false;
  if (!editor.hasChanges()) return true;
  editor.showPendingAction();
  return false;
}

function orderStatus(order) {
  if (order.canceled) return ['판매채널 취소', 'attention'];
  if (order.state === 'closed') return ['판매채널 처리 완료', 'closed'];
  if (order.exchangeAwaitingReturn) return ['회수 확인 후 발송', 'attention'];
  if (order.dispatchHeld) return ['system0 출고 보류', 'attention'];
  if (order.naverAddressRefreshPending || order.doorEntrySuggestion) return ['배송지 확인 필요', 'attention'];
  if (order.state === 'hold') return ['판매채널 보류', 'attention'];
  if (order.state === 'unverified') return ['주문 상태 미확인', 'attention'];
  if (order.namingStatus === 'pending') return ['상품명 미정리', 'pending'];
  if (!order.skuBarcode) return ['바코드 없음', 'attention'];
  if (order.namingStatus === 'attention') return ['상품명 확인 필요', 'attention'];
  return order.namingStatus === 'confirmed' ? ['검수 완료', 'confirmed'] : ['정리 완료', 'confirmed'];
}

function addStatusButton(group, label, state, order, box) {
  const button = element('button', label, `status ${state} intake-status-button`);
  button.type = 'button';
  button.id = `order-status-${order.id}-${box?.dispatched ? 'dispatch' : 'packing'}-${box?.id ?? 'order'}-${group.children.length}`;
  button.disabled = busy;
  button.title = '주문 처리 이력 보기';
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-label', `${label} · ${box?.title || orderNumber(order)} 처리 이력 보기`);
  button.addEventListener('click', () => openStatusHistory(order, box?.dispatched ? box : null, button));
  group.append(button);
}

function statusFeedback(text = '', error = false) {
  const feedback = $('order-status-feedback');
  feedback.textContent = text;
  feedback.hidden = !text;
  feedback.setAttribute('role', error ? 'alert' : 'status');
}

async function readStatusHistory(inspection) {
  const { order, box } = inspection;
  const query = box ? `?boxId=${box.id}` : '';
  const data = await api(`/api/order-intake/orders/${order.id}/status-history${query}`);
  if (inspection !== statusInspection) return;
  inspection.data = data;
  const status = $('order-status-current'), channel = data.channelStatus;
  status.hidden = !channel?.label;
  status.textContent = channel?.label ? `${channel.label}${channel.observedAt ? ` · 확인 ${collectedAt(channel.observedAt)}` : ''}` : '';
  const sourceLabels = { web: '웹', discord: '디스코드', system: '자동 확인', naver: '네이버', coupang: '쿠팡', logen: '로젠', manual: '수동' };
  $('order-status-entries').replaceChildren(...data.entries.map(entry => {
    const row = element('li', ''), header = element('div', '', 'intake-history-entry');
    header.append(element('strong', entry.label));
    if (entry.at) {
      const time = element('time', collectedAt(entry.at));
      time.dateTime = entry.at;
      header.append(time);
    }
    row.append(header);
    const source = [sourceLabels[entry.source] || entry.source, entry.dispatchNumber,
      entry.changedAt && entry.changedAt !== entry.at ? `상태 변경 ${collectedAt(entry.changedAt)}` : ''].filter(Boolean).join(' · ');
    if (source) row.append(element('small', source));
    if (entry.detail) row.append(element('p', entry.detail));
    return row;
  }));
  $('order-status-naver-check').hidden = !data.canRefreshNaver;
  $('manual-tracking-form').hidden = !data.manualTracking?.carriers.length;
  $('manual-tracking-carrier').replaceChildren(...(data.manualTracking?.carriers || []).map(({ code, name }) => new Option(name, code)));
}

async function openStatusHistory(order, box, trigger) {
  const dialog = $('order-status-history');
  if (busy || dialog.open) return;
  const inspection = { order, box, trigger };
  statusInspection = inspection;
  $('order-status-order').textContent = [orderNumber(order), box?.title].filter(Boolean).join(' · ');
  $('order-status-current').hidden = $('order-status-naver-check').hidden = $('manual-tracking-form').hidden = true;
  $('manual-tracking-number').value = $('manual-tracking-reason').value = '';
  $('order-status-entries').replaceChildren();
  statusFeedback('처리 이력을 불러오고 있습니다.');
  dialog.showModal();
  try {
    await readStatusHistory(inspection);
    if (inspection === statusInspection) statusFeedback(inspection.data.entries.length ? '' : '표시할 처리 이력이 없습니다.');
  } catch (error) {
    if (inspection === statusInspection) statusFeedback(error.message, true);
  }
}

async function writeStatusHistory(route, body, success = '네이버 주문 상태를 확인했습니다.') {
  const inspection = statusInspection;
  if (!inspection) return;
  if (!canUpdateOrders()) {
    if (!busy) statusFeedback('포장 변경을 먼저 저장하거나 취소해 주세요.', true);
    return;
  }
  inspection.writing = true;
  $('manual-tracking-fields').disabled = $('close-order-status').disabled = $('order-status-naver-check').disabled = true;
  setBusy(true);
  statusFeedback(body ? '송장을 저장하고 있습니다.' : '네이버 주문 상태를 확인하고 있습니다.');
  let saved = false;
  try {
    await api(route, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { method: 'POST' });
    saved = true;
    if (body) $('manual-tracking-number').value = $('manual-tracking-reason').value = '';
    const listError = await refreshAfterWrite();
    await readStatusHistory(inspection);
    statusFeedback(listError ? `${success} ${listError}` : success, Boolean(listError));
  } catch (error) {
    statusFeedback(saved ? `${success} 처리 이력을 갱신하지 못했습니다. ${error.message}` : error.message, true);
  } finally {
    inspection.writing = false;
    $('manual-tracking-fields').disabled = $('close-order-status').disabled = $('order-status-naver-check').disabled = false;
    setBusy(false);
  }
}

function refreshStatusHistory() {
  if (!statusInspection?.data?.canRefreshNaver) return;
  return writeStatusHistory(`/api/order-intake/orders/${statusInspection.order.id}/channel-status/check`);
}

function saveManualTracking(event) {
  event.preventDefault();
  const manual = statusInspection?.data?.manualTracking;
  if (!manual) return;
  const carrierCode = $('manual-tracking-carrier').value, trackingNumber = $('manual-tracking-number').value.trim(),
    reason = $('manual-tracking-reason').value.trim();
  if (!manual.carriers.some(carrier => carrier.code === carrierCode) || !/^\d{10,14}$/.test(trackingNumber) || !reason || reason.length > 200) {
    statusFeedback('택배사, 숫자 10~14자리 송장번호와 입력 사유를 확인해 주세요.', true);
    return;
  }
  return writeStatusHistory(`/api/dispatch-completion/${manual.boxId}/manual-tracking`, { carrierCode, trackingNumber, reason }, '송장을 연결했습니다.');
}

function dispatchBlockReason(order, box, destinationReady, account) {
  if (order.canceled || order.manuallyCanceled || order.state === 'closed' || order.exchangeAwaitingReturn) return '';
  if (order.dispatchHeld) return account && order.channelShipping ? order.holdReason : '';
  if (order.naverAddressRefreshPending) return '네이버에서 변경된 배송지를 아직 확인하지 못했습니다. ‘최신 배송지 확인’을 눌러 주세요.';
  if (order.doorEntrySuggestion) return '상세주소의 별표가 출입 안내인지 확인해 주세요.';
  if (order.holdReason && ['hold', 'unverified'].includes(order.state)) {
    if (account?.provider === 'coupang' && order.claimStatus && order.state === 'hold') {
      return order.holdReason + ' · WING에서 처리 후 쿠팡을 선택해 ‘수집만’을 눌러 주세요.';
    }
    return order.holdReason;
  }
  if (order.state === 'unverified') return '판매채널의 최신 주문 상태를 확인하지 못했습니다.';
  if (order.state === 'hold' && order.giftReceivingStatus === 'WAIT_FOR_RECEIVING') return '선물 수령인이 배송지를 입력하기 전입니다.';
  if (order.state === 'hold') return '판매채널의 주문 상태와 송장·취소·교환·반품 내역을 확인해 주세요.';
  if (box?.needsReview) return '상자에 담긴 주문의 배송지와 수량을 다시 확인해 주세요.';
  return destinationReady === false ? '수취인과 기본 주소를 확인해 주세요.' : '';
}

function openNameEdit(order) {
  if (!canUpdateOrders()) return;
  if (editedName && editedName.value !== editedName.original && !window.confirm('저장하지 않은 상품명이 있습니다. 다른 주문을 수정할까요?')) return;
  const original = order.cleanedName || '';
  editedName = { id: order.id, expected: order.reviewVersion, original, value: original, error: '' };
  renderOrders();
  editor.syncControls();
  $(`intake-name-${order.id}`)?.focus();
}

function closeNameEdit(id) {
  if (busy) return;
  editedName = null;
  renderOrders();
  editor.syncControls();
  $(`intake-name-edit-${id}`)?.focus();
}

function renderOrderName(cell, order, number, editable) {
  cell.classList.add('intake-cleaned-cell');
  const barcode = order.skuBarcode ? element('small', order.skuBarcode, 'sku-barcode') : null;
  const draft = editable && editedName?.id === order.id ? editedName : null;
  if (draft) {
    const form = element('form', '', 'intake-name-editor');
    const input = element('input', '', 'intake-name-input');
    input.id = `intake-name-${order.id}`;
    input.type = 'text';
    input.value = draft.value;
    input.maxLength = 500;
    input.autocomplete = 'off';
    input.required = true;
    input.disabled = busy;
    input.setAttribute('aria-label', `${number} 정리된 제품명`);
    const error = element('small', draft.error, 'intake-name-error');
    error.id = `intake-name-error-${order.id}`;
    error.hidden = !draft.error;
    error.setAttribute('role', 'alert');
    input.setAttribute('aria-describedby', error.id);
    input.addEventListener('input', () => {
      draft.value = input.value;
      draft.error = '';
      error.hidden = true;
    });
    form.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      closeNameEdit(order.id);
    });
    const controls = element('div', '', 'intake-name-controls');
    const save = element('button', '저장', 'primary'), cancel = element('button', '취소');
    save.type = 'submit';
    cancel.type = 'button';
    save.disabled = cancel.disabled = busy;
    cancel.addEventListener('click', () => closeNameEdit(order.id));
    controls.append(save, cancel);
    form.append(input, controls, error);
    form.addEventListener('submit', event => {
      event.preventDefault();
      return saveOrderName(draft);
    });
    cell.append(form);
    if (barcode) cell.append(barcode);
  } else {
    const summary = element('div', '', 'intake-name-summary');
    summary.append(element('strong', order.cleanedName || '—', 'intake-cleaned-product'));
    cell.append(summary);
    if (!editable && !barcode) return;
    const meta = element('div', '', 'intake-name-meta');
    if (barcode) meta.append(barcode);
    if (editable) {
      const edit = element('button', order.cleanedName ? (order.sourceMethod === 'manual_entry' ? '상품명 수정' : '수정') : '입력', 'intake-name-edit');
      edit.id = `intake-name-edit-${order.id}`;
      edit.type = 'button';
      edit.disabled = busy;
      edit.setAttribute('aria-label', `${number} 정리된 제품명 ${edit.textContent}`);
      edit.addEventListener('click', () => openNameEdit(order));
      meta.append(edit);
    }
    cell.append(meta);
  }
}

function renderOrderActions(status, order, number, actions) {
  const group = element('div', '', 'intake-order-actions');
  for (const { label, run, danger, wide } of actions) {
    const button = element('button', label, danger ? 'intake-action intake-action-danger' : 'intake-action');
    if (wide) button.classList.add('intake-action-wide');
    button.type = 'button';
    button.disabled = busy;
    button.setAttribute('aria-label', `${number} ${label}`);
    button.addEventListener('click', () => run(order));
    group.append(button);
  }
  status.append(group);
}

function ordersByBox(orders, boxes, dispatchOnly) {
  const allocations = new Map(orders.map(order => [order.id, []]));
  for (const box of boxes) {
    for (const { orderItemId, quantity } of box.items) allocations.get(orderItemId)?.push({ box, quantity });
  }
  for (const order of dispatchOnly ? [] : orders) {
    const assigned = allocations.get(order.id);
    if (!assigned.length) continue;
    const allocated = assigned.reduce((sum, { box, quantity }) => sum + (box.dispatched ? 0 : quantity), 0);
    if (order.quantity > allocated) assigned.push({ box: null, quantity: order.quantity - allocated });
  }
  const combined = new Map();
  for (const box of boxes) {
    // 분리배송 테두리와 겹치는 상자는 해당 상자 칸에 합배송을 표시한다.
    if (box.items.length > 1 && box.items.every(item => !allocations.has(item.orderItemId) || allocations.get(item.orderItemId).length === 1)) {
      combined.set(box, []);
    }
  }
  const groups = [];
  for (const order of orders) {
    const assigned = allocations.get(order.id);
    const hasHistory = assigned.some(({ box }) => box?.dispatched);
    if (assigned.length > 1) {
      groups.push(assigned.map(allocation => ({ order, hasHistory, assigned: allocation.box ? [allocation] : [],
        quantity: allocation.quantity, kind: 'split' })));
      continue;
    }
    const group = combined.get(assigned[0]?.box);
    const entry = { order, assigned, hasHistory, quantity: hasHistory ? assigned[0].quantity : undefined };
    if (!group) groups.push([entry]);
    else {
      if (!group.length) groups.push(group);
      group.push({ ...entry, kind: 'combined' });
    }
  }
  return groups.map(group => {
    const firstActive = group.findIndex(({ assigned }) => !assigned[0]?.box.dispatched);
    return group.map((entry, index) => ({ ...entry, first: index === 0, last: index === group.length - 1,
      reviewHere: entry.kind !== 'split' || index === firstActive,
      orderActionHere: entry.kind !== 'split' || index === Math.max(0, firstActive) }));
  });
}

function ordersByChannel(orders, boxes, fallbackProvider, dispatchOnly) {
  const providerFor = order => order.provider || (fallbackProvider === 'all' ? '' : fallbackProvider) || '';
  const priority = channel => channel === 'naver' ? 0 : channel === 'coupang' ? 1 : channel === mixedChannels ? 3 : 2;
  const channels = new Map();
  for (const group of ordersByBox(orders, boxes, dispatchOnly)) {
    const provider = providerFor(group[0].order);
    const channel = group.every(entry => providerFor(entry.order) === provider) ? provider : mixedChannels;
    if (!channels.has(channel)) channels.set(channel, []);
    channels.get(channel).push(...group);
  }
  return [...channels].sort(([left], [right]) => priority(left) - priority(right))
    .flatMap(([channel, entries]) => entries.map((entry, index) => ({ ...entry, channel, startsChannel: index === 0 })));
}

function ordersByDispatchDate(orders, boxes, fallbackProvider) {
  const ordersById = new Map(orders.map(order => [order.id, order]));
  const dates = new Map();
  for (const box of boxes) {
    const date = workDay(box.registeredAt);
    if (!dates.has(date)) dates.set(date, { boxes: [], orders: new Set() });
    const group = dates.get(date);
    group.boxes.push(box);
    for (const item of box.items) {
      if (ordersById.has(item.orderItemId)) group.orders.add(ordersById.get(item.orderItemId));
    }
  }
  return [...dates].sort(([a], [b]) => b.localeCompare(a)).flatMap(([date, group]) =>
    ordersByChannel([...group.orders], group.boxes, fallbackProvider, true)
      .map((entry, index) => ({ ...entry, dateHeading: index === 0 ? date : '' })));
}

function channelHeading(channel, columnCount) {
  const row = element('tr', '', 'intake-channel-row'), cell = element('th', '');
  cell.colSpan = columnCount;
  const heading = element('div', '', 'intake-channel-heading');
  if (Object.hasOwn(providerIcons, channel)) {
    const icon = element('span', providerIcons[channel], `intake-channel-icon intake-channel-icon-${channel}`);
    icon.setAttribute('aria-hidden', 'true');
    heading.append(icon);
  }
  const label = channel === mixedChannels ? '여러 판매채널 합배송' : providerNames[channel] || channel || '기타 판매채널';
  heading.append(element('strong', label));
  cell.append(heading);
  row.append(cell);
  return row;
}

function orderListEntries({ orders, dispatchBoxes = [], provider }, dispatchMode) {
  const dispatchOnly = dispatchMode === 'pending' || dispatchMode === '1';
  const retiredIds = new Set(dispatchBoxes.map(box => box.packingBoxId).filter(id => id != null));
  const historicalBoxes = dispatchBoxes.map(box => ({ ...box, dispatched: true,
    title: box.packingBoxId != null && !box.dispatchNumber ? `상자 ${box.packingBoxId}` : `출고 상자 ${box.dispatchNumber || box.id}` }));
  if (dispatchMode === 'pending') return ordersByDispatchDate(orders, historicalBoxes, provider);
  const boxes = dispatchOnly ? historicalBoxes : [...historicalBoxes, ...editor.visibleBoxes().filter(box => !retiredIds.has(box.id))];
  return ordersByChannel(orders, boxes, provider, dispatchOnly);
}

function renderOrders() {
  if (!ordersData) return;
  const { summary, orders, providers, updatedAt, from, to, dispatchBoxes = [] } = ordersData;
  const search = new URLSearchParams(activeSearch), dispatchMode = search.get('dispatch');
  const pending = dispatchMode === 'pending', dispatchOnly = pending || dispatchMode === '1';
  $('row-count').textContent = pending ? '' : `${count(orders.length)}건`;
  $('pending-count').textContent = pending ? `${count(dispatchBoxes.length)}상자` : '';
  $('packing-header').textContent = dispatchOnly ? '출고 상자' : '포장';
  const startDate = search.get('startDate') || search.get('workDate');
  const endDate = search.get('endDate') || search.get('workDate');
  const details = [];
  if (startDate || endDate) {
    const period = startDate === endDate ? startDate : startDate ? `${startDate} ~ ${endDate || koreaToday()}` : `${endDate} 기준 최근 30일`;
    details.push(`${dispatchOnly ? '출고 등록일' : '작업일'} ${period}`);
  } else if (pending) details.push('전체 기간');
  else if (dispatchOnly) details.push('오늘 출고 작업과 이전 미출고 상자');
  else if (!activeSearch) details.push('오늘 작업 주문과 이전 미출고 주문');
  const requestedOrder = search.get('orderNumber');
  if (requestedOrder) details.push(`주문번호 ${requestedOrder}`);
  if (!pending && updatedAt) details.push(`최근 수집 ${collectedAt(updatedAt)}`);
  if (!pending && from && to) details.push(`네이버 결제 기간 ${paidDate(from)}~${paidDate(to)}`);
  if (!pending && providers?.coupang?.updatedAt) details.push(`쿠팡 ${accounts.some(account => account.provider === 'coupang') ? '수집' : '업로드'} ${collectedAt(providers.coupang.updatedAt)}`);
  if (summary.heldCount) details.push(`보류 ${count(summary.heldCount)}건`);
  if (summary.unverifiedCount) details.push(`상태 미확인 ${count(summary.unverifiedCount)}건`);
  $('intake-summary').textContent = details.join(' · ');
  $('retry-button').hidden = !summary.pendingCount;
  const rows = document.createDocumentFragment(), headers = [...$('intake-table').tHead.rows[0].cells];
  const boxesWithAction = new Set();
  const shownPacking = new Set();
  const plannedIds = editor.plannedOrderIds();
  const entries = orderListEntries(ordersData, dispatchMode);
  const displayed = entries.filter(entry => !plannedIds.has(entry.order.id) || entry.assigned.some(({ box }) => box?.dispatched));
  const innerBoxes = displayed.map(({ kind, assigned }) => {
    const box = assigned.length === 1 ? assigned[0].box : null;
    return kind !== 'combined' && box?.items.length > 1 ? box : null;
  });
  const innerBoxCounts = new Map();
  for (const box of innerBoxes) if (box) innerBoxCounts.set(box, (innerBoxCounts.get(box) || 0) + 1);
  let lastChannel;
  for (const [index, { order, assigned, kind, first, last, reviewHere, orderActionHere, hasHistory, quantity, channel, startsChannel, dateHeading }] of displayed.entries()) {
    if (dateHeading) {
      const heading = element('tr', '', 'intake-dispatch-date'), cell = element('th', dateHeading);
      cell.colSpan = headers.length;
      heading.append(cell);
      rows.append(heading);
    }
    if (startsChannel || channel !== lastChannel) rows.append(channelHeading(channel, headers.length));
    lastChannel = channel;
    const row = document.createElement('tr');
    if (order.manuallyCanceled) row.classList.add('intake-manual-canceled');
    if (kind) {
      row.classList.add('pack-group', `pack-group-${kind}`);
      if (first) row.classList.add('pack-group-start');
      if (last) row.classList.add('pack-group-end');
    }
    const innerBox = innerBoxes[index];
    if (innerBoxCounts.get(innerBox) > 1) {
      const next = displayed[index + 1];
      row.classList.add('pack-inner-combined');
      if (innerBoxes[index - 1] !== innerBox || dateHeading || startsChannel || displayed[index - 1]?.channel !== channel) {
        row.classList.add('pack-inner-start');
      }
      if (innerBoxes[index + 1] !== innerBox || next?.dateHeading || next?.startsChannel || next?.channel !== channel) {
        row.classList.add('pack-inner-end');
      }
    }
    const split = kind === 'split';
    const box = assigned[0]?.box;
    const registered = order.registeredQuantity > 0;
    const dispatched = Boolean(box?.dispatched || (!hasHistory && registered && order.quantity === 0));
    const provider = order.provider || ordersData.provider, number = orderNumber(order);
    const hasSalesChannel = provider !== 'manual' || channel === mixedChannels;
    const source = row.insertCell(), packingOrder = editor.order(order.id);
    const packingCurrent = order.state !== 'pending' || packingOrder?.quantity === order.quantity;
    const canReview = reviewHere && !dispatched && packingCurrent && order.state !== 'closed'
      && !order.manuallyCanceled && order.quantity > 0 && order.reviewVersion != null;
    if (kind && first) source.append(element('span', split ? '분리배송' : '합배송', split ? 'pack-kind pack-kind-split' : 'pack-kind'));
    const meta = element('div', '', 'intake-order-meta');
    const account = accounts.find(entry => entry.provider === provider && entry.store === order.store);
    meta.append(element('strong', account?.label || providerNames[provider] || provider || '—'), element('small', number, 'intake-order-number'));
    if (order.workDate) meta.append(element('small', `작업일 ${order.workDate}`));
    source.append(meta);
    if (order.exchangeId) {
      const originalNumber = order.exchangeOriginalProductOrderId || order.exchangeOriginalOrderId;
      const link = element('a', `원주문 ${order.exchangeOriginalOrderId}`, 'intake-exchange-link');
      link.href = `/?${orderLookup(originalNumber)}`;
      link.addEventListener('click', event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        loadOrders(orderLookup(originalNumber));
      });
      source.append(element('span', '직접 교환', 'pack-kind pack-kind-split'), link);
    }
    const shipping = box?.dispatched ? box.shipping : box?.shipping || order.shipping;
    const recipient = shipping?.recipient || (!box?.dispatched && (order.recipient || packingOrder?.recipient));
    const phone = shipping?.phone;
    const address = [shipping?.baseAddress, shipping?.detailedAddress].filter(Boolean).join(' ');
    if (recipient || phone || address) {
      const delivery = element('div', '', 'intake-delivery-summary');
      if (recipient || phone) {
        const contact = element('div', '', 'intake-delivery-contact');
        if (recipient) contact.append(element('strong', recipient));
        if (phone) contact.append(element('span', phone, 'intake-delivery-phone'));
        delivery.append(contact);
      }
      if (address) delivery.append(element('small', address, 'intake-delivery-address'));
      source.append(delivery);
    }
    const destinationReady = box?.destinationReady ?? packingOrder?.destinationReady;
    const product = row.insertCell();
    const productSummary = element('div', '', 'intake-product-summary'), cleaned = element('div');
    renderOrderName(cleaned, order, number, canReview);
    const productQuantity = quantity ?? (dispatched ? order.registeredQuantity : order.quantity);
    productSummary.append(cleaned, element('strong', `${count(productQuantity)}개`, 'intake-product-quantity'));
    product.append(productSummary);
    if (orderActionHere && !plannedIds.has(order.id)) appendManualPayment(product, order, editManualOrder);
    const originalName = order.productName || order.originalName;
    if (originalName || order.optionName) {
      const original = element('div', '', 'intake-original-product');
      original.append(element('span', '원본', 'intake-original-label'), element('span', originalName || ''));
      if (order.optionName) original.append(element('small', order.optionName, 'intake-original-option'));
      product.append(original);
    }
    const [label, state] = orderStatus(order);
    const status = row.insertCell();
    const labels = element('div', '', 'intake-statuses');
    const addStatus = (text, style) => addStatusButton(labels, text, style, order, box);
    const external = order.channelStatus;
    const canceledInBox = box?.canceledProductOrderIds?.includes(order.productOrderId);
    if (order.provider === 'coupang' && external?.code === 'return_completed') addStatus('반품 완료', 'attention');
    else if (canceledInBox || (order.provider === 'coupang' && external?.code === 'canceled')) addStatus('취소 완료', 'attention');
    else if (external?.label && external.highlight !== false) addStatus(external.label, 'attention');
    else {
      if (box?.tracking?.registrationRecheck) addStatus('판매채널 송장 재확인 필요', 'attention');
      else if (box?.completedAt && box.canceledProductOrderIds) addStatus('출고 완료', 'dispatch-complete');
      else if (box?.completedAt) addStatus(hasSalesChannel ? '판매채널 송장 등록 완료' : '출고 완료', 'dispatch-complete');
      else if (box?.tracking?.number) addStatus('송장 연결', 'tracking-recorded');
      else if (box?.canConfirmAddress) addStatus('배송지 확인 필요', 'attention');
      else if (box?.tracking?.needsReview) addStatus('송장 확인 필요', 'attention');
      else if (dispatched || (registered && !hasHistory)) addStatus(dispatched ? '출고 등록' : '부분 출고 등록', 'dispatched');
      if ((!dispatched && !order.manuallyCanceled) || order.canceled) addStatus(label, state);
    }
    if (order.manuallyCanceled) addStatus('수동 취소', 'manual-canceled');
    status.append(labels);
    const dispatchNotice = !dispatched && dispatchBlockReason(order, box, destinationReady, account);
    if (dispatchNotice) status.append(element('small', dispatchNotice, 'destination-attention'));
    if (registered && !dispatched && reviewHere) status.append(element('small', `등록 ${count(order.registeredQuantity)}개 · 남음 ${count(order.quantity)}개`));
    if (!dispatched && order.namingNote) status.append(element('small', order.namingNote));
    const actions = [];
    if (canReview && order.canEditDelivery) {
      const deliveryLabel = order.naverAddressRefreshPending ? '최신 배송지 확인' : order.doorEntrySuggestion ? '배송지 확인'
        : split || box?.canEditDelivery ? '주문 배송 정보' : '배송 정보';
      actions.push({ label: deliveryLabel, run: openDelivery });
    }
    if (canReview) actions.push({ label: '바코드 연결', run: openBarcode });
    if (orderActionHere && order.canManuallyCancel) actions.push({ label: order.manuallyCanceled ? '취소 되돌리기' : '수동 취소', run: saveCancellation });
    if (orderActionHere && order.reviewVersion != null) actions.push({ label: '삭제', run: deleteOrder, danger: true });
    if (orderActionHere && order.exchangeEligible) actions.push({ label: '교환 출고 만들기', run: openManualOrder, wide: true });
    if (orderActionHere && (order.exchangeId || order.exchangeCount > 0)) actions.push({ label: order.exchangeId ? '교환 관리' : '교환 내역', run: exchangeManager.open, wide: true });
    if (actions.length) renderOrderActions(status, order, number, actions);
    const packing = row.insertCell();
    if (kind !== 'combined' && assigned.some(({ box }) => box.items.length > 1)) {
      packing.append(element('span', '합배송', 'pack-kind'));
    }
    packing.append(editor.picker(order.id, assigned, { shownPacking, split: split || registered, showLearning: reviewHere && !dispatched && packingCurrent,
      canPick: (!split || last) && !dispatched && packingCurrent
      && order.state !== 'closed' && !order.dispatchHeld && !order.exchangeAwaitingReturn && !order.manuallyCanceled }));
    const tracking = box?.canConfirmAddress ? box.tracking.addressReview : box?.tracking;
    if (tracking?.number) {
      packing.append(element('small', `${tracking.carrierName} ${tracking.number}`, 'box-tracking'));
      if (!box.completedAt && !box.tracking?.registrationRecheck && provider !== 'manual') {
        packing.append(element('small', `${providerNames[provider] || provider || '판매채널'} 등록 미확인`));
      }
    }
    if (box?.dispatched && !boxesWithAction.has(box.id)) {
      boxesWithAction.add(box.id);
      if (dispatchOnly && !pending && !box.completedAt && box.registeredAt && workDay(box.registeredAt) < dispatchDate) {
        packing.append(element('small', '미출고분 · ' + workDay(box.registeredAt)));
      }
      if (box.canCheckNaver || box.canComplete || box.canUndo || box.canConfirmAddress) {
        const label = box.canUndo ? '완료 되돌리기' : box.canConfirmAddress ? '배송지·등록 확인' : hasSalesChannel ? '판매채널 등록 확인' : '출고 확인';
        const button = element('button', label, 'intake-edit intake-box-edit dispatch-completion-action');
        button.type = 'button'; button.disabled = busy;
        button.setAttribute('aria-label', `${box.title} ${label}`);
        const feedback = element('small', '', 'destination-attention'); feedback.setAttribute('role', 'alert');
        button.addEventListener('click', () => box.canCheckNaver && !box.canUndo ? checkNaverBox(box, feedback) : saveBoxCompletion(box, feedback, hasSalesChannel));
        packing.append(button, feedback);
      }
    }
    if (box?.hasDeliveryOverride) packing.append(element('small', '상자 배송 정보 별도 지정'));
    if (!dispatched && packingCurrent && !order.manuallyCanceled && box?.canEditDelivery) {
      const delivery = element('button', '상자 배송 정보', 'intake-edit intake-box-edit');
      delivery.type = 'button';
      delivery.setAttribute('aria-label', `${box.title} 배송 정보 수정`);
      delivery.addEventListener('click', () => openDelivery(order, box));
      packing.append(delivery);
    }
    for (const cell of row.cells) cell.dataset.label = headers[cell.cellIndex].textContent;
    rows.append(row);
  }
  $('intake-rows').replaceChildren(rows);
  $('intake-table').hidden = !displayed.length;
  $('intake-empty').hidden = Boolean(orders.length);
  $('intake-empty').textContent = pending ? '등록 확인을 기다리는 상자가 없습니다.'
    : dispatchOnly ? '표시할 출고 상자가 없습니다.' : activeSearch ? '검색 조건에 맞는 주문이 없습니다.'
    : '오늘 작업 주문과 이전 미출고 주문이 없습니다. 지난 주문은 작업일, 수취인 또는 상품명으로 검색할 수 있습니다.';
  $('packing-summary').hidden = $('reload-packing').hidden = dispatchOnly || !orders.length;
}

async function updateOrders(data) {
  ordersData = data;
  if (new URLSearchParams(activeSearch).has('dispatch')) {
    editor.setState(null);
    return '';
  }
  try {
    const packing = await api('/api/order-intake/packing');
    const retiredIds = new Set((data.dispatchBoxes || []).map(box => box.packingBoxId));
    if (packing.boxes.some(box => retiredIds.has(box.id))) {
      editor.setState(null);
      return '출고 등록 내역이 갱신되었습니다. 목록을 새로고침해 주세요.';
    }
    editor.setState(packing, data.orders.map(order => order.id));
  } catch (error) {
    editor.setState(null);
    return `포장 목록을 불러오지 못했습니다. ${error.message}`;
  }
  return '';
}

function syncDispatchSearch(mode) {
  $('collected-order-list').setAttribute('aria-pressed', String(mode !== 'pending'));
  $('dispatch-pending-list').setAttribute('aria-pressed', String(mode === 'pending'));
  const dateType = mode ? '출고 등록' : '작업';
  $('search-period-label').textContent = dateType + '일';
  $('search-start-date').setAttribute('aria-label', dateType + ' 시작일');
  $('search-end-date').setAttribute('aria-label', dateType + ' 종료일');
}

function setSearchFields(search = new URLSearchParams()) {
  const day = search.get('workDate');
  $('search-start-date').value = search.get('startDate') || day || '';
  $('search-end-date').value = search.get('endDate') || day || koreaToday();
  $('search-keyword').value = search.get('keyword') || search.get('recipient') || '';
}

async function openOrderList(pending) {
  if (!canUpdateOrders()) return;
  const search = pending ? 'dispatch=pending' : '';
  await loadOrders(search);
  if (activeSearch === search) setSearchFields();
}

function searchOrders() {
  if (!canUpdateOrders()) return;
  const mode = new URLSearchParams(activeSearch).get('dispatch');
  const search = new URLSearchParams();
  if (mode) search.set('dispatch', mode);
  const startDate = $('search-start-date').value;
  const endDate = $('search-end-date').value || koreaToday();
  const keyword = $('search-keyword').value.trim();
  if (startDate && startDate > endDate) {
    message('시작일은 종료일보다 늦을 수 없습니다.', true);
    return;
  }
  if (startDate) search.set('startDate', startDate);
  search.set('endDate', endDate);
  if (keyword) search.set('keyword', keyword);
  return loadOrders(search.toString());
}

async function refreshOrders(search = activeSearch) {
  const query = new URLSearchParams(search);
  query.set('view', 'management');
  const data = await api(`/api/order-intake?${query}`);
  activeSearch = search;
  syncDispatchSearch(query.get('dispatch'));
  return updateOrders(data);
}

async function refreshAfterWrite(search = activeSearch) {
  try { return await refreshOrders(search); }
  catch (error) { return `목록을 갱신하지 못했습니다. ${error.message}`; }
}

async function loadOrders(search = activeSearch) {
  if (!canUpdateOrders()) return;
  setBusy(true);
  message('');
  try {
    const packingError = await refreshOrders(search);
    if (packingError) message(packingError, true);
  }
  catch (error) { $('intake-empty').textContent = '수집한 주문을 불러오지 못했습니다.'; message(error.message, true); }
  finally { setBusy(false); }
}

function naverConfirmationMessage(confirmation) {
  if (!confirmation || !confirmation.requestedCount && !confirmation.skippedCount) return '';
  const parts = [`네이버 발주확인 완료 ${count(confirmation.confirmedCount)}건`];
  if (confirmation.failedCount) {
    const failures = confirmation.failures.slice(0, 3).map(item => item.productOrderId).join(', ');
    parts.push(`발주확인 미완료 ${count(confirmation.failedCount)}건${failures ? ` (${failures}${confirmation.failedCount > 3 ? ' 외' : ''})` : ''}`);
  }
  if (confirmation.skippedCount) parts.push(`발주확인 대상 제외 ${count(confirmation.skippedCount)}건`);
  if (confirmation.addressUpdatedCount) parts.push(`변경 배송지 반영 ${count(confirmation.addressUpdatedCount)}건`);
  if (confirmation.addressPendingCount) {
    const ids = (confirmation.addressPendingProductOrderIds || []).slice(0, 3).join(', ');
    const sample = ids ? ` (${ids}${confirmation.addressPendingCount > 3 ? ' 외' : ''})` : '';
    parts.push(`배송지 확인 필요 ${count(confirmation.addressPendingCount)}건${sample} · 확인 전 출고 보류`);
  }
  return parts.join(' · ');
}

function selectedAccounts() {
  const id = $('collection-account').value;
  return accounts.filter(account => !id || account.id === id);
}

function syncCollectionButtons() {
  if ($('collect-button').dataset.unavailable) {
    $('collect-button').disabled = true;
    return;
  }
  if (!accounts.length) return;
  const legacy = legacyNaver();
  if (!busy) $('collect-button').textContent = legacy ? '네이버 수집·발주확인' : '주문 수집·발주확인';
  $('collect-only').hidden = legacy;
  document.querySelector('label[for="collection-range"]').textContent = legacy ? '결제 기간' : '조회 기간';
  const range = $('collection-range');
  if (!legacy && Number(range.value) > 31) range.value = '7';
  for (const option of range.options) if (Number(option.value) > 31) option.disabled = option.hidden = !legacy;
  const readOnly = !legacy && selectedAccounts().some(account => !account.canConfirm);
  $('collect-button').disabled = busy || readOnly;
  $('collect-button').title = readOnly ? '발주확인 권한이 있는 판매처를 선택하세요.' : '';
  for (const button of $('collection-results').querySelectorAll('button')) button.disabled = busy;
}

async function loadAccounts() {
  const result = await api('/api/sales-channels');
  if (!result.accounts?.length) {
    if (result.integratedNaver) {
      $('collect-button').dataset.unavailable = 'true';
      $('collect-button').disabled = true;
      $('collect-button').title = '사용 가능한 판매처가 없습니다.';
    }
    return;
  }
  accounts = result.accounts;
  const select = $('collection-account');
  if (!result.integratedNaver && !accounts.some(a => a.provider === 'naver')) {
    select.add(new Option('네이버', 'legacy-naver'));
  }
  if (accounts.length > 1) select.add(new Option(`전체 판매처 (${accounts.length})`, ''));
  for (const account of accounts) select.add(new Option(account.label + (account.canConfirm ? '' : ' · 수집만'), account.id));
  select.hidden = false;
  select.parentElement.setAttribute('aria-label', '판매채널 주문 수집');
  select.addEventListener('change', syncCollectionButtons);
}

async function collectChannels(confirm, scope = selectedAccounts(), lookbackDays = Number($('collection-range').value), retryLine) {
  if (!canUpdateOrders() || !scope.length || confirm && scope.some(account => !account.canConfirm)) return;
  const panel = $('collection-results');
  setBusy(true, confirm ? '수집·발주확인 중…' : '수집 중…');
  message(`${scope.map(account => account.label).join(' · ')} 주문을 수집하고 있습니다.`);
  try {
    const { results } = await api('/api/order-intake/collections', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountIds: scope.map(account => account.id), lookbackDays, confirm, requestId: crypto.randomUUID() }),
    });
    const refreshError = await refreshAfterWrite();
    const lines = results.map(result => {
      const line = element('div', '');
      const account = scope.find(entry => entry.id === result.accountId);
      const stats = [['수집', result.collected], ['신규', result.newCount], ['변경', result.updatedCount],
        ['기존', result.unchangedCount ?? result.unchanged], ['발주확인', confirm ? result.confirmed : null], ['발주 실패', result.failed || null],
        ['확인 필요', result.held || null]].filter(([, value]) => value != null);
      line.append(element('strong', result.label || account?.label || result.accountId),
        element('span', stats.map(([name, n]) => `${name} ${count(n)}건`).join(' · ')));
      if (result.lastSuccessAt) line.append(element('small', '최근 성공 ' + collectedAt(result.lastSuccessAt)));
      if (result.notice) line.append(element('span', result.notice));
      if (result.error || result.failed || result.held || result.namingError) {
        line.classList.add('collection-problem');
        if (result.error || result.namingError) line.append(element('span', result.error || result.namingError));
      }
      if (account && (result.error || result.failed)) {
        const button = element('button', confirm ? '수집·발주확인 재시도' : '수집 재시도');
        button.type = 'button';
        button.addEventListener('click', () => collectChannels(confirm, [account], lookbackDays, line));
        line.append(button);
      }
      return line;
    });
    if (retryLine && lines.length === 1) retryLine.replaceWith(lines[0]);
    else panel.replaceChildren(...lines);
    panel.hidden = false;
    message(refreshError || '', Boolean(refreshError));
  } catch (error) {
    message(error.name === 'TimeoutError' ? '수집이 지연되고 있습니다. 목록과 발주 상태를 다시 확인해 주세요.' : error.message, true);
  } finally {
    setBusy(false);
  }
}

async function runIntake(action, { file, naverPassword } = {}) {
  if (!canUpdateOrders()) return;
  const naver = action === 'collect';
  const passwordDialog = $('naver-password-dialog');
  const passwordError = $('naver-password-error');
  const retryingNaverFile = action === 'naver-file' && passwordDialog.open;
  if (retryingNaverFile) passwordError.hidden = true;
  setBusy(true, naver ? '수집·발주확인 중…' : undefined);
  message(naver ? '네이버 주문을 저장하고 발주확인을 진행하고 있습니다.'
    : action === 'normalize' ? '미정리 상품명을 정리하고 있습니다.' : '주문을 가져오고 상품명을 정리하고 있습니다.');
  try {
    const options = { method: 'POST' };
    if (naver) {
      options.headers = { 'Content-Type': 'application/json' };
      options.body = JSON.stringify({ lookbackDays: Number($('collection-range').value) });
    }
    if (file) {
      options.body = new FormData();
      options.body.append('file', file);
      if (naverPassword !== undefined) options.body.append('naverPassword', naverPassword);
    }
    const data = await api(`/api/order-intake/${action}`, options);
    if (retryingNaverFile) passwordDialog.close();
    const packingError = await refreshAfterWrite();
    const result = data.collection, packing = data.autoPacking;
    const summary = result
      ? [`새 주문 ${count(result.added)}건`, `변경 ${count(result.updated)}건`, `기존 ${count(result.unchanged)}건`,
        result.unverified ? `상태 미확인 ${count(result.unverified)}건` : '',
        result.held ? `보류 ${count(result.held)}건` : '',
        packing?.automatic ? `🤖 자동 포장 ${count(packing.automatic)}주문` : '',
        packing?.suggested ? `포장 추천 ${count(packing.suggested)}주문` : ''].filter(Boolean).join(' · ')
      : '상품명 정리를 마쳤습니다.';
    const packingWarning = packing?.failed ? '주문은 저장했습니다. 자동 포장에 실패해 포장을 직접 확인해 주세요.' : '';
    message([result || !data.namingError ? summary : '', naverConfirmationMessage(data.confirmation), packingWarning, data.namingError, packingError]
      .filter(Boolean).join(' '), Boolean(packingWarning || data.namingError || packingError || data.confirmation?.failedCount || data.confirmation?.addressPendingCount));
  } catch (error) {
    if (action === 'naver-file' && ['naver_order_password_required', 'naver_order_password_invalid'].includes(error.code)) {
      pendingNaverFile = file;
      $('naver-password-filename').textContent = file.name;
      passwordError.textContent = error.message;
      passwordError.hidden = false;
      message('');
      if (!passwordDialog.open) passwordDialog.showModal();
      return;
    }
    if (retryingNaverFile) passwordDialog.close();
    message(error.name === 'TimeoutError' ? '작업이 지연되고 있습니다. 잠시 뒤 화면을 새로고침해 결과를 확인해 주세요.' : error.message, true);
  } finally {
    setBusy(false);
    if (passwordDialog.open) $('naver-file-password').focus();
  }
}

function showManualProducts() {
  const select = $('manual-product-barcode'), selected = select.value;
  const productKey = value => value.normalize('NFC').toLowerCase().replace(/\s+/gu, '');
  const query = productKey($('manual-product-query').value);
  const matches = (manualOrder.products || []).filter(({ name, barcode }) => productKey(name).includes(query) || barcode.includes(query));
  const placeholder = manualOrder.catalogError ? '상품 목록을 불러오지 못했습니다.'
    : !manualOrder.products ? '등록 상품을 불러오는 중…'
      : matches.length ? '상품 선택' : '일치하는 등록 상품 없음';
  select.replaceChildren(new Option(placeholder, ''),
    ...matches.map(({ name, barcode }) => new Option(`${name} · ${barcode}`, barcode)));
  select.value = matches.some(({ barcode }) => barcode === selected) ? selected : '';
}

function switchManualProductKind() {
  const registered = $('manual-product-kind').value === 'barcode';
  $('manual-product-search').hidden = $('manual-product-choice').hidden = !registered;
  $('manual-product-query').disabled = $('manual-product-barcode').disabled = !registered;
  $('manual-product-custom').hidden = $('manual-product-name').disabled = registered;
  $('manual-product-name').required = !registered;
  $('manual-order-error').hidden = true;
}

function fillExchangeDestination() {
  const box = manualOrder?.originBoxes.find(entry => String(entry.id) === $('exchange-origin-box').value);
  const shipping = box?.shipping || manualOrder?.original?.shipping || {};
  for (const [key, id] of Object.entries(deliveryFields)) $('manual-' + id.slice('delivery-'.length)).value = key === 'memo' ? '' : shipping[key] || '';
  const max = box?.items.find(entry => entry.orderItemId === manualOrder.original.id)?.quantity ?? manualOrder.original.registeredQuantity;
  $('manual-product-quantity').max = max;
}

function editManualOrder(order) {
  if (editedName) return message('상품명 수정을 먼저 저장하거나 취소해 주세요.', true);
  return openManualOrder(null, order);
}

async function openManualOrder(original = null, editing = null) {
  if (!canUpdateOrders()) return;
  const paymentOnly = editing?.registeredQuantity > 0;
  const draft = manualOrder = { workDate: editing?.workDate || koreaToday(), original, editing, paymentOnly, originBoxes: original
    ? (ordersData.dispatchBoxes || []).filter(box => box.items.some(item => item.orderItemId === original.id)) : [] };
  $('manual-order-form').reset();
  $('manual-order-date').textContent = `작업일 ${draft.workDate}`;
  $('manual-order-title').textContent = original ? '교환 출고 만들기' : paymentOnly ? '입금액 수정' : editing ? '수동 주문 수정' : '수동 주문 입력';
  $('save-manual-order').textContent = original ? '교환 접수' : editing ? '수정 저장' : '주문 저장';
  $('manual-order-details').hidden = $('manual-order-details').disabled = paymentOnly;
  $('manual-payment-field').hidden = $('manual-payment-amount').disabled = Boolean(original);
  $('exchange-origin-fields').hidden = $('exchange-release-field').hidden = $('exchange-reason-field').hidden = !original;
  $('exchange-release-mode').disabled = $('exchange-reason').disabled = !original;
  $('exchange-reason').required = Boolean(original);
  $('manual-product-quantity').max = '';
  if (original) {
    $('exchange-origin').textContent = ['원주문 ' + orderNumber(original), original.cleanedName || original.productName].filter(Boolean).join(' · ');
    const boxSelect = $('exchange-origin-box');
    const multiple = draft.originBoxes.length > 1;
    $('exchange-origin-box-field').hidden = !multiple;
    boxSelect.required = multiple;
    boxSelect.replaceChildren(...(multiple ? [new Option('상자 선택', '')] : []), ...draft.originBoxes.map(box => {
      const { quantity } = box.items.find(item => item.orderItemId === original.id);
      const title = box.dispatchNumber ? `출고 상자 ${box.dispatchNumber}` : `상자 ${box.id}`;
      return new Option(`${title} · ${quantity}개${box.shipping?.detailedAddress ? ' · ' + box.shipping.detailedAddress : ''}`, box.id);
    }));
    boxSelect.value = multiple ? '' : String(draft.originBoxes[0]?.id || '');
    fillExchangeDestination();
  } else {
    $('exchange-origin-box').required = false;
  }
  if (editing) {
    $('manual-order-date').textContent += ` · ${editing.recipient} · ${editing.cleanedName} ${editing.sourceQuantity}개`;
    $('manual-payment-amount').value = editing.financial?.paymentAmount ?? '';
    for (const [key, id] of Object.entries(deliveryFields)) {
      $('manual-' + id.slice('delivery-'.length)).value = editing.shipping[key] || '';
    }
    $('manual-product-kind').value = editing.skuBarcode ? 'barcode' : 'name';
    $('manual-product-name').value = editing.cleanedName;
    $('manual-product-quantity').value = editing.sourceQuantity;
    if (editing.skuBarcode) draft.products = [{ barcode: editing.skuBarcode, name: editing.cleanedName }];
  }
  switchManualProductKind();
  showManualProducts();
  if (editing?.skuBarcode) $('manual-product-barcode').value = editing.skuBarcode;
  $('manual-order-dialog').showModal();
  if (paymentOnly) { $('manual-payment-amount').focus(); return; }
  try { ({ products: draft.products } = await api('/api/products')); }
  catch { draft.catalogError = true; }
  if (editing?.skuBarcode && !draft.products.some(item => item.barcode === editing.skuBarcode)) {
    draft.products.push({ barcode: editing.skuBarcode, name: editing.cleanedName });
  }
  if (manualOrder === draft) showManualProducts();
}

function manualChanges({ editing, paymentOnly }, { paymentAmount, product, shipping }) {
  const changes = { expected: editing.reviewVersion };
  if (paymentAmount !== editing.financial?.paymentAmount) changes.paymentAmount = paymentAmount;
  if (paymentOnly) return changes;
  const address = Object.entries(shipping).filter(([key, value]) => value !== (editing.shipping[key] || ''));
  if (address.length) changes.shipping = Object.fromEntries(address);
  const selected = product.barcode ? product.barcode !== editing.skuBarcode : editing.skuBarcode || product.name !== editing.cleanedName;
  if (selected) changes.product = product;
  else if (product.quantity !== editing.sourceQuantity) changes.product = { quantity: product.quantity };
  return changes;
}

async function saveManualOrder(event) {
  event.preventDefault();
  if (busy || !manualOrder) return;
  const value = id => $(`manual-${id}`).value.trim();
  const shipping = { recipient: value('recipient'), phone: value('phone'), baseAddress: value('base-address'),
    detailedAddress: value('detailed-address'), postalCode: value('postal-code'), memo: value('memo') };
  const product = $('manual-product-kind').value === 'barcode' ? { barcode: value('product-barcode') } : { name: value('product-name') };
  product.quantity = $('manual-product-quantity').valueAsNumber;
  const { original, editing } = manualOrder, originalBoxId = Number($('exchange-origin-box').value);
  const payload = { workDate: manualOrder.workDate, shipping, product, ...(original ? {
    originalItemId: original.id, ...(originalBoxId ? { originalBoxId } : {}), reason: $('exchange-reason').value.trim(),
    releaseMode: $('exchange-release-mode').value,
  } : { paymentAmount: $('manual-payment-amount').valueAsNumber }) };
  const signature = JSON.stringify(payload), errorNode = $('manual-order-error'), fields = $('manual-order-fields');
  if (!editing && manualSubmission?.signature !== signature) manualSubmission = { signature, requestId: crypto.randomUUID() };
  const body = editing ? manualChanges(manualOrder, payload) : { ...payload, requestId: manualSubmission.requestId };
  if (editing && Object.keys(body).length === 1) { $('manual-order-dialog').close(); return; }

  setBusy(true);
  fields.disabled = true;
  errorNode.hidden = true;
  message('');
  try {
    const route = editing ? `/api/order-intake/orders/${editing.id}/manual` : original ? '/api/order-intake/exchanges' : '/api/order-intake/manual';
    const { order, exchange } = await api(route, {
      method: editing ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!editing) manualSubmission = null;
    $('manual-order-dialog').close();
    if (editing) {
      const refreshError = await refreshAfterWrite();
      message([`${order.recipient} 수동 주문을 수정했습니다.`, refreshError].filter(Boolean).join(' '), Boolean(refreshError));
      return;
    }
    const workDate = (exchange || order).workDate;
    const search = workDate === koreaToday() ? '' : new URLSearchParams({ workDate }).toString();
    const refreshError = await refreshAfterWrite(search);
    if (activeSearch === search) setSearchFields(new URLSearchParams(search));
    message([exchange ? `교환 ${exchange.orderId}을 접수했습니다.` : `수동 주문 ${order.orderId}을 저장했습니다.`, refreshError].filter(Boolean).join(' '), Boolean(refreshError));
  } catch (error) {
    errorNode.textContent = error.message;
    errorNode.hidden = false;
  } finally {
    fields.disabled = false;
    setBusy(false);
    if (!editing && !$('manual-order-dialog').open) $('manual-order-button').focus();
  }
}

async function saveOrderName(draft) {
  if (editedName !== draft || !canUpdateOrders()) return;
  const cleanedName = draft.value.trim();
  if (!cleanedName) {
    draft.error = '정리된 제품명을 입력해 주세요.';
    renderOrders();
    $(`intake-name-${draft.id}`)?.focus();
    return;
  }
  setBusy(true);
  message('');
  try {
    const data = await api(`/api/order-intake/orders/${draft.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cleanedName, expected: draft.expected }),
    });
    const updated = data.orders.find(order => order.id === draft.id);
    if (updated) ordersData.orders = ordersData.orders.map(order => order.id === updated.id ? { ...order, ...updated } : order);
    editedName = null;
    const refreshError = await refreshAfterWrite();
    if (refreshError) editor.setState(null);
    message(['상품명을 저장했습니다.', refreshError].filter(Boolean).join(' '), Boolean(refreshError));
  } catch (error) {
    draft.error = error.message;
  } finally {
    setBusy(false);
    renderOrders();
    $(editedName ? `intake-name-${draft.id}` : `intake-name-edit-${draft.id}`)?.focus();
  }
}

async function openBarcode(order) {
  if (!canUpdateOrders()) return;
  setBusy(true);
  message('');
  try {
    const { products } = await api('/api/products');
    barcodeOrder = order;
    $('review-original').textContent = [order.productName || order.originalName, order.optionName, orderNumber(order)].filter(Boolean).join(' · ');
    const automatic = order.skuBarcode && !order.manualSkuBarcode ? ` · ${order.skuBarcode}` : '';
    const unselected = order.provider === 'manual' ? '바코드 없음' : `상품명으로 자동 연결${automatic}`;
    $('review-barcode').replaceChildren(new Option(unselected, ''),
      ...products.map(product => new Option(`${product.barcode} · ${product.name}`, product.barcode)));
    $('review-barcode').value = order.manualSkuBarcode || '';
    $('review-error').hidden = true;
  } catch (error) { message(error.message, true); return; }
  finally { setBusy(false); }
  $('order-review').showModal();
}

async function saveBarcode(event) {
  event.preventDefault();
  if (busy || !barcodeOrder) return;
  const skuBarcode = $('review-barcode').value;
  setBusy(true);
  $('review-error').hidden = true;
  try {
    await api(`/api/order-intake/orders/${barcodeOrder.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ skuBarcode, expected: barcodeOrder.reviewVersion }),
    });
    const packingError = await refreshAfterWrite();
    $('order-review').close();
    message(`바코드 연결을 저장했습니다.${packingError ? ` ${packingError}` : ''}`, Boolean(packingError));
  } catch (error) { $('review-error').textContent = error.message; $('review-error').hidden = false; }
  finally { setBusy(false); }
}

async function refreshPendingDelivery(order) {
  if (!canUpdateOrders()) return;
  setBusy(true);
  message('');
  let current;
  try {
    const { order: updated } = await api(`/api/order-intake/orders/${order.id}/delivery/refresh`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected: order.reviewVersion }),
    });
    const error = await refreshAfterWrite();
    if (error) return message(error, true);
    if (!updated || updated.state !== 'pending' || !updated.canEditDelivery) {
      return message('네이버 조회 결과 이 주문은 출고 대기 상태가 아닙니다. 주문 상태를 확인해 주세요.', true);
    }
    current = updated;
  } catch (error) { message(error.message, true); }
  finally { setBusy(false); }
  if (current) openDelivery(current);
}

function openDelivery(order, box = null, { fromDispatchExclusion = false, addressReview } = {}) {
  if (order.naverAddressRefreshPending) return refreshPendingDelivery(order);
  const editingBox = box?.canEditDelivery ? box : null;
  const canEdit = box ? Boolean(editingBox || (addressReview && !box.hasDeliveryOverride && order.canEditDelivery))
    : order.canEditDelivery;
  if ((!canEdit && !addressReview) || !canUpdateOrders()) return;
  const shipping = box?.shipping || order.shipping;
  const reviewTarget = addressReview ? (box ? { boxId: box.id } : { orderItemId: order.id }) : null;
  editedDelivery = { order, box: editingBox, shipping, expectedVersion: editor.version(), canEdit, addressReview, reviewTarget };
  $('delivery-title').textContent = box ? `${box.title} 배송 정보 ${addressReview ? '확인' : '수정'}`
    : `주문 배송 정보 ${addressReview ? '확인' : '수정'}`;
  $('delivery-original').textContent = [orderNumber(order), order.cleanedName || order.productName].join(' · ');
  const latest = !box && canEdit && order.provider === 'coupang' && order.dispatchHeld
    && accounts.some(account => account.provider === 'coupang' && account.store === order.store) && order.channelShipping;
  $('delivery-channel').hidden = !latest;
  $('delivery-channel-details').textContent = latest ? [
    [latest.recipient, latest.phone].filter(Boolean).join(' · '),
    [latest.postalCode, latest.baseAddress, latest.detailedAddress].filter(Boolean).join(' '),
    '배송 메모 · ' + (latest.memo || '없음'),
  ].join('\n') : '';
  $('delivery-dispatch-hint').hidden = !fromDispatchExclusion;
  $('delivery-address-review').textContent = addressReview?.reason || '';
  $('delivery-address-review').hidden = !addressReview;
  $('confirm-dispatch-address').hidden = !addressReview;
  $('save-delivery').hidden = !canEdit;
  const suggestion = !addressReview && !box && order.doorEntrySuggestion;
  if (suggestion) $('delivery-title').textContent = '배송지 확인';
  $('delivery-entry-preview').hidden = !suggestion;
  $('delivery-entry-preview').textContent = suggestion
    ? `별표가 출입 안내에 쓰인 것이 맞는지 확인해 주세요. 확인하면 상세주소에 ‘${suggestion.detailedAddress}’만 남기고 출입 안내는 배송 메모로 옮깁니다.` : '';
  $('confirm-door-entry').hidden = !suggestion;
  for (const [field, id] of Object.entries(deliveryFields)) {
    $(id).value = shipping?.[field] || '';
    $(id).readOnly = !canEdit;
  }
  $('delivery-hold-control').hidden = Boolean(box) || !canEdit;
  $('delivery-hold').checked = Boolean(order.dispatchHeld);
  $('delivery-error').hidden = true;
  $('order-delivery').showModal();
}

function deliveryChanges(priorShipping) {
  const shipping = {};
  for (const [field, id] of Object.entries(deliveryFields)) {
    const value = $(id).value.trim();
    if ((priorShipping?.[field] || '').trim() !== value) shipping[field] = value;
  }
  return shipping;
}

async function confirmDispatchAddress() {
  if (busy || !editedDelivery?.addressReview) return;
  const { order, shipping, expectedVersion, addressReview, reviewTarget } = editedDelivery;
  if (Object.keys(deliveryChanges(shipping)).length || $('delivery-hold').checked !== Boolean(order.dispatchHeld)) {
    $('delivery-error').textContent = '수정한 배송 정보나 보류 상태를 적용하려면 저장을 눌러 주세요.';
    $('delivery-error').hidden = false;
    return;
  }
  setBusy(true);
  $('delivery-error').hidden = true;
  try {
    const packing = await api('/api/order-intake/dispatch/address-confirm', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion, addressKey: addressReview.addressKey, ...reviewTarget }),
    });
    editor.setState(packing);
    $('order-delivery').close();
    message('배송지 확인을 저장했습니다.');
  } catch (error) { $('delivery-error').textContent = error.message; $('delivery-error').hidden = false; }
  finally { setBusy(false); }
}

async function saveDelivery(event, { confirmDoorEntry = false } = {}) {
  event.preventDefault();
  if (busy || !editedDelivery?.canEdit) return;
  const { order: selectedOrder, box, shipping: priorShipping, expectedVersion, addressReview } = editedDelivery;
  const shipping = deliveryChanges(priorShipping);
  const dispatchHeld = $('delivery-hold').checked;
  const shippingChanged = Object.keys(shipping).length > 0;
  const holdChanged = !box && dispatchHeld !== Boolean(selectedOrder.dispatchHeld);
  if (confirmDoorEntry && (box || !selectedOrder.doorEntrySuggestion || shippingChanged || holdChanged)) {
    $('delivery-error').textContent = '수정한 배송 정보나 보류 상태를 적용하려면 저장을 눌러 주세요.';
    $('delivery-error').hidden = false;
    return;
  }
  if (!confirmDoorEntry && !shippingChanged && !holdChanged) { $('order-delivery').close(); return; }
  setBusy(true);
  $('delivery-error').hidden = true;
  try {
    if (box) {
      const packing = await api(`/api/order-intake/packing/boxes/${box.id}/delivery`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion, shipping }),
      });
      editor.setState(packing);
      $('order-delivery').close();
      message(`${box.title} 배송 정보를 저장했습니다.${addressReview ? ' 출고 등록할 때 주소를 다시 확인합니다.' : ''}`);
      return;
    }
    const { order } = await api(`/api/order-intake/orders/${selectedOrder.id}/delivery`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected: selectedOrder.reviewVersion, ...(confirmDoorEntry ? { confirmDoorEntry: true } : {}),
        ...(shippingChanged ? { shipping } : {}), ...(holdChanged ? { dispatchHeld } : {}) }),
    });
    const search = new URLSearchParams(activeSearch);
    const filter = search.has('keyword') ? 'keyword' : 'recipient';
    const term = search.get(filter)?.normalize('NFC').toLowerCase();
    const matches = value => String(value ?? '').normalize('NFC').toLowerCase().includes(term);
    const stillMatches = term && (matches(order.recipient) || filter === 'keyword'
      && [order.cleanedName, order.productName, order.originalName].some(matches));
    if (shipping.recipient && term && matches(selectedOrder.recipient) && !stillMatches) {
      search.set(filter, order.recipient);
      $('search-keyword').value = order.recipient;
    }
    const error = await refreshAfterWrite(search.toString());
    $('order-delivery').close();
    const result = confirmDoorEntry ? '배송지를 확인하고 출입 안내를 배송 메모로 옮겼습니다.'
      : '주문 변경을 저장했습니다.' + (addressReview && !error ? ' 출고 등록할 때 주소를 다시 확인합니다.' : '');
    message([result, error].filter(Boolean).join(' '), Boolean(error));
  } catch (error) { $('delivery-error').textContent = error.message; $('delivery-error').hidden = false; }
  finally { setBusy(false); }
}

async function saveCancellation(order) {
  if (!order.canManuallyCancel || !canUpdateOrders()) return;
  const canceled = !order.manuallyCanceled;
  setBusy(true);
  message('');
  try {
    const { order: updated } = await api(`/api/order-intake/orders/${order.id}/cancellation`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected: order.reviewVersion, canceled }),
    });
    ordersData.orders = ordersData.orders.map(row => row.id === updated.id ? { ...row, ...updated } : row);
    const error = await refreshAfterWrite();
    if (error) editor.setState(null);
    const result = canceled ? '수동 취소했습니다.' : '수동 취소를 되돌렸습니다.';
    message([result, error].filter(Boolean).join(' '), Boolean(error));
  } catch (error) {
    message(error.status === 409 ? `${error.message} 목록을 새로고침해 주세요.` : error.message, true);
  } finally { setBusy(false); }
}

async function saveBoxCompletion(box, feedback, hasSalesChannel) {
  if (!canUpdateOrders() || (!box.canComplete && !box.canUndo && !box.canConfirmAddress)) return;
  const completed = !box.canUndo;
  const addressReview = box.canConfirmAddress ? box.tracking.addressReview : null;
  const confirmation = addressReview
    ? `${box.title} · ${addressReview.number}\n주문 배송지: ${addressReview.dispatchAddress}\n로젠 배송지: ${addressReview.courierAddress}\n\n같은 배송지이고 이 송장을 쿠팡에 등록해 실제로 출고했나요?`
    : completed && box.tracking?.number
    ? hasSalesChannel ? `${box.title}의 송장 ${box.tracking.number}가 판매채널에 등록됐고 실제로 출고됐나요?`
      : `${box.title}의 송장 ${box.tracking.number}와 실제 출고를 확인했나요?`
    : `${box.title}의 ${completed ? '실제 출고를 완료 처리할까요?' : '출고 완료를 되돌릴까요?'}`;
  if (!box.canCheckLogen && !window.confirm(confirmation)) return;
  setBusy(true); feedback.textContent = box.canCheckLogen ? '로젠 배송조회 중…' : ''; message('');
  try {
    const { boxes: [updated] } = await api('/api/dispatch-completion', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ boxIds: [box.id], completed, addressReviewKey: addressReview?.key,
        confirmedLogen: box.canConfirmLogen ? { [box.id]: box.tracking.number } : undefined }),
    });
    const saved = ordersData.dispatchBoxes.find(row => row.id === box.id);
    Object.assign(saved, { completedAt: updated.completedAt, completionSource: updated.source,
      canComplete: updated.canComplete, canUndo: updated.canUndo, canConfirmAddress: updated.canConfirmAddress, canCheckLogen: updated.canCheckLogen,
      canConfirmLogen: updated.canConfirmLogen, tracking: updated.tracking ?? saved.tracking });
    renderOrders();
    const pending = new URLSearchParams(activeSearch).get('dispatch') === 'pending';
    if (pending || box.canCheckLogen) {
      const error = pending ? await refreshAfterWrite() : null;
      const label = !completed ? '완료 되돌림' : hasSalesChannel ? '판매채널 송장 등록 완료' : '출고 완료';
      message([`${box.title} ${label}`, box.canCheckLogen && updated.reason, error].filter(Boolean).join(' · '), Boolean(error));
    }
  } catch (error) { feedback.textContent = error.message; }
  finally { setBusy(false); }
}

async function checkNaverBox(box, feedback) {
  if (!canUpdateOrders() || !box.canCheckNaver) return;
  setBusy(true); feedback.textContent = '네이버 송장 등록 상태를 확인하고 있습니다.'; message('');
  try {
    const result = await api(`/api/dispatch-completion/${box.id}/naver-check`, { method: 'POST' });
    if (!result.completed && !result.dispatchState) {
      feedback.textContent = result.reason || '네이버의 송장 등록 상태를 확인해 주세요.';
      return;
    }
    const error = await refreshAfterWrite();
    message([`${box.title} ${result.dispatchState ? result.reason : '네이버 송장 등록 완료'}`, error].filter(Boolean).join(' · '), Boolean(error));
  } catch (error) { feedback.textContent = error.message; }
  finally { setBusy(false); }
}

async function deleteOrder(order) {
  if (!canUpdateOrders()) return;
  const confirmation = [`상품주문 ${orderNumber(order)}을 작업 목록에서 삭제할까요?`,
    order.cleanedName || order.productName || order.originalName, 'DB에 저장된 주문 원본과 출고 이력은 보존됩니다.'];
  if (editor.visibleBoxes().some(box => box.items.some(item => item.orderItemId === order.id))) {
    confirmation.push('이 주문이 들어 있는 상자는 풀립니다. 함께 담긴 상품은 다시 포장할 수 있습니다.');
  }
  if (!window.confirm(confirmation.filter(Boolean).join('\n'))) return;
  setBusy(true);
  message('');
  try {
    const { releasedBoxCount } = await api(`/api/order-intake/orders/${order.id}`, {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected: order.reviewVersion }),
    });
    ordersData.orders = ordersData.orders.filter(row => row.id !== order.id);
    const error = await refreshAfterWrite();
    if (error) editor.setState(null);
    message(['상품주문을 삭제했습니다.', releasedBoxCount ? `상자 ${count(releasedBoxCount)}개를 풀었습니다.` : '', error]
      .filter(Boolean).join(' '), Boolean(error));
  } catch (error) {
    message(error.status === 409 ? `${error.message} 목록을 새로고침해 주세요.` : error.message, true);
  } finally { setBusy(false); }
}

function initIntakeFreeze() {
  const toggle = $('intake-freeze'), storageKey = 'system0:intake-freeze';
  const page = document.body, layout = document.documentElement;
  const header = $('intake-header'), toolbar = $('intake-sticky-toolbar'), results = $('intake-sticky-results');
  const columns = $('intake-table').tHead;
  const height = element => element.getBoundingClientRect().height;
  const desktopColumns = window.matchMedia('(min-width: 801px)');
  const updateOffsets = () => {
    if (!toggle.checked) return;
    const headerHeight = height(header), toolbarHeight = height(toolbar), resultsHeight = height(results);
    const columnsHeight = desktopColumns.matches ? height(columns) : 0;
    const compact = headerHeight + toolbarHeight + resultsHeight + columnsHeight > window.innerHeight - 144;
    const resultsTop = compact ? 0 : headerHeight + toolbarHeight;
    const columnsTop = resultsTop + resultsHeight;
    page.classList.toggle('intake-frozen-compact', compact);
    layout.style.setProperty('--intake-header-height', `${headerHeight}px`);
    layout.style.setProperty('--intake-results-top', `${resultsTop}px`);
    layout.style.setProperty('--intake-columns-top', `${columnsTop}px`);
    layout.style.setProperty('--intake-frozen-height', `${columnsTop + columnsHeight}px`);
  };
  try { toggle.checked = localStorage.getItem(storageKey) === '1'; } catch { /* 설정을 저장할 수 없는 브라우저에서도 전환을 지원합니다. */ }
  const apply = () => {
    updateOffsets();
    page.classList.toggle('intake-frozen', toggle.checked);
  };
  toggle.addEventListener('change', () => {
    apply();
    try { localStorage.setItem(storageKey, toggle.checked ? '1' : '0'); } catch { /* 이 탭에서는 계속 사용할 수 있습니다. */ }
  });
  const observer = new ResizeObserver(updateOffsets);
  for (const element of [header, toolbar, results, columns]) observer.observe(element);
  window.addEventListener('resize', updateOffsets);
  apply();
}

$('order-status-naver-check').addEventListener('click', refreshStatusHistory);
$('manual-tracking-form').addEventListener('submit', saveManualTracking);
$('close-order-status').addEventListener('click', () => $('order-status-history').close());
$('order-status-history').addEventListener('cancel', event => { if (statusInspection?.writing) event.preventDefault(); });
$('order-status-history').addEventListener('close', () => {
  const trigger = statusInspection?.trigger;
  statusInspection = null;
  if (trigger) $(trigger.id)?.focus({ preventScroll: true });
});
initIntakeFreeze();
$('intake-search').addEventListener('submit', event => { event.preventDefault(); searchOrders(); });
$('collected-order-list').addEventListener('click', () => openOrderList(false));
$('dispatch-pending-list').addEventListener('click', () => openOrderList(true));
$('reset-search').addEventListener('click', () => openOrderList(new URLSearchParams(activeSearch).get('dispatch') === 'pending'));
$('collect-button').addEventListener('click', () => legacyNaver() ? runIntake('collect') : collectChannels(true));
$('collect-only').addEventListener('click', () => collectChannels(false));
for (const [provider, action] of [['naver', 'naver-file'], ['coupang', 'coupang']]) {
  const input = $(`${provider}-file`);
  $(`${provider}-button`).addEventListener('click', () => { if (canUpdateOrders()) input.click(); });
  input.addEventListener('change', () => {
    const [file] = input.files;
    input.value = '';
    if (file) runIntake(action, { file });
  });
}
$('naver-password-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!pendingNaverFile || busy) return;
  const passwordInput = $('naver-file-password');
  const naverPassword = passwordInput.value;
  passwordInput.value = '';
  runIntake('naver-file', { file: pendingNaverFile, naverPassword });
});
$('cancel-naver-password').addEventListener('click', () => $('naver-password-dialog').close());
$('naver-password-dialog').addEventListener('cancel', event => { if (busy) event.preventDefault(); });
$('naver-password-dialog').addEventListener('close', () => {
  pendingNaverFile = null;
  $('naver-file-password').value = '';
  $('naver-password-filename').textContent = '';
});
$('manual-order-button').addEventListener('click', () => openManualOrder());
$('exchange-settlement-button').addEventListener('click', () => exchangeManager.openSettlement(koreaToday().slice(0, 7)));
$('exchange-origin-box').addEventListener('change', fillExchangeDestination);
$('manual-product-kind').addEventListener('change', switchManualProductKind);
$('manual-product-query').addEventListener('input', showManualProducts);
$('manual-order-form').addEventListener('submit', saveManualOrder);
$('close-manual-order').addEventListener('click', () => $('manual-order-dialog').close());
$('manual-order-dialog').addEventListener('cancel', event => { if (busy) event.preventDefault(); });
$('manual-order-dialog').addEventListener('close', () => {
  manualOrder = null;
  $('manual-order-form').reset();
});
$('retry-button').addEventListener('click', () => runIntake('normalize'));
$('review-form').addEventListener('submit', saveBarcode);
$('close-review').addEventListener('click', () => $('order-review').close());
$('order-review').addEventListener('cancel', event => { if (busy) event.preventDefault(); });
$('delivery-form').addEventListener('submit', saveDelivery);
$('apply-channel-shipping').addEventListener('click', () => {
  if (busy || $('delivery-channel').hidden) return;
  const shipping = editedDelivery.order.channelShipping;
  for (const [field, id] of Object.entries(deliveryFields)) $(id).value = shipping[field] || '';
  $('delivery-error').hidden = true;
});
$('confirm-door-entry').addEventListener('click', event => saveDelivery(event, { confirmDoorEntry: true }));
$('confirm-dispatch-address').addEventListener('click', confirmDispatchAddress);
$('close-delivery').addEventListener('click', () => $('order-delivery').close());
$('order-delivery').addEventListener('cancel', event => { if (busy) event.preventDefault(); });
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  if (dispatchNavigation) {
    dispatchNavigation = false;
    setBusy(false);
  }
  loadOrders();
});
window.addEventListener('beforeunload', event => {
  if (!editor.hasChanges()) return;
  event.preventDefault();
  event.returnValue = true;
});
const pageQuery = new URLSearchParams(window.location.search), initialSearch = new URLSearchParams();
const linkedOrder = pageQuery.get('orderNumber');
if (linkedOrder) initialSearch.set('orderNumber', linkedOrder);
const linkedDispatchMode = pageQuery.get('dispatch');
if (linkedDispatchMode === '1' || linkedDispatchMode === 'pending') {
  initialSearch.set('dispatch', linkedDispatchMode);
  if (pageQuery.get('workDate')) initialSearch.set('workDate', pageQuery.get('workDate'));
  syncDispatchSearch(linkedDispatchMode);
}
setSearchFields(initialSearch);
setBusy(true);
loadAccounts().catch(() => {
  // 통합 네이버 계정의 독립 발주 제한은 서버에서도 검사한다.
  $('collection-results').hidden = false;
  $('collection-results').textContent = '판매채널 설정을 불러오지 못했습니다. 새로고침해 주세요.';
}).finally(() => {
  setBusy(false);
  loadOrders(initialSearch.toString());
});
