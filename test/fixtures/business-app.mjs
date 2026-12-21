import { createApp as server } from '../../server.mjs';

// 기존 업무 단위 테스트는 각자 만든 격리 DB에서 실행한다. 로그인 검증은 server.mjs를 직접 사용한다.
export function createApp(options) {
  if (!options?.databasePath) throw new Error('업무 테스트는 전용 DB를 지정해야 합니다.');
  return server({ ...options, isolatedTest: true });
}
