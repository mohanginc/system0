import { verifyChannelApproval } from '../discord-channel-approval.mjs';
import { auxiliaryBoxes, confirmAuxiliary, verifyAuxiliary } from './auxiliary.mjs';
import { dispatchCompletionActions, getDispatchCompletion } from '../dispatch-completion.mjs';
import { confirmCoupangDispatchAddress, dispatchBoxTracking } from '../invoices.mjs';
import { problem, visibleAccounts, publicAccount } from './accounts.mjs';
import { collectChannelOrders } from './collection.mjs';
import { channelUnits, digest, includesCarryover, kstDate, openInvoiceRuns, registrationUnits, unique, unitVersion } from './units.mjs';
import { dispatch, groupView, preview, reconcile, requestKey, submission, selection } from './dispatch.mjs';
import { registrationFile, storedRegistrationFile } from './registration-files.mjs';
import { observe } from './check.mjs';

function actor(req) {
  const event = req.workAudit;
  return JSON.stringify([req.user?.id ?? event?.staffId ?? null, event?.actorProvider || 'web', event?.actorId || null,
    req.discordScope?.guildId || null, req.discordScope?.channelId || null, req.discordScope?.userId || null]);
}

async function locked(checking, runId, fn) {
  const ids = Array.isArray(runId) ? runId : [runId];
  if (ids.some(id => checking.has(id))) throw problem('같은 송장 작업의 조회 또는 등록이 진행 중입니다.', 409);
  for (const id of ids) checking.add(id);
  try { return await fn(); }
  finally { for (const id of ids) checking.delete(id); }
}

const sourceRuns = (id, units) => unique([id, ...units.map(u => u.originRunId ?? id)]);

async function collect(db, accounts, req, audit, { client, model }) {
  const { accountIds, lookbackDays = 7, confirm = false, requestId } = req.body || {};
  requestKey(requestId);
  if (!Array.isArray(accountIds) || !accountIds.length || unique(accountIds).length !== accountIds.length ||
    !Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 31 || typeof confirm !== 'boolean')
    throw problem('판매처와 최근 1~31일 수집 기간을 확인해 주세요.');
  const selected = accountIds.map(id => accounts.find(a => a.id === id));
  if (selected.some(a => !a || confirm && !a.canConfirm)) throw problem('판매처의 주문 수집·발주 권한을 확인해 주세요.', 403);
  const owner = actor(req), fingerprint = digest([accountIds, lookbackDays, confirm]);
  const prior = db.prepare('SELECT * FROM channel_jobs WHERE request_id=?').get(requestId);
  if (prior) {
    if (prior.actor !== owner || prior.fingerprint !== fingerprint || !prior.result_json) throw problem('이미 사용한 수집 요청입니다.', 409);
    return JSON.parse(prior.result_json);
  }
  const started = Date.now(), to = kstDate(started), from = kstDate(started - (lookbackDays - 1) * 86400000);
  db.prepare('INSERT INTO channel_jobs VALUES(?,?,?,?,NULL)').run(requestId, owner, fingerprint, new Date(started).toISOString());
  const results = [], touched = new Set();
  for (const account of selected) {
    const base = { accountId: account.id, label: account.label };
    try {
      const counts = await collectChannelOrders(db, { account, from, to, workDate: to, confirm, requestId, client, model,
        actorActive: () => req.channelActorActive?.() === true,
        onCollected(ids) { for (const id of ids) touched.add(id); },
        onCollectionAudit: collectionAudit => audit.scope(req, { collectionAudit }) });
      results.push({ ...base, ...counts });
    } catch {
      results.push({ ...base, collected: 0, newCount: 0, updatedCount: 0, confirmed: 0, failed: 1, held: 0,
        error: '판매처 수집이 완료되지 않았습니다. 저장된 주문과 연결 설정을 확인해 주세요.' });
    }
  }
  audit.scope(req, { orderItemIds: [...touched], committed: true });
  const output = { results };
  db.prepare('UPDATE channel_jobs SET result_json=? WHERE request_id=?').run(JSON.stringify(output), requestId);
  return output;
}

