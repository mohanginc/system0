'use strict';
const $ = id => document.getElementById(id);
const count = value => Number(value || 0).toLocaleString('ko-KR');
const formatTime = value => value ? new Date(value).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '—';
const workDate = (value = Date.now()) => new Date(new Date(value).getTime() + 9 * 3600000).toISOString().slice(0, 10);
let current = null, runs = [], busy = false, checkingRegistration = false;
let failedRegistrationRunId = null;
let unpackedBoxWrites = 0, unpackedBoxRequest = 0;
let dayBatches = [], previewOrders = [], previewReady = false, selectedSourceDate = workDate();
let showRecentHistory = false;
let salesAccounts = [], dispatchGroup = null, integratedNaver = false;
let openInvoices = null;
const naverAccessDenied = () => integratedNaver && !salesAccounts.some(account => account.provider === 'naver');
const separateNaverCheck = data => !integratedNaver && (data.items.length > 0
  || data.outsideOrders?.some(order => !['naver_not_applicable', 'exchange'].includes(order.state)));
const channelStates = {
  unchecked: '등록 미조회', unregistered: '미등록', registered: '등록 확인 완료', mismatch: '송장 불일치', hold: '보류',
  cancelled: '취소', returned: '반품', unknown: '확인 필요', pending: '등록 결과 확인 중', failed: '실패',
};
const submissionStates = { registered: '신규 등록 확인', existing: '기등록', pending: '미확정', failed: '실패', excluded: '전송 제외' };
let dateCheckAvailable = false;
const selectedBatches = new Map();
const itemChanges = new Map(), issueChanges = new Map(), trackingChanges = new Map();
const heldAddressReviews = new Set();
const registrationLabels = { unchecked: '등록 미조회', pending: '미등록', complete: '네이버 등록 확인 완료', conflict: '송장 불일치', failed: '네이버 조회 실패' };
const outsideLabels = { external_registered: '네이버 등록 확인 완료', pending: '발송대기 · 파일 누락 가능성', canceled: '취소 확인', returned: '반품 확인', attention: '일부 등록·상태 확인 필요', unknown: '등록 여부 미확인', naver_not_applicable: '네이버 조회 대상 아님', exchange: '맞교환 · 별도 출고' };
const salesChannelLabels = new Map([['naver', '네이버'], ['coupang', '쿠팡'], ['manual', '수동 주문'], ['kakao', '카카오']]);

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function message(text, error = false) {
  $('message').textContent = text; $('message').hidden = !text; $('message').classList.toggle('error', error);
  $('review-error').textContent = error && isDirty() ? text : '';
}
function isDirty() { return itemChanges.size > 0 || issueChanges.size > 0 || trackingChanges.size > 0; }
function draftItem(item) { return { ...item, ...itemChanges.get(String(item.id)) }; }
function draftIssue(issue) { return { ...issue, ...issueChanges.get(issue.key) }; }
function hasAddressConfirmation(issue) { return issue.addressConfirmable || issue.addressConfirmed; }
function issueChecked(issue) { return Boolean(hasAddressConfirmation(issue) ? issue.addressConfirmed : issue.resolved); }
function readOnlyOrder(order) { return Boolean(order.latestStatus?.readonly || ['canceled', 'returned'].includes(order.state)); }
function scopeUnavailable() { return current && (current.scopeRequired || !Array.isArray(current.orders)); }
function blockingKeys(item) { return item.blockingIssueKeys || (item.issues || []).filter(key => current.issues.some(issue => issue.key === key && issue.blocking)); }
function canExportRegistration() {
  return Boolean(current?.fileActions?.create && current.fileActions.pendingCount > 0 && failedRegistrationRunId !== current.run.id);
}
// 합배송 행은 함께 선택하고, 분리배송으로 반복되는 상품주문은 한 번만 내보낸다.
const omittedExports = new Set();
const exportChecks = new Map();
function unitKey(unit) {
  return unit.invoiceItemId != null ? 'item:' + unit.invoiceItemId : 'channel:' + unit.id;
}
function excelKey(item) {
  return dispatchGroup ? 'item:' + item.id : item.productOrderId;
}
function excelEligible(item) {
  const unit = dispatchGroup?.units.find(unit => unit.invoiceItemId === item.id);
  return item.canExport && (!unit || unit.state === 'unregistered');
}
function dispatchEligible(unit) {
  return unit.eligible && salesAccounts.some(account => account.id === unit.accountId && account.canDispatch);
}
const selectableUnit = unit => unit.excelEligible || dispatchEligible(unit);
function channelFileTargets() {
  return salesAccounts.filter(a => dispatchGroup?.units.some(u => u.accountId === a.id && u.excelEligible != null));
}
function selectedFileUnits(accountId) {
  if (failedRegistrationRunId === current.run.id) return [];
  const visible = new Set([...exportChecks.values()].flat());
  return dispatchGroup.units.filter(u => u.accountId === accountId && u.excelEligible &&
    visible.has(unitKey(u)) && !omittedExports.has(unitKey(u)));
}
function dispatchScope(accountId) {
  if (failedRegistrationRunId === current.run.id) return { included: [], hidden: [] };
  const visible = new Set([...exportChecks.values()].flat());
  const selected = dispatchGroup.units.filter(u => dispatchEligible(u) && (accountId === undefined || u.accountId === accountId)
    && !omittedExports.has(unitKey(u)));
  return { included: selected.filter(unit => visible.has(unitKey(unit))), hidden: selected.filter(unit => !visible.has(unitKey(unit))) };
}
function pendingSubmissions() {
  const latest = dispatchGroup.lastSubmission;
  const all = [...(dispatchGroup.pendingSubmissions || [])];
  if (latest?.results.some(entry => entry.state === 'pending') && !all.some(entry => entry.id === latest.id)) all.push(latest);
  return all;
}
function updateDispatchActions(active) {
  $('export-select-all').setAttribute('aria-label', active ? '표시된 등록 대상 전체 선택' : '표시된 등록용 엑셀 대상 전체 선택');
  $('dispatch-hidden-selection').hidden = $('channel-result').hidden = true;
  if (!active) return;
  const { hidden } = dispatchScope();
  const results = dispatchGroup.lastSubmission?.results || [];
  const pending = pendingSubmissions();
  const locked = busy || isDirty() || failedRegistrationRunId === current.run.id;
  $('dispatch-hidden-selection').hidden = !hidden.length;
  $('dispatch-visibility').textContent = '필터로 가려진 선택 ' + count(hidden.length) + '건은 이번 등록에서 제외됩니다.';
  $('dispatch-clear-hidden').disabled = locked;
  $('channel-result').hidden = !results.length && !pending.length;
  const totals = Object.entries(submissionStates).map(([state, label]) => {
    const total = results.filter(entry => entry.state === state).length;
    return total ? label + ' ' + count(total) + '건' : '';
  }).filter(Boolean).join(' · ');
  const previous = pending.filter(entry => entry.id !== dispatchGroup.lastSubmission?.id);
  $('channel-result-note').textContent = [totals && '최근 등록 · ' + totals,
    previous.length && '이전 작업 ' + count(previous.length) + '건에도 미확정 송장이 있습니다.'].filter(Boolean).join(' / ');
  $('dispatch-reconcile').hidden = !pending.length;
  $('dispatch-reconcile').disabled = busy || isDirty();
  $('dispatch-retry').hidden = !results.some(entry => entry.state === 'failed');
  $('dispatch-retry').disabled = locked || !dispatchGroup.units.some(unit => dispatchEligible(unit)
    && results.some(entry => entry.unitId === unit.id && entry.state === 'failed'));
}
function visibleExportItems() {
  const visible = new Set([...exportChecks.values()].flat());
  return current.items.filter(item => excelEligible(item) && visible.has(excelKey(item)));
}
function selectedExportIds(accountId) {
  const multiple = salesAccounts.filter(a => a.provider === 'naver').length > 1;
  const matching = multiple && new Set(dispatchGroup?.units.filter(u => u.accountId === accountId).map(u => u.invoiceItemId));
  return visibleExportItems().filter(item => !omittedExports.has(excelKey(item)) && (!matching || matching.has(item.id)))
    .map(item => item.productOrderId);
}
function registrationRow(account, locked) {
  const row = element('div', undefined, 'invoice-export');
  row.dataset.accountId = account.id;
  const apiCount = account.canDispatch && dispatchGroup ? dispatchScope(account.id).included.length : 0;
  const fileCount = channelFileTargets().includes(account) ? selectedFileUnits(account.id).length
    : account.provider === 'naver' && canExportRegistration() ? selectedExportIds(account.id).length : 0;
  const summary = account.canDispatch && apiCount !== fileCount
    ? 'API ' + count(apiCount) + '건 · 엑셀 ' + count(fileCount) + '건' : count(fileCount) + '건 선택';
  const status = element('span', summary, 'registration-count');
  status.setAttribute('aria-live', 'polite');
  const send = element('button', account.label + ' 송장 등록(API)', 'primary dispatch-preview');
  const file = element('button', account.label + ' 등록용 엑셀', 'registration-file');
  send.type = file.type = 'button';
  send.disabled = locked || !apiCount;
  file.disabled = locked || !fileCount;
  if (!account.canDispatch) send.title = '이 판매처에 API 송장 등록 권한이 없습니다.';
  send.addEventListener('click', () => previewDispatch(account));
  file.addEventListener('click', () => downloadRegistrationExcel(account));
  const tally = element('div', undefined, 'registration-tally');
  tally.append(element('strong', account.label), status);
  row.append(tally, send, file);
  return row;
}
function setExportChecked(ids, checked) {
  for (const id of ids) {
    if (checked) omittedExports.delete(id);
    else omittedExports.add(id);
  }
  refreshExportSelection();
}
function refreshExportSelection() {
  const all = $('export-select-all'), ready = canExportRegistration();
  const visible = ready ? visibleExportItems() : [];
  const selectable = new Set(visible.map(excelKey));
  if (dispatchGroup && failedRegistrationRunId !== current.run.id) {
    const shown = new Set([...exportChecks.values()].flat());
    for (const unit of dispatchGroup.units) if (selectableUnit(unit) && shown.has(unitKey(unit))) selectable.add(unitKey(unit));
  }
  const selected = new Set([...selectable].filter(id => !omittedExports.has(id)));
  const locked = busy || isDirty();
  all.hidden = !selectable.size;
  all.disabled = locked || !selectable.size;
  all.checked = selected.size > 0 && selected.size === selectable.size;
  all.indeterminate = selected.size > 0 && selected.size < selectable.size;
  for (const [check, ids] of exportChecks) {
    check.disabled = locked || !ids.some(id => selectable.has(id));
    check.checked = ids.every(id => selected.has(id));
    check.indeterminate = !check.checked && ids.some(id => selected.has(id));
  }
  if (!current) { $('channel-dispatch').hidden = true; return; }
  const active = Boolean(dispatchGroup?.units.length);
  const accounts = [...salesAccounts];
  const hasNaver = !$('naver-result-section').hidden && !naverAccessDenied() && (current.items.length || !accounts.length);
  if (hasNaver && !accounts.some(a => a.provider === 'naver')) {
    accounts.unshift({ id: 'legacy-naver', label: '네이버', provider: 'naver' });
  }
  const failed = failedRegistrationRunId === current.run.id;
  updateDispatchActions(active);
  $('registration-rows').replaceChildren(...accounts.map(account => registrationRow(account, locked || failed)));
  $('channel-dispatch').hidden = !accounts.length && $('channel-result').hidden;
  $('full-export-button').hidden = !hasNaver || scopeUnavailable() || current.rematchRequired || !current.items.length;
  $('unpacked-boxes-action').hidden = !hasNaver || !current.items.some(item => item.sourceRows?.some(source => source.dispatchBoxId))
    || scopeUnavailable() || current.rematchRequired;
  const note = $('export-note');
  note.textContent = isDirty() ? '변경한 검토 내용을 먼저 저장하세요.'
    : failed ? '등록 상태를 다시 확인해 주세요.'
    : !active && !ready ? current.fileActions?.reason || '등록 상태를 확인한 뒤 엑셀을 만들어 주세요.' : '';
  note.hidden = !note.textContent;
}
function appendExportChoice(recipient, order, linked) {
  const units = order.units || [];
  const ids = [...new Set([...linked.filter(excelEligible).map(excelKey), ...units.filter(selectableUnit).map(unitKey)])];
  const registered = ['complete', 'external_registered'].includes(order.state) || linked.some(item => registrationPrecheck(item) === 'complete');
  if (!ids.length && !units.length && (!registered || order.nonNaverDispatch)) return;
  const check = element('input', undefined, 'invoice-export-check');
  check.type = 'checkbox';
  if (ids.length) {
    const numbers = units.length ? units.map(unit => unit.productOrderId || unit.orderId) : linked.map(item => item.productOrderId);
    check.setAttribute('aria-label', [order.recipient, numbers.join(', '), units.length ? '등록 대상 선택' : '등록용 엑셀 선택'].filter(Boolean).join(' '));
    check.addEventListener('change', () => setExportChecked(ids, check.checked));
    exportChecks.set(check, ids);
  } else {
    check.disabled = true;
    check.dataset.locked = 'true';
    check.title = units.length ? units.map(unit => unit.excelIssue || unit.reason || channelStates[unit.state] || '등록 제외').join(' · ') : '네이버 송장 등록 완료';
    check.setAttribute('aria-label', `${order.recipient || ''} ${check.title}`);
  }
  recipient.classList.add('invoice-export-recipient');
  recipient.append(check);
}
function appendDownloadTime(cell, linked) {
  for (const item of linked) {
    if (!item.lastDownloadedAt) continue;
    const time = formatTime(item.lastDownloadedAt);
    const prefix = linked.length > 1 ? (item.orderId || item.productOrderId) + ' · ' : '';
    const stamp = workDate(item.lastDownloadedAt) === workDate() ? time.slice(-5) : time;
    cell.append(element('small', `${prefix}다운로드 ${stamp}`, 'invoice-download-time'));
  }
}
function refreshControls() {
  const dirty = isDirty();
  const pendingTracking = current?.trackingReview?.pendingCount || 0;
  const collected = current?.run.targetSource === 'collected_orders';
  for (const control of document.querySelectorAll('button, input, select, textarea')) control.disabled = busy || control.dataset.locked === 'true';
  $('import-button').disabled = busy || !previewReady || !$('courier-files').files.length;
  $('rematch-saved-form').hidden = !current?.run.rematchAvailable;
  if ($('rematch-saved-form').hidden || collected) $('saved-naver-password').value = '';
  $('saved-naver-password-label').hidden = $('saved-naver-password').hidden = collected;
  $('rematch-saved-button').disabled = busy || dirty;
  $('saved-naver-password').disabled = busy || dirty || collected;
  $('save-button').disabled = busy || !dirty || scopeUnavailable() || current?.rematchRequired;
  refreshExportSelection();
  $('unpacked-boxes-button').disabled = busy || dirty;
  $('check-button').disabled = busy || !current || dirty || (!dispatchGroup?.units.length && (naverAccessDenied()
    || !current.items.length && !current.outsideOrders?.length)) || scopeUnavailable() || current.rematchRequired;
  $('check-button').textContent = checkingRegistration ? '조회 중…' : '등록 상태 확인';
  $('date-check-button').hidden = Boolean(current);
  $('date-check-button').disabled = busy || dirty || !dateCheckAvailable || naverAccessDenied();
  $('date-check-button').textContent = checkingRegistration ? '조회 중…' : '등록 상태 확인';
  $('carryover-check').hidden = !openInvoices?.runId || Boolean(current && dispatchGroup?.units.length);
  $('carryover-check').disabled = busy || dirty;
  if (openInvoices?.runId) $('carryover-check').textContent = '미완료 송장 확인 · ' + count(openInvoices.boxCount) + '상자';
  $('refresh-run').disabled = busy || !current;
  $('tracking-review-controls').hidden = !current?.trackingReview?.groups.length || scopeUnavailable();
  $('tracking-review-count').textContent = pendingTracking ? `송장 선택 남음 ${count(pendingTracking)}건` : '송장 선택 완료';
  if (trackingChanges.size) $('tracking-review-count').textContent += ` · ${count(trackingChanges.size)}건 저장 전`;
  const replacements = replacementChoices();
  $('replace-tracking-button').hidden = !replacements.length;
  $('replace-tracking-button').disabled = busy || dirty || !replacements.length;
  $('full-export-button').disabled = busy || dirty;
  for (const button of document.querySelectorAll('.manual-tracking-button')) button.disabled = busy || dirty;
  if (!dirty) $('review-error').textContent = '';
  if (current) {
    const generated = Boolean(current.run.generatedAt || current.run.fileCreatedAt);
    $('run-state').textContent = dirty ? '저장 전' : dispatchGroup?.lastSubmission ? '송장 등록 이력 있음' : generated ? '파일 생성됨' : '작성 중 · 저장됨';
    $('run-state').classList.toggle('is-generated', generated); $('run-state').classList.toggle('is-dirty', dirty);
  }
  $('save-button').textContent = busy && dirty ? '저장 중…' : '검토 내용 저장';
}
function setBusy(value) { busy = value; $('run-section').setAttribute('aria-busy', String(value)); refreshControls(); }
function invoiceApiError(data, fallback) {
  const message = data.error || fallback;
  return new Error(data.requestId ? message + ' (요청 ID ' + data.requestId + ')' : message);
}
async function api(url, options = {}) {
  const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(options.method ? 300000 : 30000), ...options });
  const data = await response.json();
  if (!response.ok) throw Object.assign(invoiceApiError(data, '송장 업무를 처리하지 못했습니다. 다시 시도해 주세요.'), { status: response.status, view: data.view });
  return data;
}

