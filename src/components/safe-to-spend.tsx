import type { ReactNode } from "react";
import { type BudgetData, money, monthLabel } from "./data";
import { Panel } from "./ui";

const incomeLabels = { actual: "received income", expected: "expected income", average: "3-month average income", none: "no income yet" };

export function SafeToSpend({ budget, pinned = false, children }: { budget: BudgetData; pinned?: boolean; children?: ReactNode }) {
  const { flex, leftToSpend, pace, income, month, current } = budget;
  const over = leftToSpend !== null && leftToSpend < 0;
  const used = flex.available && flex.available > 0 ? Math.min(100, Math.max(0, flex.spent / flex.available * 100)) : flex.spent > 0 ? 100 : 0;
  const behind = pace !== null && pace.difference > 0;
  return <Panel className="safe-to-spend" title="Safe to Spend" subtitle={`${monthLabel(month)}${pinned ? " · current budget month, not the selected period" : ""}`} action={children}>
    {leftToSpend === null ? <p className="muted">Add expected income or a flex target on Budgets to see what’s left to spend.</p> : <>
      <div className="safe-amount">
        <strong className={over ? "rose" : "emerald"}>{money(leftToSpend)}</strong>
        <span className="muted">{over ? "over your flex budget" : "left of flex budget"}{budget.dailySafeToSpend !== null && !over && ` · ${money(budget.dailySafeToSpend)}/day for ${budget.daysRemaining} day${budget.daysRemaining === 1 ? "" : "s"}`}</span>
      </div>
      <div className="budget-progress" role="progressbar" aria-label="Flex budget used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(used)}>
        <b className={over ? "over" : behind ? "ahead" : ""} style={{ width: `${used}%` }} />
        {pace && <i title="Today" style={{ left: `${pace.day / pace.days * 100}%` }} />}
      </div>
      <div className="safe-details muted">
        <span>{money(flex.spent)} spent of {money(flex.available)}</span>
        {pace && <span className={behind ? "rose" : "emerald"}>{money(Math.abs(pace.difference))} {behind ? "ahead of" : "under"} pace (day {pace.day} of {pace.days})</span>}
        <span>{money(budget.reserved)} set aside for Fixed & Non-Monthly</span>
        <span>{money(income.amount)} {incomeLabels[income.basis]}{current && income.basis !== "actual" && income.actual > 0 ? ` (${money(income.actual)} received)` : ""}</span>
        {budget.limitedByIncome && <span className="rose">Capped by income: your flex target is {money(flex.target)}</span>}
      </div>
    </>}
  </Panel>;
}
