import { ApiError } from "./api";
import { type Db, dataScope, isDemo } from "./db";

export type GoalKind = "savings_goal" | "sinking_fund";
type FundingMode = "allocated" | "full_balance";
type PaceStatus = "completed" | "on_track" | "behind" | "overdue" | "no_target_date";
type Source = "demo" | "real";
type GoalFields = {
  name: string; kind: GoalKind; target_amount: number; target_date: string | null;
  account_id: number | null; funding_mode: FundingMode; allocated_amount: number;
  monthly_contribution: number; notes: string | null; archived: boolean;
};
type GoalRow = Omit<GoalFields, "archived"> & { id: number; archived: 0 | 1; created_at: string; updated_at: string };
type GoalAccount = { id: number; name: string; institution: string; mask: string | null; type: "checking" | "savings" | "cash" | "investment"; balance: number | null };
export type GoalItem = Omit<GoalRow, "archived"> & {
  archived: boolean; account: GoalAccount | null; fundedAmount: number; progressPercent: number;
  remainingAmount: number; monthsRemaining: number | null; requiredMonthly: number | null; paceStatus: PaceStatus;
};
const linkableTypes = "type IN ('checking','savings','cash','investment')";
const cents = (amount: number) => Math.round(amount * 100);
const sumMoney = (amounts: number[]) => amounts.reduce((sum, amount) => sum + cents(amount), 0) / 100;

export function progressPercent(funded: number, target: number) {
  return target > 0 ? Math.min(100, Math.max(0, funded / target * 100)) : 0;
}

export function remainingAmount(funded: number, target: number) {
  const roundedFundedCents = cents(funded);
  const wholeFundedCents = funded < roundedFundedCents / 100 ? roundedFundedCents - 1 : roundedFundedCents;
  return Math.max(0, cents(target) - wholeFundedCents) / 100;
}

export function monthsRemaining(target: string | null, today: string) {
  if (target === null) return null;
  const [targetYear, targetMonth] = target.split("-").map(Number);
  const [year, month] = today.split("-").map(Number);
  return Math.max(0, (targetYear - year) * 12 + targetMonth - month);
}

export function requiredMonthly(remaining: number, months: number | null) {
  if (months === null || remaining === 0) return null;
  const wholeCents = cents(remaining);
  const remainingCents = wholeCents / 100 === remaining ? wholeCents : remaining * 100;
  return Math.ceil(remainingCents / Math.max(1, months)) / 100;
}

export function paceStatus(remaining: number, target: string | null, today: string, needed: number | null, planned: number): PaceStatus {
  if (remaining === 0) return "completed";
  if (target === null) return "no_target_date";
  if (target < today) return "overdue";
  return needed !== null && planned >= needed ? "on_track" : "behind";
}

function reportGoal(row: GoalRow, accounts: Map<number, GoalAccount>, today: string): GoalItem {
  const account = row.account_id === null ? null : accounts.get(row.account_id) ?? null;
  const funded = Math.max(0, row.funding_mode === "full_balance" && account ? account.balance ?? 0 : row.allocated_amount);
  const remaining = remainingAmount(funded, row.target_amount);
  const months = monthsRemaining(row.target_date, today);
  const needed = requiredMonthly(remaining, months);
  return {
    ...row, archived: Boolean(row.archived), account, fundedAmount: funded, remainingAmount: remaining,
    progressPercent: progressPercent(funded, row.target_amount), monthsRemaining: months, requiredMonthly: needed,
    paceStatus: paceStatus(remaining, row.target_date, today, needed, row.monthly_contribution),
  };
}

export function listGoals(db: Db, today = new Date().toISOString().slice(0, 10)) {
  const demo = isDemo(db);
  const accounts = db.prepare(`SELECT id, name, institution, mask, type, balance FROM accounts
    WHERE ${dataScope(demo)} AND ${linkableTypes} ORDER BY name, id`).all() as GoalAccount[];
  const byId = new Map(accounts.map(account => [account.id, account]));
  const rows = db.prepare("SELECT id, name, kind, target_amount, target_date, account_id, funding_mode, allocated_amount, monthly_contribution, notes, archived, created_at, updated_at FROM savings_goals WHERE source=? ORDER BY archived, id")
    .all(demo ? "demo" : "real") as GoalRow[];
  const goals = rows.map(row => reportGoal(row, byId, today));
  const active = goals.filter(goal => !goal.archived);
  const allocations = new Map<number, number>();
  for (const goal of active) {
    if (!goal.account) continue;
    const id = goal.account.id;
    allocations.set(id, (allocations.get(id) ?? 0) + cents(goal.fundedAmount));
  }
  const accountAllocations = accounts.map(account => {
    const allocated = allocations.get(account.id) ?? 0;
    if (account.balance === null) {
      return { ...account, allocatedTotal: allocated / 100, unallocatedBalance: null, overAllocated: false as const };
    }
    const balance = cents(account.balance);
    return { ...account, allocatedTotal: allocated / 100, unallocatedBalance: (balance - allocated) / 100,
      overAllocated: allocated > 0 && allocated > balance };
  });
  const liquid = accountAllocations.filter(account => account.type !== "investment");
  const totalFunded = sumMoney(active.map(goal => goal.fundedAmount));
  const totalTarget = sumMoney(active.map(goal => goal.target_amount));
  const fundedTowardTargets = sumMoney(active.map(goal => Math.min(goal.fundedAmount, goal.target_amount)));
  return { demo, goals, accounts: accountAllocations, summary: {
    totalFunded, totalTarget, overallProgress: progressPercent(fundedTowardTargets, totalTarget),
    totalMonthlyNeeded: sumMoney(active.map(goal => goal.requiredMonthly ?? 0)),
    totalLiquidCash: sumMoney(liquid.map(account => account.balance ?? 0)),
    totalAllocated: sumMoney(accountAllocations.map(account => account.allocatedTotal)),
    unallocatedCash: sumMoney(liquid.flatMap(account => account.unallocatedBalance === null ? [] : [account.unallocatedBalance])),
    overAllocatedCount: accountAllocations.filter(account => account.overAllocated).length,
  } };
}

