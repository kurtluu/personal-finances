import { ApiError, idOf } from "./api";
import { cardCatalog, findCardTemplate, type CardDetails } from "./card-catalog";
import { earningRate, estimatePoints, rewardCategories, type Category, type RateRules, type RewardCard } from "./categories";
import { dataScope, isDemo, visibleSpending, type Db } from "./db";
import { reclassify, ruleCategory } from "./transactions";
import { capPeriods, whichCardCategories, type CapPeriod, type CategorySpend, type RankingCredit, type RuleOverride } from "./which-card";
import { categoryRules, transactionRewardCategories } from "./which-card-catalog";

export type StatementCredit = { name: string; amount: number; used: number; cadence?: string; notes?: string; expiresOn?: string };
export type CardPerk = { name: string; category: string; detail: string };
export type CreditAccount = {
  id: number; name: string; institution_name: string; mask: string | null; card_id: number | null; source: string;
};

const creditAccountFields = "id, name, institution AS institution_name, mask, card_id, source";

type Card = RewardCard & {
  name: string;
  slug: string;
  catalog_slug: string | null;
  issuer: string;
  annual_fee: number;
  points_currency: string;
  cpp_cents: number;
  cpp_edited: number;
  earning_rules_edited: number;
  manual_points_balance: number;
  statement_credits_json: string;
  perks_json: string;
  color: string;
};

const scenarios = [
  ["Dining", "Dining", ""], ["Groceries", "Groceries", ""],
  ["Direct flights", "Travel", "Airlines"], ["Direct hotels", "Travel", "Hotel"],
  ["Chase Travel", "Travel", "Chase Travel"], ["Amazon", "Shopping", "Amazon"],
  ["Whole Foods", "Groceries", "Whole Foods"], ["Drugstores", "Health", "CVS"],
  ["Transit", "Travel", "Transit"], ["Streaming", "Subscriptions", "Streaming"],
  ["Apple Pay", "Shopping", "Apple Pay"], ["Other purchases", "Everything Else", ""],
] as const;

const creditCategories: Record<string, RankingCredit["categories"]> = {
  "Annual Travel Credit": ["Flights", "Hotels", "Travel (other)", "Transit/Rideshare"],
  "The Edit (eligible stays)": ["Hotels"],
  "Uber Cash": ["Delivery", "Transit/Rideshare"], "Dining Credit": ["Dining", "Delivery"],
  Resy: ["Dining"], "Dunkin’": ["Dining"], "Exclusive Tables dining": ["Dining"],
  "DoorDash promos": ["Delivery"], "Lyft ride credits": ["Transit/Rideshare"],
  "Apple TV+ & Apple Music": ["Streaming/Subscriptions"], "Peloton membership": ["Streaming/Subscriptions"],
};

function estimateCategorySpend(db: Db, demo: boolean, now: Date) {
  const today = now.toISOString().slice(0, 10);
  const month = today.slice(0, 7) + "-01";
  const quarter = today.slice(0, 4) + "-" + String(Math.floor(now.getUTCMonth() / 3) * 3 + 1).padStart(2, "0") + "-01";
  const year = today.slice(0, 4) + "-01-01";
  const rows = db.prepare(`SELECT card_id, category, merchant_name, SUM(amount) AS annual,
    SUM(CASE WHEN date >= ? THEN amount ELSE 0 END) AS quarterly,
    SUM(CASE WHEN date >= ? THEN amount ELSE 0 END) AS monthly
    FROM transactions WHERE ${dataScope(demo)} AND ${visibleSpending}
      AND card_id IS NOT NULL AND date BETWEEN ? AND ? AND amount > 0
    GROUP BY card_id, category, merchant_name`).all(quarter, month, year, today) as
    ({ card_id: number; category: Category; merchant_name: string } & Record<CapPeriod, number>)[];
  const totals: Record<number, CategorySpend> = {};
  for (const row of rows) {
    const card = totals[row.card_id] ??= {};
    for (const category of transactionRewardCategories(row.category, row.merchant_name)) {
      const spend = card[category] ??= { annual: 0, quarterly: 0, monthly: 0 };
      for (const period of capPeriods) spend[period] = Math.round((spend[period] + row[period]) * 100) / 100;
    }
  }
  return totals;
}