function renderUnpackedBoxTracking(cell, box) {
  cell.textContent = box.trackingNumber;
  if (!box.history?.length) return;
  const history = element('details');
  history.append(element('summary', '변경 이력'));
  for (const event of box.history) {
    const state = event.clearedAt
      ? `${formatTime(event.clearedAt)} ${event.clearSource === 'auto' ? '자동 해제' : '해제'}`
      : `${formatTime(event.expiresAt)} 자동 해제 예정`;
    history.append(element('p', `${formatTime(event.setAt)} 미포장 설정 · ${state}`));
  }
  cell.append(history);
}

async function openUnpackedBoxes() {
  if (busy || isDirty() || !current) return;
  const runId = current.run.id, url = `/api/invoices/${runId}/unpacked-boxes`;
  const dialog = $('unpacked-boxes-dialog'), rows = $('unpacked-boxes-rows');
  if (dialog.open) return;
  const request = ++unpackedBoxRequest;
  const status = $('unpacked-boxes-status'), errorNote = $('unpacked-boxes-error'), close = $('unpacked-boxes-close');
  rows.replaceChildren();
  status.textContent = '송장 매칭 상자를 불러오는 중입니다.';
  errorNote.hidden = true;
  dialog.showModal();
  try {
    const { boxes } = await api(url);
    if (!dialog.open || request !== unpackedBoxRequest || current?.run.id !== runId) return;
    const checkboxes = [];
    const updateStatus = () => {
      status.textContent = boxes.length ? `미포장 ${count(checkboxes.filter(input => input.checked).length)}상자` : '송장이 매칭된 출고 상자가 없습니다.';
    };
    const sorted = boxes.toSorted((left, right) => left.trackingNumber.localeCompare(right.trackingNumber, 'ko', { numeric: true }));
    for (const box of sorted) {
      const row = element('tr'), flag = element('td'), tracking = element('td');
      const checkbox = element('input');
      checkbox.type = 'checkbox';
      checkbox.checked = box.unpacked;
      checkbox.setAttribute('aria-label', `${box.trackingNumber} ${box.recipient} 미포장`);
      checkboxes.push(checkbox);
      checkbox.addEventListener('change', async () => {
        const unpacked = checkbox.checked;
        checkbox.disabled = close.disabled = true;
        errorNote.hidden = true;
        unpackedBoxWrites++;
        updateStatus();
        try {
          const result = await api(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ boxId: box.boxId, trackingNumber: box.trackingNumber, unpacked }) });
          Object.assign(box, result.box);
          if (dispatchGroup) dialog.dataset.changed = 'true';
          renderUnpackedBoxTracking(tracking, box);
        } catch (error) {
          errorNote.textContent = error.message;
          errorNote.hidden = false;
        } finally {
          unpackedBoxWrites--;
          close.disabled = unpackedBoxWrites > 0;
          checkbox.disabled = false;
          checkbox.checked = box.unpacked;
          updateStatus();
        }
      });
      flag.append(checkbox);
      renderUnpackedBoxTracking(tracking, box);
      row.append(flag, tracking, element('td', box.recipient || '—'), element('td', box.phone || '—'));
      rows.append(row);
    }
    updateStatus();
  } catch (error) {
    if (!dialog.open || request !== unpackedBoxRequest) return;
    status.textContent = '';
    errorNote.textContent = error.message;
    errorNote.hidden = false;
  }
}
function salesChannels(values) {
  const channels = values.filter(value => typeof value === 'string' && value.trim());
  return [...new Set(channels.map(value => salesChannelLabels.get(value.trim().toLowerCase()) || value.trim()))].join(' · ') || '채널 미확인';
}
function orderChannels(order) {
  return salesChannels(order.channels || order.providers || (order.sourceType === 'naver_only' ? ['naver'] : []));
}
function allowDiscard() { return !isDirty() || window.confirm('저장하지 않은 검토 내용이 있습니다. 변경 내용을 버리고 이동할까요?'); }
function clearMatch() {
  dispatchGroup = null;
  current = null; itemChanges.clear(); issueChanges.clear(); trackingChanges.clear(); $('run-section').hidden = true; $('preview-section').hidden = false;
  $('saved-files').hidden = true; $('import-form').hidden = false; $('import-form').reset();
  renderHistory(); message('');
}
function sourceLocation(source) {
  if (!source) return '';
  const batch = selectedBatches.get(source.batchId) || current?.batches?.find(batch => batch.id === source.batchId), date = source.batchCreatedAt || batch?.createdAt;
  if (source.dispatchBoxId) return `출고 등록 ${formatTime(date)}`;
  return [date ? `작업 ${formatTime(date)}` : '', source.sourceFile ? `파일: ${source.sourceFile}` : '',
    [source.sourceSheet ? `시트: ${source.sourceSheet}` : '', source.sourceRow !== undefined ? `${source.sourceRow}행` : ''].filter(Boolean).join(' · ')].filter(Boolean).join('\n');
}
function orderGroups(orders) {
  const groups = new Map();
  for (const order of orders) {
    const key = order.sourceType === 'naver_only' ? 'naver_only'
      : order.sourceType === 'registered_dispatch' ? `dispatch-${order.source.batchCreatedAt}` : order.batchId;
    if (!groups.has(key)) groups.set(key, { batchId: order.batchId, sourceType: order.sourceType, orders: [] });
    groups.get(key).orders.push(order);
  }
  return [...groups.values()];
}
function groupHeading(group, columns) {
  const row = element('tr', undefined, 'order-group-header'), cell = element('th'), heading = element('div', undefined, 'order-group-title');
  cell.colSpan = columns; cell.scope = 'rowgroup';
  const source = group.orders[0].source, batch = selectedBatches.get(group.batchId) || current?.batches?.find(batch => batch.id === group.batchId);
  const sourceTime = source?.batchCreatedAt || batch?.createdAt, date = sourceTime ? workDate(sourceTime) : '';
  const otherDate = date && date !== selectedSourceDate;
  row.classList.toggle('other-date', Boolean(otherDate));
  const files = [...new Set(group.orders.map(order => order.source?.sourceFile).filter(Boolean))];
  const title = group.sourceType === 'naver_only' ? '① 네이버 주문파일'
    : group.sourceType === 'registered_dispatch' ? `출고 등록 ${formatTime(sourceTime)}` : `작업 ${formatTime(sourceTime)}`;
  heading.append(element('strong', title));
  if (date) heading.append(element('span', otherDate ? date < selectedSourceDate ? '이전 날짜 주문' : '다른 날짜 주문' : '선택한 날짜', 'order-date-badge'));
  if (group.sourceType !== 'registered_dispatch') heading.append(element('span', `파일: ${files.join(' · ') || batch?.name || '원본 정보 없음'}`));
  heading.append(element('small', `${count(group.orders.length)}행`));
  cell.append(heading); row.append(cell); return row;
}
function renderPreview() {
  const fragment = document.createDocumentFragment();
  for (const group of orderGroups(previewOrders)) {
    fragment.append(groupHeading(group, 4));
    for (const order of group.orders) {
    const row = element('tr', undefined, matchClass(order.state)), recipient = element('td'), product = element('td'), location = element('td'), state = element('td');
    recipient.append(element('strong', order.recipient || '수취인 정보 없음')); if (order.phone) recipient.append(element('small', order.phone));
    product.append(element('strong', order.cleanedName || order.originalName || '상품명 미정리'));
    product.append(element('small', orderChannels(order)));
    location.append(element('small', sourceLocation(order.source), 'source-location'));
    state.append(element('span', matchLabel(order.state), `match-state ${matchClass(order.state)}`));
    for (const number of order.trackingNumbers || []) state.append(element('small', number));
    if (order.state !== 'not_matched' && order.reason && order.reason !== matchLabel(order.state) && order.state !== 'pending') state.append(element('small', order.reason, 'match-reason'));
    if (order.checkedAt) state.append(element('small', `조회 ${formatTime(order.checkedAt)}`));
    const latestRunId = order.latestStatus?.runId || order.latestRunId, processingDate = order.latestStatus?.processingDate || order.processingDate;
    if (latestRunId && (order.itemIds?.length || order.evidence || order.latestStatus)) {
      const link = element('button', `${processingDate || ''} 처리 내역`, 'text-button'); link.type = 'button';
      link.addEventListener('click', () => { if (!busy && allowDiscard()) loadRun(latestRunId); }); state.append(link);
    }
    row.append(recipient, product, location, state); fragment.append(row);
    }
  }
  $('preview-rows').replaceChildren(fragment); $('preview-count').textContent = `${count(previewOrders.length)}행`;
}
async function loadPreview() {
  previewReady = false; dateCheckAvailable = false;
  if (!selectedBatches.size) { previewOrders = []; previewReady = true; renderPreview(); $('preview-message').textContent = ''; return; }
  $('preview-message').textContent = '해당 날짜의 확인한 주문 전체를 불러오고 있습니다.';
  try {
    const query = new URLSearchParams({ batchIds: JSON.stringify([...selectedBatches.keys()]) });
    const data = await api(`/api/invoices/orders?${query}`);
    if (!Array.isArray(data.orders)) throw new Error('현재 실행 중인 서버가 이전 버전입니다. system0 서버를 재시작해 주세요.');
    previewOrders = data.currentOrders || data.orders; dateCheckAvailable = data.checkAvailable ?? Boolean(dayBatches.length);
    previewReady = true; renderPreview(); $('preview-message').textContent = '';
  } catch (error) { previewOrders = []; renderPreview(); $('preview-message').textContent = error.message; }
}
async function resumeSavedMatch() {
  try {
    const data = await api(`/api/invoices/latest?date=${encodeURIComponent(selectedSourceDate)}`);
    if (!Object.hasOwn(data, 'invoice')) throw new Error('저장된 매칭을 읽을 수 없습니다.');
    if (data.invoice) {
      await showRun(data.invoice); message('저장된 파일과 송장 매칭·검토 내용을 불러왔습니다.');
    }
  } catch { $('source-message').textContent += ' · 저장된 매칭을 확인하지 못했습니다. 서버를 재시작한 뒤 날짜를 다시 선택해 주세요.'; }
}
async function loadSourceDate({ discardConfirmed = false, restoreSaved = true } = {}) {
  if (!discardConfirmed && !allowDiscard()) { $('source-date').value = selectedSourceDate; return; }
  clearMatch(); selectedSourceDate = $('source-date').value; showRecentHistory = false; setBusy(true);
  const showHistoryError = error => { $('history-message').textContent = error.message; };
  const history = loadHistory({ includeOpen: false }).catch(showHistoryError);
  try {
    const data = await api(`/api/batches?date=${encodeURIComponent(selectedSourceDate)}`); dayBatches = data.batches || [];
    selectedBatches.clear(); for (const batch of dayBatches) selectedBatches.set(batch.id, batch);
    $('source-message').textContent = dayBatches.length ? `${selectedSourceDate} · 전체 작업 ${count(dayBatches.length)}개${dayBatches.some(batch => batch.running) ? ' · 상품명 정리 중인 작업이 있어 매칭은 완료 후 가능합니다.' : ''}` : '이 날짜에 확인한 주문 작업이 없습니다.';
    await loadPreview();
  } catch (error) { dayBatches = []; selectedBatches.clear(); previewOrders = []; renderPreview(); $('source-message').textContent = error.message; previewReady = false; }
  finally {
    if (restoreSaved) await resumeSavedMatch();
    await history;
    await loadOpenInvoices().catch(showHistoryError);
    setBusy(false);
  }
}
function renderHistory() {
  const fragment = document.createDocumentFragment();
  for (const run of runs) {
    const button = element('button', undefined, 'run-button'); button.type = 'button'; button.disabled = busy;
    button.setAttribute('aria-pressed', String(current?.run.id === run.id));
    const fileCreatedAt = run.apiSubmittedAt || run.fileCreatedAt || run.generatedAt || run.createdAt;
    const verb = run.apiSubmitted ? run.fileCreatedAt || run.generatedAt ? '송장 등록 · 파일 생성' : '송장 등록' : '파일 생성';
    button.append(element('strong', verb + ' ' + formatTime(fileCreatedAt)), element('small', run.carrierName || '네이버'));
    if (run.sourceDate && run.sourceDate !== workDate(fileCreatedAt)) button.append(element('small', `작업일 ${run.sourceDate}`));
    for (const file of run.files || []) button.append(element('small', `파일: ${file.name}`));
    button.addEventListener('click', () => {
      if (!busy && current?.run.id !== run.id && allowDiscard()) {
        loadRun(run.id, { preserveDate: !showRecentHistory || workDate(fileCreatedAt) === selectedSourceDate });
      }
    });
    fragment.append(button);
  }
  $('run-list').replaceChildren(fragment);
  if (salesAccounts.length) {
    $('history-title').textContent = '송장 처리 내역';
    $('history-message').textContent = (showRecentHistory ? '최근' : selectedSourceDate) + ' 등록·파일 생성 ' + count(runs.length) + '건';
  } else $('history-message').textContent = runs.length ? `${showRecentHistory ? '최근' : selectedSourceDate} 생성 파일 ${count(runs.length)}개 내역` : `${showRecentHistory ? '최근' : selectedSourceDate} 송장 파일 생성 내역이 없습니다.`;
}
async function loadHistory({ includeOpen = true } = {}) {
  const query = new URLSearchParams({ view: 'cards' });
  if (!showRecentHistory) query.set('date', selectedSourceDate);
  const data = await api(`/api/invoices?${query}`); runs = data.runs || []; renderHistory();
  if (includeOpen) await loadOpenInvoices();
}
async function loadOpenInvoices() {
  // 열린 작업에 이미 이월 상자가 포함되면 별도 미완료 버튼과 집계가 필요 없다.
  openInvoices = null;
  if (!salesAccounts.length || current && dispatchGroup?.units.length) return;
  openInvoices = await api('/api/invoice-groups');
  refreshControls();
}
function saveItemDraft(item, fields) {
  const key = String(item.id), next = { ...draftItem(item), ...fields };
  const selectedTrackingNumber = next.selectedTrackingNumber === item.trackingSelection?.trackingNumber ? undefined : next.selectedTrackingNumber;
  if (next.decision === item.decision && (next.note || '') === (item.note || '') && !selectedTrackingNumber) itemChanges.delete(key);
  else itemChanges.set(key, { id: item.id, decision: next.decision, note: next.note || '', ...(selectedTrackingNumber ? { selectedTrackingNumber } : {}) });
  for (const control of document.querySelectorAll('[data-item-id]')) if (control.dataset.itemId === key && control !== document.activeElement) control.value = control.classList.contains('item-decision') ? next.decision : next.note || '';
  refreshControls();
}