export type GoalsReport = ReturnType<typeof listGoals>;

const defaults: Omit<GoalFields, "name" | "target_amount"> = {
  kind: "savings_goal", target_date: null, account_id: null, funding_mode: "allocated",
  allocated_amount: 0, monthly_contribution: 0, notes: null, archived: false,
};
const fields = new Set(["name", "target_amount", ...Object.keys(defaults)]);

function scopeOf(db: Db, demo?: unknown): Source {
  const current = isDemo(db);
  if (demo !== undefined) {
    if (typeof demo !== "boolean") throw new ApiError("Demo must be true or false.");
    if (demo !== current) throw new ApiError("The data source changed. Refresh and try again.", 409);
  }
  return current ? "demo" : "real";
}

function amount(value: unknown, label: string, positive = false) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || !Number.isSafeInteger(cents(value)) ||
      cents(value) / 100 !== value || (positive && value === 0)) {
    throw new ApiError(`${label} must be a ${positive ? "positive" : "non-negative"} dollar amount with up to two decimal places.`);
  }
  return value;
}

function dateOf(value: unknown) {
  if (value === null) return null;
  if (typeof value === "string" && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(value + "T00:00:00Z");
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value) return value;
  }
  throw new ApiError("Target date must be a valid YYYY-MM-DD date.");
}

function goalFields(db: Db, source: Source, body: Record<string, unknown>, existing?: GoalRow): GoalFields {
  const keys = Object.keys(body).filter(key => key !== "demo");
  if (!keys.length || keys.some(key => !fields.has(key))) throw new ApiError("Provide valid goal fields.");
  const { name, kind, target_amount, target_date, account_id, funding_mode, allocated_amount, monthly_contribution, notes, archived } =
    { ...defaults, ...(existing && { ...existing, archived: Boolean(existing.archived) }), ...body };
  if (typeof name !== "string" || !name.trim()) throw new ApiError("A goal name is required.");
  if (kind !== "savings_goal" && kind !== "sinking_fund") throw new ApiError("Invalid goal type.");
  if (funding_mode !== "allocated" && funding_mode !== "full_balance") throw new ApiError("Invalid funding mode.");
  if (typeof archived !== "boolean") throw new ApiError("Archived must be true or false.");
  if (notes !== null && typeof notes !== "string") throw new ApiError("Notes must be text.");
  if (account_id !== null && (typeof account_id !== "number" || !Number.isSafeInteger(account_id) || account_id < 1 ||
      !db.prepare(`SELECT 1 FROM accounts WHERE id=? AND ${dataScope(source === "demo")} AND ${linkableTypes}`).get(account_id))) {
    throw new ApiError("Choose a linkable account from the current data source.");
  }
  return {
    name: name.trim(), kind, target_amount: amount(target_amount, "Target amount", true), target_date: dateOf(target_date),
    account_id, funding_mode, allocated_amount: amount(allocated_amount, "Allocated amount"),
    monthly_contribution: amount(monthly_contribution, "Monthly contribution"), notes: notes?.trim() || null, archived,
  };
}

export function createGoal(db: Db, body: Record<string, unknown>) {
  return db.transaction(() => {
    const source = scopeOf(db, body.demo);
    const goal = goalFields(db, source, body);
    const { lastInsertRowid } = db.prepare(`INSERT INTO savings_goals
      (source, name, kind, target_amount, target_date, account_id, funding_mode, allocated_amount, monthly_contribution, notes, archived)
      VALUES (@source, @name, @kind, @target_amount, @target_date, @account_id, @funding_mode, @allocated_amount, @monthly_contribution, @notes, @archived)`)
      .run({ ...goal, source, archived: Number(goal.archived) });
    return { id: Number(lastInsertRowid) };
  }).immediate();
}

export function updateGoal(db: Db, id: number, body: Record<string, unknown>) {
  return db.transaction(() => {
    const source = scopeOf(db, body.demo);
    const existing = db.prepare("SELECT * FROM savings_goals WHERE id=? AND source=?").get(id, source) as GoalRow | undefined;
    if (!existing) throw new ApiError("Goal not found.", 404);
    const goal = goalFields(db, source, body, existing);
    db.prepare(`UPDATE savings_goals SET name=@name, kind=@kind, target_amount=@target_amount, target_date=@target_date,
      account_id=@account_id, funding_mode=@funding_mode, allocated_amount=@allocated_amount,
      monthly_contribution=@monthly_contribution, notes=@notes, archived=@archived, updated_at=CURRENT_TIMESTAMP
      WHERE id=@id AND source=@source`).run({ ...goal, id, source, archived: Number(goal.archived) });
    return { id };
  }).immediate();
}

export function deleteGoal(db: Db, id: number) {
  return db.transaction(() => {
    if (!db.prepare("DELETE FROM savings_goals WHERE id=? AND source=?").run(id, scopeOf(db)).changes) {
      throw new ApiError("Goal not found.", 404);
    }
    return { deleted: true };
  }).immediate();
}
