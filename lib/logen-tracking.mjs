const movement = new Set(['집하완료', '집하입고', '터미널입고', '터미널출고', '배송입고', '배송출고', '배송완료']);
const pending = message => Object.assign(new Error(message + ' 출고 확인 대기로 유지합니다.'), { status: 409 });
const lookupFailed = () => pending('로젠 배송조회에 실패했습니다. 잠시 후 다시 확인해 주세요.');

function latestScan(scans) {
  let latest;
  for (const scan of scans) {
    const { scanDt, scanTm, statNm } = scan ?? {};
    if (typeof scanDt !== 'string' || typeof scanTm !== 'string' || !/^\d{8}$/.test(scanDt) || !/^\d{6}$/.test(scanTm)) return;
    const local = `${scanDt.slice(0, 4)}-${scanDt.slice(4, 6)}-${scanDt.slice(6)}T${scanTm.slice(0, 2)}:${scanTm.slice(2, 4)}:${scanTm.slice(4)}`;
    const scannedAt = local + '+09:00';
    const time = Date.parse(scannedAt);
    if (!Number.isFinite(time) || time > Date.now() || !new Date(time + 9 * 3600000).toISOString().startsWith(local)) return;
    if (!latest || scannedAt > latest.scannedAt || scannedAt === latest.scannedAt && !movement.has(statNm)) {
      latest = { status: statNm, scannedAt };
    }
  }
  if (movement.has(latest?.status)) return latest;
}

export function createLogenTracking(env = process.env, request = fetch) {
  const userId = env.LOGEN_USER_ID?.trim();
  const liveKey = env.LOGEN_LIVE_SECRET_KEY?.trim();
  const secretKey = liveKey || env.LOGEN_TEST_SECRET_KEY?.trim();
  const host = liveKey ? 'openapi.ilogen.com' : 'topenapi.ilogen.com';
  const lookup = async numbers => {
    if (!secretKey || !/^\d{8}$/.test(userId)) throw pending('로젠 거래처 코드와 API 키 설정을 확인해 주세요.');
    if (numbers.some(number => !/^\d{11}$/.test(number))) throw pending('로젠 송장번호 11자리를 확인해 주세요.');
    let body;
    try {
      const response = await request(`https://${host}/lrm02b-edi/edi/inquiryCargoTrackingMulti`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { secretKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, data: numbers.map(slipNo => ({ slipNo })) }),
      });
      if (response.ok) body = await response.json();
    } catch { throw lookupFailed(); }
    if (!Array.isArray(body?.data) || body.data.length !== numbers.length) throw lookupFailed();
    const result = new Map();
    for (const number of numbers) {
      const matches = body.data.filter(row => row?.slipNo === number);
      if (matches.length !== 1) throw lookupFailed();
      const row = matches[0];
      if (row.resultCd === 'FALSE' && typeof row.resultMsg === 'string' && row.resultMsg.includes('스캔정보가 없습니다')) continue;
      if (body.sttsCd !== 'SUCCESS' || row.resultCd !== 'TRUE' || !Array.isArray(row.data1)) throw lookupFailed();
      const scan = latestScan(row.data1);
      if (scan) result.set(number, scan);
    }
    if (!liveKey) {
      const status = numbers.map(number => `${number} ${result.get(number)?.status || '이동 기록 미확인'}`).join(', ');
      throw pending(`로젠 테스트 조회 · ${status}. 운영 키로 확인이 필요합니다.`);
    }
    return result;
  };
  lookup.testOnly = Boolean(!liveKey && secretKey && /^\d{8}$/.test(userId));
  return lookup;
}