function addressReviewFeedback(text = '', error = false) {
  const feedback = $('address-review-feedback');
  feedback.textContent = text;
  feedback.hidden = !text;
  feedback.setAttribute('role', error ? 'alert' : 'status');
  feedback.classList.toggle('error', error);
}

function displayedAddressReviews() {
  if (!current || scopeUnavailable() || current.rematchRequired) return [];
  return [...(current.addressReviews || []), ...(current.resolvedAddressReviews || [])];
}

function addressComparison(review) {
  const addresses = element('dl', undefined, 'invoice-address-review-addresses');
  for (const [label, value] of [['주문 배송지', review.dispatchAddress], ['로젠 배송지', review.courierAddress]]) {
    const line = element('div'); line.append(element('dt', label), element('dd', value)); addresses.append(line);
  }
  return addresses;
}

function renderAddressReview(review) {
  const card = element('article', undefined, 'invoice-address-review');
  const header = element('div', undefined, 'invoice-address-review-header'), held = heldAddressReviews.has(review.key);
  header.append(element('strong', review.recipient || '수취인 정보 없음'));
  for (const text of [review.productName, review.dispatchNumber ? `출고 상자 ${review.dispatchNumber}` : review.internalId]) {
    if (text) header.append(element('small', text));
  }
  header.append(element('span', held ? '보류' : '배송지 확인 필요', 'match-state needs-review'));
  const actions = element('div', undefined, 'invoice-address-review-actions');
  actions.append(element('strong', `로젠 송장번호 ${review.trackingNumber}`, 'invoice-address-review-tracking'));
  for (const [decision, label] of [['hold', '보류'], ['confirm', '이 송장 연결']]) {
    const button = element('button', label, decision === 'confirm' ? 'primary' : undefined);
    button.type = 'button'; button.dataset.locked = String(decision === 'hold' && held);
    button.disabled = busy || button.dataset.locked === 'true';
    button.addEventListener('click', () => resolveAddressReview(review, decision)); actions.append(button);
  }
  card.append(header, addressComparison(review), actions);
  return card;
}

function rebaseAddressReviewDrafts(next) {
  const items = new Map(next.items.map(item => [item.id, item]));
  const previousItems = new Map(current.items.map(item => [item.id, item]));
  for (const [key, draft] of itemChanges) {
    const item = items.get(draft.id), before = previousItems.get(draft.id);
    if (!item) { itemChanges.delete(key); continue; }
    if (draft.decision === before?.decision) draft.decision = item.decision;
  }
  const issueKeys = new Set(next.issues.map(issue => issue.key));
  for (const key of issueChanges.keys()) if (!issueKeys.has(key)) issueChanges.delete(key);
  const groups = new Set((next.trackingReview?.groups || []).map(group => group.key));
  for (const key of trackingChanges.keys()) if (!groups.has(key)) trackingChanges.delete(key);
}

async function resolveAddressReview(review, decision) {
  if (busy || !current?.addressReviews?.some(candidate => candidate.key === review.key)
    || decision === 'hold' && heldAddressReviews.has(review.key)) return;
  const { id } = current.run, expectedVersion = current.viewVersion;
  setBusy(true); addressReviewFeedback('');
  try {
    const next = await api(`/api/invoices/${id}/address-reviews`, invoiceActionOptions({ key: review.key, expectedVersion, decision }));
    if (decision === 'hold') heldAddressReviews.add(review.key);
    await showRun(next, { keepAddressReviewDrafts: true });
    addressReviewFeedback(`${review.trackingNumber} 송장을 ${decision === 'hold' ? '보류했습니다.' : '연결했습니다.'}`);
  } catch (error) {
    if (error.status === 409) {
      try { await showRun(await api(`/api/invoices/${id}`), { keepAddressReviewDrafts: true }); }
      catch (refreshError) { addressReviewFeedback(`${error.message} 결과를 갱신하지 못했습니다. ${refreshError.message}`, true); return; }
    }
    addressReviewFeedback(error.message, true);
  } finally { setBusy(false); }
}

