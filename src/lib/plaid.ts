import { AccountType, Configuration, CountryCode, PlaidApi, PlaidEnvironments, Products,
  type AccountBase, type InvestmentsHoldingsGetResponse, type Transaction, type TransactionsSyncResponse } from "plaid";
import { ApiError } from "./api";
import { decryptSecret, encryptSecret } from "./crypto";
import { catalogCardId, type Db, isDemo } from "./db";
import { normalizeMerchantName } from "./merchants";
import { saveRealSnapshot } from "./reporting";
import { clearSeededBalances, pruneSecurities } from "./seed";
import { classifier, matchReturns } from "./transactions";

type Mode = "sandbox" | "limited_production";
type Item = { item_id: string; institution_name: string; access_token: string; cursor: string | null; product: string };

export const notConfigured = {
  configured: false,
  message: "Set up Plaid under Automatic Bank Sync before connecting an account.",
};

export function plaidConfig(db?: Db) {
  const envId = process.env.PLAID_CLIENT_ID;
  const envSecret = process.env.PLAID_SECRET;
  const fromEnv = Boolean(envId && envSecret);
  const local = fromEnv ? undefined : db?.prepare("SELECT client_id, secret, env FROM plaid_settings WHERE id=1").get() as
    { client_id: string; secret: string; env: Mode } | undefined;
  const id = fromEnv ? envId : local?.client_id;
  const secret = fromEnv ? envSecret : db && local && decryptSecret(local.secret, db.name);
  if (!id || !secret) return null;
  const env = (fromEnv ? process.env.PLAID_ENV : local?.env) ?? "sandbox";
  if (!["sandbox", "limited_production", "production"].includes(env)) throw new ApiError("The Plaid account mode is invalid.", 503);
  const mode: Mode = env === "sandbox" ? "sandbox" : "limited_production";
  const client = new PlaidApi(new Configuration({
    basePath: env === "sandbox" ? PlaidEnvironments.sandbox : PlaidEnvironments.production,
    baseOptions: { headers: { "PLAID-CLIENT-ID": id, "PLAID-SECRET": secret }, timeout: 15000 },
  }));
  return { client, mode, clientId: id, source: fromEnv ? "env" as const : "local" as const };
}

export function plaidProduct(value: unknown) {
  if (value === undefined || value === "transactions") return Products.Transactions;
  if (value === "investments") return Products.Investments;
  throw new ApiError("Choose transactions or investments.");
}

export function plaidItemId(value: unknown) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > 256) throw new ApiError("Invalid Plaid item ID.");
  return value;
}

function linkedItem(db: Db, itemId: string, mode: Mode) {
  const item = db.prepare("SELECT * FROM plaid_items WHERE item_id=? AND mode=?").get(itemId, mode) as Item | undefined;
  if (!item) throw new ApiError("Plaid connection not found in this environment.", 404);
  return item;
}

export async function createLinkToken(db: Db, product: Products, itemId?: string) {
  const config = plaidConfig(db);
  if (!config) return notConfigured;
  const item = itemId === undefined ? undefined : linkedItem(db, itemId, config.mode);
  try {
    const { data } = await config.client.linkTokenCreate({
      user: { client_user_id: "personal-finances-owner" }, client_name: "Personal Finances",
      country_codes: [CountryCode.Us], language: "en",
      ...(item ? { access_token: decryptSecret(item.access_token, db.name) } : {
        products: [product], ...(product === Products.Transactions ? { transactions: { days_requested: 730 } } : {}),
      }),
      ...(process.env.PLAID_REDIRECT_URI ? { redirect_uri: process.env.PLAID_REDIRECT_URI } : {}),
    });
    return { configured: true, link_token: data.link_token, expiration: data.expiration, mode: config.mode };
  } catch {
    throw new ApiError("Plaid could not create a Link session. Check your credentials and enabled products.", 502);
  }
}

