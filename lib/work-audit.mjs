import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { transaction } from './database.mjs';
import { discordScopeAllowed } from './discord-config.mjs';

const identity = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value) ? value : null;
const numberId = value => (typeof value === 'number' || typeof value === 'string' && /^[1-9]\d*$/.test(value))
  && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
const list = value => Array.isArray(value) ? value : [];
function dateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return null;
  const day = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(day.getTime()) && day.toISOString().startsWith(value) ? value : null;
}
const digest = value => createHash('sha256').update(value).digest();
const localHost = /^(localhost|127\.0\.0\.1)(:\d+)?$/;
const localSocket = /^(::ffff:)?127\.0\.0\.1$|^::1$/;

export function validDiscordConnection(config, request) {
  const key = request.get('X-System0-Discord-Key');
  return Boolean(config && key && localHost.test(request.get('host') || '') && localSocket.test(request.socket.remoteAddress || '')
    && timingSafeEqual(digest(key), digest(config.secret)));
}

function actorContext(request, discordConfig, resolveWebActor, resolveStaffId) {
  const discord = {
    guildId: request.get('X-System0-Discord-Guild'),
    channelId: request.get('X-System0-Discord-Channel'),
    userId: request.get('X-System0-Discord-Actor'),
  };
  const trace = request.get('X-System0-Discord-Trace');
  if (trace || Object.values(discord).some(Boolean) || request.get('X-System0-Discord-Key')) {
    if (!validDiscordConnection(discordConfig, request)) return { source: 'web', refused: true };
    // Allow a worker already running during an upgrade to complete its pending requests.
    if (!trace && !Object.values(discord).some(Boolean)) return { source: 'discord' };
    if (!identity(trace) || !discordScopeAllowed(discordConfig, discord)) return { source: 'discord', refused: true };
    return { source: 'discord', actorProvider: 'discord', actorId: discord.userId, traceId: trace,
      staffId: identity(resolveStaffId?.({ provider: 'discord', id: discord.userId })) };
  }
  // The application supplies this resolver after verifying its session or trusted proxy identity.
  const verified = resolveWebActor?.(request);
  const actorProvider = identity(verified?.provider), actorId = identity(verified?.id);
  return actorProvider && actorId ? { source: 'web', actorProvider, actorId,
    staffId: identity(verified.staffId ?? resolveStaffId?.({ provider: actorProvider, id: actorId })) } : { source: 'web' };
}

