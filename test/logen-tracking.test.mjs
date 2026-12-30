import assert from 'node:assert/strict';
import test from 'node:test';
import { createLogenTracking } from '../lib/logen-tracking.mjs';

const number = '01234567890', other = '01234567891';
const testEnv = { LOGEN_USER_ID: '12345678', LOGEN_TEST_SECRET_KEY: 'test-only' };
const liveEnv = { ...testEnv, LOGEN_LIVE_SECRET_KEY: 'fake-live' };
const scan = (statNm, scanTm = '231520') => ({ statNm, scanDt: '20260122', scanTm });
const row = (slipNo, ...data1) => ({ slipNo, resultCd: 'TRUE', data1 });
const reply = (...data) => Response.json({ sttsCd: 'SUCCESS', data });

test('테스트 키는 스캔이 있어도 완료 근거로 쓰지 않고 운영 키만 추가하면 운영 서버에서 같은 번호를 조회한다', async () => {
  const requests = [];
  const request = async (url, options) => {
    const { userId, data } = JSON.parse(options.body);
    requests.push([url, options.method, options.headers.secretKey, userId, data]);
    return reply(row(number, scan('터미널입고')));
  };
  await assert.rejects(createLogenTracking(testEnv, request)([number]), /테스트 조회.*터미널입고.*운영 키/);
  const result = await createLogenTracking(liveEnv, request)([number]);
  assert.deepEqual(result.get(number), { status: '터미널입고', scannedAt: '2026-01-22T23:15:20+09:00' });
  assert.deepEqual(requests, [
    ['https://topenapi.ilogen.com/lrm02b-edi/edi/inquiryCargoTrackingMulti', 'POST', 'test-only', '12345678', [{ slipNo: number }]],
    ['https://openapi.ilogen.com/lrm02b-edi/edi/inquiryCargoTrackingMulti', 'POST', 'fake-live', '12345678', [{ slipNo: number }]],
  ]);
});

test('송장별 최신 실물 스캔만 인정하고 접수·집하예정·반송·시각 오류와 스캔 없음은 대기로 남긴다', async () => {
  const latest = row(other, scan('배송완료'), scan('배송입고', '073000'));
  for (const scans of [[], [scan('송장등록')], [scan('집하예정')], [scan('반송'), scan('집하완료', '190000')],
    [scan('배송출고', '256100')], [null], [{ ...scan('배송완료'), scanDt: '20260230' }]]) {
    const result = await createLogenTracking(liveEnv, async () => reply(latest, row(number, ...scans)))([number, other]);
    assert.equal(result.has(number), false);
    assert.equal(result.get(other).status, '배송완료');
  }
  const noScan = async () => Response.json({ sttsCd: 'FAIL', data: [{ slipNo: number, resultCd: 'FALSE',
    resultMsg: '화물추적 조회 결과 없음 - 스캔정보가 없습니다.', data1: [{}] }] });
  assert.equal((await createLogenTracking(liveEnv, noScan)([number])).size, 0);
});

test('키 누락·시간 초과·인증 오류·송장 불일치·일부 실패는 완료를 막고 인증정보와 외부 응답을 노출하지 않는다', async () => {
  await assert.rejects(createLogenTracking({}, assert.fail)([number]), { status: 409 });
  await assert.rejects(createLogenTracking(liveEnv, assert.fail)(['123']), { status: 409 });
  for (const request of [
    async () => { throw new Error(liveEnv.LOGEN_LIVE_SECRET_KEY); },
    async () => new Response(liveEnv.LOGEN_LIVE_SECRET_KEY, { status: 401 }),
    async () => reply(row(other, scan('집하완료'))),
    async () => Response.json({ sttsCd: 'PARTIAL SUCCESS', data: [row(number, scan('배송완료'))] }),
    async () => reply({ slipNo: number, resultCd: 'FALSE', resultMsg: '비공개', data1: [scan('배송완료')] }),
  ]) {
    await assert.rejects(createLogenTracking(liveEnv, request)([number]), error => {
      assert.equal(error.status, 409);
      assert.match(error.message, /조회에 실패.*대기/);
      assert.doesNotMatch(error.message, /fake-live|비공개/);
      return true;
    });
  }
});