export async function finishReconnect(db: Db, itemId: string) {
  const config = plaidConfig(db);
  if (!config) return notConfigured;
  const item = linkedItem(db, itemId, config.mode);
  let data;
  try { ({ data } = await config.client.itemGet({ access_token: decryptSecret(item.access_token, db.name) })); }
  catch { throw new ApiError("Plaid could not verify the connection. Try reconnecting again.", 502); }
  if (data.item.error) throw new ApiError("Plaid still reports a connection error. Try reconnecting again.", 409);
  db.prepare("UPDATE plaid_items SET status='active', last_error_code=NULL, last_error_at=NULL WHERE item_id=? AND access_token=?")
    .run(itemId, item.access_token);
  return { configured: true, item_id: itemId, institution_name: item.institution_name };
}

export async function exchangeToken(db: Db, token: unknown, institution: unknown, product: Products) {
  const config = plaidConfig(db);
  if (!config) return notConfigured;
  if (typeof token !== "string" || !token.trim() || token.length > 2048) throw new ApiError("A Plaid public token is required.");
  if (db.prepare("SELECT 1 FROM plaid_items WHERE mode <> ? LIMIT 1").get(config.mode)) {
    throw new ApiError("Use a separate database when switching Plaid environments.", 409);
  }
  const institutionName = typeof institution === "string" ? institution.trim().slice(0, 140) : "";
  let data;
  try { ({ data } = await config.client.itemPublicTokenExchange({ public_token: token })); }
  catch { throw new ApiError("Plaid could not exchange the Link token.", 502); }
  db.prepare(`INSERT INTO plaid_items (item_id, institution_name, access_token, product, mode) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(item_id) DO UPDATE SET institution_name=excluded.institution_name, access_token=excluded.access_token,
    product=excluded.product`).run(data.item_id, institutionName || "Linked institution", encryptSecret(data.access_token, db.name), product, config.mode);
  return { configured: true, item_id: data.item_id, institution_name: institutionName || "Linked institution" };
}

const cardMappings = [
  ["amex-gold", /(?:amex|american express).*gold|^gold card/i],
  ["chase-sapphire-reserve", /sapphire reserve/i], ["chase-freedom-flex", /freedom flex/i],
  ["chase-freedom-unlimited", /freedom unlimited/i], ["capital-one-quicksilver", /quicksilver/i],
  ["apple-card", /apple card/i], ["chase-amazon-prime", /amazon.*(?:prime|visa)|prime visa/i],
] as const;

function accountType(account: AccountBase) {
  if (account.type === AccountType.Credit) return "credit";
  if (account.type === AccountType.Loan) return "loan";
  if (account.type === AccountType.Investment) return "investment";
  if (account.subtype === "savings" || account.subtype === "money market" || account.subtype === "cd") return "savings";
  if (account.type === AccountType.Depository && account.subtype !== "paypal" && account.subtype !== "cash management") return "checking";
  return "cash";
}

function syncErrorCode(error: unknown) {
  return (error as { response?: { data?: { error_code?: string } } } | null)?.response?.data?.error_code;
}

function hasCurrentItem(db: Db, item: Item) {
  return Boolean(db.prepare("SELECT 1 FROM plaid_items WHERE item_id=? AND access_token=?").get(item.item_id, item.access_token));
}

