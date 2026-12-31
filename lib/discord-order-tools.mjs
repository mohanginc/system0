import { randomUUID } from 'node:crypto';
import { exchangeHandlers, exchangeTools } from './discord-exchange-tools.mjs';

const orderPageSize = 20;
const batchPath = batchId => `/api/batches/${batchId}`;
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] });
const intakePath = '/api/order-intake';
const intakeTarget = { page: 'intake' };
const intakeStates = { pending: '출고 대기', hold: '보류', unverified: '주문 상태 미확인' };
const naverPlacementStates = { NOT_YET: '발주 미확인', OK: '발주확인 배송준비' };
const providerNames = { naver: '네이버', coupang: '쿠팡', manual: '수동 주문' };
const shippingEdits = { recipient: '수취인', phone: '연락처', baseAddress: '기본 주소', detailedAddress: '상세 주소', postalCode: '우편번호', memo: '배송 메모' };
const packingPath = intakePath + '/packing';
const packingTarget = { page: 'packing' };
const packingLearningLabels = { apply: '포장 추천 적용', release: '포장 해제 · 미배정 복원', exclude: '이번 포장 구성 학습 제외', include: '이번 포장 구성 학습 재포함' };
const completionPath = '/api/dispatch-completion';
const manualTrackingCarriers = { KGB: /로젠|\bKGB\b/i, CJGLS: /대한통운|\bCJGLS\b/i, HANJIN: /한진|\bHANJIN\b/i,
  HYUNDAI: /롯데|\bHYUNDAI\b/i, EPOST: /우체국|\bEPOST\b/i };

function requestsPackingLearning(text, kind) {
  const action = {
    apply: /추천[^.!?\n]{0,20}(?:적용|반영|대로(?:\s*포장)?|저장)/u,
    release: /(?:포장|추천|상자)(?:(?!학습)[^.!?\n]){0,24}(?:풀어?|해제|되돌려|미배정(?:\s*상태)?으로\s*돌려|적용\s*(?:을\s*)?취소)/u,
    exclude: /학습[^.!?\n]{0,20}(?:제외|빼)/u,
    include: /학습[^.!?\n]{0,20}(?:포함|제외\s*(?:해제|취소)|넣어?)/u,
  }[kind].exec(text);
  return action && /^(?:을|를)?\s*(?:(?:해\s*)?(?:줘|주세요|주고|달라|줄래|주시겠)|해(?=[.!\s]*$)|하고|고|하세요|부탁|요청)/u
    .test(text.slice(action.index + action[0].length));
}

function requestsAutomaticPacking(text, enabled) {
  if (/(?:이번|오늘|내일|지금|이\s*주문|해당\s*주문)[^.!?\n]{0,12}만/u.test(text)) return false;
  const request = /자동\s*포장(?:\s*(?:기능|설정))?(?:을|를|은|는|만)?\s*(?:(?:다시|잠시|좀)\s*)*(켜|꺼|활성화|비활성화)\s*(?:해\s*)?(?:줘|주세요|달라|줄래|주시겠어요|둬|놔|주고)(?=[.?!,\s]|$)/u.exec(text);
  return request && (request[1] === '켜' || request[1] === '활성화') === enabled;
}

function requestsManualTracking(text, carrierCode, trackingNumber) {
  return (text.match(/\d+/g) || []).includes(trackingNumber) && manualTrackingCarriers[carrierCode]?.test(text)
    && /송장/u.test(text) && /(?:연결|등록|입력|저장|기록|적용|지정)\s*(?:좀\s*)?(?:해\s*(?:줘|주세요|라|봐|줄래|주시겠)|해(?=[.!\s]*$)|하고(?=\s*(?:실제\s*)?출고\s*완료)|하세요|부탁|바랍니다)|붙여\s*(?:줘|주세요)/u.test(text)
    && !/(?:연결|등록|입력|저장|기록|적용|지정)\s*(?:(?:은|는)\s*)?하지\s*(?:마|말|않)/u.test(text);
}

function requestsLiveOrderStatus(text) {
  return /(?:네이버|스마트스토어|판매채널|실시간)/u.test(text)
    && /(?:상태|취소|교환|반품|배송|발주|구매\s*확정|결제)/u.test(text)
    && /(?:확인|조회|새로고침|보고|봐|보여|알려|어떻|맞아|됐|되었)/u.test(text)
    && !/(?:확인|조회|새로고침)\s*(?:(?:은|는)\s*)?하지\s*(?:마|말|않)/u.test(text);
}

function confirmsDoorEntryMemo(text) {
  const addressConfirmed = /(?:배송지|주소)[^.!?\n]{0,24}(?:맞아|맞습니다|맞는\s*걸\s*확인|확인했|확인했습|이상\s*없)/u.test(text);
  const moveRequested = /(?:공동\s*현관|출입|비밀번호|비번)[^.!?\n]{0,45}(?:메모|메시지)[^.!?\n]{0,20}(?:옮겨|넣어|이동해|분리해)\s*(?:줘|주세요|달라|주시겠)/u.test(text);
  return addressConfirmed && moveRequested && !/(?:맞지\s*않|틀렸|다르|옮기지\s*(?:마|말)|이동하지\s*(?:마|말))/u.test(text);
}

function confirmsDispatchAddress(text) {
  const verified = /(?:배송지|주소)[^.!?\n]{0,28}(?:확인했|맞습니다|맞아요|맞음|이상\s*없)/u.test(text);
  const save = /(?:확인(?:을|으로|\s*처리를)?\s*저장|보류(?:를)?\s*해제|출고\s*등록)\s*(?:해\s*)?(?:줘|주세요|달라|부탁|해\s*주세요)/u.test(text);
  return verified && save && !/(?:아직|미확인|확인\s*안|맞지\s*않|틀렸|다르|(?:저장|해제|등록)(?:은|는)?\s*하지\s*(?:마|말|않))/u.test(text);
}

const publicDispatchAddressReview = review => review?.status === 'review'
  ? { status: review.status, reason: review.reason } : undefined;

const dispatchReviewLabel = review => review.boxId ? '상자 ' + (review.displayNumber ?? review.boxId)
  : '상품주문 ' + (review.productOrderId ?? review.orderItemId);

