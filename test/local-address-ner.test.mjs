import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { closeAddressNer, detectAddressSpans } from '../lib/local-address-ner.mjs';
import { destination } from './fixtures/dispatch-carryover.mjs';

test('로컬 주소 검출은 빈 입력과 손상된 UTF-16을 별도로 처리한다', async () => {
  assert.deepEqual(await detectAddressSpans('  '), []);
  await assert.rejects(detectAddressSpans('\ud800'), { code: 'address_ner_unavailable' });
});

test('로컬 두 모델이 동시 요청과 512토큰 이후의 주소도 JS 문자열 위치로 반환한다', async t => {
  t.after(closeAddressNer);
  if (!existsSync(new URL('../.work/ner/venv/', import.meta.url))) {
    await assert.rejects(detectAddressSpans('인식기 준비 확인'), { code: 'address_ner_unavailable' });
    t.skip('python scripts/local-address-ner.py --prepare 후 실제 모델 검증 가능');
    return;
  }
  const address = destination.baseAddress + ' ' + destination.detailedAddress;
  const requests = [address, '📦📦 수취인 ' + destination.name + ' 배송지는 ' + address + '로 보내주세요',
    '상품명입니다. '.repeat(180) + address, '오늘 주문 수집해줘'];
  const results = await Promise.all(requests.map(detectAddressSpans));
  for (const [i, message] of requests.entries()) {
    const parts = results[i].map(({ start, end }) => message.slice(start, end));
    assert.deepEqual(parts, message.includes(address) ? [address] : []);
  }
});
