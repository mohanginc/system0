import express from 'express';
import { AccountError, createAccounts } from './accounts.mjs';
import { validDiscordConnection } from './work-audit.mjs';
import { discordScopeAllowed } from './discord-config.mjs';

const publicFiles = new Set(['/login.js', '/login.css', '/intro.js', '/intro.css', '/styles.css', '/theme.js',
  '/assets/brand-star.svg', '/assets/babestellar-logo.png', '/assets/intro-night-sky.png']);
const privateFields = new Set(['unitCostKrw', 'costEffectiveDate', 'unitCost', 'totalCost', 'cost',
  'paymentCommissionAmount', 'saleCommissionAmount', 'channelCommissionAmount', 'commissionAmount',
  'expectedSettlementAmount', 'settlementAmount']);

function staffJson(key, value) {
  return privateFields.has(key) ? undefined : value;
}

// 공용 디스코드는 주문 처리에 쓰는 API만 연다. 교환 접수·회수·송장과 입출금은 분리한다.
function orderChannelApi({ method, path }) {
  if (/^\/api\/order-intake\/exchanges(\/|$)/i.test(path)) {
    return /^\/api\/order-intake\/exchanges(?:\/\d+(?:\/(?:recovery|tracking))?)?\/?$/.test(path);
  }
  if (/^\/api\/(discord|order-intake|dispatch-completion|invoices|batches)(\/|$)/.test(path)) return true;
  if (/^\/api\/(sales-channels|invoice-groups|dispatch-submissions)(\/|$)/.test(path)) return true;
  if (method === 'GET') return ['/api/products', '/api/shipping/board', '/api/shipping/dates', '/api/shipping/logen-export'].includes(path);
  return method === 'POST' && ['/api/import', '/api/shipping/preview', '/api/shipping/cancellations/check'].includes(path);
}

function orderChannelJson(key, value) {
  if (key === 'movements' || key === 'shippingFeeKrw') return undefined;
  return staffJson(key, value);
}

function attemptsLimiter() {
  const attempts = new Map();
  return key => {
    const now = Date.now();
    for (const [name, record] of attempts) if (record.until <= now) attempts.delete(name);
    const entry = attempts.get(key) || { count: 0, until: now + 5 * 60 * 1000 };
    if (entry.count >= 10 || attempts.size >= 1000) throw new AccountError('시도 횟수가 많습니다. 5분 후 다시 시도해 주세요.', 429);
    entry.count++;
    attempts.set(key, entry);
    return () => attempts.delete(key);
  };
}

