import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/database.mjs';
import { packingInvoiceHistory } from '../lib/packing-invoice-history.mjs';

function setup(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const run = db.prepare(`INSERT INTO invoice_runs (id,mall,store,carrier_name,carrier_code,fingerprint,legacy_signature,created_at)
    VALUES (?, 'naver', 'default', '로젠', 'KGB', ?, '', ?)`);
  run.run(1, 'older', '2026-10-22T00:00:00.000Z');
  run.run(2, 'newest', '2026-10-23T00:00:00.000Z');
  const insert = db.prepare(`INSERT INTO invoice_items (run_id,product_order_id,order_id,internal_id,tracking_number,expected_json,
    shipments_json,source_rows_json,decision,registration_state,status_json) VALUES (?,?,?,?,?,?,?,'[]',?,?,?)`);
  function line(order, index, { runId = 1, box = order, tracking = 'label-' + box, decision = 'include', state = 'complete',
    expected = {}, status = {}, otherLabels = [], label = {} } = {}) {
    insert.run(runId, order + '-' + index, order, box, tracking,
      JSON.stringify({ recipient: '가상 수취인', phone: '010-0000-0000', address: '가상 주소', quantity: 1,
        productName: index === 1 ? '본품' : '추가 상품', optionName: index === 1 ? '빨강' : '', ...expected }),
      JSON.stringify([{ internalId: box, trackingNumber: tracking, valid: true, ...label }, ...otherLabels]),
      decision, state, JSON.stringify({ deliveryCompanyCode: 'KGB', trackingNumber: tracking, ...status }));
  }
  return { db, line };
}

test('구형 송장 이력에서 최신 합포장과 각각 별도인 상자를 복원하고 고객·송장 정보를 제거한다', t => {
  const { db, line } = setup(t);
  line('A', 1); line('A', 2);
  line('A', 1, { runId: 2, otherLabels: [{ valid: false, trackingNumber: 'old' }] });
  line('A', 2, { runId: 2 });
  line('B', 1); line('B', 2, { box: 'B-2' });
  line('C', 1);
  const rows = [{ productName: '본품', optionName: '빨강', quantity: 1 }, { productName: '추가 상품', optionName: '', quantity: 1 }];
  assert.deepEqual(packingInvoiceHistory(db), [
    { at: '2026-10-23T00:00:00.000Z', storeId: 'default', rows, layout: [[1, 1]] },
    { at: '2026-10-22T00:00:00.000Z', storeId: 'default', rows, layout: [[1, 0], [0, 1]] }
  ]);
});

test('한 행이라도 송장·등록·수량·수취 조건이 불확실하거나 서로 다른 작업에 속하면 주문 전체를 제외한다', t => {
  const { db, line } = setup(t);
  for (const [i, change] of [
    { decision: 'hold' }, { state: 'pending' }, { expected: { quantity: 2 } }, { expected: { address: '다른 주소' } },
    { status: { outboundReturn: true } }, { status: { trackingNumber: 'other' } }, { label: { valid: false } },
    { label: { internalId: 'other' } }, { otherLabels: [{ valid: true, trackingNumber: 'second' }] },
    { tracking: 'different' }, { runId: 2 }
  ].entries()) {
    line('order' + i, 1); line('order' + i, 2, change);
  }
  line('A', 1); line('A', 2);
  line('B', 1, { tracking: 'label-A' }); line('B', 2, { tracking: 'label-A' });
  line('C', 1); line('C', 2); line('C', 1, { runId: 2 }); line('C', 2, { runId: 2, state: 'unchecked' });
  assert.deepEqual(packingInvoiceHistory(db), []);
});

test('같은 네이버 주문 또는 상품주문이 현재 수집 이력에 하나라도 있으면 중복 학습하지 않는다', t => {
  const { db, line } = setup(t);
  for (const order of ['A', 'B', 'C']) { line(order, 1); line(order, 2); line(order, 3); }
  const intake = db.prepare(`INSERT INTO order_intake_items
    (provider,store,product_order_id,order_id,state,quantity,original_name,product_name,option_name,order_json,source_hash,source_method,first_seen_at,last_seen_at)
    VALUES (?, 'store', ?, ?, 'closed', 1, '', '', '', '{}', '', 'api', '', '')`);
  intake.run('naver', 'A-1', 'different');
  intake.run('naver', 'other', 'B');
  intake.run('coupang', 'C-1', 'C');
  assert.deepEqual(packingInvoiceHistory(db).map(example => example.layout), [[[1, 1, 1]]]);
});