function warningReview(issues, showLocation = false, manualAvailable = false) {
    const issue = issues[0], keys = issues.map(value => value.key);
    const missingOrder = issue.kind === 'missing_saved_order', issueMessage = missingOrder ? '주문 누락 가능성있음' : issue.message;
    const draft = draftIssue(issue), row = element('div', undefined, 'record-warning');
    const addressReview = hasAddressConfirmation(issue), checked = issueChecked(issue);
    row.classList.toggle('is-resolved', issueChecked(draft));
    const description = element('div'); description.append(element('strong', issueMessage));
    const location = [];
    if (issue.productOrderId) location.push(`상품주문번호 ${issue.productOrderId}`);
    if (issue.internalId) location.push(`내부 출고번호 ${issue.internalId}`);
    if (issue.source) location.push([issue.source.sourceFile, issue.source.sourceSheet,
      issue.source.sourceRow !== undefined ? `${issue.source.sourceRow}행` : ''].filter(Boolean).join(' · '));
    if (showLocation && location.length) description.append(element('small', location.filter(Boolean).join('\n')));
    if (issue.kind === 'box_recipient_mismatch' && displayedAddressReviews().some(review => review.issueKeys?.includes(issue.key))) {
      row.append(description); return row;
    }
    if (['registration_recheck', 'tracking_review_required'].includes(issue.kind)) {
      description.append(element('small', issue.kind === 'tracking_review_required' ? '적용 송장과 교체·분할 상자를 선택하세요.'
        : '하단의 등록 상태 확인을 눌러 현재 상태를 다시 조회하세요.'));
      row.append(description); return row;
    }
    const manualWarning = manualAvailable && ['parcel_uncertain', 'split_mapping', 'reprint_uncertain'].includes(issue.kind);
    if (addressReview) description.append(element('small', checked ? '동일 배송지 확인을 저장했습니다.'
      : '로젠 라벨이 실제 배송지와 같은 경우 선택하세요. 미확인 건은 등록용 엑셀에서 제외됩니다.'));
    else if (!missingOrder) description.append(element('small', issue.blocking
      ? manualWarning ? '실제 송장 확인에서 사용한 송장을 확정하세요.' : `${issue.resolved ? '확인 내용이 저장되었습니다. ' : ''}관련 상품주문은 보류·제외해야 합니다.`
      : issue.resolved ? '확인 내용이 저장되었습니다.'
      : '경고 내용을 확인해 주세요.'));
    const review = element('div', undefined, 'issue-review'), label = element('label'), checkbox = element('input');
    row.dataset.issueKeys = JSON.stringify(keys);
    checkbox.type = 'checkbox'; checkbox.checked = issueChecked(draft); checkbox.dataset.locked = String(checked); checkbox.disabled = busy || checked;
    checkbox.className = 'issue-confirm';
    label.append(checkbox, document.createTextNode(addressReview ? '실제 배송지가 같습니다' : '경고 내용을 확인했습니다'));
    const note = element('input'); note.type = 'text'; note.value = draft.note || ''; note.maxLength = 1000;
    note.className = 'issue-note';
    note.placeholder = '메모 (선택)'; note.setAttribute('aria-label', `${issueMessage} 메모 (선택)`); note.disabled = busy;
    const update = () => {
      for (const original of issues) {
        const value = { key: original.key, resolved: checkbox.checked, note: note.value,
          ...(addressReview ? { addressConfirmed: checkbox.checked } : {}) };
        if (value.resolved === issueChecked(original) && value.note === (original.note || '')) issueChanges.delete(original.key);
        else issueChanges.set(original.key, value);
      }
      for (const warning of document.querySelectorAll('.record-warning[data-issue-keys]')) {
        const originals = JSON.parse(warning.dataset.issueKeys).map(key => current.issues.find(value => value.key === key));
        if (!originals.some(value => keys.includes(value.key))) continue;
        const values = originals.map(draftIssue), confirmed = values.every(issueChecked);
        const input = warning.querySelector('.issue-confirm'), memo = warning.querySelector('.issue-note');
        input.checked = confirmed; input.indeterminate = !confirmed && values.some(issueChecked);
        if (memo !== document.activeElement) memo.value = values.every(value => value.note === values[0].note) ? values[0].note || '' : '';
        warning.classList.toggle('is-resolved', confirmed);
      }
      refreshControls();
    };
    checkbox.addEventListener('change', update); note.addEventListener('input', update);
    review.append(label, note); row.append(description, review); return row;
}
function appendWarnings(target, issues, manualAvailable = false) {
  const groups = new Map();
  for (const issue of issues) {
    const draft = draftIssue(issue), key = hasAddressConfirmation(issue) ? issue.key
      : JSON.stringify([issue.message, Boolean(issue.blocking), Boolean(draft.resolved), draft.note || '']);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(issue);
  }
  for (const group of groups.values()) target.append(warningReview(group, false, manualAvailable));
}
function warningsForOrder(order) {
  const linked = current.items.filter(item => order.itemIds.includes(item.id));
  return (current.issues || []).filter(issue => (order.issues || []).includes(issue.key)).map(issue => ({ ...issue,
    blocking: issue.blocking && (!linked.length || linked.some(item => blockingKeys(item).includes(issue.key))) }));
}
function warningsForCourier(courier) {
  const source = courier.source || courier;
  return (current.issues || []).filter(issue => issue.key === courier.issueKey
    || (courier.internalId && issue.internalId === courier.internalId)
    || (issue.source?.sourceRow != null && issue.source.sourceRow === source.sourceRow
      && issue.source.sourceSheet === source.sourceSheet && issue.source.sourceFile === source.sourceFile
      && (!issue.source.fileHash || issue.source.fileHash === source.fileHash)));
}
function renderIssues() {
  const assigned = new Set((current.orders || []).flatMap(order => order.issues || []));
  for (const courier of current.unmatchedCouriers || []) for (const issue of warningsForCourier(courier)) assigned.add(issue.key);
  const issues = scopeUnavailable() ? [] : (current.issues || []).filter(issue => issue.reviewRequired !== false && !assigned.has(issue.key));
  const fragment = document.createDocumentFragment();
  $('issues-section').hidden = !issues.length;
  $('issues-count').textContent = `${count(issues.length)}건`;
  for (const issue of issues) fragment.append(warningReview([issue], true));
  $('issues-list').replaceChildren(fragment);
}
function sourceDescription(item) {
  const lines = [];
  if (item.orderId) lines.push(`네이버 주문번호: ${item.orderId}`);
  if (item.internalId) lines.push(`내부 출고번호: ${item.internalId}`);
  for (const source of item.sourceRows || []) lines.push(sourceLocation(source));
  return lines.join('\n');
}
function matchClass(state) {
  if (state === 'invalid_id') return 'number-problem';
  if (state === 'external_registered') return 'external-registered';
  if (['pending', 'unknown', 'attention'].includes(state)) return 'needs-review';
  if (['missing_courier', 'missing_naver', 'outside_scope', 'missing_saved_order', 'source_deleted'].includes(state)) return 'missing-source';
  if (['hold', 'unsupported_mall', 'conflict'].includes(state)) return 'needs-review';
  return '';
}
function matchLabel(state) {
  if (outsideLabels[state]) return outsideLabels[state];
  return { ready: '송장 연결', complete: '등록 확인 완료', hold: '충돌·판단 필요', excluded: '제외',
    invalid_id: '연결 번호 확인 필요', missing_courier: '대응 송장 없음', missing_naver: '네이버 자료 없음', outside_scope: '선택한 작업에 없음',
    missing_saved_order: '확인한 주문 자료 없음', unsupported_mall: '미지원 몰 확인 필요', source_deleted: '원본 자료 없음', not_matched: '송장 매칭 전', not_targeted: '최근 송장 처리 대상 아님', conflict: '충돌·판단 필요' }[state] || '확인 필요';
}
function appendRegistrationComparison(target, appliedTrackingNumber, remote, perProduct = false) {
  if (!remote) return;
  if (!perProduct) {
    if (remote.trackingNumber && (!remote.fresh || remote.trackingNumber !== appliedTrackingNumber)) {
      target.append(element('small', `네이버: ${remote.trackingNumber}`));
    }
    if (!remote.fresh) target.append(element('small', `이전 조회${remote.checkedAt ? ' ' + formatTime(remote.checkedAt) : ''}`));
    return;
  }
  target.append(element('small', `system0: ${appliedTrackingNumber || '미선택'}`), element('small', `네이버: ${remote.trackingNumber || '송장 정보 없음'}`));
  if (remote.fresh && typeof remote.matches === 'boolean') target.append(element('small', remote.matches ? '송장 일치'
    : remote.trackingNumber && remote.trackingNumber === appliedTrackingNumber ? '택배사 다름' : '송장 다름'));
  if (!remote.fresh || remote.checkedAt) target.append(element('small', `${remote.fresh ? '조회' : '이전 조회'}${remote.checkedAt ? ' ' + formatTime(remote.checkedAt) : ''}`));
}
function registrationPrecheck(item) {
  return item.registrationPrecheck || (item.statusFresh ? item.registrationState : 'unchecked');
}
function confirmedClaimLabel(remote) {
  if (!remote?.fresh) return '';
  if (remote.channelStatus?.label) return remote.channelStatus.label;
  if (remote.status === 'RETURNED') return '반품 완료';
  return ['CANCELED', 'CANCELLED'].includes(remote.status) ? '취소 완료' : '';
}
function claimTone(remote) {
  if (!remote?.fresh) return '';
  const code = remote.channelStatus?.code || '';
  if (code.startsWith('cancel') || ['CANCELED', 'CANCELLED'].includes(remote.status)) return 'is-canceled';
  if (code.startsWith('return_') || remote.status === 'RETURNED') return 'is-returned';
  return '';
}
function registrationLabel(item) {
  const state = registrationPrecheck(item), remote = item.naverRegistration;
  const claim = confirmedClaimLabel(remote);
  if (claim) return claim;
  if (state === 'conflict') {
    const mismatch = remote?.fresh && remote.matches === false;
    if (mismatch && remote.trackingNumber === item.trackingNumber) return '택배사 불일치';
    if (!mismatch && !item.registrationProblems?.includes('tracking_conflict')) return '네이버 확인 필요';
  } else if (state === 'unchecked' && (item.registrationRecheck || item.checkedAt)) return '등록 재확인 필요';
  return registrationLabels[state] || '확인 필요';
}
function appendItemRegistration(registration, item, perProduct) {
  const state = registrationPrecheck(item), remote = item.naverRegistration;
  const claim = confirmedClaimLabel(remote);
  if (perProduct) registration.append(element('small', item.productOrderId));
  registration.append(element('span', registrationLabel(item), `registration-badge ${claimTone(remote) || (claim ? 'conflict' : state === 'complete' ? 'registered' : state)}`));
  appendRegistrationComparison(registration, item.trackingNumber, remote, perProduct);
  const onlyShownProblem = item.registrationProblems?.length === 1
    && (claim ? item.registrationProblems[0] === 'claim' : state === 'conflict' && item.registrationProblems[0] === 'tracking_conflict');
  if (item.registrationNote && state !== 'complete' && !onlyShownProblem) registration.append(element('small', item.registrationNote));
}
function orderReviewStatuses(order, linked) {
  const items = order.latestStatus?.readonly ? (order.latestStatus.products || []).map(product => ({ ...product,
    statusFresh: Boolean(product.checkedAt || product.naverRegistration?.fresh), trackingNumber: product.appliedTrackingNumber })) : linked;
  const statuses = items.flatMap(item => {
    const state = registrationPrecheck(item), remote = item.naverRegistration;
    if (confirmedClaimLabel(remote) || ['conflict', 'failed'].includes(state)) {
      return [{ label: registrationLabel(item), tone: claimTone(remote) || 'needs-review', item }];
    }
    if (state === 'complete' && (item.registrationPrecheck === 'complete' || remote?.matches === true)) {
      return [{ label: '동일 송장 등록 완료', tone: 'is-registered', item }];
    }
    const linkedForExport = item.trackingNumber && item.decision === 'include' && !item.blockingIssueKeys?.length;
    return state === 'pending' && !order.latestStatus?.readonly && linkedForExport
      ? [{ label: matchLabel('ready'), tone: 'is-linked', item }] : [];
  });
  if (!statuses.length && order.state === 'canceled') return [{ label: '취소 완료', tone: 'is-canceled' }];
  if (!statuses.length && order.state === 'returned') return [{ label: '반품 완료', tone: 'is-returned' }];
  return statuses;
}
function reviewControls(original) {
  const item = draftItem(original), group = element('div', undefined, 'item-review');
  const decision = element('select', undefined, 'item-decision'); decision.dataset.itemId = String(item.id); decision.setAttribute('aria-label', `${item.productOrderId} 처리 방법`);
  for (const [value, text] of [['include', '이번 처리에 포함'], ['hold', '확인·보류'], ['exclude', '이번 처리에서 제외']]) {
    const option = new Option(text, value);
    option.disabled = value === 'include' && (item.issues || []).some(key => current.issues.some(issue => issue.key === key && issue.kind === 'registration_recheck'));
    decision.add(option);
  }
  decision.value = item.decision; decision.disabled = busy;
  const note = element('input', undefined, 'item-note'); note.type = 'text'; note.dataset.itemId = String(item.id); note.value = item.note || ''; note.placeholder = '검토 사유 (선택)'; note.maxLength = 1000; note.setAttribute('aria-label', `${item.productOrderId} 검토 사유`); note.disabled = busy;
  decision.addEventListener('change', () => saveItemDraft(original, { decision: decision.value }));
  note.addEventListener('input', () => saveItemDraft(original, { note: note.value }));
  group.append(decision, note); return group;
}
function shipmentHistory(items, courierRows = []) {
  const shipments = new Map();
  for (const item of items) for (const shipment of item.physicalShipments || []) if (!shipments.has(shipment.trackingNumber)) shipments.set(shipment.trackingNumber, shipment);
  if (!shipments.size && !courierRows.length) return null;
  const history = element('details'), shown = new Set();
  history.append(element('summary', shipments.size ? '송장 이력' : '송장 원본'));
  for (const shipment of shipments.values()) {
    const lines = [`${shipment.trackingNumber} · ${shipment.valid === true ? '유효' : shipment.valid === false ? '이전 송장' : '유효 여부 확인 필요'}`];
    if (shipment.round) lines.push(`차수 ${shipment.round}`);
    if (shipment.originalTrackingNumber) lines.push(`원송장 ${shipment.originalTrackingNumber}`);
    if (shipment.issueCount !== null && shipment.issueCount !== undefined) lines.push(`발행횟수 ${shipment.issueCount}`);
    if (shipment.printedAt) lines.push(`출력 ${shipment.printedAt}`);
    if (shipment.replacedBy) lines.push(`교체 송장 ${shipment.replacedBy}`);
    for (const source of shipment.sources || []) {
      const location = sourceLocation(source);
      shown.add(JSON.stringify([shipment.trackingNumber, location]));
      lines.push(location);
    }
    history.append(element('p', lines.join('\n')));
  }
  for (const source of courierRows) {
    const location = sourceLocation(source);
    if (!shown.has(JSON.stringify([source.trackingNumber, location]))) {
      history.append(element('p', [source.trackingNumber, location].filter(Boolean).join('\n')));
    }
  }
  return history;
}
function saveTrackingDraft(group, fields) {
  const next = { trackingNumber: group.selectedTrackingNumber || '', mode: group.mode || '', ...trackingChanges.get(group.key), ...fields };
  const candidate = group.candidates.find(candidate => candidate.trackingNumber === next.trackingNumber);
  if (group.kind === 'reprint_reference' || group.kind === 'box_representative') {
    next.mode = candidate?.selectable && group.replaceEligible ? 'replace' : '';
    if (!candidate?.referenceOnly || !next.acknowledgeOriginal) delete next.acknowledgeOriginal;
  } else if (next.mode === 'replace' && !candidate?.currentFile
    || next.mode === 'split' && group.splitEligible === false
    || next.mode === 'assign' && (group.kind !== 'assignment' || group.assignEligible === false)) next.mode = '';
  if (next.trackingNumber === (group.selectedTrackingNumber || '') && next.mode === (group.mode || '')) trackingChanges.delete(group.key);
  else trackingChanges.set(group.key, { key: group.key, ...next });
  renderItems(); refreshControls();
}
function replacementChoices() {
  return (current?.trackingReview?.groups || []).filter(group => group.needsSelection && group.replacementEligible && group.replacementTrackingNumber)
    .map(group => ({ key: group.key, trackingNumber: group.replacementTrackingNumber, mode: 'replace' }));
}
function trackingChoices(order, linked) {
  const container = element('div');
  const groups = (current?.trackingReview?.groups || []).filter(group => group.itemIds.some(id => linked.some(item => item.id === id))
    && !(group.needsSelection && !group.assignEligible && !group.replaceEligible && !group.splitEligible
      && current.manualTracking?.groups?.some(manual => group.productOrderIds.includes(manual.productOrderId))));
  if (!groups.length) {
    for (const number of order.trackingNumbers) container.append(element('strong', number));
    return container;
  }
  for (const group of groups) {
    const assignment = group.kind === 'assignment';
    const reference = group.kind === 'reprint_reference', singleChoice = reference || group.kind === 'box_representative';
    const selected = group.selectedTrackingNumber || linked.find(item => group.itemIds.includes(item.id))?.trackingNumber || order.trackingNumbers[0] || '';
    const eligible = candidate => singleChoice ? group.replaceEligible && candidate.selectable
      : candidate.valid === true && candidate.selectable !== false && (assignment ? group.assignEligible
        : group.splitEligible || group.replaceEligible && candidate.currentFile);
    let editor = container;
    if (!group.needsSelection) {
      container.append(element('strong', selected));
      if (group.mode === 'split' || assignment) container.append(element('small', assignment ? '분리 배송' : '분할 대표'));
      if (!group.candidates.some(candidate => candidate.trackingNumber !== selected && eligible(candidate))) continue;
      editor = element('details', undefined, 'tracking-edit');
      editor.open = trackingChanges.has(group.key);
      editor.append(element('summary', '송장 수정'));
      container.append(editor);
    }
    const draft = { trackingNumber: group.selectedTrackingNumber || '', mode: group.mode || '', ...trackingChanges.get(group.key) };
    const registered = new Set(linked.filter(item => group.itemIds.includes(item.id) && item.naverRegistration?.fresh
      && item.naverRegistration.carrierCode === current.run.carrierCode).map(item => item.naverRegistration.trackingNumber));
    const controls = element('div', undefined, 'tracking-review-choice'), numberLabel = element('label', '적용 송장'), number = element('select');
    number.setAttribute('aria-label', `${order.recipient || group.internalId} 적용 송장`);
    number.add(new Option('송장 선택', ''));
    for (const candidate of group.candidates) {
      const role = candidate.role === 'original' ? candidate.referenceOnly ? '원송장 (번호만 있음)' : '원송장'
        : candidate.role === 'reprint' ? '재출력 송장' : '';
      const label = [role, candidate.trackingNumber, candidate.round ? `${candidate.round}차` : '', candidate.printedAt
        ? /^\d{2}:\d{2}:\d{2}$/.test(candidate.printedAt) ? candidate.printedAt : formatTime(candidate.printedAt) : '',
        registered.size === 1 && registered.has(candidate.trackingNumber) ? '네이버 등록' : ''].filter(Boolean).join(' · ');
      const option = new Option(label, candidate.trackingNumber);
      option.disabled = singleChoice ? !candidate.selectable : candidate.valid === false || candidate.selectable === false;
      number.add(option);
    }
    number.value = draft.trackingNumber;
    number.disabled = assignment && group.assignEligible === false || singleChoice && !group.replaceEligible;
    if (number.disabled) number.dataset.locked = 'true';
    number.addEventListener('change', () => saveTrackingDraft(group, { trackingNumber: number.value,
      ...(assignment ? { mode: number.value ? 'assign' : '' } : {}), ...(reference ? { acknowledgeOriginal: false } : {}) }));
    numberLabel.append(number); controls.append(numberLabel);
    if (singleChoice) {
      if (reference && group.candidates.some(candidate => candidate.trackingNumber === draft.trackingNumber && candidate.referenceOnly)) {
        const label = element('label', undefined, 'tracking-reference-check');
        const check = element('input'); check.type = 'checkbox'; check.checked = Boolean(draft.acknowledgeOriginal);
        check.addEventListener('change', () => saveTrackingDraft(group, { acknowledgeOriginal: check.checked }));
        label.append(check, element('span', '상자에 붙인 원송장을 확인했습니다.')); controls.append(label);
      }
      if (group.reason && group.needsSelection) controls.append(element('small', group.reason, 'match-reason'));
      editor.append(controls);
      continue;
    }
    if (assignment) {
      controls.append(element('small', '분리 배송'));
      if (group.reason && group.needsSelection) controls.append(element('small', group.reason, 'match-reason'));
      editor.append(controls);
      continue;
    }
    const modeLabel = element('label', '송장 처리'), mode = element('select');
    mode.setAttribute('aria-label', `${order.recipient || group.internalId} 송장 처리`);
    mode.add(new Option('교체·분할 선택', ''));
    const replace = new Option('교체 · 선택한 송장만 사용', 'replace');
    replace.disabled = group.replaceEligible === false || !group.candidates.some(candidate => candidate.trackingNumber === draft.trackingNumber && candidate.currentFile);
    const split = new Option('분할 상자 · 대표 송장 선택', 'split'); split.disabled = group.splitEligible === false;
    mode.add(replace); mode.add(split);
    mode.value = draft.mode;
    mode.addEventListener('change', () => saveTrackingDraft(group, { mode: mode.value }));
    modeLabel.append(mode); controls.append(modeLabel);
    if (group.reason && group.needsSelection) controls.append(element('small', group.reason, 'match-reason'));
    editor.append(controls);
  }
  return container;
}
function displayedOrders() {
  const orders = scopeUnavailable() ? previewOrders : current?.currentOrders || current?.orders || previewOrders;
  const rows = [...orders.filter(order => order.sourceType === 'naver_only'), ...orders.filter(order => order.sourceType !== 'naver_only')];
  if (scopeUnavailable() || current?.rematchRequired) return rows;
  const boxNumber = order => order.dispatchBoxes?.[0]?.dispatchNumber || order.internalId || '';
  const byBox = (a, b) => boxNumber(a).localeCompare(boxNumber(b), 'ko', { numeric: true });
  for (const order of [...(current?.knownDispatchOrders || [])].sort(byBox)) {
    let position = rows.length;
    for (const [index, row] of rows.entries()) {
      if (row.sourceType !== 'registered_dispatch' || row.source?.batchCreatedAt !== order.source?.batchCreatedAt) continue;
      position = index + 1;
      if (byBox(row, order) > 0) { position = index; break; }
    }
    rows.splice(position, 0, { ...order, nonNaverDispatch: true });
  }
  if (!dispatchGroup?.units.length) return rows;
  // 송장 행은 네이버 상품 항목 또는 출고 상자 ID로만 매칭한다. 다른 판매처의 같은 주문번호와 혼동하지 않는다.
  const matched = rows.map(order => {
    const boxIds = new Set([order.source?.dispatchBoxId, ...(order.dispatchBoxes || []).map(box => box.id)]);
    const units = dispatchGroup.units.filter(unit => !unit.carriedOver && (unit.invoiceItemId != null
      ? order.itemIds.includes(unit.invoiceItemId)
      : order.nonNaverDispatch && unit.boxIds.some(id => boxIds.has(id))));
    return { ...order, units };
  });
  const shown = new Set(matched.flatMap(order => order.units.map(unit => unit.id)));
  for (const unit of dispatchGroup.units) if (!shown.has(unit.id)) {
    matched.push({ units: [unit], nonNaverDispatch: true, itemIds: [], productOrderIds: [unit.productOrderId || unit.orderId],
      sourceType: 'registered_dispatch', source: { dispatchBoxId: unit.boxIds[0], batchCreatedAt: unit.registeredAt || current.run.createdAt },
      internalId: unit.dispatchNumber, channels: [unit.provider], recipient: unit.recipient, cleanedName: unit.productName,
      trackingNumbers: unit.trackingNumber ? [unit.trackingNumber] : [], state: unit.trackingNumber ? 'ready' : 'hold', issues: [] });
  }
  return matched;
}
function hasLinkedTracking(order) {
  return order.state === 'ready' && order.trackingNumbers.length > 0;
}
function needsChannelReview(unit) {
  return !['unchecked', 'registered', 'unregistered'].includes(unit.state) ||
    (unit.state === 'unregistered' && dispatchGroup.lastSubmission?.results.some(entry => entry.unitId === unit.id && ['failed', 'excluded'].includes(entry.state)));
}
function appendChannelStatus(cell, review, order) {
  for (const unit of order.units || []) {
    const latest = dispatchGroup.lastSubmission?.results.find(entry => entry.unitId === unit.id);
    const entry = element('div', undefined, 'channel-unit');
    if (order.units.length > 1) entry.append(element('small', unit.productOrderId || unit.orderId));
    if (order.nonNaverDispatch || unit.state === 'pending') {
      const tone = { registered: 'registered', cancelled: 'is-canceled', returned: 'is-returned' }[unit.state] || (needsChannelReview(unit) ? 'conflict' : '');
      entry.append(element('span', channelStates[unit.state] || '확인 필요', 'registration-badge ' + tone));
    }
    const issue = needsChannelReview(unit);
    if (unit.excelIssue) review.append(element('small', unit.excelIssue, 'match-reason'));
    else if (issue && unit.reason) review.append(element('small', unit.reason, 'match-reason'));
    else if (unit.reason && !selectableUnit(unit) && unit.state === 'unregistered') entry.append(element('small', unit.reason));
    if (latest) {
      const result = ['최근 전송', submissionStates[latest.state], latest.reason !== unit.reason && latest.reason].filter(Boolean);
      (issue ? review : entry).append(element('small', result.join(' · '), issue ? 'match-reason' : ''));
    }
    if (unit.unpacked) review.append(element('small', '미포장', 'dispatch-caution'));
    cell.append(entry);
  }
}
function renderItems() {
  exportChecks.clear();
  const query = $('search').value.trim().toLocaleLowerCase(), filter = $('item-filter').value;
  const allOrders = displayedOrders();
  const reviews = displayedAddressReviews(), resolvedReviews = new Set((current.resolvedAddressReviews || []).map(review => review.key));
  const orderReviews = new Map(allOrders.map(order => {
    const ids = new Set([order.source?.dispatchBoxId, ...(order.dispatchBoxes || []).map(box => box.id)]);
    return [order, reviews.filter(review => review.boxId && ids.has(review.boxId) || review.internalId && review.internalId === order.internalId)];
  }));
  const orders = allOrders.filter(order => {
    const linked = current.items.filter(item => order.itemIds.includes(item.id));
    const readonly = readOnlyOrder(order);
    const orderCases = orderReviews.get(order);
    const statuses = filter === 'include' ? orderReviewStatuses(order, linked) : [];
    const matches = filter === 'all' || (filter === 'attention' ? order.units?.some(needsChannelReview) || Boolean(matchClass(order.state)) || (!readonly && (orderCases.some(review => !resolvedReviews.has(review.key))
      || linked.some(item => draftItem(item).decision === 'hold' || ['conflict', 'failed'].includes(registrationPrecheck(item)))))
      : filter === 'registered' ? order.units?.some(unit => unit.state === 'registered') || ['complete', 'external_registered'].includes(order.state) : filter === 'include'
        ? statuses.length ? statuses.some(status => status.tone === 'is-linked') : hasLinkedTracking(order)
      : readonly ? order.state === ({hold:'hold',exclude:'excluded'}[filter] || filter) : linked.some(item => draftItem(item).decision === filter));
    return matches && (!query || [order.recipient, order.phone, order.cleanedName, order.originalName, order.optionName, order.orderId, order.internalId,
      ...(order.units || []).flatMap(unit => [unit.label, unit.orderId, unit.productOrderId, unit.dispatchNumber, unit.trackingNumber]),
      ...order.trackingNumbers, ...(order.productOrderIds || []), ...orderCases.map(review => review.trackingNumber), ...linked.map(item => item.productOrderId)]
      .join(' ').toLocaleLowerCase().includes(query));
  });
  const fragment = document.createDocumentFragment(), placedReviews = new Set();
  for (const group of orderGroups(orders)) {
    fragment.append(groupHeading(group, 5));
    for (const order of group.orders) {
    const linked = current.items.filter(item => order.itemIds.includes(item.id)), readonly = readOnlyOrder(order), row = element('tr', undefined, matchClass(order.state));
    const orderCases = orderReviews.get(order);
    const linkedCases = orderCases.filter(review => resolvedReviews.has(review.key));
    const addressCases = readonly ? [] : orderCases.filter(review => !resolvedReviews.has(review.key) && !placedReviews.has(review.key));
    const addressRow = addressCases.length > 0, cell = () => element(addressRow ? 'div' : 'td');
    row.classList.toggle('is-excluded', order.state === 'excluded');
    row.classList.toggle('combined-order', linked.length > 1);
    const recipient = cell(); recipient.append(element('strong', order.recipient || '수취인 정보 없음')); if (order.phone) recipient.append(element('small', order.phone));
    const prior = order.units?.find(u => u.carriedOver);
    if (prior) {
      const link = element('button', '이월 · 원래 작업 보기', 'text-button');
      link.type = 'button';
      link.addEventListener('click', () => { if (!busy && allowDiscard()) loadRun(prior.originRunId); });
      recipient.append(link);
    }
    for (const number of order.nonNaverDispatch ? order.productOrderIds || [] : linked.map(item => item.productOrderId)) recipient.append(element('small', number));
    if (!addressRow) appendExportChoice(recipient, order, linked);
    const product = cell(); product.append(element('strong', order.cleanedName || order.originalName || '상품명 미정리'));
    const labels = [...new Set((order.units || []).map(unit => unit.label))];
    product.append(element('small', labels.join(' · ') || orderChannels(order)));
    if (['naver_only', 'saved_product'].includes(order.sourceType) && order.optionName && order.optionName !== order.cleanedName) product.append(element('small', `선택 옵션: ${order.optionName}`));
    const location = sourceLocation(order.source);
    const sources = [...new Set(linked.map(sourceDescription))].filter(Boolean);
    if (location && !sources.some(source => source.includes(location))) sources.push(location);
    const details = element('details');
    details.append(element('summary', '주문 원본'), element('p', sources.join('\n') || (order.internalId ? `내부 출고번호: ${order.internalId}` : order.reason || '연결된 자료가 없습니다.')));
    for (const candidate of linkedCases) details.append(addressComparison(candidate));
    product.append(details);
    if (readonly && order.originalOrder) {
      const original = order.originalOrder, history = element('details'); history.append(element('summary', '당시 매칭 이력'));
      const warnings = current.issues.filter(issue => (original.issues || []).includes(issue.key));
      history.append(element('p', [matchLabel(original.state), original.reason, ...(original.trackingNumbers || []), ...warnings.map(issue => issue.message)].filter(Boolean).join('\n')));
      product.append(history);
    }
    const tracking = cell();
    const manual = (current.manualTracking?.groups || []).find(group => linked.some(item => item.productOrderId === group.productOrderId));
    if (readonly) for (const number of order.trackingNumbers) tracking.append(element('strong', number));
    else tracking.append(trackingChoices(order, linked));
    if (!order.trackingNumbers.length) tracking.append(element('span', manual ? '적용 송장 미확정' : order.state === 'not_matched' ? '송장 매칭 전' : '대응 송장 없음'));
    if (!readonly && manual) {
      const button = element('button', '실제 송장 확인', 'manual-tracking-button'); button.type = 'button';
      button.setAttribute('aria-label', `${manual.recipient || order.recipient} 실제 송장 확인`);
      button.addEventListener('click', () => openManualTracking(manual)); tracking.append(button);
    }
    appendDownloadTime(tracking, order.nonNaverDispatch ? order.units || [] : linked);
    const history = shipmentHistory(linked, order.courierRows); if (history) tracking.append(history);
    const review = cell();
    const statuses = orderReviewStatuses(order, linked);
    if (order.nonNaverDispatch) for (const unit of order.units || []) {
      if (unit.state === 'registered' || needsChannelReview(unit)) {
        const tone = { registered: 'is-registered', cancelled: 'is-canceled', returned: 'is-returned' }[unit.state] || 'needs-review';
        statuses.push({ label: channelStates[unit.state] || '확인 필요', tone, item: unit });
      }
    }
    const tone = statuses[0]?.tone;
    if (tone && statuses.every(status => status.tone === tone)) row.classList.add(tone);
    for (const { label, tone, item } of statuses) {
      if (statuses.length > 1 && item?.productOrderId) review.append(element('small', item.productOrderId));
      review.append(element('span', label, `match-state invoice-review-status ${tone}`));
      if (item?.registrationNote && item.registrationNote !== label) review.append(element('small', item.registrationNote, 'match-reason'));
      if (item?.naverRegistration?.matches === false) appendRegistrationComparison(review, item.trackingNumber, item.naverRegistration);
    }
    if (!statuses.length && hasLinkedTracking(order)) {
      review.append(element('span', matchLabel('ready'), 'match-state invoice-review-status is-linked'));
    }
    if (readonly) {
      const latest = order.latestStatus || {};
      if (latest.runId) {
        const link = element('button', `${latest.processingDate || ''} 처리 내역`, 'text-button'); link.type = 'button';
        link.addEventListener('click', () => { if (!busy && allowDiscard()) loadRun(latest.runId); }); review.append(link);
      }
      if (order.reason && !statuses.some(status => status.label === order.reason || status.item?.registrationNote === order.reason)
        && !['ready', 'complete', 'external_registered'].includes(order.state)) review.append(element('small', order.reason, 'match-reason'));
    } else {
      const registrationConcern = linked.some(item => item.registrationState === 'conflict' || item.registrationRecheck && !item.statusFresh);
      const warnings = warningsForOrder(order).filter(issue => issue.kind !== 'registration_recheck' || !registrationConcern);
      const active = warnings.filter(issue => !issue.resolved || issue.blocking);
      const recorded = warnings.filter(issue => issue.resolved && !issue.blocking);
      const showReason = !statuses.length && !['ready', 'complete'].includes(order.state) && (!registrationConcern || active.length);
      if (showReason) review.append(element('span', matchLabel(order.state), `match-state ${matchClass(order.state)}`));
      if (showReason && !warnings.length && order.reason) review.append(element('small', order.reason, 'match-reason'));
      if (linked.length || recorded.length) {
        const reviewDetails = element('div');
        details.open = linked.some(item => itemChanges.has(String(item.id))) || recorded.some(issue => issueChanges.has(issue.key));
        reviewDetails.append(element('strong', '검토 내역'));
        for (const item of linked) {
          if (linked.length > 1) reviewDetails.append(element('small', `상품주문번호 ${item.productOrderId}`));
          reviewDetails.append(reviewControls(item));
        }
        appendWarnings(reviewDetails, recorded);
        details.append(reviewDetails);
      }
      appendWarnings(review, active, Boolean(manual));
    }
    const registration = cell();
    if (order.nonNaverDispatch) {
      if (!order.units?.length) registration.append(element('small', '—'));
    }
    else if (readonly && (order.latestStatus?.readonly || !linked.length)) {
      const state = order.latestStatus?.registrationState || 'unchecked', complete = ['complete','external_registered'].includes(order.state);
      const products = (order.latestStatus?.products || []).filter(product => product.naverRegistration);
      const claim = products.length === 1 && confirmedClaimLabel(products[0].naverRegistration);
      const label = ['canceled','returned'].includes(order.state) ? matchLabel(order.state) : complete ? '등록 확인 완료'
        : state === 'pending' ? '등록 미확인' : registrationLabels[state] || matchLabel(order.state);
      const tone = products.length === 1 ? claimTone(products[0].naverRegistration) : '';
      registration.append(element('span', claim || label, `registration-badge ${tone || (claim ? 'conflict' : complete ? 'registered' : state)}`));
      if (!products.length && order.latestStatus?.checkedAt) registration.append(element('small', `조회 ${formatTime(order.latestStatus.checkedAt)}`));
      for (const product of products) {
        if (products.length > 1) {
          registration.append(element('small', product.productOrderId));
          const productClaim = confirmedClaimLabel(product.naverRegistration);
          if (productClaim) registration.append(element('span', productClaim, `registration-badge ${claimTone(product.naverRegistration) || 'conflict'}`));
        }
        appendRegistrationComparison(registration, product.appliedTrackingNumber, product.naverRegistration, products.length > 1);
      }
    } else {
      for (const item of linked) appendItemRegistration(registration, item, linked.length > 1);
      if (!linked.length) registration.append(element('small', order.state === 'not_matched' ? '매칭 전' : '등록 대상 미연결'));
    }
    appendChannelStatus(registration, review, order);
    if (addressRow) {
      row.classList.add('invoice-address-order', 'needs-review');
      const wideCell = element('td'), content = element('div', undefined, 'invoice-address-order-content'); wideCell.colSpan = 5;
      for (const candidate of addressCases) {
        placedReviews.add(candidate.key);
        content.append(renderAddressReview(candidate));
      }
      const details = element('details', undefined, 'invoice-address-review-details'), context = element('div', undefined, 'invoice-address-order-context');
      details.open = linked.some(item => itemChanges.has(String(item.id))) || (order.issues || []).some(key => issueChanges.has(key))
        || linked.some(item => registrationPrecheck(item) !== 'unchecked')
        || (current.trackingReview?.groups || []).some(group => trackingChanges.has(group.key) && group.itemIds.some(id => order.itemIds.includes(id)));
      context.append(recipient, product, tracking, review, registration);
      details.append(element('summary', '주문·검토 상세'), context);
      content.append(details); wideCell.append(content); row.append(wideCell);
    } else row.append(recipient, product, tracking, review, registration);
    fragment.append(row);
    }
  }
  $('item-rows').replaceChildren(fragment); $('items-empty').hidden = Boolean(orders.length);
  refreshExportSelection();
  $('visible-count').textContent = `표시 ${count(orders.length)} / ${count(allOrders.length)}행 · 원본 작업별 표시 · 합배송은 한 행에 여러 상품주문 표시`;
  renderOutsideTarget();
  renderUnmatched();
}
function renderOutsideTarget() {
  const relatedRows = new Set((current.orders || []).flatMap(order => [order.rowId,
    ...(order.sourceType === 'saved_product' ? current.items.filter(item => order.itemIds.includes(item.id))
      .flatMap(item => (item.sourceRows || []).map(source => source.rowId)) : [])]));
  const orders = [...(current.currentOutsideOrders || current.outsideOrders || [])], represented = new Set([...relatedRows, ...orders.map(order => order.rowId)]);
  for (const order of previewOrders) if (!represented.has(order.rowId)) orders.push(order);
  const fragment = document.createDocumentFragment(), states = {};
  for (const order of orders) states[order.state] = (states[order.state] || 0) + 1;
  $('outside-target-section').hidden = scopeUnavailable() || !orders.length;
  $('outside-target-count').textContent = `${count(orders.length)}행`;
  const unverified = orders.length - ['external_registered', 'pending', 'canceled', 'returned', 'attention', 'naver_not_applicable', 'exchange'].reduce((sum, state) => sum + (states[state] || 0), 0);
  $('outside-target-summary').textContent = [states.external_registered && `네이버 등록 확인 ${count(states.external_registered)}`,
    states.pending && `발송대기 ${count(states.pending)}`, states.canceled && `취소 ${count(states.canceled)}`,
    states.returned && `반품 ${count(states.returned)}`, states.attention && `상태 확인 필요 ${count(states.attention)}`,
    states.naver_not_applicable && `네이버 조회 대상 아님 ${count(states.naver_not_applicable)}`,
    states.exchange && `맞교환 ${count(states.exchange)}`,
    unverified && `미확인 ${count(unverified)}`].filter(Boolean).join(' · ');
  $('outside-target-summary').classList.toggle('needs-attention', Boolean(states.pending || states.attention || unverified));
  for (const group of orderGroups(orders)) {
    fragment.append(groupHeading(group, 4));
    for (const order of group.orders) {
    const row = element('tr', undefined, matchClass(order.state)), recipient = element('td'), product = element('td'), status = element('td');
    recipient.append(element('strong', order.recipient || '수취인 정보 없음'));
    if (order.orderId) recipient.append(element('small', order.orderId));
    product.append(element('strong', order.cleanedName || order.originalName || '상품명 미정리'));
    product.append(element('small', orderChannels(order)));
    status.append(element('span', outsideLabels[order.state] || '등록 여부 미확인', `match-state ${matchClass(order.state)}`));
    for (const number of order.trackingNumbers || []) status.append(element('small', number));
    if (order.reason && order.reason !== outsideLabels[order.state] && order.state !== 'pending') status.append(element('small', order.reason));
    if (order.checkedAt) status.append(element('small', `조회 ${formatTime(order.checkedAt)}`));
    row.append(recipient, product, element('td', sourceLocation(order.source), 'source-location'), status);
    fragment.append(row);
    }
  }
  $('outside-target-rows').replaceChildren(fragment);
}
function renderUnmatched() {
  const reviews = displayedAddressReviews();
  const represented = new Set((current.knownDispatchOrders || []).flatMap(order => order.courierRowKeys || []));
  const unmatched = scopeUnavailable() ? [] : (current.unmatchedCouriers || []).filter(courier => !represented.has(courier.key) && !reviews.some(review => {
    if (!review.internalId || review.internalId !== courier.internalId || review.trackingNumber !== courier.trackingNumber) return false;
    const source = courier.source || courier;
    return ['fileHash', 'sourceFile', 'sourceSheet', 'sourceRow'].every(key =>
      review.source?.[key] == null || source[key] == null || review.source[key] === source[key]);
  }));
  const fragment = document.createDocumentFragment();
  for (const courier of unmatched) {
    const state = courier.trackingLinked ? 'ready' : courier.state;
    const row = element('tr', undefined, matchClass(state)), location = element('td'), recipient = element('td');
    location.append(element('small', sourceLocation(courier.source || courier), 'source-location'));
    recipient.append(element('strong', courier.recipient || '수취인 정보 없음')); if (courier.phone) recipient.append(element('small', courier.phone));
    recipient.append(element('small', salesChannels(courier.channels || courier.providers || [])));
    const internal = element('td', courier.internalId || '번호 없음'), tracking = element('td', courier.trackingNumber || '번호 없음'), status = element('td');
    status.append(element('span', matchLabel(state), `match-state ${courier.trackingLinked ? 'invoice-review-status is-linked' : matchClass(state)}`));
    if (!courier.trackingLinked) {
      const warnings = warningsForCourier(courier);
      for (const text of new Set(warnings.length ? warnings.map(issue => issue.message) : [courier.reason])) {
        if (text) status.append(element('small', text, 'match-reason'));
      }
    }
    row.append(location, recipient, internal, tracking, status); fragment.append(row);
  }
  $('unmatched-rows').replaceChildren(fragment); $('unmatched-section').hidden = !unmatched.length; $('unmatched-count').textContent = `원본 ${count(unmatched.length)}행`;
}

