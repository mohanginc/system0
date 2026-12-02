export function reportTools({ tool, date, string }) {
  const optional = schema => ({ anyOf: [schema, { type: 'null' }] });
  const positiveId = { type: 'integer', minimum: 1 };
  return [
    tool('get_shipping_board', '확인한 주문의 출고보드를 조회한다. 날짜 전체는 batchId와 registeredAt을 모두 null로, 기존 엑셀 작업은 batchId로 조회한다. 오전·오후 등 출고 등록 작업을 개별 조회하려면 먼저 날짜 전체 결과의 dispatchJobs에서 한국 시간으로 해당 작업을 찾아, 반환된 ISO 시각을 registeredAt에 그대로 넣는다. 두 작업 선택 기준을 한 번에 쓰지 않는다. 등록 출고의 boxCount는 검색에 해당하는 출고 가능 상자 수이고 quantity는 해당 상품 수다. dispatchNumbers는 이 가운데 출고번호가 부여된 상자의 번호 목록이다. 보류·취소 상자 수는 조회 범위 기준이다. 기존 엑셀 작업은 출고 묶음 수를 반환한다. search=null은 전체이며 상품명이나 바코드로 검색한다.', {
      date, batchId: optional(positiveId), registeredAt: optional(string), search: optional(string),
    }),
    tool('get_logen_export', '출고보드의 로젠 주문등록용 엑셀에 포함될 상자 수를 확인하고 로그인 후 다운로드하는 링크를 안내한다. 등록 날짜 전체는 registeredAt=null로 조회한다. 오전·오후 등 개별 작업은 get_shipping_board의 날짜 전체 결과에 있는 dispatchJobs에서 한국 시간으로 대상을 찾고 ISO 시각을 registeredAt에 그대로 넣는다. 대상을 확정할 수 없으면 작업 시각을 확인한다. 송장번호가 담긴 택배사 출력 파일과 네이버 송장 등록용 파일은 별도 업무다.', {
      date, registeredAt: optional(string),
    }),
    tool('check_shipping_cancellations', '직원이 출고보드의 최신 네이버 취소 여부 확인을 요청하면 지정한 한국 날짜의 출고 등록 상자를 대상으로 네이버 상태를 조회해 system0 출고보드에 반영한다. 네이버에서 주문을 취소하거나 발송 상태를 바꾸지 않는다. 결과는 출고 가능·보류·취소·미확인 집계와 조회 시각이다. 이전 확인 결과만 보려면 get_shipping_board를 사용한다.', { date }),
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

export function reportHandlers({ api, json, applied }) {
  const knownCosts = new Set();
  const knownShippingFees = new Map();
  const costsPath = barcode => '/api/products/' + encodeURIComponent(barcode) + '/costs';
  return {
    async get_shipping_board({ date, batchId, registeredAt, search }) {
      const data = await api('/api/shipping/board?' + query({ date, batchId, registeredAt }));
      const report = shippingGroups(data.groups, search, '묶음');
      const term = searchKey(search);
      const matched = [];
      const { boxCount: readyBoxCount = 0, totalBoxCount = readyBoxCount, naverBoxCount = 0, canceledBoxCount = 0,
        heldBoxCount = 0, lastCancellationCheckedAt = null, groups = [] } = data.registered || {};
      for (const { name, skuBarcode, shipmentType, quantity, boxCount, components, shipments = [] } of groups) {
        if (!boxCount) continue;
        const selected = components.filter(part => searchKey(part.name).includes(term) || part.skuBarcode?.includes(term));
        if (!selected.length && !searchKey(name).includes(term)) continue;
        const matchingQuantity = selected.length ? boxCount * selected.reduce((sum, part) => sum + part.quantity, 0) : quantity;
        const dispatchNumbers = shipments.filter(box => box.dispatchState === 'ready' && box.dispatchNumber).map(box => box.dispatchNumber);
        matched.push({ name, skuBarcode, shipmentType, quantity, boxCount, components, matchingQuantity,
          ...(dispatchNumbers.length ? { dispatchNumbers } : {}) });
      }
      const registered = {
        boxCount: matched.reduce((sum, group) => sum + group.boxCount, 0),
        quantity: matched.reduce((sum, group) => sum + group.matchingQuantity, 0),
        totalBoxCount, naverBoxCount, canceledBoxCount, heldBoxCount, lastCancellationCheckedAt,
        groups: matched.slice(0, listLimit),
      };
      const scope = data.selectedRegisteredAt ? '선택 작업' : '날짜 전체';
      const exceptionSummary = heldBoxCount || canceledBoxCount ? ` · ${scope} 보류 ${count(heldBoxCount)}상자 · 취소 ${count(canceledBoxCount)}상자` : '';
      const summary = totalBoxCount
        ? `출고 가능 상자 ${count(registered.boxCount)}개 · 상품 ${count(registered.quantity)}개${exceptionSummary}${report.matchingQuantity ? ` · 기존 ${shippingDisplay(report, search)}` : ''}`
        : shippingDisplay(report, search);
      const registeredTime = data.selectedRegisteredAt && dispatchJobTime(data.selectedRegisteredAt);
      const job = registeredTime ? ` ${registeredTime} 출고 작업` : data.selectedBatchId ? ` 작업 #${data.selectedBatchId}` : '';
      return { date: data.date, selectedBatchId: data.selectedBatchId, selectedRegisteredAt: data.selectedRegisteredAt,
        summary: data.summary, invoiceState: data.invoiceState,
        batches: data.batches.slice(0, listLimit).map(({ id, createdAt, rowCount }) => ({ id, createdAt, rowCount })),
        batchCount: data.batches.length, dispatchJobs: data.dispatchJobs?.slice(0, listLimit) || [], ...report, registered,
        display: `출고 보드 · ${data.date}${job} · ${summary}` };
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
        return { date, boxCount: summary.boxCount, display: `로젠 등록 파일 · ${date}${job} · ${count(summary.boxCount)}상자`,
          webTarget: { page: 'logen-export', date, ...(registeredAt ? { registeredAt } : {}) } };
      } catch (error) {
        if (registeredAt && error?.status === 400) return unavailable('해당 날짜에 속한 출고 작업을 확인해 주세요.');
        return unavailable(error?.status === 404 ? empty
          : '로젠 파일을 받을 수 없습니다. 해당 날짜 출고보드에서 등록 상자 정보를 확인해 주세요.');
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
