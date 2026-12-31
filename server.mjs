import express from 'express';
import { configuredAccounts, channelAccounts, visibleAccounts } from './lib/channels/accounts.mjs';
import { installChannelRoutes, checkChannelBox, nightlyChannelChecks } from './lib/channels/routes.mjs';
import { recheckChannelPacking } from './lib/channels/collection.mjs';
import { dispatchSelectionIds } from './lib/order-packing.mjs';
import multer from 'multer';
import OpenAI from 'openai';
import { existsSync, realpathSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDatabaseKey } from './lib/database-key.mjs';
import { openDatabase, batchDetail, listBatches, deleteBatch, deleteRows } from './lib/database.mjs';
import { importFiles, exportDownload } from './lib/excel.mjs';
import { normalizeBatch, reviseRows } from './lib/naming.mjs';
import { promptRequestContext, scheduledPromptContext, prunePromptLogs, promptLogView } from './lib/llm-prompt-log.mjs';
import { listLlmPurposes, llmUsage } from './lib/llm.mjs';
import { shippingBoard, shippingDates, shippingDayRange, listDispatchBoxes, dispatchCarryoverBoxIds,
  setShippingReadyStock, setShippingAdditionalProduction } from './lib/shipping.mjs';
import { checkDispatchCancellations } from './lib/dispatch-cancellations.mjs';
import { createCancellationMonitor } from './lib/dispatch-cancellation-monitor.mjs';
import { kstDate } from './lib/channels/units.mjs';
import { checkLogenDispatch, dispatchCompletionActions, getDispatchCompletion, pendingDispatchBoxIds, setDispatchCompletion } from './lib/dispatch-completion.mjs';
import { createLogenTracking } from './lib/logen-tracking.mjs';
import { logenExport } from './lib/logen-export.mjs';
import { createNaverClient } from './lib/naver.mjs';
import { refreshOrderChannelStatus } from './lib/order-channel-status.mjs';
import { orderStatusHistory } from './lib/order-status-history.mjs';
import { createNaverDispatchSchedule } from './lib/naver-dispatch-schedule.mjs';
import { refreshPackingModel } from './lib/packing-learning.mjs';
import { previewShippingBoard } from './lib/shipping-preview.mjs';
import { salesSettlement, coupangCommissionRate, setCoupangCommissionRate } from './lib/settlement.mjs';
import { productCatalog, addProduct, linkProductName, productCostHistory, addProductCost, setProductShippingFee } from './lib/products.mjs';
import { getOrderIntake, getOrderManagement, orderManagementDateRange, collectOrderIntake, normalizeOrderIntake, reviseOrderIntake, reviseOrderDelivery, refreshNaverDelivery,
  reviseManualCancellation, deleteIntakeOrder, importCoupangOrders, importNaverOrderFile, createManualOrder, reviseManualOrder } from './lib/order-intake.mjs';
import { getOrderPacking, reviseOrderPacking, reviseBoxDelivery, checkDispatchSelectionAddresses, confirmDispatchSelectionAddress,
  registerOrderDispatch, revertOrderDispatch } from './lib/order-packing.mjs';
import { createOrderExchange, getOrderExchange, listOrderExchanges, reviseExchangeRecovery, recordExchangeMovement,
  settleExchangeMovement, exchangeSettlement } from './lib/order-exchanges.mjs';
import { attachExchangeTracking } from './lib/exchange-tracking.mjs';
import { CARRIERS, unlockNaverFiles, classifyInvoiceFiles, prepareInvoiceFile, importInvoiceFiles, reviewInvoiceImportAddresses, savedInvoiceInputs, listInvoiceRuns, listInvoiceDrafts, reviseInvoiceItems,
  exportInvoices, downloadInvoices, invoiceFileRows, recordInvoiceDownload, latestInvoice, refreshInvoiceStatus, refreshOutsideInvoiceStatus,
  invoiceView, invoiceSourceView, invoiceDateCheckScope, checkInvoiceDate, applyInvoiceTrackingReview, confirmInvoiceTracking, lookupInvoiceOrder,
  checkNaverDispatchBox, completePartialCancellation, confirmCoupangDispatchAddress, dispatchBoxTracking, findNaverDispatchRun,
  naverDispatchRecheckCandidateIds, pendingNaverAddressReviewBoxIds, linkManualDispatchTracking, resolveInvoiceAddressReview } from './lib/invoices.mjs';
import { createInvoiceExportFile, listInvoiceExportFiles, downloadInvoiceExportFile } from './lib/invoice-export-files.mjs';
import { expireInvoiceUnpacked, listInvoiceUnpackedBoxes, setInvoiceUnpacked } from './lib/invoice-unpacked.mjs';
import { readDiscordConfig, discordScopeAllowed, discordEnvPath } from './lib/discord-config.mjs';
import { initializeDiscordWorkflow, claimDiscordRequest, finishDiscordRequest, discordContext, interpretDiscordRequest } from './lib/discord-workflow.mjs';
import { initializeDiscordConversations, loadDiscordConversation, saveDiscordConversation, pruneDiscordConversations } from './lib/discord-conversations.mjs';
import { discordAgentStep } from './lib/discord-invoice-agent.mjs';
import { createWorkAudit, validDiscordConnection } from './lib/work-audit.mjs';
import { installLogin } from './lib/auth.mjs';

const projectRoot = path.dirname(fileURLToPath(import.meta.url));
const envFile = process.env.SYSTEM0_ENV_FILE || path.join(projectRoot, '.env');
if (existsSync(envFile)) loadEnvFile(envFile);
const discordEnvFile = discordEnvPath();
if (existsSync(discordEnvFile)) loadEnvFile(discordEnvFile);

export function defaultDatabasePath() {
  const directory = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'system0')
    : path.join(os.homedir(), '.local', 'share', 'system0');
  return path.join(directory, 'system0.sqlite');
}

export async function createConfiguredApp(options = {}) {
  const databasePath = options.databasePath || process.env.DATABASE_PATH;
  const databaseKey = await readDatabaseKey(databasePath);
  try {
    return createApp({ channelAccounts: configuredAccounts(), ...options, databasePath, databaseKey });
  } finally { databaseKey?.fill(0); }
}

