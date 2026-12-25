import { ApiError } from "./api";
import type { StatementCredit } from "./cards";
import { dataScope, isDemo, visibleSpending, type Db } from "./db";
import { normalizeMerchantName } from "./merchants";
import { configuredChannels, notificationChannels, sendNotification } from "./notifications";

export type AlertSource = "demo" | "real";
export type AlertStatus = "unread" | "read" | "dismissed";
const detectors = ["spending_spike", "duplicate_charge", "price_increase", "credit_expiring", "sync_error"] as const;
export type AlertType = typeof detectors[number];
const toggles = [
  "spending_spike_enabled", "duplicate_charge_enabled", "price_increase_enabled", "credit_expiring_enabled",
  "sync_error_enabled", "slack_enabled", "email_enabled", "push_enabled",
] as const;
const limits = {
  spike_percent: [0, 10000], spike_min_dollars: [0, 10000000], large_charge_dollars: [0.01, 10000000],
  price_increase_percent: [0, 10000], price_increase_min_dollars: [0, 10000000],
  credit_expiry_days: [1, 365], sync_stale_hours: [1, 8760], cooldown_hours: [1, 8760],
} as const;
type Threshold = keyof typeof limits;
export type AlertSettings = Record<typeof toggles[number], boolean> & Record<Threshold, number>;
type SettingsRow = Record<typeof toggles[number], number> & Record<Threshold, number>;
type Candidate = { type: AlertType; key: (string | number)[]; severity: "info" | "warning" | "critical";
  title: string; body: string; meta: Record<string, unknown> };
export type Alert = Pick<Candidate, "type" | "severity" | "title" | "body"> & {
  id: number; status: AlertStatus; created_at: string; delivered_at: string | null;
  delivery_error: string | null; dismissed_at: string | null;
};
type Context = { db: Db; source: AlertSource; settings: AlertSettings; now: Date };
const day = 86_400_000;
const hour = 3_600_000;
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const date = (value: Date | number) => new Date(value).toISOString().slice(0, 10);
const monthBoundary = (now: Date, offset: number, day = 1) => date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, day));
const spendWhere = (source: AlertSource) => `${dataScope(source === "demo")} AND ${visibleSpending} AND amount > 0`;
const excludesReturned = `NOT EXISTS (SELECT 1 FROM transactions t WHERE t.is_returned=1 AND (
  t.id=json_extract(alerts.meta_json, '$.transactionId') OR
  t.id IN (SELECT value FROM json_each(alerts.meta_json, '$.transactionIds'))
))`;
const merchantKey = (name: string) => normalizeMerchantName(name).trim().replace(/\s+/g, " ").toLowerCase();

export function alertSource(db: Db): AlertSource {
  // An institution may fail its very first sync before it has any imported accounts.
  return !isDemo(db) || db.prepare("SELECT 1 FROM plaid_items LIMIT 1").get() ? "real" : "demo";
}

export function getAlertSettings(db: Db, source: AlertSource): AlertSettings {
  db.prepare("INSERT INTO alert_settings (source) VALUES (?) ON CONFLICT(source) DO NOTHING").run(source);
  const row = db.prepare(`SELECT ${[...toggles, ...Object.keys(limits)].join(", ")} FROM alert_settings WHERE source=?`).get(source) as SettingsRow;
  const enabled = Object.fromEntries(toggles.map(key => [key, Boolean(row[key])])) as Record<typeof toggles[number], boolean>;
  return { ...row, ...enabled };
}

export function updateAlertSettings(db: Db, source: AlertSource, body: Record<string, unknown>) {
  const entries = Object.entries(body).map(([key, value]): [string, number] => {
    if (toggles.some(toggle => toggle === key)) {
      if (typeof value !== "boolean") throw new ApiError(`${key} must be true or false.`);
      return [key, Number(value)];
    }
    if (!Object.hasOwn(limits, key)) throw new ApiError(`Unknown alert setting: ${key}.`);
    const [min, max] = limits[key as Threshold];
    const whole = key.endsWith("_days") || key.endsWith("_hours");
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (whole && !Number.isInteger(value))) {
      throw new ApiError(`${key} must be ${whole ? "a whole number" : "a number"} from ${min} to ${max}.`);
    }
    return [key, value];
  });
  return db.transaction(() => {
    getAlertSettings(db, source);
    if (entries.length) db.prepare(`UPDATE alert_settings SET ${entries.map(([key]) => `${key}=?`).join(", ")} WHERE source=?`)
      .run(...entries.map(([, value]) => value), source);
    return getAlertSettings(db, source);
  }).immediate();
}

