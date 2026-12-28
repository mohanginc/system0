const $ = id => document.getElementById(id);
const count = value => Number(value || 0).toLocaleString('ko-KR');
const endpoint = '/api/order-intake/packing';

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function countsByOrder(boxes) {
  const quantities = new Map();
  for (const box of boxes) {
    for (const { orderItemId, quantity } of box.items) {
      quantities.set(orderItemId, (quantities.get(orderItemId) || 0) + quantity);
    }
  }
  return quantities;
}

const productLabel = order => order?.cleanedName || order?.productName || '상품명 미정리';
export const orderNumber = order => order.provider === 'coupang' ? order.orderId : order.productOrderId;

export function appendManualPayment(target, order, onEdit) {
  if (order?.provider !== 'manual' || order.exchangeId || order.sourceMethod === 'exchange_entry') return;
  const amount = order.financial?.paymentAmount;
  const editable = order.sourceMethod === 'manual_entry' && order.reviewVersion != null && !order.manuallyCanceled && order.state !== 'closed';
  if (!Number.isSafeInteger(amount) && !editable) return;
  const payment = element('div', '주문 입금액 ', 'intake-payment');
  payment.append(element('strong', Number.isSafeInteger(amount) ? `${count(amount)}원` : '미입력'));
  if (editable) {
    const edit = element('button', order.registeredQuantity ? '입금액 수정' : '주문 수정', 'intake-name-edit');
    edit.type = 'button';
    edit.setAttribute('aria-label', `${orderNumber(order)} ${edit.textContent}`);
    edit.addEventListener('click', () => onEdit(order));
    payment.append(edit);
  }
  target.append(payment);
}

const boxQuantity = box => box.items.reduce((sum, item) => sum + item.quantity, 0);
const planPreference = 'system0.packing-plan';
const planLabels = new Intl.Collator('ko', { numeric: true });
const boxTitle = box => '상자 ' + (box.displayNumber ?? box.id);
const dispatchAddressReview = record => record?.addressReview?.status === 'review' ? record.addressReview : null;
const learningMessages = {
  exclude: '이 주문의 포장 구성을 학습에서 제외했습니다.', include: '이 주문의 포장 구성을 학습에 다시 포함했습니다.',
};

function projectedPlan(packing, operations, orders) {
  const boxes = new Map(packing.boxes.filter(box => box.displayNumber != null).map(box => [String(box.displayNumber), box]));
  const records = new Map((packing.plan?.history || []).map(box => [box.id, box]));
  let next = packing.plan?.nextBoxNumber ?? 1;
  const record = (id, displayNumber, items, sourceBoxes, planOperation, delivery = {}) => {
    const box = { ...delivery, id, displayNumber, items, sourceBoxes, planOperation };
    records.set(id, box);
    boxes.set(displayNumber, box);
  };
  for (const [index, operation] of operations.entries()) {
    const id = number => `draft:${index}:${number}`;
    if (operation.kind === 'seed') {
      for (const boxId of operation.boxIds || []) {
        const { items, shipping, hasDeliveryOverride } = packing.boxes.find(box => box.id === boxId);
        const number = String(next++);
        record(id(number), number, items, [], { kind: 'seed', outputNumbers: [number] }, { shipping, hasDeliveryOverride, savedBoxId: boxId });
      }
      for (const orderItemId of operation.orderItemIds) {
        const number = String(next++);
        record(id(number), number, [{ orderItemId, quantity: orders.get(orderItemId).availableQuantity }], [],
          { kind: 'seed', outputNumbers: [number] });
      }
    } else if (operation.kind === 'split') {
      const source = boxes.get(operation.box);
      boxes.delete(operation.box);
      const outputNumbers = operation.quantities.map((_, part) => `${operation.box}-${part + 1}`);
      const { shipping, hasDeliveryOverride } = source;
      for (const [part, quantity] of operation.quantities.entries()) {
        const number = outputNumbers[part];
        record(id(number), number, [{ orderItemId: source.items[0].orderItemId, quantity }], [source],
          { kind: 'split', outputNumbers }, { shipping, hasDeliveryOverride });
      }
    } else if (operation.kind === 'merge') {
      const sources = operation.boxes.map(number => boxes.get(number)), number = String(next++);
      operation.boxes.forEach(source => boxes.delete(source));
      const quantities = countsByOrder(sources);
      record(id(number), number, [...quantities].map(([orderItemId, quantity]) => ({ orderItemId, quantity })),
        sources, { kind: 'merge', outputNumbers: [number] });
    } else if (operation.kind === 'undo') {
      const box = boxes.get(operation.box);
      box.planOperation.outputNumbers.forEach(number => boxes.delete(String(number)));
      for (const source of box.sourceBoxes) {
        const restored = records.get(source.id) || source;
        const value = restored.hasDeliveryOverride && !restored.shipping ? { ...restored, shipping: box.shipping } : restored;
        boxes.set(String(source.displayNumber), value);
      }
    }
  }
  const anchors = new Map();
  const anchor = box => {
    if (anchors.has(box.id)) return anchors.get(box.id);
    const parents = (box.sourceBoxes || []).map(source => records.get(source.id) || source);
    let number = box.displayNumber;
    if (box.planOperation?.kind === 'merge' && parents.length) {
      number = parents.map(anchor).sort(planLabels.compare)[0];
    } else if (box.planOperation?.kind === 'split' && parents.length) {
      number = `${anchor(parents[0])}-${box.displayNumber.split('-').at(-1)}`;
    }
    anchors.set(box.id, number);
    return number;
  };
  return [...boxes.values()].sort((a, b) => planLabels.compare(anchor(a), anchor(b)) || planLabels.compare(a.displayNumber, b.displayNumber));
}

