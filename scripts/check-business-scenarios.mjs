import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const tests = [
  // 주문 원본, 상품과 배송비, 포장·취소, 직접 교환
  'order-intake-storage', 'naver-order-file', 'coupang-orders', 'order-intake-management', 'order-intake-packing-ui',
  'shipping-sku', 'product-shipping-fee', 'order-packing', 'order-dispatch', 'shipping-ready-stock', 'logen-export',
  'packing-learning', 'packing-invoice-history',
  'dispatch-cancellations', 'dispatch-cancellation-flow', 'dispatch-revert', 'manual-order', 'order-exchanges', 'exchange-tracking',
  // 저장 원본, 실물 송장과 등록 상태, 추가 파일
  'invoice-registered-dispatch', 'invoice-carryover-check', 'invoice-unpacked', 'naver-dispatch-completion', 'naver-dispatch-schedule', 'invoice-product-assignment', 'invoice-reprint', 'invoice-reprint-reference', 'invoice-manual-confirmation',
  'invoice-export-files', 'weekend-invoices', 'outside-invoices', 'invoice-current-status', 'invoice-address-resolution', 'invoice-web-tracking',
  // 공용 API의 웹·디스코드 결과, 대화, 조작 이력
  'business-scenario-parity', 'discord-invoice-agent', 'discord-button-state', 'discord-tracking-integration', 'discord-work-agent',
  'discord-conversation-flow', 'discord-conversation-storage', 'work-audit',
  'dispatch-carryover-normal', 'dispatch-carryover-handoff', 'dispatch-carryover-exceptions', 'dispatch-carryover-schedule-ui',
  'channel-registration-file', 'channel-ui',
];

const disabledEnvFile = fileURLToPath(new URL('../.work/absent-business-config-' + randomUUID(), import.meta.url));
const result = spawnSync(process.execPath, ['--test', ...tests.map(name => 'test/' + name + '.test.mjs')], {
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  stdio: 'inherit',
  env: {
    ...process.env,
    SYSTEM0_ENV_FILE: disabledEnvFile,
    DISCORD_ENV_FILE: disabledEnvFile,
    SYSTEM0_PUBLIC_ORIGIN: '',
    SYSTEM0_TEST_AGENT_ENV: '',
    OPENAI_API_KEY: '',
    NAVER_CLIENT_ID: '',
    NAVER_CLIENT_SECRET: '',
    DISCORD_API_SECRET: '',
  },
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
