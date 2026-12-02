const exchangePath = '/api/order-intake/exchanges';
const recoveryLabels = { pending: '회수 대기', received: '회수 완료', not_required: '회수 없음' };
const movementLabels = {
  price_received: '상품 차액 수취', price_refunded: '상품 차액 환불',
  shipping_received: '고객 배송비 수취', shipping_refunded: '고객 배송비 환불',
  outbound_shipping_cost: '재발송 택배비', return_shipping_cost: '회수 택배비',
};
const won = value => `${Number(value).toLocaleString('ko-KR')}원`;
const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export function createExchangeManager({ $, element, api, canUpdateOrders, setBusy, refreshAfterWrite }) {
  const dialog = $('exchange-management'), fields = $('exchange-management-fields');
  const settlement = $('exchange-settlement'), settlementMonth = $('exchange-settlement-month');
  let current = null, sourceOrder = null, editingMovement = null, movementSubmission = null, waiting = false;
  let settlementRequest = 0;

  function notice(text, error = false) {
    const errorNode = $('exchange-management-error'), statusNode = $('exchange-management-status');
    const visible = error ? errorNode : statusNode;
    errorNode.hidden = statusNode.hidden = true;
    visible.textContent = text;
    visible.hidden = !text;
  }

  function setWaiting(value) {
    waiting = fields.disabled = value;
    setBusy(value);
  }

  function editMovement(movement = null) {
    editingMovement = movement;
    const actual = $('exchange-settled-amount'), date = $('exchange-settled-date');
    $('exchange-movement-form').reset();
    $('exchange-movement-kind-field').hidden = $('exchange-agreed-field').hidden = Boolean(movement);
    $('exchange-movement-kind').disabled = $('exchange-agreed-amount').disabled = Boolean(movement);
    actual.required = date.required = Boolean(movement);
    if (movement) {
      actual.value = movement.settledAmount ?? movement.agreedAmount;
      date.value = movement.settledDate || '';
      actual.focus();
    }
    $('exchange-movement-cancel').hidden = !movement;
    $('exchange-movement-save').textContent = movement ? `${movementLabels[movement.kind]} 실제 내역 저장` : '입출금 추가';
  }

  function render(exchange) {
    current = exchange;
    $('exchange-history').hidden = true;
    $('exchange-details').hidden = false;
    $('exchange-management-reload').hidden = false;
    $('exchange-history-back').hidden = Boolean(sourceOrder?.exchangeId);
    const number = element('a', `교환 ${exchange.orderId}`, 'intake-exchange-link');
    number.href = `/?${new URLSearchParams({ orderNumber: exchange.orderId })}`;
    $('exchange-details-summary').replaceChildren(number,
      element('p', `원주문 ${exchange.originalOrderId} · ${exchange.productName} ${exchange.quantity}개`),
      element('p', `${exchange.releaseMode === 'ship_first' ? '먼저 발송' : '회수 확인 후 발송'} · 출고 등록 ${exchange.registeredQuantity}/${exchange.quantity}개`),
      element('p', exchange.reason));
    $('exchange-recovery').value = exchange.recovery;
    const movements = exchange.movements || [];
    $('exchange-movement-list').hidden = !movements.length;
    $('exchange-movement-list').replaceChildren(...movements.map(movement => {
      const line = element('li', '');
      const actual = movement.settledAmount == null ? '처리 전' : `실제 ${won(movement.settledAmount)} · ${movement.settledDate}`;
      const edit = element('button', movement.settledAmount == null ? '처리 확인' : '실제 내역 수정');
      edit.type = 'button';
      edit.addEventListener('click', () => editMovement(movement));
      line.append(element('div', `${movementLabels[movement.kind]} · 예정 ${won(movement.agreedAmount)} · ${actual}`), edit);
      return line;
    }));
    const boxes = exchange.dispatchBoxes || [];
    $('exchange-tracking-form').hidden = !boxes.length;
    $('exchange-tracking-list').replaceChildren(...boxes.map(({ id, dispatchNumber, trackingNumber }) => {
      const title = dispatchNumber ? `출고 상자 ${dispatchNumber}` : `상자 ${id}`;
      return element('li', `${title} · ${trackingNumber || '송장 연결 전'}`);
    }));
    editMovement();
  }

  async function read(id) {
    notice('');
    setWaiting(true);
    try {
      const { exchange } = await api(`${exchangePath}/${id}`);
      render(exchange);
    } catch (error) { notice(error.message, true); }
    finally { setWaiting(false); }
  }

  async function open(order) {
    if (!canUpdateOrders()) return;
    sourceOrder = order;
    current = null;
    $('exchange-details').hidden = $('exchange-history').hidden = $('exchange-management-reload').hidden = $('exchange-history-back').hidden = true;
    $('exchange-tracking-form').reset();
    notice('');
    if (!dialog.open) dialog.showModal();
    if (order.exchangeId) return read(order.exchangeId);
    setWaiting(true);
    try {
      const { exchanges } = await api(`${exchangePath}?originalItemId=${order.id}`);
      const history = $('exchange-history');
      history.replaceChildren(...exchanges.map(exchange => {
        const line = element('li', '');
        const button = element('button', `${exchange.productName} · ${exchange.workDate} 교환 열기`);
        button.type = 'button';
        button.addEventListener('click', () => read(exchange.id));
        line.append(element('div', `${exchange.orderId} · ${recoveryLabels[exchange.recovery]} · 출고 ${exchange.registeredQuantity}/${exchange.quantity}개`), button);
        return line;
      }));
      history.hidden = !exchanges.length;
      if (!exchanges.length) notice('이 주문에 연결된 교환 내역이 없습니다.');
    } catch (error) { notice(error.message, true); }
    finally { setWaiting(false); }
  }

  async function write(suffix, options, savedMessage) {
    if (!current || waiting || !canUpdateOrders()) return false;
    notice('');
    setWaiting(true);
    try {
      const data = await api(`${exchangePath}/${current.id}${suffix}`, options);
      render(data.exchange);
      const refreshError = await refreshAfterWrite();
      notice([savedMessage, refreshError].filter(Boolean).join(' '), Boolean(refreshError));
      return true;
    } catch (error) {
      notice(error.message, true);
      return false;
    } finally { setWaiting(false); }
  }

  async function readSettlement() {
    const request = ++settlementRequest;
    const status = $('exchange-settlement-status'), totals = $('exchange-settlement-totals');
    totals.hidden = true;
    status.textContent = '교환 정산을 불러오는 중입니다.';
    try {
      const { productSalesAdjustment, shippingIncome, shippingExpense, movementCount } = await api(`${exchangePath}/settlement?${new URLSearchParams({ month: settlementMonth.value })}`);
      if (request !== settlementRequest) return;
      $('exchange-settlement-sales').textContent = won(productSalesAdjustment);
      $('exchange-settlement-income').textContent = won(shippingIncome);
      $('exchange-settlement-expense').textContent = won(shippingExpense);
      status.textContent = `실제 입출금 처리일 기준 · ${movementCount}건`;
      totals.hidden = false;
    } catch (error) { if (request === settlementRequest) status.textContent = error.message; }
  }

  function openSettlement(month) {
    settlementMonth.value = month;
    settlement.showModal();
    return readSettlement();
  }

  $('exchange-recovery-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!current) return;
    return write('/recovery', json('PATCH', { expectedVersion: current.version, recovery: $('exchange-recovery').value }), '회수 상태를 저장했습니다.');
  });
  $('exchange-movement-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (!current) return;
    const amount = $('exchange-settled-amount'), settledAmount = amount.value ? amount.valueAsNumber : null;
    const settledDate = $('exchange-settled-date').value || null;
    if ((settledAmount === null) !== (settledDate === null)) return notice('실제 금액과 처리일을 함께 입력해 주세요.', true);
    if (editingMovement) return write(`/movements/${editingMovement.id}`, json('PATCH',
      { expectedVersion: editingMovement.version, settledAmount, settledDate }), '실제 입출금 내역을 저장했습니다.');
    const payload = { kind: $('exchange-movement-kind').value, agreedAmount: $('exchange-agreed-amount').valueAsNumber, settledAmount, settledDate };
    const signature = JSON.stringify([current.id, payload]);
    if (movementSubmission?.signature !== signature) movementSubmission = { signature, requestId: crypto.randomUUID() };
    if (await write('/movements', json('POST', { ...payload, requestId: movementSubmission.requestId }), '교환 입출금을 추가했습니다.')) movementSubmission = null;
  });
  $('exchange-tracking-form').addEventListener('submit', async event => {
    event.preventDefault();
    const file = $('exchange-tracking-file').files[0];
    if (!file) return;
    const body = new FormData();
    body.append('file', file);
    if (await write('/tracking', { method: 'POST', body }, '교환 송장을 확인했습니다.')) $('exchange-tracking-form').reset();
  });
  $('exchange-movement-cancel').addEventListener('click', () => editMovement());
  $('exchange-history-back').addEventListener('click', () => { if (sourceOrder && !waiting) open(sourceOrder); });
  $('exchange-management-reload').addEventListener('click', () => { if (current && !waiting) read(current.id); });
  $('close-exchange-management').addEventListener('click', () => { if (!waiting) dialog.close(); });
  dialog.addEventListener('cancel', event => { if (waiting) event.preventDefault(); });
  dialog.addEventListener('close', () => { current = sourceOrder = null; });
  $('exchange-settlement-form').addEventListener('submit', event => { event.preventDefault(); return readSettlement(); });
  $('close-exchange-settlement').addEventListener('click', () => settlement.close());
  return { open, openSettlement };
}
