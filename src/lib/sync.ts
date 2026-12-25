import { evaluateAlerts } from "./alerts";
import { ApiError } from "./api";
import { encryptSecret } from "./crypto";
import { type Db, isDemo, getDb } from "./db";
import { plaidConfig, syncWithPlaid } from "./plaid";
import { detectRecurringSchedules } from "./recurring";
import { seedDemo, seedDemoBudgets } from "./seed";
import { reclassify } from "./transactions";

const syncGlobal = globalThis as typeof globalThis & { financesSync?: Promise<unknown>; financesSyncTimer?: NodeJS.Timeout };
const day = 24 * 60 * 60 * 1000;

export function syncStatus(db: Db) {
  const state = db.prepare("SELECT last_synced_at, auto_sync_enabled, sync_mode FROM sync_state WHERE id=1").get() as {
    last_synced_at: string | null; auto_sync_enabled: number; sync_mode: string;
  };
  const items = db.prepare("SELECT item_id, institution_name, last_synced_at, status, product FROM plaid_items ORDER BY id").all();
  const config = plaidConfig(db);
  return {
    ...state, sync_mode: config?.mode ?? state.sync_mode, configured: !!config,
    config_source: config?.source ?? null, plaid_env: config?.mode ?? "sandbox",
    plaid_client_id: config?.source === "local" ? config.clientId : null,
    items, demo: isDemo(db),
  };
}

export function savePlaidConfig(db: Db, { clientId, secret, env }: Record<string, unknown>) {
  if (typeof clientId !== "string" || !clientId.trim()) throw new ApiError("Enter your Plaid Client ID.");
  if (secret !== undefined && typeof secret !== "string") throw new ApiError("Enter a valid Plaid Secret.");
  if (env !== "sandbox" && env !== "limited_production") throw new ApiError("Choose Test Mode or Real Accounts.");
  db.transaction(() => {
    const existing = db.prepare("SELECT secret FROM plaid_settings WHERE id=1").get() as { secret: string } | undefined;
    const nextSecret = secret?.trim();
    const storedSecret = nextSecret ? encryptSecret(nextSecret, db.name) : existing?.secret;
    if (!storedSecret) throw new ApiError("Enter your Plaid Secret.");
    if (db.prepare("SELECT 1 FROM plaid_items WHERE mode <> ? LIMIT 1").get(env)) {
      throw new ApiError("This mode does not match your linked accounts. Choose their current mode or disconnect them before switching.", 409);
    }
    db.prepare(`INSERT INTO plaid_settings (id, client_id, secret, env) VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET client_id=excluded.client_id, secret=excluded.secret,
      env=excluded.env, updated_at=CURRENT_TIMESTAMP`).run(clientId.trim(), storedSecret, env);
  }).immediate();
  return syncStatus(db);
}

export function clearPlaidConfig(db: Db) {
  db.prepare("DELETE FROM plaid_settings WHERE id=1").run();
  return syncStatus(db);
}

export function syncNow(db: Db) {
  if (!syncGlobal.financesSync) {
    syncGlobal.financesSync = syncWithPlaid(db).then(result => {
      db.prepare("UPDATE sync_state SET last_synced_at=?, sync_mode=? WHERE id=1").run(new Date().toISOString(), result.mode);
      if (result.items > result.failed && !isDemo(db)) detectRecurringSchedules(db);
      return { ...syncStatus(db), synced: result.synced, failed: result.failed };
    }).finally(async () => {
      try { await evaluateAlerts(db); }
      catch { console.error("Alerts could not be evaluated after sync."); }
      finally { delete syncGlobal.financesSync; }
    });
  }
  return syncGlobal.financesSync;
}

export function resetDemo(db: Db) {
  db.transaction(() => {
    db.prepare("DELETE FROM alerts WHERE source = 'demo'").run();
    db.prepare("DELETE FROM recurring_schedules WHERE source = 'demo'").run();
    db.prepare("DELETE FROM transactions WHERE source = 'demo'").run();
    db.prepare("DELETE FROM tags WHERE source = 'demo'").run();
    seedDemo(db);
    seedDemoBudgets(db);
    reclassify(db, "source = 'demo'");
    detectRecurringSchedules(db, "demo");
    if (isDemo(db)) db.prepare("UPDATE sync_state SET last_synced_at=NULL WHERE id=1").run();
  }).immediate();
  return syncStatus(db);
}

export function startDailySync() {
  if (syncGlobal.financesSyncTimer) return;
  const tick = async () => {
    try {
      const db = getDb();
      const state = syncStatus(db);
      if (state.auto_sync_enabled && (!state.last_synced_at || Date.now() - Date.parse(state.last_synced_at) >= day)) {
        await syncNow(db);
      } else await evaluateAlerts(db);
    } catch {
      // Institution failures are recorded on each item. Retry from the next scheduled tick.
    }
  };
  syncGlobal.financesSyncTimer = setInterval(() => void tick(), 60 * 60 * 1000);
  syncGlobal.financesSyncTimer.unref();
  setTimeout(() => void tick(), 15000).unref();
}
