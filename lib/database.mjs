import { attachPromptLog } from './llm-prompt-log.mjs';
import { initChannelCollection } from './channels/collection-refs.mjs';
import { initChannelSchema } from './channels/schema.mjs';
import { connectDatabase } from './database-connection.mjs';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { barcodeForName, initializeSkuCatalog } from './sku.mjs';
import { shippingAddressFromSource } from './shipping-contact.mjs';

export const intakeWorkDaySql = "COALESCE(work_date, date(first_seen_at, '+9 hours'))";
export const exchangeReturnHoldSql = "e.release_mode = 'after_return' AND e.recovery = 'pending'";

export const intakeSearchKey = value => String(value ?? '').normalize('NFC').trim().toLowerCase();

export function openDatabase(filename, key) {
  if (filename !== ':memory:') mkdirSync(path.dirname(filename), { recursive: true });
  const db = connectDatabase(filename, key);
  db.function('intake_text_key', { deterministic: true }, intakeSearchKey);
  db.function('intake_recipient_key', { deterministic: true }, source => {
    const name = shippingAddressFromSource(JSON.parse(source || '{}'))?.name;
    return intakeSearchKey(name);
  });
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS batches (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, file_count INTEGER NOT NULL,
      row_count INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      is_deleted INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sheets (
      id INTEGER PRIMARY KEY, batch_id INTEGER NOT NULL REFERENCES batches(id),
      source_file TEXT NOT NULL, source_sheet TEXT NOT NULL, raw_json TEXT NOT NULL,
      header_index INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS source_files (
      id INTEGER PRIMARY KEY, batch_id INTEGER NOT NULL REFERENCES batches(id),
      name TEXT NOT NULL, content BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rows (
      id INTEGER PRIMARY KEY, batch_id INTEGER NOT NULL REFERENCES batches(id),
      sheet_id INTEGER NOT NULL REFERENCES sheets(id), source_row INTEGER NOT NULL,
      original_name TEXT NOT NULL, product_name TEXT NOT NULL, option_name TEXT NOT NULL,
      generated_name TEXT NOT NULL DEFAULT '', cleaned_name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending', review_note TEXT NOT NULL DEFAULT '',
      is_deleted INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS row_revisions (
      id INTEGER PRIMARY KEY, row_id INTEGER NOT NULL REFERENCES rows(id),
      before_json TEXT NOT NULL, after_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS rows_batch ON rows(batch_id);
    CREATE INDEX IF NOT EXISTS row_revisions_row ON row_revisions(row_id, created_at);
    CREATE INDEX IF NOT EXISTS batches_created_at ON batches(created_at);
    CREATE TABLE IF NOT EXISTS llm_purposes (
      code TEXT PRIMARY KEY, name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS llm_calls (
      id INTEGER PRIMARY KEY, purpose_code TEXT NOT NULL REFERENCES llm_purposes(code),
      batch_id INTEGER REFERENCES batches(id), model TEXT NOT NULL, item_count INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'running', started_at TEXT NOT NULL,
      finished_at TEXT, usage_json TEXT, error_code TEXT
    );
    CREATE INDEX IF NOT EXISTS llm_calls_started_at ON llm_calls(started_at);
    CREATE TABLE IF NOT EXISTS app_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS order_intake_items (
      id INTEGER PRIMARY KEY, provider TEXT NOT NULL, store TEXT NOT NULL, product_order_id TEXT NOT NULL,
      order_id TEXT NOT NULL, state TEXT NOT NULL, quantity INTEGER NOT NULL,
      ordered_at TEXT, paid_at TEXT, original_name TEXT NOT NULL, product_name TEXT NOT NULL, option_name TEXT NOT NULL,
      order_json TEXT NOT NULL, source_hash TEXT NOT NULL, source_method TEXT NOT NULL,
      first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
      work_date TEXT, shipping_override_json TEXT, dispatch_hold INTEGER NOT NULL DEFAULT 0 CHECK (dispatch_hold IN (0, 1)),
      manual_canceled INTEGER NOT NULL DEFAULT 0 CHECK (manual_canceled IN (0, 1)),
      is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
      cleaned_name TEXT NOT NULL DEFAULT '', naming_status TEXT NOT NULL DEFAULT 'pending',
      naming_note TEXT NOT NULL DEFAULT '', naming_source TEXT NOT NULL DEFAULT '', naming_version TEXT NOT NULL DEFAULT '',
      sku_barcode TEXT, manual_sku_barcode TEXT, unit_cost_krw INTEGER, cost_effective_date TEXT,
      review_revision INTEGER NOT NULL DEFAULT 0, UNIQUE(provider, store, product_order_id)
    );
    CREATE INDEX IF NOT EXISTS order_intake_state ON order_intake_items(provider, state, store);
    CREATE INDEX IF NOT EXISTS order_intake_identity ON order_intake_items(provider, product_order_id);
    CREATE INDEX IF NOT EXISTS order_intake_name ON order_intake_items(original_name, option_name, naming_version);
    CREATE TABLE IF NOT EXISTS order_channel_status_history (
      id INTEGER PRIMARY KEY, order_item_id INTEGER NOT NULL REFERENCES order_intake_items(id),
      code TEXT NOT NULL, order_status TEXT NOT NULL DEFAULT '', claim_type TEXT NOT NULL DEFAULT '',
      claim_status TEXT NOT NULL DEFAULT '', claim_id TEXT NOT NULL DEFAULT '', remain_quantity INTEGER,
      changed_at TEXT, observed_at TEXT NOT NULL, evidence_key TEXT NOT NULL, UNIQUE(order_item_id,evidence_key)
    );
    CREATE INDEX IF NOT EXISTS order_channel_status_history_item ON order_channel_status_history(order_item_id, id);
    CREATE TABLE IF NOT EXISTS order_channel_status_current (
      order_item_id INTEGER PRIMARY KEY REFERENCES order_intake_items(id),
      history_id INTEGER NOT NULL REFERENCES order_channel_status_history(id),
      evidence_changed_at TEXT, observed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS work_audit (
      id INTEGER PRIMARY KEY, occurred_at TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE, trace_id TEXT,
      source TEXT NOT NULL CHECK (source IN ('web', 'discord', 'system')),
      actor_provider TEXT, actor_id TEXT, staff_id TEXT,
      action TEXT NOT NULL, outcome TEXT NOT NULL CHECK (outcome IN ('success', 'unchanged', 'partial', 'failed')),
      http_status INTEGER NOT NULL, reason_code TEXT, reason TEXT, details_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS work_audit_trace ON work_audit(trace_id) WHERE trace_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS work_audit_staff ON work_audit(staff_id, occurred_at) WHERE staff_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS work_audit_orders (
      event_id INTEGER NOT NULL REFERENCES work_audit(id), provider TEXT NOT NULL, store TEXT NOT NULL,
      product_order_id TEXT NOT NULL, order_id TEXT, order_item_id INTEGER, reason_code TEXT,
      PRIMARY KEY (event_id, provider, store, product_order_id)
    );
    CREATE INDEX IF NOT EXISTS work_audit_product_order ON work_audit_orders(product_order_id, event_id);
    CREATE INDEX IF NOT EXISTS work_audit_order ON work_audit_orders(order_id, event_id);
    CREATE TABLE IF NOT EXISTS order_intake_snapshots (
      id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES order_intake_items(id),
      source_method TEXT NOT NULL, source_json TEXT NOT NULL, recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS order_intake_snapshot_item ON order_intake_snapshots(item_id, id);
    CREATE TABLE IF NOT EXISTS order_intake_reviews (
      id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES order_intake_items(id),
      before_json TEXT NOT NULL, after_json TEXT NOT NULL, recorded_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS order_intake_syncs (
      provider TEXT NOT NULL, store TEXT NOT NULL, range_from TEXT, range_to TEXT, updated_at TEXT NOT NULL,
      PRIMARY KEY(provider, store)
    );
    CREATE TABLE IF NOT EXISTS order_packing_plans (
      id INTEGER PRIMARY KEY, created_at TEXT NOT NULL, closed_at TEXT,
      next_box_number INTEGER NOT NULL DEFAULT 1 CHECK (next_box_number > 0)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS order_packing_one_open_plan ON order_packing_plans((1)) WHERE closed_at IS NULL;
    CREATE TABLE IF NOT EXISTS order_packing_revisions (
      id INTEGER PRIMARY KEY, version_before TEXT NOT NULL, created_at TEXT NOT NULL,
      operation TEXT, undo_target INTEGER REFERENCES order_packing_revisions(id)
    );
    CREATE TABLE IF NOT EXISTS order_packing_boxes (
      id INTEGER PRIMARY KEY, created_revision INTEGER NOT NULL REFERENCES order_packing_revisions(id),
      removed_revision INTEGER REFERENCES order_packing_revisions(id), destination_hash TEXT,
      plan_id INTEGER REFERENCES order_packing_plans(id), display_number TEXT,
      restored_from_box_id INTEGER REFERENCES order_packing_boxes(id)
    );
    CREATE TABLE IF NOT EXISTS order_packing_box_delivery_revisions (
      revision_id INTEGER PRIMARY KEY REFERENCES order_packing_revisions(id),
      box_id INTEGER NOT NULL REFERENCES order_packing_boxes(id), shipping_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS order_packing_box_delivery_box ON order_packing_box_delivery_revisions(box_id, revision_id);
    CREATE TABLE IF NOT EXISTS order_packing_items (
      box_id INTEGER NOT NULL REFERENCES order_packing_boxes(id),
      order_item_id INTEGER NOT NULL REFERENCES order_intake_items(id), quantity INTEGER NOT NULL CHECK(quantity > 0),
      PRIMARY KEY(box_id, order_item_id)
    );
    CREATE INDEX IF NOT EXISTS order_packing_item_order ON order_packing_items(order_item_id);
    CREATE INDEX IF NOT EXISTS order_intake_packing_group ON order_intake_items(provider, store, order_id);
    CREATE TABLE IF NOT EXISTS packing_learning_cases (
      first_item_id INTEGER PRIMARY KEY REFERENCES order_intake_items(id),
      input_hash TEXT NOT NULL, item_ids TEXT NOT NULL, prediction_json TEXT, feedback_json TEXT,
      excluded INTEGER NOT NULL DEFAULT 0 CHECK(excluded IN (0, 1)), updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS packing_learning_models (
      day TEXT PRIMARY KEY, weights_json TEXT NOT NULL, metrics_json TEXT NOT NULL, promoted INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS packing_intake_decisions (
      first_item_id INTEGER PRIMARY KEY REFERENCES order_intake_items(id),
      recorded_at TEXT NOT NULL, status TEXT NOT NULL
        CHECK(status IN ('disabled', 'skipped', 'no_match', 'suggested', 'auto', 'failed')),
      model_version TEXT, items_json TEXT NOT NULL, prediction_json TEXT
    );
    CREATE TABLE IF NOT EXISTS order_dispatch_boxes (
      id INTEGER PRIMARY KEY, packing_box_id INTEGER UNIQUE REFERENCES order_packing_boxes(id),
      registered_at TEXT NOT NULL, recipient TEXT NOT NULL, contact_phone TEXT, contact_neighborhood TEXT, shipping_memo TEXT,
      shipping_json TEXT, dispatch_number TEXT, reverted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS order_dispatch_box_time ON order_dispatch_boxes(registered_at);
    CREATE TABLE IF NOT EXISTS shipping_ready_stock (
      work_date TEXT NOT NULL, group_key TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity >= 0),
      PRIMARY KEY(work_date, group_key)
    );
    CREATE TABLE IF NOT EXISTS shipping_additional_production (
      work_date TEXT NOT NULL, group_key TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity >= 0),
      group_json TEXT NOT NULL, PRIMARY KEY(work_date, group_key)
    );
    CREATE TABLE IF NOT EXISTS order_dispatch_completions (
      dispatch_box_id INTEGER PRIMARY KEY REFERENCES order_dispatch_boxes(id) ON DELETE CASCADE,
      tracking_started_at TEXT NOT NULL, completed_at TEXT,
      source TEXT CHECK(source IN ('manual', 'naver')), reason TEXT,
      CHECK((completed_at IS NULL) = (source IS NULL))
    );
    CREATE INDEX IF NOT EXISTS order_dispatch_completion_time ON order_dispatch_completions(completed_at);
    CREATE TABLE IF NOT EXISTS order_dispatch_manual_tracking (
      dispatch_box_id INTEGER PRIMARY KEY REFERENCES order_dispatch_boxes(id), carrier_code TEXT NOT NULL,
      carrier_name TEXT NOT NULL, tracking_number TEXT NOT NULL, linked_at TEXT NOT NULL, reason TEXT NOT NULL,
      UNIQUE(carrier_code, tracking_number)
    );
    CREATE TABLE IF NOT EXISTS naver_dispatch_schedule_runs (
      work_date TEXT PRIMARY KEY, started_at TEXT NOT NULL, finished_at TEXT,
      status TEXT NOT NULL CHECK(status IN ('running', 'succeeded', 'failed')),
      result_json TEXT, error_code TEXT
    );
    CREATE TABLE IF NOT EXISTS order_dispatch_items (
      dispatch_box_id INTEGER NOT NULL REFERENCES order_dispatch_boxes(id),
      order_item_id INTEGER NOT NULL REFERENCES order_intake_items(id),
      quantity INTEGER NOT NULL CHECK(quantity > 0), name TEXT NOT NULL, sku_barcode TEXT,
      provider TEXT NOT NULL, product_order_id TEXT NOT NULL, shipment_type TEXT NOT NULL,
      PRIMARY KEY(dispatch_box_id, order_item_id)
    );
    CREATE INDEX IF NOT EXISTS order_dispatch_item_order ON order_dispatch_items(order_item_id);
    CREATE TABLE IF NOT EXISTS order_exchanges (
      id INTEGER PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
      original_item_id INTEGER NOT NULL, original_box_id INTEGER NOT NULL,
      order_item_id INTEGER NOT NULL UNIQUE REFERENCES order_intake_items(id), reason TEXT NOT NULL,
      release_mode TEXT NOT NULL CHECK(release_mode IN ('after_return', 'ship_first')),
      recovery TEXT NOT NULL CHECK(recovery IN ('pending', 'received', 'not_required')),
      created_at TEXT NOT NULL, recovered_at TEXT, revision INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY(original_box_id, original_item_id) REFERENCES order_dispatch_items(dispatch_box_id, order_item_id)
    );
    CREATE INDEX IF NOT EXISTS order_exchanges_original ON order_exchanges(original_item_id, original_box_id);
    CREATE TABLE IF NOT EXISTS order_exchange_movements (
      id INTEGER PRIMARY KEY, exchange_id INTEGER NOT NULL REFERENCES order_exchanges(id),
      request_id TEXT NOT NULL, request_hash TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('price_received', 'price_refunded', 'shipping_received', 'shipping_refunded', 'outbound_shipping_cost', 'return_shipping_cost')),
      agreed_amount INTEGER NOT NULL CHECK(agreed_amount > 0),
      settled_amount INTEGER CHECK(settled_amount >= 0), settled_date TEXT,
      created_at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
      CHECK((settled_amount IS NULL) = (settled_date IS NULL)), UNIQUE(exchange_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS order_exchange_movements_date ON order_exchange_movements(settled_date);
    CREATE TABLE IF NOT EXISTS order_exchange_tracking (
      exchange_id INTEGER NOT NULL REFERENCES order_exchanges(id),
      dispatch_box_id INTEGER NOT NULL REFERENCES order_dispatch_boxes(id), tracking_number TEXT NOT NULL,
      evidence_json TEXT NOT NULL, recorded_at TEXT NOT NULL,
      PRIMARY KEY(exchange_id, dispatch_box_id)
    );
    CREATE TABLE IF NOT EXISTS order_dispatch_cancellations (
      dispatch_box_id INTEGER NOT NULL, order_item_id INTEGER NOT NULL,
      dispatch_state TEXT NOT NULL CHECK(dispatch_state IN ('ready', 'canceled', 'hold')),
      reason TEXT NOT NULL, unverified INTEGER NOT NULL DEFAULT 0,
      checked_at TEXT NOT NULL, query_started_at TEXT NOT NULL, evidence_changed_at TEXT,
      PRIMARY KEY(dispatch_box_id, order_item_id),
      FOREIGN KEY(dispatch_box_id, order_item_id) REFERENCES order_dispatch_items(dispatch_box_id, order_item_id)
    );
    CREATE TABLE IF NOT EXISTS invoice_runs (
      id INTEGER PRIMARY KEY, mall TEXT NOT NULL, store TEXT NOT NULL,
      carrier_name TEXT NOT NULL, carrier_code TEXT NOT NULL, fingerprint TEXT NOT NULL UNIQUE,
      legacy_signature TEXT NOT NULL, issues_json TEXT NOT NULL DEFAULT '[]',
      scope_json TEXT, generated_at TEXT, generated_file BLOB, generated_filename TEXT, draft_key TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      status_checked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS invoice_unpacked_history (
      id INTEGER PRIMARY KEY, box_id INTEGER NOT NULL REFERENCES order_dispatch_boxes(id),
      run_id INTEGER NOT NULL REFERENCES invoice_runs(id), tracking_number TEXT NOT NULL,
      set_at TEXT NOT NULL, expires_at TEXT NOT NULL, cleared_at TEXT,
      clear_source TEXT CHECK (clear_source IN ('manual', 'auto')),
      CHECK ((cleared_at IS NULL) = (clear_source IS NULL))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS invoice_unpacked_active_box ON invoice_unpacked_history(box_id) WHERE cleared_at IS NULL;
    CREATE INDEX IF NOT EXISTS invoice_unpacked_expiry ON invoice_unpacked_history(expires_at) WHERE cleared_at IS NULL;
    CREATE INDEX IF NOT EXISTS invoice_unpacked_history_box ON invoice_unpacked_history(box_id, id);
    CREATE TABLE IF NOT EXISTS invoice_files (
      id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES invoice_runs(id),
      kind TEXT NOT NULL, name TEXT NOT NULL, sha256 TEXT NOT NULL, content BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invoice_carrier_indexed_files (
      file_id INTEGER PRIMARY KEY REFERENCES invoice_files(id) ON DELETE CASCADE,
      readable INTEGER NOT NULL CHECK (readable IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS invoice_carrier_label_claims (
      file_id INTEGER NOT NULL REFERENCES invoice_files(id) ON DELETE CASCADE,
      carrier_code TEXT NOT NULL, tracking_number TEXT NOT NULL, internal_ref TEXT NOT NULL,
      PRIMARY KEY (file_id, carrier_code, tracking_number, internal_ref)
    );
    CREATE INDEX IF NOT EXISTS invoice_carrier_label_number
      ON invoice_carrier_label_claims(carrier_code, tracking_number, internal_ref);
    CREATE TABLE IF NOT EXISTS invoice_export_files (
      id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES invoice_runs(id),
      mode TEXT NOT NULL CHECK (mode IN ('pending', 'all')), product_order_ids_json TEXT NOT NULL,
      sha256 TEXT NOT NULL, content BLOB NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      UNIQUE (run_id, mode, sha256)
    );
    CREATE TABLE IF NOT EXISTS invoice_registration_downloads (
      mall TEXT NOT NULL, store TEXT NOT NULL, product_order_id TEXT NOT NULL,
      carrier_code TEXT NOT NULL, tracking_number TEXT NOT NULL, downloaded_at TEXT NOT NULL,
      PRIMARY KEY (mall, store, product_order_id, carrier_code, tracking_number)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS invoice_items (
      id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES invoice_runs(id),
      product_order_id TEXT NOT NULL, order_id TEXT NOT NULL, internal_id TEXT NOT NULL DEFAULT '',
      tracking_number TEXT NOT NULL DEFAULT '', expected_json TEXT NOT NULL,
      shipments_json TEXT NOT NULL, source_rows_json TEXT NOT NULL,
      decision TEXT NOT NULL DEFAULT 'hold', note TEXT NOT NULL DEFAULT '',
      registration_state TEXT NOT NULL DEFAULT 'unchecked', status_checked_at TEXT,
      status_json TEXT, UNIQUE(run_id, product_order_id)
    );
    CREATE INDEX IF NOT EXISTS invoice_items_internal ON invoice_items(internal_id);
    CREATE INDEX IF NOT EXISTS invoice_items_product ON invoice_items(product_order_id);
    CREATE TABLE IF NOT EXISTS invoice_revisions (
      id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES invoice_items(id),
      before_json TEXT NOT NULL, after_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS invoice_checks (
      id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES invoice_runs(id),
      started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL DEFAULT 'running',
      results_json TEXT, error TEXT
    );
    CREATE TABLE IF NOT EXISTS invoice_address_reviews (
      comparison_key TEXT PRIMARY KEY, verdict TEXT NOT NULL CHECK (verdict IN ('same', 'different', 'uncertain')),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS invoice_address_confirmations (
      comparison_key TEXT PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES invoice_runs(id), issue_key TEXT NOT NULL,
      confirmed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS dispatch_address_reviews (
      address_key TEXT PRIMARY KEY, verdict TEXT NOT NULL
        CHECK (verdict IN ('pass', 'not_address', 'incomplete_address', 'conflicting_address', 'postal_code_format', 'unavailable')),
      checked_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dispatch_address_confirmations (
      target_type TEXT NOT NULL CHECK (target_type IN ('box', 'order')), target_id INTEGER NOT NULL,
      address_key TEXT NOT NULL REFERENCES dispatch_address_reviews(address_key), reason TEXT NOT NULL, confirmed_at TEXT NOT NULL,
      PRIMARY KEY (target_type, target_id, address_key)
    );
    INSERT OR IGNORE INTO llm_purposes (code, name) VALUES ('product_names', '상품명 정리');
    INSERT OR IGNORE INTO llm_purposes (code, name) VALUES ('product_names_preview', '신규 주문현황 상품명 정리');
    INSERT OR IGNORE INTO llm_purposes (code, name) VALUES ('invoice_addresses', '송장 배송지 비교');
    INSERT OR IGNORE INTO llm_purposes (code, name) VALUES ('dispatch_addresses', '출고 전 배송지 검토');
    INSERT OR IGNORE INTO app_metadata (key, value)
      VALUES ('llm_tracking_started_at', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  `);
  const packingBoxColumns = new Set(db.prepare('PRAGMA table_info(order_packing_boxes)').all().map(column => column.name));
  for (const [name, definition] of Object.entries({ plan_id: 'INTEGER REFERENCES order_packing_plans(id)', display_number: 'TEXT',
    restored_from_box_id: 'INTEGER REFERENCES order_packing_boxes(id)' })) {
    if (!packingBoxColumns.has(name)) db.exec(`ALTER TABLE order_packing_boxes ADD COLUMN ${name} ${definition}`);
  }
  const packingRevisionColumns = new Set(db.prepare('PRAGMA table_info(order_packing_revisions)').all().map(column => column.name));
  for (const [name, definition] of Object.entries({ operation: 'TEXT', undo_target: 'INTEGER REFERENCES order_packing_revisions(id)' })) {
    if (!packingRevisionColumns.has(name)) db.exec(`ALTER TABLE order_packing_revisions ADD COLUMN ${name} ${definition}`);
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS order_packing_box_active_number ON order_packing_boxes(plan_id, display_number)
    WHERE plan_id IS NOT NULL AND removed_revision IS NULL;
    CREATE INDEX IF NOT EXISTS order_packing_box_plan ON order_packing_boxes(plan_id)`);
  const dispatchColumns = new Set(db.prepare('PRAGMA table_info(order_dispatch_boxes)').all().map(column => column.name));
  for (const name of ['contact_phone', 'contact_neighborhood', 'shipping_memo', 'shipping_json', 'dispatch_number', 'reverted_at']) {
    if (!dispatchColumns.has(name)) db.exec(`ALTER TABLE order_dispatch_boxes ADD COLUMN ${name} TEXT`);
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS order_dispatch_box_number ON order_dispatch_boxes(dispatch_number) WHERE dispatch_number IS NOT NULL;
    CREATE VIEW IF NOT EXISTS active_dispatch_boxes AS SELECT * FROM order_dispatch_boxes WHERE reverted_at IS NULL;
    CREATE VIEW IF NOT EXISTS active_dispatch_items AS SELECT i.* FROM order_dispatch_items i
      JOIN active_dispatch_boxes b ON b.id = i.dispatch_box_id;
  `);
  const completionColumns = new Set(db.prepare('PRAGMA table_info(order_dispatch_completions)').all().map(column => column.name));
  if (!completionColumns.has('naver_proof_json')) db.exec('ALTER TABLE order_dispatch_completions ADD COLUMN naver_proof_json TEXT');
  const invoiceColumns = new Set(db.prepare('PRAGMA table_info(invoice_runs)').all().map(column => column.name));
  for (const [name, definition] of [['scope_json', 'TEXT'], ['generated_at', 'TEXT'], ['generated_file', 'BLOB'],
    ['generated_filename', 'TEXT'], ['draft_key', "TEXT NOT NULL DEFAULT ''"]]) {
    if (!invoiceColumns.has(name)) db.exec(`ALTER TABLE invoice_runs ADD COLUMN ${name} ${definition}`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS invoice_runs_draft ON invoice_runs(draft_key, id)');
  for (const run of db.prepare("SELECT id, mall, store, carrier_code, scope_json FROM invoice_runs WHERE scope_json IS NOT NULL AND draft_key = ''").all()) {
    db.prepare('UPDATE invoice_runs SET draft_key = ? WHERE id = ?').run(
      invoiceDraftKey(db, run.mall, run.store, run.carrier_code, JSON.parse(run.scope_json).batchIds), run.id);
  }
  if (!db.prepare('PRAGMA table_info(sheets)').all().some(column => column.name === 'file_id')) {
    db.exec('ALTER TABLE sheets ADD COLUMN file_id INTEGER REFERENCES source_files(id)');
  }
  for (const table of ['batches', 'rows']) {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === 'is_deleted')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0`);
    }
  }
  const rowColumns = new Set(db.prepare('PRAGMA table_info(rows)').all().map(column => column.name));
  for (const [name, definition] of [
    ['name_source', "TEXT NOT NULL DEFAULT ''"],
    ['reused_from_row_id', 'INTEGER REFERENCES rows(id)'],
    ['name_updated_at', "TEXT NOT NULL DEFAULT ''"],
    ['naming_version', "TEXT NOT NULL DEFAULT ''"],
    ['sku_barcode', "TEXT NOT NULL DEFAULT ''"],
  ]) {
    if (!rowColumns.has(name)) db.exec(`ALTER TABLE rows ADD COLUMN ${name} ${definition}`);
  }
  const intakeColumns = new Set(db.prepare('PRAGMA table_info(order_intake_items)').all().map(column => column.name));
  for (const [name, definition] of [
    ['work_date', 'TEXT'], ['shipping_override_json', 'TEXT'],
    ['dispatch_hold', 'INTEGER NOT NULL DEFAULT 0 CHECK (dispatch_hold IN (0, 1))'],
    ['manual_canceled', 'INTEGER NOT NULL DEFAULT 0 CHECK (manual_canceled IN (0, 1))'],
    ['is_deleted', 'INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1))'],
  ]) {
    if (!intakeColumns.has(name)) db.exec(`ALTER TABLE order_intake_items ADD COLUMN ${name} ${definition}`);
  }
  if (!db.prepare('PRAGMA table_info(llm_calls)').all().some(column => column.name === 'cost_json')) {
    db.exec('ALTER TABLE llm_calls ADD COLUMN cost_json TEXT');
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS order_intake_work_day ON order_intake_items(${intakeWorkDaySql});
    CREATE INDEX IF NOT EXISTS rows_name_option ON rows(original_name, option_name);
    UPDATE rows SET name_source = CASE WHEN generated_name <> '' THEN 'ai' ELSE 'imported' END
      WHERE name_source = '' AND (generated_name <> '' OR cleaned_name <> '');
    UPDATE rows SET name_updated_at = COALESCE(
      (SELECT MAX(created_at) FROM row_revisions WHERE row_id = rows.id AND
        (json_extract(before_json, '$.cleanedName') IS NOT json_extract(after_json, '$.cleanedName')
         OR json_extract(before_json, '$.status') IS NOT json_extract(after_json, '$.status'))),
      (SELECT created_at FROM batches WHERE id = rows.batch_id))
      WHERE name_updated_at = '' AND cleaned_name <> '';
    CREATE TRIGGER IF NOT EXISTS rows_imported_name AFTER INSERT ON rows
      WHEN NEW.cleaned_name <> '' AND NEW.name_source = '' BEGIN
        UPDATE rows SET name_source = CASE WHEN NEW.generated_name <> '' THEN 'ai' ELSE 'imported' END,
          name_updated_at = (SELECT created_at FROM batches WHERE id = NEW.batch_id) WHERE id = NEW.id;
      END;
    UPDATE llm_calls SET status = 'failed', finished_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
      error_code = 'interrupted' WHERE status = 'running';
  `);
  transaction(db, () => { initializeSkuCatalog(db); syncSkuBarcodes(db); });
  db.exec(`CREATE TABLE IF NOT EXISTS sku_costs (
    barcode TEXT NOT NULL REFERENCES sku_products(barcode), effective_date TEXT NOT NULL,
    unit_cost_krw INTEGER NOT NULL CHECK (unit_cost_krw >= 0), created_at TEXT NOT NULL,
    PRIMARY KEY (barcode, effective_date)
  )`);
  transaction(db, () => {
    initChannelCollection(db);
    initChannelSchema(db);
  });
  if (key) attachPromptLog(db, filename, key);
  return db;
}

export function syncSkuBarcodes(db, batchId) {
  const records = db.prepare(`SELECT r.id, r.cleaned_name, r.sku_barcode FROM rows r JOIN batches b ON b.id=r.batch_id
    WHERE r.is_deleted=0 AND b.is_deleted=0${batchId === undefined ? '' : ' AND r.batch_id=?'}`)
    .all(...(batchId === undefined ? [] : [batchId]));
  const update = db.prepare('UPDATE rows SET sku_barcode=? WHERE id=?');
  for (const row of records) {
    const barcode = barcodeForName(row.cleaned_name, db) || '';
    if (barcode !== row.sku_barcode) update.run(barcode, row.id);
  }
}

export function invoiceDraftKey(db, mall, store, carrierCode, batchIds) {
  const dates = [...new Set(batchIds.map(id => db.prepare("SELECT date(created_at, '+9 hours') AS date FROM batches WHERE id = ?").get(id)?.date))].sort();
  return createHash('sha256').update(JSON.stringify([mall, store, carrierCode, dates])).digest('hex');
}

export function transaction(db, action) {
  const nested = db.isTransaction ?? db.inTransaction;
  db.exec(nested ? 'SAVEPOINT system0_transaction' : 'BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec(nested ? 'RELEASE system0_transaction' : 'COMMIT');
    return result;
  } catch (error) {
    db.exec(nested ? 'ROLLBACK TO system0_transaction; RELEASE system0_transaction' : 'ROLLBACK');
    throw error;
  }
}

export function listBatches(db, date) {
  let range;
  if (date !== undefined) {
    const midnight = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && !date.startsWith('0000')
      ? new Date(`${date}T00:00:00.000Z`) : new Date(NaN);
    if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== date) {
      throw new Error('작업 날짜는 실제 존재하는 날짜를 YYYY-MM-DD 형식으로 지정해 주세요.');
    }
    const start = midnight.getTime() - 9 * 60 * 60 * 1000;
    range = [new Date(start).toISOString(), new Date(start + 24 * 60 * 60 * 1000).toISOString()];
  }
  return db.prepare(`SELECT id, name, file_count AS fileCount, row_count AS rowCount,
    created_at AS createdAt FROM batches WHERE is_deleted = 0${range ? ' AND created_at >= ? AND created_at < ?' : ''}
    ORDER BY id DESC`).all(...(range || []));
}

export function batchDetail(db, id, running = false) {
  const batch = db.prepare(`SELECT id, name, file_count AS fileCount, row_count AS rowCount,
    created_at AS createdAt FROM batches WHERE id = ? AND is_deleted = 0`).get(id);
  if (!batch) return null;
  const rows = db.prepare(`SELECT r.id, r.original_name AS originalName,
    r.product_name AS productName, r.option_name AS optionName,
    r.generated_name AS generatedName, r.cleaned_name AS cleanedName,
    r.name_source AS nameSource, r.reused_from_row_id AS reusedFromRowId,
    r.naming_version AS namingVersion, NULLIF(r.sku_barcode, '') AS skuBarcode,
    r.status, r.review_note AS reviewNote, s.source_file AS sourceFile,
    s.source_sheet AS sourceSheet, r.source_row AS sourceRow
    FROM rows r JOIN sheets s ON s.id = r.sheet_id WHERE r.batch_id = ? AND r.is_deleted = 0 ORDER BY r.id`).all(id);
  const summary = { total: rows.length, pending: 0, review: 0, attention: 0, confirmed: 0 };
  for (const row of rows) summary[row.status]++;
  return { batch: { ...batch, running }, rows, summary };
}

export function deleteBatch(db, id) {
  const result = db.prepare('UPDATE batches SET is_deleted = 1 WHERE id = ? AND is_deleted = 0').run(id);
  if (!result.changes) throw new Error('작업을 찾을 수 없습니다.');
  return { deleted: true };
}

export function deleteRows(db, batchId, rowIds) {
  return transaction(db, () => deleteRowsInTransaction(db, batchId, rowIds));
}

export function deleteRowsInTransaction(db, batchId, rowIds) {
  if (!Array.isArray(rowIds) || !rowIds.length || rowIds.length > 10000
    || rowIds.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(rowIds).size !== rowIds.length) {
    throw new Error('삭제할 행의 번호가 잘못되었거나 중복되었습니다.');
  }
  const detail = batchDetail(db, batchId);
  if (!detail) throw new Error('작업을 찾을 수 없습니다.');
  const active = new Set(detail.rows.map(row => row.id));
  if (rowIds.some(id => !active.has(id))) throw new Error('현재 작업에 속하지 않거나 이미 삭제된 행이 포함되어 있습니다.');
  const update = db.prepare('UPDATE rows SET is_deleted = 1 WHERE id = ? AND batch_id = ? AND is_deleted = 0');
  for (const id of rowIds) update.run(id, batchId);
  db.prepare('UPDATE batches SET row_count = (SELECT count(*) FROM rows WHERE batch_id = ? AND is_deleted = 0) WHERE id = ?')
    .run(batchId, batchId);
  return batchDetail(db, batchId);
}
