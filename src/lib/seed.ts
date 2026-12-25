import { cardCatalog, findCardTemplate } from "./card-catalog";
import type { CardPerk, StatementCredit } from "./cards";
import type { Db } from "./db";
import { type Category, type RateRules, type RewardCard, detectHidden, estimatePoints } from "./categories";
import { reclassify } from "./transactions";

const starterCards = [
  { slug: "amex-gold", points: 18000, balance: 1072.9, limit: 15000 },
  { slug: "chase-sapphire-reserve", points: 22000, balance: 725.18, limit: 22000 },
  { slug: "chase-freedom-flex", points: 4000, balance: 187.32, limit: 8100 },
  { slug: "apple-card", points: 900, balance: 74.98, limit: 8500 },
] as const;

export function seedCards(db: Db) {
  const insert = db.prepare(`INSERT INTO credit_cards
    (slug, catalog_slug, name, issuer, annual_fee, points_currency, cpp_cents, manual_points_balance, color,
     earning_rules_json, quarterly_category, statement_credits_json, perks_json, points_seeded)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`);
  for (const { slug, points } of starterCards) {
    const card = findCardTemplate(slug)!;
    insert.run(slug, slug, card.name, card.issuer, card.annual_fee, card.points_currency, card.cpp_cents, points,
      card.color, JSON.stringify(card.earning_rules), slug === "chase-freedom-flex" ? "Shopping" : null,
      JSON.stringify(card.statement_credits), JSON.stringify(card.perks));
  }
}

export function backfillCardCatalog(db: Db) {
  const select = db.prepare("SELECT id, statement_credits_json, perks_json, earning_rules_json FROM credit_cards WHERE slug=?");
  const update = db.prepare("UPDATE credit_cards SET statement_credits_json=?, perks_json=?, earning_rules_json=? WHERE id=?");
  const key = (value: string) => value.trim().toLowerCase();
  for (const { slug, earning_rules: catalogRates, statement_credits: catalogCredits, perks: catalogPerks } of cardCatalog) {
    const row = select.get(slug) as {
      id: number; statement_credits_json: string; perks_json: string | null; earning_rules_json: string;
    } | undefined;
    if (!row) continue;

    const credits = JSON.parse(row.statement_credits_json) as StatementCredit[];
    const byName = new Map(catalogCredits.map(credit => [key(credit.name), credit]));
    const existingNames = new Set(credits.map(credit => key(credit.name)));
    let creditsChanged = false;
    for (const credit of credits) {
      const catalog = byName.get(key(credit.name));
      if (!catalog) continue;
      for (const field of ["cadence", "notes"] as const) {
        if (credit[field] == null && catalog[field] !== undefined) {
          credit[field] = catalog[field];
          creditsChanged = true;
        }
      }
    }
    const missingCredits = catalogCredits.filter(credit => !existingNames.has(key(credit.name)));
    const creditsJson = creditsChanged || missingCredits.length
      ? JSON.stringify([...credits, ...missingCredits.map(credit => ({ ...credit, used: 0 }))])
      : row.statement_credits_json;
    const perksJson = (JSON.parse(row.perks_json?.trim() || "null") as CardPerk[] | null)?.length
      ? row.perks_json : JSON.stringify(catalogPerks);

    const rates = JSON.parse(row.earning_rules_json) as RateRules;
    let ratesChanged = false;
    for (const [category, rate] of Object.entries(catalogRates.categories ?? {}) as [keyof NonNullable<RateRules["categories"]>, number][]) {
      if (rates.categories?.[category] !== undefined) continue;
      (rates.categories ??= {})[category] = rate;
      ratesChanged = true;
    }
    const patterns = new Set(rates.merchantRates?.map(({ pattern }) => key(pattern)));
    for (const entry of catalogRates.merchantRates ?? []) {
      if (patterns.has(key(entry.pattern))) continue;
      (rates.merchantRates ??= []).push(entry);
      patterns.add(key(entry.pattern));
      ratesChanged = true;
    }
    if (creditsJson !== row.statement_credits_json || perksJson !== row.perks_json || ratesChanged) {
      update.run(creditsJson, perksJson, ratesChanged ? JSON.stringify(rates) : row.earning_rules_json, row.id);
    }
    if (ratesChanged) reclassify(db, "card_id=?", [row.id]);
  }
}

