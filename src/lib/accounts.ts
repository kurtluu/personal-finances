import { isAccountType, isLiability } from "./account-types";
import { ApiError } from "./api";
import { isDemo, type Db } from "./db";
import { saveRealSnapshot } from "./reporting";
import { clearSeededBalances } from "./seed";

const fields = "id, name, institution, type, balance, source, updated_at";
type ManualAccount = { name: string; institution: string; type: string; balance: number };

function accountText(value: unknown, field: string) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new ApiError(`${field} is required.`);
  return text;
}

function validate(input: Record<string, unknown>): ManualAccount {
  const name = accountText(input.name, "Account name");
  const institution = accountText(input.institution, "Institution");
  const { type, balance } = input;
  if (typeof type !== "string" || !isAccountType(type)) throw new ApiError("Select a valid account type.");
  if (typeof balance !== "number" || !Number.isFinite(balance)) throw new ApiError("Enter a finite balance.");
  if (isLiability(type) && balance < 0) throw new ApiError("Enter the amount owed as a non-negative balance.");
  return { name, institution, type, balance };
}

function manualAccount(db: Db, id: number) {
  const account = db.prepare(`SELECT ${fields} FROM accounts WHERE id=?`).get(id) as
    (ManualAccount & { source: string }) | undefined;
  if (!account) throw new ApiError("Account not found.", 404);
  if (account.source !== "manual") throw new ApiError("Only manual accounts can be changed.", 403);
  return account;
}

export function listManualAccounts(db: Db) {
  return { accounts: db.prepare(`SELECT ${fields} FROM accounts WHERE source='manual' ORDER BY name, id`).all() };
}

export function listImportAccounts(db: Db) {
  return { accounts: db.prepare("SELECT id, name, institution, type, mask FROM accounts WHERE source<>'demo' ORDER BY name, id").all() };
}

export function createAccount(db: Db, input: Record<string, unknown>) {
  const account = validate(input);
  return db.transaction(() => {
    const wasDemo = isDemo(db);
    const saved = db.prepare(`INSERT INTO accounts (name, institution, type, balance, source)
      VALUES (@name, @institution, @type, @balance, 'manual') RETURNING ${fields}`).get(account);
    if (wasDemo) clearSeededBalances(db);
    saveRealSnapshot(db);
    return { account: saved };
  }).immediate();
}

export function updateAccount(db: Db, id: number, input: Record<string, unknown>) {
  return db.transaction(() => {
    const existing = manualAccount(db, id);
    const account = validate({ ...existing, ...input });
    const saved = db.prepare(`UPDATE accounts SET name=@name, institution=@institution, type=@type, balance=@balance,
      updated_at=CURRENT_TIMESTAMP WHERE id=@id RETURNING ${fields}`).get({ ...account, id });
    saveRealSnapshot(db);
    return { account: saved };
  }).immediate();
}

export function deleteAccount(db: Db, id: number) {
  return db.transaction(() => {
    manualAccount(db, id);
    if (db.prepare("SELECT 1 FROM transactions WHERE account_id=? LIMIT 1").get(id)) {
      throw new ApiError("This account has transactions and cannot be deleted.", 409);
    }
    db.prepare("DELETE FROM accounts WHERE id=?").run(id);
    saveRealSnapshot(db);
    return { deleted: true };
  }).immediate();
}
