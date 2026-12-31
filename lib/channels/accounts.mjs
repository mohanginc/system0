import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { request as httpsRequest } from 'node:https';
import { createNaverClient } from '../naver.mjs';
import { createCoupangClient } from './coupang.mjs';

export const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const valid = /^[a-zA-Z0-9_-]{1,80}$/;

// 로컬 포워딩은 TCP 목적지만 변경한다. TLS 인증서와 Host는 쿠팡 원본을 검증한다.
export function tunnelRequest(port) {
  if (!/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535) throw problem('쿠팡 터널 포트를 확인해 주세요.');
  return (url, options) => new Promise((resolve, reject) => {
    const target = new URL(url);
    if (target.origin !== 'https://api-gateway.coupang.com') return reject(problem('쿠팡 API 주소 오류'));
    const request = httpsRequest({ hostname: '127.0.0.1', port, servername: target.hostname, agent: false,
      method: options.method, path: target.pathname + target.search, signal: options.signal,
      headers: { ...Object.fromEntries(new Headers(options.headers)), host: target.hostname } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        try {
          resolve(new Response([204,205,304].includes(response.statusCode) ? null : Buffer.concat(chunks),
            { status: response.statusCode, headers: response.headers }));
        } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.end(options.body);
  });
}

function localSettings(env) {
  if (!env.LOCALAPPDATA || env.SYSTEM0_ENV_FILE) return {};
  try { return parseEnv(readFileSync(join(env.LOCALAPPDATA, 'system0', 'coupang.env'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw problem('쿠팡 설정 파일을 읽지 못했습니다.'); }
}

// 기본 앱은 기존 파일 업무를 유지한다. 실제 읽기·발주·발송은 서버에서 개별 활성화한다.
export function configuredAccounts(env = process.env) {
  if (env.SYSTEM0_CHANNELS_ENABLED !== '1') return [];
  const config = { ...localSettings(env), ...env };
  const specs = env.SYSTEM0_CHANNEL_ACCOUNTS ? JSON.parse(env.SYSTEM0_CHANNEL_ACCOUNTS) : [
    // 기존 네이버 수집·엑셀 경로는 별도 계정을 명시한 경우에만 전환한다.
    { provider: 'coupang', store: 'default', label: '쿠팡' },
  ];
  return specs.map(spec => {
    const { provider, store, label, staffIds } = spec;
    const prefix = spec.prefix || provider.toUpperCase();
    if (!['naver', 'coupang'].includes(provider) || !/^[A-Z_0-9]+$/.test(prefix)) throw problem('판매채널 설정 오류');
    const get = key => config[prefix + '_' + key]?.trim();
    const canConfirm = get('ALLOW_CONFIRM') === '1', canDispatch = get('ALLOW_DISPATCH') === '1';
    const base = { provider, store, label, canConfirm, canDispatch, staffIds, nightly: get('NIGHTLY') === '1',
      confirmStaffIds: spec.confirmStaffIds ?? staffIds ?? [], dispatchStaffIds: spec.dispatchStaffIds ?? staffIds ?? [] };
    if (provider === 'naver') {
      const clientId = get('CLIENT_ID'), clientSecret = get('CLIENT_SECRET');
      if (!clientId && !clientSecret && prefix === 'NAVER') {
        return { ...base, externalId: prefix, client: createNaverClient() };
      }
      if (!clientId || !clientSecret) throw problem('네이버 인증 설정을 확인해 주세요.');
      return { ...base, externalId: clientId, client: createNaverClient({ clientId, clientSecret }) };
    }
    const vendorId = get('VENDOR_ID'), accessKey = get('ACCESS_KEY'), secretKey = get('SECRET_KEY'), port = get('TUNNEL_PORT');
    if (!vendorId || !accessKey || !secretKey || (env.LOCALAPPDATA && !port)) throw problem('쿠팡 인증 및 터널 설정을 확인해 주세요.');
    return { ...base, externalId: vendorId, client: createCoupangClient({ vendorId, accessKey, secretKey,
      ...(port ? { request: tunnelRequest(port) } : {}) }) };
  });
}

export function channelAccounts(configs) {
  const keys = new Set(), external = new Set();
  return configs.map(({ provider, store, label, externalId, client, canConfirm, canDispatch, nightly, staffIds, confirmStaffIds, dispatchStaffIds }) => {
    const id = provider + ':' + store, ref = provider + ':' + (externalId || store);
    if (!provider || !store || !valid.test(provider) || !valid.test(store) || !client || keys.has(id) || external.has(ref)
      || [staffIds, confirmStaffIds, dispatchStaffIds].some(ids => ids != null && (!Array.isArray(ids)
        || ids.some(value => !/^[1-9]\d*$/.test(String(value)))))
      || provider === 'naver' && configs.some(c => c.provider === 'naver' && c.store !== store && [store,c.store].includes('default'))) {
      throw problem('중복되거나 잘못된 판매채널 계정 설정입니다.');
    }
    keys.add(id); external.add(ref);
    return { id, provider, store, label: label || id, client, canConfirm: canConfirm === true,
      canDispatch: ['naver','coupang'].includes(provider) && canDispatch === true && typeof client.registerInvoices === 'function',
      nightly: nightly === true, confirmStaffIds: confirmStaffIds?.map(String), dispatchStaffIds: dispatchStaffIds?.map(String),
      staffIds: staffIds?.map(String) };
  });
}
export function visibleAccounts(accounts, request) {
  const allowed = ids => !ids || ids.includes(String(request.user?.id));
  return accounts.filter(a => allowed(a.staffIds)).map(a => ({ ...a, canConfirm: a.canConfirm && allowed(a.confirmStaffIds),
    canDispatch: a.canDispatch && allowed(a.dispatchStaffIds) }));
}
export function publicAccount({ id, provider, store, label, canConfirm, canDispatch }) {
  return { id, provider, store, label, canConfirm, canDispatch };
}
export function matchAccount(accounts, provider, store) {
  return accounts.find(a => a.provider === provider && (a.store === store || provider === 'naver' && a.store === 'default'));
}