export function clearSeededBalances(db: Db) {
  db.prepare("UPDATE credit_cards SET manual_points_balance=0, points_seeded=0 WHERE points_seeded=1").run();
}

type Purchase = [number, string, Category, number, number?, boolean?];
const purchases: Purchase[] = [
  [1, "Employer Payroll", "Income", -3950], [1, "iCloud+", "Subscriptions", 2.99, 3, true],
  [2, "Trader Joe’s", "Groceries", 92, 0], [2, "Netflix", "Subscriptions", 17.99, 2, true],
  [3, "Blue Bottle Coffee", "Dining", 14.25, 0], [4, "Amazon", "Shopping", 74.59, 3],
  [4, "Neighborhood Taqueria", "Dining", 41.86, 0], [5, "Comcast Internet", "Utilities", 69, 2],
  [5, "Spotify", "Subscriptions", 12.99, 2, true], [6, "Safeway", "Groceries", 65, 0],
  [7, "City Transit", "Travel", 18, 3], [8, "Target", "Shopping", 54.87, 2],
  [8, "ChatGPT Plus", "AI", 20, 2, true], [9, "Equinox", "Health", 245, 0, true],
  [10, "AMC Theater", "Entertainment", 35.96, 2], [10, "Chase Credit Card Payment", "Transfer", 1250],
  [10, "Payment Thank You", "Transfer", -1250, 1], [11, "Whole Foods Market", "Groceries", 85, 3],
  [12, "Electric Utility", "Utilities", 96], [12, "CVS Pharmacy", "Health", 26.69, 2],
  [13, "YouTube Premium", "Subscriptions", 13.99, 2, true], [14, "Mediterranean Grill", "Dining", 37, 0],
  [15, "Employer Payroll", "Income", -3950], [15, "Internal transfer to Ally", "Transfer", 800],
  [16, "Whoop", "Subscriptions", 30, 2, true], [17, "United Airlines", "Travel", 290, 1],
  [18, "Record Shop", "Entertainment", 42.5, 2], [19, "Apple Store", "Shopping", 29, 3],
  [20, "Corner Coffee", "Dining", 11.15, 0], [21, "Next Level Hotel", "Travel", 198, 1],
  [22, "Costco", "Groceries", 153, 0], [23, "Uber", "Travel", 28, 1],
  [24, "DoorDash", "Dining", 53, 0], [25, "Outdoor Supply", "Shopping", 79, 2],
  [26, "Concert Tickets", "Entertainment", 94, 2], [28, "Ramen Shop", "Dining", 64, 0],
];

const demoBudgets = [
  ["Utilities", "fixed", 175, 0], ["Subscriptions", "fixed", 120, 0], ["Health", "fixed", 280, 0],
  ["Travel", "non_monthly", 450, 1], ["Dining", "flex", 300, 0], ["Groceries", "flex", 420, 0],
  ["Gas", "flex", 80, 0], ["Shopping", "flex", 300, 0], ["Entertainment", "flex", 200, 0],
] as const;

export function seedDemoBudgets(db: Db) {
  db.prepare("DELETE FROM category_budgets WHERE source = 'demo'").run();
  db.prepare("DELETE FROM budget_settings WHERE source = 'demo'").run();
  db.prepare(`INSERT INTO budget_settings (source, mode, expected_income, flex_target, rollover_start_month)
    VALUES ('demo', 'flex', 7900, 1500, '2026-09')`).run();
  const insert = db.prepare(`INSERT INTO category_budgets (source, category, bucket, monthly_target, rollover_enabled)
    VALUES ('demo', ?, ?, ?, ?)`);
  for (const row of demoBudgets) insert.run(...row);
}

