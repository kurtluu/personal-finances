import { ApiError, idOf, monthOf, requestedCalendarYear } from "./api";
import { canonicalCategory, detectKnownCategory, detectHidden, estimatePoints, isAIUsageCharge, type RewardCard } from "./categories";
import { accountNameWithMask, dataScope, isDemo, type Db } from "./db";
import type { EventOption } from "./events";
import { currentMonth, latestTransactionMonth, monthShift } from "./reporting";
import { transactionRange } from "./transaction-ranges";
import { largeTransaction, listTags, needsReview, type ReviewReason, type Tag } from "./transaction-review";

export type Rule = { id: number; pattern: string; category: string; hide_from_spending: number };

type ClassificationInput = {
  merchant_name: string;
  original_merchant_name?: string | null;
  description: string;
  amount: number;
  original_category: string;
  card_id: number | null;
  category_override: string | null;
  transfer_override: number | null;
  cc_payment_override: number | null;
};

export function classify(input: ClassificationInput, rules: Rule[], cards: Map<number, RewardCard>) {
  const originalMerchant = input.original_merchant_name ?? input.merchant_name;
  const text = `${originalMerchant} ${input.description}`;
  const merchant = input.merchant_name.toLowerCase();
  const originalName = originalMerchant.toLowerCase();
  const matchRule = (name: string) => rules.find(({ pattern }) => name.includes(pattern.toLowerCase()));
  const rule = matchRule(originalName) ?? (originalName !== merchant ? matchRule(merchant) : undefined);
  const saved = canonicalCategory(input.original_category);
  const detected = detectKnownCategory(originalMerchant, input.amount, input.original_category, input.description);
  const detectedCategory = detected ?? "Shopping";
  const original = !saved || (detectedCategory === "AI" && saved !== "Transfer" && saved !== "Income") ||
    (detectedCategory === "Education" && saved !== "Transfer" && saved !== "Income") ||
    (detectedCategory === "Gas" && saved !== "Transfer" && saved !== "Income") ? detectedCategory : saved;
  const category = canonicalCategory(input.category_override ?? rule?.category ?? original) ?? original;
  const hidden = detectHidden(text, original === "Transfer" ? original : category, input.original_category);
  const is_transfer = input.transfer_override ?? hidden.is_transfer;
  const is_cc_payment = input.cc_payment_override ?? hidden.is_cc_payment;
  const is_uncategorized = Number(category === "Shopping" && !input.category_override && !rule && !saved && !detected &&
    !/^GENERAL_MERCHANDISE(?:_|$)/.test(input.original_category));
  const hidden_by_rule = rule?.hide_from_spending ?? 0;
  const card = input.card_id === null ? undefined : cards.get(input.card_id);
  const estimated_points = estimatePoints(card, category, originalMerchant, input.amount,
    Boolean(is_transfer || is_cc_payment || hidden_by_rule));
  const is_recurring = Number(category === "Subscriptions" || (category === "AI" && !isAIUsageCharge(originalMerchant, input.description)));
  return { category, is_transfer, is_cc_payment, hidden_by_rule, estimated_points, is_uncategorized, is_recurring };
}

export function classifier(db: Db) {
  const rules = listRules(db);
  const cards = new Map((db.prepare("SELECT * FROM credit_cards").all() as RewardCard[]).map(card => [card.id, card]));
  return (input: ClassificationInput) => classify(input, rules, cards);
}

export function listRules(db: Db) {
  return db.prepare("SELECT * FROM merchant_rules ORDER BY length(pattern) DESC, id DESC").all() as Rule[];
}

export function reclassify(db: Db, condition = "1", params: (number | string)[] = []) {
  const apply = classifier(db);
  const update = db.prepare(`UPDATE transactions SET category=@category, is_transfer=@is_transfer,
    is_cc_payment=@is_cc_payment, hidden_by_rule=@hidden_by_rule,
    is_recurring=CASE WHEN category='AI' OR @category='AI' THEN @is_recurring ELSE is_recurring END,
    estimated_points=CASE WHEN is_returned=1 THEN 0 ELSE @estimated_points END,
    is_uncategorized=@is_uncategorized WHERE id=@id`);
  const transactions = db.prepare(`SELECT * FROM transactions WHERE ${condition}`).all(...params) as (ClassificationInput & { id: number })[];
  for (const txn of transactions) update.run({ id: txn.id, ...apply(txn) });
  return matchReturns(db, apply);
}