const knownMessages = new Map([
  ['주문이 변경되었습니다. 다시 불러온 뒤 수정해 주세요.', 'stale_order_review'],
  ['주문이 변경되었습니다. 다시 불러온 뒤 삭제해 주세요.', 'stale_order_review'],
  ['주문 상태가 변경되었습니다. 다시 불러온 뒤 수정해 주세요.', 'stale_order_review'],
  ['주문 또는 포장 구성이 변경되었습니다. 다시 조회해 주세요.', 'stale_packing_version'],
  ['주문 또는 포장 계획이 변경되었습니다. 다시 조회해 주세요.', 'stale_packing_version'],
  ['이미 등록했거나 변경한 상자가 있습니다. 다시 조회해 주세요.', 'stale_packing_version'],
  ['주문 수집·상품명 정리가 진행 중입니다.', 'work_in_progress'],
  ['수정할 주문을 찾을 수 없습니다.', 'order_not_found'],
  ['삭제할 주문을 찾을 수 없습니다.', 'order_not_found'],
  ['수동 취소할 수 있는 주문을 확인해 주세요.', 'order_cannot_cancel'],
  ['선택한 출고 상자를 찾을 수 없습니다.', 'dispatch_box_not_found'],
  ['취소되거나 보류된 출고 상자는 완료할 수 없습니다.', 'dispatch_completion_blocked'],
  ['수동으로 완료한 출고 상자만 되돌릴 수 있습니다.', 'dispatch_completion_undo_unavailable'],
  ['네이버 상자는 출고 확인으로 등록 상태를 조회해 주세요.', 'dispatch_naver_check_required'],
  ['출고 완료 전에 상자에 적용할 송장번호를 확인해 주세요.', 'dispatch_tracking_required'],
  ['수동 주문 등록 요청 번호를 확인해 주세요.', 'invalid_manual_order_request'],
  ['같은 등록 요청으로 이미 저장한 주문이 있습니다. 입력을 확인해 주세요.', 'manual_order_request_conflict'],
  ['수취인, 전화번호, 주소를 확인해 주세요.', 'invalid_manual_order_delivery'],
  ['등록 상품 또는 임의 상품·세트 중 하나와 수량을 입력해 주세요.', 'invalid_manual_order_product'],
  ['등록된 상품의 바코드를 확인해 주세요.', 'unknown_product_barcode'],
  ['입금액을 0원 이상의 정수로 입력해 주세요.', 'invalid_manual_order_payment'],
  ['상품 배송비가 변경되었습니다. 다시 조회해 주세요.', 'stale_product_shipping_fee'],
  ['로젠 배송비를 0원 이상의 정수로 입력해 주세요.', 'invalid_product_shipping_fee'],
  ['교환 건을 찾을 수 없습니다.', 'exchange_not_found'],
  ['출고 등록한 원주문을 선택해 주세요.', 'exchange_original_not_dispatched'],
  ['원주문이 여러 상자로 출고되었습니다. 교환할 원래 상자를 선택해 주세요.', 'exchange_original_box_required'],
  ['원래 출고 상자의 교환 가능 수량을 초과합니다.', 'exchange_quantity_exceeded'],
  ['교환 기록이 변경되었습니다. 다시 조회해 주세요.', 'stale_exchange_version'],
  ['취소·종료되었거나 이미 출고 등록한 주문의 배송 정보를 수정할 수 없습니다.', 'order_delivery_locked'],
  ['수취인과 전체 배송지가 모두 확인되고 서로 일치할 때만 합포장할 수 있습니다.', 'packing_destination_mismatch'],
  ['상자에 배정한 수량이 주문의 잔여 수량을 초과합니다.', 'packing_quantity_exceeded'],
  ['디스코드 업무 요청 권한을 확인해 주세요.', 'discord_scope_denied'],
  ['요청 내용을 읽을 수 없습니다.', 'invalid_request_body'],
  ['.xls 또는 .xlsx 파일만 올릴 수 있습니다.', 'invalid_file_type'],
  ['등록 상태를 확인 중입니다. 완료 후 다시 실행해 주세요.', 'work_in_progress'],
  ['엑셀로 만들 포함 항목이 없습니다.', 'invoice_no_export_rows'],
  ['경고를 확인한 뒤 연결이 불명확한 항목을 보류·제외해 주세요.', 'invoice_export_review_required'],
  ['포함 항목의 동일 송장이 이미 등록되어 있어 중복 엑셀을 만들지 않습니다.', 'invoice_already_registered'],
]);
const reasons = {
  exchange_tracking_file: '로젠 출력 완료 파일 형식을 확인해야 합니다.',
  exchange_tracking_blocked: '취소 또는 보류 상자의 송장은 연결할 수 없습니다.',
  exchange_tracking_conflict: '교환 상자의 유효 송장 또는 수취 정보를 확인해야 합니다.',
  exchange_tracking_missing: '로젠 원본에서 교환 상자의 출고번호를 찾을 수 없습니다.',
  exchange_tracking_not_dispatched: '교환 상자를 먼저 출고 등록해야 합니다.',
  naver_order_password_required: '네이버 주문 엑셀을 열려면 파일 암호가 필요합니다.',
  naver_order_password_invalid: '네이버 주문 엑셀의 암호가 맞지 않습니다.',
  stale_invoice_version: '송장 작업이 변경되어 최신 검토 내역으로 다시 시도해야 합니다.',
  invoice_source_password_required: '저장한 네이버 파일을 열려면 파일 암호가 필요합니다.',
  invoice_source_password_invalid: '저장한 네이버 파일의 암호가 맞지 않습니다.',
  invoice_rematch_unavailable: '재매칭에 필요한 저장 원본이 없습니다.',
  invoice_rematch_superseded: '같은 주문에 더 최근 송장 작업이 있습니다.',
  invoice_export_not_found: '보관한 추가 엑셀을 찾을 수 없습니다.',
  saved_file_missing: '보관한 엑셀을 찾을 수 없습니다.',
  LIMIT_FILE_SIZE: '업로드 파일이 허용 크기를 초과했습니다.',
  LIMIT_FILE_COUNT: '업로드 파일 수가 허용 범위를 초과했습니다.',
  LIMIT_UNEXPECTED_FILE: '지원하는 업로드 파일 항목과 개수를 확인해야 합니다.',
  invoice_review_required: '일부 상품주문은 송장 연결 또는 검토가 필요합니다.',
  invoice_export_skipped: '지정한 상품주문 일부 또는 전부를 엑셀에 포함할 수 없습니다.',
  status_check_incomplete: '판매채널 등록 또는 취소 상태를 일부 확인하지 못했습니다.',
  naver_cancellation_lookup_failed: '네이버 취소 상태 조회를 끝내지 못했습니다.',
  naver_cancellation_invalid_response: '네이버 취소 상태 조회 응답을 확인할 수 없습니다.',
  naver_cancellation_apply_failed: '조회한 네이버 취소 상태를 저장하지 못했습니다.',
  registration_conflict: '네이버 주문 상태 또는 등록 송장이 일치하지 않습니다.',
  dispatch_naver_check_failed: '네이버 송장 등록 상태 조회에 실패했습니다.',
  dispatch_naver_source_required: '네이버 상품주문과 출고 상자를 연결한 최신 송장 작업이 필요합니다.',
  dispatch_naver_tracking_required: '출고 상자에 적용할 송장을 확인해야 합니다.',
  dispatch_naver_nonrepresentative: '이 상자의 송장은 네이버에 등록한 대표 송장과 구분됩니다.',
  dispatch_naver_source_changed: '송장 작업이 확인 전에 변경되었습니다.',
  dispatch_naver_box_blocked: '취소 또는 보류 상태인 상자입니다.',
  dispatch_schedule_stopped: '서버 종료 중이어서 자동 확인을 시작하지 못했습니다.',
  intake_unverified: '일부 수집 주문의 상태 또는 상품명 정리를 확인하지 못했습니다.',
  naver_order_list_failed: '네이버 주문 목록 조회를 끝내지 못했습니다.',
  naver_order_list_invalid_response: '네이버 주문 목록 조회 응답을 확인할 수 없습니다.',
  naver_place_confirmation_incomplete: '수집 주문의 네이버 발주확인이 일부 완료되지 않았습니다.',
  naver_place_address_unverified: '네이버 발주확인 뒤 일부 주문의 배송지를 확인해야 합니다.',
  incomplete_operation: '업무 일부가 저장된 뒤 후속 처리가 실패했습니다.',
  audit_write_failed: '업무 기록을 저장하지 못했습니다.',
  forbidden: '업무 요청 권한을 확인해야 합니다.',
  not_found: '작업 대상을 찾을 수 없습니다.',
  conflict: '현재 업무 상태에서 요청을 처리할 수 없습니다.',
  invalid_request: '입력 또는 작업 조건을 확인해야 합니다.',
  internal_error: '서버에서 작업을 처리하지 못했습니다.',
};