export function cardsReport(db: Db, now = new Date()) {
  const demo = isDemo(db);
  const rows = db.prepare(`SELECT c.*, COALESCE(t.estimated_points,0) AS estimated_points
    FROM credit_cards c LEFT JOIN (
      SELECT card_id, SUM(estimated_points) AS estimated_points FROM transactions WHERE ${dataScope(demo)} GROUP BY card_id
    ) t ON c.id=t.card_id ORDER BY c.id`).all() as (Card & { estimated_points: number })[];
  const cards = rows.map(card => {
    const earning_rules = JSON.parse(card.earning_rules_json) as RateRules;
    const statement_credits = JSON.parse(card.statement_credits_json) as StatementCredit[];
    return {
      ...card, earning_rules, statement_credits,
      cppIsDefault: !card.cpp_edited && card.cpp_cents === findCardTemplate(card.catalog_slug ?? "")?.cpp_cents,
      categoryRules: categoryRules(card.catalog_slug ?? "", earning_rules, card.quarterly_category, !!card.earning_rules_edited),
      credits: statement_credits.flatMap(credit => Object.hasOwn(creditCategories, credit.name)
        ? [{ ...credit, categories: creditCategories[credit.name], merchantSpecific: credit.name !== "Annual Travel Credit" }] : []),
      perks: JSON.parse(card.perks_json) as CardPerk[],
      estimated_value: Math.round(card.estimated_points * card.cpp_cents) / 100,
      manual_value: Math.round(card.manual_points_balance * card.cpp_cents) / 100,
    };
  });
  const recommendations = scenarios.map(([label, category, merchant]) => ({
    label, category,
    cards: rows.map(card => {
      const rate = earningRate(card, category, merchant);
      return { id: card.id, name: card.name, rate, returnPercent: Math.round(rate * card.cpp_cents * 100) / 100 };
    }).sort((a, b) => b.returnPercent - a.returnPercent || b.rate - a.rate),
  }));
  const ruleOverrides = db.prepare("SELECT * FROM card_rule_overrides ORDER BY card_id, category").all() as RuleOverride[];
  const creditAccounts = db.prepare(`SELECT ${creditAccountFields} FROM accounts
    WHERE type='credit' AND ${dataScope(demo)} ORDER BY institution, name, id`).all() as CreditAccount[];
  return { demo, cards, creditAccounts, catalog: cardCatalog, recommendations, ruleOverrides, estimatedCategorySpend: estimateCategorySpend(db, demo, now) };
}

export function nonnegative(value: unknown, label: string, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) {
    throw new ApiError(`${label} must be a number between 0 and ${max}.`);
  }
  return value;
}

function creditText(value: unknown, label: string, max: number) {
  if (value === undefined) return;
  if (typeof value !== "string" || value.length > max) {
    throw new ApiError(`${label} must be a string of up to ${max} characters.`);
  }
  return value;
}

function creditExpiry(value: unknown, prior?: string) {
  if (value === undefined) return prior;
  if (value === null) return;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new ApiError("Credit expiry must be a date in YYYY-MM-DD format.");
  }
  return value;
}

function statementCredits(value: unknown, existing: StatementCredit[]) {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { throw new ApiError("Invalid statement credits JSON."); }
  }
  if (!Array.isArray(value) || value.length > 50) throw new ApiError("Expected up to 50 statement credits.");
  const previous = new Map(existing.map(credit => [credit.name.trim().toLowerCase(), credit]));
  return JSON.stringify(value.map(item => {
    if (!item || typeof item.name !== "string" || !item.name.trim() || item.name.length > 120) {
      throw new ApiError("Each statement credit needs a name.");
    }
    const name = item.name.trim();
    const amount = nonnegative(item.amount, "Credit amount", 100000);
    const prior = previous.get(name.toLowerCase());
    return { name, amount, used: nonnegative(item.used === undefined ? Math.min(prior?.used ?? 0, amount) : item.used, "Credit used", amount),
      cadence: creditText(item.cadence, "Credit cadence", 40) ?? prior?.cadence,
      notes: creditText(item.notes, "Credit notes", 240) ?? prior?.notes,
      expiresOn: creditExpiry(item.expiresOn, prior?.expiresOn) };
  }));
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ApiError(`${label} must be an object.`);
  return value as Record<string, unknown>;
}