export function spendingSpikes({ db, source, settings, now }: Context): Candidate[] {
  const month = monthBoundary(now, 0);
  const today = date(now);
  const categories = db.prepare(`SELECT category,
    ROUND(SUM(CASE WHEN date >= @month THEN amount ELSE 0 END), 2) AS current,
    ROUND(SUM(CASE WHEN date < @month THEN amount ELSE 0 END) / 3, 2) AS average,
    json_group_array(DISTINCT account_id) AS accountIds
    FROM transactions WHERE ${spendWhere(source)} AND date BETWEEN @start AND @today
    GROUP BY category ORDER BY category`).all({ month, start: monthBoundary(now, -3), today }) as
    { category: string; current: number; average: number; accountIds: string }[];
  const spending: Candidate[] = categories.flatMap(({ category, current, average, accountIds }) => {
    const increase = Math.round((current - average) * 100) / 100;
    if (increase <= 0 || increase < settings.spike_min_dollars || increase * 100 < average * settings.spike_percent) return [];
    return [{ type: "spending_spike", key: [month, category], severity: "warning", title: `${category} spending is up`,
      body: `You’ve spent ${dollars.format(current)} this month compared with your prior three-month average of ${dollars.format(average)}.`,
      meta: { category, current, average, month, accountIds: JSON.parse(accountIds) as number[] } }];
  });
  const recent = db.prepare(`SELECT id, account_id, date, merchant_name, amount FROM transactions
    WHERE ${spendWhere(source)} AND date BETWEEN ? AND ? AND amount >= ? ORDER BY date, id`)
    .all(date(now.getTime() - 6 * day), today, settings.large_charge_dollars) as
    { id: number; account_id: number; date: string; merchant_name: string; amount: number }[];
  return spending.concat(recent.map(charge => {
    const chargeKey = JSON.stringify([charge.account_id, merchantKey(charge.merchant_name), charge.amount]);
    return { type: "spending_spike", key: ["large", charge.id], severity: "warning",
      title: `Unusually large charge at ${charge.merchant_name}`,
      body: `${dollars.format(charge.amount)} was charged on ${charge.date}.`,
      meta: { transactionId: charge.id, chargeKey, chargeDate: charge.date, accountId: charge.account_id } };
  }));
}

export function duplicateCharges({ db, source, now }: Context): Candidate[] {
  type Charge = { id: number; account_id: number; date: string; merchant_name: string; amount: number };
  const rows = db.prepare(`SELECT id, account_id, date, merchant_name, amount FROM transactions
    WHERE ${spendWhere(source)} AND date <= ? ORDER BY date, id`).all(date(now)) as Charge[];
  const prior = new Map<string, Charge>();
  const matches: Candidate[] = [];
  for (const charge of rows) {
    const merchant = merchantKey(charge.merchant_name);
    if (!merchant) continue;
    const key = JSON.stringify([charge.account_id, merchant, charge.amount]);
    const previous = prior.get(key);
    if (previous && Date.parse(charge.date) - Date.parse(previous.date) <= 3 * day) {
      matches.push({ type: "duplicate_charge", key: [charge.id], severity: "warning", title: `Possible duplicate: ${charge.merchant_name}`,
        body: `Two charges of ${dollars.format(charge.amount)} posted to the same account on ${previous.date} and ${charge.date}.`,
        meta: { transactionIds: [previous.id, charge.id], accountId: charge.account_id } });
    }
    prior.set(key, charge);
  }
  return matches;
}

export function priceIncreases({ db, source, settings }: Context): Candidate[] {
  const rows = db.prepare(`SELECT id, account_id, merchant_name, kind, amount, previous_amount, last_charged_date
    FROM recurring_schedules WHERE source=? AND status='active' AND amount > previous_amount ORDER BY id`)
    .all(source) as { id: number; account_id: number | null; merchant_name: string; kind: string; amount: number; previous_amount: number; last_charged_date: string | null }[];
  return rows.flatMap(({ id, account_id, merchant_name, kind, amount, previous_amount, last_charged_date }) => {
    const increase = Math.round((amount - previous_amount) * 100) / 100;
    if (increase < settings.price_increase_min_dollars &&
      (previous_amount <= 0 || increase * 100 < previous_amount * settings.price_increase_percent)) return [];
    return [{ type: "price_increase", key: [id, last_charged_date ?? "", previous_amount, amount], severity: "info",
      title: `${merchant_name} price increased`,
      body: `Your ${kind} went from ${dollars.format(previous_amount)} to ${dollars.format(amount)}.`, meta: { scheduleId: id, accountId: account_id } }];
  });
}

