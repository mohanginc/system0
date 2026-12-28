import { randomUUID } from 'node:crypto';

const path = '/api/order-intake/exchanges';
const webTarget = { page: 'intake' };
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] });
const won = { type: 'integer', minimum: 0 };
const shippingFields = ['recipient', 'phone', 'baseAddress', 'detailedAddress', 'postalCode', 'memo'];
const movementLabels = {
  price_received: '상품 차액 받기', price_refunded: '상품 차액 환불',
  shipping_received: '교환 배송비 받기', shipping_refunded: '교환 배송비 환불',
  outbound_shipping_cost: '회사 부담 재발송 배송비', return_shipping_cost: '회사 부담 회수 배송비',
};

export function exchangeTools({ tool, date, string, choice, object, positiveId }) {
  return [
    tool('create_direct_exchange', '직원이 요청한 직접 교환을 조회한 원상품주문과 연결해 저장한다. originalItemId는 read_order_management에서 확인한 교환 가능한 원상품주문 id다. 배송 근거를 선택할 때 직원에게는 원래 상자의 dispatchNumber 또는 이전 상자 번호를 안내하고, originalBoxId에는 그 상자의 내부 id를 넣는다. 분리배송에서 상자가 여러 개이고 대상을 확인할 수 없으면 직원에게 묻는다. 보낼 상품과 수량을 직원에게 확인한다. 등록 상품은 search_product_catalog에서 확인한 barcode, 임의 상품은 직원이 정한 name을 사용한다. shipping=null은 원출고 배송지를 사용한다. 배송지를 바꾸려면 직원이 명시한 필드만 넣고 그대로 둘 필드는 null로 둔다. 새 배송메시지가 있을 때만 memo를 지정한다. 기본은 after_return(회수 확인 후 발송)과 pending(회수 대기)이며 고객이 허용한 경우에만 ship_first 또는 not_required를 지정한다. 작업일 기본은 한국 시간 오늘이다. 반환된 교환번호와 상품주문 id로 포장·출고를 이어갈 수 있다. 접수 자체는 결제·환불·출고를 실행하지 않는다.', {
      originalItemId: positiveId, originalBoxId: nullable(positiveId), workDate: nullable(date),
      product: { anyOf: [object({ barcode: string, quantity: positiveId }), object({ name: string, quantity: positiveId })] },
      shipping: nullable(object(Object.fromEntries(shippingFields.map(field => [field, nullable(string)])))),
      reason: string, releaseMode: choice('after_return', 'ship_first'), recovery: choice('pending', 'not_required'),
    }),
    tool('read_direct_exchanges', '직접 교환의 원주문·회수·출고·정산 기록을 가져온다. exchangeId(교환 상세 id), originalItemId(원상품주문의 id), orderItemId(교환 상품주문의 id) 중 조회한 값 하나만 넣고 나머지는 null로 둔다. 교환번호나 원주문번호만 알면 먼저 read_order_management로 정확한 상품주문을 찾는다. 재출고 상자의 dispatchNumber는 출고번호, trackingNumber는 연결된 택배사 송장번호다.', {
      exchangeId: nullable(positiveId), originalItemId: nullable(positiveId), orderItemId: nullable(positiveId),
    }),
    tool('update_exchange_recovery', '조회한 교환의 회수 상태를 사용자가 확인한 값대로 저장한다. pending은 회수 대기, received는 실물 회수 확인, not_required는 회수 없음이다. 회수 확인 후 발송 건은 received 또는 not_required가 되어야 출고 가능하다. 별도로 출고를 요청했다면 최신 포장 목록으로 이어간다.', {
      exchangeId: positiveId, recovery: choice('pending', 'received', 'not_required'),
    }),
    tool('record_exchange_movement', '조회한 교환에 직원이 명시한 정산 항목을 한 건 기록한다. price_received는 상품 차액 입금, price_refunded는 상품 차액 환불, shipping_received는 고객 부담 배송비 입금, shipping_refunded는 고객 부담 배송비 환불, outbound_shipping_cost는 회사 부담 재발송비, return_shipping_cost는 회사 부담 회수비다. agreedAmount는 합의한 양의 원화 금액이다. 실제로 돈이 오가지 않았으면 settledAmount와 settledDate 둘 다 null, 실제로 오갔으면 확인한 금액과 한국 날짜를 넣는다. 기존 정산 항목의 실제 입출금 확인은 settle_exchange_movement를 사용한다. 돈을 이체하거나 쇼핑몰 정산을 바꾸지 않는다.', {
      exchangeId: positiveId, kind: choice(...Object.keys(movementLabels)), agreedAmount: positiveId,
      settledAmount: nullable(won), settledDate: nullable(date),
    }),
    tool('settle_exchange_movement', '조회한 기존 교환 정산 항목의 실제 입출금액과 한국 날짜를 저장한다. 동일 교환에 같은 종류가 여러 건이면 대상 금액·항목을 확인한다. 신규 합의 항목은 record_exchange_movement로 기록한다. 돈을 이체하거나 쇼핑몰 정산을 바꾸지 않는다.', {
      exchangeId: positiveId, movementId: positiveId, settledAmount: won, settledDate: date,
    }),
    tool('read_exchange_settlement', '지정한 한국 월(YYYY-MM)의 직접 교환 실제 입출금만 집계한다. productSalesAdjustment는 받은 상품 차액에서 환불한 차액을 뺀 상품 매출 조정, shippingIncome은 받은 배송비에서 환불 배송비를 뺀 값, shippingExpense는 회사가 부담한 재발송·회수 배송비다. 합의만 한 금액과 원판매 매출은 이 집계에 포함되지 않는다.', {
      month: { type: 'string', pattern: '^[0-9]{4}-(?:0[1-9]|1[0-2])$' },
    }),
    tool('attach_exchange_tracking', '직원이 요청하면 조회한 직접 교환의 재출고 상자에 현재 메시지의 로젠 출력완료 엑셀 한 개를 연결한다. 로젠에 올리는 주문등록용 파일과 구분한다. 저장은 실제 출고번호가 맞는 상자에만 적용되며 네이버·쿠팡 송장이나 원주문을 바꾸지 않는다. 첨부가 없거나 상자·송장이 모호하면 필요한 확인을 안내한다.', {
      exchangeId: positiveId,
    }),
  ];
}