export function orderTools({ tool, date, string, choice, array, object, positiveId }) {
  return [
    tool('collect_naver_orders', '네이버 단독 수집용이다. 판매채널 통합 설정에 네이버가 있으면 list_sales_channels와 collect_channel_orders를 사용한다. 직원이 가져오기를 요청한 네이버 결제 완료·발주 미확인 주문을 system0에 저장하고, 네이버에서 발주확인해 배송준비로 전환할 수 있는 주문을 처리한 뒤 상품명을 정리한다. 웹 주문 수집과 같은 API다. collection은 주문 수집 결과, confirmation은 발주확인 결과다. lookbackDays=null은 기본 최근 7일이며 다른 기간을 명시하면 일수 1~180을 지정한다. workDate는 새 주문에 지정할 system0 작업일이며 null이면 한국 시간 오늘이다. 단순 조회에는 preview_new_orders를 사용한다.', {
      lookbackDays: nullable({ type: 'integer', minimum: 1, maximum: 180 }), workDate: nullable(date),
    }),
    tool('import_naver_order_file', '직원이 주문 수집 및 관리에 넣어 달라고 한 네이버 스마트스토어 발주·발송관리 주문 엑셀 한 개를 현재 메시지에서 가져와 상품주문번호로 저장하고 상품명을 자동 정리한다. workDate는 새 주문의 system0 작업일이며 null이면 한국 시간 오늘이다. collection.closed는 입력 파일의 종료 상태 건수, collection.held는 입력 파일의 출고 보류 상태 건수다. 암호 오류로 막히면 웹 화면에서 파일 암호를 입력해 같은 파일을 올리도록 안내한다. 네이버 발주나 송장을 변경하지 않는다.', { workDate: nullable(date) }),
    tool('import_coupang_orders', '사용자가 수집하라고 지정한 쿠팡 판매자센터 배송 주문 엑셀 한 개를 현재 메시지에서 불러와 저장하고 상품명을 정리한다. workDate는 새 주문의 system0 작업일이며 null이면 한국 시간 오늘이다. 발송완료 또는 이미 송장이 있는 행은 출고 대상에서 뺀다.', { workDate: nullable(date) }),
    tool('create_manual_order', '직원이 등록을 요청한 수동 주문을 웹 주문 수집 및 관리와 같은 API로 저장한다. workDate=null은 한국 시간 오늘이다. shipping에는 직원이 제공한 수취인·전화번호·기본 주소를 넣고 상세 주소·우편번호·배송 메시지가 없으면 null을 넣는다. 등록 상품은 product.barcode를 지정한다. 상품명만으로 등록 상품을 요청하면 search_product_catalog로 확인하고 후보가 여럿이면 직원에게 묻는다. 임의 상품·세트는 product.name에 직원이 지정한 전체 이름을 넣는다. quantity는 생략 시 1이며 paymentAmount는 직원이 알려 준 주문 전체 입금액(원)이다. 입금액이나 필수 배송 정보가 부족하면 저장하기 전에 나머지 값만 묻는다. 결과의 orderId로 등록한 주문을 조회하거나 포장 도구에 연결한다. 저장은 상자 구성·출고 등록·몰 발송을 실행하지 않는다.', {
      workDate: nullable(date), shipping: object({ recipient: string, phone: string, baseAddress: string,
        detailedAddress: nullable(string), postalCode: nullable(string), memo: nullable(string) }),
      product: { anyOf: [object({ barcode: string, quantity: positiveId }), object({ name: string, quantity: positiveId })] },
      paymentAmount: { type: 'integer', minimum: 0 },
    }),
    tool('read_collected_orders', '주문 수집에 남은 네이버·쿠팡·수동 주문을 조회한다. 출고 등록된 수량은 제외한다. query=null은 전체이며 판매채널·주문번호·제품명·옵션·바코드 또는 상태로 좁힌다. offset=0부터 nextOffset으로 이동한다. 수량 단위는 개다.', {
      offset: { type: 'integer', minimum: 0 }, query: nullable(string),
    }),
    tool('read_order_management', '주문 수집 및 관리의 저장 주문을 조회한다. 필터가 없으면 오늘 수집 작업과 이전 날짜의 남은 미출고 주문을 읽는다. 이전의 출고 등록·취소까지 보려면 수집 작업일(workDate), 이름(recipient), 또는 정확한 주문번호나 상품주문번호(orderNumber)를 넣는다. 수동 주문은 전체 수량(sourceQuantity)과 주문 전체 입금액(paymentAmount, 원)을 포함한다. 출고 상자는 registeredBoxes, 판매채널 취소는 canceled, system0 수동 취소는 manuallyCanceled로 표시된다. naverAddressRefreshPending=true이면 최신 배송지를 다시 조회해야 한다. doorEntryConfirmable=true인 주문의 상세 주소와 출입 안내는 웹 주문 수집 및 관리에서 확인한다. 직원에게는 상자의 dispatchNumber가 있으면 출고번호로 안내하고, 없으면 이전 상자 번호인 number를 안내한다. id는 API에 쓰는 내부 식별자다. 생략할 필터는 null을 넣고 offset=0부터 조회한다.', {
      workDate: nullable(date), recipient: nullable(string), orderNumber: nullable(string), offset: { type: 'integer', minimum: 0 },
    }),
    tool('save_manual_order', '직원이 수정을 명시한 수동 주문 한 건을 주문번호 또는 수취인으로 read_order_management에서 특정한 뒤 저장한다. 새 주문 전체 입금액(원)은 paymentAmount, 총수량은 quantity, 등록 상품은 barcode, 임의 상품은 name이다. 바꾸지 않을 값은 null로 둔다. 상품·수량 변경으로 입금액을 재계산하지 않는다. 포장된 주문은 수량 변경이 제한되며 출고 등록 뒤에는 입금액만 수정한다. 조회나 교환 접수에 쓰지 않는다. 배송 정보는 save_order_delivery로 변경한다.', {
      rowId: positiveId, paymentAmount: nullable({ type: 'integer', minimum: 0 }),
      barcode: nullable(string), name: nullable(string), quantity: nullable(positiveId),
    }),
    tool('read_order_status_history', 'read_order_management에서 확인한 상품주문 한 건의 저장 업무 이력과 현재 저장된 판매채널 상태를 웹과 같은 API로 조회한다. rowId는 조회 결과의 id다. 상태나 이력을 보여 달라는 요청에는 이 도구를 우선 사용한다. 네이버 실시간 조회, 송장 변경, 출고 완료를 수행하지 않는다.', { rowId: positiveId }),
    tool('check_order_channel_status', '직원이 네이버 상품주문의 현재 판매채널 상태를 직접 확인해 달라고 요청한 경우 웹과 같은 API로 실시간 조회하고 확인 결과를 상태 이력에 저장한다. read_order_management에서 확인한 정확한 네이버 상품주문의 id 하나를 넣는다. 후보가 여러 건이면 상품주문번호를 확인한다. 발주, 취소, 반품 처리, 송장 수정 및 출고 완료를 수행하지 않는다.', { rowId: positiveId }),
    ...exchangeTools({ tool, date, string, choice, object, positiveId }),
    tool('refresh_naver_delivery', '직원이 네이버 최신 배송지를 다시 가져오라고 요청하면 read_order_management로 특정한 naverAddressRefreshPending 주문 한 건만 재조회한다. 새 배송지 확인과 출입 안내 이동은 웹에서 검토한 다음 직원의 별도 확인을 받는다.', { rowId: positiveId }),
    tool('save_order_delivery', '조회한 단일 주문에서 직원이 지정한 수취인·연락처·실제 배송지·배송 메모 또는 system0 출고 보류를 저장한다. 바꾸지 않는 값은 null, 상세 주소나 메모를 비우려면 빈 문자열로 보낸다. dispatchHeld=true는 출고 보류, false는 보류 해제다. 정확히 조회한 주문의 doorEntryConfirmable이 true이고 직원이 웹에 보인 실제 배송지가 맞다고 확인하고 출입 안내를 배송 메모로 옮겨 달라고 명시한 경우에만 confirmDoorEntry=true를 사용한다. 이때 다른 값은 모두 null로 둔다. 주소나 출입, 비밀번호 정보는 채팅에 반복하지 않는다.', {
      rowId: positiveId, ...Object.fromEntries(Object.keys(shippingEdits).map(field => [field, nullable(string)])),
      dispatchHeld: nullable({ type: 'boolean' }), confirmDoorEntry: nullable({ type: 'boolean' }),
    }),
    tool('retry_collected_order_names', '직원이 요청한 경우 수집된 주문의 미정리 상품명만 다시 정리한다. 재수집 없이 진행하고 직원이 고친 이름과 바코드는 유지한다.', {}),
    tool('save_collected_order_review', '읽은 수집 주문에서 직원이 지정한 상품명 또는 바코드를 저장한다. rowId는 조회 결과의 id로 지정하고 바꾸지 않는 값은 null을 사용한다. 수동 바코드 선택을 해제하고 자동 연결을 사용하려면 빈 문자열로 저장한다.', {
      rowId: positiveId, cleanedName: nullable(string), skuBarcode: nullable(string),
    }),
    tool('read_order_packing', '수집 주문의 현재 상자와 미배정 수량을 조회한다. automaticPackingEnabled는 전 직원 공용 자동 포장 설정이다. 설정만 조회하면 query="자동 포장 설정"으로 지정한다. 전체는 query=null이며 주문번호·상품주문번호·상품명·바코드·수취인 또는 상자 번호로 좁힐 수 있다. offset=0부터 nextOffset으로 이동한다. learning의 status는 자동 배정(auto), 미적용 추천(suggested), 직원 구성(edited), 학습 제외(excluded)다. 현재 구성의 학습 여부는 learningState로 확인한다. applied는 반영, excluded는 제외, none은 반영된 수정 없음이다. predictionStatus와 evidenceCount·evidenceDays는 수집 당시 판단과 근거 건수·일수다. 같은 destinationGroup은 현재 조회에서 동일한 수취인과 배송지임을 뜻하며 null은 미확인이다. addressReview와 phoneIssue가 있으면 출고 전에 확인할 배송지·연락처 문제와 사유를 알려 준다. 잘못된 전화번호는 확인으로 통과시키지 말고 실제 연락처를 수정해야 한다.', {
      query: nullable(string), offset: { type: 'integer', minimum: 0 },
    }),
    tool('set_automatic_packing', 'read_order_packing으로 설정을 읽은 뒤 직원이 전 직원 공용 자동 포장을 켜거나 끄라고 명시했을 때만 사용한다. enabled=true는 켜기, false는 끄기다. 끄면 자동 배정과 추천만 중지하고 기존 상자와 직원 수정 학습은 유지한다. 조회나 특정 주문만의 요청에는 사용하지 않는다. 저장한 automaticPackingEnabled를 확인한다.', {
      enabled: { type: 'boolean' },
    }),
    tool('update_packing_learning', '직원이 명시한 주문 하나에만 실행한다. read_order_packing의 learning에서 해당 주문을 확인하고 orderItemIds 중 조회한 상품주문 id 하나를 orderItemId로 지정한다. apply는 suggested 추천 상자 그대로 주문 전체에 적용한다. release는 canRelease=true이고 직원이 해제를 요청할 때 자동 포장 또는 추천 적용한 상자 구성을 풀어 미배정으로 돌린다. needsReview=true이면 검토 사유를 알리고 release만 허용한다. learningState가 applied이면 exclude로 현재 구성을 학습에서 제외하고 excluded이면 include로 다시 포함할 수 있다. none이면 둘 다 실행하지 않는다. 최신 상자와 학습 상태를 반환한다. 대상이 모호하거나 조회만 요청하면 저장하지 않는다.', {
      kind: choice('apply', 'release', 'exclude', 'include'), orderItemId: positiveId,
    }),
    tool('save_order_packing', '읽은 수집 주문으로 직원이 명시한 실제 상자 구성을 저장한다. boxes의 각 원소는 한 상자, orderItemId는 조회한 주문 id, quantity는 그 상자에 넣는 개수다. 합배송은 한 상자에 여러 상품, 분리는 여러 상자에 상품 또는 같은 상품의 수량을 나눠 지정한다. 같은 주문의 배송비 묶음이 달라도 수동 합포장은 학습할 수 있다. 반영 여부는 저장 결과의 learningState로 확인한다. 기존 상자를 다시 나누거나 풀 때만 removeBoxIds에 조회한 상자의 id를 넣는다. planOperation이 split 또는 merge인 상자는 canUndo를 확인하고 save_packing_plan으로 되돌린다. 자동·추천 적용 전체 해제는 update_packing_learning의 release를 사용한다. 해제된 수량 중 새 상자에 배정되지 않은 수량은 미배정으로 돌아간다. 상품이나 수량을 추측하지 않는다.', {
      removeBoxIds: array(positiveId), boxes: array(object({ items: array(object({ orderItemId: positiveId, quantity: positiveId })) })),
    }),
    tool('save_packing_plan', '조회한 포장계획을 웹과 동일하게 한 번에 저장한다. 직원이 명시한 작업만 입력한다. seed는 조회한 미배정 상품주문의 orderItemIds 또는 기존 미편입 상자의 boxIds를 기본 상자로 배정한다. 생략하는 배열은 빈 배열이다. split은 box의 표시 번호와 quantities의 정확한 상자별 수량을 넣는다. merge는 boxes에 합칠 표시 번호들을, undo는 되돌릴 box 번호를 넣는다. 같은 요청에서 만든 2-1 같은 번호를 이후 작업에 쓸 수 있다. 화면 표시 번호를 DB id로 고쳐 넣지 않는다. 대상이나 수량이 모호하면 저장 전에 해당 정보만 확인한다. 출고는 별도 요청일 때만 등록한다.', {
      planOps: array({ anyOf: [
        object({ kind: choice('seed'), orderItemIds: array(positiveId), boxIds: array(positiveId) }),
        object({ kind: choice('split'), box: string, quantities: array(positiveId) }),
        object({ kind: choice('merge'), boxes: array(string) }),
        object({ kind: choice('undo'), box: string }),
      ] }),
    }),
    tool('save_box_delivery', '분리배송으로 저장된 상자 하나의 배송 정보를 수정한다. read_order_packing에서 정확한 boxId와 canEditDelivery=true를 확인한 뒤 직원이 지정한 값만 저장한다. 바꾸지 않는 값은 null, 상세 주소나 배송 메모를 비우려면 빈 문자열을 지정한다. 상품주문과 다른 상자의 배송 정보는 그대로 사용된다.', {
      boxId: positiveId, ...Object.fromEntries(Object.keys(shippingEdits).map(field => [field, nullable(string)])),
    }),
    tool('register_order_dispatch', '직원이 출고 등록을 명시한 수집 주문을 system0 출고보드로 옮긴다. 현재 포장 목록에서 읽은 준비된 상자 ID는 boxIds, 아직 상자에 넣지 않은 상품주문 ID는 orderItemIds에 넣는다. 미배정 주문은 선택한 남은 수량 전부를 한 상자로 등록한다. 주소 확인으로 요청이 막혀 addressReviews가 반환되면 그 대상과 사유를 알려 주고 웹에서 주소를 확인하거나 수정하도록 안내한다. 그 요청에서는 어느 상자도 등록되지 않는다. 등록된 상자의 출고번호는 dispatchBoxes의 dispatchNumber를 확인한다. 네이버·쿠팡 발송이나 송장 등록을 실행하지 않는다.', {
      boxIds: array(positiveId), orderItemIds: array(positiveId),
    }),
    tool('confirm_dispatch_address', '출고 전 주소 검토에 걸린 상자 또는 상품주문 한 건에 직원의 확인을 저장한다. 직원을 대신해 배송지를 판단하지 않는다. 직원이 웹에서 실제 배송지를 확인해 맞다고 했으며 정확한 상자 번호 또는 주문번호를 밝힌 뒤 저장 또는 출고 등록을 명시했을 때만 사용한다. read_order_packing에서 addressReview가 남은 대상 ID 하나를 찾아 boxId 또는 orderItemId에 넣고, 다른 값은 null로 둔다. 주소나 출입 안내 원문은 답변에 반복하지 않는다. 출고 등록은 별도 요청으로 실행한다.', {
      boxId: nullable(positiveId), orderItemId: nullable(positiveId),
    }),
    tool('revert_order_dispatch', '직원이 출고 등록 전으로 되돌리라고 명시한 송장 연결 전 상자 한 개를 출고보드와 같은 API로 주문 수집 및 관리로 돌려보낸다. 정확한 출고번호(dispatchNumber) 또는 read_dispatch_boxes에서 확인한 상자 ID(boxId) 중 한 값만 넣고 다른 값은 null로 둔다. 수취인이나 상품주문번호로 찾았는데 상자가 여러 개면 어느 상자인지 확인한다. 합포장은 해당 상자 전체가, 분리배송은 지정한 상자만 돌아간다. API가 송장 연결이나 출고 완료 등으로 거절하면 사유를 안내한다. 주문 취소·출고 완료 되돌리기와 구분하고, 별도 요청 없이는 재등록하지 않는다.', {
      boxId: nullable(positiveId), dispatchNumber: nullable(string),
    }),
    tool('read_dispatch_boxes', '주문 수집 및 관리에서 실물 상자별 송장과 판매채널 등록 확인 상태를 조회한다. date=null이면 모든 날짜의 등록 확인 대기 상자와 배송지 확인이 필요한 쿠팡 상자를 읽는다. canConfirmAddress=true이면 tracking.addressReview.number는 배송지 확인 전 송장 후보다. 특정 날짜에는 그날 등록한 상자를 읽고 오늘 조회에는 이월분도 포함된다. tracking.number는 system0에 송장이 연결된 상태이며, completedAt은 등록 확인까지 마친 상태다. 판매채널이 없는 수동 주문은 실제 출고 완료를 뜻한다. query는 수취인·출고번호·상품주문번호·송장번호·판매채널·상품명이며 전체는 null이다. offset=0부터 조회한다. canEnterManualTracking=true이면 송장번호를 직접 연결할 수 있는 수동 주문 전용 상자다.', {
      date: nullable(date), query: nullable(string), offset: { type: 'integer', minimum: 0 },
    }),
    tool('link_manual_dispatch_tracking', '직원이 수동 주문 상자에 실제로 붙인 송장을 연결해 달라고 요청하면 사용한다. 등록일을 넣고 read_dispatch_boxes에서 canEnterManualTracking=true인 상자 ID를 확인한다. 출고번호 앞 여덟 자리가 등록일(YYYYMMDD)이다. 대상 상자, 택배사, 실물 송장번호가 명확해야 한다. 번호는 직원이 지정한 10~14자리 문자열이며 추측하거나 바꾸지 않는다. reason은 직원이 밝힌 200자 이내 확인 사유만 넣고 생략하면 null이다. 연결과 출고 완료는 별도 업무다.', {
      boxId: positiveId, carrierCode: choice(...Object.keys(manualTrackingCarriers)), trackingNumber: string, reason: nullable(string),
    }),
    tool('check_dispatch_naver', '직원이 특정 출고 상자의 네이버 송장 등록 여부를 직접 확인해 달라고 요청했을 때만 실시간으로 조회한다. read_dispatch_boxes에서 canCheckNaver=true인 네이버 상자의 ID를 넣는다. 유효한 실물 송장과 각 상품주문의 네이버 대표 송장이 확인되면 상자의 완료를 저장한다. 네이버 전량 취소는 출고 대상에서 제외되며 합배송 일부 취소는 상자가 보류된다. 등록 대기나 불일치면 결과 이유를 알려 준다.', { boxId: positiveId }),
    tool('confirm_partial_cancellation', 'read_dispatch_boxes에서 partialCancellation이 있는 합배송 상자 한 개만 처리한다. 상품별 출고·취소 내역을 안내하고 담당자가 실물 출고와 취소 유지를 확인했을 때만 confirmed=true로 호출한다. 결과는 출고 및 취소 유지 상품주문번호다.', {
      boxId: positiveId, confirmed: { type: 'boolean' },
    }),
    tool('set_dispatch_completion', 'read_dispatch_boxes에서 확인한 상자 ID만 쓴다. canConfirmLogen=true는 직원이 송장과 실제 출고를 확인한 뒤 완료를 요청한 경우에만 completed=true로 수동 완료한다. 확인이 빠지면 송장번호를 보여주고 실제 출고 여부를 묻는다. 로젠 조회나 배송완료로 안내하지 않는다. canCheckLogen=true인 수동 주문의 출고 확인 요청은 completed=true로 로젠 이동을 조회해 확인된 경우에만 완료한다. 로젠 조회는 최대 10상자이며 하나라도 미확인이면 요청 전체가 저장되지 않는다. reason에 나온 스캔 시각·상태 또는 대기 사유를 알리고 배송완료와 출고 완료를 구분한다. 그 외 수동 주문은 직원이 송장과 실제 출고를, 판매채널 주문은 같은 송장의 판매채널 등록과 실제 출고를 확인한 경우에만 완료한다. completed=false는 canUndo 상자의 완료 되돌리기다. canConfirmAddress 상자는 직원이 주소 일치와 해당 후보 송장의 쿠팡 등록 및 실제 출고를 확인했을 때만 상자 하나와 tracking.addressReview.key를 쓴다. 일반 완료나 되돌리기의 addressReviewKey는 null이다.', {
      boxIds: array(positiveId), completed: { type: 'boolean' }, addressReviewKey: nullable(string),
    }),
    tool('list_order_batches', '상품명 정리 화면의 주문 작업을 한국 시간 등록일로 조회한다. date=null은 최근 작업 목록이다. 같은 날짜의 오전·오후 작업이 여럿이면 작업번호와 파일명을 확인한다.', {
      date: nullable(date),
    }),
    tool('read_order_batch', '주문 작업의 정리·검수 상태, 상품명 원본·옵션·정리된 제품명, 바코드, 엑셀 행 번호를 읽는다. query=null은 전체이며, 검색할 경우 상품명·옵션·바코드·행 번호 또는 상태(pending, review, attention, confirmed)를 넣는다. 첫 페이지 offset=0, 다음 페이지는 결과의 nextOffset을 사용한다.', {
      batchId: positiveId, offset: { type: 'integer', minimum: 0 }, query: nullable(string),
    }),
    tool('import_order_files', '사용자가 상품명 정리 작업에 쓰라고 명시한 현재 메시지의 주문 엑셀(.xls, .xlsx) 전체를 상품명 정리 화면과 동일하게 새 작업에 불러온다. 파일 부재나 용도 혼재 시 먼저 문의한다. 불러온 batchId로 후속 작업을 수행한다.', {}),
    tool('normalize_order_names', '읽었거나 방금 불러온 주문 작업에서 기존 이름을 재사용하고 원본과 옵션을 함께 읽어 상품명을 정리한다. 전체 미정리는 rowIds=null, 일부 요청은 조회로 확인한 행의 id를 사용한다. 같은 엑셀 행 번호가 여러 파일에 있으면 대상부터 확인한다. 기존 정리·검수 내용은 유지한다.', {
      batchId: positiveId, rowIds: nullable(array(positiveId)),
    }),
    tool('save_order_review', '읽은 주문 작업에서 직원이 지정한 행의 제품명 수정, 검수 메모, 검수 상태를 저장한다. 조회한 rowId를 사용하며 바꾸지 않는 필드는 null이다. 상태는 pending(미정리), review(검수 대기), attention(확인 필요), confirmed(검수 완료)다. 직원 대신 검수 여부를 판단하지 않는다.', {
      batchId: positiveId, changes: array(object({ rowId: positiveId, cleanedName: nullable(string), reviewNote: nullable(string),
        status: nullable(choice('pending', 'review', 'attention', 'confirmed')) })),
    }),
    tool('export_order_file', '읽은 주문 작업에서 웹과 같은 엑셀을 내려받아 첨부한다. orders는 원본 형식을 유지한 정리 주문 파일(여러 원본인 경우 ZIP), names는 중복을 정리한 검수용 상품명 목록이다. 다운로드에는 남은 주문 행마다 정리된 제품명이 필요하다.', {
      batchId: positiveId, kind: choice('orders', 'names'),
    }),
  ];
}