export async function disconnectPlaidItem(db: Db, value: unknown) {
  const itemId = plaidItemId(value);
  if (itemId === undefined) throw new ApiError("A Plaid item ID is required.");
  const item = db.prepare("SELECT * FROM plaid_items WHERE item_id=?").get(itemId) as (Item & { mode: Mode }) | undefined;
  if (!item) throw new ApiError("Plaid connection not found.", 404);

  const config = plaidConfig(db);
  let plaidRemovalUnconfirmed = Boolean(item.access_token);
  try {
    const accessToken = item.access_token ? decryptSecret(item.access_token, db.name) : "";
    if (accessToken && config?.mode === item.mode) await config.client.itemRemove({ access_token: accessToken });
    plaidRemovalUnconfirmed = Boolean(accessToken && config?.mode !== item.mode);
  } catch (error) {
    plaidRemovalUnconfirmed = syncErrorCode(error) !== "ITEM_NOT_FOUND";
  }

  db.transaction(() => {
    if (!hasCurrentItem(db, item)) throw new ApiError("This Plaid connection changed. Refresh and try again.", 409);
    db.prepare(`WITH removed_accounts AS (
      SELECT id FROM accounts WHERE source='plaid' AND plaid_item_id=@itemId
    ), removed_transactions AS (
      SELECT id FROM transactions WHERE account_id IN removed_accounts
    ), removed_schedules AS (
      SELECT id FROM recurring_schedules WHERE account_id IN removed_accounts
    )
    DELETE FROM alerts WHERE source='real' AND (
      json_extract(meta_json, '$.itemId')=@itemId OR
      (type='sync_error' AND CASE WHEN json_valid(dedupe_key) THEN json_extract(dedupe_key, '$[2]') END=@itemId) OR
      json_extract(meta_json, '$.accountId') IN removed_accounts OR
      EXISTS (SELECT 1 FROM json_each(meta_json, '$.accountIds') WHERE value IN removed_accounts) OR
      json_extract(meta_json, '$.transactionId') IN removed_transactions OR
      EXISTS (SELECT 1 FROM json_each(meta_json, '$.transactionIds') WHERE value IN removed_transactions) OR
      json_extract(meta_json, '$.scheduleId') IN removed_schedules
    )`).run({ itemId });
    db.prepare(`UPDATE recurring_schedules SET previous_amount=NULL WHERE account_id IN (
      SELECT id FROM accounts WHERE source='plaid' AND plaid_item_id=?
    )`).run(itemId);
    db.prepare(`DELETE FROM transactions WHERE account_id IN (
      SELECT id FROM accounts WHERE source='plaid' AND plaid_item_id=?
    )`).run(itemId);
    db.prepare("DELETE FROM accounts WHERE source='plaid' AND plaid_item_id=?").run(itemId);
    db.prepare("DELETE FROM plaid_items WHERE item_id=?").run(itemId);
    pruneSecurities(db);
  }).immediate();
  return { plaidRemovalUnconfirmed };
}

async function transactionPages(client: PlaidApi, item: Item, accessToken: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let cursor = item.cursor || undefined;
    const pages: TransactionsSyncResponse[] = [];
    try {
      do {
        const { data } = await client.transactionsSync({ access_token: accessToken, cursor, count: 500,
          options: { include_original_description: true } });
        pages.push(data);
        cursor = data.next_cursor;
        if (!data.has_more) return { pages, cursor };
        if (pages.length >= 100) throw new Error("Too many pages");
      } while (true);
    } catch (error) {
      if (attempt || syncErrorCode(error) !== "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION") throw error;
    }
  }
  throw new Error("Unable to retrieve transaction pages");
}