function onlyKnownNonNaverBoxes(data) {
  const couriers = data.unmatchedCouriers || [];
  return !data.scopeRequired && !data.rematchRequired && data.summary?.total === 0 && !data.items.length && !data.orders?.length
    && !data.currentOrders?.length && couriers.length > 0 && couriers.every(courier => {
      const providers = courier.providers || courier.channels || [];
      return courier.state === 'unsupported_mall' && providers.length > 0
        && providers.every(provider => provider === 'manual' || provider === 'coupang')
        && courier.dispatchBoxes?.some(box => Number.isSafeInteger(box.id) && box.id > 0);
    });
}

function renderChannelSummary(connected, missing, complete) {
  const units = dispatchGroup?.units || [], active = units.length > 0;
  $('registration-section').hidden = !active && $('naver-result-section').hidden;
  $('registration-title').textContent = active ? '판매채널 송장 등록 상태' : '네이버 송장 등록 상태';
  $('registration-tip').textContent = active ? '등록 상태 확인 후 표시된 미등록 건만 선택할 수 있습니다.' : '등록용 엑셀에는 네이버 미등록으로 확인된 주문만 들어갑니다.';
  $('invoice-metrics').setAttribute('aria-label', active ? '판매채널 등록 집계' : '네이버 상품주문 집계');
  $('total-label').textContent = active ? '판매채널 등록 대상' : '네이버 상품주문';
  $('ready-label').textContent = active ? '송장 연결' : '확인한 주문과 연결';
  $('attention-label').textContent = active ? '확인 필요' : '자료 없는 상품주문';
  if (!active) return;
  const separate = separateNaverCheck(current);
  $('total-count').textContent = count(units.length + (separate ? current.items.length : 0));
  $('ready-count').textContent = count(units.filter(unit => unit.trackingNumber).length + (separate ? connected : 0));
  $('attention-count').textContent = count(units.filter(needsChannelReview).length + (separate ? missing : 0));
  $('registered-count').textContent = count(units.filter(unit => unit.state === 'registered').length + (separate ? complete : 0));
  $('naver-result-note').hidden = true;
  const totals = salesAccounts.map(account => {
    const total = units.filter(unit => unit.accountId === account.id).length;
    return total ? account.label + ' ' + count(total) + '건' : '';
  }).filter(Boolean);
  if (separate) totals.unshift('네이버 ' + count(current.items.length) + '건');
  const prior = units.filter(u => u.carriedOver);
  if (prior.length) totals.push('이월 ' + count(prior.length) + '건 포함 · 상차한 건만 체크하세요');
  $('match-date-summary').textContent = totals.join(' · ');
  const states = Object.entries(channelStates).map(([state, label]) => {
    const total = units.filter(unit => unit.state === state).length;
    return total ? label + ' ' + count(total) : '';
  }).filter(Boolean).join(' · ');
  const result = $('registration-result');
  result.textContent = separate ? '네이버 · ' + result.textContent + '\n' + [...new Set(units.map(unit => unit.label))].join(' · ') + ' · ' + states : states;
  if (!separate && !current.run.statusCheckedAt) $('last-check').textContent = '';
}
async function showRun(data, { keepAddressReviewDrafts = false, group } = {}) {
  data.rematchRequired ??= !data.run.matchingVersion;
  const previous = current?.run.id === data.run.id ? dispatchGroup : null;
  dispatchGroup = null;
  $('channel-error').hidden = true;
  if (salesAccounts.length && !data.scopeRequired && !data.rematchRequired) {
    try { dispatchGroup = group || await api('/api/invoice-groups/' + data.run.id + '?includeCarryover=true'); }
    catch (error) {
      $('channel-error').hidden = false;
      $('channel-error').textContent = '판매채널 송장 등록 정보를 다시 불러와 주세요. ' + error.message;
    }
  }
  if (current?.run.id !== data.run.id) {
    heldAddressReviews.clear(); omittedExports.clear();
  }
  // 다른 작업에서 넘어온 상자는 사용자가 상차를 확인한 뒤에만 선택한다.
  for (const unit of dispatchGroup?.units || []) if (unit.carriedOver &&
      !previous?.units.some(u => u.carriedOver && u.id === unit.id && u.trackingNumber === unit.trackingNumber && selectableUnit(u))) {
    omittedExports.add(unitKey(unit));
  }
  if (keepAddressReviewDrafts) rebaseAddressReviewDrafts(data);
  else { itemChanges.clear(); issueChanges.clear(); trackingChanges.clear(); addressReviewFeedback(''); }
  current = data; $('upload-section').hidden = false; $('preview-section').hidden = true; $('run-section').hidden = false;
  $('naver-result-section').hidden = !channelFileTargets().length &&
    (onlyKnownNonNaverBoxes(data) || Boolean(dispatchGroup?.units.length && !data.items.length && !data.run.fileCreatedAt));
  $('naver-result-note').hidden = !$('naver-result-section').hidden;
  $('saved-naver-password').value = '';
  renderPreview();
  const collected = data.run.targetSource === 'collected_orders';
  const dates = [...new Set([...(data.batches || []).map(batch => workDate(batch.createdAt)), ...data.items.map(item => item.sourceDate).filter(Boolean)])].sort();
  $('source-message').textContent = `처리 날짜 ${data.run.sourceDate || selectedSourceDate} · ${dates.length ? `원본 날짜 ${dates.join(' · ')}` : '연결된 저장 원본 없음'} · ${collected ? '저장한 출고 상자 기준' : '네이버 파일 기준'}`;
  $('outside-target-title').textContent = collected ? '이번 송장 매칭에 포함되지 않은 관련 주문' : '이번 네이버 파일에 없는 관련 주문';
  const unavailable = scopeUnavailable();
  $('saved-files').hidden = unavailable && !data.run.rematchAvailable; $('import-form').hidden = !unavailable && !data.rematchRequired;
  $('saved-file-list').textContent = (data.files || []).map(file => `${file.kind === 'naver' ? '① 네이버' : '③ 택배사'}: ${file.name}`).join('\n');
  $('scope-note').hidden = !unavailable && !data.rematchRequired; $('scope-note').textContent = data.run.rematchAvailable
    ? '이전 매칭 결과입니다. 저장 원본으로 다시 매칭할 수 있습니다.'
    : data.scopeRequired ? '이전 결과는 매칭 범위가 없어 사용할 수 없습니다. 왼쪽 날짜를 선택한 뒤 파일을 다시 매칭해 주세요.'
    : unavailable ? '현재 실행 중인 system0 서버가 이전 버전입니다. 서버를 재시작한 뒤 새 송장 처리를 시작해 주세요.'
    : '이전 방식으로 매칭한 내역입니다. 출고 등록된 주문은 로젠 출력완료 파일로 다시 매칭할 수 있습니다.';
  $('run-title').textContent = '송장 매칭 결과';
  const fileSummary = (data.files || []).map(file => `${file.kind === 'naver' ? '①' : '③'} ${file.name}`).join(' · ');
  const providers = [...new Set(dispatchGroup?.units.map(unit => unit.label))];
  if (!providers.length || separateNaverCheck(data)) providers.unshift('네이버 스마트스토어');
  $('run-description').textContent = `${formatTime(data.run.createdAt)} · ${providers.join(' · ')} · ${data.run.carrierName || ''}\n${fileSummary || '선택한 확인한 주문 작업 기준으로 연결한 결과입니다.'}${data.run.generatedAt ? `\n파일 생성: ${formatTime(data.run.generatedAt)} · 네이버 등록 상태는 별도로 확인합니다.` : ''}`;
  const currentSummary = data.currentSummary || data.summary;
  const connected = currentSummary.connected ?? data.items.filter(item => item.sourceRows?.length).length;
  $('total-count').textContent = count(data.items.length); $('ready-count').textContent = count(connected);
  const sameDate = data.summary.selectedDate ?? data.items.filter(item => item.sourceDate === selectedSourceDate).length;
  const otherDate = data.summary.otherDate ?? data.items.filter(item => item.sourceDate && item.sourceDate !== selectedSourceDate).length;
  const unknownDate = data.summary.unknownDate ?? data.items.filter(item => !item.sourceDate).length;
  $('match-date-summary').textContent = `선택한 날짜 ${count(sameDate)}건 + 다른 날짜 ${count(otherDate)}건${unknownDate ? ` + 원본 날짜 확인 필요 ${count(unknownDate)}건` : ''} = 이번 처리 대상 ${count(data.items.length)}건`;
  const missing = currentSummary.missingSaved ?? data.items.filter(item => !item.sourceRows?.length).length;
  const complete = data.currentSummary?.complete ?? data.items.filter(item => item.registrationState === 'complete' && item.statusFresh).length;
  $('attention-count').textContent = count(missing); $('registered-count').textContent = count(complete);
  $('naver-missing-note').hidden = !missing;
  $('naver-missing-note').textContent = `이번 네이버 주문 중 ${count(missing)}건에 대응하는 저장 주문 자료가 없습니다. 아래 첫 그룹에서 송장 누락 여부를 확인하세요. 보류·제외된 상품주문은 엑셀에 포함하지 않습니다.`;
  const checkedAt = (data.currentOrders || []).map(order => order.latestStatus?.checkedAt).filter(Boolean).sort().at(-1) || data.run.statusCheckedAt;
  $('last-check').textContent = checkedAt ? `마지막 등록 조회: ${formatTime(checkedAt)}` : dispatchGroup?.units.length ? '' : '아직 네이버 등록 상태를 조회하지 않았습니다.';
  renderRegistrationResult();
  renderChannelSummary(connected, missing, complete);
  renderIssues(); if (unavailable) $('issues-section').hidden = true; renderItems(); renderHistory(); refreshControls();
  loadArchivedFiles(data.run);
}
async function loadRun(id, { preserveDate = false } = {}) {
  setBusy(true); message('송장 매칭 결과를 불러오고 있습니다.');
  try {
    const data = await api(`/api/invoices/${encodeURIComponent(id)}`);
    if (failedRegistrationRunId === data.run.id) failedRegistrationRunId = null;
    const date = preserveDate ? selectedSourceDate : data.run.sourceDate || workDate(data.batches?.[0]?.createdAt || data.run.createdAt);
    if (!previewReady || date !== selectedSourceDate) { $('source-date').value = date; await loadSourceDate({ discardConfirmed: true, restoreSaved: false }); setBusy(true); }
    await showRun(data); message('');
  }
  catch (error) { message(error.message, true); }
  finally { setBusy(false); }
}
async function importFiles(event) {
  event.preventDefault(); if (busy || !$('import-form').reportValidity()) return;
  if (!previewReady) { message('날짜별 주문 조회가 끝난 뒤 매칭해 주세요.', true); return; }
  const form = new FormData($('import-form')); form.set('sourceDate', selectedSourceDate);
  form.set('deliveryCompanyCode', 'KGB');
  setBusy(true); message('송장 매칭 중…');
  try {
    const data = await api('/api/invoices/import', { method: 'POST', body: form });
    await showRun(data);
    message('');
    await loadHistory();
  }
  catch (error) { message(error.message, true); }
  finally { setBusy(false); }
}
async function rematchSavedFiles(event) {
  event.preventDefault();
  if (busy || isDirty() || !current?.run.rematchAvailable) return;
  const password = $('saved-naver-password'), naverPassword = password.value;
  const runId = current.run.id;
  password.value = '';
  setBusy(true); message('저장 원본으로 송장을 다시 매칭하고 있습니다.');
  try {
    const next = await api(`/api/invoices/${runId}/rematch`, invoiceActionOptions(naverPassword ? { naverPassword } : {}));
    await showRun(next); message(next.run.id === runId ? '저장 원본의 매칭 결과가 기존 작업과 같습니다.' : '저장 원본으로 다시 매칭했습니다.');
    await loadHistory();
  } catch (error) { message(error.message, true); }
  finally { setBusy(false); }
}
async function saveReview() {
  if (busy || !current || !isDirty()) return;
  const resolutions = [...issueChanges.values()];
  if (resolutions.some(issue => !issue.resolved && issue.note.trim())) { message('메모를 입력한 경고의 확인란도 선택해 주세요.', true); return; }
  const choices = [...trackingChanges.values()];
  if (choices.some(choice => !choice.trackingNumber || !['replace', 'split', 'assign'].includes(choice.mode))) {
    message('적용 송장과 교체·분할 상자 처리 방식을 모두 선택해 주세요.', true); return;
  }
  if (choices.some(choice => !choice.acknowledgeOriginal && current.trackingReview.groups.find(group => group.key === choice.key)
    ?.candidates.some(candidate => candidate.trackingNumber === choice.trackingNumber && candidate.referenceOnly))) {
    message('상자에 붙인 원송장을 확인한 뒤 저장해 주세요.', true); return;
  }
  const body = { changes: [...itemChanges.values()], issueResolutions: resolutions.filter(issue => issue.resolved)
    .map(({ key, note, addressConfirmed }) => ({
      key, note, ...(addressConfirmed && !current.issues.find(issue => issue.key === key)?.addressConfirmed ? { addressConfirmed: true } : {}),
    })) };
  let next = current, trackingSaved = false, reviewSaved = false;
  setBusy(true); message('검토 내용을 저장하고 있습니다.');
  try {
    if (choices.length) {
      next = await api(`/api/invoices/${current.run.id}/tracking`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.viewVersion, choices }) });
      trackingSaved = true; trackingChanges.clear();
      body.changes = body.changes.map(change => change.decision === current.items.find(item => item.id === change.id)?.decision
        ? { ...change, decision: next.items.find(item => item.id === change.id)?.decision || change.decision } : change);
    }
    body.issueResolutions = body.issueResolutions.filter(issue => next.issues.some(value => value.key === issue.key));
    if (body.changes.length || body.issueResolutions.length) {
      next = await api(`/api/invoices/${next.run.id}/items`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, expectedVersion: next.viewVersion }) });
    }
    reviewSaved = true;
    await showRun(next); message('검토 내용을 저장했습니다.'); await loadHistory();
  } catch (error) {
    if (trackingSaved && !reviewSaved && (body.changes.length || body.issueResolutions.length)) {
      await showRun(next);
      for (const change of body.changes) itemChanges.set(String(change.id), change);
      for (const issue of resolutions) if (next.issues.some(value => value.key === issue.key)) issueChanges.set(issue.key, issue);
      renderItems(); renderIssues(); refreshControls();
    }
    message(reviewSaved ? `검토 내용은 저장되었습니다. ${error.message}` : trackingSaved ? `송장 선택은 저장되었습니다. ${error.message}` : error.message, true);
  }
  finally { setBusy(false); }
}
async function replaceCurrentTracking() {
  if (busy || !current || isDirty()) return;
  const choices = replacementChoices();
  if (!choices.length) return;
  const groups = current.trackingReview.groups.filter(group => choices.some(choice => choice.key === group.key));
  const products = new Set(groups.flatMap(group => group.productOrderIds));
  const targets = groups.map(group => `${group.recipient || group.internalId} → ${group.replacementTrackingNumber}`).join('\n');
  if (!window.confirm(`이번 파일의 송장으로 내부 출고 ${count(groups.length)}건 · 상품주문 ${count(products.size)}건을 교체할까요?\n\n${targets}\n\n이전 송장은 이력으로 남습니다.`)) return;
  setBusy(true); message('이번 파일의 송장으로 교체하고 있습니다.');
  try {
    const next = await api(`/api/invoices/${current.run.id}/tracking`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: current.viewVersion, choices }) });
    await showRun(next);
    message(`송장을 교체했습니다.${next.trackingReview.pendingCount ? ` 선택 남음 ${count(next.trackingReview.pendingCount)}건` : ''}`);
    await loadHistory();
  } catch (error) { message(error.message, true); }
  finally { setBusy(false); }
}
async function downloadRegistrationExcel(target) {
  if (busy || isDirty() || !current || failedRegistrationRunId === current.run.id) return;
  const account = channelFileTargets().find(a => a.id === target.id);
  if (!account && target.provider !== 'naver') return;
  const label = target.label;
  const productOrderIds = account ? [] : selectedExportIds(target.id);
  const unitIds = account ? selectedFileUnits(account.id).map(u => u.id) : [];
  if (account ? !unitIds.length : !canExportRegistration() || !productOrderIds.length) return;
  let downloadStarted = false;
  setBusy(true); message(label + ' 등록용 엑셀을 만들고 있습니다.');
  try {
    const base = `/api/invoices/${current.run.id}`, expectedVersion = current.viewVersion;
    const options = { cache: 'no-store', signal: AbortSignal.timeout(60000) };
    let response;
    if (account) {
      response = await fetch('/api/invoice-groups/' + current.run.id + '/registration-file', {
        ...options, ...invoiceActionOptions({ accountId: account.id, unitIds, version: dispatchGroup.version }),
      });
    } else if (productOrderIds.length === current.fileActions.pendingCount) {
      response = await fetch(base + '/file', { ...options, ...invoiceActionOptions({ mode: 'export', expectedVersion }) });
    } else {
      const result = await api(base + '/additional-files', invoiceActionOptions({ mode: 'pending', expectedVersion, productOrderIds }));
      if (!result.file || result.skipped.length) throw new Error('선택한 주문의 상태가 변경됐습니다. 결과를 새로고침해 주세요.');
      response = await fetch(`${base}/additional-files/${result.file.id}`, options);
    }
    if (!response.ok) throw invoiceApiError(await response.json(), '엑셀을 만들지 못했습니다.');
    const blob = await response.blob(), url = URL.createObjectURL(blob), link = element('a');
    const disposition = response.headers.get('content-disposition') || '', match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    link.href = url; link.download = match ? decodeURIComponent(match[1]) : `${label}_송장등록_${workDate(current.run.createdAt)}.xlsx`;
    document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000);
    downloadStarted = true; await showRun(await api(`/api/invoices/${current.run.id}`)); showRecentHistory = true; await loadHistory();
    message(label + ' 등록용 엑셀을 만들었습니다.');
  } catch (error) { message(downloadStarted ? `엑셀 다운로드 요청은 완료했지만 생성 내역을 갱신하지 못했습니다. 왼쪽 새로고침으로 확인해 주세요.\n${error.message}` : error.message, true); }
  finally { setBusy(false); }
}