export function createPackingEditor({ api, providerNames, isBusy, isEditingName, setBusy, message, renderOrders, reloadOrders, getOrders, onPlanDelivery, onExcludedDelivery, onManualEdit, onDispatch }) {
  let packing = null, draftBoxes = [], orderById = new Map(), remaining = new Map(), dispatchChoices = [];
  let addressReviewEnabled = false;
  let planMode = false, planOps = [], planBoxes = [], splitPlanBox = null, splitQuantities = [];
  try { planMode = window.sessionStorage?.getItem(planPreference) === 'on'; } catch { /* 브라우저 저장 금지 환경 */ }
  let initialPlanLink = ['#packing', '#packing-plan'].includes(window.location?.hash);
  if (initialPlanLink) planMode = true;
  let scopeOrderIds = null, planOrderPositions = new Map();
  const releasedBoxes = new Set(), selectedItems = new Map(), selectedPlanBoxes = new Set();
  const learningByOrder = new Map();
  const pendingItems = new Set();
  const inScope = id => scopeOrderIds === null || scopeOrderIds.has(id);
  const boxInScope = box => box.items.every(item => inScope(item.orderItemId));

  function hasPackingChanges() { return Boolean(releasedBoxes.size || draftBoxes.length); }
  // Opening a plan produces a preview, even before the first staff edit.
  const hasPlanEdits = () => planOps.some(operation => operation.kind !== 'seed');
  const hasSelection = () => selectedItems.size > 0 || selectedPlanBoxes.size > 0;
  const hasChanges = () => hasPackingChanges() || hasPlanEdits() || hasSelection();
  const dispatchBlocked = () => hasChanges() || planOps.length > 0 || Boolean(isEditingName());

  function showPendingAction() {
    const text = selectedItems.size ? '선택한 상품으로 상자를 만들거나 선택을 해제해 주세요.'
      : selectedPlanBoxes.size ? '선택한 상자를 합포장하거나 선택을 해제해 주세요.'
      : '포장 변경을 먼저 저장하거나 취소해 주세요.';
    packingFeedback(text, true);
  }

  const orderPosition = box => box.items.reduce((position, item) =>
    Math.min(position, planOrderPositions.get(item.orderItemId) ?? Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  const byOrderPosition = (left, right) => orderPosition(left) - orderPosition(right);

  function visiblePlanBoxes() {
    const adopted = new Set(planOps.flatMap(operation => operation.kind === 'seed' ? operation.boxIds || [] : []));
    return [...planBoxes, ...(packing?.boxes || []).filter(box => box.displayNumber == null && !adopted.has(box.id))]
      .filter(box => box.items.some(item => inScope(item.orderItemId))).sort(byOrderPosition);
  }

  function plannedOrderIds() {
    return new Set(planMode ? visiblePlanBoxes().flatMap(box => box.items.map(item => item.orderItemId)) : []);
  }

  function visibleBoxes() {
    if (!planMode && hasPlanEdits()) {
      const current = new Set(packing.boxes.map(box => box.id));
      return visiblePlanBoxes().map(box => ({ ...box, title: boxTitle(box), undoPreview: !current.has(box.id) }));
    }
    const saved = (packing?.boxes || []).filter(box => !releasedBoxes.has(box.id))
      .map(box => ({ ...box, title: boxTitle(box) }));
    return [...saved, ...draftBoxes.map((box, index) => ({ ...box, title: '새 상자 ' + (index + 1), draftIndex: index }))];
  }

  function remainingQuantities() {
    const released = countsByOrder(packing.boxes.filter(box => releasedBoxes.has(box.id)));
    const drafted = countsByOrder(draftBoxes);
    return new Map(packing.orders.map(order => {
      const retained = order.allocatedQuantity - (released.get(order.id) || 0);
      const available = order.state === 'pending' ? Math.max(0, order.quantity - retained) : 0;
      return [order.id, available - (drafted.get(order.id) || 0)];
    }));
  }

  function eligibleDispatch(includeAddressReview = false) {
    if (!packing) return [];
    const planOrder = new Map(visiblePlanBoxes().map((box, index) => [box.id, index]));
    const afterPlan = planOrder.size;
    const boxes = packing.boxes.filter(box => !box.needsReview && !box.phoneIssue && boxInScope(box) && (includeAddressReview || !dispatchAddressReview(box)))
      .sort((a, b) => (planOrder.get(a.id) ?? afterPlan) - (planOrder.get(b.id) ?? afterPlan))
      .map(box => ({ boxId: box.id, quantity: boxQuantity(box), box }));
    const units = packing.orders.filter(order => inScope(order.id) && order.state === 'pending' && order.destinationReady && !order.phoneIssue
      && order.availableQuantity > 0 && (includeAddressReview || !dispatchAddressReview(order)))
      .map(order => ({ orderItemId: order.id, quantity: order.availableQuantity }));
    return [...boxes, ...units];
  }

  function renderDispatchExclusions(orders) {
    const blockedBoxes = new Map();
    const boxReviewsByOrder = new Map();
    const renderedBoxReviews = new Set();
    const phoneErrorsByOrder = new Map();
    for (const box of packing?.boxes || []) {
      const inFullScope = boxInScope(box);
      const review = !box.needsReview && inFullScope ? dispatchAddressReview(box) : null;
      const reason = !inFullScope ? '합포장된 주문을 모두 조회해야 출고할 수 있습니다.'
        : box.phoneIssue ? `${boxTitle(box)} · ${box.phoneIssue}`
          : box.needsReview ? '저장한 상자의 주문 상태·배송지·수량을 확인해 주세요.' : review ? `${boxTitle(box)} · ${review.reason}` : '';
      if (!reason) continue;
      for (const item of box.items) {
        if (!blockedBoxes.has(item.orderItemId)) blockedBoxes.set(item.orderItemId, new Set());
        blockedBoxes.get(item.orderItemId).add(reason);
        if (review) {
          if (!boxReviewsByOrder.has(item.orderItemId)) boxReviewsByOrder.set(item.orderItemId, []);
          boxReviewsByOrder.get(item.orderItemId).push({ box, review });
        }
      }
      if (box.phoneIssue && inFullScope) {
        const orderItemId = box.items[0].orderItemId;
        if (!phoneErrorsByOrder.has(orderItemId)) phoneErrorsByOrder.set(orderItemId, []);
        phoneErrorsByOrder.get(orderItemId).push(box);
      }
    }

    const rows = document.createDocumentFragment();
    let excluded = 0;
    for (const order of orders) {
      if (!packing || !inScope(order.id) || !(order.quantity > 0) || order.manuallyCanceled
        || order.canceled || ['closed', 'canceled'].includes(order.state)) continue;
      const packedOrder = orderById.get(order.id);
      const reasons = blockedBoxes.get(order.id) || new Set();
      if (order.naverAddressRefreshPending) reasons.add('네이버에서 변경한 배송지를 확인해 주세요.');
      else if (order.exchangeAwaitingReturn) reasons.add('교환 상품의 회수를 확인해 주세요.');
      else if (order.dispatchHeld) reasons.add('system0 출고 보류가 걸려 있습니다.');
      else if (order.state === 'unverified') reasons.add('판매채널의 주문 상태를 확인해 주세요.');
      else if (order.state === 'hold') reasons.add('판매채널에서 주문을 보류 중입니다.');
      if (packedOrder && !packedOrder.destinationReady && (packedOrder.availableQuantity > 0 || reasons.size)) {
        reasons.add(packedOrder.destinationIssue || '수취인과 배송지를 확인해 주세요.');
      }
      if (packedOrder?.phoneIssue && packedOrder.availableQuantity > 0) reasons.add(packedOrder.phoneIssue);
      const orderReview = packedOrder?.availableQuantity > 0 ? dispatchAddressReview(packedOrder) : null;
      if (orderReview) reasons.add(orderReview.reason);
      if (!reasons.size) continue;
      const identity = [order.recipient || order.shipping?.recipient || packedOrder?.recipient || '수취인 미확인', orderNumber(order)].filter(Boolean);
      const row = element('li');
      row.append(element('strong', identity.join(' · ')), element('span', [...reasons].join(' ')));
      const blockedPhones = phoneErrorsByOrder.get(order.id) || [];
      if (order.canEditDelivery && (order.naverAddressRefreshPending || packedOrder
        && (!packedOrder.destinationReady || packedOrder.phoneIssue || blockedPhones.some(box => !box.hasDeliveryOverride)))) {
        const edit = element('button', order.naverAddressRefreshPending ? '최신 배송지 확인'
          : order.doorEntrySuggestion ? '배송지 확인' : '배송 정보 수정');
        edit.type = 'button';
        edit.addEventListener('click', () => onExcludedDelivery(order));
        row.append(edit);
      }
      for (const box of blockedPhones.filter(box => box.canEditDelivery && (box.hasDeliveryOverride || !order.canEditDelivery))) {
        const edit = element('button', `${boxTitle(box)} 배송 정보 수정`);
        edit.type = 'button';
        edit.addEventListener('click', () => onExcludedDelivery(order, { ...box, title: boxTitle(box) }));
        row.append(edit);
      }
      if (orderReview) {
        const reviewButton = element('button', '배송지 확인');
        reviewButton.type = 'button';
        reviewButton.addEventListener('click', () => onExcludedDelivery(order, null, orderReview));
        row.append(reviewButton);
      }
      for (const { box, review } of boxReviewsByOrder.get(order.id) || []) {
        if (renderedBoxReviews.has(box.id)) continue;
        renderedBoxReviews.add(box.id);
        const title = boxTitle(box), reviewButton = element('button', `${title} 배송지 확인`);
        reviewButton.type = 'button';
        reviewButton.addEventListener('click', () => onExcludedDelivery(order, { ...box, title }, review));
        row.append(reviewButton);
      }
      rows.append(row);
      excluded++;
    }
    $('dispatch-excluded-orders').replaceChildren(rows);
    $('dispatch-excluded-count').textContent = `출고 등록에서 제외된 상품주문 ${count(excluded)}건`;
    $('dispatch-exclusions').hidden = excluded === 0;
    return excluded;
  }

  function syncControls() {
    const busy = isBusy();
    const automaticToggle = $('automatic-packing-toggle');
    const enabled = packing?.automaticPackingEnabled === true;
    automaticToggle.hidden = !packing;
    automaticToggle.setAttribute('aria-checked', String(enabled));
    $('automatic-packing-label').textContent = enabled ? '자동 포장 켜짐' : '자동 포장 꺼짐';
    const planToggle = $('packing-plan-toggle');
    planToggle.hidden = !packing;
    planToggle.disabled = busy || !packing || learningLocked();
    planToggle.setAttribute('aria-checked', String(planMode));
    $('packing-plan-controls').disabled = busy || dispatchChoices.length > 0;
    $('pick-controls').disabled = busy || dispatchChoices.length > 0;
    $('reload-packing').disabled = busy || hasChanges();
    $('dispatch-preview').disabled = busy || !packing;
    syncToolbar(busy);
    const blocked = dispatchBlocked();
    const eligible = blocked ? [] : eligibleDispatch();
    const individual = eligible.filter(choice => choice.orderItemId).length;
    $('open-dispatch').disabled = busy || blocked || !eligible.length;
    $('confirm-dispatch').disabled = busy || blocked || !dispatchChoices.some(choice => choice.checked);
    $('dispatch-available').textContent = !packing ? '' : hasSelection() ? '포장 선택 중'
      : isEditingName() ? '상품명 수정 중' : blocked ? '포장 변경 저장 또는 취소 후 등록 가능'
      : `등록 가능 ${count(eligible.length)}상자` + (individual ? ` · 미배정 상품 개별 출고 ${count(individual)}상자 포함` : '');
  }

  function syncToolbar(busy) {
    const locked = learningLocked();
    $('automatic-packing-toggle').disabled = busy || !packing || locked;
    for (const button of document.querySelectorAll('.pack-learning button')) {
      button.hidden = locked;
      button.disabled = busy || locked;
    }
    for (const button of document.querySelectorAll('.pack-row-action, .pack-plan-split, .pack-plan-card-actions button')) {
      button.disabled = busy || hasSelection() || Boolean(isEditingName());
    }
    const planning = planMode;
    const selected = planning ? selectedPlanBoxes.size : selectedItems.size;
    const changed = planOps.length > 0 || hasPackingChanges();
    const summary = [];
    if (planning) {
      if (planMode && selected) summary.push(`선택 상자 ${count(selected)}개`);
      if (changed) summary.push(hasPlanEdits() ? '포장계획 변경 중' : '포장계획 미리보기');
    } else if (hasPlanEdits()) {
      summary.push('이전 상자 구성으로 되돌리기 · 저장 대기');
    } else if (selected) {
      const quantity = [...selectedItems.values()].reduce((total, value) => total + (Number.isSafeInteger(value) && value > 0 ? value : 0), 0);
      summary.push(`선택 상품 ${count(selected)}건 · 총 ${count(quantity)}개`);
    }
    if (draftBoxes.length) summary.push(`저장 대기 상자 ${count(draftBoxes.length)}개`);
    if (releasedBoxes.size) summary.push(`풀기 대기 상자 ${count(releasedBoxes.size)}개`);
    $('packing-toolbar-summary').textContent = summary.join(' · ');
    $('packing-toolbar').hidden = !changed && !selected;
    $('clear-pack-selection').hidden = !selected;
    $('clear-pack-selection').disabled = busy;
    $('add-box').hidden = planning || !selected;
    $('add-box').disabled = busy || planning || !selected;
    for (const id of ['save-packing-plan', 'discard-packing-plan']) {
      $(id).hidden = !planning || !changed || (id === 'save-packing-plan' && selected > 0);
      $(id).disabled = busy;
    }
    $('merge-plan-boxes').hidden = !planMode || selected < 2;
    $('merge-plan-boxes').disabled = busy;
    for (const id of ['save-packing', 'discard-changes']) {
      $(id).hidden = planning || !changed || (id === 'save-packing' && selected > 0);
      $(id).disabled = busy || planning || !changed;
    }
  }

  function packingFeedback(text = '', error = false) {
    const notice = $('pack-feedback');
    notice.setAttribute('role', error ? 'alert' : 'status');
    notice.classList.toggle('error', error);
    notice.textContent = text;
    notice.hidden = !text;
  }

  function seedPlan() {
    if (!packing || !planMode || planOps.length || hasPackingChanges()) return;
    const orderItemIds = getOrders().map(({ id }) => orderById.get(id)).filter(order => order && inScope(order.id)
      && order.state === 'pending' && order.destinationReady && order.availableQuantity > 0).map(order => order.id);
    const boxIds = packing.boxes.filter(box => box.displayNumber == null && !box.needsReview && boxInScope(box)).map(box => box.id);
    if (orderItemIds.length || boxIds.length) planOps.push({ kind: 'seed', orderItemIds, ...(boxIds.length ? { boxIds } : {}) });
  }

  function setPlanMode(value) {
    planMode = value;
    try { window.sessionStorage?.setItem(planPreference, value ? 'on' : 'off'); } catch { /* 브라우저 저장 금지 환경 */ }
  }

  const editablePlanBox = box => box.displayNumber != null && !box.needsReview && boxInScope(box);

  function addPlanOperation(operation) {
    if (hasSelection() && operation.kind !== 'merge') return showPendingAction();
    planOps.push(operation);
    selectedPlanBoxes.clear();
    render();
  }

  function clearPlan() {
    planOps = [];
    selectedPlanBoxes.clear();
  }

  function togglePlan() {
    if (isBusy() || !packing || learningLocked()) return;
    clearPlan();
    setPlanMode(!planMode);
    seedPlan();
    render();
  }

  function canUndoPlanBox(box) {
    const operation = box.planOperation;
    if (box.needsReview) return Boolean(boxInScope(box) && operation?.kind === 'merge' && box.canUndo);
    return editablePlanBox(box) && !operation?.undoBlocked && box.sourceBoxes?.length > 0 && operation?.outputNumbers?.length
      && operation.outputNumbers.every(number => planBoxes.some(candidate => candidate.displayNumber === String(number)
        && editablePlanBox(candidate) && !candidate.planOperation?.undoBlocked));
  }

  function mergePlanBoxes() {
    if (isBusy() || !planMode || selectedPlanBoxes.size < 2) return;
    const selected = planBoxes.filter(box => selectedPlanBoxes.has(box.displayNumber));
    const orders = selected.flatMap(box => box.items.map(item => orderById.get(item.orderItemId)));
    if (selected.length !== selectedPlanBoxes.size || selected.some(box => !editablePlanBox(box) || box.hasDeliveryOverride)
      || !orders.every(order => order?.destinationReady && order.destinationGroup != null)
      || new Set(orders.map(order => order.destinationGroup)).size !== 1) {
      packingFeedback('같은 배송지의 상자만 합포장할 수 있습니다.', true);
      return;
    }
    addPlanOperation({ kind: 'merge', boxes: selected.map(box => box.displayNumber) });
  }

  async function savePlan() {
    if (isBusy() || !planOps.length || hasSelection()) return;
    const subject = planMode ? '포장계획을' : '포장 변경을';
    setBusy(true); packingFeedback(subject + ' 저장하고 있습니다.');
    try {
      const data = await api(endpoint, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: packing.version, planOps }) });
      setState(data);
      message(subject + ' 저장했습니다.');
    } catch (error) {
      packingFeedback(error.status === 409
        ? `${error.message} 변경을 취소한 뒤 목록을 새로고침해 주세요.` : error.message, true);
    } finally { setBusy(false); }
  }

  function learningLocked() {
    return Boolean(hasChanges() || dispatchChoices.length || isEditingName());
  }

  async function toggleAutomaticPacking() {
    if (isBusy() || !packing || learningLocked()) return;
    const enabled = packing.automaticPackingEnabled !== true;
    const effect = enabled ? '주문 수집 시 자동 배정과 포장 추천을 시작합니다.' : '자동 배정과 포장 추천을 중단합니다.';
    if (!window.confirm(`모든 직원의 자동 포장을 ${enabled ? '켤까요?' : '끌까요?'}\n${effect}\n기존 상자는 유지하고 직원의 포장 수정은 계속 학습합니다.`)) return;
    setBusy(true);
    try {
      const data = await api(endpoint, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: packing.version, automaticPackingEnabled: enabled }) });
      setState(data);
      message(data.automaticPackingEnabled === true ? '모든 직원의 자동 포장을 켰습니다.' : '모든 직원의 자동 포장을 껐습니다.');
    } catch (error) {
      if (error.status === 409) {
        try {
          setState(await api(endpoint));
          message(`${error.message} 현재 자동 포장 설정을 다시 불러왔습니다.`, true);
          return;
        } catch { /* 설정을 확인할 수 없으면 마지막 조회 상태를 보존한다. */ }
      }
      message(`${error.message} 목록을 새로고침해 설정을 확인해 주세요.`, true);
    } finally { setBusy(false); }
  }

  async function updateLearning(entry, kind, errorNotice) {
    const orderItemId = entry.orderItemIds[0];
    if (isBusy() || learningLocked() || learningByOrder.get(orderItemId) !== entry) return;
    if (entry.needsReview || entry.learningState !== (kind === 'include' ? 'excluded' : 'applied')) return;
    setBusy(true);
    errorNotice.textContent = '';
    try {
      const data = await api(endpoint, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: packing.version, learningAction: { kind, orderItemId } }) });
      setState(data);
      message(learningMessages[kind]);
    } catch (error) {
      errorNotice.textContent = error.status === 409 ? `${error.message} 목록을 새로고침해 주세요.` : error.message;
    } finally { setBusy(false); }
  }

  function rowAction(label, target, run) {
    const button = element('button', label, 'pack-row-action');
    button.type = 'button';
    button.disabled = Boolean(isEditingName());
    button.setAttribute('aria-label', `${target} ${label}`);
    button.addEventListener('click', () => {
      if (!isBusy() && !dispatchChoices.length && !isEditingName()) run();
    });
    return button;
  }

  // A plan preview may contain an automatic seed. Only discard that generated
  // preview when returning to the order list, never staff edits.
  function editInList() {
    if (hasSelection() || hasPlanEdits()) {
      showPendingAction();
      return false;
    }
    if (planMode || planOps.length) {
      clearPlan();
      setPlanMode(false);
    }
    return true;
  }

  function stageSuggestion(entry) {
    if (learningByOrder.get(entry.orderItemIds[0]) !== entry || packing.automaticPackingEnabled !== true) return;
    const quantities = countsByOrder(entry.boxes);
    if (entry.orderItemIds.some(id => quantities.get(id) !== remaining.get(id)) || !editInList()) return;
    draftBoxes.push(...entry.boxes.map(box => ({ items: box.items, suggestion: entry })));
    render();
  }

  function appendLearning(target, entry, saved) {
    const { status, learningState, boxes, orderItemIds, evidenceCount, evidenceDays, reason, needsReview } = entry;
    const suggestion = status === 'suggested' && !needsReview;
    const canExclude = learningState === 'applied';
    const canInclude = learningState === 'excluded';
    if (!needsReview && !suggestion && status !== 'auto' && !canExclude && !canInclude) {
      target.append(element('small', '수동 포장'));
      return;
    }
    const details = element('details', undefined, 'pack-learning');
    details.open = Boolean(needsReview);
    const title = needsReview ? '포장 확인 필요' : suggestion ? `포장 추천 · ${count(boxes.length)}상자`
      : status === 'auto' ? '자동 포장' : !saved ? '포장 해제' : entry.canRelease ? '추천 반영' : '수동 포장';
    const summary = element('summary');
    if (status === 'auto') summary.append(element('span', '🤖', 'pack-auto-icon'));
    summary.append(element('span', title));
    if (!needsReview && (canExclude || canInclude)) {
      summary.append(element('span', canExclude ? '학습 반영' : '학습 제외', 'pack-learning-state'));
    }
    details.append(summary);
    if (needsReview || suggestion || status === 'auto') {
      if (reason) details.append(element('small', reason, needsReview ? 'pack-learning-error' : undefined));
      if (!needsReview && evidenceCount) {
        details.append(element('small', `포장 이력 ${count(evidenceCount)}건 · ${count(evidenceDays)}일`));
      }
    }
    if (suggestion) {
      for (const [index, box] of boxes.entries()) {
        const products = box.items.map(item => `${productLabel(orderById.get(item.orderItemId))} ${count(item.quantity)}개`);
        details.append(element('div', `상자 ${index + 1} · ${products.join(' + ')}`, 'pack-learning-box'));
      }
    }
    if (!needsReview && (canExclude || canInclude)) {
      if (orderItemIds.length > 1) {
        const numbers = orderItemIds.map(id => orderNumber(orderById.get(id)));
        details.append(element('small', `상품주문 ${count(orderItemIds.length)}건 · ${numbers.join(', ')}`));
      }
      const errorNotice = element('small', '', 'pack-learning-error');
      errorNotice.setAttribute('role', 'alert');
      const button = element('button', canInclude ? '학습에 다시 포함' : '이 구성 학습 제외');
      button.type = 'button';
      button.hidden = learningLocked();
      button.setAttribute('aria-label', `${orderNumber(orderById.get(orderItemIds[0]))} ${button.textContent}`);
      button.addEventListener('click', () => updateLearning(entry, canInclude ? 'include' : 'exclude', errorNotice));
      details.append(button, errorNotice);
    }
    target.append(details);
  }

  function appendPackingActions(target, orderId, box, shown, showLearning, split) {
    if (box?.dispatched || (box && (!boxInScope(box) || shown.has(box)))) return;
    if (box) shown.add(box);
    if (box?.undoPreview) {
      target.append(element('small', '복원 대기', 'pack-pending'));
      return;
    }
    const entry = showLearning ? learningByOrder.get(orderId) : null;
    const actions = element('div', undefined, 'pack-row-actions');
    const saved = box && (box.savedBoxId ? packing.boxes.find(item => item.id === box.savedBoxId)
      : Number.isInteger(box.id) ? box : null);
    if (box?.draftIndex != null) {
      const suggestion = box.suggestion;
      if (suggestion && shown.has(suggestion)) return;
      if (suggestion) shown.add(suggestion);
      actions.append(element('small', suggestion ? '추천 저장 대기' : '저장 대기', 'pack-pending'));
      actions.append(rowAction(suggestion ? '추천 취소' : '담기 취소', box.title, () => {
        if (suggestion) draftBoxes = draftBoxes.filter(draft => draft.suggestion !== suggestion);
        else draftBoxes.splice(box.draftIndex, 1);
        render();
      }));
      target.append(actions);
      return;
    }
    if (saved && !hasPlanEdits()) {
      const canUnpack = saved.items.length > 1 || split || orderById.get(orderId)?.provider === 'manual';
      if (canUnpack && (saved.displayNumber == null || saved.planOperation?.kind === 'seed' || entry?.canRelease)) {
        actions.append(rowAction('포장 풀기', boxTitle(saved), () => {
          if (saved.hasDeliveryOverride && !window.confirm('포장을 풀면 이 상자에 따로 지정한 배송 정보도 해제됩니다. 계속할까요?')) return;
          if (editInList()) toggleRelease(saved.id);
        }));
      } else if (!planMode && saved.canUndo && !hasPackingChanges() && firstUndoAction(saved, shown)) {
        const label = saved.planOperation.kind === 'merge' ? '합포장 되돌리기' : '분리 되돌리기';
        actions.append(rowAction(label, boxTitle(saved), () => {
          if (learningLocked()) return showPendingAction();
          addPlanOperation({ kind: 'undo', box: saved.displayNumber });
        }));
      }
    }
    if (entry && !shown.has(entry) && (entry.needsReview || (!hasPlanEdits() && !entry.orderItemIds.some(id => pendingItems.has(id))))) {
      shown.add(entry);
      if (entry.status === 'suggested' && !entry.needsReview) {
        actions.append(rowAction('추천 적용', orderNumber(orderById.get(orderId)), () => stageSuggestion(entry)));
      }
      appendLearning(actions, entry, saved);
    } else if (saved && !learningByOrder.has(orderId) && !saved.needsReview && (saved.items.length > 1 || saved.planOperation?.kind !== 'seed')) {
      actions.append(element('small', '수동 포장'));
    }
    if (saved?.needsReview && !entry?.needsReview) actions.append(element('small', '포장 확인 필요', 'pack-learning-error'));
    if (actions.children.length) target.append(actions);
  }

  function picker(orderId, allocations, { shownPacking, split, canPick = true, showLearning = canPick } = {}) {
    const content = document.createDocumentFragment();
    for (const { box, quantity } of allocations) {
      content.append(element('small', box.title + ' · ' + count(quantity) + '개', 'box-allocation'));
      appendPackingActions(content, orderId, box, shownPacking, showLearning, split);
    }
    if (showLearning && !allocations.length) appendPackingActions(content, orderId, null, shownPacking, true);
    if (showLearning) {
      for (const id of releasedBoxes) {
        const box = packing.boxes.find(item => item.id === id);
        if (shownPacking.has(box) || !box.items.some(item => item.orderItemId === orderId)) continue;
        shownPacking.add(box);
        if (draftBoxes.length && box.items.some(item => remaining.get(item.orderItemId) < item.quantity)) continue;
        const notice = element('div', undefined, 'pack-row-actions');
        notice.append(element('small', boxTitle(box) + ' 풀기 대기', 'pack-pending'),
          rowAction('풀기 취소', boxTitle(box), () => toggleRelease(id)));
        content.append(notice);
      }
    }
    if (!canPick || planMode || planOps.length) return content;
    const available = remaining.get(orderId) || 0;
    if (available <= 0) {
      selectedItems.delete(orderId);
      if (!allocations.length) content.append(element('small', packing && orderById.get(orderId)?.allocatedQuantity ? '배정 완료' : '—'));
      return content;
    }
    const control = element('div', undefined, 'pack-picker');
    const order = orderById.get(orderId), check = element('input');
    check.type = 'checkbox'; check.checked = selectedItems.has(orderId);
    check.disabled = Boolean(isEditingName());
    check.setAttribute('aria-label', `${orderNumber(order)} 포장 선택`);
    const quantity = element('input'); quantity.type = 'number'; quantity.inputMode = 'numeric';
    quantity.setAttribute('aria-label', `${orderNumber(order)} 담을 수량`);
    quantity.min = '1'; quantity.max = String(available); quantity.step = '1'; quantity.required = true;
    quantity.disabled = !check.checked;
    if (selectedItems.get(orderId) > available) selectedItems.set(orderId, available);
    quantity.value = String(selectedItems.get(orderId) ?? available);
    check.addEventListener('change', () => {
      if (isBusy() || isEditingName() || dispatchChoices.length) { check.checked = selectedItems.has(orderId); return; }
      packingFeedback();
      quantity.disabled = !check.checked;
      if (check.checked) selectedItems.set(orderId, Number(quantity.value));
      else selectedItems.delete(orderId);
      syncControls();
    });
    quantity.addEventListener('input', () => {
      packingFeedback();
      selectedItems.set(orderId, Number(quantity.value));
      syncToolbar(isBusy());
    });
    control.append(check, quantity, element('small', `미배정 ${count(available)}개`));
    content.append(control);
    return content;
  }

  function firstUndoAction(box, shown) {
    if (box.planOperation.kind !== 'split') return true;
    const group = 'split:' + box.planOperation.outputNumbers.join(',');
    if (shown.has(group)) return false;
    shown.add(group);
    return true;
  }

  function renderPlan() {
    const active = Boolean(planMode && packing);
    $('packing-plan').hidden = !active;
    if (!active) {
      $('packing-plan-boxes').replaceChildren();
      return;
    }
    const boxes = visiblePlanBoxes();
    const parts = new Map();
    for (const box of boxes) {
      for (const item of box.items) parts.set(item.orderItemId, (parts.get(item.orderItemId) || 0) + 1);
    }
    const orders = new Map(getOrders().map(order => [order.id, order]));
    $('packing-plan-empty').hidden = Boolean(boxes.length);
    const fragment = document.createDocumentFragment();
    const shownLearning = new Set();
    const shownPayments = new Set();
    for (const box of boxes) {
      const editable = editablePlanBox(box), number = box.displayNumber;
      const combined = box.planOperation?.kind === 'merge';
      const sources = combined ? [...box.sourceBoxes].sort((a, b) => byOrderPosition(a, b) || planLabels.compare(a.displayNumber, b.displayNumber)) : [box];
      const card = element('article', undefined, combined ? 'pack-plan-card pack-plan-combined' : 'pack-plan-card');
      if (number != null) card.dataset.boxNumber = number;
      const heading = element('div', undefined, 'pack-plan-card-heading');
      const title = combined ? `[${number}: ${sources.map(source => source.displayNumber).join('+')}]`
        : boxTitle(box);
      const label = element('h3', title, 'pack-plan-badge');
      if (editable) {
        const selection = element('input');
        selection.type = 'checkbox'; selection.checked = selectedPlanBoxes.has(number);
        selection.setAttribute('aria-label', `${title} 선택`);
        selection.addEventListener('change', () => {
          if (selection.checked) selectedPlanBoxes.add(number);
          else selectedPlanBoxes.delete(number);
          packingFeedback(); syncControls();
        });
        heading.append(selection);
      }
      heading.append(label, element('small', `총 ${count(boxQuantity(box))}개`));
      if (box.items.length > 1) heading.append(element('span', '합배송', 'pack-plan-kind'));
      const split = box.items.some(({ orderItemId }) => parts.get(orderItemId) > 1 || orders.get(orderItemId)?.registeredQuantity > 0);
      if (split) {
        heading.append(element('span', '분리배송', 'pack-plan-kind pack-plan-kind-split'));
      }
      const actions = element('div', undefined, 'pack-plan-card-actions');
      if (canUndoPlanBox(box) && firstUndoAction(box, shownLearning)) {
        const kind = combined ? '합포장' : '분리';
        const undo = element('button', `${kind} 되돌리기`);
        undo.type = 'button'; undo.setAttribute('aria-label', `${title} ${kind} 되돌리기`);
        undo.addEventListener('click', () => {
          if (!isBusy() && canUndoPlanBox(box)) addPlanOperation({ kind: 'undo', box: number });
        });
        actions.append(undo);
      }
      if (!planOps.length && editable && box.canEditDelivery && onPlanDelivery) {
        const delivery = element('button', '상자 배송 정보');
        delivery.type = 'button';
        delivery.setAttribute('aria-label', `${title} 배송 정보 수정`);
        delivery.addEventListener('click', () => onPlanDelivery(orderById.get(box.items[0].orderItemId), { ...box, title: boxTitle(box) }));
        actions.append(delivery);
      }
      heading.append(actions); card.append(heading);
      const orderId = box.items[0].orderItemId;
      const shipping = box.shipping ?? orders.get(orderId)?.shipping;
      const recipient = shipping?.recipient || orderById.get(orderId)?.recipient;
      const address = [shipping?.baseAddress, shipping?.detailedAddress].filter(Boolean).join(' ');
      if (recipient || address) {
        const delivery = element('div', undefined, 'pack-plan-delivery');
        if (recipient) delivery.append(element('strong', recipient));
        if (address) delivery.append(element('span', address, 'pack-plan-address'));
        card.append(delivery);
      }
      if (box.needsReview || !boxInScope(box)) {
        card.append(element('p', !boxInScope(box) ? '함께 담긴 주문을 모두 조회하면 상자를 변경할 수 있습니다.'
          : box.canUndo ? '합포장을 되돌리면 주문별로 출고 여부를 다시 확인합니다.' : '주문 상태와 배송 정보를 확인해 주세요.',
          'pack-plan-note'));
      }
      const content = element('ul', undefined, 'pack-plan-items');
      for (const source of sources) {
        for (const item of source.items.filter(item => inScope(item.orderItemId))) {
          const product = orderById.get(item.orderItemId), line = element('li', undefined, 'pack-plan-item');
          if (combined) line.append(element('span', String(source.displayNumber), 'pack-plan-source'));
          line.append(element('strong', productLabel(product)), element('span', `${count(item.quantity)}개`, 'pack-plan-quantity'));
          if (!shownPayments.has(item.orderItemId)) {
            appendManualPayment(line, orders.get(item.orderItemId), onManualEdit);
            shownPayments.add(item.orderItemId);
          }
          if (product) line.append(element('small', orderNumber(product), 'pack-box-meta'));
          if (editable && !combined && item.quantity > 1 && box.items.length === 1) {
            const split = element('button', '포장 분할', 'pack-plan-split');
            split.type = 'button';
            split.setAttribute('aria-label', `${title} 나누기`);
            split.addEventListener('click', () => openPlanSplit(box));
            line.append(split);
          }
          content.append(line);
        }
      }
      card.append(content);
      appendPackingActions(card, orderId, box, shownLearning, true, split);
      fragment.append(card);
    }
    $('packing-plan-boxes').replaceChildren(fragment);
    if (initialPlanLink) {
      initialPlanLink = false;
      window.requestAnimationFrame?.(() => $('packing-plan').scrollIntoView({ block: 'start' }));
    }
  }

  function splitError(message = '') {
    const error = $('split-plan-error');
    error.textContent = message; error.hidden = !message;
  }

  function resizePlanSplit() {
    if (!splitPlanBox) return;
    const quantity = boxQuantity(splitPlanBox), parts = Number($('split-plan-count').value);
    if (!Number.isSafeInteger(parts) || parts < 2 || parts > quantity) {
      splitError(`상자 수를 2개부터 ${count(quantity)}개까지 입력해 주세요.`);
      return;
    }
    const cells = document.createDocumentFragment();
    splitQuantities = Array.from({ length: parts }, (_, index) => {
      const name = `${splitPlanBox.displayNumber}-${index + 1}`;
      const label = element('label', `상자 ${name} 수량`);
      const input = element('input'); input.type = 'number'; input.inputMode = 'numeric';
      input.min = '1'; input.max = String(quantity); input.step = '1'; input.required = true;
      input.value = String(Math.floor(quantity / parts) + Number(index < quantity % parts));
      input.addEventListener('input', () => splitError());
      label.append(input); cells.append(label);
      return input;
    });
    $('split-plan-quantities').replaceChildren(cells);
    splitError();
  }

  function openPlanSplit(box) {
    if (isBusy() || !planMode || !editablePlanBox(box)) return;
    splitPlanBox = box;
    $('split-plan-summary').textContent = `${boxTitle(box)} · 총 ${count(boxQuantity(box))}개`;
    $('split-plan-count').value = '2';
    $('split-plan-count').max = String(boxQuantity(box));
    resizePlanSplit();
    $('split-plan-dialog').showModal();
  }

  function savePlanSplit(event) {
    event.preventDefault();
    if (!splitPlanBox || isBusy()) return;
    const quantities = splitQuantities.map(input => Number(input.value));
    if (Number($('split-plan-count').value) !== quantities.length || quantities.length < 2
      || !quantities.every(value => Number.isSafeInteger(value) && value > 0)
      || quantities.reduce((sum, value) => sum + value, 0) !== boxQuantity(splitPlanBox)) {
      splitError(`각 상자 수량은 1개 이상이고 합계는 ${count(boxQuantity(splitPlanBox))}개여야 합니다.`);
      return;
    }
    const box = splitPlanBox.displayNumber;
    $('split-plan-dialog').close();
    addPlanOperation({ kind: 'split', box, quantities });
  }

  function closeDispatch() {
    $('dispatch-preview').hidden = true;
    $('dispatch-selected').hidden = true;
    $('dispatch-actions').hidden = false;
    dispatchChoices = [];
  }

  function render() {
    const { scrollX, scrollY } = window;
    remaining = packing ? remainingQuantities() : new Map();
    const listedOrders = getOrders();
    learningByOrder.clear();
    pendingItems.clear();
    for (const box of [...draftBoxes, ...(packing?.boxes || []).filter(box => releasedBoxes.has(box.id))]) {
      for (const item of box.items) pendingItems.add(item.orderItemId);
    }
    const listed = new Map(listedOrders.map(order => [order.id, order]));
    for (const entry of packing?.learning || []) {
      if (entry.orderItemIds.every(id => {
        const order = listed.get(id);
        return inScope(id) && order && (entry.needsReview || order.state === 'pending') && order.quantity === orderById.get(id)?.quantity;
      })) for (const id of entry.orderItemIds) learningByOrder.set(id, entry);
    }
    planOrderPositions = new Map(listedOrders.map(({ id }, index) => [id, index]));
    planBoxes = packing ? projectedPlan(packing, planOps, orderById) : [];
    packingFeedback();
    renderOrders();
    renderPlan();
    const visible = visibleBoxes(), boxes = visible.filter(boxInScope);
    const orders = packing?.orders.filter(order => inScope(order.id)) || [];
    const excluded = renderDispatchExclusions(listedOrders);
    $('dispatch-section').hidden = !orders.length && !boxes.length && !excluded;
    closeDispatch();
    if (packing) {
      const reviewBoxCount = boxes.filter(box => box.needsReview).length;
      const allocations = countsByOrder(visible);
      const allocatedQuantity = orders.reduce((sum, order) => sum + (allocations.get(order.id) || 0), 0);
      const unallocatedQuantity = orders.reduce((sum, order) => sum + (remaining.get(order.id) || 0), 0);
      const plannedBoxes = planMode && visiblePlanBoxes();
      const planned = plannedBoxes && countsByOrder(plannedBoxes);
      const summary = planned ? [
        `포장계획 ${count(plannedBoxes.length)}상자`,
        `배정 ${count(orders.reduce((sum, order) => sum + (planned.get(order.id) || 0), 0))}개`,
        `미배정 ${count(orders.reduce((sum, order) => sum + (order.state === 'pending' ? Math.max(0, order.quantity - (planned.get(order.id) || 0)) : 0), 0))}개`,
      ] : [`${hasPackingChanges() || hasPlanEdits() ? '저장 예정' : '저장한 상자'} ${count(boxes.length)}개`, `배정 ${count(allocatedQuantity)}개`, `미배정 ${count(unallocatedQuantity)}개`];
      if (reviewBoxCount) summary.push(`확인 필요 상자 ${count(reviewBoxCount)}개`);
      if (packing.boxes.some(box => !boxInScope(box) && box.items.some(item => inScope(item.orderItemId)))) {
        summary.push('함께 담긴 주문을 모두 조회하면 상자를 변경하거나 출고할 수 있습니다.');
      }
      $('packing-summary').textContent = summary.join(' · ');
    } else $('packing-summary').textContent = '';
    syncControls();
    if (window.scrollX !== scrollX || window.scrollY !== scrollY) {
      window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
    }
  }

  function toggleRelease(boxId) {
    if (isBusy()) return;
    const restoring = releasedBoxes.delete(boxId);
    if (restoring) {
      if ([...remainingQuantities().values()].some(value => value < 0)) {
        releasedBoxes.add(boxId);
        packingFeedback('같은 상품을 담은 새 상자에서 담기 취소를 먼저 눌러 주세요.', true);
        return;
      }
    } else releasedBoxes.add(boxId);
    render();
  }

  function addBox(event) {
    event.preventDefault();
    if (isBusy() || planMode || planOps.length || !selectedItems.size) return;
    const items = [...selectedItems].map(([orderItemId, quantity]) => ({ orderItemId, quantity }));
    if (items.some(({ orderItemId, quantity }) => !Number.isSafeInteger(quantity) || quantity < 1 || quantity > remaining.get(orderItemId))) {
      packingFeedback('담을 수량을 확인해 주세요.', true);
      return;
    }
    const selected = items.map(item => orderById.get(item.orderItemId));
    if (selected.length > 1 && selected.some(order => !order.destinationReady)) {
      packingFeedback('배송지 확인이 필요한 주문은 하나씩 선택해 상자를 만들어 주세요.', true);
      return;
    }
    if (new Set(selected.map(order => order.destinationGroup)).size > 1) {
      packingFeedback('수취인 또는 배송지가 다릅니다. 주문을 하나씩 선택해 각각 상자를 만들어 주세요.', true);
      return;
    }
    draftBoxes.push({ items, needsReview: selected.some(order => !order.destinationReady) });
    selectedItems.clear();
    render();
    $('save-packing').focus({ preventScroll: true });
  }

  function discardChanges() {
    releasedBoxes.clear(); draftBoxes = []; selectedItems.clear(); clearPlan();
  }

  function setState(data, orderIds) {
    if (orderIds !== undefined) scopeOrderIds = new Set(orderIds);
    addressReviewEnabled = data ? data.addressReviewEnabled ?? addressReviewEnabled : false;
    packing = data; orderById = new Map((data?.orders || []).map(order => [order.id, order]));
    discardChanges(); seedPlan(); render();
  }

  async function savePacking() {
    if (!planMode && hasPlanEdits()) return savePlan();
    if (isBusy() || selectedItems.size || !hasPackingChanges()) return;
    setBusy(true); packingFeedback('포장 변경을 저장하고 있습니다.');
    try {
      const suggestion = draftBoxes[0]?.suggestion;
      const change = suggestion && !releasedBoxes.size && draftBoxes.every(box => box.suggestion === suggestion)
        ? { learningAction: { kind: 'apply', orderItemId: suggestion.orderItemIds[0] } }
        : { removeBoxIds: [...releasedBoxes], boxes: draftBoxes.map(({ items }) => ({ items })) };
      const data = await api(endpoint, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: packing.version, ...change }) });
      setState(data);
      message('포장 변경을 저장했습니다.');
    } catch (error) {
      packingFeedback(error.status === 409 ? `${error.message} 변경을 취소하고 목록을 새로고침할 수 있습니다.` : error.message, true);
    } finally { setBusy(false); }
  }

  function renderDispatchCount() {
    const selected = dispatchChoices.filter(choice => choice.checked);
    $('dispatch-selected').hidden = false;
    $('dispatch-selected').textContent = `선택 ${count(selected.length)}상자 · 상품 ${count(selected.reduce((sum, item) => sum + item.quantity, 0))}개`;
    syncControls();
  }

  function dispatchRequest(choices) {
    return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      expectedVersion: packing.version, boxIds: choices.flatMap(item => item.boxId ? [item.boxId] : []),
      orderItemIds: choices.flatMap(item => item.orderItemId ? [item.orderItemId] : []),
    }) };
  }

  function dispatchSummary(choice, listedOrders) {
    const { box, quantity } = choice;
    const items = box?.items ?? [choice];
    const firstId = items[0].orderItemId;
    const shipping = box?.shipping ?? listedOrders.get(firstId)?.shipping;
    const recipient = shipping?.recipient || orderById.get(firstId)?.recipient || '수취인 미확인';
    const delivery = element('span', undefined, 'dispatch-delivery');
    const contact = element('span', undefined, 'intake-delivery-contact');
    contact.append(element('strong', recipient));
    if (shipping?.phone) contact.append(element('span', shipping.phone, 'intake-delivery-phone'));
    delivery.append(contact);
    const combined = items.length > 1;
    const split = items.some(item => orderById.get(item.orderItemId)?.quantity > item.quantity
      || listedOrders.get(item.orderItemId)?.registeredQuantity > 0);
    const address = [shipping?.baseAddress, (split || box?.hasDeliveryOverride) && shipping?.detailedAddress].filter(Boolean).join(' ');
    if (address) delivery.append(element('small', address, 'dispatch-address'));
    if (box || split) {
      const packingInfo = element('span', undefined, 'dispatch-packing');
      if (combined) packingInfo.append(element('span', '합배송', 'pack-kind'));
      if (split) packingInfo.append(element('span', '분리배송', 'pack-kind pack-kind-split'));
      if (box) packingInfo.append(element('small', `${boxTitle(box)} · ${count(quantity)}개`));
      delivery.append(packingInfo);
    }

    const products = element('span', undefined, 'dispatch-products');
    for (const item of items) {
      const order = orderById.get(item.orderItemId);
      const line = element('span', undefined, 'dispatch-product');
      const info = element('span');
      const channel = providerNames[order.provider] || order.provider;
      info.append(element('span', productLabel(order), 'dispatch-name'),
        element('small', [channel, orderNumber(order)].filter(Boolean).join(' · '), 'dispatch-reference'));
      line.append(info, element('strong', `${count(item.quantity)}개`, 'dispatch-quantity'));
      products.append(line);
    }
    return [delivery, products];
  }

  async function openDispatch() {
    if (isBusy() || !packing) return;
    if (dispatchBlocked()) return;
    if (addressReviewEnabled) {
      const candidates = eligibleDispatch(true);
      if (!candidates.length) return;
      setBusy(true); message('출고할 상자의 배송지를 확인하고 있습니다.');
      try {
        const checked = await api('/api/order-intake/dispatch/address-check', dispatchRequest(candidates));
        setState(checked);
        message(eligibleDispatch().length ? '' : '배송지를 확인한 뒤 출고 등록해 주세요.');
      } catch (error) {
        message(error.message, true);
        return;
      } finally { setBusy(false); }
    }
    dispatchChoices = eligibleDispatch().map(item => ({ ...item, checked: true }));
    if (!dispatchChoices.length) return;
    const listedOrders = new Map(getOrders().map(order => [order.id, order]));
    const fragment = document.createDocumentFragment();
    for (const item of dispatchChoices) {
      const row = element('li', undefined, 'dispatch-choice'), label = element('label');
      const check = element('input'); check.type = 'checkbox'; check.checked = true;
      check.addEventListener('change', () => { item.checked = check.checked; renderDispatchCount(); });
      label.append(check, ...dispatchSummary(item, listedOrders));
      row.append(label); fragment.append(row);
    }
    $('dispatch-choices').replaceChildren(fragment);
    $('dispatch-actions').hidden = true; $('dispatch-preview').hidden = false;
    renderDispatchCount(); $('dispatch-choices').querySelector('input')?.focus();
  }

  async function registerDispatch() {
    const selected = dispatchChoices.filter(choice => choice.checked);
    if (isBusy() || dispatchBlocked() || !selected.length) return;
    setBusy(true); message('출고 등록 중…');
    try {
      const data = await api('/api/order-intake/dispatch', dispatchRequest(selected));
      onDispatch?.();
      window.location.assign(`/shipping-board.html?${new URLSearchParams({ date: data.date })}`);
    } catch (error) {
      setBusy(false);
      if (error.code === 'dispatch_address_review_required') await reloadOrders();
      message(error.status === 409 && error.code !== 'dispatch_address_review_required'
        ? `${error.message} 목록을 새로고침해 주세요.` : error.message, true);
    }
  }

  $('pack-form').addEventListener('submit', addBox);
  $('clear-pack-selection').addEventListener('click', () => { selectedItems.clear(); selectedPlanBoxes.clear(); render(); });
  $('automatic-packing-toggle').addEventListener('click', toggleAutomaticPacking);
  $('packing-plan-toggle').addEventListener('click', togglePlan);
  $('merge-plan-boxes').addEventListener('click', mergePlanBoxes);
  $('save-packing-plan').addEventListener('click', savePlan);
  $('discard-packing-plan').addEventListener('click', () => {
    clearPlan(); setPlanMode(false); render(); $('packing-plan-toggle').focus({ preventScroll: true });
  });
  $('split-plan-count').addEventListener('input', resizePlanSplit);
  $('split-plan-form').addEventListener('submit', savePlanSplit);
  $('cancel-plan-split').addEventListener('click', () => $('split-plan-dialog').close());
  $('split-plan-dialog').addEventListener('close', () => { splitPlanBox = null; splitQuantities = []; });
  $('reload-packing').addEventListener('click', reloadOrders);
  $('save-packing').addEventListener('click', savePacking);
  $('discard-changes').addEventListener('click', () => { discardChanges(); render(); message('포장 변경을 취소했습니다.'); });
  $('open-dispatch').addEventListener('click', openDispatch);
  $('cancel-dispatch').addEventListener('click', () => { closeDispatch(); syncControls(); $('open-dispatch').focus(); });
  $('confirm-dispatch').addEventListener('click', registerDispatch);
  return { setState, picker, visibleBoxes, plannedOrderIds, order: id => orderById.get(id), version: () => packing?.version, hasChanges, showPendingAction, syncControls };
}