export function matchReturns(db: Db, apply = classifier(db)) {
  type Row = ClassificationInput & {
    id: number; date: string; account_id: number; account_type: string; source: string; category: string;
    is_transfer: number; is_cc_payment: number; hidden_by_rule: number;
    is_returned: number; returned_override: number | null; return_pair_id: number | null; estimated_points: number;
  };
  type Entry = { id: number; day: number; amount: number };
  const rows = db.prepare(`SELECT t.*, a.type AS account_type FROM transactions t JOIN accounts a ON a.id=t.account_id
    WHERE is_returned=1 OR returned_override=1 OR
      (a.type<>'cash' AND returned_override IS NULL AND is_transfer=0 AND is_cc_payment=0 AND hidden_by_rule=0
        AND category<>'Income' AND amount<>0) ORDER BY date, t.id`).all() as Row[];
  const groups = new Map<string, { purchases: Entry[]; refunds: Entry[] }>();
  for (const row of rows) {
    if (row.account_type === "cash" || row.returned_override !== null || row.is_transfer || row.is_cc_payment ||
      row.hidden_by_rule || row.category === "Income" || !row.amount) continue;
    const day = Date.parse(row.date) / 86_400_000;
    const merchant = row.merchant_name.trim().toLowerCase();
    if (!merchant || !Number.isFinite(day)) continue;
    const key = JSON.stringify([row.source === "demo", row.account_id, merchant]);
    const group = groups.get(key) ?? { purchases: [], refunds: [] };
    (row.amount > 0 ? group.purchases : group.refunds).push({ id: row.id, day, amount: row.amount });
    groups.set(key, group);
  }
  const pairs = new Map<number, number>();
  for (const { purchases, refunds } of groups.values()) {
    let start = 0;
    for (const purchase of purchases) {
      while (start < refunds.length && (refunds[start].day < purchase.day - 3 || pairs.has(refunds[start].id))) start++;
      for (let i = start; i < refunds.length && refunds[i].day <= purchase.day + 90; i++) {
        const refund = refunds[i];
        if (pairs.has(refund.id) || Math.abs(purchase.amount + refund.amount) >= 0.005) continue;
        pairs.set(purchase.id, refund.id);
        pairs.set(refund.id, purchase.id);
        break;
      }
    }
  }
  const update = db.prepare("UPDATE transactions SET is_returned=?, return_pair_id=?, estimated_points=? WHERE id=?");
  let changed = false;
  for (const row of rows) {
    const pair = pairs.get(row.id) ?? null;
    const returned = Number(row.returned_override === 1 || pair !== null);
    if (returned === row.is_returned && pair === row.return_pair_id && (!returned || !row.estimated_points)) continue;
    update.run(returned, pair, returned ? 0 : apply(row).estimated_points, row.id);
    changed = true;
  }
  return changed;
}

export function ruleCategory(value: unknown) {
  const category = typeof value === "string" && canonicalCategory(value);
  if (!category) throw new ApiError("Select a valid category.");
  return category;
}

export function backfillUncategorized(db: Db) {
  const apply = classifier(db);
  const update = db.prepare("UPDATE transactions SET is_uncategorized=1 WHERE id=?");
  for (const row of db.prepare("SELECT * FROM transactions WHERE category='Shopping'").all() as (ClassificationInput & { id: number })[]) {
    if (apply(row).is_uncategorized) update.run(row.id);
  }
}

export function flag(value: unknown, field: string) {
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  throw new ApiError(`${field} must be true or false.`);
}

export function saveRule(db: Db, patternValue: unknown, categoryValue: unknown, hidden: unknown) {
  const pattern = typeof patternValue === "string" ? patternValue.trim() : "";
  if (!pattern || pattern.length > 160) throw new ApiError("Enter a merchant pattern (1–160 characters).");
  const category = ruleCategory(categoryValue);
  return db.prepare(`INSERT INTO merchant_rules (pattern, category, hide_from_spending) VALUES (?, ?, ?)
    ON CONFLICT(pattern) DO UPDATE SET category=excluded.category, hide_from_spending=excluded.hide_from_spending
    RETURNING *`).get(pattern, category, flag(hidden ?? false, "hide_from_spending"));
}

type TransactionRow = {
  id: number; account_id: number; date: string; merchant_name: string; description: string; amount: number;
  category: string; original_category: string; is_transfer: number; is_cc_payment: number; is_recurring: number; is_pending: number;
  card_id: number | null; estimated_points: number; source: string; notes: string | null; hidden_by_rule: number;
  is_returned: number; returned_override: number | null; return_pair_id: number | null;
  review_state: string; is_uncategorized: number; tags_json: string; account_name: string;
  event_id: number | null; event_name: string | null;
};