export function seedDemoGoals(db: Db) {
  const insert = db.prepare(`INSERT INTO savings_goals
    (source, name, kind, target_amount, target_date, account_id, allocated_amount, monthly_contribution, notes)
    SELECT 'demo', ?, ?, ?, ?, id, ?, ?, ? FROM accounts WHERE source='demo' AND name=?`);
  const date = new Date();
  const due = (months: number) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months + 1, 0)).toISOString().slice(0, 10);
  insert.run("Emergency Fund", "savings_goal", 20000, null, 14500, 400, "A cushion for unexpected expenses.", "Ally High-Yield Savings");
  insert.run("Japan Trip", "sinking_fund", 6000, due(8), 2400, 500, "Flights, hotels, and time exploring.", "Ally High-Yield Savings");
  insert.run("Quarterly Taxes", "sinking_fund", 3500, due(3), 1250, 600, "Set aside for the next estimated payment.", "Chase Checking");
  insert.run("Annual Car Insurance", "sinking_fund", 1200, due(5), 1200, 0, "Pay the annual premium in full.", "Chase Checking");
}

export function seedDemoStatements(db: Db) {
  const insert = db.prepare(`INSERT INTO projection_statements (card_account_id, checking_account_id, due_date, amount_cents)
    SELECT card.id, checking.id, ?, ? FROM accounts card JOIN credit_cards reward ON reward.id=card.card_id CROSS JOIN accounts checking
    WHERE card.source='demo' AND card.type='credit' AND reward.slug=?
      AND checking.source='demo' AND checking.type='checking' AND checking.name='Chase Checking'`);
  insert.run("2027-01-10", 69500, "chase-sapphire-reserve");
  insert.run("2027-01-21", 88750, "amex-gold");
}

type DemoSecurity = [ticker: string | null, name: string, type: string, sector: string | null, cashEquivalent?: boolean];
const demoSecurities: Record<string, DemoSecurity> = {
  AAPL: ["AAPL", "Apple Inc.", "equity", "Technology"],
  MSFT: ["MSFT", "Microsoft Corporation", "equity", "Technology"],
  NVDA: ["NVDA", "NVIDIA Corporation", "equity", "Technology"],
  VOO: ["VOO", "Vanguard S&P 500 ETF", "etf", null],
  VTI: ["VTI", "Vanguard Total Stock Market ETF", "etf", null],
  VTIVX: ["VTIVX", "Vanguard Target Retirement 2045 Fund", "mutual fund", null],
  VTIAX: ["VTIAX", "Vanguard Total International Stock Index Fund", "mutual fund", null],
  VBTLX: ["VBTLX", "Vanguard Total Bond Market Index Fund", "fixed income", null],
  TNOTE: [null, "U.S. Treasury Note 4.25% 2034", "fixed income", null],
  SPAXX: ["SPAXX", "Fidelity Government Money Market Fund", "mutual fund", null, true],
  VMFXX: ["VMFXX", "Vanguard Federal Money Market Fund", "mutual fund", null, true],
};

// [security, quantity, price, cost basis]; the sweep fund holds the rest of the account balance.
const demoPortfolios: [account: string, sweep: string, positions: [string, number, number, number | null][]][] = [
  ["Fidelity Brokerage", "SPAXX", [
    ["AAPL", 30, 248.12, 5310], ["MSFT", 14, 425.3, 4480], ["NVDA", 40, 134.55, 2140],
    ["VOO", 22, 540.1, 9460], ["VTI", 30, 291.4, 7215], ["TNOTE", 2000, 0.9875, 2000],
  ]],
  ["Vanguard 401k", "VMFXX", [
    ["VTI", 110, 291.4, 24750], ["VOO", 40, 540.1, 16900], ["VTIVX", 600, 31.25, null],
    ["VTIAX", 450, 34.1, 14020], ["VBTLX", 800, 9.55, null],
  ]],
];