function cardText(value: unknown, label: string, max: number) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new ApiError(`${label} must be between 1 and ${max} characters.`);
  }
  return value.trim();
}

function validatedRates(value: unknown): RateRules {
  const input = record(value, "Earning rules");
  if (Object.keys(input).some(key => !["base", "categories", "merchantRates"].includes(key))) throw new ApiError("Invalid earning rule.");
  const rules: RateRules = { base: nonnegative(input.base, "Base rate", 100) };
  if (input.categories !== undefined) {
    rules.categories = {};
    for (const [key, value] of Object.entries(record(input.categories, "Category multipliers"))) {
      const category = rewardCategories.find(category => category.toLowerCase() === key.toLowerCase().trim());
      if (!category) throw new ApiError("Select a valid reward category.");
      rules.categories[category] = nonnegative(value, `${category} multiplier`, 100);
    }
  }
  if (input.merchantRates !== undefined) {
    if (!Array.isArray(input.merchantRates) || input.merchantRates.length > 50) throw new ApiError("Expected up to 50 merchant multipliers.");
    rules.merchantRates = input.merchantRates.map(value => {
      const item = record(value, "Merchant multiplier");
      return { pattern: cardText(item.pattern, "Merchant name", 120), rate: nonnegative(item.rate, "Merchant multiplier", 100) };
    });
  }
  return rules;
}

function validatedPerks(value: unknown): CardPerk[] {
  if (!Array.isArray(value) || value.length > 50) throw new ApiError("Expected up to 50 perks.");
  return value.map(value => {
    const perk = record(value, "Perk");
    return { name: cardText(perk.name, "Perk name", 120), category: cardText(perk.category, "Perk category", 60),
      detail: cardText(perk.detail, "Perk detail", 500) };
  });
}