export function transactionActivity(db: Db, params: URLSearchParams) {
  const demo = isDemo(db);
  const scope = dataScope(demo);
  const conditions = [`t.${scope}`];
  const values: (string | number)[] = [];
  const month = params.get("month");
  const range = params.get("range");
  const year = requestedCalendarYear(params.get("year"), month, range);
  const category = params.get("category");
  const accountId = params.get("accountId");
  const search = params.get("search")?.trim();
  const tag = params.get("tag");
  if (tag !== null) {
    conditions.push("EXISTS (SELECT 1 FROM transaction_tags WHERE transaction_id=t.id AND tag_id=?)");
    values.push(idOf(tag));
  }
  const review = params.get("review") === "true";
  const pending = params.get("pending") === "true";
  if (review) conditions.push(needsReview);
  if (pending) conditions.push("t.is_pending = 1");
  if (year) {
    conditions.push("t.date BETWEEN ? AND ?");
    values.push(`${year}-01-01`, `${year}-12-31`);
  }
  if (range !== null) {
    if (month !== null) throw new ApiError("Use either month or range, not both.");
    const period = transactionRange(range);
    if (!period) throw new ApiError("Invalid time range.");
    if (period.months) {
      const end = latestTransactionMonth(db, scope) ?? currentMonth();
      conditions.push("t.date >= ? AND t.date < ?");
      values.push(`${monthShift(end, 1 - period.months)}-01`, `${monthShift(end, 1)}-01`);
    }
  }
  if (month) { conditions.push("substr(t.date, 1, 7) = ?"); values.push(monthOf(month)); }
  if (category) { conditions.push("t.category = ?"); values.push(ruleCategory(category)); }
  if (accountId) { conditions.push("t.account_id = ?"); values.push(idOf(accountId)); }
  if (search) {
    conditions.push(`(instr(lower(t.merchant_name || ' ' || t.description), lower(?)) > 0
      OR instr(lower(t.original_merchant_name || ' ' || t.description), lower(?)) > 0)`);
    values.push(search, search);
  }
  if (!pending && !["true", "1"].includes(params.get("includeHidden") ?? "")) {
    conditions.push("t.is_transfer = 0 AND t.is_cc_payment = 0 AND t.hidden_by_rule = 0");
  }
  if (review || !["true", "1"].includes(params.get("includeReturned") ?? "")) {
    conditions.push("t.is_returned = 0");
  }
  const transactions = db.prepare(`SELECT t.id, t.account_id, t.date, t.merchant_name, t.description, t.amount,
    t.category, t.original_category, t.is_transfer, t.is_cc_payment, t.is_recurring, t.is_pending, t.card_id,
    t.estimated_points, t.source, t.notes, t.hidden_by_rule, t.review_state, t.is_uncategorized,
    t.is_returned, t.returned_override, t.return_pair_id,
    (SELECT json_group_array(json_object('id', tags.id, 'name', tags.name) ORDER BY tags.name_key)
     FROM transaction_tags tt JOIN tags ON tags.id=tt.tag_id WHERE tt.transaction_id=t.id) AS tags_json,
    ${accountNameWithMask("a")} AS account_name, e.id AS event_id, e.name AS event_name
    FROM transactions t JOIN accounts a ON t.account_id=a.id
    LEFT JOIN event_transactions et ON et.transaction_id=t.id
    LEFT JOIN events e ON e.id=et.event_id AND e.${scope}
    WHERE ${conditions.join(" AND ")}
    ORDER BY t.date DESC, t.id DESC`).all(...values).map(entry => {
      const { tags_json, review_state, is_uncategorized, ...row } = entry as TransactionRow;
      const reviewReasons: ReviewReason[] = [];
      if (!row.is_returned && review_state !== "reviewed") {
        if (review_state === "new") reviewReasons.push("New");
        if (is_uncategorized) reviewReasons.push("Uncategorized");
        if (Math.abs(row.amount) >= largeTransaction) reviewReasons.push("Large amount");
      }
      return { ...row, tags: JSON.parse(tags_json) as Tag[], reviewReasons, uncategorized: Boolean(is_uncategorized) };
    });
  let inflows = 0, outflows = 0;
  for (const { amount } of transactions) {
    if (amount < 0) inflows -= amount;
    else outflows += amount;
  }
  const totals = {
    count: transactions.length,
    inflows: Math.round(inflows * 100) / 100,
    outflows: Math.round(outflows * 100) / 100,
    net: Math.round((inflows - outflows) * 100) / 100,
  };
  const accounts = db.prepare(`SELECT id, name, type,
    CASE WHEN instr(lower(name), lower(institution)) > 0 THEN name ELSE name || ' · ' || institution END AS label
    FROM (SELECT id, ${accountNameWithMask("accounts")} AS name, type, institution FROM accounts WHERE ${scope})
    ORDER BY name`).all();
  const events = db.prepare(`SELECT id, name, start_date, end_date FROM events WHERE ${scope} ORDER BY name COLLATE NOCASE, id`).all() as EventOption[];
  return { demo, transactions, accounts, totals, tags: listTags(db, demo ? "demo" : "real"), events, largeTransaction };
}