export function expiringCredits({ db, settings, now }: Context): Candidate[] {
  const today = Date.parse(date(now));
  const month = now.getUTCMonth();
  const year = now.getUTCFullYear();
  const cards = db.prepare("SELECT id, name, statement_credits_json FROM credit_cards ORDER BY id").all() as
    { id: number; name: string; statement_credits_json: string }[];
  return cards.flatMap(card => (JSON.parse(card.statement_credits_json) as StatementCredit[]).flatMap(credit => {
    const cadence = credit.cadence?.toLowerCase();
    let expiry = credit.expiresOn?.trim();
    let expected = credit.amount;
    let periodAmount = credit.amount;
    let window = settings.credit_expiry_days;
    if (!expiry) {
      if (/\banniversary\b/i.test(credit.notes ?? "")) return [];
      if (cadence === "monthly") {
        expiry = monthBoundary(now, 1, 0);
        periodAmount = credit.amount / 12;
        expected = periodAmount * (month + 1);
        window = 5;
      } else if (cadence === "semiannual") {
        expiry = date(Date.UTC(year, month < 6 ? 6 : 12, 0));
        periodAmount = credit.amount / 2;
        expected = periodAmount * (month < 6 ? 1 : 2);
      } else if (cadence === "annual") expiry = date(Date.UTC(year, 12, 0));
      else return [];
    }
    const remaining = Math.round(Math.min(expected - credit.used, periodAmount) * 100) / 100;
    const days = (Date.parse(expiry) - today) / day;
    if (!Number.isFinite(days) || days < 0 || days > window || remaining <= 0) return [];
    return [{ type: "credit_expiring", key: [card.id, credit.name, expiry], severity: "info", title: `${credit.name} expires soon`,
      body: `You have ${dollars.format(remaining)} left toward your credit on ${card.name} before ${expiry}.`,
      meta: { cardId: card.id, credit: credit.name, expiresOn: expiry } }];
  }));
}

export function syncErrors({ db, source, settings, now }: Context): Candidate[] {
  if (source === "demo") return [];
  const state = db.prepare("SELECT auto_sync_enabled FROM sync_state WHERE id=1").get() as { auto_sync_enabled: number };
  const items = db.prepare("SELECT item_id, institution_name, status, last_synced_at FROM plaid_items ORDER BY id").all() as
    { item_id: string; institution_name: string; status: string; last_synced_at: string | null }[];
  return items.flatMap(item => {
    const status = item.status === "reconnect_required" || item.status === "sync_error" ? item.status :
      state.auto_sync_enabled && item.last_synced_at &&
      Date.parse(item.last_synced_at) < now.getTime() - settings.sync_stale_hours * hour ? "stale" : null;
    if (!status) return [];
    return [{ type: "sync_error", key: [item.item_id, status], severity: status === "reconnect_required" ? "critical" : "warning",
      title: `${item.institution_name}: ${status === "reconnect_required" ? "reconnect required" : status === "stale" ? "sync overdue" : "sync failed"}`,
      body: status === "reconnect_required" ? "Reconnect the institution from Import & Sync to resume updates."
        : status === "stale" ? `This institution has not synced for over ${settings.sync_stale_hours} hours.`
          : "Plaid could not sync this institution. Review the connection in Import & Sync.",
      meta: { status, itemId: item.item_id } }];
  });
}

const detect = [spendingSpikes, duplicateCharges, priceIncreases, expiringCredits, syncErrors];
const deliveryRuns = new WeakMap<Db, Promise<void>>();

async function deliverPending(db: Db, settings: AlertSettings, now: Date, fetchImpl?: typeof fetch) {
  const configured = configuredChannels();
  const channels = notificationChannels.filter(channel => configured[channel] && settings[`${channel}_enabled`]);
  if (!channels.length) return;
  const pending = db.prepare("SELECT id FROM alerts WHERE source='real' AND delivered_at IS NULL AND status<>'dismissed' ORDER BY id")
    .all() as Pick<Alert, "id">[];
  const payload = db.prepare(`SELECT id, title, body FROM alerts WHERE id=? AND delivered_at IS NULL AND status<>'dismissed'
    AND ${excludesReturned}`);
  const delivered = db.prepare("SELECT channel FROM alert_deliveries WHERE alert_id=?");
  const record = db.prepare(`INSERT INTO alert_deliveries (alert_id, channel)
    SELECT id, ? FROM alerts WHERE id=? ON CONFLICT DO NOTHING`);
  const finish = db.prepare("UPDATE alerts SET delivered_at=?, delivery_error=? WHERE id=?");
  for (const { id } of pending) {
    const alert = payload.get(id) as Pick<Alert, "id" | "title" | "body"> | undefined;
    if (!alert) continue;
    const sent = new Set((delivered.all(alert.id) as { channel: string }[]).map(row => row.channel));
    const errors = (await Promise.all(channels.filter(channel => !sent.has(channel)).map(async channel => {
      const error = await sendNotification(channel, alert, fetchImpl);
      if (error) return `${channel}: ${error}`;
      record.run(channel, alert.id);
      return null;
    }))).filter(Boolean);
    finish.run(errors.length ? null : now.toISOString(), errors.length ? errors.join("; ") : null, alert.id);
  }
}