export function exchangeHandlers({ api, json, applied, seenManaged, attachments, attachmentForm }) {
  const seenExchanges = new Map(), pendingWrites = new Map();
  const blocked = reason => ({ ok: false, reason, webTarget });
  const remember = exchange => {
    seenExchanges.set(exchange.id, exchange);
    const { id, orderItemId, orderId, workDate, originalItemId, originalOrderId, originalProductOrderId, originalBoxId,
      productName, skuBarcode, quantity, registeredQuantity, releaseMode, recovery, movements, dispatchBoxes } = exchange;
    return { id, orderItemId, orderId, workDate, originalItemId, originalOrderId, originalProductOrderId, originalBoxId,
      productName, skuBarcode, quantity, registeredQuantity, releaseMode, recovery, hasReason: Boolean(exchange.reason),
      movements: movements?.map(({ id, kind, agreedAmount, settledAmount, settledDate }) => ({ id, kind, agreedAmount, settledAmount, settledDate })),
      dispatchBoxes: dispatchBoxes.map(({ id, dispatchNumber, trackingNumber }) => ({ id, ...(dispatchNumber ? { dispatchNumber } : {}), trackingNumber })),
    };
  };
  const post = async (route, input, label) => {
    const key = JSON.stringify([route, input]);
    if (!pendingWrites.has(key)) pendingWrites.set(key, randomUUID());
    try {
      const { exchange, created } = await api(route, json('POST', { ...input, requestId: pendingWrites.get(key) }));
      if (created) applied.push(`${label} · ${exchange.orderId}`);
      return { exchange: remember(exchange), alreadyCompleted: created === false, webTarget };
    } catch (error) {
      return blocked(error.message);
    }
  };
  const patch = async (route, body, label) => {
    try {
      const { exchange } = await api(route, json('PATCH', body));
      applied.push(`${label} · ${exchange.orderId}`);
      return { exchange: remember(exchange), webTarget };
    } catch (error) {
      return blocked(error.message);
    }
  };
  return {
    async create_direct_exchange({ originalItemId, originalBoxId, workDate, product, shipping, reason, releaseMode, recovery }) {
      if (!seenManaged.get(originalItemId)?.exchangeEligible) return blocked('직접 교환을 만들 수 있는 원상품주문을 먼저 정확히 조회해 주세요.');
      const changes = Object.fromEntries(shippingFields.filter(field => shipping?.[field] != null)
        .map(field => [field, shipping[field].trim()]));
      const selection = Object.hasOwn(product, 'barcode') ? { barcode: product.barcode.trim() } : { name: product.name.trim() };
      return post(path, { originalItemId, ...(originalBoxId === null ? {} : { originalBoxId }), ...(workDate ? { workDate } : {}),
        product: { ...selection, quantity: product.quantity }, ...(Object.keys(changes).length ? { shipping: changes } : {}),
        reason: reason.trim(), releaseMode, recovery }, '직접 교환 접수');
    },
    async read_direct_exchanges({ exchangeId, originalItemId, orderItemId }) {
      if ([exchangeId, originalItemId, orderItemId].filter(Boolean).length !== 1) return blocked('조회할 교환 또는 상품주문을 하나 지정해 주세요.');
      if (exchangeId) {
        const { exchange } = await api(`${path}/${exchangeId}`);
        return { exchange: remember(exchange), webTarget };
      }
      const query = new URLSearchParams(originalItemId ? { originalItemId } : { orderItemId });
      const { exchanges } = await api(`${path}?${query}`);
      return { exchanges: exchanges.map(remember), webTarget };
    },
    async update_exchange_recovery({ exchangeId, recovery }) {
      const current = seenExchanges.get(exchangeId);
      if (!current) return blocked('회수 상태를 변경할 교환을 먼저 조회해 주세요.');
      return patch(`${path}/${exchangeId}/recovery`, { expectedVersion: current.version, recovery }, '교환 회수 상태 저장');
    },
    async record_exchange_movement({ exchangeId, kind, agreedAmount, settledAmount, settledDate }) {
      if (!seenExchanges.has(exchangeId)) return blocked('정산을 기록할 교환을 먼저 조회해 주세요.');
      if ((settledAmount === null) !== (settledDate === null)) return blocked('실제 입출금액과 날짜를 함께 확인해 주세요.');
      return post(`${path}/${exchangeId}/movements`, { kind, agreedAmount, settledAmount, settledDate }, movementLabels[kind] + ' 기록');
    },
    async settle_exchange_movement({ exchangeId, movementId, settledAmount, settledDate }) {
      const current = seenExchanges.get(exchangeId)?.movements.find(movement => movement.id === movementId);
      if (!current) return blocked('확정할 교환 정산 항목을 먼저 조회해 주세요.');
      return patch(`${path}/${exchangeId}/movements/${movementId}`, { expectedVersion: current.version, settledAmount, settledDate }, '교환 실제 입출금 저장');
    },
    async read_exchange_settlement({ month }) {
      const { productSalesAdjustment, shippingIncome, shippingExpense, movementCount } = await api(`${path}/settlement?${new URLSearchParams({ month })}`);
      return { month, productSalesAdjustment, shippingIncome, shippingExpense, movementCount, webTarget };
    },
    async attach_exchange_tracking({ exchangeId }) {
      if (!seenExchanges.has(exchangeId)) return blocked('송장을 연결할 직접 교환을 먼저 조회해 주세요.');
      if (attachments?.length !== 1) return blocked('로젠 출력완료 엑셀 한 개를 이 메시지에 첨부해 주세요.');
      try {
        const form = await attachmentForm();
        const file = form.get('files');
        form.delete('files');
        form.set('file', file);
        const { exchange, attached, unchanged, boxIds } = await api(`${path}/${exchangeId}/tracking`, { method: 'POST', body: form });
        if (attached) applied.push(`교환 송장 연결 · ${exchange.orderId}`);
        return { exchange: remember(exchange), attached, unchanged, boxIds, webTarget };
      } catch (error) {
        return blocked(error.message);
      }
    },
  };
}
