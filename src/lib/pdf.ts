import { evaluateAlerts } from "./alerts";
import { ApiError, idOf } from "./api";
import { detectKnownCategory } from "./categories";
import { accountTypes, skipLabels, type SkippedRows } from "./csv-parse";
import { isDemo, type Db } from "./db";
import { normalizeMerchantName } from "./merchants";
import { parseStatement, statementAmount, type StatementPreview } from "./pdf-parse";
import { extractStatementLines, PdfInputError } from "./pdf-text";
import { detectRecurringSchedules } from "./recurring";
import { clearSeededBalances } from "./seed";
import { classifier, matchReturns } from "./transactions";

export async function previewStatement(file: File) {
  try {
    return parseStatement(await extractStatementLines(new Uint8Array(await file.arrayBuffer())));
  } catch (error) {
    if (error instanceof PdfInputError) throw new ApiError(error.message, error.status);
    throw error;
  }
}

type Account = { id: number; type: string; card_id: number | null };

function statementAccount(db: Db, options: FormData): Account {
  const existing = options.get("accountId");
  if (existing !== null && existing !== "") {
    if (typeof existing !== "string") throw new ApiError("Choose a valid account.");
    const account = db.prepare("SELECT id, type, card_id FROM accounts WHERE id=? AND source<>'demo'").get(idOf(existing)) as Account | undefined;
    if (!account) throw new ApiError("Account not found.", 404);
    return account;
  }
  const name = options.get("accountName");
  const type = options.get("accountType");
  if (typeof name !== "string" || !name.trim()) throw new ApiError("Enter an account name.");
  if (!accountTypes.some(value => value === type)) throw new ApiError("Choose a valid account type.");
  const account = db.prepare("SELECT id, type, card_id FROM accounts WHERE source='pdf' AND name=? AND type=? ORDER BY id LIMIT 1")
    .get(name.trim(), type) as Account | undefined;
  return account ?? db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES (?, 'PDF Statement', ?, 'pdf') RETURNING id, type, card_id`).get(name.trim(), type) as Account;
}

export async function importStatement(db: Db, preview: StatementPreview, options: FormData) {
  if (!preview.rows.length) throw new ApiError("No transaction rows could be imported from this PDF.");
  const flipSign = options.get("flipSign");
  if (flipSign !== null && flipSign !== "true" && flipSign !== "false") throw new ApiError("Choose a valid sign setting.");
  const result = db.transaction(() => {
    const wasDemo = isDemo(db);
    const account = statementAccount(db, options);
    const apply = classifier(db);
    const insert = db.prepare(`INSERT OR IGNORE INTO transactions
      (import_key, account_id, date, merchant_name, original_merchant_name, description, amount, category, original_category,
       is_transfer, is_cc_payment, is_recurring, card_id, estimated_points, source, hidden_by_rule, is_uncategorized)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pdf', ?, ?)`);
    const occurrences = new Map<string, number>();
    const imported: string[] = [];
    const duplicate: SkippedRows = { reason: "duplicate", label: skipLabels.duplicate, count: 0, samples: [] };
    for (const { row, date, description, amount: rawAmount } of preview.rows) {
      const amount = statementAmount(rawAmount, flipSign === "true");
      const fingerprint = JSON.stringify(["pdf", account.id, date, description.replace(/\s+/g, " ").toLowerCase(), rawAmount]);
      const occurrence = (occurrences.get(fingerprint) ?? 0) + 1;
      occurrences.set(fingerprint, occurrence);
      const merchant_name = normalizeMerchantName(description);
      const original_merchant_name = merchant_name === description ? null : description;
      const creditPayment = account.type === "credit" && /^(?:auto(?:matic)?\s*pay(?:ment)?\b|payment\s*[-–]?\s*(?:thank you|received)\b|online payment\b)/i.test(description);
      const original = creditPayment ? "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" : detectKnownCategory(description, amount) ?? "";
      const classified = apply({ merchant_name, original_merchant_name, description, amount, original_category: original,
        card_id: account.card_id, category_override: null, transfer_override: null, cc_payment_override: null });
      const saved = insert.run(`${fingerprint}:${occurrence}`, account.id, date, merchant_name, original_merchant_name, description, amount,
        classified.category, original, classified.is_transfer, classified.is_cc_payment, classified.is_recurring, account.card_id,
        classified.estimated_points, classified.hidden_by_rule, classified.is_uncategorized);
      if (saved.changes) imported.push(String(saved.lastInsertRowid));
      else {
        duplicate.count++;
        if (duplicate.samples.length < 5) duplicate.samples.push({ row, detail: "This transaction was already imported." });
      }
    }
    if (imported.length) {
      matchReturns(db, apply);
      if (wasDemo) clearSeededBalances(db);
    }
    const hidden = imported.length ? db.prepare(`SELECT COUNT(*) FROM transactions
      WHERE id IN (SELECT value FROM json_each(?)) AND (is_transfer=1 OR is_cc_payment=1 OR hidden_by_rule=1 OR is_returned=1)`)
      .pluck().get(JSON.stringify(imported)) as number : 0;
    const skippedReasons = duplicate.count ? [...preview.skippedReasons, duplicate] : preview.skippedReasons;
    return { accountId: account.id, imported: imported.length, skipped: skippedReasons.reduce((n, group) => n + group.count, 0), hidden, skippedReasons };
  }).immediate();
  try {
    if (result.imported) detectRecurringSchedules(db);
    await evaluateAlerts(db);
  } catch { console.error("Alerts could not be evaluated after PDF import."); }
  return result;
}