const manualModes = { separate: '분리 배송', combined: '합포장', replace: '재출력 교체', split: '분할 상자 · 대표 송장' };
function invoiceActionOptions(body) {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}
function actionSelect(label, placeholder, options) {
  const field = element('label', label), select = element('select');
  select.add(new Option(placeholder, ''));
  for (const [value, name] of options) select.add(new Option(name, value));
  field.append(select); return { field, select };
}
function invoiceActionDialog({ title, fields, path, getBody, preview, applyLabel, applied }) {
  const dialog = $('invoice-action-dialog'), form = $('invoice-action-form'), editor = $('invoice-action-fields'),
    previewArea = $('invoice-action-preview'), error = $('invoice-action-error'), submit = $('invoice-action-submit'), back = $('invoice-action-back');
  const runId = current.run.id, expectedVersion = current.viewVersion;
  let reviewed = null;
  const reset = () => {
    reviewed = null; editor.hidden = false; previewArea.hidden = true; error.hidden = true; back.hidden = true;
    submit.textContent = '미리보기'; delete submit.dataset.locked; refreshControls();
  };
  $('invoice-action-title').textContent = title; editor.replaceChildren(fields); reset();
  back.onclick = reset;
  form.onsubmit = async event => {
    event.preventDefault();
    if (busy || submit.disabled) return;
    error.hidden = true; setBusy(true);
    try {
      const body = reviewed || { expectedVersion, ...getBody() };
      const result = await api(`/api/invoices/${runId}/${path}`, invoiceActionOptions({ ...body, validateOnly: !reviewed }));
      if (reviewed) {
        dialog.close(); await applied(result); return;
      }
      const { content, canApply } = preview(result);
      reviewed = { ...body, expectedVersion: result.viewVersion };
      previewArea.replaceChildren(content); editor.hidden = true; previewArea.hidden = false; back.hidden = false;
      submit.textContent = applyLabel; submit.dataset.locked = String(!canApply);
    } catch (failure) { error.textContent = failure.message; error.hidden = false; }
    finally { setBusy(false); }
  };
  dialog.showModal();
}
function productActionLabel(item) {
  const name = [item.productName, item.optionName].filter(Boolean);
  return [...new Set(name)].concat(item.productOrderId).join(' · ');
}
function openManualTracking(group) {
  if (busy || isDirty() || !current) return;
  const groups = current.manualTracking.groups.filter(value => value.productOrderId === group.productOrderId
    || group.orderId && value.orderId === group.orderId);
  const fields = document.createDocumentFragment();
  const entries = groups.map(entry => {
    const item = element('fieldset', undefined, 'invoice-action-item'), companions = element('div', undefined, 'invoice-action-fields');
    item.append(element('legend', productActionLabel(entry)));
    if (entry.trackingNumber) item.append(element('small', `현재 송장 ${entry.trackingNumber}`));
    const candidates = entry.candidates.filter(candidate => candidate.valid !== false);
    const number = actionSelect('적용 송장', '송장 선택', candidates.map(candidate => [candidate.trackingNumber,
      [candidate.trackingNumber, candidate.sources?.[0]?.sourceRow ? `원본 ${candidate.sources[0].sourceRow}행` : '',
        candidate.valid === null ? '사용 여부 확인 필요' : ''].filter(Boolean).join(' · ')]));
    const mode = actionSelect('배송 방식', '방식 선택', (entry.modes || Object.keys(manualModes)).map(value => [value, manualModes[value]]));
    const pair = element('div', undefined, 'invoice-action-fields'); pair.append(number.field, mode.field);
    let related = [];
    const showCompanions = () => {
      const selected = candidates.find(candidate => candidate.trackingNumber === number.select.value);
      related = !selected || !mode.select.value ? [] : candidates.filter(candidate => candidate.internalId === selected.internalId
        && candidate.trackingNumber !== selected.trackingNumber).map(candidate => {
        const options = [['unused', '미사용 확인']];
        if (mode.select.value === 'split') options.unshift(['used', '추가 상자에 사용']);
        return { number: candidate.trackingNumber, ...actionSelect(candidate.trackingNumber, '사용 여부 미확인', options) };
      });
      companions.replaceChildren(...related.map(value => value.field));
    };
    number.select.addEventListener('change', showCompanions); mode.select.addEventListener('change', showCompanions);
    item.append(pair, companions); fields.append(item);
    return {
      read() {
        const trackingNumber = number.select.value, selectedMode = mode.select.value;
        if (!trackingNumber && !selectedMode) return null;
        if (!trackingNumber || !selectedMode) throw new Error(`${entry.productOrderId}의 적용 송장과 배송 방식을 선택해 주세요.`);
        return { productOrderId: entry.productOrderId, trackingNumber, mode: selectedMode,
          usedTrackingNumbers: related.filter(value => value.select.value === 'used').map(value => value.number),
          unusedTrackingNumbers: related.filter(value => value.select.value === 'unused').map(value => value.number) };
      },
    };
  });
  invoiceActionDialog({ title: `${group.recipient || '상품주문'} 실제 송장 확인`, fields, path: 'confirm-tracking',
    getBody() {
      const resolutions = entries.map(entry => entry.read()).filter(Boolean);
      if (!resolutions.length) throw new Error('실제 사용한 송장을 하나 이상 선택해 주세요.');
      return { resolutions };
    },
    preview(result) {
      const content = element('ul');
      for (const confirmed of result.confirmations) {
        const extras = (confirmed.usedTrackingNumbers || []).join(', '), unused = (confirmed.unusedTrackingNumbers || []).join(', ');
        content.append(element('li', `${productActionLabel(confirmed)}\n${confirmed.previousTrackingNumber || '미확정'} → ${confirmed.trackingNumber} · ${manualModes[confirmed.mode]}${extras ? `\n추가 상자 ${extras}` : ''}${unused ? `\n미사용 ${unused}` : ''}`));
      }
      return { content, canApply: result.changed > 0 };
    }, applyLabel: '실제 송장 확정', async applied(result) {
      await showRun(result); message(`상품주문 ${count(result.changed)}건의 실제 송장을 확정했습니다.`);
    },
  });
}

