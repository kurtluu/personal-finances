import { evaluateAlerts } from "./alerts";
import { ApiError } from "./api";
import { canonicalCategory, detectKnownCategory } from "./categories";
import { accountTypes, CsvInputError, mapCsvRow, maxCsvSize, numberFrom, parseCsv, parseDate, readCsvMapping, rowIssue,
  skipLabels, type SkipReason, type SkippedRows } from "./csv-parse";
import { catalogCardId, isDemo, type Db } from "./db";
import { normalizeMerchantName } from "./merchants";
import { detectRecurringSchedules } from "./recurring";
import { clearSeededBalances } from "./seed";
import { classifier, matchReturns } from "./transactions";

const usdAmounts = ["amount (usd)", "amount usd"];
const formats = {
  apple_card: { name: "Apple Card", institution: "Apple", type: "credit", card: "apple-card",
    dates: ["transaction date"], amounts: ["amount (usd)"], headerHelp: "Transaction Date and Amount (USD)" },
  venmo: { name: "Venmo", institution: "Venmo", type: "cash", card: null,
    dates: ["datetime", "transaction datetime"], amounts: ["amount (total)"], headerHelp: "Datetime and Amount (total)" },
  apple_cash: { name: "Apple Cash", institution: "Apple", type: "cash", card: null,
    dates: ["date", "transaction date", "timestamp", "date & time"], amounts: ["amount", "total amount", ...usdAmounts], headerHelp: "Date and Amount" },
} as const;
type Preset = (typeof formats)[keyof typeof formats];
export type CsvSource = keyof typeof formats | "custom";

export function csvSource(value: unknown): CsvSource {
  if (value !== "custom" && (typeof value !== "string" || !Object.hasOwn(formats, value))) throw new ApiError("Choose Apple Card, Venmo, Apple Cash, or Custom CSV.");
  return value as CsvSource;
}

function presetHeader(rows: ReturnType<typeof parseCsv>, format: Preset) {
  const normalize = (value: string) => value.trim().toLowerCase().replace(/[_-]/g, " ");
  const matches = (headers: string[], candidate: Preset) => {
    if (candidate === formats.apple_cash && (headers.includes("clearing date") ||
      (headers.includes("transaction date") && usdAmounts.some(amount => headers.includes(amount))))) return false;
    return candidate.dates.some(date => headers.includes(date)) && candidate.amounts.some(amount => headers.includes(amount));
  };
  const normalized = rows.map(row => row.values.map(normalize));
  const headerIndex = normalized.findIndex(headers => Object.values(formats).some(candidate => matches(headers, candidate)));
  const headers = normalized[headerIndex];
  if (!headers || !matches(headers, format) || Object.values(formats).some(candidate => candidate !== format && matches(headers, candidate))) {
    throw new ApiError(`CSV headers do not match ${format.name}. Expected ${format.headerHelp} columns.`);
  }
  return { headerIndex, headers };
}

function customAccount({ accountName, accountType = "credit" }: { accountName?: unknown; accountType?: unknown }) {
  if (accountName !== undefined && typeof accountName !== "string") throw new ApiError("Enter a valid account name.");
  if (!accountTypes.some(type => type === accountType)) throw new ApiError("Choose a valid account type.");
  return { name: accountName?.trim() || "Custom CSV", type: accountType as string, institution: "Custom CSV", card: null };
}