export function installLogin(app, db, { databasePath, adminSetupToken, publicOrigin, discordConfig, publicRoot }) {
  const accounts = createAccounts(db, { databasePath, adminSetupToken });
  const limit = attemptsLimiter();
  const secure = Boolean(publicOrigin);
  const cookie = { httpOnly: true, secure, sameSite: 'lax', path: '/' };
  const cookieName = req => secure ? '__Host-system0' : 'system0_' + req.socket.localPort;
  const tokenOf = req => (req.get('cookie') || '').split(';').map(s => s.trim()).find(s => s.startsWith(cookieName(req) + '='))?.split('=')[1] || '';
  const issue = (req, res, session) => {
    res.cookie(cookieName(req), session.token, { ...cookie, maxAge: session.maxAge });
    res.json({ user: session.user });
  };
  const json = express.json({ limit: '8kb' });
  const deny = res => res.status(403).json({ error: '이 작업을 수행할 권한이 없습니다.' });
  const adminOnly = (req, res, next) => req.user?.role === 'admin' ? next() : deny(res);
  const endpoint = fn => async (req, res, next) => {
    try { await fn(req, res, req.body || {}); }
    catch (error) {
      if (error instanceof AccountError) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  };

  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY' });
    if (req.get('X-System0-Discord-Key') && /^\/api\/auth(\/|$)/i.test(req.path)) return deny(res);
    if (!['GET', 'HEAD'].includes(req.method) && !req.get('origin') &&
        !validDiscordConnection(discordConfig, req)) return deny(res);
    next();
  });
  app.get(['/login', '/setup'], (req, res) => {
    if (req.path === '/setup' && !accounts.setupAvailable()) return res.redirect('/login');
    if (req.path !== '/setup' && req.path !== '/login') return res.redirect(req.path.toLowerCase().startsWith('/setup') ? '/setup' : '/login');
    if (accounts.session(tokenOf(req))) return res.redirect('/');
    res.set('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.sendFile('login.html', { root: publicRoot });
  });
  app.post('/api/auth/setup', json, endpoint(async (req, res, body) => {
    const success = limit('setup');
    const session = await accounts.setup(body, tokenOf(req));
    success();
    issue(req, res, session);
  }));
  app.post('/api/auth/login', json, endpoint(async (req, res, body) => {
    const success = limit('user:' + String(body.username || '').trim().toLowerCase().slice(0, 40));
    const session = await accounts.login(body, tokenOf(req));
    success();
    issue(req, res, session);
  }));
  app.post('/api/auth/logout', endpoint((req, res) => {
    accounts.logout(tokenOf(req));
    res.clearCookie(cookieName(req), cookie).json({ ok: true });
  }));

  app.use((req, res, next) => {
    const read = ['GET', 'HEAD'].includes(req.method);
    if (read && (publicFiles.has(req.path) || req.path === '/api/status')) return next();
    const api = /^\/api(?:\/|$)/i.test(req.path);
    if (req.get('X-System0-Discord-Key')) {
      const scope = { userId: req.get('X-System0-Discord-Actor'), guildId: req.get('X-System0-Discord-Guild'),
        channelId: req.get('X-System0-Discord-Channel') };
      if (!api || !validDiscordConnection(discordConfig, req) || !discordScopeAllowed(discordConfig, scope)
          || !req.get('X-System0-Discord-Trace')) return deny(res);
      const linked = accounts.byDiscord(scope.userId);
      if (!linked?.active || /^\/api\/(accounts|auth)(\/|$)/i.test(req.path)) return deny(res);
      const privateChannel = scope.channelId === discordConfig.adminChannelId;
      if (privateChannel && linked.role !== 'admin') return deny(res);
      if (!privateChannel && !orderChannelApi(req)) return deny(res);
      req.discordOrdersOnly = !privateChannel;
      req.user = privateChannel ? linked : { ...linked, role: 'staff' };
      req.discordScope = scope;
      req.channelActorActive = () => {
        const current = accounts.byDiscord(scope.userId);
        return current?.active && current.id === linked.id && (!privateChannel || current.role === 'admin');
      };
    } else {
      req.user = accounts.session(tokenOf(req));
      req.channelActorActive = () => Boolean(req.user && accounts.session(tokenOf(req))?.id === req.user.id);
      if (!req.user) {
        if (api || !read) return res.status(401).json({ error: '로그인이 필요합니다.' });
        const resume = req.originalUrl !== '/' && /^\/(?:[\w-]+\.html|product-names)?$/.test(req.path);
        return res.redirect(resume ? '/login#next=' + encodeURIComponent(req.originalUrl) : '/login');
      }
    }
    // 정적 파일은 허용된 실제 경로로만 제공한다.
    if (!api && /[%\\]|\/\.|\/\//.test(req.path)) return deny(res);
    if (req.user.role === 'staff' && api) {
      res.json = value => res.type('json').send(JSON.stringify(value, req.discordOrdersOnly ? orderChannelJson : staffJson));
    }
    next();
  });
  app.use(['/api/accounts', '/api/settlement', '/api/order-intake/exchanges/settlement', '/api/llm', '/api/products/:barcode/costs',
    '/api/products/:barcode/shipping-fee', '/accounts.html', '/settlement.html', '/llm-usage.html'], adminOnly);

  app.get('/api/auth/me', (req, res) => res.json({ user: req.user }));
  app.post('/api/auth/password', json, endpoint(async (req, res, body) => {
    const success = limit('password:' + req.user.id);
    const session = await accounts.changePassword(tokenOf(req), body);
    success();
    issue(req, res, session);
  }));
  app.get('/api/accounts', (req, res) => res.json({ users: accounts.list(), currentUserId: req.user.id,
    discordUserIds: discordConfig?.userIds || [] }));
  app.post('/api/accounts', json, endpoint(async (_req, res, body) => {
    if (body.role && body.role !== 'staff') return deny(res);
    res.status(201).json({ user: await accounts.add(body) });
  }));
  app.patch('/api/accounts/:id', json, endpoint((req, res, body) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) throw new AccountError('계정을 확인해 주세요.');
    res.json({ user: accounts.update(id, body) });
  }));
  app.use(['/api/accounts', '/api/auth'], (err, _req, res, _next) => {
    const invalid = [400, 413, 415].includes(err.status);
    res.status(invalid ? err.status : 500).json({ error: invalid ? '요청 형식을 확인해 주세요.' : '계정 처리 중 오류가 발생했습니다.' });
  });
  return {
    resolveWebActor: req => req.user && { provider: 'system0', id: String(req.user.id), staffId: String(req.user.id) },
    resolveStaffId: ({ provider, id }) => provider === 'discord' ? String(accounts.byDiscord(id)?.id || '') : null,
  };
}