function cardDetails(body: Record<string, unknown>, existing?: Card): CardDetails {
  const value = <T>(input: unknown, previous: T | undefined, parse: (input: unknown) => T) =>
    input === undefined && previous !== undefined ? previous : parse(input);
  const credits = existing ? JSON.parse(existing.statement_credits_json) as StatementCredit[] : [];
  const creditInput = body.statement_credits === undefined ? body.statement_credits_json : body.statement_credits;
  return {
    name: value(body.name, existing?.name, input => cardText(input, "Card name", 120)),
    issuer: value(body.issuer, existing?.issuer, input => cardText(input, "Issuer", 120)),
    annual_fee: value(body.annual_fee, existing?.annual_fee, input => nonnegative(input, "Annual fee", 100000)),
    points_currency: value(body.points_currency, existing?.points_currency, input => cardText(input, "Rewards currency", 80)),
    cpp_cents: value(body.cpp_cents, existing?.cpp_cents, input => nonnegative(input, "Cents per point", 100)),
    color: value(body.color, existing?.color, input => {
      if (typeof input !== "string" || !/^#[\da-f]{6}$/i.test(input)) throw new ApiError("Card color must be a six-digit hex color.");
      return input;
    }),
    earning_rules: value(body.earning_rules, existing ? JSON.parse(existing.earning_rules_json) as RateRules : undefined, validatedRates),
    statement_credits: creditInput === undefined ? credits : JSON.parse(statementCredits(creditInput, credits)) as StatementCredit[],
    perks: value(body.perks, existing ? JSON.parse(existing.perks_json) as CardPerk[] : [], validatedPerks),
  };
}

function detailsValues(details: CardDetails) {
  return [details.name, details.issuer, details.annual_fee, details.points_currency, details.cpp_cents,
    details.color, JSON.stringify(details.earning_rules), JSON.stringify(details.statement_credits), JSON.stringify(details.perks)] as const;
}

const editableDetails = ["name", "issuer", "annual_fee", "points_currency", "cpp_cents", "color", "earning_rules",
  "statement_credits", "statement_credits_json", "perks"];

function validateFields(body: Record<string, unknown>, fields: string[]) {
  if (Object.keys(body).some(field => !fields.includes(field)) ||
    (Object.hasOwn(body, "statement_credits") && Object.hasOwn(body, "statement_credits_json"))) throw new ApiError("Invalid card fields.");
}

function rateSignature(rates: RateRules) {
  return JSON.stringify([rates.base, Object.entries(rates.categories ?? {}).sort(), rates.merchantRates ?? []]);
}

export function addCard(db: Db, body: Record<string, unknown>) {
  const catalogSlug = body.catalog_slug === undefined ? null : cardText(body.catalog_slug, "Catalog slug", 120);
  if (catalogSlug && Object.keys(body).length !== 1) throw new ApiError("Add a catalog card before editing its details.");
  if (!catalogSlug) validateFields(body, editableDetails);
  const details = catalogSlug === null ? cardDetails(body) : findCardTemplate(catalogSlug);
  if (!details) throw new ApiError("Catalog card not found.", 404);
  return db.transaction(() => {
    const base = catalogSlug ?? (`custom-${details.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "card"}`);
    const exists = db.prepare("SELECT 1 FROM credit_cards WHERE slug=?");
    let slug = base;
    for (let n = 2; exists.get(slug); n++) slug = `${base}-${n}`;
    const { lastInsertRowid } = db.prepare(`INSERT INTO credit_cards
      (slug, catalog_slug, name, issuer, annual_fee, points_currency, cpp_cents, color, earning_rules_json, statement_credits_json, perks_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(slug, catalogSlug, ...detailsValues(details));
    return { card: cardsReport(db).cards.find(card => card.id === Number(lastInsertRowid)) };
  }).immediate();
}

export function updateCard(db: Db, id: number, body: Record<string, unknown>) {
  validateFields(body, [...editableDetails, "manual_points_balance", "quarterly_category"]);
  return db.transaction(() => {
    const existing = db.prepare("SELECT * FROM credit_cards WHERE id=?").get(id) as Card | undefined;
    if (!existing) throw new ApiError("Card not found.", 404);
    const details = cardDetails(body, existing);
    const balance = body.manual_points_balance === undefined ? existing.manual_points_balance : nonnegative(body.manual_points_balance, "Points balance");
    let quarterly = existing.quarterly_category;
    if (body.quarterly_category !== undefined) {
      quarterly = body.quarterly_category === null ? null : ruleCategory(body.quarterly_category);
      if (quarterly === "Income" || quarterly === "Transfer") throw new ApiError("Select a spending category.");
      if (quarterly && existing.catalog_slug && !["chase-freedom-flex", "discover-it-cash-back"].includes(existing.catalog_slug)) {
        throw new ApiError("This card does not have a rotating quarterly category.");
      }
    }
    const ratesChanged = body.earning_rules !== undefined &&
      rateSignature(details.earning_rules) !== rateSignature(JSON.parse(existing.earning_rules_json) as RateRules);
    db.prepare(`UPDATE credit_cards SET name=?, issuer=?, annual_fee=?, points_currency=?, cpp_cents=?, color=?,
      earning_rules_json=?, statement_credits_json=?, perks_json=?, manual_points_balance=?, quarterly_category=?,
      cpp_edited=CASE WHEN ? THEN 1 ELSE cpp_edited END, points_seeded=CASE WHEN ? THEN 0 ELSE points_seeded END,
      earning_rules_edited=CASE WHEN ? THEN 1 ELSE earning_rules_edited END WHERE id=?`)
      .run(...detailsValues(details), balance, quarterly, Number(body.cpp_cents !== undefined),
        Number(body.manual_points_balance !== undefined), Number(ratesChanged), id);
    if (ratesChanged || existing.quarterly_category !== quarterly) reclassify(db, "card_id=?", [id]);
    return { card: cardsReport(db).cards.find(card => card.id === id) };
  }).immediate();
}

export function deleteCard(db: Db, id: number) {
  return db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM credit_cards WHERE id=?").get(id)) throw new ApiError("Card not found.", 404);
    db.prepare("UPDATE transactions SET card_id=NULL, estimated_points=0 WHERE card_id=?").run(id);
    db.prepare("UPDATE accounts SET card_id=NULL WHERE card_id=?").run(id);
    db.prepare("DELETE FROM card_rule_overrides WHERE card_id=?").run(id);
    db.prepare("DELETE FROM credit_cards WHERE id=?").run(id);
    return { deleted: true };
  }).immediate();
}

export function linkAccountToCard(db: Db, accountId: string, cardId: string | null) {
  const id = idOf(accountId);
  const cardKey = cardId === null ? null : idOf(cardId);
  return db.transaction(() => {
    const account = db.prepare(`SELECT type FROM accounts WHERE id=? AND ${dataScope(isDemo(db))}`).get(id) as
      { type: string } | undefined;
    if (!account) throw new ApiError("Account not found.", 404);
    if (account.type !== "credit") throw new ApiError("Only credit accounts can be linked to cards.");
    const card = cardKey === null ? undefined : db.prepare("SELECT * FROM credit_cards WHERE id=?").get(cardKey) as RewardCard | undefined;
    if (cardKey !== null && !card) throw new ApiError("Card not found.", 404);

    const updated = db.prepare(`UPDATE accounts SET card_id=? WHERE id=? RETURNING ${creditAccountFields}`).get(cardKey, id) as CreditAccount;
    if (!card) {
      db.prepare("UPDATE transactions SET card_id=NULL, estimated_points=0 WHERE account_id=?").run(id);
    } else {
      const transactions = db.prepare(`SELECT id, category, COALESCE(original_merchant_name, merchant_name) AS merchant, amount,
        (is_transfer OR is_cc_payment OR hidden_by_rule OR is_returned) AS hidden FROM transactions WHERE account_id=?`).all(id) as
        { id: number; category: string; merchant: string; amount: number; hidden: number }[];
      const update = db.prepare("UPDATE transactions SET card_id=?, estimated_points=? WHERE id=?");
      for (const txn of transactions) {
        update.run(cardKey, estimatePoints(card, txn.category, txn.merchant, txn.amount, Boolean(txn.hidden)), txn.id);
      }
    }
    return { account: updated };
  }).immediate();
}

const overrideFields = ["rate", "cap_amount", "cap_period", "fallback_rate", "is_activated", "is_capped"] as const;

function overrideKey(db: Db, body: Record<string, unknown>) {
  if (typeof body.card_id !== "number" || !Number.isSafeInteger(body.card_id) || body.card_id < 1) throw new ApiError("Invalid card ID.");
  const category = whichCardCategories.find(category => category === body.category);
  if (!category) throw new ApiError("Select a valid which-card category.");
  if (!db.prepare("SELECT 1 FROM credit_cards WHERE id=?").get(body.card_id)) throw new ApiError("Card not found.", 404);
  return { card_id: body.card_id, category };
}

export function saveRuleOverride(db: Db, body: Record<string, unknown>) {
  const key = overrideKey(db, body);
  const fields = overrideFields.filter(field => Object.hasOwn(body, field));
  if (!fields.length || Object.keys(body).length !== fields.length + 2) throw new ApiError("Supply valid card rule override fields.");
  const values = fields.map(field => {
    const value = body[field];
    if (value === null) return field === "cap_amount" ? 0 : null;
    if (field === "cap_period") {
      if (capPeriods.some(period => period === value)) return value;
      throw new ApiError("Cap period must be annual, quarterly, or monthly.");
    }
    if (field === "is_activated" || field === "is_capped") {
      if (typeof value === "boolean" || value === 0 || value === 1) return Number(value);
      throw new ApiError(`${field} must be a boolean.`);
    }
    return nonnegative(value, field === "cap_amount" ? "Cap amount" : "Earn rate", field === "cap_amount" ? Number.MAX_SAFE_INTEGER : 100);
  });
  return db.prepare(`INSERT INTO card_rule_overrides (card_id, category, ${fields.join(", ")})
    VALUES (?, ?, ${fields.map(() => "?").join(", ")})
    ON CONFLICT (card_id, category) DO UPDATE SET ${fields.map(field => `${field}=excluded.${field}`).join(", ")},
    updated_at=CURRENT_TIMESTAMP RETURNING *`).get(key.card_id, key.category, ...values) as RuleOverride;
}

export function deleteRuleOverride(db: Db, body: Record<string, unknown>) {
  const key = overrideKey(db, body);
  return db.prepare("DELETE FROM card_rule_overrides WHERE card_id=? AND category=?").run(key.card_id, key.category).changes !== 0;
}
