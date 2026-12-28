import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import test from 'node:test';

const root = join(import.meta.dirname, '..');
const addressOwners = {
  dispatch_addresses: 'lib/dispatch-address-review.mjs',
  invoice_addresses: 'lib/invoice-address-review.mjs',
};

// Static tripwire for accidental bypasses. Runtime input checks still belong in callLlm.
test('모델 전송은 공통 경로만 사용하고 주소 원문 예외는 각 전용 업무에서만 요청한다', () => {
  const files = globSync(['*.{mjs,js,cjs}', '{lib,public,scripts}/**/*.{mjs,js,cjs}'], { cwd: root });
  const violations = [];
  const gateway = 'lib/llm.mjs';
  const sdk = /\b(?:responses|completions|messages)\s*\.\s*(?:create|parse|stream)\b|\b(?:generateContent|generateContentStream)\s*\(/;
  const endpoint = /\/(?:responses|chat\/completions|v1\/(?:completions|messages))(?=[/?#'"`]|$)/;
  const purposes = /(?:\bpurposeCode\b|['"]purposeCode['"])\s*[:=]\s*['"`](dispatch_addresses|invoice_addresses)['"`]/g;
  const scanned = new Set();
  for (const file of files) {
    const path = file.split(sep).join('/');
    scanned.add(path);
    const source = readFileSync(join(root, file), 'utf8')
      .replaceAll('?.', '.').replace(/\[\s*['"](\w+)['"]\s*\]/g, '.$1');
    if (path !== gateway && (sdk.test(source) || endpoint.test(source))) violations.push(path + ' 직접 모델 호출');
    for (const [, purpose] of source.matchAll(purposes)) {
      if (path !== addressOwners[purpose]) violations.push(path + ' ' + purpose);
    }
  }
  for (const path of [gateway, ...Object.values(addressOwners)]) assert.ok(scanned.has(path), path);
  assert.deepEqual(violations, []);
});