export function createApp({ databaseKey, databasePath = process.env.DATABASE_PATH || defaultDatabasePath(),
  model = process.env.OPENAI_MODEL || 'gpt-6.1-sol', client, dispatchAddressClient, naver = createNaverClient(),
  apiKey = process.env.OPENAI_API_KEY, publicOrigin = process.env.SYSTEM0_PUBLIC_ORIGIN || '', discordConfig = readDiscordConfig(),
  channelAccounts: configured = [],
  resolveWebActor, resolveStaffId, adminSetupToken, isolatedTest = false, logen = createLogenTracking(isolatedTest ? {} : process.env) } = {}) {
  const accounts = channelAccounts(configured);
  let publicHost = '';
  if (publicOrigin) {
    let url;
    try { url = new URL(publicOrigin); } catch { /* 아래에서 잘못된 설정을 거부합니다. */ }
    if (!url || url.protocol !== 'https:' || url.origin !== publicOrigin) {
      throw new Error('SYSTEM0_PUBLIC_ORIGIN은 경로·끝 슬래시가 없는 HTTPS 주소여야 합니다. 예: https://system0.babestellar.com');
    }
    publicHost = url.host;
  }
  if (isolatedTest && [defaultDatabasePath(), process.env.DATABASE_PATH].filter(Boolean)
    .some(file => file !== ':memory:' && path.resolve(file) === path.resolve(databasePath))) {
    throw new Error('업무 테스트는 기본 DB와 분리해 실행해야 합니다.');
  }
  const db = openDatabase(databasePath, databaseKey);
  const manualLogen = logen.testOnly === true;
  const publicRoot = path.join(projectRoot, 'public');
  if (discordConfig) {
    initializeDiscordWorkflow(db);
    initializeDiscordConversations(db);
  }
  const ai = client === undefined ? (apiKey ? new OpenAI({ apiKey, timeout: 120000, maxRetries: 0 }) : null) : client;
  // The approved address-only payload goes directly to OpenAI, independent of proxy settings.
  const dispatchAddressAi = dispatchAddressClient === undefined
    ? (client === undefined && apiKey
      ? new OpenAI({ apiKey, baseURL: 'https://api.openai.com/v1', timeout: 8000, maxRetries: 0 }) : null)
    : dispatchAddressClient;
  const running = new Set();
  let previewRunning = false;
  let intakeRunning = false;
  const invoiceChecking = new Set();
  let scheduleStopped = false;
  const app = express();
  app.disable('x-powered-by');
  app.locals.db = db;
  if (discordConfig) app.locals.pruneDiscordConversations = () => pruneDiscordConversations(db);
  app.use((request, response, next) => {
    const host = request.get('host') || '';
    const localHost = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
    if (!localHost && (!publicHost || host !== publicHost)) return response.status(403).json({ error: publicHost ? '허용된 주소로 접속해 주세요.' : '로컬 주소로 접속해 주세요.' });
    const origin = request.get('origin');
    const expectedOrigin = localHost ? `http://${host}` : publicOrigin;
    const invalidOrigin = origin ? origin !== expectedOrigin : !localHost;
    if (!['GET', 'HEAD'].includes(request.method) && (invalidOrigin || request.get('sec-fetch-site') === 'cross-site')) {
      return response.status(403).json({ error: '외부 페이지에서 이 작업을 요청할 수 없습니다.' });
    }
    response.set('X-Content-Type-Options', 'nosniff');
    next();
  });
  const identity = isolatedTest ? { resolveWebActor, resolveStaffId }
    : installLogin(app, db, { databasePath, adminSetupToken, publicOrigin, discordConfig, publicRoot });
  if (isolatedTest) app.get('/api/auth/me', (_req, res) => res.json({ user: null }));
  app.use(promptRequestContext);
  const audit = createWorkAudit(db, { discordConfig, ...identity });
  app.use('/api/discord', (request, response, next) => {
    if (!discordConfig) return response.status(404).json({ error: '지원하지 않는 API입니다.' });
    if (!validDiscordConnection(discordConfig, request)) {
      return response.status(403).json({ error: '디스코드 내부 연결 권한을 확인해 주세요.' });
    }
    response.set('Cache-Control', 'no-store'); next();
  });
  const jsonBody = express.json({ limit: '2mb' });
  app.use('/api/discord', jsonBody);
  app.use('/api/discord', (request, response, next) => {
    const scope = request.method === 'GET' ? request.query : request.body || {};
    if (!discordScopeAllowed(discordConfig, scope) || (request.discordScope &&
        Object.keys(request.discordScope).some(key => scope[key] !== request.discordScope[key]))) {
      return response.status(403).json({ error: '이 서버·채널 또는 직원에게는 사용 권한이 없습니다.' });
    }
    next();
  });
  app.post('/api/discord/requests', (request, response) => {
    const result = claimDiscordRequest(db, request.body);
    response.status(result.created ? 201 : 200).json({ request: result.request });
  });
  app.patch('/api/discord/requests/:requestId', (request, response) => response.json({ request: finishDiscordRequest(db, request.params.requestId, request.body) }));
  app.get('/api/discord/context', (request, response) => response.json(discordContext(db, request.query)));
  app.post('/api/discord/conversation/load', (request, response) => response.json(loadDiscordConversation(db, request.body)));
  app.post('/api/discord/conversation/save', (request, response) => response.json(saveDiscordConversation(db, request.body)));
  app.post('/api/discord/interpret', async (request, response) => response.json(await interpretDiscordRequest(db, request.body, ai, model)));
  app.post('/api/discord/agent-step', async (request, response) =>
    response.json(await discordAgentStep(db, request.body, ai, model, request.discordOrdersOnly)));
  const work = (method, route, action, ...handlers) => {
    const options = typeof handlers[0] === 'function' ? {} : handlers.shift();
    app[method](route, audit.start(action, options), ...(method === 'get' ? [] : [jsonBody]), ...handlers);
  };
  const invoiceTargets = request => productOrderIds => audit.scope(request, { productOrderIds });
  const auditedInvoiceFile = (request, generate) => audit.write(request, () => {
    const output = generate();
    const rows = invoiceFileRows(output);
    invoiceTargets(request)(rows.map(row => row.productOrderId));
    return { ...output, registrationRows: rows };
  });
  const sendInvoiceFile = (request, response, id, output) => {
    const rows = output.registrationRows;
    if (rows?.length && request.method !== 'HEAD') response.once('finish', () => {
      if (response.statusCode !== 200) return;
      try { recordInvoiceDownload(db, id, rows); }
      catch { console.error('등록용 엑셀 다운로드 시각 저장 실패', id); }
    });
    response.attachment(output.filename).type(output.contentType).send(output.buffer);
  };
  const excelFileFilter = (_request, file, done) => {
      // Multipart filenames are transmitted as UTF-8 bytes by browsers.
      if ([...file.originalname].every(character => character.codePointAt(0) <= 255)) {
        const decoded = Buffer.from(file.originalname, 'latin1').toString('utf8');
        if (!decoded.includes('\ufffd')) file.originalname = decoded;
      }
      if (!/\.xlsx?$/i.test(file.originalname)) return done(new Error('.xls 또는 .xlsx 파일만 올릴 수 있습니다.'));
      done(null, true);
    };
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 100, fields: 0 },
    fileFilter: excelFileFilter });
  const coupangUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 1, fieldSize: 40 },
    fileFilter: excelFileFilter }).single('file');
  const naverOrderUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 2, fieldSize: 1020 },
    fileFilter: excelFileFilter }).single('file');
  const exchangeTrackingUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 0 },
    fileFilter: excelFileFilter }).single('file');
  const invoiceUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 100, fields: 3 },
    fileFilter: excelFileFilter }).fields([{ name: 'naverFiles', maxCount: 50 }, { name: 'courierFiles', maxCount: 50 }, { name: 'files', maxCount: 50 }]);
  const orderStatusRequest = handler => async (request, response) => {
    try { await handler(request, response); }
    catch (error) {
      if (![400, 404, 409, 502].includes(error.status)) throw error;
      if (request.workAudit) request.workAudit.errorCode = error.code;
      response.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
  };
  const idFrom = request => {
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('작업 번호를 확인해 주세요.');
    return id;
  };
  const ensureBatch = (request, response, mutating = false) => {
    const id = idFrom(request);
    if (!db.prepare('SELECT id FROM batches WHERE id = ? AND is_deleted = 0').get(id)) {
      response.status(404).json({ error: '작업을 찾을 수 없습니다.' });
      return null;
    }
    if (mutating && running.has(id)) {
      response.status(409).json({ error: 'AI 정리 중입니다. 완료 후 수정하거나 다시 실행해 주세요.' });
      return null;
    }
    return id;
  };

  app.get('/api/status', (_request, response) => response.json({ app: 'system0',
    ...(publicOrigin ? {} : { instance: realpathSync(projectRoot) }), apiKeyConfigured: Boolean(ai), model }));
  app.use('/api/products', (_request, response, next) => { response.set('Cache-Control', 'no-store'); next(); });
  app.get('/api/products', (_request, response) => response.json(productCatalog(db)));
  work('post', '/api/products', 'product.create', (request, response) =>
    response.status(201).json(audit.write(request, () => addProduct(db, request.body || {}), { status: 201 })));
  work('post', '/api/products/aliases', 'product.alias.link', (request, response) =>
    response.json(audit.write(request, () => linkProductName(db, request.body || {}))));
  app.get('/api/products/:barcode/costs', (request, response) => response.json(productCostHistory(db, request.params.barcode)));
  work('post', '/api/products/:barcode/costs', 'product.cost.add', (request, response) =>
    response.status(201).json(audit.write(request, () => addProductCost(db, request.params.barcode, request.body || {}), { status: 201 })));
  work('put', '/api/products/:barcode/shipping-fee', 'product.shipping_fee.update', (request, response) => {
    const { barcode } = request.params, input = request.body || {};
    try {
      response.json(audit.write(request, () => {
        const result = setProductShippingFee(db, barcode, input);
        audit.scope(request, { unchanged: !result.changed, details: { barcode, previousShippingFeeKrw: input.expected,
          shippingFeeKrw: result.product.shippingFeeKrw } });
        return result;
      }));
    } catch (error) {
      if (error.status !== 409) throw error;
      response.status(409).json({ error: error.message });
    }
  });
  app.use('/api/invoices', (_request, response, next) => { response.set('Cache-Control', 'no-store'); next(); });
  app.get('/api/invoices/meta', (_request, response) => response.json({ carriers: CARRIERS }));
  app.get('/api/invoices/drafts', (request, response) => response.json({ drafts: listInvoiceDrafts(db, request.query.date, {
    includeHistory: request.query.includeHistory === 'true',
  }) }));
  app.get('/api/invoices/latest', (request, response) => {
    response.json({ invoice: latestInvoice(db, request.query.date) });
  });
  app.get('/api/invoices/orders', (request, response) => {
    let batchIds;
    try { batchIds = JSON.parse(request.query.batchIds); }
    catch { throw new Error('조회할 확인한 주문 작업을 선택해 주세요.'); }
    response.json(invoiceSourceView(db, batchIds));
  });
  work('get', '/api/invoices/lookup', 'invoice.order.lookup', (request, response) => {
    response.json({ matches: lookupInvoiceOrder(db, request.query.productOrderId) });
  });
  // 기존 일괄 조회는 계정별로 대상을 나누지 않으므로 일부 계정만 볼 수 있는 직원은 통합 조회를 사용한다.
  function allowNaverBatch(request, response, next) {
    const visible = visibleAccounts(accounts, request);
    if (accounts.some(a => a.provider === 'naver' && !visible.some(v => v.id === a.id))) {
      return response.status(403).json({ error: '네이버 계정 조회 권한을 확인해 주세요. 허용된 판매처는 송장 처리에서 개별 조회할 수 있습니다.' });
    }
    next();
  }
  work('post', '/api/invoices/check-date', 'invoice.registration.check_date', allowNaverBatch, async (request, response) => {
    if (!request.body || Object.keys(request.body).some(key => key !== 'date')) throw new Error('등록 상태를 확인할 날짜만 지정해 주세요.');
    const date = request.body.date, scope = invoiceDateCheckScope(db, date), { runIds } = scope;
    const dispatchBoxIds = scope.targets.map(target => target.boxId);
    audit.scope(request, { runIds: scope.primaryRunIds, dispatchBoxIds });
    if (!runIds.length && !dispatchBoxIds.length) throw new Error('이 날짜와 연결된 송장 처리 내역이 없습니다.');
    if (runIds.some(id => invoiceChecking.has(id))) return response.status(409).json({ error: '관련 송장 등록 상태를 확인 중입니다. 완료 후 다시 실행해 주세요.' });
    for (const id of runIds) invoiceChecking.add(id);
    try {
      const result = await checkInvoiceDate(db, date, naver, scope);
      audit.scope(request, { details: { runIds, boxSummary: result.boxSummary } });
      response.json(result);
    }
    finally { for (const id of runIds) invoiceChecking.delete(id); }
  });
  app.get('/api/invoices', (request, response) => response.json({ runs: listInvoiceRuns(db, request.query.date, {
    cardsOnly: request.query.view === 'cards',
  }) }));
  work('post', '/api/invoices/import', 'invoice.match', invoiceUpload, async (request, response) => {
    if (invoiceChecking.size) return response.status(409).json({ error: '송장 등록 상태를 확인 중입니다. 완료 후 파일을 올려 주세요.' });
    const carrier = CARRIERS.find(value => value.code === request.body?.deliveryCompanyCode);
    if (!carrier) throw new Error('택배사를 선택해 주세요.');
    let naverFiles = request.files?.naverFiles || [], courierFiles = request.files?.courierFiles || [];
    const genericFiles = request.files?.files || [];
    if (genericFiles.length && (naverFiles.length || courierFiles.length)) throw new Error('자동 구분 파일과 종류별 파일은 함께 첨부할 수 없습니다.');
    if ([...naverFiles, ...courierFiles, ...genericFiles].reduce((sum, file) => sum + file.size, 0) > 50 * 1024 * 1024) {
      throw new Error('한 번에 업로드하는 파일의 합계는 50MB까지 가능합니다.');
    }
    let batchIds;
    if (request.body?.batchIds !== undefined) {
      try { batchIds = JSON.parse(request.body.batchIds); }
      catch { throw new Error('송장을 연결할 확인한 주문 작업을 선택해 주세요.'); }
    }
    const sourceDate = request.body?.sourceDate;
    if (sourceDate === undefined && batchIds === undefined) throw new Error('송장 처리 날짜를 선택해 주세요.');
    if (genericFiles.length) ({ naverFiles, courierFiles } = await classifyInvoiceFiles(genericFiles, request.body?.naverPassword));
    const preparedNaverFiles = genericFiles.length ? naverFiles : await unlockNaverFiles(naverFiles, request.body?.naverPassword);
    if (invoiceChecking.size) return response.status(409).json({ error: '송장 등록 상태를 확인 중입니다. 완료 후 파일을 올려 주세요.' });
    const inputs = { naverFiles: preparedNaverFiles, courierFiles, carrier, batchIds, sourceDate };
    await reviewInvoiceImportAddresses(db, inputs, ai, model);
    if (invoiceChecking.size) return response.status(409).json({ error: '송장 등록 상태를 확인 중입니다. 완료 후 파일을 올려 주세요.' });
    const detail = importInvoiceFiles(db, { ...inputs, runningBatchIds: [...running] });
    audit.scope(request, { committed: true, runIds: [detail.run.id], details: { runId: detail.run.id } });
    response.status(201).json(invoiceView(db, detail.run.id));
  });
  const ensureInvoice = (request, response, mutating = false) => {
    const id = Number(request.params.id);
    if (!/^[1-9]\d*$/.test(request.params.id) || !Number.isSafeInteger(id)) throw new Error('송장 처리 번호를 확인해 주세요.');
    if (!db.prepare('SELECT id FROM invoice_runs WHERE id = ?').get(id)) {
      response.status(404).json({ error: '송장 처리 내역을 찾을 수 없습니다.' }); return null;
    }
    if (mutating && invoiceChecking.has(id)) {
      response.status(409).json({ error: '등록 상태를 확인 중입니다. 완료 후 다시 실행해 주세요.' }); return null;
    }
    return id;
  };
  app.get('/api/invoices/:id', (request, response) => {
    const id = ensureInvoice(request, response);
    if (id) response.json(invoiceView(db, id));
  });
  work('post', '/api/invoices/:id/address-reviews', 'invoice.address.review', orderStatusRequest((request, response) => {
    const id = ensureInvoice(request, response, true);
    if (!id) return;
    const decision = ['confirm', 'hold'].includes(request.body?.decision) ? request.body.decision : null;
    audit.scope(request, { productOrderIds: [], details: { decision } });
    const result = audit.write(request, () => {
      const result = resolveInvoiceAddressReview(db, id, request.body,
        ({ boxId, provider }) => audit.scope(request, { dispatchBoxIds: [boxId], details: { decision, provider } }));
      audit.scope(request, { unchanged: !result.changed });
      return result.view;
    });
    response.set('Cache-Control', 'no-store').json(result);
  }));
  app.get('/api/invoices/:id/unpacked-boxes', (request, response) => {
    const id = ensureInvoice(request, response);
    if (id) response.json({ boxes: listInvoiceUnpackedBoxes(db, id) });
  });
  work('put', '/api/invoices/:id/unpacked-boxes', 'invoice.unpacked.update', (request, response) => {
    const id = ensureInvoice(request, response, true);
    if (!id) return;
    audit.scope(request, { productOrderIds: [] });
    try {
      const now = new Date();
      expireInvoiceUnpacked(db, audit.scheduledInvoiceUnpackedExpiry, now.toISOString());
      const result = audit.write(request, () => {
        const { box, changed, transition } = setInvoiceUnpacked(db, id, request.body ?? {}, now);
        audit.scope(request, { unchanged: !changed, dispatchBoxIds: [box.boxId],
          details: { unpacked: box.unpacked, ...transition } });
        return { box };
      });
      response.json(result);
    } catch (error) {
      if (error.status !== 409) throw error;
      response.status(409).json({ error: error.message });
    }
  });
  work('post', '/api/invoices/:id/rematch', 'invoice.rematch', async (request, response) => {
    const id = ensureInvoice(request, response, true);
    if (!id) return;
    const options = request.body ?? {};
    if (typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(key => key !== 'naverPassword')) {
      throw new Error('저장된 작업 번호와 네이버 파일 암호만 지정해 주세요.');
    }
    const busy = () => response.status(409).json({ error: '송장 등록 상태를 확인 중입니다. 완료 후 다시 매칭해 주세요.' });
    if (invoiceChecking.size) return busy();
    try {
      const inputs = await savedInvoiceInputs(db, id, options.naverPassword);
      if (invoiceChecking.size) return busy();
      await reviewInvoiceImportAddresses(db, inputs, ai, model);
      if (invoiceChecking.size) return busy();
      const before = db.prepare('SELECT MAX(id) AS id FROM invoice_runs').get().id;
      const detail = importInvoiceFiles(db, { ...inputs, runningBatchIds: [...running] });
      audit.scope(request, { committed: detail.run.id > before, unchanged: detail.run.id <= before,
        runIds: [detail.run.id], details: { previousRunId: id, runId: detail.run.id } });
      if (detail.run.id <= before && detail.run.targetSource !== 'collected_orders') return response.json(invoiceView(db, detail.run.id));
      response.status(201).json(invoiceView(db, detail.run.id));
    } catch (error) {
      if (['invoice_source_password_required', 'invoice_source_password_invalid', 'invoice_rematch_unavailable', 'invoice_rematch_superseded'].includes(error.code)) {
        return response.status(error.status || 400).json({ error: error.message, code: error.code });
      }
      throw error;
    }
  });
  work('patch', '/api/invoices/:id/items', 'invoice.review.save', { preview: true }, (request, response) => {
    const id = ensureInvoice(request, response, true);
    if (!id) return;
    try {
      const save = () => {
        const result = reviseInvoiceItems(db, id, request.body, invoiceTargets(request));
        return request.body?.validateOnly ? result : invoiceView(db, id);
      };
      response.json(request.body?.validateOnly ? save() : audit.write(request, save));
    }
    catch (error) {
      if (error.code === 'stale_invoice_version') response.status(409).json({ error: error.message, code: error.code });
      else throw error;
    }
  });
  work('post', '/api/invoices/:id/tracking', 'invoice.tracking.select', { preview: true }, (request, response) => {
    const id = ensureInvoice(request, response, true);
    if (!id) return;
    try {
      const save = () => applyInvoiceTrackingReview(db, id, { ...request.body, actor: audit.legacyActor(request) }, invoiceTargets(request));
      response.json(request.body?.validateOnly ? save() : audit.write(request, save));
    }
    catch (error) {
      if (error.status === 409) response.status(409).json({ error: error.message, code: error.code });
      else throw error;
    }
  });
  work('post', '/api/invoices/:id/confirm-tracking', 'invoice.tracking.confirm', { preview: true }, (request, response) => {
    const resolutions = request.body?.resolutions;
    invoiceTargets(request)(Array.isArray(resolutions) ? resolutions.map(value => value?.productOrderId).filter(value => typeof value === 'string') : []);
    const id = ensureInvoice(request, response, true);
    if (!id) return;
    try {
      const save = () => confirmInvoiceTracking(db, id, { ...request.body, actor: audit.legacyActor(request) });
      response.json(request.body?.validateOnly ? save() : audit.write(request, save));
    }
    catch (error) {
      if (error.status === 409) response.status(409).json({ error: error.message, code: error.code });
      else throw error;
    }
  });
  app.get('/api/invoices/:id/additional-files', (request, response) => {
    const id = ensureInvoice(request, response);
    if (id) response.json({ files: listInvoiceExportFiles(db, id) });
  });
  work('post', '/api/invoices/:id/additional-files', 'invoice.file.create_selected', { preview: true }, (request, response) => {
    if (Array.isArray(request.body?.productOrderIds)) invoiceTargets(request)(request.body.productOrderIds.filter(value => typeof value === 'string'));
    const id = ensureInvoice(request, response, true);
    if (!id) return;
    try {
      const create = () => createInvoiceExportFile(db, id, request.body);
      response.json(request.body?.validateOnly ? create() : audit.write(request, create));
    }
    catch (error) {
      if (error.status === 409) response.status(409).json({ error: error.message, code: error.code });
      else throw error;
    }
  });
  work('get', '/api/invoices/:id/additional-files/:fileId', 'invoice.file.download_selected', (request, response) => {
    const id = ensureInvoice(request, response);
    if (!id) return;
    try {
      const fileId = Number(request.params.fileId);
      const file = db.prepare('SELECT mode, product_order_ids_json FROM invoice_export_files WHERE run_id = ? AND id = ?').get(id, fileId);
      invoiceTargets(request)(file ? JSON.parse(file.product_order_ids_json) : []);
      const output = downloadInvoiceExportFile(db, id, fileId);
      if (file.mode === 'pending') output.registrationRows = invoiceFileRows(output);
      sendInvoiceFile(request, response, id, output);
    } catch (error) {
      if (error.status === 404) response.status(404).json({ error: error.message, code: error.code });
      else throw error;
    }
  });
  work('post', '/api/invoices/:id/file', 'invoice.file.prepare', (request, response) => {
    const id = ensureInvoice(request, response, true);
    if (!id) return;
    if (!request.body || Object.keys(request.body).some(key => !['mode', 'expectedVersion'].includes(key))) throw new Error('파일 생성 방식과 현재 검토 버전만 전달해 주세요.');
    try {
      const output = auditedInvoiceFile(request, () => prepareInvoiceFile(db, id, request.body));
      sendInvoiceFile(request, response, id, output);
    } catch (error) {
      if (error.status === 409 || error.code === 'saved_file_missing') response.status(409).json({ error: error.message, code: error.code });
      else throw error;
    }
  });
  work('get', '/api/invoices/:id/export', 'invoice.file.create', (request, response) => {
    const id = ensureInvoice(request, response, true);
    if (!id) return;
    const output = auditedInvoiceFile(request, () => request.query.expectedVersion === undefined ? exportInvoices(db, id)
      : prepareInvoiceFile(db, id, { mode: 'export', expectedVersion: request.query.expectedVersion }));
    sendInvoiceFile(request, response, id, output);
  });
  work('get', '/api/invoices/:id/download', 'invoice.file.download', (request, response) => {
    const id = ensureInvoice(request, response, true);
    if (!id) return;
    if (request.query.rebuild !== undefined && request.query.rebuild !== '1') throw new Error('현재 매칭으로 다시 만들기 선택을 확인해 주세요.');
    try {
      const rebuild = request.query.rebuild === '1';
      const output = auditedInvoiceFile(request, () => rebuild && request.query.expectedVersion !== undefined
        ? prepareInvoiceFile(db, id, { mode: 'rebuild', expectedVersion: request.query.expectedVersion }) : downloadInvoices(db, id, { rebuild }));
      sendInvoiceFile(request, response, id, output);
    } catch (error) {
      if (error.status === 409 || error.code === 'saved_file_missing') response.status(409).json({ error: error.message, code: error.code });
      else throw error;
    }
  });
  work('post', '/api/invoices/:id/check', 'invoice.registration.check', allowNaverBatch, async (request, response) => {
    const id = ensureInvoice(request, response, true);
    if (!id) return;
    const includeCarryover = request.body?.includeCarryover;
    if (includeCarryover !== undefined && typeof includeCarryover !== 'boolean') {
      return response.status(400).json({ error: '이월 주문의 등록 상태도 확인할지 지정해 주세요.' });
    }
    const sourceDate = includeCarryover
      ? db.prepare("SELECT json_extract(scope_json, '$.sourceDate') AS date FROM invoice_runs WHERE id = ?").get(id)?.date : null;
    const scope = sourceDate ? invoiceDateCheckScope(db, sourceDate, { primaryRunIds: [id] }) : null;
    const runIds = scope?.runIds ?? [id];
    if (runIds.some(runId => invoiceChecking.has(runId))) {
      return response.status(409).json({ error: '관련 송장 등록 상태를 확인 중입니다. 완료 후 다시 실행해 주세요.' });
    }
    for (const runId of runIds) invoiceChecking.add(runId);
    let registrationCheck;
    try {
      if (scope) {
        audit.scope(request, { dispatchBoxIds: scope.targets.map(target => target.boxId) });
        registrationCheck = await checkInvoiceDate(db, sourceDate, naver, scope);
        const current = registrationCheck.results.find(run => run.runId === id);
        const details = { runIds, boxSummary: registrationCheck.boxSummary };
        audit.scope(request, { details, committed: current?.main === 'succeeded' || current?.outside === 'succeeded'
          || registrationCheck.boxSummary.complete > 0 });
        if (current?.main === 'failed') throw new Error(current.errors.find(error => error.kind === 'main').error);
        return response.json({ ...invoiceView(db, id), registrationCheck });
      }
      let mainError;
      try {
        await refreshInvoiceStatus(db, id, naver, { allowPartial: true });
        audit.scope(request, { committed: true });
      } catch (error) { mainError = error; }
      await refreshOutsideInvoiceStatus(db, id, naver);
      if (mainError) throw mainError;
      response.json(invoiceView(db, id));
    }
    catch (error) {
      request.workAudit.errorCode = 'status_check_incomplete';
      response.status(400).json({ error: error.message, invoiceId: id,
        view: { ...invoiceView(db, id), ...(registrationCheck ? { registrationCheck } : {}) } });
    }
    finally { for (const runId of runIds) invoiceChecking.delete(runId); }
  });
  app.use('/api/shipping', (_request, response, next) => { response.set('Cache-Control', 'no-store'); next(); });
  const cancellationChecks = new Set();
  const cancellationMonitor = createCancellationMonitor(db, { accounts, naver });
  app.get('/api/shipping/cancellation-status', (request, response) =>
    response.json(cancellationMonitor.status(visibleAccounts(accounts, request))));
  const onBoardAudit = request => boardAudit => audit.scope(request, {
    boardAudit, dispatchBoxIds: boardAudit.boxes.map(box => box.id),
  });
  work('get', '/api/shipping/board', 'shipping.board.view', (request, response) => {
    const channelAccounts = visibleAccounts(accounts, request);
    const board = shippingBoard(db, request.query.date, request.query.batchId, request.query.registeredAt,
      { onAudit: onBoardAudit(request), manualLogen, channelAccounts });
    if (board.date === kstDate() && !board.selectedBatchId && !board.selectedRegisteredAt) {
      const status = cancellationMonitor.status(channelAccounts);
      if (status.alerts.length || status.failedChannels.length) board.cancellationWarnings = status;
    }
    response.json(board);
  });
  work('put', '/api/shipping/ready-stock', 'shipping.ready_stock.update', (request, response) => {
    response.json(audit.write(request, () => {
      const { changed, ...result } = setShippingReadyStock(db, request.body || {});
      const { date, groupKey, readyStock } = result;
      audit.scope(request, { unchanged: !changed, details: { date, groupKey, readyStock } });
      return result;
    }));
  });
  work('put', '/api/shipping/additional-production', 'shipping.additional_production.update', (request, response) => {
    response.json(audit.write(request, () => {
      const { changed, ...result } = setShippingAdditionalProduction(db, request.body || {});
      const { date, groupKey, additionalProduction } = result;
      audit.scope(request, { unchanged: !changed, details: { date, groupKey, additionalProduction } });
      return result;
    }));
  });
  app.get('/api/shipping/dates', (request, response) => response.json(shippingDates(db, request.query.month)));
  const confirmationPendingBoxes = (from, to) => {
    // 완료 추적 도입 전 쿠팡 상자도 직원이 확인할 수 있도록 대기 목록에서만 조회한다.
    const pending = pendingDispatchBoxIds(db, from, to, { includeLegacyCoupang: true });
    const candidates = [...pending, ...naverDispatchRecheckCandidateIds(db, from, to)];
    const tracking = dispatchBoxTracking(db, candidates);
    const states = getDispatchCompletion(db, candidates);
    return candidates.filter(id => {
      const label = tracking.get(id);
      if (label?.registrationRecheck) return true;
      const actions = dispatchCompletionActions(states.get(id), label);
      return actions.canComplete || actions.canConfirmAddress || actions.canCheckNaver;
    });
  };
  async function checkDispatchRegistration(boxId, reference) {
    const runId = findNaverDispatchRun(db, boxId);
    reference.runId = runId;
    if (invoiceChecking.has(runId)) throw Object.assign(new Error('관련 송장 등록 상태를 확인 중입니다. 완료 후 다시 실행해 주세요.'), { status: 409, code: 'work_in_progress' });
    invoiceChecking.add(runId);
    try {
      return await checkNaverDispatchBox(db, boxId, naver, runId, { onCheckStarted: id => { reference.invoiceCheckId = id; } });
    }
    finally { invoiceChecking.delete(runId); }
  }
  app.locals.runNaverDispatchSchedule = createNaverDispatchSchedule(db, {
    canRun: () => !scheduleStopped && !invoiceChecking.size,
    async runPending(date) {
      const candidateIds = [...new Set([
        ...pendingDispatchBoxIds(db), ...naverDispatchRecheckCandidateIds(db), ...pendingNaverAddressReviewBoxIds(db),
      ])];
      const candidates = [...getDispatchCompletion(db, candidateIds).values()]
        .filter(box => box.naverOnly && (!box.blocked || box.canCheckReturn));
      const tracking = dispatchBoxTracking(db, candidates.map(box => box.id), { forNaverRegistration: true });
      const eligible = candidates.filter(box => dispatchCompletionActions(box, tracking.get(box.id)).canCheckNaver);
      const summary = { eligible: eligible.length, complete: 0, pending: 0, conflict: 0, skipped: 0, failed: 0 };
      for (const box of eligible) {
        const startedAt = new Date().toISOString(), reference = {};
        const event = { date, boxId: box.id, startedAt };
        if (scheduleStopped) {
          summary.skipped++;
          audit.scheduledNaverCheck({ ...event, skipped: true }, reference);
          continue;
        }
        try {
          const result = await checkDispatchRegistration(box.id, reference);
          summary[result.status]++;
          audit.scheduledNaverCheck({ ...event, result }, reference);
        } catch (error) {
          summary[error.status === 409 ? 'skipped' : 'failed']++;
          audit.scheduledNaverCheck({ ...event, error }, reference);
        }
      }
      if (!scheduleStopped) await nightlyChannelChecks(db, accounts, invoiceChecking);
      return summary;
    },
  });
  app.locals.runInvoiceUnpackedExpiry = () => expireInvoiceUnpacked(db, audit.scheduledInvoiceUnpackedExpiry);
  let naverCheckTimer, naverCheck, cancellationCheck;
  function runScheduledNaverCheck() {
    // 30초 타이머를 공유한다. 외부 취소 조회는 monitor가 30분 간격으로만 실행한다.
    if (!scheduleStopped && !cancellationCheck) {
      cancellationCheck = cancellationMonitor.tick()
        .then(result => { if (result) console.log('출고 취소 경고 조회 ' + JSON.stringify(result)); })
        .catch(() => { console.error('출고 취소 경고를 조회하지 못했습니다.'); })
        .finally(() => { cancellationCheck = null; });
    }
    try { refreshPackingModel(db); }
    catch { console.error('포장 이력 야간 학습을 마치지 못했습니다.'); }
    try { app.locals.runInvoiceUnpackedExpiry(); }
    catch { console.error('송장 입력 미포장 상태를 자동 해제하지 못했습니다.'); }
    if (naverCheck) return;
    naverCheck = scheduledPromptContext('naver-dispatch-check', app.locals.runNaverDispatchSchedule)
      .then(result => { if (result) console.log('네이버 출고 자동 확인 ' + JSON.stringify(result)); })
      .catch(() => { console.error('네이버 출고 자동 확인을 마치지 못했습니다.'); })
      .finally(() => { naverCheck = null; });
  }
  app.locals.startNaverDispatchSchedule = () => {
    if (naverCheckTimer || scheduleStopped) return;
    naverCheckTimer = setInterval(runScheduledNaverCheck, 30_000).unref();
    runScheduledNaverCheck();
  };
  app.locals.stopNaverDispatchSchedule = () => {
    scheduleStopped = true;
    clearInterval(naverCheckTimer);
    return Promise.all([naverCheck, cancellationCheck]);
  };
  app.get('/api/dispatch-completion', (request, response) => {
    const { date, pending } = request.query;
    const selectedBoxIds = pending === '1' ? confirmationPendingBoxes(...(date ? shippingDayRange(date) : [])) : undefined;
    response.set('Cache-Control', 'no-store').json(listDispatchBoxes(db, date, { selectedBoxIds, manualLogen, channelAccounts: visibleAccounts(accounts, request) }));
  });
  work('patch', '/api/dispatch-completion', 'dispatch.completion.edit', async (request, response) => {
    try {
      const scope = targets => audit.scope(request, targets);
      const checked = await checkChannelBox(db, request, accounts, invoiceChecking, scope);
      if (checked) return response.set('Cache-Control', 'no-store').json(checked);
      const logenChecks = await checkLogenDispatch(db, request.body, { scope, logen, readTracking: ids => dispatchBoxTracking(db, ids) });
      const result = audit.write(request, () => {
        const saved = setDispatchCompletion(db, request.body, { scope, logenChecks, manualLogen,
          readTracking: (ids, addressReviewKey) => {
            if (addressReviewKey) confirmCoupangDispatchAddress(db, ids[0], addressReviewKey);
            return dispatchBoxTracking(db, ids);
          } });
        audit.scope(request, { unchanged: !saved.changedBoxIds.length, details: { completed: request.body.completed,
          changedBoxCount: saved.changedBoxIds.length, changedBoxIds: saved.changedBoxIds,
          ...(logenChecks.size ? { logenScans: Object.fromEntries([...logenChecks].map(([id, check]) => [id, check.detail])) } : {}),
          ...(request.body.addressReviewKey && saved.changedBoxIds.length ? { addressReviewConfirmed: true } : {}) } });
        return saved;
      });
      response.set('Cache-Control', 'no-store').json(result);
    } catch (error) {
      if ([400, 404, 409].includes(error.status)) response.status(error.status).json({ error: error.message });
      else throw error;
    }
  });
  work('post', '/api/dispatch-completion/:boxId/manual-tracking', 'dispatch.tracking.link_manual', orderStatusRequest((request, response) => {
    const boxId = Number(request.params.boxId);
    if (Number.isSafeInteger(boxId) && boxId > 0) audit.scope(request, { dispatchBoxIds: [boxId] });
    const result = audit.write(request, () => {
      const saved = linkManualDispatchTracking(db, boxId, request.body);
      audit.scope(request, { unchanged: !saved.changed, details: { boxId, carrierCode: saved.tracking.carrierCode } });
      return saved;
    });
    response.set('Cache-Control', 'no-store').json(result);
  }));
  work('post', '/api/dispatch-completion/:boxId/partial-cancellation', 'dispatch.completion.partial_cancel', orderStatusRequest((request, response) => {
    const boxId = Number(request.params.boxId);
    if (Number.isSafeInteger(boxId) && boxId > 0) audit.scope(request, { dispatchBoxIds: [boxId] });
    const result = audit.write(request, () => {
      const saved = completePartialCancellation(db, boxId, request.body, { source: request.workAudit.source, name: request.user?.name }, visibleAccounts(accounts, request));
      const { runId, completedAt, clearedUnpacked, canceledProductOrderIds, shippedProductOrderIds } = saved;
      audit.scope(request, { details: { runId, completedAt, clearedUnpacked, canceledProductOrderIds, shippedProductOrderIds } });
      return saved;
    });
    response.set('Cache-Control', 'no-store').json(result);
  }));
  work('post', '/api/dispatch-completion/:boxId/naver-check', 'dispatch.completion.naver_check', async (request, response) => {
    const boxId = Number(request.params.boxId);
    if (!Number.isSafeInteger(boxId) || boxId < 1) return response.status(400).json({ error: '출고 상자 번호를 확인해 주세요.' });
    const box = getDispatchCompletion(db, [boxId]).get(boxId);
    if (!box) return response.status(404).json({ error: '선택한 출고 상자를 찾을 수 없습니다.' });
    const details = {};
    audit.scope(request, { dispatchBoxIds: [boxId], details });
    if (!box.naverOnly) return response.status(409).json({ error: '네이버 단독 출고 상자를 선택해 주세요.' });
    const tracking = dispatchBoxTracking(db, [boxId], { forNaverRegistration: true }).get(boxId);
    if (box.completedAt && !tracking?.registrationRecheck) {
      Object.assign(details, { registrationStatus: 'complete', completed: true });
      audit.scope(request, { unchanged: true });
      return response.json({ boxId, status: 'complete', completed: true, reason: '이미 출고 완료된 상자입니다.' });
    }
    if (!dispatchCompletionActions(box, tracking).canCheckNaver) {
      return response.status(409).json({ error: box.canComplete ? '상자에 적용할 송장번호를 먼저 확인해 주세요.' : '취소되거나 보류된 출고 상자는 완료할 수 없습니다.' });
    }
    try {
      const result = await checkDispatchRegistration(boxId, details);
      Object.assign(details, { registrationStatus: result.status, completed: result.completed });
      audit.scope(request, { committed: true });
      response.json(result);
    } catch (error) {
      request.workAudit.errorCode = error.code || 'status_check_incomplete';
      response.status(error.status || 400).json({ error: error.message });
    }
  });
  work('post', '/api/shipping/cancellations/check', 'dispatch.cancellation.check', async (request, response) => {
    const { date } = request.body || {};
    const [from, to] = shippingDayRange(date);
    if (cancellationChecks.has(date)) return response.status(409).json({ error: '이 날짜의 네이버 취소 상태를 이미 확인하고 있습니다.' });
    cancellationChecks.add(date);
    try {
      const includeBoxIds = dispatchCarryoverBoxIds(db, date);
      audit.scope(request, { carryoverBoxIds: includeBoxIds });
      const check = await checkDispatchCancellations(db, from, to, naver, {
        includeBoxIds, onAudit: naverLookup => audit.scope(request, { naverLookup,
          committed: naverLookup.outcome === 'succeeded'
            && naverLookup.orders.some(order => order.appliedState && order.retentionCode !== 'newer_check'),
        }),
      });
      response.json({ check, board: shippingBoard(db, date, undefined, undefined, {
        onAudit: boardAudit => audit.scope(request, { boardAudit }), manualLogen, channelAccounts: visibleAccounts(accounts, request),
      }) });
    } finally {
      cancellationChecks.delete(date);
    }
  });
  work('get', '/api/shipping/logen-export', 'dispatch.logen.download', { when: request => request.query.format !== 'summary' }, (request, response) => {
    if (cancellationChecks.has(request.query.date)) {
      return response.status(409).json({ error: '네이버 취소 상태를 확인 중입니다. 확인 결과가 나온 뒤 로젠 엑셀을 받아 주세요.' });
    }
    try {
      const { date, format, registeredAt } = request.query;
      const output = logenExport(db, date, format, registeredAt);
      if (format === 'summary') return response.json(output);
      audit.scope(request, { dispatchBoxIds: output.boxIds, ...(registeredAt ? { details: { registeredAt } } : {}) });
      response.attachment(output.filename).type(output.contentType).send(output.buffer);
    } catch (error) {
      if (error.status === 404 || error.status === 409) return response.status(error.status).json({ error: error.message });
      throw error;
    }
  });
  app.post('/api/shipping/preview', async (_request, response) => {
    if (previewRunning) return response.status(409).json({ error: '신규 주문 조회·상품명 정리 중입니다. 완료 후 갱신해 주세요.' });
    previewRunning = true;
    try { response.json(await previewShippingBoard(db, naver, ai, model)); }
    catch (error) { response.status(400).json({ error: error.message }); }
    finally { previewRunning = false; }
  });
  app.use('/api/order-intake', (_request, response, next) => { response.set('Cache-Control', 'no-store'); next(); });
  work('get', '/api/order-intake', 'order.search', {
    when: ({ query }) => Boolean(query.workDate || query.startDate || query.endDate || query.keyword || query.recipient || query.orderNumber),
  }, (request, response) => {
    const { view, workDate, keyword, recipient, orderNumber, dispatch } = request.query;
    const keywordSearch = !workDate && typeof keyword === 'string' && keyword.trim() !== '';
    const range = view === 'management' ? orderManagementDateRange(request.query.startDate, request.query.endDate, keywordSearch) : {};
    const hasRange = Boolean(range.startDate || range.endDate);
    let dispatchBoxIds;
    if (hasRange && (dispatch === 'pending' || dispatch === '1')) {
      const [from] = shippingDayRange(range.startDate);
      const [, to] = shippingDayRange(range.endDate);
      dispatchBoxIds = dispatch === 'pending' ? confirmationPendingBoxes(from, to)
        : db.prepare('SELECT id FROM active_dispatch_boxes WHERE registered_at >= ? AND registered_at < ?')
          .all(from, to).map(box => box.id);
    } else if (view === 'management' && dispatch === 'pending') {
      dispatchBoxIds = confirmationPendingBoxes(...(workDate ? shippingDayRange(workDate) : []));
    } else if (view === 'management' && dispatch === '1') {
      dispatchBoxIds = listDispatchBoxes(db, workDate || undefined, { includeTracking: false }).boxes.map(box => box.id);
    }
    const dates = dispatchBoxIds === undefined ? { workDate, ...range } : {};
    const orders = view === 'management' ? getOrderManagement(db, { ...dates, keyword, recipient, orderNumber, dispatchBoxIds, manualLogen }) : getOrderIntake(db);
    response.json({ ...orders, packing: getOrderPacking(db).summary, running: intakeRunning });
  });
  app.get('/api/order-intake/orders/:id/status-history', orderStatusRequest((request, response) => {
    const id = Number(request.params.id);
    const boxId = request.query.boxId === undefined ? undefined : Number(request.query.boxId);
    response.json(orderStatusHistory(db, id, boxId));
  }));
  work('post', '/api/order-intake/orders/:id/channel-status/check', 'order.channel_status.check', orderStatusRequest(async (request, response) => {
    const id = Number(request.params.id);
    if (Number.isSafeInteger(id) && id > 0) audit.scope(request, { orderItemIds: [id] });
    const result = await refreshOrderChannelStatus(db, id, naver);
    audit.scope(request, { committed: true, details: { channelStatus: result.status.code } });
    response.json(result);
  }));
  const packingResponse = (packing = getOrderPacking(db)) => ({ ...packing, addressReviewEnabled: Boolean(dispatchAddressAi) });
  app.get('/api/order-intake/packing', (_request, response) => response.json(packingResponse()));
  work('patch', '/api/order-intake/packing', 'packing.update', (request, response) => {
    if (intakeRunning) return response.status(409).json({ error: '주문 수집·상품명 정리가 진행 중입니다.' });
    try { response.json(audit.write(request, () => reviseOrderPacking(db, request.body || {}, targets => audit.scope(request, targets)))); }
    catch (error) {
      if (error.status === 409) response.status(409).json({ error: error.message });
      else throw error;
    }
  });
  work('patch', '/api/order-intake/packing/boxes/:id/delivery', 'packing.delivery.edit', (request, response) => {
    if (intakeRunning) return response.status(409).json({ error: '주문 수집·상품명 정리가 진행 중입니다.' });
    try { response.json(audit.write(request, () => reviseBoxDelivery(db, idFrom(request), request.body || {}))); }
    catch (error) {
      if (error.status === 409 || error.status === 404) response.status(error.status).json({ error: error.message });
      else throw error;
    }
  });
  const intakeOptions = { naver, client: ai, model };
  const runIntake = operation => async (request, response) => {
    if (intakeRunning) return response.status(409).json({ error: '주문 수집·상품명 정리가 진행 중입니다.' });
    intakeRunning = true;
    try { response.json(await operation(request)); }
    finally { intakeRunning = false; }
  };
  const onCollected = request => orderItemIds => audit.scope(request, { orderItemIds, committed: true });
  installChannelRoutes({ app, db, accounts, work, runIntake, audit, invoiceChecking, discordConfig, intakeOptions, sendInvoiceFile });
  work('post', '/api/order-intake/collect', 'order.collect.naver', (request, response, next) => {
    if (!accounts.some(a => a.provider === 'naver')) return next();
    const allowed = visibleAccounts(accounts, request).some(a => a.provider === 'naver' && a.canConfirm);
    response.status(allowed ? 409 : 403).json({
      error: allowed ? '판매채널 주문 수집에서 네이버를 선택해 주세요.' : '네이버 발주 권한을 확인해 주세요.',
    });
  }, runIntake(request => collectOrderIntake(db,
    { ...intakeOptions, lookbackDays: request.body?.lookbackDays, workDate: request.body?.workDate, onCollected: onCollected(request),
      onCollectionAudit: collectionAudit => audit.scope(request, { collectionAudit }) })));
  work('post', '/api/order-intake/naver-file', 'order.collect.naver_file', naverOrderUpload, runIntake(request => {
    if (Object.keys(request.body || {}).some(key => !['workDate', 'naverPassword'].includes(key))) throw new Error('네이버 파일의 작업일과 암호를 확인해 주세요.');
    return importNaverOrderFile(db, { client: ai, model, file: request.file, workDate: request.body?.workDate,
      naverPassword: request.body?.naverPassword, onCollected: onCollected(request) });
  }));
  work('post', '/api/order-intake/coupang', 'order.collect.coupang', coupangUpload, runIntake(request => {
    if (Object.keys(request.body || {}).some(key => key !== 'workDate')) throw new Error('수집 작업일을 확인해 주세요.');
    return importCoupangOrders(db, { client: ai, model, file: request.file, workDate: request.body?.workDate, onCollected: onCollected(request) });
  }));
  work('post', '/api/order-intake/manual', 'order.create.manual', (request, response) => {
    if (intakeRunning) return response.status(409).json({ error: '주문 수집·상품명 정리가 진행 중입니다.' });
    try {
      response.json(audit.write(request, () => createManualOrder(db, request.body || {},
        (id, created) => audit.scope(request, { orderItemIds: [id], unchanged: !created }))));
    } catch (error) {
      if (error.status !== 409) throw error;
      response.status(409).json({ error: error.message });
    }
  });
  work('patch', '/api/order-intake/orders/:id/manual', 'order.manual.edit', orderStatusRequest((request, response) => {
    if (intakeRunning) return response.status(409).json({ error: '주문 수집·상품명 정리가 진행 중입니다.' });
    response.json(audit.write(request, () => ({ order: reviseManualOrder(db, idFrom(request), request.body || {}) })));
  }));
  const exchangePath = '/api/order-intake/exchanges';
  const exchangeId = raw => typeof raw === 'string' && /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
  const handleExchange = operation => (request, response) => {
    try { response.json(operation(request)); }
    catch (error) {
      if (![400, 404, 409].includes(error.status)) throw error;
      response.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
  };
  const writeExchange = operation => handleExchange(request => audit.write(request, () => operation(request,
    (orderItemIds, fields) => audit.scope(request, { orderItemIds, ...fields }))));
  app.get(exchangePath + '/settlement', handleExchange(request => exchangeSettlement(db, request.query.month)));
  app.get(exchangePath, handleExchange(request => {
    const { originalItemId, orderItemId } = request.query;
    return { exchanges: listOrderExchanges(db, { originalItemId: originalItemId === undefined ? undefined : exchangeId(originalItemId),
      orderItemId: orderItemId === undefined ? undefined : exchangeId(orderItemId) }) };
  }));
  app.get(exchangePath + '/:id', handleExchange(request => ({ exchange: getOrderExchange(db, exchangeId(request.params.id)) })));
  work('post', exchangePath, 'exchange.create', writeExchange((request, onTarget) => createOrderExchange(db, request.body || {}, onTarget)));
  work('patch', exchangePath + '/:id/recovery', 'exchange.recovery', writeExchange((request, onTarget) => ({
    exchange: reviseExchangeRecovery(db, exchangeId(request.params.id), request.body || {}, onTarget),
  })));
  work('post', exchangePath + '/:id/movements', 'exchange.movement.create', writeExchange((request, onTarget) =>
    recordExchangeMovement(db, exchangeId(request.params.id), request.body || {}, onTarget)));
  work('patch', exchangePath + '/:id/movements/:movementId', 'exchange.movement.settle', writeExchange((request, onTarget) => ({
    exchange: settleExchangeMovement(db, exchangeId(request.params.id), exchangeId(request.params.movementId), request.body || {}, onTarget),
  })));
  work('post', exchangePath + '/:id/tracking', 'exchange.tracking', exchangeTrackingUpload, writeExchange((request, onTarget) => {
    const id = exchangeId(request.params.id), before = getOrderExchange(db, id);
    const targets = [before.originalItemId, before.orderItemId];
    onTarget(targets, { details: { exchangeId: id } });
    const result = attachExchangeTracking(db, id, request.file);
    onTarget(targets, { dispatchBoxIds: result.boxIds, unchanged: !result.attached,
      details: { exchangeId: id, attached: result.attached, unchanged: result.unchanged } });
    return { exchange: getOrderExchange(db, id), ...result };
  }));
  work('post', '/api/order-intake/normalize', 'order.name.normalize', runIntake(request => normalizeOrderIntake(db,
    { ...intakeOptions, onNaming: orderItemIds => audit.scope(request, { orderItemIds, unchanged: !orderItemIds.length }) })));
  work('post', '/api/order-intake/dispatch/address-check', 'dispatch.address.check', async (request, response) => {
    if (intakeRunning) return response.status(409).json({ error: '주문 수집·상품명 정리가 진행 중입니다.' });
    try {
      const targets = await checkDispatchSelectionAddresses(db, request.body || {}, dispatchAddressAi, model);
      audit.scope(request, targets);
      response.json(packingResponse());
    } catch (error) {
      if (error.status === 409) response.status(409).json({ error: error.message });
      else throw error;
    }
  });
  work('post', '/api/order-intake/dispatch/address-confirm', 'dispatch.address.confirm', (request, response) => {
    if (intakeRunning) return response.status(409).json({ error: '주문 수집·상품명 정리가 진행 중입니다.' });
    try {
      const packing = audit.write(request, () => confirmDispatchSelectionAddress(db, request.body || {}, targets => audit.scope(request, targets)));
      response.json(packingResponse(packing));
    } catch (error) {
      if (error.status === 409) response.status(409).json({ error: error.message });
      else throw error;
    }
  });
  work('post', '/api/order-intake/dispatch', 'dispatch.register', async (request, response) => {
    if (intakeRunning) return response.status(409).json({ error: '주문 수집·상품명 정리가 진행 중입니다.' });
    const input = request.body || {};
    try {
      if (dispatchAddressAi) {
        const targets = await checkDispatchSelectionAddresses(db, input, dispatchAddressAi, model);
        audit.scope(request, targets);
        if (intakeRunning) return response.status(409).json({ error: '주문 수집·상품명 정리가 진행 중입니다.' });
      }
      await recheckChannelPacking(db, { accounts: visibleAccounts(accounts, request), orderItemIds: dispatchSelectionIds(db, input) });
      if (intakeRunning) return response.status(409).json({ error: '주문 수집이 진행 중입니다.' });
      response.json(audit.write(request, () => registerOrderDispatch(db, input,
        dispatchBoxIds => audit.scope(request, { dispatchBoxIds }))));
    }
    catch (error) {
      if (error.code === 'dispatch_address_review_required') {
        request.workAudit.errorCode = error.code;
        audit.scope(request, { orderItemIds: [...new Set(error.addressReviews.flatMap(review => review.orderItemIds))] });
        response.status(409).json({ error: error.message, code: error.code, addressReviews: error.addressReviews });
      } else if (error.status === 409) response.status(409).json({ error: error.message });
      else throw error;
    }
  });
  work('post', '/api/order-intake/dispatch/revert', 'dispatch.register.revert', (request, response) => {
    if (intakeRunning) return response.status(409).json({ error: '주문 수집·상품명 정리가 진행 중입니다.' });
    try {
      const result = audit.write(request, () => {
        const reverted = revertOrderDispatch(db, request.body || {}, targets => audit.scope(request, targets));
        audit.scope(request, { details: { dispatchNumber: reverted.dispatchNumber, restoredQuantity: reverted.restoredQuantity } });
        return reverted;
      });
      response.json(result);
    } catch (error) {
      if (![400, 404, 409].includes(error.status)) throw error;
      response.status(error.status).json({ error: error.message });
    }
  });
  work('patch', '/api/order-intake/orders/:id', 'order.name.edit', (request, response) => {
    if (intakeRunning) return response.status(409).json({ error: '주문 수집·상품명 정리가 진행 중입니다.' });
    try { response.json(audit.write(request, () => reviseOrderIntake(db, idFrom(request), request.body || {}))); }
    catch (error) {
      if (error.status === 409 || error.status === 404) response.status(error.status).json({ error: error.message });
      else throw error;
    }
  });
  work('post', '/api/order-intake/orders/:id/delivery/refresh', 'order.delivery.refresh', orderStatusRequest(async (request, response) => {
    const id = idFrom(request);
    audit.scope(request, { orderItemIds: [id] });
    const order = await refreshNaverDelivery(db, naver, id, request.body?.expected);
    audit.scope(request, { committed: true });
    response.json({ order });
  }));
  work('patch', '/api/order-intake/orders/:id/delivery', 'order.delivery.edit', (request, response) => {
    if (intakeRunning) return response.status(409).json({ error: '주문 수집·상품명 정리가 진행 중입니다.' });
    if (request.body?.confirmDoorEntry === true) audit.scope(request, { details: { confirmedDoorEntry: true } });
    try { response.json(audit.write(request, () => ({ order: reviseOrderDelivery(db, idFrom(request), request.body || {}) }))); }
    catch (error) {
      if (error.status === 409 || error.status === 404) response.status(error.status).json({ error: error.message });
      else throw error;
    }
  });
  work('patch', '/api/order-intake/orders/:id/cancellation', 'order.cancellation.update', (request, response) => {
    if (intakeRunning) return response.status(409).json({ error: '주문 수집·상품명 정리가 진행 중입니다.' });
    try { response.json(audit.write(request, () => ({ order: reviseManualCancellation(db, idFrom(request), request.body || {}) }))); }
    catch (error) {
      if (error.status === 409 || error.status === 404) response.status(error.status).json({ error: error.message });
      else throw error;
    }
  });
  work('delete', '/api/order-intake/orders/:id', 'order.delete', (request, response) => {
    if (intakeRunning) return response.status(409).json({ error: '주문 수집·상품명 정리가 진행 중입니다.' });
    try { response.json(audit.write(request, () => deleteIntakeOrder(db, idFrom(request), request.body || {}))); }
    catch (error) {
      if (error.status === 409 || error.status === 404) response.status(error.status).json({ error: error.message });
      else throw error;
    }
  });
  app.get('/api/settlement', (request, response) => {
    response.set('Cache-Control', 'no-store').json(salesSettlement(db, request.query));
  });

  const commissionPath = '/api/settlement/coupang-commission';
  app.get(commissionPath, (_request, response) => {
    response.set('Cache-Control', 'no-store').json({ rate: coupangCommissionRate(db) });
  });
  work('put', commissionPath, 'settlement.coupang_commission.update', orderStatusRequest((request, response) => {
    const input = request.body || {};
    response.json(audit.write(request, () => {
      const result = setCoupangCommissionRate(db, input);
      audit.scope(request, { unchanged: !result.changed, details: { previousRate: input.expected, rate: result.rate } });
      return result;
    }));
  }));

  // Prompt text is available only to an authenticated web administrator, even on a private Discord channel.
  app.use('/api/llm/prompts', (request, response, next) => {
    response.set('Cache-Control', 'no-store');
    if (request.user?.role !== 'admin' || request.discordScope) {
      return response.status(403).json({ error: '웹 관리자 계정으로 로그인해 주세요.' });
    }
    next();
  });
  const viewPrompts = async (request, response) => {
    const { date } = request.query, { attemptId } = request.params;
    try {
      const result = await promptLogView(db, date, attemptId);
      if (attemptId) audit.scope(request, { details: { date, attemptId, callId: result.record.callId } });
      response.json(result);
    } catch (error) {
      if ([400, 404].includes(error.status)) return response.status(error.status).json({ error: error.message });
      response.status(500).json({ error: '프롬프트 로그를 읽지 못했습니다. 파일과 암호화 설정을 확인해 주세요.' });
    }
  };
  app.get('/api/llm/prompts', viewPrompts);
  work('get', '/api/llm/prompts/:attemptId', 'llm.prompt.view', viewPrompts);
  app.get('/api/llm/purposes', (_request, response) => response.json(listLlmPurposes(db)));
  app.get('/api/llm/usage', (request, response) => response.json(llmUsage(db, request.query.from, request.query.to, request.query.purpose)));
  app.get('/api/batches', (request, response) => response.json({ batches: listBatches(db, request.query.date).map(batch => ({ ...batch, running: running.has(batch.id) })) }));
  work('post', '/api/import', 'batch.import', upload.array('files', 100), (request, response) => {
    const files = request.files || [];
    if (files.reduce((total, file) => total + file.size, 0) > 50 * 1024 * 1024) throw new Error('한 번에 업로드하는 파일의 합계는 50MB까지 가능합니다.');
    response.status(201).json(audit.write(request, () => importFiles(db, files), { status: 201 }));
  });
  app.get('/api/batches/:id', (request, response) => {
    const id = ensureBatch(request, response);
    if (id) response.json(batchDetail(db, id, running.has(id)));
  });
  work('post', '/api/batches/:id/normalize', 'batch.name.normalize', async (request, response) => {
    const id = ensureBatch(request, response, true);
    if (!id) return;
    running.add(id);
    try { response.json(await normalizeBatch(db, id, ai, model, request.body?.rowIds)); }
    catch (error) { response.status(400).json({ error: error.message, batchId: id }); }
    finally { running.delete(id); }
  });
  work('patch', '/api/batches/:id/rows', 'batch.rows.edit', (request, response) => {
    const id = ensureBatch(request, response, true);
    if (!id) return;
    try { response.json(audit.write(request, () => reviseRows(db, id, request.body?.changes, request.body?.deletedRowIds))); }
    catch (error) {
      if (error.code === 'stale_order_review') response.status(409).json({ error: error.message, code: error.code });
      else throw error;
    }
  });
  work('delete', '/api/batches/:id', 'batch.delete', (request, response) => {
    const id = ensureBatch(request, response, true);
    if (id) response.json(audit.write(request, () => deleteBatch(db, id)));
  });
  work('delete', '/api/batches/:id/rows', 'batch.rows.delete', (request, response) => {
    const id = ensureBatch(request, response, true);
    if (id) response.json(audit.write(request, () => deleteRows(db, id, request.body?.rowIds)));
  });
  work('get', '/api/batches/:id/export', 'batch.file.download', async (request, response) => {
    const id = ensureBatch(request, response, true);
    if (!id) return;
    const output = await exportDownload(db, id, request.query.kind || 'orders');
    response.attachment(output.filename).type(output.contentType).send(output.buffer);
  });
  app.use('/api', (_request, response) => response.status(404).json({ error: '지원하지 않는 API입니다.' }));
  app.get('/', (request, response) => response.sendFile(
    Object.hasOwn(request.query, 'batch') ? 'index.html' : 'order-intake.html', { root: publicRoot }));
  app.get('/product-names', (_request, response) => response.sendFile('index.html', { root: publicRoot }));
  app.get('/order-packing.html', (_request, response) => response.redirect('/#packing'));
  app.use(express.static(publicRoot, { dotfiles: 'deny' }));
  app.use((error, _request, response, _next) => {
    const uploadErrors = {
      LIMIT_FILE_SIZE: '파일 하나는 10MB까지 올릴 수 있습니다.',
      LIMIT_FILE_COUNT: '한 번에 엑셀 100개까지 올릴 수 있습니다.',
      LIMIT_FIELD_COUNT: '파일 업로드 요청이 현재 서버와 맞지 않습니다. 서버를 재시작하고 화면을 새로고침한 뒤 다시 시도해 주세요.',
      LIMIT_UNEXPECTED_FILE: '지원하지 않는 파일 항목이거나 종류별 파일 수가 초과되었습니다. 네이버·택배사 파일은 각각 50개까지 올릴 수 있습니다.',
      LIMIT_FIELD_VALUE: '업로드 입력 내용이 너무 큽니다. 입력 내용을 확인해 주세요.',
    };
    const message = error instanceof multer.MulterError
      ? (uploadErrors[error.code] || '파일 업로드 요청을 읽지 못했습니다. 선택한 파일과 입력 내용을 확인해 주세요.')
      : error instanceof SyntaxError ? '요청 내용을 읽을 수 없습니다.' : error.message;
    const auditFailure = error.code === 'audit_write_failed';
    const naverPasswordError = ['naver_order_password_required', 'naver_order_password_invalid'].includes(error.code);
    const body = { error: message || '작업에 실패했습니다.',
      ...(error.discordWorkflow ? { code: error.code, ...(error.request ? { request: error.request } : {}) }
        : naverPasswordError ? { code: error.code } : {}) };
    if (_request.workAudit) _request.workAudit.errorCode = error.code;
    response.status(error.discordWorkflow ? error.httpStatus : auditFailure ? 500 : error.code === 'channel_pending' ? 409 : 400).json(body);
  });
  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT는 1~65535 사이여야 합니다.');
  const app = await createConfiguredApp();
  if (!process.env.SYSTEM0_KMS_KEY) console.warn('system0 DB 암호화가 꺼져 있어 LLM 프롬프트 파일은 기록하지 않습니다.');
  const server = app.listen(port, '127.0.0.1', () => {
    console.log(`system0: http://127.0.0.1:${port}`);
    app.locals.startNaverDispatchSchedule();
  });
  const cleanupTimer = setInterval(() => {
    prunePromptLogs(app.locals.db);
    try { app.locals.pruneDiscordConversations?.(); }
    catch { console.error('만료된 디스코드 대화를 정리하지 못했습니다.'); }
  }, 60 * 60 * 1000).unref();
  server.on('error', error => {
    console.error(error.code === 'EADDRINUSE' ? `포트 ${port}를 이미 사용 중입니다. PORT 값을 바꿔 주세요.` : '서버를 시작하지 못했습니다.');
    clearInterval(cleanupTimer);
    app.locals.stopNaverDispatchSchedule();
    app.locals.db.close();
    process.exitCode = 1;
    if (process.connected) process.disconnect();
  });
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    clearInterval(cleanupTimer);
    const naverCheck = app.locals.stopNaverDispatchSchedule();
    server.close(async () => { await naverCheck; app.locals.db.close(); process.exit(0); });
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
  process.on('message', message => { if (message?.type === 'system0-shutdown') close(); });
}
