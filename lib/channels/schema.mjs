// 기존 송장 작업과 파일은 원본 하나를 공유한다. 판매처별 상태는 내부 주문 ID에 귀속한다.
export function initChannelSchema(db) {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='order_dispatch_completions'").get().sql;
  if (!sql.includes("'channel'")) {
    db.exec(`CREATE TABLE channel_completion_migration (
      dispatch_box_id INTEGER PRIMARY KEY REFERENCES order_dispatch_boxes(id) ON DELETE CASCADE,
      tracking_started_at TEXT NOT NULL, completed_at TEXT, source TEXT CHECK(source IN ('manual','naver','channel')),
      reason TEXT, naver_proof_json TEXT, CHECK((completed_at IS NULL) = (source IS NULL))
    );
    INSERT INTO channel_completion_migration SELECT dispatch_box_id,tracking_started_at,completed_at,source,reason,naver_proof_json
      FROM order_dispatch_completions;
    DROP TABLE order_dispatch_completions;
    ALTER TABLE channel_completion_migration RENAME TO order_dispatch_completions;
    CREATE INDEX order_dispatch_completion_time ON order_dispatch_completions(completed_at);`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS channel_box_proofs (
      box_id INTEGER PRIMARY KEY REFERENCES order_dispatch_boxes(id),
      run_id INTEGER NOT NULL REFERENCES invoice_runs(id), tracking_number TEXT NOT NULL, checked_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channel_jobs (
      request_id TEXT PRIMARY KEY, actor TEXT NOT NULL, fingerprint TEXT NOT NULL, created_at TEXT NOT NULL, result_json TEXT
    );
    CREATE TABLE IF NOT EXISTS channel_checks (
      run_id INTEGER NOT NULL REFERENCES invoice_runs(id), item_id INTEGER NOT NULL REFERENCES order_intake_items(id),
      account_id TEXT NOT NULL, basis TEXT NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL, checked_at TEXT NOT NULL,
      PRIMARY KEY(run_id,item_id)
    );
    CREATE TABLE IF NOT EXISTS channel_approvals (
      id TEXT PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES invoice_runs(id), actor TEXT NOT NULL,
      units_json TEXT NOT NULL, version TEXT NOT NULL, expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channel_submissions (
      id TEXT PRIMARY KEY, approval_id TEXT NOT NULL UNIQUE REFERENCES channel_approvals(id),
      run_id INTEGER NOT NULL REFERENCES invoice_runs(id), actor TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS channel_submission_run ON channel_submissions(run_id,created_at);
    CREATE TABLE IF NOT EXISTS channel_registration_files (
      id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES invoice_runs(id),
      account_id TEXT NOT NULL, filename TEXT NOT NULL, rows_json TEXT NOT NULL,
      sha256 TEXT NOT NULL, content BLOB NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      UNIQUE(run_id,account_id,sha256)
    );
    CREATE TABLE IF NOT EXISTS channel_attempts (
      submission_id TEXT NOT NULL REFERENCES channel_submissions(id),
      item_id INTEGER NOT NULL REFERENCES order_intake_items(id), account_id TEXT NOT NULL,
      unit_json TEXT NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL, attempted_at TEXT, result_at TEXT,
      response TEXT, PRIMARY KEY(submission_id,item_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS channel_item_lock ON channel_attempts(item_id) WHERE state = 'pending';
    CREATE TABLE IF NOT EXISTS channel_events (
      id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES order_intake_items(id),
      run_id INTEGER NOT NULL REFERENCES invoice_runs(id), actor TEXT NOT NULL, observed_at TEXT NOT NULL,
      state TEXT NOT NULL, reason TEXT NOT NULL, tracking_number TEXT NOT NULL, submission_id TEXT
    );
    CREATE INDEX IF NOT EXISTS channel_events_by_order ON channel_events(item_id,id);
  `);
  if (!db.prepare('PRAGMA table_info(channel_box_proofs)').all().some(column => column.name === 'partial_json')) {
    db.exec('ALTER TABLE channel_box_proofs ADD COLUMN partial_json TEXT');
  }
}