export function pruneSecurities(db: Db) {
  db.prepare("DELETE FROM securities WHERE id NOT IN (SELECT security_id FROM holdings)").run();
}

export function seedDemoHoldings(db: Db) {
  db.prepare("DELETE FROM holdings WHERE account_id IN (SELECT id FROM accounts WHERE source='demo')").run();
  pruneSecurities(db);
  const insertSecurity = db.prepare("INSERT INTO securities (ticker, name, type, sector, is_cash_equivalent) VALUES (?, ?, ?, ?, ?)");
  const insert = db.prepare(`INSERT INTO holdings (account_id, security_id, quantity, price, value, cost_basis, price_as_of)
    VALUES (?, ?, ?, ?, ?, ?, '2026-12-31')`);
  const ids = new Map<string, number | bigint>();
  const securityId = (key: string) => {
    let id = ids.get(key);
    if (id === undefined) {
      const [ticker, name, type, sector, cash] = demoSecurities[key];
      id = insertSecurity.run(ticker, name, type, sector, Number(cash ?? false)).lastInsertRowid;
      ids.set(key, id);
    }
    return id;
  };
  for (const [name, sweep, positions] of demoPortfolios) {
    const account = db.prepare("SELECT id, balance FROM accounts WHERE source='demo' AND type='investment' AND name=?")
      .get(name) as { id: number; balance: number } | undefined;
    if (!account) continue;
    let remaining = Math.round(account.balance * 100);
    for (const [key, quantity, price, costBasis] of positions) {
      const cents = Math.round(quantity * price * 100);
      remaining -= cents;
      insert.run(account.id, securityId(key), quantity, price, cents / 100, costBasis);
    }
    insert.run(account.id, securityId(sweep), remaining / 100, 1, remaining / 100, null);
  }
}

export function seedDemoEvents(db: Db) {
  const checking = db.prepare("SELECT id FROM accounts WHERE source='demo' AND type='checking' ORDER BY id LIMIT 1")
    .pluck().get() as number | undefined;
  if (checking === undefined) return;
  const event = db.prepare("INSERT INTO events (source, name, start_date, end_date, notes, budget_amount) VALUES ('demo', ?, ?, ?, ?, ?)");
  const transaction = db.prepare(`INSERT INTO transactions
    (account_id, date, merchant_name, description, amount, category, original_category, source, review_state)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'demo', 'historical')`);
  const attach = db.prepare("INSERT INTO event_transactions (transaction_id, event_id) VALUES (?, ?)");
  const city = event.run("City Weekend", "2026-11-13", "2026-11-15", "A short city break.", 950).lastInsertRowid;
  const snow = event.run("Ski Weekend", "2026-12-18", "2026-12-20", "Shared mountain cabin and travel expenses.", 800).lastInsertRowid;
  const purchases = [
    [city, "2026-09-24", "Theater Box Office", "Show tickets", 285, "Entertainment"],
    [city, "2026-11-13", "Downtown Hotel", "Two nights downtown", 432.50, "Travel"],
    [city, "2026-11-14", "Local Bistro", "Dinner with friends", 94.75, "Dining"],
    [city, "2026-11-16", "Downtown Hotel", "Refund for duplicate parking charge", -28, "Travel"],
    [snow, "2026-12-18", "Mountain Cabin Rentals", "Shared cabin", 486, "Travel"],
    [snow, "2026-12-19", "Mountain Ski Resort", "All-day lift ticket", 172, "Entertainment"],
    [snow, "2026-12-19", "Fireside Pizza", "Dinner after skiing", 63.40, "Dining"],
    [snow, "2026-12-20", "Travel Companion", "Cabin reimbursement", -160, "Income"],
  ] as const;
  for (const [id, date, merchant, description, amount, category] of purchases) {
    attach.run(transaction.run(checking, date, merchant, description, amount, category, category).lastInsertRowid, id);
  }
}