function additionalFileLink(runId, file, text = file.filename) {
  const link = element('a', text);
  link.href = `/api/invoices/${runId}/additional-files/${file.id}`; link.download = file.filename;
  return link;
}
let archivedFilesRequest = 0;
async function loadArchivedFiles(run, open = false) {
  const request = ++archivedFilesRequest, history = $('invoice-file-history'), list = $('invoice-file-list');
  const runId = run.id;
  const channelFiles = dispatchGroup?.registrationFiles || [];
  list.replaceChildren(); history.hidden = !run.savedFileAvailable && !channelFiles.length;
  for (const file of channelFiles) {
    const label = salesAccounts.find(a => a.id === file.accountId)?.label || file.accountId;
    const row = element('li'), link = element('a', `${formatTime(file.createdAt)} · ${label} 등록용 · ${count(file.count)}건`);
    link.href = `/api/invoice-groups/${runId}/registration-files/${file.id}`;
    link.download = file.filename;
    row.append(link); list.append(row);
  }
  if (run.savedFileAvailable) {
    const row = element('li'), link = element('a', `${formatTime(run.generatedAt)} · 네이버 기존 보관본`);
    link.href = `/api/invoices/${runId}/download`;
    row.append(link); list.append(row);
  }
  try {
    const { files } = await api(`/api/invoices/${runId}/additional-files`);
    if (request !== archivedFilesRequest || current?.run.id !== runId) return;
    for (const file of files) {
      const row = element('li');
      row.append(additionalFileLink(runId, file, `${formatTime(file.createdAt)} · 네이버 ${file.mode === 'all' ? '전체 확인용' : '등록용 추가본'} · ${count(file.productOrderIds.length)}건`));
      list.append(row);
    }
    history.hidden = !run.savedFileAvailable && !files.length && !channelFiles.length;
    current.run.fileCreatedAt = [files[0]?.createdAt, channelFiles[0]?.createdAt, current.run.generatedAt].filter(Boolean).sort().at(-1);
    refreshControls();
    if (open) history.open = true;
  } catch { /* 보관 파일 목록 조회 오류는 송장 작업을 막지 않습니다. */ }
}
function openFullExport() {
  if (busy || isDirty() || !current) return;
  const runId = current.run.id;
  const byId = new Map(current.items.map(item => [item.productOrderId, item]));
  const fields = element('p', '등록 완료 건도 포함하는 확인용 파일입니다.');
  invoiceActionDialog({ title: '전체 확인용 엑셀', fields, path: 'additional-files',
    getBody() { return { mode: 'all', productOrderIds: null }; },
    preview(result) {
      const content = document.createDocumentFragment(), included = element('ul'), skipped = element('ul');
      for (const item of result.included) included.append(element('li', `${productActionLabel(byId.get(item.productOrderId) || item)} · ${item.trackingNumber}`));
      for (const item of result.skipped) skipped.append(element('li', `${productActionLabel(byId.get(item.productOrderId) || item)}\n${item.reason}`));
      content.append(element('strong', `포함 ${count(result.included.length)}건`), included);
      if (result.skipped.length) content.append(element('strong', `미포함 ${count(result.skipped.length)}건`), skipped);
      return { content, canApply: result.included.length > 0 };
    }, applyLabel: '엑셀 생성 및 다운로드', applied(result) {
      const link = additionalFileLink(runId, result.file);
      document.body.append(link); link.click(); link.remove();
      loadArchivedFiles(current.run, true);
      loadHistory().catch(error => { $('history-message').textContent = error.message; });
      message(`전체 확인용 엑셀 ${count(result.included.length)}건의 다운로드를 요청했습니다.${result.skipped.length ? ` 미포함 ${count(result.skipped.length)}건` : ''}`);
    },
  });
}
function renderRegistrationResult() {
  const result = $('registration-result'); result.classList.remove('is-error');
  if (current?.run.targetStatusError) {
    result.textContent = `${current.run.targetStatusError}\n‘등록 상태 확인’을 눌러 다시 조회해 주세요.`;
    result.classList.add('is-error');
    return;
  }
  if (current?.currentSummary) {
    const summary = current.currentSummary;
    result.textContent = `등록 확인 ${count(summary.complete)} · 송장 연결 ${count(summary.ready)} · 취소 ${count(summary.canceled)} · 반품 ${count(summary.returned)} · 확인 필요 ${count((summary.unknown || 0) + (summary.attention || 0) + (summary.hold || 0))}`;
    return;
  }
  if (!current?.run.statusCheckedAt) { result.textContent = '이번 처리 대상은 아직 등록 상태를 조회하지 않았습니다.'; return; }
  const items = current.items || [], counts = { complete: 0, pending: 0, conflict: 0, unchecked: 0 };
  for (const item of items) counts[item.statusFresh ? item.registrationState : 'unchecked']++;
  result.textContent = `${formatTime(current.run.statusCheckedAt)} 조회 · 상품주문 ${count(items.length)}건\n등록 완료 ${count(counts.complete)} · 미등록 ${count(counts.pending)} · 충돌 ${count(counts.conflict)}${counts.unchecked ? ` · 재조회 필요 ${count(counts.unchecked)}` : ''}`;
}
function dateCheckSummary(result) {
  const boxCounts = result.boxSummary || {};
  const failures = (result.errors || []).filter(value => !value.boxId).map(value => value.error);
  const review = (result.boxes || []).filter(box => ['conflict', 'failed'].includes(box.status));
  const lines = [
    (result.results?.length || !result.boxes?.length) && `송장 작업 ${count(result.summary?.succeeded ?? result.runIds?.length)}개 조회 완료`,
    result.boxes?.length && `출고 상자 · 확인 완료 ${count(boxCounts.complete)} · 미등록 ${count(boxCounts.pending)} · 확인 필요 ${count(boxCounts.conflict)} · 조회 실패 ${count(boxCounts.failed)}`,
    ...new Set(failures),
    ...review.map(box => `${box.dispatchNumber} · ${box.reason}`),
  ].filter(Boolean);
  return { lines, hasReview: Boolean(result.errors?.length || review.length) };
}
function appendDateCheckSummary(result) {
  if (!result) return;
  const { lines, hasReview } = dateCheckSummary(result);
  const status = $('registration-result');
  status.textContent = [status.textContent, ...lines].filter(Boolean).join('\n');
  if (hasReview) status.classList.add('is-error');
}
function showDispatchPreview(preview, { included, hidden }) {
  const dialog = $('dispatch-dialog'), submit = $('dispatch-submit'), scope = $('dispatch-scope');
  const valid = Boolean(preview.approvalId && included.length && preview.summary.length);
  scope.replaceChildren();
  for (const row of preview.summary) {
    scope.append(element('p', row.label + ' · 주문 ' + count(row.orders) + '건 · 송장 등록 ' + count(row.units)
      + '건 · ' + count(row.boxes) + '상자'));
    if (row.unpacked) scope.append(element('p', '미포장 ' + count(row.unpacked) + '상자도 등록됩니다.', 'dispatch-caution'));
  }
  if (hidden.length) scope.append(element('p', '필터로 가려진 ' + count(hidden.length) + '건은 전송하지 않습니다.', 'dispatch-caution'));
  if (preview.excluded.length) {
    const details = element('details'), excluded = element('ul');
    details.append(element('summary', '전송 제외 ' + count(preview.excluded.length) + '건과 사유'));
    for (const entry of preview.excluded) {
      const unit = dispatchGroup.units.find(item => item.id === entry.id);
      if (unit) excluded.append(element('li', [unit.label, unit.recipient, unit.productOrderId || unit.orderId, entry.reason].join(' · ')));
    }
    details.append(excluded);
    scope.append(details);
  }
  const list = element('ul');
  for (const unit of included) {
    const line = [unit.label, (unit.recipient || '') + '(' + (unit.productOrderId || unit.orderId) + ')',
      unit.productName, unit.quantity && count(unit.quantity) + '개', unit.dispatchNumber, unit.trackingNumber,
      unit.carriedOver && '이월', unit.unpacked && '미포장'].filter(Boolean).join(' · ');
    list.append(element('li', line));
  }
  scope.append(list);
  if (valid) scope.append(element('strong', '실제 판매채널에 등록합니다. 승인 기한 ' + formatTime(preview.expiresAt)));
  else scope.append(element('strong', '등록할 수 있는 송장이 없습니다.'));
  submit.hidden = !valid;
  submit.textContent = count(included.length) + '건 등록 실행';
  submit.onclick = () => {
    if (busy || !valid || !dialog.open) return;
    dialog.close();
    submit.onclick = null;
    runDispatch({ approvalId: preview.approvalId, requestId: crypto.randomUUID(), confirmed: true });
  };
  dialog.showModal();
}
async function previewDispatch(account) {
  if (busy || isDirty() || !dispatchGroup || !account.canDispatch || failedRegistrationRunId === current.run.id) return;
  const scope = dispatchScope(account.id);
  if (!scope.included.length) return;
  setBusy(true);
  try {
    const preview = await api('/api/invoice-groups/' + current.run.id + '/dispatch-preview',
      invoiceActionOptions({ version: dispatchGroup.version, unitIds: scope.included.map(unit => unit.id) }));
    showDispatchPreview(preview, scope);
  } catch (error) {
    $('channel-error').textContent = '송장 등록 미리보기 실패 · ' + error.message;
    $('channel-error').hidden = false;
  } finally { setBusy(false); }
}
async function runDispatch(body = {}) {
  if (busy || isDirty() || !dispatchGroup) return;
  const runId = current.run.id;
  const feedback = $('channel-result-note');
  setBusy(true);
  $('channel-result').hidden = false;
  feedback.textContent = body.confirmed ? '판매채널에 송장을 등록하고 있습니다.' : '미확정 송장의 등록 결과를 조회하고 있습니다.';
  let errorText;
  try {
    if (body.confirmed) await api('/api/invoice-groups/' + runId + '/dispatch', invoiceActionOptions(body));
    else {
      const errors = [];
      for (const submission of pendingSubmissions()) {
        try { await api('/api/dispatch-submissions/' + submission.id + '/reconcile', invoiceActionOptions({})); }
        catch (error) { errors.push(error.message); }
      }
      if (errors.length) throw new Error([...new Set(errors)].join(' · '));
    }
  } catch (error) {
    errorText = error.message + ' · 다시 보내기 전에 등록 결과를 확인하세요.';
    failedRegistrationRunId = runId;
  }
  try {
    await showRun(await api('/api/invoices/' + runId));
    await loadHistory().catch(error => { $('history-message').textContent = error.message; });
  } catch (error) {
    failedRegistrationRunId = runId;
    errorText = '등록 결과를 새로고침하거나 등록 상태를 확인하세요. ' + error.message;
  } finally {
    setBusy(false);
    if (errorText) {
      $('channel-error').textContent = errorText;
      $('channel-error').hidden = false;
    }
  }
}
function selectFailedDispatch() {
  if (busy || isDirty() || !dispatchGroup?.lastSubmission) return;
  const failed = new Set(dispatchGroup.lastSubmission.results.filter(entry => entry.state === 'failed').map(entry => entry.unitId));
  $('search').value = '';
  $('item-filter').value = 'all';
  for (const unit of dispatchGroup.units) {
    if (failed.has(unit.id) && dispatchEligible(unit)) omittedExports.delete(unitKey(unit));
    else omittedExports.add(unitKey(unit));
  }
  renderItems();
}