export function installChannelRoutes({ app, db, accounts, work, runIntake, audit, invoiceChecking, discordConfig, intakeOptions, sendInvoiceFile }) {
  const allowed = req => visibleAccounts(accounts, req);
  app.get('/api/sales-channels', (req, res) => res.set('Cache-Control','no-store').json({
    accounts: allowed(req).map(publicAccount), integratedNaver: accounts.some(a => a.provider === 'naver'),
  }));
  const handle = fn => async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    try {
      const scope = allowed(req);
      if (!scope.length) throw problem('사용할 수 있는 판매처가 없습니다.', 403);
      await fn(req, res, scope);
    } catch (err) {
      if ([400,403,404,409].includes(err.status)) res.status(err.status).json({ error: err.message });
      else next(err);
    }
  };
  work('post', '/api/order-intake/collections', 'order.collect.channels', handle((req,res,scope) =>
    runIntake(() => collect(db, scope, req, audit, intakeOptions))(req,res)));
  app.get('/api/channel-auxiliary', handle((req,res,scope) => res.json(auxiliaryBoxes(db, scope, req.query.date))));
  work('post', '/api/channel-auxiliary/:boxId', 'dispatch.auxiliary.confirm', handle(async (req,res,scope) => {
    const id = Number(req.params.boxId);
    audit.scope(req, { dispatchBoxIds: [id] });
    const verified = await verifyAuxiliary(db, scope, id, req.body, invoiceChecking);
    res.json(audit.write(req, () => confirmAuxiliary(db, scope, actor(req), id, req.body, invoiceChecking, verified)));
  }));
  const run = req => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) throw problem('송장 작업 번호를 확인해 주세요.');
    return id;
  };
  app.get('/api/invoice-groups', handle((req,res,scope) => {
    const open = openInvoiceRuns(db, scope);
    res.json({ runId: open.keys().next().value ?? null, boxCount: [...open.values()].reduce((n, set) => n + set.size, 0) });
  }));
  app.get('/api/invoice-groups/:id', handle((req,res,scope) =>
    res.json(groupView(db, run(req), scope, req.query.includeCarryover === 'true'))));
  work('post', '/api/invoice-groups/:id/registration-file', 'invoice.channel.file', handle(async (req,res,scope) => {
    const id = run(req);
    const { accountId, version, unitIds } = req.body || {};
    const account = scope.find(a => a.id === accountId);
    if (!account) throw problem('엑셀을 받을 판매처 권한을 확인해 주세요.', 403);
    const units = registrationUnits(db, id, scope, includesCarryover(version));
    const file = await locked(invoiceChecking, sourceRuns(id, units), () => {
      if (version !== unitVersion(units)) throw problem('주문이나 송장 상태가 변경됐습니다. 새로고침 후 다시 선택해 주세요.', 409);
      const selected = selection(units, unitIds, u => u.excelEligible && u.accountId === accountId);
      audit.scope(req, { runIds: sourceRuns(id, selected), orderItemIds: selected.map(u => u.itemId), dispatchBoxIds: unique(selected.flatMap(u => u.boxIds)) });
      return audit.write(req, () => registrationFile(db, id, account, selected));
    });
    sendInvoiceFile(req, res, id, file);
  }));
  work('get', '/api/invoice-groups/:id/registration-files/:fileId', 'invoice.channel.download', handle((req,res,scope) => {
    const id = run(req);
    const file = storedRegistrationFile(db, id, scope, Number(req.params.fileId));
    audit.scope(req, { runIds: [id], productOrderIds: file.registrationRows.map(row => row.productOrderId) });
    sendInvoiceFile(req, res, id, file);
  }));
  const action = (name, fn) => work('post', '/api/invoice-groups/:id/' + name, 'invoice.channel.' + name,
    handle(async (req,res,scope) => {
      const id = run(req);
      const version = name === 'dispatch' && typeof req.body?.approvalId === 'string'
        ? db.prepare('SELECT version FROM channel_approvals WHERE id=? AND run_id=?').get(req.body.approvalId, id)?.version : req.body?.version;
      const include = name === 'check' ? req.body?.includeCarryover === true : includesCarryover(version);
      const units = registrationUnits(db, id, scope, include);
      const runIds = sourceRuns(id, units);
      const data = await locked(invoiceChecking, runIds, async () => {
        audit.scope(req, { runIds, orderItemIds: units.map(u => u.itemId), dispatchBoxIds: unique(units.flatMap(u => u.boxIds)) });
        return fn(req, id, scope, units, include);
      });
      res.json(data);
    }));
  action('check', async (req,id,scope,units,include) => {
    for (const [origin, rows] of Map.groupBy(units, u => u.originRunId ?? id)) {
      await observe(db, origin, scope, rows, actor(req));
    }
    const view = groupView(db, id, scope, include);
    if (include) view.priorChecked = units.filter(u => u.carriedOver).length;
    return view;
  });
  action('dispatch-preview', (req,id,scope) => preview(db, id, scope, actor(req), req.body || {}));
  action('dispatch', (req,id,scope) => {
    const body = req.body || {};
    if ((req.discordScope || req.workAudit.source === 'discord') && (!req.discordScope ||
      !verifyChannelApproval(discordConfig, req.discordScope, body.discordButton, id, body.approvalId)))
      throw problem('디스코드에서 직접 발송 승인을 확인해 주세요.', 403);
    return dispatch(db, id, scope, actor(req), body, req.channelActorActive);
  });
  app.get('/api/dispatch-submissions/:id', handle((req,res,scope) => res.json(submission(db, req.params.id, scope))));
  work('post','/api/dispatch-submissions/:id/reconcile','invoice.channel.reconcile',handle(async (req,res,scope) => {
    const id = req.params.id, job = db.prepare('SELECT run_id FROM channel_submissions WHERE id=?').get(id);
    if (!job) throw problem('전송 작업을 찾을 수 없습니다.', 404);
    const runIds = sourceRuns(job.run_id, db.prepare("SELECT unit_json FROM channel_attempts WHERE submission_id=? AND state='pending'")
      .all(id).map(row => JSON.parse(row.unit_json)));
    audit.scope(req, { runIds });
    res.json(await locked(invoiceChecking, runIds, () => reconcile(db, job.run_id, scope, actor(req), id)));
  }));
}