export async function importCsv(db: Db, source: CsvSource, text: string, options: {
  mapping?: unknown; accountName?: unknown; accountType?: unknown;
} = {}) {
  if (text.length > maxCsvSize) throw new ApiError("CSV exceeds the 5 MB limit.", 413);
  const preset = source === "custom" ? undefined : formats[source];
  const format = preset ?? customAccount(options);
  const { rows, headerIndex, headers, mapping } = (() => {
    try {
      const rows = parseCsv(text);
      if (!rows.length) throw new CsvInputError("Select a CSV with a header row.");
      const { headerIndex, headers } = preset ? presetHeader(rows, preset) : { headerIndex: 0, headers: rows[0].values };
      return { rows, headerIndex, headers, mapping: preset ? undefined : readCsvMapping(options.mapping, headers) };
    } catch (error) {
      if (error instanceof CsvInputError) throw new ApiError(error.message);
      throw error;
    }
  })();
  const result = db.transaction(() => {
    const wasDemo = isDemo(db);
    const imported: (number | bigint)[] = [];
    let skipped = 0;
    const skippedReasons = new Map<SkipReason, SkippedRows>();
    const skip = (row: number, reason: SkipReason, detail: string) => {
      skipped++;
      let group = skippedReasons.get(reason);
      if (!group) {
        group = { reason, label: skipLabels[reason], count: 0, samples: [] };
        skippedReasons.set(reason, group);
      }
      group.count++;
      if (group.samples.length < 5) group.samples.push({ row, detail: detail.length > 160 ? `${detail.slice(0, 159)}…` : detail });
    };
    const occurrences = new Map<string, number>();
    const existing = (preset
      ? db.prepare("SELECT id, card_id FROM accounts WHERE source=?").get(source)
      : db.prepare("SELECT id, card_id FROM accounts WHERE source=? AND name=?").get(source, format.name)) as
      { id: number; card_id: number | null } | undefined;
    const cardId = existing ? existing.card_id : (format.card ? catalogCardId(db, format.card) : null);
    const apply = classifier(db);
    let accountId: number | bigint | undefined = existing?.id;
    const insert = db.prepare(`INSERT OR IGNORE INTO transactions
      (import_key, account_id, date, merchant_name, original_merchant_name, description, amount, category, original_category,
       is_transfer, is_cc_payment, is_recurring, card_id, estimated_points, source, hidden_by_rule, is_uncategorized)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const record of rows.slice(headerIndex + 1)) {
      const value = (...names: string[]) => names.map(name => record.values[headers.indexOf(name)]).find(Boolean) ?? "";
      const mapped = mapping && mapCsvRow(record, mapping);
      const rawDate = preset ? value(...preset.dates) : "";
      const raw = preset ? value(...preset.amounts) : "";
      const date = mapped ? mapped.date : parseDate(rawDate);
      const rawAmount = mapped ? mapped.amount : numberFrom(raw);
      const issue = mapped ? mapped.issue : rowIssue(date, rawDate, rawAmount, raw, value("status"));
      if (issue) { skip(record.row, issue.reason, issue.detail); continue; }
      const type = value("type", "transaction type");
      const description = mapped ? mapped.merchant : value("description", "transaction description", "note", "memo") || type;
      const incoming = /received|incoming|from|credit|refund|deposit|cash back/i.test(type) && !/credit card payment/i.test(type);
      const amount = mapped ? rawAmount : source === "apple_card"
        ? (/payment|refund|credit|adjustment/i.test(type) ? -Math.abs(rawAmount) : rawAmount)
        : source === "apple_cash" && incoming ? -Math.abs(rawAmount) : -rawAmount;
      const merchant = (mapped ? mapped.merchant : value("merchant", "merchant name", "name", ...(amount < 0 ? ["from", "to"] : ["to", "from"]))) || description || format.name;
      const memo = mapped ? description : `${description} ${type}`.trim();
      const hint = mapped ? mapped.category : value("category");
      const saved = canonicalCategory(hint);
      const text = `${merchant} ${memo}`;
      const creditPayment = source === "apple_card" && /payment/i.test(type);
      const internalTransfer = /standard transfer|instant transfer|add (?:money|cash)|transfer (?:to|from) (?:bank|wallet|debit)/i.test(text);
      const detected = detectKnownCategory(merchant, amount, hint, memo);
      const category = creditPayment || internalTransfer ? "Transfer" :
        saved === "Transfer" || saved === "Income" ? saved :
        detected === "AI" || detected === "Education" ? detected :
        saved ?? detectKnownCategory(`${text} ${hint}`, amount);
      const original = creditPayment ? "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" : category ?? "";
      const merchant_name = normalizeMerchantName(merchant);
      const original_merchant_name = merchant === merchant_name ? null : merchant;
      const result = apply({ merchant_name, original_merchant_name, description: memo, amount,
        original_category: original, card_id: cardId ?? null, category_override: null,
        transfer_override: null, cc_payment_override: null });
      accountId ??= db.prepare("INSERT INTO accounts (name, institution, type, source, card_id) VALUES (?, ?, ?, ?, ?)")
        .run(format.name, format.institution, format.type, source, cardId ?? null).lastInsertRowid;
      const exportId = mapped ? mapped.id : value("id", "transaction id");
      const identity = preset ? [source] : [source, String(accountId)];
      const fingerprint = JSON.stringify([...identity, date, merchant, memo, amount]);
      const occurrence = (occurrences.get(fingerprint) ?? 0) + 1;
      occurrences.set(fingerprint, occurrence);
      const key = exportId ? JSON.stringify([...identity, exportId]) : `${fingerprint}:${occurrence}`;
      const inserted = insert.run(key, accountId, date, merchant_name, original_merchant_name, memo, amount, result.category, original,
        result.is_transfer, result.is_cc_payment, result.is_recurring, cardId ?? null,
        result.estimated_points, source, result.hidden_by_rule, result.is_uncategorized);
      if (inserted.changes) imported.push(inserted.lastInsertRowid);
      else skip(record.row, "duplicate", "This transaction was already imported.");
    }
    if (imported.length) matchReturns(db, apply);
    if (wasDemo && imported.length) clearSeededBalances(db);
    const hidden = imported.length ? db.prepare(`SELECT COUNT(*) FROM transactions
      WHERE id IN (SELECT value FROM json_each(?)) AND (is_transfer=1 OR is_cc_payment=1 OR hidden_by_rule=1 OR is_returned=1)`)
      .pluck().get(JSON.stringify(imported.map(String))) as number : 0;
    return { imported: imported.length, skipped, hidden, skippedReasons: [...skippedReasons.values()] };
  })();
  try {
    if (result.imported) detectRecurringSchedules(db);
    await evaluateAlerts(db);
  } catch { console.error("Alerts could not be evaluated after CSV import."); }
  return result;
}
