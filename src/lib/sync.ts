import { evaluateAlerts } from "./alerts";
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
  const config = plaidConfig();
  return { ...state, sync_mode: config?.mode ?? state.sync_mode, configured: !!config, items, demo: isDemo(db) };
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