async function checkRegistration() {
  if (busy || isDirty() || (!current && !dateCheckAvailable)) return;
  const runId = current?.run.id;
  const multi = Boolean(runId && dispatchGroup?.units.length);
  if (!multi && naverAccessDenied()) return;
  checkingRegistration = true;
  const progress = (multi ? '판매채널' : '네이버') + ' 등록 상태를 조회하고 있습니다.';
  $('registration-result').classList.remove('is-error'); $('registration-result').textContent = progress;
  setBusy(true); message(progress);
  try {
    if (runId) {
      // 두 조회는 같은 송장 작업을 잠그므로 순서대로 실행한다.
      const group = multi ? await api('/api/invoice-groups/' + runId + '/check', invoiceActionOptions({ includeCarryover: true })) : null;
      const checkNaver = !multi || separateNaverCheck(current);
      const result = checkNaver ? await api(`/api/invoices/${runId}/check`, invoiceActionOptions({ includeCarryover: true }))
        : await api('/api/invoices/' + runId);
      failedRegistrationRunId = null;
      if (group?.priorChecked) { $('search').value = ''; $('item-filter').value = 'all'; }
      await showRun(result, { group });
      appendDateCheckSummary(result.registrationCheck);
      const failed = (group?.units.filter(unit => ['unknown', 'failed'].includes(unit.state)).length || 0)
        + (checkNaver ? result.items.filter(item => registrationPrecheck(item) === 'failed').length : 0);
      message(failed ? `${multi ? '판매채널 주문' : '네이버 상품주문'} ${count(failed)}건의 등록 상태를 확인하지 못했습니다. 해당 행을 확인해 주세요.`
        : (multi ? '판매채널' : '네이버') + ' 등록 상태를 확인했습니다.', Boolean(failed));
    } else {
      const result = await api('/api/invoices/check-date', invoiceActionOptions({ date: selectedSourceDate }));
      await loadPreview();
      const { lines, hasReview } = dateCheckSummary(result);
      message(lines.join('\n'), hasReview);
    }
    await loadHistory().catch(error => { $('history-message').textContent = error.message; });
  }
  catch (error) {
    if (runId) {
      failedRegistrationRunId = runId;
      if (error.view?.run?.id === runId) await showRun(error.view);
    }
    message(error.message, true);
    $('registration-result').textContent = `조회 실패: ${error.message}\n등록 상태를 확인하지 못했습니다. 다시 조회해 주세요.`;
    $('registration-result').classList.add('is-error');
    appendDateCheckSummary(error.view?.registrationCheck);
  }
  finally { checkingRegistration = false; setBusy(false); }
}
function newRun() {
  if (busy || !allowDiscard()) return;
  dispatchGroup = null;
  current = null; itemChanges.clear(); issueChanges.clear(); trackingChanges.clear(); $('import-form').reset(); $('search').value = ''; $('item-filter').value = 'all';
  $('saved-files').hidden = true; $('import-form').hidden = false;
  $('source-date').value = selectedSourceDate; $('upload-section').hidden = false; $('preview-section').hidden = false; $('run-section').hidden = true; message(''); renderHistory(); refreshControls(); loadSourceDate({ restoreSaved: false });
}
function replaceFiles() {
  if (busy) return;
  $('import-form').reset();
  $('import-form').hidden = false; refreshControls(); $('courier-files').focus();
}
function toggleHistory() {
  const collapsed = !$('history-body').hidden;
  $('history-body').hidden = collapsed;
  $('history-title').hidden = collapsed;
  document.querySelector('main.invoice-layout').classList.toggle('history-collapsed', collapsed);
  const label = collapsed ? '날짜·내역 펼치기' : '날짜·내역 접기';
  $('history-toggle').textContent = collapsed ? '›' : '‹ 접기';
  $('history-toggle').setAttribute('aria-label', label);
  $('history-toggle').title = label;
  $('history-toggle').setAttribute('aria-expanded', String(!collapsed));
}
function initInvoiceFreeze() {
  const toggle = $('invoice-freeze'), key = 'system0:invoice-freeze';
  const page = document.body, layout = document.documentElement;
  const nav = page.querySelector('.header'), heading = $('run-heading');
  const table = $('invoice-results-table'), columns = table.tHead;
  try { toggle.checked = localStorage.getItem(key) !== '0'; } catch { /* 기본 설정 유지 */ }

  // 표의 가로 스크롤과 전체 선택을 그대로 쓰기 위해 기존 열 제목만 세로로 이동한다.
  function alignColumns() {
    if (!toggle.checked || $('run-section').hidden) return;
    const bounds = table.getBoundingClientRect();
    const offset = Math.min(heading.getBoundingClientRect().bottom - bounds.top, bounds.height - columns.offsetHeight);
    columns.style.transform = offset > 0 ? `translateY(${offset}px)` : '';
  }
  function update() {
    page.classList.toggle('invoice-frozen', toggle.checked);
    if (!toggle.checked) { columns.style.transform = ''; return; }
    const compact = window.innerWidth <= 760 || nav.offsetHeight + heading.offsetHeight + columns.offsetHeight > window.innerHeight - 200;
    page.classList.toggle('invoice-compact', compact);
    const top = compact ? 0 : nav.offsetHeight;
    layout.style.setProperty('--invoice-nav-height', `${top}px`);
    layout.style.setProperty('--invoice-frozen-height', `${top + heading.offsetHeight + columns.offsetHeight}px`);
    alignColumns();
  }
  toggle.addEventListener('change', () => {
    update();
    try { localStorage.setItem(key, toggle.checked ? '1' : '0'); } catch { /* 현재 화면에서만 적용 */ }
  });
  const observer = new ResizeObserver(update);
  for (const node of [nav, heading, table, columns, $('run-section')]) observer.observe(node);
  window.addEventListener('resize', update);
  window.addEventListener('scroll', alignColumns, { passive: true });
  update();
}
window.addEventListener('DOMContentLoaded', initInvoiceFreeze);
$('run-section').addEventListener('input', event => {
  if (event.target.closest('#item-rows, #issues-list')) $('review-error').textContent = '';
});
$('import-form').addEventListener('submit', importFiles);
$('rematch-saved-form').addEventListener('submit', rematchSavedFiles);
$('import-form').addEventListener('reset', () => { $('courier-file-list').textContent = ''; });
$('courier-files').addEventListener('change', event => {
  const files = [...event.target.files];
  $('courier-file-list').textContent = files.length > 1 ? files.map(file => file.name).join('\n') : '';
  refreshControls();
});
$('source-date').addEventListener('change', loadSourceDate);
$('new-run').addEventListener('click', newRun);
$('replace-files').addEventListener('click', replaceFiles);
$('history-toggle').addEventListener('click', toggleHistory);
$('save-button').addEventListener('click', saveReview);
$('replace-tracking-button').addEventListener('click', replaceCurrentTracking);
$('unpacked-boxes-button').addEventListener('click', openUnpackedBoxes);
const unpackedHelp = $('unpacked-boxes-help');
unpackedHelp.addEventListener('keydown', event => { if (event.key === 'Escape') unpackedHelp.dataset.dismissed = ''; });
for (const trigger of ['focus', 'pointerenter']) {
  unpackedHelp.addEventListener(trigger, () => { delete unpackedHelp.dataset.dismissed; });
}
$('unpacked-boxes-close').addEventListener('click', () => $('unpacked-boxes-dialog').close());
$('unpacked-boxes-dialog').addEventListener('cancel', event => { if (unpackedBoxWrites) event.preventDefault(); });
$('unpacked-boxes-dialog').addEventListener('close', async event => {
  if (!event.target.dataset.changed) return;
  delete event.target.dataset.changed;
  if (!current || busy) return;
  setBusy(true);
  try { await showRun(await api('/api/invoices/' + current.run.id)); }
  catch (error) {
    failedRegistrationRunId = current.run.id;
    message('미포장 변경 후 결과 새로고침이 필요합니다. ' + error.message, true);
  } finally { setBusy(false); }
});
$('export-select-all').addEventListener('change', event => {
  setExportChecked([...exportChecks.values()].flat(), event.target.checked);
});
$('dispatch-clear-hidden').addEventListener('click', () => setExportChecked(dispatchScope().hidden.map(unitKey), false));
$('dispatch-cancel').addEventListener('click', () => $('dispatch-dialog').close());
$('dispatch-reconcile').addEventListener('click', () => runDispatch());
$('dispatch-retry').addEventListener('click', selectFailedDispatch);
$('full-export-button').addEventListener('click', openFullExport);
$('invoice-action-close').addEventListener('click', () => $('invoice-action-dialog').close());
$('invoice-action-dialog').addEventListener('cancel', event => { if (busy) event.preventDefault(); });
$('check-button').addEventListener('click', checkRegistration);
$('carryover-check').addEventListener('click', async () => {
  if (busy || !openInvoices?.runId || !allowDiscard()) return;
  const id = openInvoices.runId;
  await loadRun(id);
  if (current?.run.id !== id || !dispatchGroup?.units.length) return;
  for (const unit of dispatchGroup.units) omittedExports.add(unitKey(unit));
  await checkRegistration();
});
$('date-check-button').addEventListener('click', checkRegistration);
$('refresh-run').addEventListener('click', () => { if (!busy && current && allowDiscard()) loadRun(current.run.id); });
$('search').addEventListener('input', () => { if (current) renderItems(); });
$('item-filter').addEventListener('change', () => { if (current) renderItems(); });
async function refreshHistory() {
  if (busy) return;
  setBusy(true);
  try { await loadHistory(); }
  catch (error) { $('history-message').textContent = error.message; }
  finally { setBusy(false); }
}
$('history-reload').addEventListener('click', refreshHistory);
$('recent-runs').addEventListener('click', () => { if (!busy) { showRecentHistory = true; refreshHistory(); } });
window.addEventListener('beforeunload', event => { if (isDirty() || busy) { event.preventDefault(); event.returnValue = ''; } });
async function start() {
  $('source-date').value = selectedSourceDate;
  const params = new URLSearchParams(window.location.search);
  setBusy(true);
  try {
    const config = await api('/api/sales-channels');
    salesAccounts = config.accounts || [];
    integratedNaver = config.integratedNaver || salesAccounts.some(account => account.provider === 'naver');
    if (salesAccounts.length) $('invoice-method').textContent = '판매채널 송장 등록 · 등록용 엑셀';
  } catch {
    $('invoice-method').textContent = '판매채널 설정 조회 실패 · 네이버 엑셀';
  }
  setBusy(false);
  const requestedRun = params.get('run');
  if (requestedRun && /^[1-9]\d*$/.test(requestedRun) && Number.isSafeInteger(Number(requestedRun))) {
    await loadRun(Number(requestedRun));
  } else {
    const requestedDate = params.get('date');
    if (/^\d{4}-\d{2}-\d{2}$/.test(requestedDate || '')) {
      $('source-date').value = requestedDate;
      if (!$('source-date').value) $('source-date').value = selectedSourceDate;
    }
    await loadSourceDate();
  }
}
start().finally(() => { $('invoice-loading').hidden = true; });