export function seedDemo(db: Db) {
  db.prepare("DELETE FROM events WHERE source = 'demo'").run();
  db.prepare("DELETE FROM savings_goals WHERE source = 'demo'").run();
  db.prepare("DELETE FROM accounts WHERE source = 'demo'").run();
  db.prepare("DELETE FROM net_worth_snapshots WHERE source = 'demo'").run();
  const account = db.prepare(`INSERT INTO accounts
    (name, institution, type, balance, available_balance, credit_limit, mask, source, card_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'demo', ?)`);
  const checking = account.run("Chase Checking", "Chase", "checking", 5846.22, 5846.22, null, "4802", null).lastInsertRowid;
  const demoAccounts = [
    ["Ally High-Yield Savings", "Ally", "savings", 18820.57, "2179"],
    ["Fidelity Brokerage", "Fidelity", "investment", 42721.38, "6510"],
    ["Vanguard 401k", "Vanguard", "investment", 96380.17, "9305"],
    ["Venmo", "Venmo", "cash", 175.32, null],
    ["Apple Cash", "Apple", "cash", 92.18, null],
  ] as const;
  for (const [name, institution, type, balance, mask] of demoAccounts) {
    account.run(name, institution, type, balance, balance, null, mask, null);
  }
  const findReward = db.prepare("SELECT * FROM credit_cards WHERE slug=? AND catalog_slug=slug");
  const creditAccounts = starterCards.map(({ slug, balance, limit }, index) => {
    const reward = findReward.get(slug) as (RewardCard & { name: string; issuer: string }) | undefined;
    if (!reward) return undefined;
    const id = account.run(reward.name, reward.issuer, "credit", balance, limit - balance, limit,
      String(6248 + index * 417), reward.id).lastInsertRowid;
    return { id, reward };
  });
  seedDemoHoldings(db);
  seedDemoStatements(db);
  seedDemoGoals(db);
  const transaction = db.prepare(`INSERT INTO transactions
    (account_id, date, merchant_name, description, amount, category, original_category, is_transfer,
     is_cc_payment, is_recurring, card_id, estimated_points, source, review_state)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'demo', ?)`);
  for (let month = 9; month <= 12; month++) {
    purchases.forEach(([day, merchant, category, amount, cardIndex, recurring], index) => {
      const hidden = detectHidden(merchant, category);
      const cost = merchant === "Netflix" && month < 12 ? 15.99
        : recurring || amount < 0 || hidden.is_transfer || hidden.is_cc_payment ? amount
        : Number((amount * (0.87 + ((month * 7 + index * 3) % 8) / 20)).toFixed(2));
      const date = `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const credit = cardIndex === undefined ? undefined : creditAccounts[cardIndex];
      const card = credit?.reward;
      transaction.run(credit?.id ?? checking, date, merchant, merchant,
        cost, category, category, hidden.is_transfer, hidden.is_cc_payment, Number(recurring ?? false), card?.id ?? null,
        estimatePoints(card, category, merchant, cost, Boolean(hidden.is_transfer || hidden.is_cc_payment)),
        month === 12 && day >= 20 ? "new" : "historical");
    });
  }
  seedDemoEvents(db);
  const snapshot = db.prepare("INSERT INTO net_worth_snapshots (month, assets, liabilities, net_worth, source) VALUES (?, ?, ?, ?, 'demo')");
  for (let month = 7; month <= 12; month++) {
    const assets = [141241.24, 145832.39, 148621.52, 151759.92, 158170.04, 164035.84][month - 7];
    const liabilities = [2368.53, 1742.38, 3241.19, 2142.76, 1906.48, 2558.65][month - 7];
    snapshot.run(`2026-${String(month).padStart(2, "0")}`, assets, liabilities, Number((assets - liabilities).toFixed(2)));
  }
}
