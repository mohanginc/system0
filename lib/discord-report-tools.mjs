export function reportTools({ tool, date, string }) {
  const optional = schema => ({ anyOf: [schema, { type: 'null' }] });
  const positiveId = { type: 'integer', minimum: 1 };
  return [
    tool('get_shipping_board', '확인한 주문의 출고보드를 조회한다. 상품 목록은 웹 카드의 작업 우선순위로 정렬되어 있으므로 보드 순서를 요청하면 반환 순서를 따른다. 날짜 전체는 batchId와 registeredAt을 모두 null로, 기존 엑셀 작업은 batchId로 조회한다. 오전·오후 등 개별 작업은 날짜 전체 결과의 dispatchJobs에서 한국 시간으로 찾아 ISO 시각을 registeredAt에 그대로 넣는다. 등록 출고의 boxCount는 출고 상자 수, quantity는 해당 상품 수, dispatchNumbers는 작업 대상 상자의 번호다. 오늘 날짜 전체에서는 상품별 groupKey, readyStock(기존 포장 재고), additionalProduction(추가 생산 수량), packingBoxCount(최종 포장할 상자 수)를 반환한다. 기존 재고와 추가 생산은 미입력이면 null이다. 오늘 전체에는 판매채널 등록 확인이 끝나지 않은 이전 상자가 포함되며 송장 연결만으로 포장 대상에서 빠지지 않는다. 송장 입력 · 미포장 표시 상자도 포함한다. carryovers에 최초 등록일과 출고번호가 있다. 현재 송장 연결 후 7일이 지난 미확인 이월 상자에는 longUnconfirmed가 표시된다. 취소·보류는 작업 수량에 포함하지 않는다. 기존 엑셀 작업의 단위는 출고 묶음이다. search=null은 전체이며 상품명이나 바코드로 검색한다.', {
      date, batchId: optional(positiveId), registeredAt: optional(string), search: optional(string),
    }),
    tool('set_shipping_ready_stock', '직원이 오늘 출고보드의 기존 포장 재고 수량을 저장하거나 입력을 지우라고 명시했을 때 사용한다. get_shipping_board에서 오늘 날짜 전체를 조회해 지정 상품과 포장 구성이 일치하는 groupKey를 그대로 넣는다. 후보가 여럿이면 먼저 확인한다. quantity는 재고 상자 수이며 0도 입력으로 저장한다. 입력을 지워 달라고 한 경우에만 null을 사용한다. 저장 결과의 전체 출고 상자 수와 포장할 상자 수를 안내한다.', {
      date, groupKey: string, quantity: optional({ type: 'integer', minimum: 0 }),
    }),
    tool('set_shipping_additional_production', '직원이 오늘 특정 상품의 추가 생산을 요청하거나 해당 수량을 지우라고 했을 때 사용한다. get_shipping_board에서 오늘 날짜 전체를 조회해 상품과 포장 구성이 일치하는 groupKey를 사용한다. 후보가 여럿이면 먼저 확인한다. quantity는 오늘 별도로 만들 전체 추가 생산 상자 수다. null은 입력 지우기다. 저장 결과의 추가 생산과 최종 포장할 상자 수를 안내한다.', {
      date, groupKey: string, quantity: optional({ type: 'integer', minimum: 0 }),
    }),
    tool('get_logen_export', '출고보드의 로젠 주문등록용 엑셀에 포함될 상자 수를 확인하고 로그인 후 다운로드하는 링크를 안내한다. 오늘 전체(registeredAt=null)는 당일 등록분과 송장 없는 정상 이월분을 포함한다. 송장 연결·검토 중인 이월분은 제외한다. 과거 날짜와 개별 작업은 해당 등록분만 담는다. 개별 작업은 get_shipping_board의 해당 날짜 dispatchJobs에서 대상을 찾고 ISO 시각을 registeredAt에 그대로 넣는다.', {
      date, registeredAt: optional(string),
    }),
    tool('attach_logen_export', '직원이 현재 채팅으로 로젠 주문등록용 엑셀 전달을 요청했을 때 같은 출고보드 엑셀을 응답에 직접 첨부한다. 오늘 전체는 오늘 날짜로 한 번만 요청한다. 송장 없는 정상 이월분도 포함된다. 개별 작업이면 확인한 ISO 등록 시각을 registeredAt에 넣고 날짜 전체 요청이면 null을 넣는다. 여러 작업의 파일은 각각 호출한다. 특정 상자만 따로 받을 수 없으므로 요청한 범위보다 넓은 파일은 확인 후 첨부한다. 수량이나 링크만 요청했으면 get_logen_export를 사용한다.', {
      date, registeredAt: optional(string),
    }),
    tool('check_shipping_cancellations', '직원이 네이버 취소 상태를 실제 출고에 반영하라고 명시한 경우에만 지정일의 상자를 조회해 취소·보류를 저장한다. 오늘은 미완료 이월을 포함한다. 네이버·쿠팡 취소 경고 조회만 요청하면 get_shipping_board에서 오늘 전체를 읽는다. 자동 경고는 출고 수량이나 엑셀을 바꾸지 않는다.', { date }),
    tool('list_shipping_dates', '출고 보드 달력에서 YYYY-MM 월의 작업이 있는 날짜, 날짜별 작업 수, 송장 등록 확인 상태를 조회한다.', {
      month: { type: 'string', pattern: '^\\d{4}-(0[1-9]|1[0-2])$' },
    }),
    tool('preview_new_orders', '직원이 네이버 신규 주문을 요청했을 때 출고 보드의 신규 주문 현황을 실시간 조회한다. 결제 시각 기준 잔여 수량의 단위는 개다. 주문 상태 변경은 없고 상품명 정리에 AI를 사용할 수 있다. search=null은 전체다.', {
      search: optional(string),
    }),
    tool('search_product_catalog', '상품·바코드 화면의 등록 제품과 바코드 없는 정리된 제품명을 조회한다. 등록 제품의 shippingFeeKrw는 로젠 엑셀에 적용되는 배송비(원)다. search=null은 전체, 검색어는 제품명 일부 또는 바코드다. 제품 등록과 이름 연결은 상품·바코드 웹 화면에서 한다.', {
      search: optional(string),
    }),
    tool('read_product_costs', '상품·바코드 관리와 동일하게 지정한 등록 바코드 제품의 단위 원가와 적용 시작일 기록을 조회한다. 바코드를 모르면 상품 카탈로그에서 후보를 먼저 확인한다.', { barcode: string }),
    tool('add_product_cost', '직원이 바코드 또는 확실히 식별된 상품, 적용 시작일, 원 단위 원가를 요청했을 때 적용일별 원가를 추가한다. 해당 상품의 원가 기록을 먼저 읽고, 사용자가 지정하지 않은 가격이나 적용일은 추정하지 않는다. 기존 원가 기록과 주문에 보존된 적용 원가는 유지된다.', {
      barcode: string, effectiveDate: date, unitCostKrw: { type: 'integer', minimum: 0 },
    }),
    tool('set_product_shipping_fee', '직원이 등록 상품의 로젠 배송비 변경을 요청하면 search_product_catalog에서 정확한 바코드와 현재 배송비를 확인한 뒤 새 배송비를 원 단위로 저장한다. 이름이 모호하면 대상을 확인한다. 제품별 별도 설정이 없을 때 기본은 3800원이며, 같은 상자에 상품이 여러 개면 가장 높은 배송비를 한 번 적용한다. 변경 충돌 시 최신 값을 조회해 직원에게 알리고 다시 지시받는다.', {
      barcode: string, shippingFeeKrw: { type: 'integer', minimum: 0 },
    }),
    tool('read_coupang_commission', '판매 정산 전체 기간에 공통으로 적용되는 쿠팡 수수료율을 조회한다. rate는 퍼센트 값이며 0은 0%, null은 미설정이다.', {}),
    tool('set_coupang_commission', '직원이 전체 기간에 적용할 쿠팡 수수료율 저장을 명시한 경우에만 현재값을 read_coupang_commission 또는 read_sales_settlement로 조회한 뒤 사용한다. rate는 직원이 제시한 0~100의 퍼센트 값(소수 둘째 자리까지)이며 초기화를 명시한 경우에만 null을 보낸다. 임의 추정, 가정 계산, 기간 한정 요청에는 저장하지 않는다. changed는 저장 여부다. 충돌 시 재시도하지 말고 새 지시를 받는다.', {
      rate: optional({ type: 'number', minimum: 0, maximum: 100 }),
    }),
    tool('read_sales_settlement', '네이버·쿠팡·수동주문 모두 system0의 출고 등록일 기준으로 판매 정산을 조회한다. 한국 시간 시작일과 종료일(YYYY-MM-DD)을 모두 포함한다. 기간을 지정하지 않으면 두 날짜에 오늘을 넣는다. 출고 미등록 수량과 출고 등록을 되돌린 상자는 제외한다. channels는 네이버·쿠팡·수동주문별, total은 전체 집계다. orderCount는 주문 수, quantity는 판매 수량, productAmount는 할인 전 상품금액, paymentAmount는 네이버 잔여 결제액·쿠팡 결제액·수동 입금액 중 해당 출고분이다. 여러 날에 나눠 출고하면 수량 비율로 배분하고 고객 배송비는 배송 그룹별 첫 출고일에만 반영한다. discountAmount는 할인액, sellerDiscountAmount는 판매자 부담 할인액이다. salesAmount는 고객 배송비(shippingIncome)를 포함하며 수동은 입금액 그대로다. 총 고객 배송비는 네이버·쿠팡만 합산한다. boxCount는 등록 상자 수, shippingCost는 등록 상자의 로젠 예상 운임, productCost는 상품 원가, missingCostQuantity는 원가 미확인 수량, commission은 수수료, expectedSettlementAmount는 정산예정액이다. 수동주문은 수수료 0원, 해당 출고분 입금액 전액이 정산예정액이며 세 채널 모두 전체 합계에 포함한다. 쿠팡은 배송비를 제외한 기간 상품 결제액에 coupangCommissionRate(%)를 곱해 원 단위 반올림한 수수료와 이를 뺀 정산예정액을 추정한다. 금액은 원 단위이며 null은 미확인이다. 결제·입금 누락(missingPaymentCount)이 있으면 확인된 금액(knownPaymentAmount)과 누락 건수를 함께 안내한다. excludedCount는 취소·반품 등 제외된 상품주문 수, reviewCount는 확인 필요 상품주문 수다. 확인 필요 건이 있으면 함께 알린다. 몰의 확정 정산액으로 안내하지 않는다. 직접 교환 입출금은 read_exchange_settlement로 따로 조회한다.', {
      startDate: date, endDate: date,
    }),
    tool('list_ai_usage_purposes', 'AI 호출 내역에서 선택할 수 있는 업무 목적 코드와 기록 시작 시각을 조회한다.', {}),
    tool('get_ai_usage', 'AI 호출 건수, 토큰, USD 추정 비용을 한국 시간 기준 시작일과 종료일을 모두 포함해 조회한다. purpose=null은 모든 업무다. 특정 호출 번호가 있으면 recordId로 지정하고, 일반 조회는 recordId=null이다. 기록 시작 이전에는 호출 여부를 알 수 없고 미산정 비용은 0으로 간주하지 않는다.', {
      from: date, to: date, purpose: optional(string), recordId: optional(positiveId),
    }),
  ];
}