function reviewDetails(revision) {
  const before = JSON.parse(revision.before_json), after = JSON.parse(revision.after_json);
  const details = { revisionId: revision.id };
  const changedFields = ['recipient', 'phone', 'baseAddress', 'detailedAddress', 'postalCode', 'memo']
    .filter(key => before.shipping?.[key] !== after.shipping?.[key]);
  if (before.financial?.paymentAmount !== after.financial?.paymentAmount) changedFields.push('paymentAmount');
  for (const key of ['cleanedName', 'skuBarcode', 'manualSkuBarcode', 'sourceQuantity', 'dispatchHeld', 'manuallyCanceled', 'isDeleted']) {
    if (before[key] === after[key]) continue;
    changedFields.push(key);
    if (typeof before[key] === 'boolean' && typeof after[key] === 'boolean') details[key] = { before: before[key], after: after[key] };
  }
  if (changedFields.length) details.changedFields = changedFields;
  return details;
}

const intakeIdentity = 'o.provider AS provider, o.store AS store, o.product_order_id AS productOrderId, o.order_id AS orderId, o.id AS orderItemId';
const auditOrderKey = order => JSON.stringify([order.provider, order.store, order.productOrderId]);

function dispatchOrderTargets(db, boxIds) {
  return db.prepare('SELECT DISTINCT ' + intakeIdentity + ' FROM order_intake_items o'
    + ' JOIN order_dispatch_items i ON i.order_item_id = o.id'
    + ' WHERE i.dispatch_box_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(boxIds));
}

function observedOrders(scope) {
  return [...list(scope.collectionAudit?.orders), ...list(scope.naverLookup?.orders)];
}

function orderTargets(db, request, data, action, scope) {
  const { body, query } = request;
  const { params } = request.workAudit;
  const intakeIds = new Set(list(scope.orderItemIds));
  const packingBoxes = new Set();
  if (params.id && action.startsWith('order.')) intakeIds.add(numberId(params.id));
  if (action === 'order.search') for (const order of list(data?.orders)) intakeIds.add(order.id);
  if (action === 'packing.update' || action === 'dispatch.register') {
    for (const box of list(body?.boxes)) for (const item of list(box?.items)) intakeIds.add(numberId(item?.orderItemId));
    for (const id of list(body?.orderItemIds)) intakeIds.add(numberId(id));
    for (const id of [...list(body?.boxIds), ...list(body?.removeBoxIds)]) packingBoxes.add(numberId(id));
  }
  if (action === 'packing.delivery.edit') packingBoxes.add(numberId(params.id));
  const targets = [];
  if (intakeIds.size || packingBoxes.size) targets.push(...db.prepare(
    'SELECT ' + intakeIdentity + ' FROM order_intake_items o WHERE o.id IN (SELECT value FROM json_each(?))'
    + ' OR o.id IN (SELECT order_item_id FROM order_packing_items WHERE box_id IN (SELECT value FROM json_each(?)))',
  ).all(JSON.stringify([...intakeIds]), JSON.stringify([...packingBoxes])));
  if (scope.dispatchBoxIds?.length) targets.push(...dispatchOrderTargets(db, scope.dispatchBoxIds));
  for (const { provider, store, productOrderId, orderId, orderItemId } of observedOrders(scope)) {
    if (provider === 'naver' && identity(store) && identity(productOrderId)) {
      targets.push({ provider, store, productOrderId, orderId: identity(orderId), orderItemId: numberId(orderItemId) });
    }
  }

  const invoiceOrders = new Set(list(scope.productOrderIds));
  if (action === 'invoice.order.lookup') {
    for (const match of list(data?.matches)) if (identity(match.productOrderId)) invoiceOrders.add(match.productOrderId);
  }
  const runIds = scope.runIds ?? data?.runIds ?? [data?.run?.id ?? (action.startsWith('invoice.') ? numberId(params.id) : null)];
  const explicitInvoiceOrder = scope.productOrderIds || action === 'invoice.order.lookup';
  const invoiceSelect = 'SELECT r.mall AS provider, r.store, i.product_order_id AS productOrderId, i.order_id AS orderId, NULL AS orderItemId'
    + ' FROM invoice_items i JOIN invoice_runs r ON r.id = i.run_id';
  if (invoiceOrders.size || runIds.some(Boolean) && !explicitInvoiceOrder) {
    targets.push(...db.prepare(invoiceSelect
      + ' WHERE (? = 1 OR i.run_id IN (SELECT value FROM json_each(?)))'
      + ' AND (? = 1 OR i.product_order_id IN (SELECT value FROM json_each(?)))',
    ).all(action === 'invoice.order.lookup' ? 1 : 0, JSON.stringify(runIds), explicitInvoiceOrder ? 0 : 1, JSON.stringify([...invoiceOrders])));
  }
  const day = dateOnly(body?.date ?? query.date);
  if (day && (action === 'dispatch.cancellation.check' || action === 'dispatch.logen.download')) {
    const utc = new Date(day + 'T00:00:00+09:00').getTime();
    const selection = action === 'dispatch.logen.download' ? query.registeredAt : undefined;
    const registeredAt = typeof selection === 'string' ? selection : selection === undefined ? null : '';
    if (Number.isFinite(utc)) targets.push(...db.prepare(
      'SELECT DISTINCT ' + intakeIdentity + ' FROM order_intake_items o'
      + ' JOIN order_dispatch_items i ON i.order_item_id = o.id JOIN order_dispatch_boxes b ON b.id = i.dispatch_box_id'
      + " WHERE ((b.registered_at >= ? AND b.registered_at < ?) OR b.id IN (SELECT value FROM json_each(?)))"
      + " AND (? = 0 OR o.provider = 'naver')"
      + ' AND (? IS NULL OR b.registered_at = ?)'
      + ' AND (? = 0 OR b.id IN (SELECT value FROM json_each(?)))',
    ).all(new Date(utc).toISOString(), new Date(utc + 86400000).toISOString(), JSON.stringify(scope.carryoverBoxIds || []),
      action === 'dispatch.cancellation.check' ? 1 : 0, registeredAt, registeredAt,
      scope.dispatchBoxIds ? 1 : 0, JSON.stringify(scope.dispatchBoxIds || [])));
  }
  return targets;
}

function summarize(request, status, data, scope, action) {
  const details = { ...scope.details };
  if (scope.collectionAudit) details.collectionEvidence = scope.collectionAudit;
  if (scope.boardAudit) details.board = scope.boardAudit;
  if (scope.naverLookup) details.naverLookup = scope.naverLookup;
  let outcome = 'success', reason, reasonCode;
  const counts = data?.collection || data?.check || data?.summary;
  for (const key of ['added', 'updated', 'unchanged', 'unverified', 'registeredCount', 'registeredQuantity',
    'queriedCount', 'matchedCount', 'missingCount', 'unverifiedCount', 'releasedBoxCount', 'succeeded', 'failed', 'skipped',
    'naverBoxCount', 'readyCount', 'holdCount', 'canceledCount']) {
    const value = counts?.[key] ?? data?.[key];
    if (Number.isSafeInteger(value) && value >= 0) details[key] = value;
  }
  const confirmation = action === 'order.collect.naver' ? data?.confirmation : null;
  if (action.startsWith('order.collect.') && data?.autoPacking) {
    const { automatic, suggested, failed } = data.autoPacking;
    details.autoPacking = { automatic, suggested, failed: Boolean(failed) };
  }
  if (confirmation) {
    details.confirmation = {};
    for (const key of ['requestedCount', 'confirmedCount', 'failedCount', 'skippedCount',
      'addressChangedCount', 'addressUpdatedCount', 'addressPendingCount']) {
      const value = confirmation[key];
      if (Number.isSafeInteger(value) && value >= 0) details.confirmation[key] = value;
    }
  }
  const date = dateOnly(data?.date ?? scope.collectionAudit?.date ?? scope.boardAudit?.date
    ?? request.body?.date ?? request.query.date ?? request.body?.workDate ?? request.query.workDate);
  if (date) details.date = date;
  const { params } = request.workAudit;
  const batchId = data?.batch?.id ?? (action.startsWith('batch.') ? numberId(params.id) : null);
  if (batchId) details.batchId = batchId;
  const runId = data?.run?.id ?? (action.startsWith('invoice.') ? numberId(params.id) : null);
  if (runId) details.runId = runId;
  const fileId = data?.file?.id ?? numberId(params.fileId);
  if (fileId) details.fileId = fileId;
  if (scope.dispatchBoxIds) details.boxIds = scope.dispatchBoxIds;
  const targetReasons = new Map();
  if (status >= 400) {
    outcome = scope.committed ? 'partial' : 'failed';
    const safeMessage = knownMessages.get(data?.error);
    const code = data?.code ?? request.workAudit.errorCode ?? scope.naverLookup?.reasonCode ?? scope.collectionAudit?.reasonCode;
    const safeCode = Object.hasOwn(reasons, code) ? code : null;
    reasonCode = safeCode || safeMessage || (scope.committed ? 'incomplete_operation' : status === 403 ? 'forbidden' : status === 404 ? 'not_found'
      : status === 409 ? 'conflict' : status >= 500 ? 'internal_error' : 'invalid_request');
    reason = safeMessage === reasonCode ? data.error : reasons[reasonCode];
  } else if (data?.skipped?.length && action.startsWith('invoice.file.')) {
    outcome = data.included?.length ? 'partial' : 'unchanged';
    reasonCode = 'invoice_export_skipped';
    for (const row of data.skipped) {
      if (['superseded', 'excluded', 'registration_conflict', 'hold', 'blocked', 'registered', 'registration_unchecked', 'not_found'].includes(row.code)) {
        targetReasons.set(row.productOrderId, row.code);
      }
    }
  } else if (['invoice.match', 'invoice.rematch'].includes(action)) {
    const review = new Map(list(data?.issues).filter(issue => issue.blocking || issue.reviewRequired && !issue.resolved)
      .map(issue => [issue.key, identity(issue.kind)]));
    for (const item of list(data?.items)) {
      const issue = list(item.issues).map(key => review.get(key)).find(Boolean);
      if (issue) targetReasons.set(item.productOrderId, issue);
      else if (data.run?.targetSource === 'collected_orders' && ['conflict', 'unchecked'].includes(item.registrationState)) {
        targetReasons.set(item.productOrderId, item.registrationState === 'conflict' ? 'registration_conflict' : 'registration_unchecked');
      }
    }
    if (targetReasons.size) {
      outcome = 'partial';
      reasonCode = 'invoice_review_required';
      details.reviewOrderCount = targetReasons.size;
    } else if (scope.unchanged) outcome = 'unchanged';
  } else if (details.confirmation?.failedCount || details.confirmation?.addressPendingCount) {
    outcome = 'partial';
    reasonCode = details.confirmation.failedCount ? 'naver_place_confirmation_incomplete' : 'naver_place_address_unverified';
    for (const id of list(confirmation.addressPendingProductOrderIds)) {
      if (identity(id)) targetReasons.set(id, 'naver_place_address_unverified');
    }
    for (const failure of list(confirmation.failures)) {
      if (identity(failure.productOrderId)) targetReasons.set(failure.productOrderId, identity(failure.code) || reasonCode);
    }
  } else if (data?.namingError || counts?.unverified && data?.collection) {
    outcome = 'partial';
    reasonCode = 'intake_unverified';
  } else if (data?.errors?.length || data?.check?.missingCount || data?.check?.unverifiedCount) {
    outcome = data?.summary?.failed && !data.summary.succeeded && !data?.results?.some(result => result.main === 'succeeded'
      || result.outside === 'succeeded') ? 'failed' : 'partial';
    reasonCode = 'status_check_incomplete';
  } else if (scope.unchanged || data?.changed === 0 || data?.collection && !data.collection.added && !data.collection.updated
    && !details.confirmation?.confirmedCount) {
    outcome = 'unchanged';
  }
  return { outcome, reasonCode, reason: reason || reasons[reasonCode], details, targetReasons };
}

export function createWorkAudit(db, options) {
  const addEvent = db.prepare('INSERT INTO work_audit (occurred_at, request_id, trace_id, source, actor_provider, actor_id, staff_id,'
    + ' action, outcome, http_status, reason_code, reason, details_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const addOrder = db.prepare('INSERT OR IGNORE INTO work_audit_orders'
    + ' (event_id, provider, store, product_order_id, order_id, order_item_id, reason_code) VALUES (?,?,?,?,?,?,?)');
  const latestReview = db.prepare('SELECT id, before_json, after_json FROM order_intake_reviews WHERE item_id = ? ORDER BY id DESC LIMIT 1');
  function persist(event, status, { outcome, reasonCode, reason, details }, targets, reasonForOrder) {
    const { lastInsertRowid } = addEvent.run(event.occurredAt, event.requestId, event.traceId ?? null, event.source,
      event.actorProvider ?? null, event.actorId ?? null, event.staffId ?? null, event.action, outcome, status, reasonCode ?? null,
      reason ?? null, JSON.stringify(details));
    for (const order of targets) {
      if (!order.productOrderId) continue;
      addOrder.run(lastInsertRowid, order.provider, order.store || '', order.productOrderId, order.orderId ?? null,
        order.orderItemId ?? null, reasonForOrder(order) ?? null);
    }
  }

  function record(request, status, data) {
    const event = request.workAudit;
    const { scope, action } = event;
    const summary = summarize(request, status, data, scope, action);
    const evidenceReasons = new Map(observedOrders(scope).flatMap(order => {
      const code = identity(order.confirmationReasonCode || order.problemCode || order.reasonCode);
      return code ? [[auditOrderKey(order), code]] : [];
    }));
    const targets = orderTargets(db, request, data, action, scope);
    persist(event, status, summary, targets,
      order => evidenceReasons.get(auditOrderKey(order)) || summary.targetReasons.get(order.productOrderId));
  }

  function scheduledNaverCheck({ date, boxId, startedAt, result, error, skipped = false }, reference) {
    const action = 'dispatch.completion.naver_auto_check';
    const event = { requestId: randomUUID(), traceId: 'naver-schedule:' + date, source: 'system', action, occurredAt: startedAt };
    const skippedCheck = skipped || error?.status === 409;
    const registrationStatus = result?.status ?? (skippedCheck ? 'skipped' : 'failed');
    const httpStatus = result ? 200 : skippedCheck ? 409 : Number.isInteger(error?.status) ? error.status : 500;
    const outcome = result?.status === 'complete' ? 'success' : result?.status === 'conflict' ? 'partial'
      : skippedCheck || result?.status === 'pending' ? 'unchanged' : 'failed';
    const reasonCode = skipped ? 'dispatch_schedule_stopped' : result?.status === 'conflict' ? 'registration_conflict'
      : Object.hasOwn(reasons, error?.code) ? error.code
        : !result ? skippedCheck ? 'conflict' : 'dispatch_naver_check_failed' : null;
    const details = { date, boxIds: [boxId], registrationStatus, completed: Boolean(result?.completed),
      checkedAt: new Date().toISOString(), ...reference };
    try {
      transaction(db, () => persist(event, httpStatus, { outcome, reasonCode, reason: reasons[reasonCode], details },
        dispatchOrderTargets(db, [boxId]), () => reasonCode));
    } catch {
      console.error('system0 work_audit 저장 실패', event.requestId, action, httpStatus);
    }
  }

  function scheduledInvoiceUnpackedExpiry({ boxId, runId, setAt, expiresAt, clearedAt }) {
    const event = { requestId: randomUUID(), source: 'system', action: 'invoice.unpacked.auto_clear', occurredAt: clearedAt };
    persist(event, 200, { outcome: 'success',
      details: { runId, boxIds: [boxId], unpacked: false, setAt, expiresAt, clearedAt, clearSource: 'auto' },
    }, dispatchOrderTargets(db, [boxId]), () => null);
  }

  function start(action, { preview = false, when = () => true } = {}) {
    return (request, response, next) => {
      if (!when(request)) return next();
      const event = request.workAudit = { requestId: randomUUID(), occurredAt: new Date().toISOString(),
        source: 'web', action, params: request.params, scope: {} };
      const isPreview = () => preview && request.body?.validateOnly === true;
      const json = response.json.bind(response);
      response.json = data => {
        event.json = data;
        return !isPreview() && response.statusCode >= 400 && data && typeof data.error === 'string'
          ? json({ ...data, requestId: event.requestId }) : json(data);
      };
      const send = response.send.bind(response);
      response.send = body => {
        // Validation endpoints promise no database writes, including on a stale preview.
        if (isPreview()) return send(body);
        response.set('X-Request-Id', event.requestId);
        if (!event.recorded) {
          try {
            transaction(db, () => record(request, response.statusCode, event.json));
            event.recorded = true;
          } catch {
            // Keep the request ID usable even if SQLite is unavailable.
            console.error('system0 work_audit 저장 실패', event.requestId, event.action, response.statusCode);
          }
        }
        return send(body);
      };
      Object.assign(event, actorContext(request, options.discordConfig, options.resolveWebActor, options.resolveStaffId));
      if (event.refused) return response.status(403).json({ error: '디스코드 업무 요청 권한을 확인해 주세요.' });
      next();
    };
  }

  function scope(request, fields) {
    Object.assign(request.workAudit.scope, fields);
  }

  function write(request, operation, { status = 200 } = {}) {
    const event = request.workAudit;
    const result = transaction(db, () => {
      const itemId = event.action.startsWith('order.') ? numberId(request.params.id) : null;
      const revisionBefore = itemId ? latestReview.get(itemId)?.id : null;
      const data = operation();
      try {
        if (itemId) {
          const revision = latestReview.get(itemId);
          if (revision?.id === revisionBefore) scope(request, { unchanged: true });
          else if (revision) scope(request, { details: reviewDetails(revision) });
        }
        record(request, status, data);
      } catch (error) {
        throw Object.assign(new Error('업무 기록을 저장하지 못했습니다.', { cause: error }), { status: 500, code: 'audit_write_failed' });
      }
      return data;
    });
    event.recorded = true;
    return result;
  }

  function legacyActor(request) {
    const { actorProvider, actorId, staffId } = request.workAudit;
    const actor = staffId ? 'staff:' + staffId : actorId ? actorProvider + ':' + actorId : '';
    return actor.length <= 120 ? actor : '';
  }

  return { start, scope, write, legacyActor, scheduledNaverCheck, scheduledInvoiceUnpackedExpiry };
}

function auditEvents(db, rows) {
  const orderRows = db.prepare('SELECT provider, store, product_order_id AS productOrderId, order_id AS orderId, order_item_id AS orderItemId,'
    + ' reason_code AS reasonCode FROM work_audit_orders WHERE event_id = ? ORDER BY provider, store, product_order_id');
  return rows.map(row => ({
    occurredAt: row.occurred_at, requestId: row.request_id, traceId: row.trace_id, source: row.source, actorProvider: row.actor_provider,
    actorId: row.actor_id, staffId: row.staff_id, action: row.action, outcome: row.outcome, httpStatus: row.http_status,
    reasonCode: row.reason_code, reason: row.reason, details: JSON.parse(row.details_json),
    targets: orderRows.all(row.id),
  }));
}

export function listWorkAuditByOrder(db, orderNumber, { provider = '', store = '' } = {}) {
  const rows = db.prepare('SELECT DISTINCT a.* FROM work_audit a JOIN work_audit_orders o ON o.event_id = a.id'
    + ' WHERE (o.product_order_id = ? OR o.order_id = ?) AND (? = \'\' OR o.provider = ?) AND (? = \'\' OR o.store = ?)'
    + ' ORDER BY a.occurred_at, a.id').all(String(orderNumber), String(orderNumber), provider, provider, store, store);
  return auditEvents(db, rows);
}

export function listWorkAuditByRequest(db, requestId) {
  return auditEvents(db, db.prepare('SELECT * FROM work_audit WHERE request_id = ? OR trace_id = ? ORDER BY occurred_at, id')
    .all(requestId, requestId));
}

export function listWorkAuditByDate(db, date, { action = '', source = '' } = {}) {
  if (!dateOnly(date)) throw new Error('조회 날짜는 YYYY-MM-DD 형식으로 지정해 주세요.');
  const from = Date.parse(date + 'T00:00:00+09:00');
  return auditEvents(db, db.prepare(`SELECT * FROM work_audit WHERE occurred_at >= ? AND occurred_at < ?
    AND (? = '' OR action = ?) AND (? = '' OR source = ?) ORDER BY occurred_at, id`)
    .all(new Date(from).toISOString(), new Date(from + 86400000).toISOString(), action, action, source, source));
}