function latestRun(db, boxId) {
  return db.prepare(`SELECT MAX(r.id) AS id FROM invoice_runs r JOIN json_each(r.scope_json,'$.dispatchBoxIds') j
    WHERE j.value=?`).get(boxId).id;
}

export async function checkChannelBox(db, req, accounts, checking, scope) {
  const { boxIds, completed } = req.body || {};
  if (!Array.isArray(boxIds) || !boxIds.length || completed !== true) return;
  const ids = db.prepare(`SELECT DISTINCT d.dispatch_box_id AS id,o.store,o.source_method FROM active_dispatch_items d
    JOIN order_intake_items o ON o.id=d.order_item_id WHERE o.provider='coupang' AND d.shipment_type<>'exchange'
    AND d.dispatch_box_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(boxIds))
    .filter(r => r.source_method === 'api' || accounts.some(a => a.provider === 'coupang' && a.store === r.store));
  if (ids.some(r => r.source_method === 'api' && !accounts.some(a => a.provider === 'coupang' && a.store === r.store))) {
    throw problem('쿠팡 API 연결을 확인한 뒤 등록 상태를 조회해 주세요.', 409);
  }
  if (!ids.length) return;
  if (boxIds.length !== 1 || boxIds[0] !== ids[0].id) throw problem('쿠팡은 상자별로 등록을 확인해 주세요.', 409);
  const id = boxIds[0], run = latestRun(db, id), visible = visibleAccounts(accounts, req);
  if (!run) throw problem('송장을 먼저 연결해 주세요.', 409);
  scope({ dispatchBoxIds: boxIds, runIds: [run] });
  return locked(checking, run, async () => {
    if (!visible.some(a => a.provider === 'coupang' && a.store === ids[0].store)) throw problem('쿠팡 조회 권한을 확인해 주세요.', 403);
    if (req.body.addressReviewKey) {
      confirmCoupangDispatchAddress(db, id, req.body.addressReviewKey);
      scope({ committed: true, details: { addressReviewConfirmed: true } });
    }
    const all = channelUnits(db, run, visible);
    const keys = new Set(all.filter(u => u.boxIds.includes(id)).map(u => u.groupKey));
    if (!keys.size) throw problem('쿠팡 계정과 연결 권한을 확인해 주세요.', 409);
    const before = getDispatchCompletion(db, boxIds).get(id);
    await observe(db, run, visible, all.filter(u => keys.has(u.groupKey)), actor(req));
    const box = getDispatchCompletion(db, boxIds).get(id);
    if (!box?.completedAt) throw problem((req.body.addressReviewKey ? '배송지 확인을 저장했습니다. ' : '') +
      '쿠팡 등록을 확인하지 못했습니다. 송장 처리에서 조회 결과를 확인해 주세요.', 409);
    const tracking = dispatchBoxTracking(db, boxIds).get(id);
    return { boxIds, changedBoxIds: before.completedAt ? [] : boxIds, boxes: [{ ...box, ...dispatchCompletionActions(box, tracking) }] };
  });
}

export async function nightlyChannelChecks(db, accounts, checking) {
  const enabled = accounts.filter(a => a.nightly && a.provider === 'coupang');
  if (!enabled.length) return;
  const rows = db.prepare(`SELECT DISTINCT d.dispatch_box_id id FROM active_dispatch_items d
    LEFT JOIN order_dispatch_completions c ON c.dispatch_box_id=d.dispatch_box_id
    WHERE d.provider='coupang' AND c.completed_at IS NULL`).all();
  const pending = new Set(rows.map(row => row.id));
  for (const id of unique(rows.map(r => latestRun(db,r.id)).filter(Boolean))) {
    if (checking.has(id)) continue;
    await locked(checking, id, async () => {
      const targets = channelUnits(db, id, enabled).filter(u =>
        u.trackingNumber && !u.blocked && u.boxIds.some(boxId => pending.has(boxId)));
      await observe(db, id, enabled, targets, 'system:23:55');
    });
  }
}