function query(values) {
  return new URLSearchParams(Object.entries(values).filter(([, value]) => value != null)).toString();
}

const listLimit = 40;
const searchKey = value => (value || '').normalize('NFC').trim().toLocaleLowerCase('ko');
const count = value => value.toLocaleString('ko-KR');
export const dispatchJobTime = registeredAt => new Date(registeredAt).toLocaleTimeString('ko-KR', {
  timeZone: 'Asia/Seoul', hour: 'numeric', minute: '2-digit', hour12: true,
});
function shortName(value) {
  const oneLine = value.replace(/\s+/g, ' ').trim();
  return oneLine.length > 70 ? oneLine.slice(0, 67) + '…' : oneLine;
}

function shippingDisplay(report, search) {
  const total = `${count(report.matchingQuantity)}${report.unit} · 상품 ${count(report.matchingGroupCount)}개`;
  if (!search || !report.groups.length) return total;
  return total + ' · ' + report.groups.slice(0, 2).map(group => `${shortName(group.name)} ${count(group.count)}${report.unit}`).join(', ');
}

function shippingGroups(groups, search, unit) {
  const term = searchKey(search);
  const matches = groups.filter(group => searchKey(group.name).includes(term) || group.skuBarcode?.includes(term));
  return { unit, matchingGroupCount: matches.length,
    matchingQuantity: matches.reduce((total, group) => total + group.count, 0),
    groups: matches.slice(0, listLimit).map(({ name, skuBarcode, shipmentType, count, invoiceState, unprepared, needsAttention }) =>
      ({ name, skuBarcode, shipmentType, count, invoiceState, unprepared, needsAttention })) };
}

