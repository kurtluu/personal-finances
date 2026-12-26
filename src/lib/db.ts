import Database from "better-sqlite3";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canonicalCategory, detectCategory, detectKnownCategory } from "./categories";
import { cardCatalog } from "./card-catalog";
import { encryptSecret, isEncrypted } from "./crypto";
import { normalizeMerchantName } from "./merchants";
import { detectRecurringSchedules } from "./recurring";
import { backfillCardCatalog, seedDemo, seedDemoBudgets, seedCards, seedDemoEvents, seedDemoGoals, seedDemoHoldings, seedDemoStatements } from "./seed";
import { backfillUncategorized, matchReturns, reclassify } from "./transactions";

export type Db = Database.Database;

const transactionTable = (name: string) => `
CREATE TABLE IF NOT EXISTS ${name} (
  id INTEGER PRIMARY KEY AUTOINCREMENT, plaid_transaction_id TEXT UNIQUE, import_key TEXT UNIQUE,
  account_id INTEGER NOT NULL REFERENCES accounts(id), date TEXT NOT NULL,
  merchant_name TEXT NOT NULL, original_merchant_name TEXT, description TEXT NOT NULL, amount REAL NOT NULL,
  category TEXT NOT NULL, original_category TEXT NOT NULL, is_transfer INTEGER NOT NULL DEFAULT 0,
  is_cc_payment INTEGER NOT NULL DEFAULT 0, is_recurring INTEGER NOT NULL DEFAULT 0,
  is_pending INTEGER NOT NULL DEFAULT 0,
  card_id INTEGER REFERENCES credit_cards(id), estimated_points REAL NOT NULL DEFAULT 0,
  source TEXT NOT NULL, notes TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  category_override TEXT, transfer_override INTEGER, cc_payment_override INTEGER,
  hidden_by_rule INTEGER NOT NULL DEFAULT 0,
  is_uncategorized INTEGER NOT NULL DEFAULT 0,
  review_state TEXT NOT NULL DEFAULT 'new' CHECK(review_state IN ('new','historical','reviewed')),
  is_returned INTEGER NOT NULL DEFAULT 0, returned_override INTEGER, return_pair_id INTEGER
);`;

const transactionIndexes = `
CREATE INDEX IF NOT EXISTS transaction_date ON transactions(date);
CREATE INDEX IF NOT EXISTS transaction_account ON transactions(account_id);
`;