// Plaid returns a full snapshot, so replacing the item's positions also drops sold ones.
function replaceHoldings(db: Db, itemId: string, { holdings, securities }: InvestmentsHoldingsGetResponse,
  accounts: Map<string, { id: number }>) {
  db.prepare("DELETE FROM holdings WHERE account_id IN (SELECT id FROM accounts WHERE source='plaid' AND plaid_item_id=?)")
    .run(itemId);
  const upsert = db.prepare(`INSERT INTO securities (plaid_security_id, ticker, name, type, sector, is_cash_equivalent)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(plaid_security_id) DO UPDATE SET ticker=excluded.ticker, name=excluded.name, type=excluded.type,
    sector=excluded.sector, is_cash_equivalent=excluded.is_cash_equivalent RETURNING id`);
  const ids = new Map(securities.map(security => [security.security_id, (upsert.get(security.security_id,
    security.ticker_symbol, security.name || security.ticker_symbol || "Unnamed security", security.type,
    security.sector ?? null, Number(security.is_cash_equivalent ?? false)) as { id: number }).id]));
  const insert = db.prepare(`INSERT INTO holdings (account_id, security_id, quantity, price, value, cost_basis, price_as_of)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const holding of holdings) {
    const account = accounts.get(holding.account_id);
    const security = ids.get(holding.security_id);
    if (!account || security === undefined) throw new Error("Holding account or security not found");
    insert.run(account.id, security, holding.quantity, holding.institution_price, holding.institution_value,
      holding.cost_basis, holding.institution_price_as_of ?? null);
  }
  pruneSecurities(db);
}

async function syncItem(db: Db, client: PlaidApi, item: Item) {
  const request = { access_token: decryptSecret(item.access_token, db.name) };
  const investments = item.product === Products.Investments
    ? (await client.investmentsHoldingsGet(request)).data : undefined;
  const { accounts } = investments ?? (await client.accountsGet(request)).data;
  const { pages, cursor } = item.product === Products.Transactions
    ? await transactionPages(client, item, request.access_token)
    : { pages: [], cursor: item.cursor };
  return db.transaction(() => {
    if (!hasCurrentItem(db, item)) return 0;
    const wasDemo = isDemo(db);
    db.prepare(`UPDATE accounts SET balance=0, available_balance=0, credit_limit=NULL, updated_at=CURRENT_TIMESTAMP
      WHERE source='plaid' AND plaid_item_id=? AND plaid_account_id NOT IN (SELECT value FROM json_each(?))`)
      .run(item.item_id, JSON.stringify(accounts.map(account => account.account_id)));
    const accountUpsert = db.prepare(`INSERT INTO accounts
      (plaid_account_id, plaid_item_id, name, institution, type, subtype, balance, available_balance, credit_limit, mask, card_id, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'plaid')
      ON CONFLICT(plaid_account_id) DO UPDATE SET name=excluded.name, institution=excluded.institution,
      type=excluded.type, subtype=excluded.subtype, balance=excluded.balance, available_balance=excluded.available_balance,
      credit_limit=excluded.credit_limit, mask=excluded.mask,
      card_id=CASE WHEN EXISTS (SELECT 1 FROM credit_cards WHERE id=accounts.card_id)
        THEN accounts.card_id ELSE excluded.card_id END, updated_at=CURRENT_TIMESTAMP`);
    const byAccount = new Map<string, { id: number; card_id: number | null }>();
    for (const account of accounts) {
      const type = accountType(account);
      const slug = type === "credit" && cardMappings.find(([, regex]) =>
        regex.test(`${account.name} ${account.official_name ?? ""}`))?.[0];
      const cardId = slug ? catalogCardId(db, slug) : undefined;
      accountUpsert.run(account.account_id, item.item_id, account.name, item.institution_name, type,
        account.subtype, account.balances.current, account.balances.available, account.balances.limit, account.mask, cardId ?? null);
    }
    for (const account of db.prepare("SELECT id, plaid_account_id, card_id FROM accounts WHERE plaid_item_id=?").all(item.item_id) as
      { id: number; plaid_account_id: string; card_id: number | null }[]) byAccount.set(account.plaid_account_id, account);
    if (investments) replaceHoldings(db, item.item_id, investments, byAccount);

    const apply = classifier(db);
    const findExisting = db.prepare(`SELECT id, category_override, transfer_override, cc_payment_override, returned_override, review_state
      FROM transactions WHERE plaid_transaction_id=?`);
    const copyTags = db.prepare(`INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id)
      SELECT ?, tag_id FROM transaction_tags WHERE transaction_id=?`);
    const copyEvent = db.prepare(`INSERT OR IGNORE INTO event_transactions (transaction_id, event_id)
      SELECT ?, event_id FROM event_transactions WHERE transaction_id=?`);
    const remove = db.prepare("DELETE FROM transactions WHERE plaid_transaction_id=?");
    const upsert = db.prepare(`INSERT INTO transactions
      (plaid_transaction_id, account_id, date, merchant_name, original_merchant_name, description, amount, category, original_category,
       is_transfer, is_cc_payment, is_recurring, card_id, estimated_points, source,
       category_override, transfer_override, cc_payment_override, hidden_by_rule, is_uncategorized, returned_override, review_state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'plaid', ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(plaid_transaction_id) DO UPDATE SET account_id=excluded.account_id, date=excluded.date,
      merchant_name=excluded.merchant_name, original_merchant_name=excluded.original_merchant_name,
      description=excluded.description, amount=excluded.amount,
      category=excluded.category, original_category=excluded.original_category, is_transfer=excluded.is_transfer,
      is_cc_payment=excluded.is_cc_payment, is_recurring=excluded.is_recurring, card_id=excluded.card_id,
      estimated_points=CASE WHEN transactions.is_returned=1 THEN 0 ELSE excluded.estimated_points END, hidden_by_rule=excluded.hidden_by_rule,
      is_uncategorized=excluded.is_uncategorized RETURNING id`);
    const persist = (txn: Transaction) => {
      const account = byAccount.get(txn.account_id);
      if (!account) throw new Error("Transaction account not found");
      type Existing = { id: number; category_override: string | null; transfer_override: number | null;
        cc_payment_override: number | null; returned_override: number | null; review_state: string };
      const existing = findExisting.get(txn.transaction_id) as Existing | undefined;
      const pending = !existing && txn.pending_transaction_id ? findExisting.get(txn.pending_transaction_id) as Existing | undefined : undefined;
      const overrides = existing ?? pending ?? { category_override: null, transfer_override: null, cc_payment_override: null, returned_override: null, review_state: "new" };
      const merchant = txn.merchant_name || txn.name;
      const merchant_name = normalizeMerchantName(merchant);
      const original_merchant_name = merchant === merchant_name ? null : merchant;
      const description = txn.original_description || txn.name;
      const original_category = txn.personal_finance_category?.detailed ?? "";
      const result = apply({ merchant_name, original_merchant_name, description, amount: txn.amount,
        original_category, card_id: account.card_id, ...overrides });
      const { id } = upsert.get(txn.transaction_id, account.id, txn.date, merchant_name, original_merchant_name, description, txn.amount,
        result.category, original_category, result.is_transfer, result.is_cc_payment, result.is_recurring,
        account.card_id, result.estimated_points, overrides.category_override, overrides.transfer_override,
        overrides.cc_payment_override, result.hidden_by_rule, result.is_uncategorized, overrides.returned_override,
        overrides.review_state) as { id: number };
      if (pending) {
        copyTags.run(id, pending.id);
        copyEvent.run(id, pending.id);
      }
    };
    let count = 0;
    for (const page of pages) {
      for (const txn of [...page.added, ...page.modified]) { persist(txn); count++; }
    }
    for (const page of pages) for (const txn of page.removed) remove.run(txn.transaction_id);
    if (pages.some(page => page.added.length || page.modified.length || page.removed.length)) matchReturns(db, apply);
    db.prepare("UPDATE plaid_items SET cursor=?, last_synced_at=?, status='active', last_error_code=NULL, last_error_at=NULL WHERE item_id=?")
      .run(cursor, new Date().toISOString(), item.item_id);
    if (wasDemo && accounts.length) clearSeededBalances(db);
    if (!isDemo(db)) saveRealSnapshot(db);
    return count;
  }).immediate();
}

export async function syncWithPlaid(db: Db) {
  const config = plaidConfig(db);
  const itemCount = (db.prepare("SELECT COUNT(*) AS count FROM plaid_items").get() as { count: number }).count;
  if (!itemCount) return { mode: config?.mode ?? "demo", synced: 0, items: 0, failed: 0 };
  if (!config) throw new ApiError("Plaid is not configured. Restore the credentials to sync linked accounts.", 503);
  const items = db.prepare("SELECT * FROM plaid_items WHERE mode=?").all(config.mode) as Item[];
  if (items.length !== itemCount) throw new ApiError("The linked accounts use a different Plaid environment.", 409);
  let synced = 0;
  let failed = 0;
  for (const item of items) {
    try { synced += await syncItem(db, config.client, item); }
    catch (error) {
      const code = syncErrorCode(error);
      const status = code === "ITEM_LOGIN_REQUIRED" ? "reconnect_required" : "sync_error";
      db.prepare("UPDATE plaid_items SET status=?, last_error_code=?, last_error_at=? WHERE item_id=? AND access_token=?")
        .run(status, code ?? "SYNC_FAILED", new Date().toISOString(), item.item_id, item.access_token);
      failed++;
    }
  }
  if (failed === items.length) throw new ApiError("Plaid sync failed. Check linked institutions and try again.", 502);
  return { mode: config.mode, synced, items: items.length, failed };
}
