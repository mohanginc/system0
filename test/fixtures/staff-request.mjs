import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

export const setupCode = () => randomBytes(24).toString('base64url');

// 웹과 봇에서 같은 가상 직원 계정으로 실제 업무 API를 호출한다.
export async function staffRequest(origin, token, discordId) {
  const post = async (route, body, status, cookie = '') => {
    const result = await fetch(origin + route, { method: 'POST', headers: { origin, cookie,
      'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(result.status, status, route);
    await result.json();
    return result.headers.get('set-cookie')?.split(';')[0];
  };
  const owner = await post('/api/auth/setup', { token, name: '가상 관리자', username: 'owner', password: setupCode() }, 200);
  const worker = { name: '가상 담당자', username: 'staff', password: setupCode(), discordId };
  await post('/api/accounts', worker, 201, owner);
  let cookie, signedInAt;
  return async (route, options) => {
    // 출고 시각을 다음 근무 시간대로 넘기면 가상 직원도 다시 로그인한다.
    if (!cookie || Date.now() - signedInAt >= 12 * 3600000) {
      cookie = await post('/api/auth/login', worker, 200, cookie);
      signedInAt = Date.now();
    }
    return fetch(origin + route, { ...options, headers: { origin, cookie, ...options?.headers } });
  };
}