function requestedCoupangRate(text, rate) {
  if (!/쿠팡|coupang/iu.test(text) || !/수수료/u.test(text) || /지\s*(?:마|말|않)|가정|시뮬레이션/u.test(text)) return false;
  if (rate === null) return /수수료(?:율)?\s*(?:설정값?)?\s*(?:을|를)?\s*(?:(?:초기화|삭제|해제)\s*(?:해|하고|하세요|부탁|$)|지워|지우고|비워|없애)/u.test(text);
  const rates = text.matchAll(/(?<![\d.,+-])(\d+(?:\.\d+)?)\s*(?:%|퍼센트|프로)\s*(?:으?로)?\s*(?:좀\s*)?/gu);
  const change = /^(?:(?:저장|설정|입력|등록|변경|지정|수정|적용)\s*(?:해|하고|하세요|부탁|$)|바꿔|바꾸고|맞춰|해\s*(?:줘|주세요))/u;
  return [...rates].some(match => Number(match[1]) === rate && change.test(text.slice(match.index + match[0].length)));
}

export function reportHandlers({ api, json, applied, files, text = '' }) {
  const commissionPath = '/api/settlement/coupang-commission';
  let knownRate, commissionConflict = false;
  const knownCosts = new Set();
  const knownShippingFees = new Map();
  const knownStockGroups = new Map();
  const costsPath = barcode => '/api/products/' + encodeURIComponent(barcode) + '/costs';
  return {
    async get_shipping_board({ date, batchId, registeredAt, search }) {
      const data = await api('/api/shipping/board?' + query({ date, batchId, registeredAt }));
      const report = shippingGroups(data.groups, search, '묶음');
      const term = searchKey(search);
      const matched = [];
      const { boxCount: readyBoxCount = 0, totalBoxCount = readyBoxCount, naverBoxCount = 0, canceledBoxCount = 0,
        heldBoxCount = 0, completedBoxCount = 0, awaitingConfirmationBoxCount = 0, lastCancellationCheckedAt = null,
        groups = [] } = data.fulfillment || data.registered || {};
      for (const { key, name, skuBarcode, shipmentType, quantity, boxCount, components, shipments = [], readyStock, packingBoxCount, additionalProduction } of groups) {
        if (!boxCount && !additionalProduction && !(search && additionalProduction !== undefined)) continue;
        const selected = components.filter(part => searchKey(part.name).includes(term) || part.skuBarcode?.includes(term));
        if (!selected.length && !searchKey(name).includes(term)) continue;
        const matchingQuantity = selected.length ? boxCount * selected.reduce((sum, part) => sum + part.quantity, 0) : quantity;
        const dispatchNumbers = shipments.filter(box => box.dispatchState === 'ready' && (!box.completedAt || box.invoiceUnpacked) && box.dispatchNumber).map(box => box.dispatchNumber);
        const unpacked = shipments.filter(box => box.invoiceUnpacked).map(box => box.dispatchNumber).filter(Boolean);
        const carryovers = shipments.filter(box => box.carriedOver).map(({ dispatchDate, dispatchNumber, longUnconfirmed }) => ({
          dispatchDate, dispatchNumber, ...(longUnconfirmed ? { longUnconfirmed: true } : {}),
        }));
        matched.push({ name, skuBarcode, shipmentType, quantity, boxCount, components, matchingQuantity,
          ...(readyStock !== undefined || additionalProduction !== undefined ? { groupKey: key, readyStock, additionalProduction, packingBoxCount } : {}),
          ...(unpacked.length ? { invoiceUnpackedDispatchNumbers: unpacked.slice(0, listLimit) } : {}),
          ...(dispatchNumbers.length ? { dispatchNumbers } : {}), ...(carryovers.length ? { carryovers: carryovers.slice(0, listLimit) } : {}),
          carriedOverBoxCount: carryovers.length });
      }
      const visibleGroups = matched.slice(0, listLimit);
      if (batchId == null && registeredAt == null) {
        if (!knownStockGroups.has(data.date)) knownStockGroups.set(data.date, new Set());
        for (const { groupKey } of visibleGroups) if (groupKey) knownStockGroups.get(data.date).add(groupKey);
      }
      const registered = {
        boxCount: matched.reduce((sum, group) => sum + group.boxCount, 0),
        quantity: matched.reduce((sum, group) => sum + group.matchingQuantity, 0),
        totalBoxCount, naverBoxCount, canceledBoxCount, heldBoxCount, completedBoxCount, awaitingConfirmationBoxCount, lastCancellationCheckedAt,
        carriedOverBoxCount: matched.reduce((sum, group) => sum + group.carriedOverBoxCount, 0),
        groups: visibleGroups,
      };
      const additionalCount = matched.reduce((sum, group) => sum + (group.additionalProduction ?? 0), 0);
      const productionSummary = additionalCount ? ` · 추가 생산 ${count(additionalCount)}상자` : '';
      const stockSummary = matched.some(group => group.readyStock != null || group.additionalProduction != null)
        ? ` · 포장할 상자 ${count(matched.reduce((sum, group) => sum + (group.packingBoxCount ?? group.boxCount), 0))}개` : '';
      const scope = data.selectedRegisteredAt ? '선택 작업' : '날짜 전체';
      const exceptionSummary = heldBoxCount || canceledBoxCount ? ` · ${scope} 보류 ${count(heldBoxCount)}상자 · 취소 ${count(canceledBoxCount)}상자` : '';
      const carryoverSummary = registered.carriedOverBoxCount ? ` · 미출고분 ${count(registered.carriedOverBoxCount)}상자 포함` : '';
      const completedSummary = completedBoxCount ? ` · ${scope} 출고 완료 ${count(completedBoxCount)}상자` : '';
      const confirmationSummary = awaitingConfirmationBoxCount ? ` · ${scope} 판매채널 등록 확인 대기 ${count(awaitingConfirmationBoxCount)}상자` : '';
      const summary = totalBoxCount || awaitingConfirmationBoxCount || additionalCount
        ? `출고 가능 상자 ${count(registered.boxCount)}개${stockSummary}${productionSummary} · 상품 ${count(registered.quantity)}개${carryoverSummary}${completedSummary}${confirmationSummary}${exceptionSummary}${report.matchingQuantity ? ` · 기존 ${shippingDisplay(report, search)}` : ''}`
        : shippingDisplay(report, search);
      const registeredTime = data.selectedRegisteredAt && dispatchJobTime(data.selectedRegisteredAt);
      const job = registeredTime ? ` ${registeredTime} 출고 작업` : data.selectedBatchId ? ` 작업 #${data.selectedBatchId}` : '';
      const { alerts = [], failedChannels = [] } = data.cancellationWarnings || {};
      const warning = alerts.length ? ` · 확인 필요 ${new Set(alerts.map(a => a.boxId)).size}상자(자동 제외 안 됨)` : '';
      const failure = failedChannels.length ? ` · ${failedChannels.join('·')} 취소 조회 미확인` : '';
      return { date: data.date, selectedBatchId: data.selectedBatchId, selectedRegisteredAt: data.selectedRegisteredAt,
        logenExportableCount: data.logenExportableCount,
        summary: data.summary, invoiceState: data.invoiceState,
        batches: data.batches.slice(0, listLimit).map(({ id, createdAt, rowCount }) => ({ id, createdAt, rowCount })),
        batchCount: data.batches.length, dispatchJobs: data.dispatchJobs?.slice(0, listLimit) || [], ...report, registered,
        ...(alerts.length ? { cancellationWarnings: alerts.slice(0, listLimit).map(({ dispatchNumber, reason }) => ({ dispatchNumber, reason })) } : {}),
        display: `출고 보드 · ${data.date}${job} · ${summary}${warning}${failure}` };
    },
    async set_shipping_ready_stock({ date, groupKey, quantity }) {
      const webTarget = { page: 'shipping', date };
      if (!knownStockGroups.get(date)?.has(groupKey)) {
        return { ok: false, reason: '오늘 출고보드의 날짜 전체에서 포장 재고를 입력할 상품을 먼저 확인해 주세요.', webTarget };
      }
      try {
        const result = await api('/api/shipping/ready-stock', json('PUT', { date, groupKey, quantity }));
        const stock = result.readyStock === null ? '기존 재고 입력 지움' : `기존 재고 ${count(result.readyStock)}상자 저장`;
        applied.push(`${shortName(result.groupName)} · ${stock} · 전체 출고 ${count(result.boxCount)}상자 · 포장할 상자 ${count(result.packingBoxCount)}개`);
        return { ...result, ok: true, webTarget };
      } catch (error) {
        return { ok: false, reason: error.message, status: error.status, webTarget };
      }
    },
    async set_shipping_additional_production({ date, groupKey, quantity }) {
      const webTarget = { page: 'shipping', date };
      if (!knownStockGroups.get(date)?.has(groupKey)) {
        return { ok: false, reason: '오늘 출고보드의 날짜 전체에서 추가 생산할 상품을 먼저 확인해 주세요.', webTarget };
      }
      try {
        const result = await api('/api/shipping/additional-production', json('PUT', { date, groupKey, quantity }));
        const production = result.additionalProduction == null ? '추가 생산 입력 지움' : `추가 생산 ${count(result.additionalProduction)}상자 저장`;
        applied.push(`${shortName(result.groupName)} · ${production} · 포장할 상자 ${count(result.packingBoxCount)}개`);
        return { ...result, ok: true, webTarget };
      } catch (error) {
        return { ok: false, reason: error.message, status: error.status, webTarget };
      }
    },
    async get_logen_export({ date, registeredAt }) {
      const unavailable = reason => ({ ok: false, reason, webTarget: { page: 'shipping', date } });
      const empty = registeredAt ? '해당 출고 작업에 출고 등록한 상자가 없습니다.' : '해당 날짜에 출고 등록한 상자가 없습니다.';
      try {
        const summary = await api('/api/shipping/logen-export?' + query({ date, registeredAt, format: 'summary' }));
        if (summary?.date === date && summary.boxCount === 0) return unavailable(empty);
        if (summary?.date !== date || !Number.isSafeInteger(summary.boxCount) || summary.boxCount < 1
          || typeof summary.filename !== 'string' || !summary.filename.trim()) {
          return unavailable('요청한 범위의 로젠 파일 다운로드 상태를 확인하지 못했습니다.');
        }
        const job = registeredAt ? ` ${dispatchJobTime(registeredAt)} 출고 작업` : '';
        const carriedOverBoxCount = summary.carriedOverBoxCount || 0;
        const carryover = carriedOverBoxCount ? ` · 이월 ${count(carriedOverBoxCount)}상자 포함` : '';
        return { date, boxCount: summary.boxCount, ...(carriedOverBoxCount ? { carriedOverBoxCount } : {}),
          display: `로젠 등록 파일 · ${date}${job} · ${count(summary.boxCount)}상자${carryover}`,
          webTarget: { page: 'logen-export', date, ...(registeredAt ? { registeredAt } : {}) } };
      } catch (error) {
        if (registeredAt && error?.status === 400) return unavailable('해당 날짜에 속한 출고 작업을 확인해 주세요.');
        return unavailable(error?.status === 404 ? empty
          : '로젠 파일을 받을 수 없습니다. 해당 날짜 출고보드에서 등록 상자 정보를 확인해 주세요.');
      }
    },
    async attach_logen_export({ date, registeredAt }) {
      const job = registeredAt && Number.isFinite(Date.parse(registeredAt)) ? ` ${dispatchJobTime(registeredAt)} 출고 작업` : '';
      const target = date + job;
      try {
        if (files.length >= 3) throw new Error('한 요청의 파일은 3개까지 받을 수 있습니다.');
        const file = await api('/api/shipping/logen-export?' + query({ date, registeredAt }),
          { binary: true, fallbackName: `로젠_업로드_${date}.xlsx` });
        files.push(file);
        applied.push(`로젠 업로드 엑셀 첨부 · ${target} · ${file.name}`);
        return { date, registeredAt, attached: true, name: file.name };
      } catch (error) {
        return { ok: false, date, registeredAt, reason: `${target} · ${error.message}`, webTarget: { page: 'shipping', date } };
      }
    },
    async check_shipping_cancellations({ date }) {
      const webTarget = { page: 'shipping', date };
      try {
        const { check } = await api('/api/shipping/cancellations/check', json('POST', { date }));
        const { lastCheckedAt, naverBoxCount, matchedCount, queriedCount, readyCount, holdCount, canceledCount, unverifiedCount } = check;
        const summary = { lastCheckedAt, naverBoxCount, matchedCount, queriedCount, readyCount, holdCount, canceledCount, unverifiedCount };
        const unverified = unverifiedCount ? ` (미확인 ${count(unverifiedCount)}상자 포함)` : '';
        const display = naverBoxCount
          ? `네이버 취소 확인 · ${date} · 출고 가능 ${count(readyCount)}상자 · 보류 ${count(holdCount)}상자${unverified} · 취소 ${count(canceledCount)}상자`
          : `네이버 취소 확인 · ${date} · 출고 등록한 네이버 상자 없음`;
        applied.push(display);
        return { date, summary, webTarget };
      } catch {
        return { ok: false, reason: '네이버 취소 상태를 확인하지 못했습니다. 해당 날짜의 출고보드에서 다시 확인해 주세요.', webTarget };
      }
    },
    async list_shipping_dates({ month }) {
      const data = await api('/api/shipping/dates?' + query({ month }));
      return { ...data, display: `출고 달력 · ${data.month} · 작업 있는 날 ${count(data.days.length)}일` };
    },
    async preview_new_orders({ search }) {
      const data = await api('/api/shipping/preview', { method: 'POST' });
      const report = shippingGroups(data.groups, search, '개');
      return { from: data.from, to: data.to, updatedAt: data.updatedAt, summary: data.summary,
        ...report, display: `네이버 신규 주문 · ${shippingDisplay(report, search)}` };
    },
    async search_product_catalog({ search }) {
      const { products, unmatched } = await api('/api/products');
      const term = searchKey(search);
      const registered = products.filter(product => searchKey(product.name).includes(term) || product.barcode.includes(term));
      const missing = unmatched.filter(item => searchKey(item.name).includes(term));
      const matches = search ? registered.slice(0, 2).map(item => `${shortName(item.name)} ${item.barcode}`) : [];
      const visible = registered.slice(0, listLimit).map(({ barcode, name, aliasCount, shippingFeeKrw }) => ({ barcode, name, aliasCount, shippingFeeKrw }));
      for (const { barcode, shippingFeeKrw } of visible) {
        if (Number.isSafeInteger(shippingFeeKrw) && shippingFeeKrw >= 0) knownShippingFees.set(barcode, shippingFeeKrw);
      }
      return { totalRegistered: products.length, totalUnmatched: unmatched.length,
        matchingRegistered: registered.length, matchingUnmatched: missing.length,
        products: visible,
        unmatched: missing.slice(0, listLimit),
        display: `상품·바코드 조회 · 등록 상품 ${count(registered.length)}개 · 바코드 없는 제품명 ${count(missing.length)}개${matches.length ? ` · ${matches.join(', ')}` : ''}` };
    },
    async read_product_costs({ barcode }) {
      const data = await api(costsPath(barcode));
      knownCosts.add(barcode);
      return { ...data, costs: data.costs.slice(0, listLimit), recordCount: data.costs.length,
        display: `상품 원가 기록 · ${shortName(data.product.name)} · ${data.costs.length}건` };
    },
    async add_product_cost({ barcode, effectiveDate, unitCostKrw }) {
      if (!knownCosts.has(barcode)) throw new Error('원가를 등록할 상품의 현재 원가 기록을 먼저 조회해 주세요.');
      try {
        const result = await api(costsPath(barcode), json('POST', { effectiveDate, unitCostKrw }));
        applied.push(`상품 원가 저장 · ${barcode} · ${effectiveDate}`);
        return result;
      } catch (error) {
        return { ok: false, reason: error.message, webTarget: { page: 'products' } };
      }
    },
    async set_product_shipping_fee({ barcode, shippingFeeKrw }) {
      const webTarget = { page: 'products' };
      if (!knownShippingFees.has(barcode)) {
        return { ok: false, reason: '배송비를 설정할 상품의 바코드와 현재 배송비를 먼저 조회해 주세요.', webTarget };
      }
      try {
        const result = await api(`/api/products/${encodeURIComponent(barcode)}/shipping-fee`, json('PUT', {
          shippingFeeKrw, expected: knownShippingFees.get(barcode),
        }));
        knownShippingFees.set(barcode, result.product.shippingFeeKrw);
        const display = `로젠 배송비 · ${shortName(result.product.name)} · ${count(result.product.shippingFeeKrw)}원`;
        if (result.changed) applied.push(display + ' 저장');
        return { ...result, ...(!result.changed && { display }) };
      } catch (error) {
        let reason = error.message;
        if (error.status === 409) {
          knownShippingFees.delete(barcode);
          const catalog = await api('/api/products').catch(() => null);
          const current = catalog?.products.find(product => product.barcode === barcode)?.shippingFeeKrw;
          if (Number.isSafeInteger(current)) reason = `배송비가 변경되었습니다. 현재 로젠 배송비는 ${count(current)}원입니다. 저장할 금액을 다시 알려 주세요.`;
        }
        return { ok: false, reason, status: error.status, webTarget };
      }
    },
    async read_coupang_commission() {
      const { rate } = await api(commissionPath);
      knownRate = rate;
      return { rate, display: `쿠팡 수수료율 · ${rate === null ? '미설정' : rate + '%'}` };
    },
    async set_coupang_commission({ rate }) {
      if (commissionConflict) throw new Error('쿠팡 수수료율이 변경되었습니다. 최신 값을 확인하고 다시 요청해 주세요.');
      if (knownRate === undefined) throw new Error('현재 쿠팡 수수료율을 먼저 조회해 주세요.');
      if (!requestedCoupangRate(text, rate)) throw new Error('전체 기간에 저장할 쿠팡 수수료율(%) 또는 초기화 요청을 명시해 주세요.');
      try {
        const result = await api(commissionPath, json('PUT', { rate, expected: knownRate }));
        knownRate = result.rate;
        if (result.changed) applied.push(`쿠팡 수수료율 · 전체 기간 · ${result.rate === null ? '초기화' : result.rate + '% 저장'}`);
        return result;
      } catch (error) {
        if (error.status === 409) commissionConflict = true;
        throw error;
      }
    },
    async read_sales_settlement({ startDate, endDate }) {
      const { channels, total, coupangCommissionRate } = await api('/api/settlement?' + query({ startDate, endDate }));
      knownRate = coupangCommissionRate;
      const sales = total.salesAmount === null ? '미확인' : count(total.salesAmount) + '원';
      return { startDate, endDate, channels, total, coupangCommissionRate, webTarget: { page: 'settlement', startDate, endDate },
        display: `출고일 기준 판매 정산 · ${startDate}~${endDate} · 총 판매금액 ${sales}` };
    },
    async list_ai_usage_purposes() {
      const data = await api('/api/llm/purposes');
      return { ...data, display: `AI 호출 목적 조회 · ${count(data.purposes.length)}개` };
    },
    async get_ai_usage({ from, to, purpose, recordId }) {
      const { trackingStartedAt, days, totals, pricing, records, costs } = await api('/api/llm/usage?' + query({ from, to, purpose }));
      const { days: dailyCosts, ...costTotals } = costs;
      const indicesWithCalls = days.flatMap((day, index) => day.calls ? [index] : []);
      const matchingRecords = recordId === null ? records : records.filter(record => record.id === recordId);
      const usd = value => value === null ? '미산정' : `추정 $${value.toLocaleString('en-US', { maximumFractionDigits: 8 })}`;
      const matchingRecord = matchingRecords[0];
      const total = totals.calls ? `기록된 호출 ${count(totals.calls)}회 · ${usd(costTotals.totalUsd)}${costTotals.unpricedCalls ? ` · 미산정 ${count(costTotals.unpricedCalls)}회` : ''}`
        : '해당 기간에 호출 기록 없음';
      const detail = recordId === null ? total : `호출 #${recordId} · ${matchingRecord ? usd(matchingRecord.costUsd) : '해당 기간에 기록 없음'}`;
      return { from, to, purpose, recordId, trackingStartedAt, totals, pricing, costs: costTotals,
        daysWithCalls: indicesWithCalls.length,
        days: indicesWithCalls.slice(0, listLimit).map(index => ({ ...days[index], costs: dailyCosts[index] })),
        matchingRecords: matchingRecords.length, records: matchingRecords.slice(0, listLimit),
        display: `AI 호출 내역 · ${from}~${to} · ${detail}` };
    },
  };
}
