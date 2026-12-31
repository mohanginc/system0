import { registeredCardState, registeredDisplayGroups, registeredTotal } from './shipping-card-order.js';
const $ = id => document.getElementById(id);
const workDate = (value = Date.now()) => new Date(new Date(value).getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
const count = value => Number(value || 0).toLocaleString('ko-KR');
let selectedDate = workDate(), calendarMonth = selectedDate.slice(0, 7), selectedBatchId = null, selectedRegisteredAt = null;
let calendarData = { days: [] }, boardData = null, busy = false;
let auxiliaryBoxes = new Map();
const calendarRequests = new Map();
let calendarRequestVersion = 0;
let mode = 'confirmed', previewData = null;
const messages = { confirmed: { text: '', error: false }, new: { text: '', error: false } };
const formatTime = value => new Date(value).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const invoiceState = state => ['unavailable', 'pending', 'complete'].includes(state) ? state : 'unavailable';
const allJobsSelected = () => selectedBatchId === null && selectedRegisteredAt === null;
function canDownloadLogen() {
  if (selectedBatchId !== null || boardData?.selectedBatchId !== null || boardData.date !== selectedDate
    || (boardData.selectedRegisteredAt ?? null) !== selectedRegisteredAt) return false;
  if (Number.isSafeInteger(boardData.logenExportableCount)) return boardData.logenExportableCount > 0;
  if (!boardData.registered?.boxes) return boardData.registered?.boxCount > 0;
  const completed = new Set((boardData.fulfillment?.boxes || []).filter(box => box.completedAt).map(box => box.id));
  return boardData.registered.boxes.some(box => box.dispatchState === 'ready' && !completed.has(box.id));
}
const jobTime = (value, hour12 = false, detail = {}) => new Date(value).toLocaleTimeString('ko-KR', {
  timeZone: 'Asia/Seoul', hour: hour12 ? 'numeric' : '2-digit', minute: '2-digit', hour12, ...detail,
});

function dispatchStatusLabels(entry, shipments = []) {
  const unpacked = shipments.filter(shipment => shipment.invoiceUnpacked);
  const longUnconfirmed = shipments.filter(shipment => shipment.longUnconfirmed).length;
  const carriedOverCount = (entry?.carriedOverBoxCount || 0) - unpacked.filter(shipment => shipment.carriedOver).length;
  const completedCount = (entry?.completedBoxCount || 0) - unpacked.filter(shipment => shipment.completedAt).length;
  const labels = [];
  if (carriedOverCount > 0) labels.push(`미출고분 ${count(carriedOverCount)}상자`);
  if (longUnconfirmed > 0) labels.push(`장기출고미확인 ${count(longUnconfirmed)}상자`);
  if (entry?.invoiceUnpackedBoxCount) labels.push(`송장 입력 · 미포장 ${count(entry.invoiceUnpackedBoxCount)}상자`);
  if (entry?.additionalProduction) labels.push(`추가 생산 ${count(entry.additionalProduction)}개`);
  if (entry?.awaitingConfirmationBoxCount) labels.push(`판매채널 등록 확인 대기 ${count(entry.awaitingConfirmationBoxCount)}상자`);
  if (completedCount > 0) labels.push(`출고 완료 ${count(completedCount)}상자`);
  if (entry?.canceledBoxCount) labels.push(`취소 완료 ${count(entry.canceledBoxCount)}상자`);
  if (entry?.heldBoxCount) labels.push(`보류 ${count(entry.heldBoxCount)}상자`);
  return labels;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function message(text, error = false) {
  messages[mode] = { text, error };
  $('board-message').textContent = text;
  $('board-message').hidden = !text;
  $('board-message').classList.toggle('error', error);
}
function setBusy(value) {
  busy = value;
  for (const control of document.querySelectorAll('.board-sidebar button, .board-modes button, #refresh-button, .registered-actions button, .dispatch-revert, .dispatch-confirm, .ready-stock-form fieldset')) control.disabled = value;
  $('shipment-groups').setAttribute('aria-busy', String(value));
  $('registered-groups').setAttribute('aria-busy', String(value));
  $('refresh-button').textContent = value ? (mode === 'new' ? '조회·상품명 정리 중…' : '조회 중…') : (mode === 'new' ? '갱신' : '새로고침');
}
async function api(url, options = {}) {
  const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(options.method === 'POST' ? 300000 : 15000), ...options });
  const data = await response.json();
  if (!response.ok) throw shippingApiError(data, '출고 목록을 조회하지 못했습니다.');
  return data;
}
function shippingApiError(data, fallback) {
  const message = data.error || fallback;
  return new Error(data.requestId ? message + ' (요청 ID ' + data.requestId + ')' : message);
}
function renderCalendar() {
  const [year, month] = calendarMonth.split('-').map(Number);
  $('month-title').textContent = `${year}년 ${month}월`;
  const days = new Map(calendarData.days.map(day => [day.date, day]));
  const firstDay = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const fragment = document.createDocumentFragment();
  for (let index = 0; index < firstDay; index++) fragment.append(element('span'));
  for (let day = 1; day <= lastDay; day++) {
    const date = `${calendarMonth}-${String(day).padStart(2, '0')}`, record = days.get(date);
    const jobLabels = [];
    if (record?.batchCount) jobLabels.push(`작업 ${record.batchCount}개`);
    if (record?.registeredCount) jobLabels.push(`등록 상자 ${record.registeredCount}개`);
    const button = element('button', String(day), 'calendar-day');
    button.type = 'button'; button.dataset.date = date; button.disabled = busy;
    button.classList.toggle('is-today', date === workDate());
    button.classList.toggle('has-jobs', jobLabels.length > 0);
    button.dataset.invoiceState = invoiceState(record?.invoiceState);
    button.setAttribute('aria-pressed', String(date === selectedDate));
    button.setAttribute('aria-label', `${year}년 ${month}월 ${day}일, ${jobLabels.join(', ') || '작업 없음'}`);
    button.addEventListener('click', () => { if (!busy) selectDay(date); });
    fragment.append(button);
  }
  $('calendar-days').replaceChildren(fragment);
}
function renderJobs(data) {
  const dispatchJobs = data.dispatchJobs || [];
  const jobs = [
    ...data.batches.map(batch => ({ time: batch.createdAt, title: batch.name,
      details: `${jobTime(batch.createdAt)} · 주문 ${count(batch.rowCount)}행`, batchId: batch.id })),
    ...dispatchJobs.map(job => {
      const sameMinute = dispatchJobs.some(other => other !== job && other.registeredAt.slice(0, 16) === job.registeredAt.slice(0, 16));
      const time = jobTime(job.registeredAt, true, sameMinute ? { second: '2-digit', fractionalSecondDigits: 3 } : {});
      return { time: job.registeredAt, registeredAt: job.registeredAt, title: `${time} 출고 작업`, details: `상자 ${count(job.boxCount)}개` };
    }),
  ].sort((left, right) => right.time.localeCompare(left.time));
  $('job-count').textContent = `${count(jobs.length)}개`;
  const fragment = document.createDocumentFragment();
  if (!jobs.length) fragment.append(element('p', '이 날짜에 저장된 작업이 없습니다.', 'job-empty'));
  else {
    const all = element('button', undefined, 'job-button'); all.type = 'button'; all.dataset.batchId = '';
    all.setAttribute('aria-pressed', String(allJobsSelected()));
    const description = [`작업 ${count(jobs.length)}개`];
    const registeredCount = dispatchJobs.reduce((sum, job) => sum + job.boxCount, 0);
    if (registeredCount) description.push(`등록 상자 ${count(registeredCount)}개`);
    all.append(element('strong', '모든 작업 모아 보기'), element('small', description.join(' · ')));
    all.addEventListener('click', () => selectJob()); fragment.append(all);
    for (const job of jobs) {
      const button = element('button', undefined, 'job-button'); button.type = 'button';
      if (job.batchId) button.dataset.batchId = String(job.batchId);
      else button.dataset.registeredAt = job.registeredAt;
      button.setAttribute('aria-pressed', String(job.batchId === selectedBatchId || job.registeredAt === selectedRegisteredAt));
      button.append(element('strong', job.title), element('small', job.details));
      button.addEventListener('click', () => selectJob(job)); fragment.append(button);
    }
  }
  $('job-list').replaceChildren(fragment);
}
const readyStockEditor = { field: 'readyStock', label: '기존 재고', button: '재고 저장', path: 'ready-stock' };
const productionEditor = { field: 'additionalProduction', label: '추가 생산', button: '추가 생산 저장', path: 'additional-production' };

