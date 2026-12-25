import { evaluateAlerts } from "./alerts";
import { ApiError } from "./api";
import { canonicalCategory, detectKnownCategory } from "./categories";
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
export type CsvSource = keyof typeof formats;

export function csvSource(value: unknown): CsvSource {
  if (typeof value !== "string" || !Object.hasOwn(formats, value)) throw new ApiError("Choose Apple Card, Venmo, or Apple Cash.");
  return value as CsvSource;
}

function parseCsv(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closedQuote = false;
  const finishField = () => { row.push(field.trim()); field = ""; closedQuote = false; };
  const finishRow = () => { finishField(); if (row.some(Boolean)) rows.push(row); row = []; };
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (char === '"') { quoted = false; closedQuote = true; }
      else field += char;
    } else if (char === ",") finishField();
    else if (char === "\r" || char === "\n") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      finishRow();
    } else if (char === '"' && !field.trim() && !closedQuote) {
      field = "";
      quoted = true;
    } else if (closedQuote ? !/\s/.test(char) : char === '"') throw new ApiError("Invalid CSV quoting.");
    else if (!closedQuote) field += char;
  }
  if (quoted) throw new ApiError("Unclosed quote in CSV.");
  finishRow();
  return rows;
}

function parseDate(value: string) {
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?!\d)/.exec(value);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})(?!\d)/.exec(value);
  const parts = iso ? iso.slice(1) : us ? [us[3].length === 2 ? "20" + us[3] : us[3], us[1], us[2]] : [];
  if (!parts.length) return;
  const date = parts.map(part => part.padStart(2, "0")).join("-");
  const d = new Date(`${date}T00:00:00Z`);
  if (!Number.isNaN(d.getTime()) && d.toISOString().startsWith(date)) return date;
}

function numberFrom(value: string) {
  const raw = value.replace(/[$,\s]/g, "").replace(/^\((.*)\)$/, "-$1");
  return /^[+-]?(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(raw) && Number.isFinite(Number(raw)) ? Number(raw) : NaN;
}

export async function importCsv(db: Db, source: CsvSource, text: string) {
  if (text.length > 5_000_000) throw new ApiError("CSV exceeds the 5 MB limit.", 413);
  const rows = parseCsv(text);
  if (!rows.length) throw new ApiError("Select a CSV with a header row.");
  const format = formats[source];
  const { dates: dateHeaders, amounts: amountHeaders } = format;
  const normalize = (value: string) => value.trim().toLowerCase().replace(/[_-]/g, " ");
  const matches = (headers: string[], candidate: (typeof formats)[CsvSource]) => {
    if (candidate === formats.apple_cash && (headers.includes("clearing date") ||
      (headers.includes("transaction date") && usdAmounts.some(amount => headers.includes(amount))))) return false;
    return candidate.dates.some(date => headers.includes(date)) && candidate.amounts.some(amount => headers.includes(amount));
  };
  const normalized = rows.map(row => row.map(normalize));
  const headerIndex = normalized.findIndex(headers => Object.values(formats).some(candidate => matches(headers, candidate)));
  const headers = normalized[headerIndex];
  if (!headers || !matches(headers, format) || Object.values(formats).some(candidate => candidate !== format && matches(headers, candidate))) {
    throw new ApiError(`CSV headers do not match ${format.name}. Expected ${format.headerHelp} columns.`);
  }
  const result = db.transaction(() => {
    const wasDemo = isDemo(db);
    const imported: (number | bigint)[] = [];
    let skipped = 0;
    const occurrences = new Map<string, number>();
    const cardId = format.card ? catalogCardId(db, format.card) : undefined;
    const apply = classifier(db);
    const existing = db.prepare("SELECT id FROM accounts WHERE source=?").get(source) as { id: number } | undefined;
    let accountId: number | bigint | undefined = existing?.id;
    const insert = db.prepare(`INSERT OR IGNORE INTO transactions
      (import_key, account_id, date, merchant_name, original_merchant_name, description, amount, category, original_category,
       is_transfer, is_cc_payment, is_recurring, card_id, estimated_points, source, hidden_by_rule, is_uncategorized)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const row of rows.slice(headerIndex + 1)) {
      const value = (...names: string[]) => names.map(name => row[headers.indexOf(name)]).find(Boolean) ?? "";
      const date = parseDate(value(...dateHeaders));
      const rawAmount = numberFrom(value(...amountHeaders));
      const status = value("status");
      if (!date || !Number.isFinite(rawAmount) || (status && !/^(complete|completed|settled|posted)$/i.test(status))) {
        skipped++; continue;
      }
      const type = value("type", "transaction type");
      const description = value("description", "transaction description", "note", "memo") || type;
      const incoming = /received|incoming|from|credit|refund|deposit|cash back/i.test(type) && !/credit card payment/i.test(type);
      const amount = source === "apple_card"
        ? (/payment|refund|credit|adjustment/i.test(type) ? -Math.abs(rawAmount) : rawAmount)
        : source === "apple_cash" && incoming ? -Math.abs(rawAmount) : -rawAmount;
      const merchant = value("merchant", "merchant name", "name", ...(amount < 0 ? ["from", "to"] : ["to", "from"])) || description || format.name;
      const memo = `${description} ${type}`.trim();
      const hint = value("category");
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
      const exportId = value("id", "transaction id");
      const fingerprint = JSON.stringify([source, date, merchant, memo, amount]);
      const occurrence = (occurrences.get(fingerprint) ?? 0) + 1;
      occurrences.set(fingerprint, occurrence);
      const key = exportId ? JSON.stringify([source, exportId]) : `${fingerprint}:${occurrence}`;
      accountId ??= db.prepare("INSERT INTO accounts (name, institution, type, source, card_id) VALUES (?, ?, ?, ?, ?)")
        .run(format.name, format.institution, format.type, source, cardId ?? null).lastInsertRowid;
      const inserted = insert.run(key, accountId, date, merchant_name, original_merchant_name, memo, amount, result.category, original,
        result.is_transfer, result.is_cc_payment, result.is_recurring, cardId ?? null,
        result.estimated_points, source, result.hidden_by_rule, result.is_uncategorized);
      if (inserted.changes) imported.push(inserted.lastInsertRowid);
      else skipped++;
    }
    if (imported.length) matchReturns(db, apply);
    if (wasDemo && imported.length) clearSeededBalances(db);
    const hidden = imported.length ? db.prepare(`SELECT COUNT(*) FROM transactions
      WHERE id IN (SELECT value FROM json_each(?)) AND (is_transfer=1 OR is_cc_payment=1 OR hidden_by_rule=1 OR is_returned=1)`)
      .pluck().get(JSON.stringify(imported.map(String))) as number : 0;
    return { imported: imported.length, skipped, hidden };
  })();
  try {
    if (result.imported) detectRecurringSchedules(db);
    await evaluateAlerts(db);
  } catch { console.error("Alerts could not be evaluated after CSV import."); }
  return result;
}