export function orderHandlers({ api, json, text, attachments, attachmentForm, naverPassword, files, applied, onProgress, rememberRecipient = () => {} }) {
  const rememberOrderRecipient = ({ orderId, productOrderId, recipient }) => {
    rememberRecipient(orderId, recipient);
    rememberRecipient(productOrderId, recipient);
  };
  const batches = new Map(), seenRows = new Map(), staleReviews = new Set();
  const seenCollected = new Map(), seenManaged = new Map();
  const exactManaged = new Set();
  const mentionedOrderNumbers = new Set(text?.match(/[0-9A-Za-z_-]+/g) || []);
  const orderForStatus = rowId => {
    const order = seenManaged.get(rowId);
    if (!order) throw new Error('상태를 확인할 저장 상품주문을 먼저 조회해 주세요.');
    const namedOrders = [...seenManaged.values()].filter(row => mentionedOrderNumbers.has(row.productOrderId));
    if (namedOrders.length && !namedOrders.some(row => row.id === rowId)) {
      throw new Error('직원이 지정한 상품주문의 상태만 확인해 주세요.');
    }
    return order;
  };
  const manualOrderRequests = new Map();
  let packingVersion = null;
  const seenPackingItems = new Map(), seenBoxes = new Map(), seenPlanBoxes = new Map(), seenLearning = new Map();
  let nextPlanNumber = 1;
  const seenDispatchBoxes = new Map(), seenPartialCancellations = new Map();
  const seenManualTrackingBoxes = new Map();
  const manualLogenNumbers = new Map();
  const namedBatches = new Set([...text.matchAll(/(?:주문|상품명\s*정리)\s*작업\s*(?:번호\s*)?#?\s*([1-9]\d*)/g)].map(match => Number(match[1])));
  let importAttempted = false;
  const checkBatch = batchId => {
    if (namedBatches.size && !namedBatches.has(batchId)) throw new Error('요청에 지정한 주문 작업번호를 확인해 주세요.');
  };
  const requireRead = (batchId, rowIds = []) => {
    checkBatch(batchId);
    if (!batches.has(batchId)) throw new Error('상품명 정리 작업을 먼저 조회해 주세요.');
    if (rowIds.some(id => !seenRows.get(batchId).has(id))) throw new Error('변경할 주문 행을 먼저 조회해 주세요.');
    return batches.get(batchId);
  };
  const remember = (detail, offset = 0, query = null) => {
    const { batch, rows, summary } = detail;
    batches.set(batch.id, detail);
    if (!seenRows.has(batch.id)) seenRows.set(batch.id, new Set());
    const term = query?.trim().toLowerCase();
    const matches = term ? rows.filter(row => [row.originalName, row.productName, row.optionName, row.cleanedName, row.skuBarcode,
      row.status, row.id, row.sourceRow].some(value => String(value ?? '').toLowerCase().includes(term))) : rows;
    const page = matches.slice(offset, offset + orderPageSize);
    for (const row of page) seenRows.get(batch.id).add(row.id);
    return { batchId: batch.id, batch, summary, rows: page.map(({ id, originalName, productName, optionName, cleanedName, status,
      skuBarcode, sourceSheet, sourceRow, reviewNote }) => ({ id, originalName, productName, optionName, cleanedName, status,
      skuBarcode, sourceSheet, sourceRow, hasReviewNote: Boolean(reviewNote) })), matchingRows: matches.length,
    nextOffset: offset + page.length < matches.length ? offset + page.length : null };
  };
  const blocked = (batchId, reason) => ({ ok: false, reason, webTarget: { page: 'orders', batchId } });
  const rememberCollected = (data, offset = 0, query = null) => {
    const term = query?.trim().normalize('NFC').toLowerCase();
    const includes = values => !term || values.some(value => String(value ?? '').normalize('NFC').toLowerCase().includes(term));
    const matches = data.orders.filter(row => includes([row.productOrderId, row.orderId, row.productName, row.optionName,
      row.provider, providerNames[row.provider], row.cleanedName, row.skuBarcode, row.namingStatus, row.state,
      intakeStates[row.state], row.provider === 'naver' ? naverPlacementStates[row.placeOrderStatus] : null,
      ...(!row.skuBarcode ? ['바코드 없음'] : []), ...(row.namingStatus === 'pending' ? ['미정리'] : [])]));
    const rows = matches.slice(offset, offset + orderPageSize);
    for (const row of rows) {
      seenCollected.set(row.id, row.reviewVersion);
      rememberOrderRecipient(row);
    }
    const matchingIds = new Set(matches.map(row => row.id));
    const groups = data.groups.map(({ name, skuBarcode, count, needsAttention, shipments }) => ({
      name, skuBarcode, needsAttention,
      count: includes([name, skuBarcode]) ? count
        : shipments.reduce((sum, row) => sum + (matchingIds.has(row.id) ? row.quantity : 0), 0),
    })).filter(group => group.count > 0);
    return {
      updatedAt: data.updatedAt, from: data.from, to: data.to, summary: data.summary, collection: data.collection, autoPacking: data.autoPacking,
      rows: rows.map(({ id, productOrderId, orderId, productName, optionName, cleanedName, skuBarcode, quantity, namingStatus, state, provider, placeOrderStatus }) =>
        ({ id, productOrderId, orderId, productName, optionName, cleanedName, skuBarcode, quantity, namingStatus, state, provider,
          ...(provider === 'naver' ? { placeOrderStatus } : {}) })),
      matchingRows: matches.length, nextOffset: offset + rows.length < matches.length ? offset + rows.length : null,
      preparationQuantity: groups.reduce((total, group) => total + group.count, 0),
      groups: groups.slice(0, orderPageSize),
    };
  };
  const reportAutoPacking = ({ automatic, suggested, failed } = {}) => {
    if (automatic || suggested) applied.push(`${automatic ? '🤖 ' : ''}자동 포장 ${automatic}건 · 포장 추천 ${suggested}건`);
    return failed ? '자동 포장 실패 · 포장 화면에서 상자를 확인해 주세요.' : '';
  };
  const runIntake = async (action, progress, saved, input = {}) => {
    await onProgress?.(progress);
    try {
      const data = await api(intakePath + '/' + action, json('POST', input));
      if (saved) applied.push(`네이버 주문 저장 · 새 상품주문 ${data.collection.added}건 · 갱신 ${data.collection.updated}건`);
      else if (!data.namingError) applied.push(`저장 주문 상품명 정리 · 미정리 ${data.summary.pendingCount}건`);
      const confirmation = saved ? data.confirmation : null;
      const problems = [];
      if (confirmation) {
        const { confirmedCount, failedCount, skippedCount, addressUpdatedCount, addressPendingCount,
          addressPendingProductOrderIds, failures } = confirmation;
        if (confirmedCount) applied.push(`네이버 발주확인 완료 · 배송준비 ${confirmedCount}건`);
        if (skippedCount) applied.push(`네이버 발주확인 대상 제외 ${skippedCount}건`);
        if (failedCount) {
          const ids = failures.slice(0, 3).map(failure => failure.productOrderId).join(', ');
          const rest = failedCount > 3 ? ` 외 ${failedCount - 3}건` : '';
          problems.push(`네이버 발주확인 미완료 ${failedCount}건${ids ? ` (상품주문 ${ids}${rest})` : ''}`);
        }
        if (addressUpdatedCount) applied.push(`변경 배송지 반영 ${addressUpdatedCount}건`);
        if (addressPendingCount) {
          const ids = (addressPendingProductOrderIds || []).slice(0, 3).join(', ');
          const rest = addressPendingCount > 3 ? ` 외 ${addressPendingCount - 3}건` : '';
          problems.push(`배송지 확인 필요 ${addressPendingCount}건${ids ? ` (상품주문 ${ids}${rest})` : ''} · 확인 전 출고 보류`);
        }
      }
      if (data.namingError) problems.push(data.namingError);
      const packingError = reportAutoPacking(data.autoPacking);
      if (packingError) problems.push(packingError);
      return { ...rememberCollected(data), webTarget: intakeTarget,
        ...(confirmation ? { confirmation: { ...confirmation, failures: confirmation.failures.map(({ productOrderId, code }) => ({ productOrderId, code })) } } : {}),
        ...(problems.length ? { reason: problems.join(' · ') } : {}) };
    } catch (error) {
      return { ok: false, reason: error.message, webTarget: intakeTarget };
    }
  };
  const importCollectedFile = async ({ action, label, workDate, password }) => {
    if (attachments?.length !== 1) throw new Error(label + ' 주문 엑셀 한 개를 이 메시지에 첨부해 주세요.');
    if (importAttempted) throw new Error('이 메시지의 파일은 이미 불러왔습니다.');
    await onProgress?.(label + ' 주문 파일을 불러와 상품명을 정리하겠습니다.');
    try {
      const form = await attachmentForm();
      const file = form.get('files');
      form.delete('files');
      form.set('file', file);
      if (workDate) form.set('workDate', workDate);
      if (password) form.set('naverPassword', password);
      importAttempted = true;
      const data = await api(intakePath + '/' + action, { method: 'POST', body: form });
      applied.push(`${label} 주문 저장 · 새 상품주문 ${data.collection.added}건 · 갱신 ${data.collection.updated}건`);
      const reason = [data.namingError, reportAutoPacking(data.autoPacking)].filter(Boolean).join(' · ');
      return { ...rememberCollected(data), webTarget: intakeTarget, ...(reason ? { reason } : {}) };
    } catch (error) {
      const passwordReason = {
        naver_order_password_required: '네이버 주문 파일을 열려면 파일 암호가 필요합니다.',
        naver_order_password_invalid: '설정된 암호로 네이버 주문 파일을 열 수 없습니다.',
      }[error.code];
      const reason = passwordReason
        ? passwordReason + ' 웹 주문 수집 및 관리에서 같은 파일을 올리고 파일 암호를 입력해 주세요.'
        : error.message;
      return { ok: false, reason, webTarget: intakeTarget };
    }
  };
  const rememberPacking = (data, offset = 0, query = null) => {
    if (packingVersion !== data.version) {
      packingVersion = data.version;
      seenPackingItems.clear();
      seenBoxes.clear();
      seenPlanBoxes.clear();
      seenLearning.clear();
    }
    if (query === '자동 포장 설정') {
      const { automaticPackingEnabled } = data;
      return { automaticPackingEnabled, display: '자동 포장 ' + (automaticPackingEnabled ? '켜짐' : '꺼짐') };
    }
    nextPlanNumber = data.plan?.nextBoxNumber ?? 1;
    const term = query?.trim().normalize('NFC').toLowerCase();
    const matches = values => !term || values.some(value => String(value ?? '').normalize('NFC').toLowerCase().includes(term));
    const orders = data.orders.filter(order => matches([order.orderId, order.productOrderId, order.cleanedName, order.productName,
      order.optionName, order.skuBarcode, order.recipient]));
    const ids = new Set(orders.map(order => order.id));
    const boxes = data.boxes.filter(box => String(box.displayNumber ?? box.id) === term || box.items.some(item => ids.has(item.orderItemId)));
    const orderPage = orders.slice(offset, offset + orderPageSize);
    const boxPage = boxes.slice(offset, offset + orderPageSize);
    const packingOrders = new Map(data.orders.map(order => [order.id, order]));
    for (const row of orderPage) {
      seenPackingItems.set(row.id, row);
      rememberOrderRecipient(row);
    }
    for (const box of boxPage) {
      seenBoxes.set(box.id, box);
      if (box.displayNumber) seenPlanBoxes.set(box.displayNumber, box);
      for (const item of box.items) seenPackingItems.set(item.orderItemId, packingOrders.get(item.orderItemId));
    }
    const pageIds = new Set(orderPage.map(order => order.id));
    for (const box of boxPage) for (const item of box.items) pageIds.add(item.orderItemId);
    const learning = (data.learning || []).filter(entry => entry.orderItemIds.some(id => pageIds.has(id)))
      .map(({ orderItemIds, status, learningState, predictionStatus, boxes, evidenceCount, evidenceDays, reason, canRelease, needsReview }) => ({
        orderItemIds, status, learningState, predictionStatus, evidenceCount, evidenceDays, reason, canRelease, needsReview,
        boxes: boxes.map(box => ({ items: box.items.map(({ orderItemId, quantity }) => ({ orderItemId, quantity })) })),
      }));
    const namedOrders = data.orders.filter(order => mentionedOrderNumbers.has(order.orderId) || mentionedOrderNumbers.has(order.productOrderId));
    for (const entry of learning) {
      if (namedOrders.length && !namedOrders.some(order => entry.orderItemIds.includes(order.id))) continue;
      for (const id of entry.orderItemIds) if (pageIds.has(id)) seenLearning.set(id, entry);
    }
    return { summary: data.summary, learning, automaticPackingEnabled: data.automaticPackingEnabled,
      ...(data.plan ? { plan: { id: data.plan.id, nextBoxNumber: data.plan.nextBoxNumber } } : {}),
      matchingOrders: orders.length, matchingBoxes: boxes.length,
      nextOffset: offset + orderPageSize < Math.max(orders.length, boxes.length) ? offset + orderPageSize : null,
      orders: orderPage.map(({ id, orderId, productOrderId, productName, cleanedName, optionName, skuBarcode,
        quantity, allocatedQuantity, availableQuantity, destinationReady, destinationGroup, state, addressReview, phoneIssue }) => ({
        id, orderId, productOrderId, productName, cleanedName, optionName, skuBarcode,
        quantity, allocatedQuantity, availableQuantity, destinationReady, destinationGroup, state,
        addressReview: publicDispatchAddressReview(addressReview), phoneIssue,
      })),
      boxes: boxPage.map(box => ({ id: box.id, needsReview: box.needsReview, hasDeliveryOverride: box.hasDeliveryOverride, canEditDelivery: box.canEditDelivery,
        addressReview: publicDispatchAddressReview(box.addressReview), phoneIssue: box.phoneIssue,
        ...(box.displayNumber ? { displayNumber: box.displayNumber, planOperation: box.planOperation?.kind, canUndo: box.canUndo,
          sourceNumbers: (box.sourceBoxes || []).map(source => source.displayNumber) } : {}),
        items: box.items.map(({ orderItemId, quantity }) => {
          const order = packingOrders.get(orderItemId);
          return { orderItemId, quantity, ...(box.displayNumber && order ? { productOrderId: order.productOrderId,
            productName: order.cleanedName || order.productName } : {}) };
        }),
      })),
    };
  };

  return {
    ...exchangeHandlers({ api, json, applied, seenManaged, attachments, attachmentForm }),
    async collect_naver_orders({ lookbackDays, workDate }) {
      return runIntake('collect', '네이버 주문을 가져와 저장하고, 대상 주문을 발주확인한 뒤 상품명을 정리하겠습니다.', true,
        { ...(lookbackDays !== null ? { lookbackDays } : {}), ...(workDate !== null ? { workDate } : {}) });
    },
    async import_naver_order_file({ workDate }) {
      return importCollectedFile({ action: 'naver-file', label: '네이버', workDate, password: naverPassword });
    },
    async import_coupang_orders({ workDate }) {
      return importCollectedFile({ action: 'coupang', label: '쿠팡', workDate });
    },
    async create_manual_order({ workDate, shipping, product, paymentAmount }) {
      const normalize = value => value?.normalize('NFC').trim() || '';
      const fields = Object.fromEntries(Object.keys(shippingEdits).map(key => [key, normalize(shipping[key])]));
      const selection = Object.hasOwn(product, 'barcode') ? { barcode: normalize(product.barcode) } : { name: normalize(product.name) };
      const input = { ...(workDate ? { workDate } : {}), shipping: fields, product: { ...selection, quantity: product.quantity }, paymentAmount };
      const key = JSON.stringify(input);
      const registration = manualOrderRequests.get(key) || { requestId: randomUUID(), reported: false };
      manualOrderRequests.set(key, registration);
      try {
        const { order, created } = await api(intakePath + '/manual', json('POST', { ...input, requestId: registration.requestId }));
        rememberOrderRecipient(order);
        if (!registration.reported) {
          applied.push(`${created === false ? '수동 주문 등록 확인' : '수동 주문 등록'} · ${order.orderId}`);
          registration.reported = true;
        }
        return { id: order.id, orderId: order.orderId, productOrderId: order.productOrderId, workDate: order.workDate,
          productName: order.cleanedName || order.productName, skuBarcode: order.skuBarcode, quantity: order.quantity,
          paymentAmount: order.financial.paymentAmount, alreadyCompleted: created === false, webTarget: intakeTarget };
      } catch (error) {
        return { ok: false, reason: error.message, webTarget: intakeTarget };
      }
    },
    async read_collected_orders({ offset, query }) {
      const view = rememberCollected(await api(intakePath), offset, query);
      return { ...view, display: `수집 주문 · 상품주문 ${view.matchingRows}건 · 수량 ${view.preparationQuantity}개` };
    },
    async read_order_management({ workDate, recipient, orderNumber, offset }) {
      const filters = new URLSearchParams({ view: 'management', ...(workDate ? { workDate } : {}), ...(recipient ? { recipient } : {}),
        ...(orderNumber ? { orderNumber } : {}) });
      const { orders, dispatchBoxes = [] } = await api(intakePath + '?' + filters);
      const rows = orders.slice(offset, offset + orderPageSize);
      const boxesByOrder = new Map(rows.map(row => [row.id, []]));
      for (const box of dispatchBoxes) for (const item of box.items) {
        boxesByOrder.get(item.orderItemId)?.push({ id: box.id, number: box.packingBoxId ?? box.id,
          ...(box.dispatchNumber ? { dispatchNumber: box.dispatchNumber } : {}),
          ...(box.tracking ? { tracking: box.tracking } : {}),
          quantity: item.quantity, combined: box.items.length > 1 });
      }
      for (const row of rows) {
        seenManaged.set(row.id, row);
        rememberOrderRecipient(row);
      }
      if (orders.length === 1 && (mentionedOrderNumbers.has(orderNumber) || recipient && text?.includes(recipient))) {
        exactManaged.add(orders[0].id);
      }
      return { matchingRows: orders.length, nextOffset: offset + rows.length < orders.length ? offset + rows.length : null,
        rows: rows.map(({ id, provider, orderId, productOrderId, recipient, workDate, cleanedName, productName, quantity, sourceMethod, sourceQuantity, financial, skuBarcode,
          registeredQuantity, state, canceled, manuallyCanceled, dispatchHeld, canEditDelivery, exchangeEligible, exchangeCount, exchangeId,
          exchangeOriginalOrderId, exchangeRecovery, naverAddressRefreshPending, doorEntrySuggestion }) => ({ id, provider, orderId, productOrderId, recipient, workDate,
          productName: cleanedName || productName, quantity, registeredQuantity, registeredBoxes: boxesByOrder.get(id),
          ...(provider === 'manual' && sourceMethod === 'manual_entry' ? { sourceQuantity, skuBarcode, paymentAmount: financial?.paymentAmount ?? null } : {}),
          state, canceled, manuallyCanceled, dispatchHeld, canEditDelivery, exchangeEligible, exchangeCount, exchangeId,
          exchangeOriginalOrderId, exchangeRecovery, ...(naverAddressRefreshPending ? { naverAddressRefreshPending: true } : {}),
          ...(doorEntrySuggestion ? { doorEntryConfirmable: true } : {}) })),
        ...(rows.some(row => row.doorEntrySuggestion || row.naverAddressRefreshPending) ? { webTarget: intakeTarget } : {}) };
    },
    async save_manual_order({ rowId, paymentAmount, barcode, name, quantity }) {
      const prior = seenManaged.get(rowId);
      if (prior?.provider !== 'manual' || prior.sourceMethod !== 'manual_entry' || !exactManaged.has(rowId)
        || !(mentionedOrderNumbers.has(prior.orderId) || prior.recipient && text.includes(prior.recipient))) {
        throw new Error('수정할 수동 주문 한 건을 주문번호 또는 수취인으로 먼저 정확히 조회해 주세요.');
      }
      if (barcode !== null && name !== null) throw new Error('등록 상품 바코드와 임의 상품명 중 하나만 지정해 주세요.');
      const product = {}, changes = {};
      if (paymentAmount !== null && paymentAmount !== prior.financial?.paymentAmount) changes.paymentAmount = paymentAmount;
      if (quantity !== null && quantity !== prior.sourceQuantity) product.quantity = quantity;
      if (barcode !== null && barcode !== prior.skuBarcode) product.barcode = barcode.trim();
      if (name !== null && (prior.skuBarcode || name !== prior.cleanedName)) product.name = name.trim();
      if (Object.keys(product).length) changes.product = product;
      if (!Object.keys(changes).length) throw new Error('기존 주문과 다른 값을 지정해 주세요.');
      const numbers = text.replaceAll(',', '').match(/(?<![A-Za-z0-9_-])\d+(?![A-Za-z0-9_-])/g) || [];
      if ([changes.paymentAmount, product.quantity].some(value => value != null && !numbers.includes(String(value)))
        || product.name && !text.includes(product.name) || product.barcode && !numbers.includes(product.barcode)) {
        throw new Error('변경할 입금액과 수량은 숫자로, 등록 상품은 바코드로, 임의 상품은 상품명으로 알려 주세요.');
      }
      const { order } = await api(`${intakePath}/orders/${rowId}/manual`, json('PATCH', { expected: prior.reviewVersion, ...changes }));
      seenManaged.set(rowId, order);
      applied.push(`수동 주문 수정 · ${order.orderId}`);
      return { rowId, orderId: order.orderId, productName: order.cleanedName, skuBarcode: order.skuBarcode,
        sourceQuantity: order.sourceQuantity, paymentAmount: order.financial.paymentAmount, webTarget: intakeTarget };
    },
    async read_order_status_history({ rowId }) {
      const { productOrderId } = orderForStatus(rowId);
      const { entries, channelStatus, canRefreshNaver } = await api(`${intakePath}/orders/${rowId}/status-history`);
      return { productOrderId, entries: entries.map(({ at, label, source, dispatchNumber, changedAt, carrierName, trackingNumber }) =>
        ({ at, label, source, dispatchNumber, changedAt, carrierName, trackingNumber })), channelStatus, canRefreshNaver, webTarget: intakeTarget };
    },
    async check_order_channel_status({ rowId }) {
      const { productOrderId, provider } = orderForStatus(rowId);
      if (provider !== 'naver') throw new Error('네이버 상품주문만 판매채널 상태를 실시간으로 확인할 수 있습니다.');
      if (!requestsLiveOrderStatus(text) || (!exactManaged.has(rowId) && !mentionedOrderNumbers.has(productOrderId) && seenManaged.size !== 1)) {
        throw new Error('확인할 상품주문과 네이버 실시간 상태 조회를 명시해 주세요.');
      }
      try {
        const { status, history } = await api(`${intakePath}/orders/${rowId}/channel-status/check`, json('POST', {}));
        applied.push(`네이버 상품주문 상태 확인 · ${productOrderId} · ${status.label}`);
        return { productOrderId, channelStatus: status, history, webTarget: intakeTarget };
      } catch (error) {
        return { ok: false, reason: error.message, webTarget: intakeTarget };
      }
    },
    async refresh_naver_delivery({ rowId }) {
      const prior = seenManaged.get(rowId);
      if (!prior?.naverAddressRefreshPending || !prior.canEditDelivery || !exactManaged.has(rowId)) {
        throw new Error('네이버 배송지 재조회가 필요한 주문 한 건을 먼저 정확히 조회해 주세요.');
      }
      const { order } = await api(`${intakePath}/orders/${rowId}/delivery/refresh`, json('POST', { expected: prior.reviewVersion }));
      seenManaged.set(rowId, order);
      exactManaged.delete(rowId);
      applied.push(`네이버 배송지 재조회 · ${order.productOrderId}`);
      return { productOrderId: order.productOrderId, state: order.state, doorEntryConfirmable: Boolean(order.doorEntrySuggestion),
        webTarget: intakeTarget };
    },
    async save_order_delivery({ rowId, dispatchHeld = null, confirmDoorEntry, ...fields }) {
      const prior = seenManaged.get(rowId);
      if (!prior || !prior.canEditDelivery) throw new Error('수정할 수 있는 출고 전 주문을 먼저 정확히 조회해 주세요.');
      const shipping = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null));
      const changedFields = Object.keys(shipping);
      if (confirmDoorEntry === true) {
        if (changedFields.length || dispatchHeld !== null || !prior.doorEntrySuggestion || !exactManaged.has(rowId) || !confirmsDoorEntryMemo(text)) {
          throw new Error('주문 수집 및 관리에서 정확한 주문과 배송지를 확인한 뒤 출입 안내를 배송 메모로 옮긴다고 명시해 주세요.');
        }
        const { order } = await api(`${intakePath}/orders/${rowId}/delivery`, json('PATCH', {
          expected: prior.reviewVersion, confirmDoorEntry: true,
        }));
        seenManaged.set(rowId, order);
        applied.push(`배송지 확인 및 출입 안내 이동 저장 · ${order.productOrderId}`);
        return { rowId, productOrderId: order.productOrderId, workDate: order.workDate, dispatchHeld: order.dispatchHeld,
          changed: [shippingEdits.detailedAddress, shippingEdits.memo], doorEntryConfirmed: true, webTarget: intakeTarget };
      }
      if (!changedFields.length && dispatchHeld === null) throw new Error('변경할 배송 정보 또는 출고 보류 상태를 지정해 주세요.');
      const { order } = await api(`${intakePath}/orders/${rowId}/delivery`, json('PATCH', { expected: prior.reviewVersion,
        ...(changedFields.length ? { shipping } : {}), ...(dispatchHeld !== null ? { dispatchHeld } : {}) }));
      seenManaged.set(rowId, order);
      applied.push(`주문 수정 저장 · ${order.productOrderId}`);
      return { rowId, productOrderId: order.productOrderId, workDate: order.workDate, dispatchHeld: order.dispatchHeld,
        changed: changedFields.map(field => shippingEdits[field]), webTarget: intakeTarget };
    },
    async retry_collected_order_names() {
      return runIntake('normalize', '수집 주문의 미정리 상품명을 다시 정리하겠습니다.', false);
    },
    async save_collected_order_review({ rowId, cleanedName, skuBarcode }) {
      const expected = seenCollected.get(rowId);
      if (!expected) throw new Error('수정할 수집 주문을 먼저 조회해 주세요.');
      if (cleanedName === null && skuBarcode === null) throw new Error('수정할 상품명이나 바코드를 지정해 주세요.');
      try {
        const data = await api(`${intakePath}/orders/${rowId}`, json('PATCH', { cleanedName, skuBarcode, expected }));
        applied.push('수집 주문 검수 저장 · 상품주문 1건');
        return { ...rememberCollected(data, 0, data.orders.find(row => row.id === rowId)?.productOrderId || null), webTarget: intakeTarget };
      } catch (error) {
        return { ok: false, reason: error.message, webTarget: intakeTarget };
      }
    },
    async read_order_packing({ offset, query }) {
      const view = rememberPacking(await api(packingPath), offset, query);
      if (view.display) return view;
      return { ...view, display: `포장 조회 · 상자 ${view.matchingBoxes}개 · 상품주문 ${view.matchingOrders}건` };
    },
    async set_automatic_packing({ enabled }) {
      if (!packingVersion) throw new Error('현재 자동 포장 설정을 먼저 조회해 주세요.');
      if (!requestsAutomaticPacking(text, enabled)) throw new Error('전 직원 공용 자동 포장을 켜거나 끄려면 원하는 변경을 명시해 주세요.');
      try {
        const data = await api(packingPath, json('PATCH', { expectedVersion: packingVersion, automaticPackingEnabled: enabled }));
        packingVersion = null;
        applied.push('자동 포장 설정 · ' + (data.automaticPackingEnabled ? '켜짐' : '꺼짐'));
        return { automaticPackingEnabled: data.automaticPackingEnabled, webTarget: packingTarget };
      } catch (error) {
        return { ok: false, reason: error.message, webTarget: packingTarget };
      }
    },
    async update_packing_learning({ kind, orderItemId }) {
      const entry = seenLearning.get(orderItemId), order = seenPackingItems.get(orderItemId);
      if (!packingVersion || !entry || !order) throw new Error('대상 주문의 포장 학습 결과를 먼저 조회해 주세요.');
      if (!requestsPackingLearning(text, kind)) throw new Error('포장 추천 적용·해제 또는 학습 대상 변경을 명시해 주세요.');
      if (entry.needsReview && kind !== 'release') throw new Error('검토가 필요한 포장은 포장 해제만 할 수 있습니다.');
      if (kind === 'apply' && entry.status !== 'suggested') throw new Error('미적용 추천만 적용할 수 있습니다.');
      if (kind === 'release' && !entry.canRelease) throw new Error('해제할 수 있는 자동 포장 또는 추천 적용 상자를 확인해 주세요.');
      if (kind === 'include' && entry.learningState !== 'excluded') throw new Error('학습에서 제외한 구성만 다시 포함할 수 있습니다.');
      if (kind === 'exclude' && entry.learningState !== 'applied') {
        throw new Error(entry.learningState === 'excluded' ? '이미 학습에서 제외한 구성입니다.' : '학습에 반영된 포장 수정이 없습니다.');
      }
      try {
        const data = await api(packingPath, json('PATCH', { expectedVersion: packingVersion, learningAction: { kind, orderItemId } }));
        applied.push(`${packingLearningLabels[kind]} · ${order.orderId || order.productOrderId}`);
        return { ...rememberPacking(data, 0, order.orderId || order.productOrderId), webTarget: packingTarget };
      } catch (error) {
        return { ok: false, reason: error.message, webTarget: packingTarget };
      }
    },
    async save_order_packing({ removeBoxIds, boxes }) {
      if (!packingVersion || removeBoxIds.some(id => !seenBoxes.has(id))
        || boxes.some(box => box.items.some(item => !seenPackingItems.has(item.orderItemId)))) {
        throw new Error('변경할 상자와 상품주문을 먼저 조회해 주세요.');
      }
      if (removeBoxIds.some(id => ['split', 'merge'].includes(seenBoxes.get(id).planOperation?.kind))) {
        throw new Error('포장계획의 분리·합포장 작업을 먼저 되돌려 주세요.');
      }
      try {
        const data = await api(packingPath, json('PATCH', { expectedVersion: packingVersion, removeBoxIds, boxes }));
        applied.push(`포장 저장 · 새 상자 ${boxes.length}개 · 해제 ${removeBoxIds.length}개`);
        return { ...rememberPacking(data), webTarget: packingTarget };
      } catch (error) {
        return { ok: false, reason: error.message, webTarget: packingTarget };
      }
    },
    async save_packing_plan({ planOps }) {
      if (!packingVersion || !planOps.length) throw new Error('변경할 포장계획과 상품주문을 먼저 조회해 주세요.');
      const allowedNumbers = new Set(seenPlanBoxes.keys());
      let nextNumber = nextPlanNumber;
      for (const operation of planOps) {
        const inputs = operation.boxes || (operation.box ? [operation.box] : []);
        if (inputs.some(number => !allowedNumbers.has(number))) throw new Error('변경할 상자를 먼저 정확히 조회해 주세요.');
        if (operation.kind === 'seed') {
          if (operation.orderItemIds.some(id => !seenPackingItems.has(id)) || operation.boxIds.some(id => !seenBoxes.has(id))) {
            throw new Error('포장계획에 넣을 상자와 주문을 먼저 조회해 주세요.');
          }
          for (let left = operation.orderItemIds.length + operation.boxIds.length; left > 0; left--) allowedNumbers.add(String(nextNumber++));
        } else if (operation.kind === 'split') {
          for (const index of operation.quantities.keys()) allowedNumbers.add(operation.box + '-' + (index + 1));
        } else if (operation.kind === 'merge') allowedNumbers.add(String(nextNumber++));
        else for (const source of seenPlanBoxes.get(operation.box)?.sourceBoxes || []) allowedNumbers.add(source.displayNumber);
      }
      try {
        const data = await api(packingPath, json('PATCH', { expectedVersion: packingVersion, planOps }));
        applied.push('포장계획 저장 · 상자 ' + data.summary.boxCount + '개');
        return { ...rememberPacking(data), webTarget: packingTarget };
      } catch (error) {
        return { ok: false, reason: error.message, webTarget: packingTarget };
      }
    },
    async save_box_delivery({ boxId, ...fields }) {
      if (!packingVersion || !seenBoxes.get(boxId)?.canEditDelivery) throw new Error('배송 정보를 수정할 수 있는 분리배송 상자를 먼저 확인해 주세요.');
      const shipping = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null));
      const changed = Object.keys(shipping);
      if (!changed.length) throw new Error('상자에서 바꿀 배송 정보를 지정해 주세요.');
      try {
        const data = await api(`${packingPath}/boxes/${boxId}/delivery`, json('PATCH', { expectedVersion: packingVersion, shipping }));
        rememberPacking(data, 0, String(boxId));
        const box = data.boxes.find(box => box.id === boxId);
        applied.push(`상자 배송 정보 저장 · 상자 ${boxId}`);
        return { boxId, changed: changed.map(field => shippingEdits[field]), hasDeliveryOverride: box.hasDeliveryOverride,
          needsReview: box.needsReview, webTarget: packingTarget };
      } catch (error) {
        return { ok: false, reason: error.message, webTarget: packingTarget };
      }
    },
    async confirm_dispatch_address({ boxId, orderItemId }) {
      const isBox = boxId !== null;
      const order = seenPackingItems.get(orderItemId);
      const box = seenBoxes.get(boxId);
      const target = isBox ? box : order;
      if ((boxId === null) === (orderItemId === null) || !packingVersion || target?.addressReview?.status !== 'review'
        || !target.addressReview.addressKey) {
        return { ok: false, reason: '배송지 확인이 필요한 상자 또는 상품주문 한 건을 먼저 정확히 조회해 주세요.', webTarget: packingTarget };
      }
      const orderTokens = (text.match(/[A-Za-z0-9-]+/g) || []).map(token => token.toLowerCase());
      const namedBoxes = [...text.matchAll(/상자\s*#?\s*(\d+(?:-\d+)*)/gu)].map(match => match[1]);
      const explicitlyNamed = isBox
        ? namedBoxes.length === 1 && namedBoxes[0] === String(box.displayNumber ?? box.id)
        : [order.productOrderId, order.orderId].some(number => number && orderTokens.includes(String(number).toLowerCase()));
      if (!explicitlyNamed || !confirmsDispatchAddress(text)) {
        return { ok: false, reason: '웹에서 배송지를 확인한 뒤 정확한 상자 번호나 주문번호를 적어 확인 저장을 요청해 주세요.', webTarget: packingTarget };
      }
      const selection = isBox ? { boxId } : { orderItemId };
      try {
        const data = await api(intakePath + '/dispatch/address-confirm', json('POST', {
          expectedVersion: packingVersion, ...selection, addressKey: target.addressReview.addressKey,
        }));
        rememberPacking(data, 0, isBox ? String(box.displayNumber ?? box.id) : order.productOrderId);
        applied.push('출고 전 배송지 확인 저장 · ' + (isBox ? '상자 ' + (box.displayNumber ?? box.id) : '상품주문 ' + order.productOrderId));
        return { ...selection, confirmed: true, webTarget: packingTarget };
      } catch (error) {
        return { ok: false, reason: error.message, webTarget: packingTarget };
      }
    },
    async register_order_dispatch({ boxIds, orderItemIds }) {
      if (!packingVersion || boxIds.some(id => !seenBoxes.has(id)) || orderItemIds.some(id => !seenPackingItems.has(id))) {
        throw new Error('출고 등록할 상자와 상품주문을 먼저 조회해 주세요.');
      }
      try {
        const data = await api(intakePath + '/dispatch', json('POST', { expectedVersion: packingVersion, boxIds, orderItemIds }));
        const numbers = (data.dispatchBoxes || []).filter(box => box.dispatchNumber)
          .map(box => box.displayNumber ? '계획 ' + box.displayNumber + ' → ' + box.dispatchNumber : box.dispatchNumber);
        const shown = numbers.slice(0, 5);
        const remaining = numbers.length - shown.length;
        const numberSummary = shown.length ? ` · 출고번호 ${shown.join(', ')}${remaining ? ` 외 ${remaining}개` : ''}` : '';
        applied.push(`출고 등록 · 상자 ${data.registeredCount}개 · 상품 ${data.registeredQuantity}개${numberSummary}`);
        return { date: data.date, registeredCount: data.registeredCount, registeredQuantity: data.registeredQuantity,
          dispatchBoxes: data.dispatchBoxes || [],
          webTarget: { page: 'shipping', date: data.date } };
      } catch (error) {
        if (error.code === 'dispatch_address_review_required') {
          const reviews = Array.isArray(error.addressReviews) ? error.addressReviews : [];
          const addressReviews = reviews.slice(0, orderPageSize).map(review => ({
            ...(Number.isSafeInteger(review.boxId) ? { boxId: review.boxId,
              displayNumber: seenBoxes.get(review.boxId)?.displayNumber } : {}),
            ...(Number.isSafeInteger(review.orderItemId) ? { orderItemId: review.orderItemId,
              productOrderId: seenPackingItems.get(review.orderItemId)?.productOrderId } : {}),
            reason: review.reason,
          }));
          const details = addressReviews.slice(0, 5).map(review => dispatchReviewLabel(review) + ' · ' + review.reason);
          if (reviews.length > details.length) details.push('외 ' + (reviews.length - details.length) + '건');
          const reason = ['배송지 확인이 필요해 이번 요청의 상자는 등록하지 않았습니다.', ...details].join('\n  ');
          return { ok: false, code: error.code, reason, addressReviewCount: reviews.length, addressReviews, webTarget: packingTarget };
        }
        const phoneIssues = [
          ...boxIds.map(boxId => {
            const box = seenBoxes.get(boxId);
            return { boxId, displayNumber: box.displayNumber, reason: box.phoneIssue };
          }),
          ...orderItemIds.map(orderItemId => {
            const order = seenPackingItems.get(orderItemId);
            return { orderItemId, productOrderId: order?.productOrderId, reason: order?.phoneIssue };
          }),
        ].filter(issue => issue.reason);
        if (phoneIssues.some(issue => issue.reason === error.message)) {
          const relevant = phoneIssues.slice(0, orderPageSize);
          const details = relevant.slice(0, 5).map(issue => dispatchReviewLabel(issue) + ' · ' + issue.reason);
          if (phoneIssues.length > details.length) details.push('외 ' + (phoneIssues.length - details.length) + '건');
          const reason = ['전화번호를 수정해야 해 이번 요청의 상자는 등록하지 않았습니다.', ...details].join('\n  ');
          return { ok: false, reason, phoneIssues: relevant, webTarget: packingTarget };
        }
        return { ok: false, reason: error.message, webTarget: packingTarget };
      }
    },
    async revert_order_dispatch({ boxId, dispatchNumber }) {
      if ((boxId === null) === (dispatchNumber === null)) throw new Error('되돌릴 상자 한 개의 출고번호 또는 조회한 상자를 지정해 주세요.');
      const selection = seenDispatchBoxes.get(boxId);
      if (boxId !== null && !selection) throw new Error('되돌릴 출고 상자를 먼저 조회해 주세요.');
      try {
        const data = await api(intakePath + '/dispatch/revert', json('POST',
          boxId === null ? { dispatchNumber: dispatchNumber.trim() } : { boxId }));
        const target = data.dispatchNumber ? `출고번호 ${data.dispatchNumber}` : '상자 1개';
        const note = '이미 받은 로젠 파일이 있다면 출고보드에서 새 파일을 받아 사용해 주세요.';
        applied.push(`출고 등록 되돌리기 · ${target} · 상품 ${data.restoredQuantity}개\n  ${note}`);
        return { ...data, note, webTarget: packingTarget };
      } catch (error) {
        return { ok: false, reason: error.message, webTarget: { page: 'shipping', date: selection?.date } };
      }
    },
    async read_dispatch_boxes({ date, query, offset }) {
      const webTarget = { page: 'dispatch-completion', date };
      const term = query?.trim().normalize('NFC').toLowerCase();
      const { boxes } = await api(completionPath + '?' + new URLSearchParams(date ? { date } : { pending: '1' }));
      const matches = boxes.filter(box => !term || [box.recipient, box.dispatchNumber, box.productName, box.tracking?.number, box.tracking?.addressReview?.number,
        ...box.productOrderIds, ...box.channels.flatMap(channel => [channel.provider, channel.label])]
        .some(value => value && String(value).normalize('NFC').toLowerCase().includes(term)));
      const rows = matches.slice(offset, offset + orderPageSize).map(box => {
        if (box.partialCancellation) {
          seenPartialCancellations.set(box.id, box.partialCancellation.key);
          return { ...box, partialCancellation: { items: box.partialCancellation.items } };
        }
        seenPartialCancellations.delete(box.id);
        if (!box.tracking?.addressReview) return box;
        const { key, number, carrierName } = box.tracking.addressReview;
        return { ...box, tracking: { ...box.tracking, addressReview: { key, number, carrierName } } };
      });
      for (const box of rows) {
        seenDispatchBoxes.set(box.id, webTarget);
        if (box.canConfirmLogen) manualLogenNumbers.set(box.id, box.tracking.number);
        else manualLogenNumbers.delete(box.id);
        for (const id of box.productOrderIds) rememberRecipient(id, box.recipient);
        if (box.canEnterManualTracking) seenManualTrackingBoxes.set(box.id, box.dispatchNumber);
        else seenManualTrackingBoxes.delete(box.id);
      }
      return { date, boxes: rows, matchingBoxes: matches.length,
        nextOffset: offset + rows.length < matches.length ? offset + rows.length : null, webTarget };
    },
    async link_manual_dispatch_tracking({ boxId, carrierCode, trackingNumber, reason }) {
      const webTarget = seenDispatchBoxes.get(boxId);
      if (!seenManualTrackingBoxes.has(boxId)) throw new Error('송장을 직접 연결할 수 있는 수동 주문 상자를 먼저 조회해 주세요.');
      const dispatchNumber = seenManualTrackingBoxes.get(boxId), named = text.match(/\b\d{8}-\d{3,}\b/g) || [];
      if (named.length ? !named.includes(dispatchNumber) : seenManualTrackingBoxes.size !== 1) {
        throw new Error('연결할 상자의 정확한 출고번호를 알려 주세요.');
      }
      if (!requestsManualTracking(text, carrierCode, trackingNumber)) {
        throw new Error('수동 주문 상자에 연결할 택배사와 실제 송장번호를 적어 요청해 주세요.');
      }
      try {
        const result = await api(`${completionPath}/${boxId}/manual-tracking`, json('POST', {
          carrierCode, trackingNumber, reason: reason?.trim() || '직원이 디스코드에서 지정한 실물 송장',
        }));
        if (result.changed) applied.push(`수동 주문 송장 연결 · ${dispatchNumber ? '출고번호 ' + dispatchNumber + ' · ' : ''}${result.tracking.number}`);
        return { ...result, dispatchNumber, webTarget };
      } catch (error) {
        return { ok: false, reason: error.message, webTarget };
      }
    },
    async check_dispatch_naver({ boxId }) {
      const webTarget = seenDispatchBoxes.get(boxId);
      if (!webTarget) throw new Error('확인할 네이버 출고 상자를 먼저 조회해 주세요.');
      try {
        const { reason, ...result } = await api(`${completionPath}/${boxId}/naver-check`, json('POST', {}));
        if (result.completed) applied.push('네이버 송장 등록 완료 · 상자 1개');
        return { ...result, ...(!result.completed ? { reason } : {}), webTarget };
      } catch (error) { return { ok: false, reason: error.message, webTarget }; }
    },
    async confirm_partial_cancellation({ boxId, confirmed }) {
      const reviewKey = seenPartialCancellations.get(boxId);
      const webTarget = seenDispatchBoxes.get(boxId);
      if (!reviewKey || confirmed !== true) throw new Error('일부 취소된 합배송 상자의 실물 출고와 취소 유지 여부를 먼저 확인해 주세요.');
      try {
        const result = await api(`${completionPath}/${boxId}/partial-cancellation`, json('POST', { reviewKey, confirmed }));
        applied.push(`합배송 출고 완료 · 취소 ${result.canceledProductOrderIds.length}건 유지`);
        return { ...result, webTarget };
      } catch (error) { return { ok: false, reason: error.message, webTarget }; }
    },
    async set_dispatch_completion({ boxIds, completed, addressReviewKey }) {
      if (!boxIds.length || boxIds.some(id => !seenDispatchBoxes.has(id))) throw new Error('완료 상태를 바꿀 출고 상자를 먼저 조회해 주세요.');
      const webTarget = seenDispatchBoxes.get(boxIds[0]);
      try {
        const manualIds = completed ? boxIds.filter(id => manualLogenNumbers.has(id)) : [];
        const confirmedLogen = manualIds.length ? Object.fromEntries(manualIds.map(id => [id, manualLogenNumbers.get(id)])) : undefined;
        const result = await api(completionPath, json('PATCH', { boxIds, completed, addressReviewKey, confirmedLogen }));
        if (result.changedBoxIds.length) applied.push(`${completed ? '출고 완료' : '출고 완료 되돌리기'} · 상자 ${result.changedBoxIds.length}개`);
        return { ...result, completed, webTarget };
      } catch (error) {
        return { ok: false, reason: error.message, webTarget };
      }
    },
    async list_order_batches({ date }) {
      const query = date ? '?' + new URLSearchParams({ date }) : '';
      const { batches: results } = await api('/api/batches' + query);
      return { batches: results.slice(0, 30), total: results.length, display: `${date || '최근'} 주문 작업 조회 · ${results.length}개` };
    },
    async read_order_batch({ batchId, offset, query }) {
      checkBatch(batchId);
      const view = remember(await api(batchPath(batchId)), offset, query);
      const { total, pending, review, attention, confirmed } = view.summary;
      return { ...view, display: `주문 작업 #${batchId} · ${total}행 · 미정리 ${pending}행 · 검수 대기 ${review}행 · 확인 필요 ${attention}행 · 검수 완료 ${confirmed}행` };
    },
    async import_order_files() {
      if (!attachments?.length) throw new Error('이 메시지에 주문 엑셀을 첨부해 주세요.');
      if (importAttempted) throw new Error('이 요청의 파일은 이미 처리했습니다. 작업 목록에서 결과를 확인해 주세요.');
      const form = await attachmentForm();
      importAttempted = true;
      await onProgress?.('첨부한 주문 엑셀을 상품명 정리 작업으로 불러오겠습니다.');
      const detail = await api('/api/import', { method: 'POST', body: form });
      if (namedBatches.size) namedBatches.add(detail.batch.id);
      applied.push(`주문 엑셀 불러오기 · 주문 작업 #${detail.batch.id} · ${detail.summary.total}행`);
      return remember(detail);
    },
    async normalize_order_names({ batchId, rowIds }) {
      if (rowIds && (!rowIds.length || new Set(rowIds).size !== rowIds.length)) throw new Error('정리할 주문 행을 확인해 주세요.');
      requireRead(batchId, rowIds ?? []);
      const route = batchPath(batchId);
      const before = await api(route);
      if (before.batch.running) return blocked(batchId, '상품명 정리가 진행 중입니다. 완료 후 다시 확인해 주세요.');
      const selected = rowIds && new Set(rowIds);
      const pending = new Set(before.rows.filter(row => row.status === 'pending' && !row.cleanedName.trim() && !row.generatedName.trim()
        && (!selected || selected.has(row.id))).map(row => row.id));
      if (!pending.size) return remember(before);
      await onProgress?.(`주문 작업 #${batchId}의 미정리 상품명을 정리하겠습니다.`);
      const report = detail => {
        const count = detail.rows.filter(row => pending.has(row.id) && row.cleanedName.trim()).length;
        if (count) applied.push(`상품명 정리 · 주문 작업 #${batchId} · ${count}행`);
        return remember(detail);
      };
      try {
        return report(await api(route + '/normalize', json('POST', rowIds === null ? {} : { rowIds })));
      } catch (error) {
        const after = await api(route).catch(() => null);
        return { ...(after ? report(after) : {}), ...blocked(batchId, error.message) };
      }
    },
    async save_order_review({ batchId, changes }) {
      const before = requireRead(batchId, changes.map(change => change.rowId));
      const staleReason = '조회한 뒤 검수 내용이 바뀌었습니다. 현재 내용을 확인해 주세요.';
      if (staleReviews.has(batchId)) return blocked(batchId, staleReason);
      if (!changes.some(change => change.cleanedName !== null || change.reviewNote !== null || change.status !== null)) {
        throw new Error('저장할 상품명이나 검수 내용을 지정해 주세요.');
      }
      const previous = new Map(before.rows.map(row => [row.id, row]));
      if (changes.some(change => !previous.has(change.rowId))) return blocked(batchId, staleReason);
      const updates = changes.map(change => {
        const { cleanedName, reviewNote, status } = previous.get(change.rowId);
        return { id: change.rowId, cleanedName: change.cleanedName ?? cleanedName, reviewNote: change.reviewNote ?? reviewNote,
          status: change.status ?? status, expected: { cleanedName, reviewNote, status } };
      });
      await onProgress?.(`주문 작업 #${batchId}의 상품명·검수 변경을 확인하겠습니다.`);
      try {
        const detail = await api(batchPath(batchId) + '/rows', json('PATCH', { changes: updates }));
        applied.push(`상품명·검수 저장 · 주문 작업 #${batchId} · ${updates.length}행`);
        return remember(detail);
      } catch (error) {
        if (error.code === 'stale_order_review') staleReviews.add(batchId);
        if (error.status === 409) return blocked(batchId, error.message);
        throw error;
      }
    },
    async export_order_file({ batchId, kind }) {
      requireRead(batchId);
      const route = batchPath(batchId), detail = await api(route);
      if (detail.batch.running) return blocked(batchId, '상품명 정리가 진행 중입니다. 완료 후 엑셀을 받을 수 있습니다.');
      if (!detail.rows.length) return blocked(batchId, '남아 있는 주문 행이 없습니다.');
      if (detail.rows.some(row => !row.cleanedName.trim())) return blocked(batchId, '정리된 제품명이 비어 있는 행이 있습니다. 먼저 정리하거나 직접 입력해 주세요.');
      if (files.length >= 3) return blocked(batchId, '한 요청의 파일은 3개까지 받을 수 있습니다.');
      const fallbackName = kind === 'names' ? '상품명목록.xlsx' : detail.batch.fileCount === 1 ? '정리된주문.xlsx' : `주문_상품명정리_${batchId}.zip`;
      try {
        const file = await api(`${route}/export?${new URLSearchParams({ kind })}`, { binary: true, fallbackName });
        files.push(file);
        applied.push(`상품명 정리 파일 첨부 · 주문 작업 #${batchId} · ${file.name}`);
        return { batchId, name: file.name, attached: true };
      } catch (error) {
        return blocked(batchId, error.message);
      }
    },
  };
}