function renderPackingEditor(group, editor) {
  const form = element('form', undefined, 'ready-stock-form');
  const fields = element('fieldset'); fields.disabled = busy;
  const label = element('label', editor.label);
  const input = element('input');
  input.type = 'number'; input.min = '0'; input.step = '1'; input.inputMode = 'numeric'; input.required = true;
  input.value = group[editor.field] ?? '';
  label.append(input);
  const save = element('button', editor.button); save.type = 'submit';
  fields.append(label, save);
  const feedback = element('p', undefined, 'ready-stock-feedback'); feedback.setAttribute('role', 'status'); feedback.hidden = true;
  if (group[editor.field] !== null) {
    const clear = element('button', '지우기'); clear.type = 'button';
    clear.setAttribute('aria-label', `${editor.label} 입력 지우기`);
    clear.addEventListener('click', () => savePackingQuantity(group, editor, null, feedback));
    fields.append(clear);
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (form.reportValidity()) savePackingQuantity(group, editor, input.valueAsNumber, feedback);
  });
  form.append(fields, feedback);
  return form;
}
function renderDispatchTracking(detail, shipment, ready) {
  if (shipment.longUnconfirmed) detail.append(element('small', '장기출고미확인', 'dispatch-badge long-unconfirmed-badge'));
  const addressReview = shipment.canConfirmAddress ? shipment.tracking?.addressReview : null;
  const tracking = addressReview || shipment.tracking;
  const hasSalesChannel = shipment.channels?.some(channel => channel !== '수동 주문' && channel !== '직접 교환');
  if (tracking?.number) {
    const label = element('div', undefined, 'dispatch-tracking');
    label.append(element('strong', tracking.number));
    if (tracking.carrierName) label.append(element('small', tracking.carrierName));
    detail.append(label);
  }
  if (shipment.completedAt) {
    const label = shipment.partialCancellationCompleted ? '출고 완료 · 일부 취소 유지'
      : shipment.completionSource === 'channel' && shipment.channels?.includes('네이버') ? '보조 상자 출고 완료'
      : hasSalesChannel ? '판매채널 송장 등록 완료' : '출고 완료';
    detail.append(element('small', label, 'dispatch-meta'));
    if (shipment.outboundReturn) detail.append(element('small', '발송 후 반품', 'dispatch-meta'));
  } else if (ready) {
    const status = addressReview ? '배송지 확인 필요' : shipment.tracking?.registrationRecheck ? '판매채널 송장 재확인 필요'
      : tracking?.number ? '송장 연결'
      : shipment.tracking?.needsReview || shipment.invoiceUnpacked ? '송장 확인 필요' : '송장 연결 전';
    detail.append(element('small', status, 'dispatch-meta'));
  }
  const auxiliary = auxiliaryBoxes.get(shipment.boxId);
  if (ready && !shipment.completedAt && !addressReview && auxiliary?.trackingNumber && auxiliary.trackingNumber === tracking?.number) {
    const button = element('button', auxiliary.manualSplit ? '분리 상자 출고 확인' : '보조 상자 출고 확인', 'dispatch-confirm auxiliary-confirm');
    button.type = 'button'; button.disabled = busy;
    const feedback = element('small', undefined, 'dispatch-feedback'); feedback.setAttribute('role', 'status');
    button.addEventListener('click', () => confirmAuxiliary(shipment, auxiliary, feedback));
    detail.append(button, feedback);
  } else if (shipment.canCheckNaver || shipment.canCheckCoupang || shipment.canComplete || addressReview) {
    const label = shipment.longUnconfirmed
      ? (shipment.canCheckNaver ? '네이버 등록 확인' : '출고 확인') : (hasSalesChannel ? '등록 확인' : '출고 확인');
    const button = element('button', addressReview ? '배송지·등록 확인' : label, 'dispatch-confirm');
    button.type = 'button'; button.disabled = busy;
    if (hasSalesChannel && !addressReview && (!shipment.longUnconfirmed || shipment.canCheckNaver)) {
      button.setAttribute('aria-label', '판매채널 등록 확인');
    }
    const feedback = element('small', undefined, 'dispatch-feedback'); feedback.setAttribute('role', 'status');
    button.addEventListener('click', () => confirmDispatchRegistration(shipment, hasSalesChannel, feedback));
    detail.append(button, feedback);
  }
}
function renderPartialCancellation(body, shipment) {
  const { items, key } = shipment.partialCancellation;
  const row = body.insertRow();
  row.className = 'is-hold';
  const cell = row.insertCell();
  cell.colSpan = 5;
  const content = element('div', undefined, 'partial-cancel-review');
  const list = element('div');
  for (const item of items) {
    const line = element('div');
    line.append(element('strong', item.canceled ? '취소 완료' : '송장 등록 완료', item.canceled ? 'canceled-product' : ''),
      element('span', `${item.name} ×${item.quantity}`), element('small', item.productOrderId));
    list.append(line);
  }
  const button = element('button', '출고 완료', 'dispatch-confirm');
  button.type = 'button'; button.disabled = busy;
  button.addEventListener('click', async () => {
    if (busy || mode !== 'confirmed') return;
    const label = `출고 상자 ${shipment.dispatchNumber || shipment.boxId}`;
    const countCanceled = items.filter(item => item.canceled).length;
    if (!window.confirm(`${label} · ${shipment.recipient}\n송장 ${shipment.tracking.number}\n\n취소 ${countCanceled}건은 그대로 두고 나머지 ${items.length - countCanceled}건을 출고 완료합니다.\n실제로 출고한 상자가 맞나요?`)) return;
    setBusy(true); message('');
    try {
      await api(`/api/dispatch-completion/${shipment.boxId}/partial-cancellation`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reviewKey: key, confirmed: true }),
      });
    } catch (error) { message(error.message, true); return; }
    finally { setBusy(false); }
    await loadBoard({ notice: `${label} 출고 완료 · 취소 ${countCanceled}건 유지` });
  });
  content.append(list, button);
  cell.append(content);
}
function renderGroup(group, open, view = 'confirmed') {
  const registered = view === 'registered', preview = view === 'new';
  const canEnterStock = registered && group.boxCount > 0 && group.readyStock !== undefined;
  const canEnterProduction = registered && group.additionalProduction !== undefined;
  const card = registered ? registeredCardState(group) : { quantity: group.count, unit: preview ? '개' : '묶음' };
  const { hasReadyStock, hasAdditionalProduction, showPackingQuantity, awaiting, mixedFinished, completedDispatch } = card;
  const complete = registered ? completedDispatch : invoiceState(group.invoiceState) === 'complete' && !group.unprepared && !group.needsAttention;
  const allCanceled = registered && !hasAdditionalProduction && group.canceledBoxCount > 0 && group.canceledBoxCount === registeredTotal(group);
  const details = element('details', undefined, 'shipment-card'); details.dataset.key = group.key;
  details.dataset.invoiceState = invoiceState(group.invoiceState); details.open = open;
  details.classList.toggle('is-complete', complete); details.classList.toggle('is-unprepared', Boolean(group.unprepared));
  const partial = registered && group.shipments.some(shipment => shipment.partialCancellation);
  details.classList.toggle('is-attention', Boolean(group.needsAttention || partial && !group.boxCount));
  details.classList.toggle('is-canceled', allCanceled);
  details.classList.toggle('is-awaiting-confirmation', awaiting);
  const summary = element('summary'), name = element('div', undefined, 'shipment-name');
  const title = element('h2'), titleText = group.name || '상품명 미정리';
  title.append(allCanceled ? element('s', titleText) : titleText);
  name.append(title);
  if (!registered || (group.components?.length ?? 1) === 1) {
    const barcode = group.skuBarcode ? `바코드 ${group.skuBarcode}` : '바코드 없음';
    const exchangeLabel = group.directExchange ? ' · 직접 교환' : group.shipmentType === 'exchange' ? ' · 맞교환' : '';
    name.append(element('small', barcode + exchangeLabel, 'sku-barcode'));
  } else if (group.directExchange) {
    name.append(element('small', '직접 교환 포함', 'sku-barcode'));
  }
  const status = registered ? '' : group.needsAttention ? (view === 'confirmed' ? '출고 정보 확인이 필요합니다.' : '상품명 확인이 필요합니다. 상세 목록의 사유를 확인하세요.') : group.unprepared ? '상품명 정리가 필요합니다.'
    : complete ? '몰 송장 등록 확인 완료' : invoiceState(group.invoiceState) === 'pending' ? '송장 등록 확인 필요' : '';
  if (status) name.append(element('span', status, 'item-status'));
  const dispatchLabels = registered && !completedDispatch ? dispatchStatusLabels({ ...group,
    additionalProduction: 0, awaitingConfirmationBoxCount: awaiting ? 0 : group.awaitingConfirmationBoxCount,
  }, group.shipments) : [];
  if (completedDispatch && group.shipments.every(shipment => shipment.dispatchDate && shipment.dispatchDate < selectedDate)) {
    dispatchLabels.push('이전 날짜 등록 · 당일 확인');
  }
  if (partial) dispatchLabels.push('합배송 일부 취소 · 출고 확인 필요');
  if (mixedFinished) dispatchLabels.push(`취소 ${count(group.canceledBoxCount)}상자`);
  if (dispatchLabels.length) name.append(element('span', dispatchLabels.join(' · '), 'item-status'));
  if (showPackingQuantity) {
    const stockCounts = element('dl', undefined, 'stock-counts');
    const metrics = [['전체 출고 개수', group.boxCount]];
    if (hasReadyStock) metrics.push(['기존 재고', group.readyStock]);
    if (hasAdditionalProduction) metrics.push(['추가 생산', group.additionalProduction]);
    for (const [label, value] of metrics) {
      const metric = element('div');
      metric.append(element('dt', label), element('dd', count(value)));
      stockCounts.append(metric);
    }
    name.append(stockCounts);
  } else if (canEnterStock) {
    name.append(element('small', '재고 입력', 'stock-entry-hint'));
  }
  const quantity = element('div', undefined, 'bundle-number');
  quantity.append(element('strong', count(card.quantity)), element('span', card.unit));
  const arrow = element('span', undefined, 'expand-arrow'); arrow.setAttribute('aria-hidden', 'true');
  summary.append(name, quantity, arrow); details.append(summary);
  const container = element('div', undefined, 'shipment-details'), table = element('table', undefined, 'shipment-table');
  table.setAttribute('aria-label', `${group.name || '미정리 항목'} 상세 출고 목록`);
  const header = table.createTHead().insertRow();
  table.classList.toggle('has-dispatch-details', registered);
  const headings = ['수취인', '전화번호', '동네', '판매채널'];
  if (preview) headings.push('수량');
  for (const label of headings) {
    const th = element('th', label); th.scope = 'col'; header.append(th);
  }
  if (registered) {
    const th = element('th', '송장 · 상태', 'dispatch-detail'); th.scope = 'col'; header.append(th);
  }
  const body = table.createTBody();
  for (const shipment of group.shipments) {
    const row = body.insertRow();
    const canceled = registered && shipment.dispatchState === 'canceled', hold = registered && shipment.dispatchState === 'hold';
    const carriedOver = registered && shipment.carriedOver;
    row.classList.toggle('is-completed', registered && Boolean(shipment.completedAt) && !shipment.invoiceUnpacked);
    row.classList.toggle('is-awaiting-confirmation', registered && Boolean(shipment.awaitingConfirmation));
    const data = [shipment.recipient || '미등록', shipment.phone || '미등록', shipment.neighborhood || '지역 정보 없음',
      shipment.channels?.join(' · ') || '—'];
    for (const value of data) row.insertCell().append(canceled ? element('s', value) : value);
    const recipient = row.cells[0];
    if (carriedOver) recipient.append(element('small', '미출고분', 'dispatch-badge carryover-badge'));
    if (registered && shipment.dispatchNumber) {
      const packingPlanNumber = shipment.packingDisplayNumber ? ' · 포장계획 ' + shipment.packingDisplayNumber : '';
      recipient.append(element('small', '출고 상자 ' + shipment.dispatchNumber + packingPlanNumber, 'dispatch-meta'));
    }
    if (registered) {
      const location = [data[2], data[3]].join(' · ');
      const contactDetails = element('small', undefined, 'dispatch-location');
      contactDetails.append(canceled ? element('s', location) : location);
      recipient.append(contactDetails);
    }
    if (registered && shipment.dispatchDate && shipment.dispatchDate !== selectedDate) {
      recipient.append(element('small', `최초 등록 ${shipment.dispatchDate}`, 'dispatch-meta'));
    }
    if (registered) {
      const detail = row.insertCell(); detail.className = 'dispatch-detail';
      if (shipment.invoiceUnpacked) detail.append(element('small', '송장 입력 · 미포장', 'dispatch-badge'));
      renderDispatchTracking(detail, shipment, !canceled && !hold);
      if (canceled || hold) {
        row.classList.add(canceled ? 'is-canceled' : 'is-hold');
        if (shipment.partialCancellation) {
          detail.append(element('small', '합배송 일부 취소', 'dispatch-status'));
          renderPartialCancellation(body, shipment);
        } else {
          detail.append(element('small', canceled ? shipment.dispatchReason || '취소 완료' : '보류', 'dispatch-status'));
          if (hold && shipment.dispatchReason) detail.append(element('small', shipment.dispatchReason, 'dispatch-meta'));
          if (hold && !shipment.tracking?.number && shipment.dispatchReason?.startsWith('쿠팡 수집 · ')) {
            detail.append(element('small', shipment.canRevertDispatch ? '되돌린 뒤 주문 관리에서 다시 포장하세요.' : 'WING 확인 후 주문 관리에서 다시 수집하세요.', 'dispatch-meta'));
          }
        }
      }
      if (shipment.canRevertDispatch) {
        const button = element('button', '출고 되돌리기', 'dispatch-revert');
        button.type = 'button'; button.disabled = busy;
        button.setAttribute('aria-label', '출고 등록 되돌리기');
        button.addEventListener('click', () => revertDispatch(shipment));
        detail.append(button);
      }
    }
    if (preview) {
      row.insertCell().textContent = count(shipment.quantity);
      if (shipment.note) row.cells[0].append(element('small', shipment.note, 'review-reason'));
    }
  }
  if (canEnterStock || canEnterProduction) {
    const editors = element('div', undefined, 'packing-quantity-editors');
    if (canEnterStock) editors.append(renderPackingEditor(group, readyStockEditor));
    if (canEnterProduction) editors.append(renderPackingEditor(group, productionEditor));
    container.append(editors);
  }
  if (group.shipments.length) container.append(table);
  details.append(container); return details;
}
function renderBoard(data) {
  const sameScope = boardData?.date === data.date && boardData?.selectedBatchId === data.selectedBatchId
    && boardData?.selectedRegisteredAt === data.selectedRegisteredAt;
  const open = sameScope ? new Set([...$('shipment-groups').querySelectorAll('details[open]')].map(node => node.dataset.key)) : new Set();
  const openRegistered = sameScope ? new Set([...$('registered-groups').querySelectorAll('details[open]')].map(node => node.dataset.key)) : new Set();
  const registered = data.fulfillment ?? data.registered, totalRegistered = registeredTotal(registered);
  const additionalProduction = registered?.additionalProduction || 0;
  const registeredGroups = registered?.awaitingConfirmationGroups?.length ? registeredDisplayGroups(registered) : registered?.groups || [];
  const awaitingConfirmation = registered?.awaitingConfirmationBoxCount || 0;
  const waitingForConfirmation = awaitingConfirmation > 0;
  const packingLabel = data.date === workDate() ? '포장 대상' : '출고 대상';
  boardData = data; selectedBatchId = data.selectedBatchId; selectedRegisteredAt = data.selectedRegisteredAt ?? null;
  $('quantity-label').textContent = totalRegistered || waitingForConfirmation ? (data.groups.length ? '출고 대상' : `${packingLabel} 상자`) : '출고 묶음';
  $('attention-label').textContent = '미정리 묶음';
  $('board-footnote').textContent = data.groups.length ? '기존 엑셀의 출고 묶음은 원본 주문 행 단위입니다.' : '';
  const [year, month, day] = data.date.split('-');
  $('board-date').textContent = `${year}.${month}.${day} · ${allJobsSelected() ? '모든 작업' : '선택한 작업'}`;
  $('board-title').textContent = `${Number(month)}월 ${Number(day)}일 출고 목록`;
  $('bundle-count').textContent = count(data.summary.bundleCount);
  $('group-count').textContent = count(data.summary.groupCount);
  $('unprepared-count').textContent = count(data.summary.unpreparedCount);
  if (!data.groups.length && registered?.invoiceUnpackedBoxCount) {
    $('invoice-status').textContent = '송장 입력 · 미포장';
    $('invoice-description').textContent = '';
  } else if (!data.groups.length && registeredGroups.some(group => group.shipments.some(row => row.partialCancellation))) {
    $('invoice-status').textContent = '합배송 일부 취소 · 출고 확인 필요';
    $('invoice-description').textContent = '';
  } else if (!data.groups.length && registered?.completedBoxCount) {
    $('invoice-status').textContent = registered.completedBoxCount === totalRegistered && !waitingForConfirmation
      ? '모든 상자 출고 완료' : '일부 상자 출고 완료';
    $('invoice-description').textContent = '';
  } else if (!data.groups.length && waitingForConfirmation) {
    $('invoice-status').textContent = '판매채널 등록 확인 대기';
    $('invoice-description').textContent = '';
  } else if (!data.groups.length && registered?.boxes?.some(box => box.dispatchState === 'ready' && !box.completedAt && box.tracking?.number)) {
    $('invoice-status').textContent = '송장 연결';
    $('invoice-description').textContent = '';
  } else {
    const state = invoiceState(data.invoiceState);
    $('invoice-status').textContent = state === 'complete' ? '몰 송장 등록 확인 완료' : state === 'pending' ? '송장 등록 확인 필요' : '송장 정보 연결 전';
    $('invoice-description').textContent = state === 'unavailable' ? '송장 처리 화면에서 파일을 연결하고 등록 상태를 확인하세요.'
      : '몰 등록이 모두 확인된 기존 엑셀 항목은 회색입니다.';
  }
  const notices = document.createDocumentFragment();
  if (data.summary.duplicateCount) notices.append(element('li', `같은 출고번호로 다시 올린 ${count(data.summary.duplicateCount)}행은 중복 집계에서 제외했습니다.`));
  for (const issue of data.issues || []) notices.append(element('li', issue.message));
  $('notice-list').replaceChildren(notices); $('board-notices').hidden = !data.summary.duplicateCount && !(data.issues || []).length;
  const groups = document.createDocumentFragment();
  for (const group of data.groups) groups.append(renderGroup(group, open.has(group.key)));
  $('shipment-groups').replaceChildren(groups);
  $('registered-section').hidden = !totalRegistered && !waitingForConfirmation && !additionalProduction;
  $('logen-export-button').hidden = !canDownloadLogen();
  const dispatchLabels = dispatchStatusLabels(registered, registered?.boxes);
  $('registered-count').textContent = dispatchLabels.length
    ? [`전체 ${count(totalRegistered + awaitingConfirmation)}상자`, `${packingLabel} ${count(registered.boxCount)}상자`, ...dispatchLabels].join(' · ')
    : `상자 ${count(totalRegistered)}개`;
  $('registered-groups').replaceChildren(...registeredGroups.map(group => renderGroup(group, openRegistered.has(group.key), 'registered')));
  $('board-empty').hidden = Boolean(data.groups.length || totalRegistered || additionalProduction || waitingForConfirmation);
  $('empty-title').textContent = data.batches.length ? '표시할 출고 묶음이 없습니다.' : '이 날짜에 저장된 작업이 없습니다.';
  $('empty-description').textContent = data.batches.length ? '선택한 작업의 남아 있는 주문을 확인하세요.' : '달력에서 작업이 있는 날짜를 선택하세요.';
  $('updated-at').textContent = `${new Date().toLocaleTimeString('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hour12: false })} 조회`;
  renderJobs(data);
}
function renderPreview(data) {
  const open = new Set([...$('shipment-groups').querySelectorAll('details[open]')].map(node => node.dataset.key));
  $('board-date').textContent = '네이버 스마트스토어 · 조회 전용';
  $('board-title').textContent = '신규 주문현황';
  $('quantity-label').textContent = '잔여 주문 수량'; $('attention-label').textContent = '확인 필요 수량';
  $('bundle-count').textContent = data ? count(data.summary.quantity) : '—';
  $('group-count').textContent = data ? count(data.summary.groupCount) : '—';
  $('unprepared-count').textContent = data ? count(data.summary.attentionQuantity) : '—';
  $('invoice-status').textContent = '발주 미확인 · 포장 준비용';
  $('invoice-description').textContent = '조회해도 발주확인이나 주문 상태 변경은 하지 않습니다.';
  $('preview-range').textContent = data
    ? `조회 기간: ${formatTime(data.from)} ~ ${formatTime(data.to)} (결제 시각 · 한국 시간) · 주문 ${count(data.summary.orderCount)}건 / 상품주문 ${count(data.summary.rowCount)}행`
    : '조회 범위: 결제 시각 기준 최근 7일. 갱신 버튼을 눌러 현재 발주 미확인 주문을 조회하세요.';
  $('updated-at').textContent = data ? `마지막 성공: ${formatTime(data.updatedAt)}` : '아직 조회하지 않음';
  $('board-notices').hidden = true;
  $('registered-section').hidden = true;
  const groups = document.createDocumentFragment();
  for (const group of data?.groups || []) groups.append(renderGroup(group, open.has(group.key), 'new'));
  $('shipment-groups').replaceChildren(groups);
  $('board-empty').hidden = Boolean(data?.groups.length);
  $('empty-title').textContent = data ? '조회 기간에 발주 미확인 주문이 없습니다.' : '포장을 준비할 신규 주문을 확인하세요.';
  $('empty-description').textContent = data ? '새 주문은 갱신 버튼을 눌러 확인할 수 있습니다.' : '갱신하면 상품명 정리까지 진행합니다. 주문 상태는 바뀌지 않습니다.';
  $('board-footnote').textContent = '부분 취소를 반영한 상품주문별 잔여 수량입니다. 조회 결과는 저장하지 않아 화면을 다시 열면 재조회가 필요합니다.';
}
function selectMode(next) {
  if (busy || mode === next) return;
  mode = next;
  document.body.classList.toggle('is-new', mode !== 'confirmed');
  $('confirmed-mode').setAttribute('aria-pressed', String(mode === 'confirmed'));
  $('new-mode').setAttribute('aria-pressed', String(mode === 'new'));
  $('preview-range').hidden = mode !== 'new';
  const previous = messages[mode];
  message(previous.text, previous.error);
  if (mode === 'new') renderPreview(previewData);
  else if (boardData) renderBoard(boardData);
  else {
    $('shipment-groups').replaceChildren(); $('board-notices').hidden = true;
    $('board-date').textContent = selectedDate; $('board-title').textContent = '출고 목록';
    $('quantity-label').textContent = '출고 묶음'; $('attention-label').textContent = '미정리 묶음';
    for (const id of ['bundle-count', 'group-count', 'unprepared-count']) $(id).textContent = '—';
    $('invoice-status').textContent = '송장 정보 연결 전';
    $('invoice-description').textContent = '';
    $('updated-at').textContent = '조회 중'; $('board-empty').hidden = true;
    $('board-footnote').textContent = '수량은 원본 주문 행 기준이며 실제 합포장 확정 상자 수는 아닙니다. 한 행에 여러 제품이 포함될 수 있습니다.';
    loadBoard({ reloadCalendar: true });
  }
  setBusy(busy);
}
async function refreshPreview() {
  if (busy) return;
  setBusy(true); message('조회·상품명 정리 중…');
  try {
    const data = await api('/api/shipping/preview', { method: 'POST' });
    renderPreview(data); previewData = data; message('');
  } catch (error) {
    message(`${error.name === 'TimeoutError' ? '조회·상품명 정리가 지연되고 있습니다.' : error.message}${previewData ? ' 갱신하지 못해 마지막 성공 결과를 표시하고 있습니다.' : ' 조회를 완료하지 못했습니다. 다시 갱신해 주세요.'}`, true);
  } finally { setBusy(false); }
}
async function downloadLogenWorkbook() {
  if (busy || mode !== 'confirmed' || !canDownloadLogen()) return;
  const { date, selectedRegisteredAt: registeredAt } = boardData;
  const button = $('logen-export-button'), label = button.textContent;
  setBusy(true); message('');
  button.textContent = '엑셀 준비 중…';
  try {
    const query = new URLSearchParams({ date });
    if (registeredAt) query.set('registeredAt', registeredAt);
    const response = await fetch(`/api/shipping/logen-export?${query}`, { cache: 'no-store', signal: AbortSignal.timeout(30000) });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw shippingApiError(error, '로젠 업로드 엑셀을 만들지 못했습니다.');
    }
    const disposition = response.headers.get('content-disposition') || '';
    const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    const jobSuffix = registeredAt ? `_${jobTime(registeredAt, false, { second: '2-digit' }).replaceAll(':', '')}-${registeredAt.slice(20, 23)}` : '';
    const filename = encoded ? decodeURIComponent(encoded[1]) : `로젠_업로드_${date}${jobSuffix}.xlsx`;
    const link = element('a'), url = URL.createObjectURL(await response.blob());
    link.href = url; link.download = filename;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    message(error.name === 'TimeoutError' ? '엑셀을 준비하는 데 시간이 걸립니다. 다시 시도해 주세요.' : error.message, true);
  } finally { button.textContent = label; setBusy(false); }
}
// 판매처는 서버에서 조회한다. 경고가 바뀌어도 열어둔 상품과 입력 중인 재고는 건드리지 않는다.
let cancellationVersion = null, readingAlerts = false;
function renderCancellationAlerts({ alerts, failedChannels }) {
  const content = document.createDocumentFragment();
  if (alerts.length) {
    const boxes = new Set(alerts.map(alert => alert.boxId));
    content.append(element('strong', `오늘·이월 미출고 주문 확인 필요 · ${count(boxes.size)}상자`));
    const list = element('ul');
    for (const alert of alerts) {
      const row = element('li');
      const channel = { naver: '네이버', coupang: '쿠팡' }[alert.provider] || alert.provider;
      const order = element('a', '주문 확인');
      order.href = '/order-intake.html?' + new URLSearchParams({ orderNumber: alert.orderNumber });
      order.target = '_blank'; order.rel = 'noopener';
      order.setAttribute('aria-label', `${alert.recipient} ${alert.dispatchNumber} 주문 확인`);
      row.append(element('b', alert.recipient), element('span', `${alert.dispatchNumber} · ${channel}`),
        element('span', alert.reason), order);
      list.append(row);
    }
    content.append(list, element('p', '출고에서 자동 제외되지 않습니다. 인계 전 주문과 상자, 출력한 송장을 대조하세요.'));
  }
  if (failedChannels.length) {
    content.append(element('p', `${failedChannels.join('·')} 취소 조회 실패 · 인계 전 판매처에서 직접 확인하세요.`));
  }
  $('cancellation-alerts').replaceChildren(content);
}
async function refreshCancellationAlerts() {
  if (document.hidden || readingAlerts) return;
  readingAlerts = true;
  try {
    const status = await api('/api/shipping/cancellation-status');
    if (status.version !== cancellationVersion) {
      renderCancellationAlerts(status);
      cancellationVersion = status.version;
    }
    $('cancellation-alert-error').hidden = true;
    $('cancellation-warning').hidden = !status.alerts.length && !status.failedChannels.length;
  } catch {
    $('cancellation-alert-error').hidden = false;
    $('cancellation-warning').hidden = false;
  } finally { readingAlerts = false; }
}
async function revertDispatch(shipment) {
  if (busy || mode !== 'confirmed') return;
  const target = [shipment.recipient, shipment.dispatchNumber].filter(Boolean).join(' · ');
  if (!window.confirm(`${target} 상자를 출고 등록 전으로 되돌릴까요?\n이미 받은 로젠 엑셀이 있으면 되돌린 뒤 새로 받으세요.`)) return;
  setBusy(true); message('');
  let result;
  try {
    result = await api('/api/order-intake/dispatch/revert', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ boxId: shipment.boxId }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    message(error.name === 'TimeoutError' ? '되돌리기 결과를 확인하려면 새로고침해 주세요.' : error.message, true);
  } finally { setBusy(false); }
  if (!result) return;
  if (selectedRegisteredAt !== null && registeredTotal(boardData.registered) === 1) selectedRegisteredAt = null;
  const label = result.dispatchNumber ? `출고 상자 ${result.dispatchNumber}` : '선택한 출고 상자';
  await loadBoard({ reloadCalendar: true,
    notice: `${label}의 상품 ${count(result.restoredQuantity)}개를 주문 수집 및 관리로 돌려보냈습니다.` });
}
async function loadAuxiliary(data) {
  auxiliaryBoxes = new Map();
  const boxes = (data.fulfillment ?? data.registered)?.boxes || [];
  if (!boxes.some(box => !box.completedAt && box.tracking?.number && box.items?.some(item => ['naver', 'coupang'].includes(item.provider)))) return;
  try {
    const { accounts } = await api('/api/sales-channels');
    if (!accounts.some(account => ['naver', 'coupang'].includes(account.provider))) return;
    const result = await api('/api/channel-auxiliary?date=' + encodeURIComponent(data.date));
    auxiliaryBoxes = new Map(result.boxes.map(box => [box.boxId, box]));
  } catch {
    data.issues = [...(data.issues || []), { message: '분리배송 상자 목록을 가져오지 못했습니다. 새로고침해 주세요.' }];
  }
}
async function confirmAuxiliary(shipment, auxiliary, feedback) {
  if (busy || mode !== 'confirmed' || auxiliaryBoxes.get(shipment.boxId) !== auxiliary) return;
  const label = [shipment.recipient, '출고 상자 ' + (shipment.dispatchNumber || shipment.boxId), '송장 ' + auxiliary.trackingNumber].join(' · ');
  const question = auxiliary.manualSplit
    ? '쿠팡 WING에 직접 송장을 등록하고 이 분리 상자를 택배기사님께 실제로 인계했나요?'
    : '이 보조 상자를 택배기사님께 실제로 인계했나요?';
  if (!window.confirm(label + '\n\n' + question + '\n확인하면 이 상자만 출고 완료로 기록합니다.')) return;
  setBusy(true); message(''); feedback.textContent = '인계 확인 중…';
  try {
    await api('/api/channel-auxiliary/' + auxiliary.boxId, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: auxiliary.version, confirmed: true }),
    });
  } catch (error) {
    feedback.textContent = error.name === 'TimeoutError' ? '인계 결과를 확인하려면 새로고침해 주세요.' : error.message;
    return;
  } finally { setBusy(false); }
  auxiliaryBoxes.delete(shipment.boxId);
  await loadBoard({ reloadCalendar: true, notice: label + (auxiliary.manualSplit ? ' · 분리 상자 출고 완료' : ' · 보조 상자 출고 완료') });
}
async function confirmDispatchRegistration(shipment, hasSalesChannel, feedback) {
  if (busy || mode !== 'confirmed') return;
  const boxLabel = `출고 상자 ${shipment.dispatchNumber || shipment.boxId}`;
  const addressReview = shipment.canConfirmAddress ? shipment.tracking.addressReview : null;
  const trackingNumber = addressReview?.number || shipment.tracking.number;
  if (!shipment.canCheckLogen && (shipment.canComplete || addressReview)) {
    const prompt = addressReview
      ? `${boxLabel} · ${trackingNumber}\n주문 배송지: ${addressReview.dispatchAddress}\n로젠 배송지: ${addressReview.courierAddress}\n\n같은 배송지이고 이 송장을 쿠팡에 등록해 실제로 출고했나요?`
      : hasSalesChannel
      ? `${boxLabel}의 송장 ${trackingNumber}가 판매채널에 등록됐고 실제로 출고됐나요?`
      : `${boxLabel}의 송장 ${trackingNumber}와 실제 출고를 확인했나요?`;
    if (!window.confirm(prompt)) return;
  }
  setBusy(true); message('');
  feedback.textContent = shipment.canCheckLogen ? '로젠 배송조회 중…' : '확인 중…';
  let notice = hasSalesChannel ? '판매채널 송장 등록 완료' : '출고 완료';
  try {
    if (shipment.canCheckNaver) {
      const result = await api(`/api/dispatch-completion/${shipment.boxId}/naver-check`, { method: 'POST' });
      if (result.dispatchState) notice = result.reason;
      else if (!result.completed) {
        feedback.textContent = result.reason || '네이버의 송장 등록 상태를 확인해 주세요.';
        return;
      }
    } else {
      const result = await api('/api/dispatch-completion', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ boxIds: [shipment.boxId], completed: true, addressReviewKey: addressReview?.key,
          confirmedLogen: shipment.canConfirmLogen ? { [shipment.boxId]: trackingNumber } : undefined }),
      });
      if (shipment.canCheckLogen && result.boxes[0].reason) notice += ' · ' + result.boxes[0].reason;
    }
  } catch (error) {
    const reason = error.name === 'TimeoutError' ? '응답이 늦어지고 있습니다. 새로고침해 결과를 확인해 주세요.' : error.message;
    if (shipment.canCheckCoupang) {
      setBusy(false);
      await loadBoard({ notice: reason });
    } else feedback.textContent = reason;
    return;
  } finally { setBusy(false); }
  feedback.textContent = '';
  await loadBoard({ notice: `${boxLabel} ${notice}` });
}
async function savePackingQuantity(group, editor, quantity, feedback) {
  if (busy || mode !== 'confirmed' || !allJobsSelected() || boardData?.date !== selectedDate) return;
  setBusy(true); feedback.hidden = true;
  let saved = false;
  try {
    await api(`/api/shipping/${editor.path}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: selectedDate, groupKey: group.key, quantity }),
    });
    saved = true;
  } catch (error) {
    feedback.textContent = error.message; feedback.hidden = false;
  } finally { setBusy(false); }
  if (saved) await loadBoard({ notice: quantity === null ? `${editor.label} 입력을 지웠습니다.` : `${editor.label} 수량을 저장했습니다.` });
}
async function loadBoard({ reloadCalendar = false, notice = '' } = {}) {
  if (busy) return;
  setBusy(true); message('');
  try {
    const query = new URLSearchParams({ date: selectedDate });
    if (selectedBatchId !== null) query.set('batchId', selectedBatchId);
    if (selectedRegisteredAt !== null) query.set('registeredAt', selectedRegisteredAt);
    const request = api(`/api/shipping/board?${query}`);
    const data = await request;
    await loadAuxiliary(data);
    renderBoard(data); renderCalendar(); message(notice);
    if (reloadCalendar) void loadCalendar(calendarMonth);
  } catch (error) {
    if (boardData) {
      selectedDate = boardData.date; selectedBatchId = boardData.selectedBatchId;
      selectedRegisteredAt = boardData.selectedRegisteredAt ?? null; renderCalendar();
    } else $('updated-at').textContent = '조회하지 못함';
    message([notice, `${error.name === 'TimeoutError' ? '서버 응답이 늦어지고 있습니다.' : error.message}${boardData ? ' 마지막 조회 결과를 표시하고 있습니다.' : ' 서버 연결을 확인하고 새로고침해 주세요.'}`].filter(Boolean).join(' '), true);
  } finally { setBusy(false); }
}
function selectDay(date) { selectedDate = date; selectedBatchId = null; selectedRegisteredAt = null; renderCalendar(); loadBoard(); }
function selectJob({ batchId = null, registeredAt = null } = {}) {
  if (busy) return;
  selectedBatchId = batchId; selectedRegisteredAt = registeredAt; loadBoard();
}
async function loadCalendar(month) {
  const version = ++calendarRequestVersion;
  const request = calendarRequests.get(month) || api(`/api/shipping/dates?month=${month}`);
  calendarRequests.set(month, request);
  try {
    const data = await request;
    if (version !== calendarRequestVersion || month !== calendarMonth) return;
    calendarData = data; renderCalendar();
    if (messages.confirmed.text.startsWith('달력 갱신 실패')) {
      messages.confirmed = { text: '', error: false };
      if (mode === 'confirmed') message('');
    }
  } catch {
    if (version !== calendarRequestVersion || month !== calendarMonth) return;
    const text = '달력 갱신 실패. 새로고침해 주세요.';
    messages.confirmed = { text, error: true };
    if (mode === 'confirmed') message(text, true);
  } finally {
    if (calendarRequests.get(month) === request) calendarRequests.delete(month);
  }
}
async function changeMonth(direction) {
  if (busy) return;
  const [year, month] = calendarMonth.split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1 + direction, 1)).toISOString().slice(0, 7);
  if (next.startsWith('0000') || next.length !== 7) return;
  calendarMonth = next; calendarData = { days: [] }; renderCalendar();
  await loadCalendar(next);
}
$('previous-month').addEventListener('click', () => changeMonth(-1));
$('next-month').addEventListener('click', () => changeMonth(1));
$('today-button').addEventListener('click', () => {
  if (busy) return;
  selectedDate = workDate(); calendarMonth = selectedDate.slice(0, 7); selectedBatchId = null; selectedRegisteredAt = null;
  loadBoard({ reloadCalendar: true });
});
$('confirmed-mode').addEventListener('click', () => selectMode('confirmed'));
$('new-mode').addEventListener('click', () => selectMode('new'));
$('logen-export-button').addEventListener('click', downloadLogenWorkbook);
$('refresh-button').addEventListener('click', () => {
  if (mode === 'new') return refreshPreview();
  void refreshCancellationAlerts();
  return loadBoard({ reloadCalendar: true });
});
$('fullscreen-button').addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch { message('전체 화면을 열지 못했습니다. 브라우저의 F11 키도 사용할 수 있습니다.', true); }
});
document.addEventListener('fullscreenchange', () => { $('fullscreen-button').textContent = document.fullscreenElement ? '전체 화면 종료' : '전체 화면'; });
const requestedDate = new URLSearchParams(window.location.search).get('date');
const requestedTime = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate || '') && !requestedDate.startsWith('0000') ? Date.parse(requestedDate + 'T00:00:00Z') : NaN;
if (Number.isFinite(requestedTime) && new Date(requestedTime).toISOString().slice(0, 10) === requestedDate) {
  selectedDate = requestedDate;
  calendarMonth = selectedDate.slice(0, 7);
}
renderCalendar();
loadBoard({ reloadCalendar: true });
void refreshCancellationAlerts();
document.addEventListener('visibilitychange', refreshCancellationAlerts);
window.setInterval(refreshCancellationAlerts, 30_000);