const eventSchema = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL CHECK(source IN ('demo','real')),
  name TEXT NOT NULL, start_date TEXT, end_date TEXT, notes TEXT,
  budget_amount REAL CHECK(budget_amount > 0)
);
CREATE TABLE IF NOT EXISTS event_transactions (
  transaction_id INTEGER PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS event_transactions_event ON event_transactions(event_id);
`;

const accountTable = (name: string) => `
CREATE TABLE IF NOT EXISTS ${name} (
  id INTEGER PRIMARY KEY, plaid_account_id TEXT UNIQUE, plaid_item_id TEXT,
  name TEXT NOT NULL, institution TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('checking','savings','credit','investment','cash','loan','property','other_asset','other_liability')),
  subtype TEXT, balance REAL, available_balance REAL, credit_limit REAL, mask TEXT,
  source TEXT NOT NULL, card_id INTEGER REFERENCES credit_cards(id),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);`;

const schema = `
${accountTable("accounts")}
CREATE TABLE IF NOT EXISTS credit_cards (
  id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, catalog_slug TEXT, name TEXT NOT NULL, issuer TEXT NOT NULL,
  annual_fee REAL NOT NULL, points_currency TEXT NOT NULL, cpp_cents REAL NOT NULL, cpp_edited INTEGER NOT NULL DEFAULT 0,
  manual_points_balance REAL NOT NULL DEFAULT 0, earning_rules_json TEXT NOT NULL,
  points_seeded INTEGER NOT NULL DEFAULT 0, earning_rules_edited INTEGER NOT NULL DEFAULT 0,
  quarterly_category TEXT, statement_credits_json TEXT NOT NULL, perks_json TEXT NOT NULL DEFAULT '[]', color TEXT NOT NULL
);
${transactionTable("transactions")}
${transactionIndexes}
CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL CHECK(source IN ('demo','real')),
  name TEXT NOT NULL, name_key TEXT NOT NULL, UNIQUE(source, name_key)
);
CREATE TABLE IF NOT EXISTS transaction_tags (
  transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (transaction_id, tag_id)
);
CREATE INDEX IF NOT EXISTS transaction_tag_filter ON transaction_tags(tag_id, transaction_id);
CREATE TABLE IF NOT EXISTS card_rule_overrides (
  card_id INTEGER NOT NULL REFERENCES credit_cards(id), category TEXT NOT NULL,
  rate REAL, cap_amount REAL, cap_period TEXT, fallback_rate REAL, is_activated INTEGER, is_capped INTEGER,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (card_id, category)
);
CREATE TABLE IF NOT EXISTS merchant_rules (
  id INTEGER PRIMARY KEY, pattern TEXT NOT NULL COLLATE NOCASE UNIQUE, category TEXT NOT NULL,
  hide_from_spending INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS net_worth_snapshots (
  id INTEGER PRIMARY KEY, month TEXT NOT NULL, assets REAL NOT NULL, liabilities REAL NOT NULL,
  net_worth REAL NOT NULL, source TEXT NOT NULL, UNIQUE(month, source)
);
CREATE TABLE IF NOT EXISTS sync_state (
  id INTEGER PRIMARY KEY CHECK(id=1), last_synced_at TEXT,
  auto_sync_enabled INTEGER NOT NULL DEFAULT 1,
  sync_mode TEXT NOT NULL DEFAULT 'demo' CHECK(sync_mode IN ('demo','sandbox','limited_production'))
);
CREATE TABLE IF NOT EXISTS plaid_settings (
  id INTEGER PRIMARY KEY CHECK(id=1), client_id TEXT NOT NULL, secret TEXT NOT NULL,
  env TEXT NOT NULL DEFAULT 'sandbox' CHECK(env IN ('sandbox','limited_production')),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS plaid_items (
  id INTEGER PRIMARY KEY, item_id TEXT NOT NULL UNIQUE, institution_name TEXT NOT NULL,
  access_token TEXT NOT NULL, cursor TEXT, last_synced_at TEXT, status TEXT NOT NULL DEFAULT 'linked',
  product TEXT NOT NULL, mode TEXT NOT NULL, last_error_code TEXT, last_error_at TEXT
);
CREATE TABLE IF NOT EXISTS auth_settings (
  id INTEGER PRIMARY KEY CHECK(id=1),
  enabled INTEGER NOT NULL DEFAULT 0,
  password_hash TEXT,
  session_secret TEXT,
  session_version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL CHECK(source IN ('demo','real')),
  dedupe_key TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL CHECK(type IN ('spending_spike','duplicate_charge','price_increase','credit_expiring','sync_error')),
  severity TEXT NOT NULL CHECK(severity IN ('info','warning','critical')),
  title TEXT NOT NULL, body TEXT NOT NULL, meta_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'unread' CHECK(status IN ('unread','read','dismissed')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, delivered_at TEXT, delivery_error TEXT, dismissed_at TEXT
);
CREATE INDEX IF NOT EXISTS alerts_inbox ON alerts(source, status, created_at);
CREATE TABLE IF NOT EXISTS alert_settings (
  source TEXT PRIMARY KEY CHECK(source IN ('demo','real')),
  spending_spike_enabled INTEGER NOT NULL DEFAULT 1, duplicate_charge_enabled INTEGER NOT NULL DEFAULT 1,
  price_increase_enabled INTEGER NOT NULL DEFAULT 1, credit_expiring_enabled INTEGER NOT NULL DEFAULT 1,
  sync_error_enabled INTEGER NOT NULL DEFAULT 1,
  spike_percent REAL NOT NULL DEFAULT 35, spike_min_dollars REAL NOT NULL DEFAULT 100,
  large_charge_dollars REAL NOT NULL DEFAULT 500,
  price_increase_percent REAL NOT NULL DEFAULT 5, price_increase_min_dollars REAL NOT NULL DEFAULT 2,
  credit_expiry_days INTEGER NOT NULL DEFAULT 14, sync_stale_hours INTEGER NOT NULL DEFAULT 48,
  cooldown_hours INTEGER NOT NULL DEFAULT 24,
  slack_enabled INTEGER NOT NULL DEFAULT 0, email_enabled INTEGER NOT NULL DEFAULT 0, push_enabled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS alert_deliveries (
  alert_id INTEGER NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK(channel IN ('slack','email','push')),
  PRIMARY KEY (alert_id, channel)
);
CREATE TABLE IF NOT EXISTS budget_settings (
  source TEXT PRIMARY KEY CHECK(source IN ('demo','real')),
  mode TEXT NOT NULL DEFAULT 'flex' CHECK(mode IN ('flex','category')),
  expected_income REAL, flex_target REAL, rollover_start_month TEXT
);
CREATE TABLE IF NOT EXISTS category_budgets (
  source TEXT NOT NULL CHECK(source IN ('demo','real')), category TEXT NOT NULL,
  bucket TEXT NOT NULL CHECK(bucket IN ('fixed','non_monthly','flex')),
  monthly_target REAL NOT NULL DEFAULT 0, rollover_enabled INTEGER NOT NULL DEFAULT 0,
  rollover_starting_balance REAL NOT NULL DEFAULT 0, PRIMARY KEY (source, category)
);
CREATE TABLE IF NOT EXISTS savings_goals (
  id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL CHECK(source IN ('demo','real')),
  name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'savings_goal' CHECK(kind IN ('savings_goal','sinking_fund')),
  target_amount REAL NOT NULL, target_date TEXT, account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  funding_mode TEXT NOT NULL DEFAULT 'allocated' CHECK(funding_mode IN ('allocated','full_balance')),
  allocated_amount REAL NOT NULL DEFAULT 0, monthly_contribution REAL NOT NULL DEFAULT 0, notes TEXT,
  archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS savings_goals_scope ON savings_goals(source, archived);
CREATE TABLE IF NOT EXISTS recurring_schedules (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL CHECK(source IN ('demo','real')),
  merchant_name TEXT NOT NULL COLLATE NOCASE, category TEXT NOT NULL,
  detected_merchant_name TEXT COLLATE NOCASE,
  renewal_anchor_day INTEGER CHECK(renewal_anchor_day BETWEEN 1 AND 31),
  kind TEXT NOT NULL DEFAULT 'subscription' CHECK(kind IN ('subscription','bill')),
  cadence TEXT NOT NULL CHECK(cadence IN ('weekly','biweekly','monthly','quarterly','annual')),
  amount REAL NOT NULL, previous_amount REAL, last_charged_date TEXT, next_renewal_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','canceled','ignored')),
  is_variable INTEGER NOT NULL DEFAULT 0, is_manual INTEGER NOT NULL DEFAULT 0,
  user_edited INTEGER NOT NULL DEFAULT 0, account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  notes TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(source, merchant_name)
);
CREATE TABLE IF NOT EXISTS projection_statements (
  card_account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  checking_account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  due_date TEXT NOT NULL, amount_cents INTEGER NOT NULL CHECK(amount_cents > 0)
);
CREATE TABLE IF NOT EXISTS securities (
  id INTEGER PRIMARY KEY, plaid_security_id TEXT UNIQUE, ticker TEXT, name TEXT NOT NULL,
  type TEXT, sector TEXT, is_cash_equivalent INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS holdings (
  id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  security_id INTEGER NOT NULL REFERENCES securities(id),
  quantity REAL NOT NULL, price REAL NOT NULL, value REAL NOT NULL, cost_basis REAL, price_as_of TEXT
);
CREATE INDEX IF NOT EXISTS holding_account ON holdings(account_id);
CREATE INDEX IF NOT EXISTS holding_security ON holdings(security_id);
`;

const globalDb = globalThis as typeof globalThis & { financesDb?: Db };

function preventTransactionIdReuse(db: Db) {
  const { sql } = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='transactions'").get() as { sql: string };
  if (/\bAUTOINCREMENT\b/i.test(sql)) return;
  db.exec(transactionTable("transactions_with_sequence"));
  const columns = db.prepare("SELECT name FROM pragma_table_info('transactions_with_sequence')").pluck().all().join(", ");
  db.exec(`
    INSERT INTO transactions_with_sequence (${columns}) SELECT ${columns} FROM transactions;
    CREATE TEMP TABLE saved_transaction_tags AS SELECT transaction_id, tag_id FROM transaction_tags;
    CREATE TEMP TABLE saved_event_transactions AS SELECT transaction_id, event_id FROM event_transactions;
    DROP TABLE transactions;
    ALTER TABLE transactions_with_sequence RENAME TO transactions;
    INSERT INTO transaction_tags (transaction_id, tag_id) SELECT transaction_id, tag_id FROM saved_transaction_tags;
    INSERT INTO event_transactions (transaction_id, event_id) SELECT transaction_id, event_id FROM saved_event_transactions;
    DROP TABLE saved_transaction_tags;
    DROP TABLE saved_event_transactions;
    ${transactionIndexes}
  `);
}

function backfillGasStations(db: Db) {
  db.function("is_gas_purchase", { deterministic: true }, (text: string, amount: number, hint: string) => {
    const saved = canonicalCategory(hint);
    return Number(saved !== "Income" && saved !== "Transfer" && detectCategory(text, amount, hint) === "Gas");
  });
  const changed = db.prepare(`UPDATE transactions SET original_category='Gas'
    WHERE original_category <> 'Gas' AND category_override IS NULL AND is_transfer=0 AND is_cc_payment=0
    AND category <> 'Utilities'
    AND is_gas_purchase(merchant_name || ' ' || description, amount, original_category)
    RETURNING id`).all() as { id: number }[];
  if (!changed.length) return;
  const ids = JSON.stringify(changed.map(({ id }) => id));
  const condition = "id IN (SELECT value FROM json_each(?))";
  reclassify(db, condition, [ids]);
  db.prepare(`UPDATE transactions SET is_recurring=(category='Subscriptions') WHERE category<>'AI' AND ${condition}`).run(ids);
}

function backfillMerchantNames(db: Db) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('transactions') WHERE name='original_merchant_name'").get()) {
    db.exec("ALTER TABLE transactions ADD COLUMN original_merchant_name TEXT");
  }
  db.function("normalize_merchant_name", { deterministic: true }, normalizeMerchantName);
  const changed = db.prepare(`UPDATE transactions
    SET original_merchant_name=merchant_name, merchant_name=normalize_merchant_name(merchant_name)
    WHERE merchant_name <> normalize_merchant_name(merchant_name)
    RETURNING id`).all() as { id: number }[];
  if (!changed.length) return;
  const ids = JSON.stringify(changed.map(({ id }) => id));
  reclassify(db, "id IN (SELECT value FROM json_each(?))", [ids]);
}

function migrateEducation(db: Db) {
  if (Number(db.pragma("user_version", { simple: true })) >= 3) return false;
  db.function("is_education_purchase", { deterministic: true },
    (merchant: string, description: string, amount: number, hint: string) =>
      Number(detectKnownCategory(merchant, amount, hint, description) === "Education"));
  const matching = db.prepare(`SELECT id FROM transactions
    WHERE category_override IS NULL AND is_transfer=0 AND is_cc_payment=0
    AND category NOT IN ('Transfer', 'Income') AND original_category NOT IN ('Transfer', 'Income')
    AND is_education_purchase(COALESCE(original_merchant_name, merchant_name), description, amount, original_category)`).all() as { id: number }[];
  if (matching.length) {
    const ids = JSON.stringify(matching.map(({ id }) => id));
    const condition = "id IN (SELECT value FROM json_each(?))";
    reclassify(db, condition, [ids]);
  }
  db.pragma("user_version = 3");
  return matching.length > 0;
}

function migrateAITransactions(db: Db) {
  if (Number(db.pragma("user_version", { simple: true })) >= 4) return false;
  db.function("is_ai_purchase", { deterministic: true },
    (merchant: string, description: string, amount: number, hint: string) =>
      Number(detectKnownCategory(merchant, amount, hint, description) === "AI"));
  const ids = db.prepare(`SELECT id FROM transactions
    WHERE category_override IS NULL AND is_transfer=0 AND is_cc_payment=0
    AND category NOT IN ('Transfer', 'Income') AND original_category NOT IN ('Transfer', 'Income')
    AND is_ai_purchase(COALESCE(original_merchant_name, merchant_name), description, amount, original_category)`).pluck().all();
  if (ids.length) reclassify(db, "id IN (SELECT value FROM json_each(?))", [JSON.stringify(ids)]);
  db.pragma("user_version = 4");
  return ids.length > 0;
}

function migrateAccountTypes(db: Db) {
  const needsMigration = () => {
    const table = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='accounts'").get() as { sql: string } | undefined;
    return table && !table.sql.includes("'loan'");
  };
  if (!needsMigration()) return;
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      if (!needsMigration()) return;
      const columns = "id, plaid_account_id, plaid_item_id, name, institution, type, subtype, balance, available_balance, credit_limit, mask, source, card_id, updated_at";
      db.exec(`${accountTable("accounts_new")}
        INSERT INTO accounts_new (${columns}) SELECT ${columns} FROM accounts;
        DROP TABLE accounts;
        ALTER TABLE accounts_new RENAME TO accounts;`);
      if ((db.pragma("foreign_key_check") as unknown[]).length) {
        throw new Error("Account migration failed foreign key verification.");
      }
    }).immediate();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}

function migratePlaintextSecrets(db: Db, path: string) {
  let migrated = false;
  const settings = db.prepare("SELECT secret FROM plaid_settings WHERE id=1").get() as { secret: string } | undefined;
  if (settings && !isEncrypted(settings.secret)) {
    db.prepare("UPDATE plaid_settings SET secret=? WHERE id=1").run(encryptSecret(settings.secret, path));
    migrated = true;
  }
  const items = db.prepare("SELECT id, access_token FROM plaid_items").all() as { id: number; access_token: string }[];
  const update = db.prepare("UPDATE plaid_items SET access_token=? WHERE id=?");
  for (const item of items) {
    if (!isEncrypted(item.access_token)) {
      update.run(encryptSecret(item.access_token, path), item.id);
      migrated = true;
    }
  }
  return migrated;
}

export function getDb(): Db {
  if (globalDb.financesDb) return globalDb.financesDb;
  const path = resolve(process.env.FINANCES_DB_PATH || "data/finances.db");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new Database(path);
  chmodSync(path, 0o600);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("secure_delete = ON");
  migrateAccountTypes(db);
  const secretsMigrated = db.transaction(() => {
    const hasRecurring = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recurring_schedules'").get();
    const hasStatements = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projection_statements'").get();
    const hasHoldings = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='holdings'").get();
    const hasGoals = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='savings_goals'").get();
    const hasEvents = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").get();
    db.exec(schema);
    db.prepare("INSERT OR IGNORE INTO auth_settings (id) VALUES (1)").run();
    const secretsMigrated = migratePlaintextSecrets(db, path);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('transactions') WHERE name='review_state'").get()) {
      db.exec(`ALTER TABLE transactions ADD COLUMN review_state TEXT NOT NULL DEFAULT 'new'
        CHECK(review_state IN ('new','historical','reviewed'));
        UPDATE transactions SET review_state='historical';`);
    }
    const needsCategoryBackfill = !db.prepare("SELECT 1 FROM pragma_table_info('transactions') WHERE name='is_uncategorized'").get();
    if (needsCategoryBackfill) {
      db.exec("ALTER TABLE transactions ADD COLUMN is_uncategorized INTEGER NOT NULL DEFAULT 0");
    }
    const needsReturnBackfill = !db.prepare("SELECT 1 FROM pragma_table_info('transactions') WHERE name='is_returned'").get();
    if (needsReturnBackfill) {
      db.exec(`ALTER TABLE transactions ADD COLUMN is_returned INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE transactions ADD COLUMN returned_override INTEGER;
        ALTER TABLE transactions ADD COLUMN return_pair_id INTEGER;`);
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('transactions') WHERE name='is_pending'").get()) {
      db.exec("ALTER TABLE transactions ADD COLUMN is_pending INTEGER NOT NULL DEFAULT 0");
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('recurring_schedules') WHERE name='detected_merchant_name'").get()) {
      db.exec("ALTER TABLE recurring_schedules ADD COLUMN detected_merchant_name TEXT COLLATE NOCASE");
      db.exec("UPDATE recurring_schedules SET detected_merchant_name=merchant_name WHERE is_manual=0");
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('recurring_schedules') WHERE name='renewal_anchor_day'").get()) {
      db.exec("ALTER TABLE recurring_schedules ADD COLUMN renewal_anchor_day INTEGER CHECK(renewal_anchor_day BETWEEN 1 AND 31)");
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('credit_cards') WHERE name='points_seeded'").get()) {
      db.exec("ALTER TABLE credit_cards ADD COLUMN points_seeded INTEGER NOT NULL DEFAULT 0");
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('credit_cards') WHERE name='catalog_slug'").get()) {
      db.exec("ALTER TABLE credit_cards ADD COLUMN catalog_slug TEXT");
      db.prepare("UPDATE credit_cards SET catalog_slug=slug WHERE slug IN (SELECT value FROM json_each(?))")
        .run(JSON.stringify(cardCatalog.map(card => card.slug)));
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('credit_cards') WHERE name='earning_rules_edited'").get()) {
      db.exec("ALTER TABLE credit_cards ADD COLUMN earning_rules_edited INTEGER NOT NULL DEFAULT 0");
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('credit_cards') WHERE name='perks_json'").get()) {
      db.exec("ALTER TABLE credit_cards ADD COLUMN perks_json TEXT NOT NULL DEFAULT '[]'");
      backfillCardCatalog(db);
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('credit_cards') WHERE name='cpp_edited'").get()) {
      db.exec("ALTER TABLE credit_cards ADD COLUMN cpp_edited INTEGER NOT NULL DEFAULT 0");
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('plaid_items') WHERE name='last_error_code'").get()) {
      db.exec("ALTER TABLE plaid_items ADD COLUMN last_error_code TEXT");
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('plaid_items') WHERE name='last_error_at'").get()) {
      db.exec("ALTER TABLE plaid_items ADD COLUMN last_error_at TEXT");
    }
    db.exec(eventSchema);
    if (db.prepare("INSERT OR IGNORE INTO sync_state (id) VALUES (1)").run().changes) {
      seedCards(db);
      seedDemo(db);
    } else {
      if (!hasStatements) seedDemoStatements(db);
      if (!hasHoldings) seedDemoHoldings(db);
      if (!hasGoals) seedDemoGoals(db);
      if (!hasEvents) seedDemoEvents(db);
    }
    if (!db.prepare("SELECT 1 FROM budget_settings WHERE source='demo'").get()) seedDemoBudgets(db);
    backfillGasStations(db);
    backfillMerchantNames(db);
    const educationMigrated = migrateEducation(db);
    const aiMigrated = migrateAITransactions(db);
    if (needsCategoryBackfill) backfillUncategorized(db);
    preventTransactionIdReuse(db);
    const returnsChanged = matchReturns(db);
    if (!hasRecurring || needsReturnBackfill || returnsChanged || educationMigrated || aiMigrated) detectRecurringSchedules(db);
    return secretsMigrated;
  }).immediate();
  if (secretsMigrated) db.pragma("wal_checkpoint(TRUNCATE)");
  globalDb.financesDb = db;
  return db;
}

export function isDemo(db: Db) {
  return !db.prepare("SELECT 1 FROM accounts WHERE source != 'demo' LIMIT 1").get();
}

export function catalogCardId(db: Db, slug: string) {
  return db.prepare("SELECT id FROM credit_cards WHERE catalog_slug=? ORDER BY id LIMIT 1").pluck().get(slug) as number | undefined;
}

// Some banks name every card "CREDIT CARD"; prefer the matched rewards card's name.
export function accountName(table: string) {
  return `CASE WHEN upper(${table}.name)='CREDIT CARD'
    THEN COALESCE((SELECT name FROM credit_cards WHERE id=${table}.card_id), ${table}.name) ELSE ${table}.name END`;
}

export function accountNameWithMask(table: string) {
  return `${accountName(table)} || CASE WHEN upper(${table}.name)='CREDIT CARD'
    THEN COALESCE(' •••• ' || ${table}.mask, '') ELSE '' END`;
}

export function dataScope(isDemoData: boolean) {
  return isDemoData ? "source = 'demo'" : "source <> 'demo'";
}

export const visibleSpending = "is_transfer = 0 AND is_cc_payment = 0 AND hidden_by_rule = 0 AND is_returned = 0 AND category <> 'Income'";