export async function evaluateAlerts(db: Db, { now = new Date(), dispatch = true, fetchImpl }: {
  now?: Date; dispatch?: boolean; fetchImpl?: typeof fetch;
} = {}) {
  const source = alertSource(db);
  const settings = getAlertSettings(db, source);
  const candidates = detect.flatMap((detector, i) => settings[`${detectors[i]}_enabled`] ? detector({ db, source, settings, now }) : []);
  const createdAt = now.toISOString();
  const insert = db.prepare(`INSERT INTO alerts (source, dedupe_key, type, severity, title, body, meta_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING`);
  const removeReturnedDuplicate = db.prepare(`DELETE FROM alerts
    WHERE dedupe_key=? AND type='duplicate_charge' AND NOT (${excludesReturned})`);
  const recentSync = db.prepare("SELECT 1 FROM alerts WHERE source=? AND type='sync_error' AND created_at>? AND json_extract(meta_json, '$.cooldownKey')=? LIMIT 1");
  const existingCharge = db.prepare(`SELECT 1 FROM alerts WHERE source=? AND type='spending_spike'
    AND json_extract(meta_json, '$.transactionId')=? LIMIT 1`);
  const replaceCharge = db.prepare(`UPDATE alerts SET dedupe_key=@key, title=@title, body=@body, meta_json=@meta
    WHERE id=(SELECT a.id FROM alerts a WHERE a.source=@source AND a.type='spending_spike'
      AND json_extract(a.meta_json, '$.chargeKey')=@chargeKey
      AND json_extract(a.meta_json, '$.chargeDate') BETWEEN date(@chargeDate, '-5 days') AND date(@chargeDate, '+5 days')
      AND NOT EXISTS (SELECT 1 FROM transactions WHERE id=json_extract(a.meta_json, '$.transactionId'))
      ORDER BY ABS(julianday(json_extract(a.meta_json, '$.chargeDate')) - julianday(@chargeDate)), a.id LIMIT 1)`);
  const created = db.transaction(() => candidates.reduce((count, candidate) => {
    const parts = [source, candidate.type, ...candidate.key];
    const cooldownKey = JSON.stringify(parts);
    if (candidate.type === "sync_error") {
      if (recentSync.get(source, new Date(now.getTime() - settings.cooldown_hours * hour).toISOString(), cooldownKey)) return count;
      parts.push(createdAt);
    }
    const key = JSON.stringify(parts);
    if (candidate.type === "duplicate_charge") removeReturnedDuplicate.run(key);
    const meta = JSON.stringify(candidate.type === "sync_error" ? { ...candidate.meta, cooldownKey } : candidate.meta);
    const { chargeKey, chargeDate, transactionId } = candidate.meta;
    const { title, body } = candidate;
    if (typeof chargeKey === "string" && typeof chargeDate === "string" && typeof transactionId === "number") {
      if (existingCharge.get(source, transactionId)) return count;
      if (replaceCharge.run({ key, title, body, meta, source, chargeKey, chargeDate }).changes) return count;
    }
    return count + insert.run(source, key, candidate.type, candidate.severity, title, body, meta, createdAt).changes;
  }, 0)).immediate();
  if (dispatch && !isDemo(db)) {
    let delivery = deliveryRuns.get(db);
    if (!delivery) {
      delivery = deliverPending(db, settings, now, fetchImpl).finally(() => deliveryRuns.delete(db));
      deliveryRuns.set(db, delivery);
    }
    await delivery;
  }
  return { created };
}

export function getAlerts(db: Db) {
  const source = alertSource(db);
  const alerts = db.prepare(`SELECT id, type, severity, title, body, status, created_at, delivered_at, delivery_error, dismissed_at
    FROM alerts WHERE source=? AND ${excludesReturned} ORDER BY created_at DESC, id DESC`).all(source) as Alert[];
  return { alerts, unreadCount: alerts.filter(alert => alert.status === "unread").length,
    settings: getAlertSettings(db, source), channels: configuredChannels(), demo: isDemo(db) };
}

export function updateAlertStatus(db: Db, id: number, status: unknown) {
  if (status !== "unread" && status !== "read" && status !== "dismissed") throw new ApiError("Invalid alert status.");
  if (!db.prepare("UPDATE alerts SET status=?, dismissed_at=CASE WHEN ?='dismissed' THEN COALESCE(dismissed_at, ?) ELSE NULL END WHERE id=? AND source=?")
    .run(status, status, new Date().toISOString(), id, alertSource(db)).changes) throw new ApiError("Alert not found.", 404);
  return { id, status };
}
