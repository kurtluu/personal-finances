"use client";

import { Plus, TriangleAlert } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { apiRequest, errorText, money, useResource } from "@/components/data";
import { useFinance } from "@/components/shell";
import { Empty, Feedback, Loading, PageHeading, Panel, Stat } from "@/components/ui";
import type { GoalItem, GoalKind, GoalsReport } from "@/lib/goals";

const kinds: Record<GoalKind, string> = { savings_goal: "Savings goal", sinking_fund: "Sinking fund" };
const pace = { completed: "Completed", on_track: "On track", behind: "Behind", overdue: "Overdue", no_target_date: "No target date" };
const filters = [
  ["all", "All"], ["savings_goal", "Savings Goals"], ["sinking_fund", "Sinking Funds"], ["completed", "Completed"], ["archived", "Archived"],
] as const;
type Filter = typeof filters[number][0];
type Action = { type: "create" } | { type: "edit" | "adjust" | "delete"; goal: GoalItem };
type Accounts = GoalsReport["accounts"];
const dateLabel = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1, roundingMode: "trunc" });
const progressLabel = (progress: number) => percent.format(progress / 100);
const accountLabel = ({ name, institution, mask }: Accounts[number] | NonNullable<GoalItem["account"]>) =>
  `${name} · ${institution}${mask ? ` · •••• ${mask}` : ""}`;

function GoalCard({ goal, disabled, open }: { goal: GoalItem; disabled: boolean; open: (action: Action) => void }) {
  return <article className="panel goal-card">
    <div className="goal-card-heading">
      <div><p className="goal-kind">{kinds[goal.kind]}</p><h2>{goal.name}</h2></div>
      <span className={`goal-pace ${goal.archived ? "" : goal.paceStatus}`}>{goal.archived ? "Archived" : pace[goal.paceStatus]}</span>
    </div>
    <div className="goal-funded"><div><strong>{money(goal.fundedAmount)}</strong> <span className="muted">of {money(goal.target_amount)}</span></div>
      <span>{progressLabel(goal.progressPercent)}</span></div>
    <progress aria-label={`${goal.name} funding progress`} value={goal.progressPercent} max={100} />
    <dl className="goal-details">
      <div><dt>Remaining</dt><dd>{money(goal.remainingAmount)}</dd></div>
      <div><dt>Target date</dt><dd>{goal.target_date ? <time dateTime={goal.target_date}>{dateLabel.format(new Date(goal.target_date + "T00:00:00Z"))}</time> : "Not set"}</dd></div>
      <div><dt>{goal.monthsRemaining === 0 && goal.remainingAmount > 0 ? "Needed now" : "Needed per month"}</dt><dd>{money(goal.requiredMonthly)}</dd></div>
      <div><dt>Planned per month</dt><dd>{money(goal.monthly_contribution)}</dd></div>
    </dl>
    <div className="goal-account"><strong>{goal.account ? accountLabel(goal.account) : "No linked account"}</strong>
      <span>{goal.funding_mode === "full_balance" && goal.account ? "Tracks the full account balance" :
        goal.funding_mode === "full_balance" ? "Using the manual amount until an account is linked" : "Manual allocation"}</span>
    </div>
    {goal.notes && <p className="goal-notes muted">{goal.notes}</p>}
    <div className="goal-actions">
      {!goal.archived && (goal.funding_mode === "allocated" || !goal.account) &&
        <button className="button" disabled={disabled} onClick={() => open({ type: "adjust", goal })}>Adjust allocation</button>}
      <button className="button" disabled={disabled} aria-label={`Edit ${goal.name}`} onClick={() => open({ type: "edit", goal })}>Edit</button>
      <button className="button danger" disabled={disabled} aria-label={`Delete ${goal.name}`} onClick={() => open({ type: "delete", goal })}>Delete</button>
    </div>
  </article>;
}

function GoalFields({ goal, accounts }: { goal?: GoalItem; accounts: Accounts }) {
  const [mode, setMode] = useState(goal?.funding_mode ?? "allocated");
  const [account, setAccount] = useState(String(goal?.account_id ?? ""));
  return <div className="goal-form-grid">
    <label><span>Name</span><input name="name" required defaultValue={goal?.name} placeholder="e.g. Emergency fund" /></label>
    <label><span>Type</span><select name="kind" defaultValue={goal?.kind ?? "savings_goal"}>
      {Object.entries(kinds).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </select></label>
    <label><span>Target amount ($)</span><input name="target_amount" type="number" min="0.01" step="0.01" inputMode="decimal" required defaultValue={goal?.target_amount} /></label>
    <label><span>Target date (optional)</span><input name="target_date" type="date" defaultValue={goal?.target_date ?? ""} /></label>
    <label><span>Linked account</span><select name="account_id" value={account} onChange={event => setAccount(event.target.value)}>
      <option value="">No linked account</option>
      {accounts.map(item => <option key={item.id} value={item.id}>{accountLabel(item)}</option>)}
    </select></label>
    <label><span>Funding mode</span><select name="funding_mode" value={mode} onChange={event => setMode(event.target.value as GoalItem["funding_mode"])}>
      <option value="allocated">Manual allocation</option><option value="full_balance">Full account balance</option>
    </select></label>
    <label><span>{mode === "full_balance" ? "Fallback amount ($)" : "Allocated amount ($)"}</span>
      <input name="allocated_amount" type="number" min="0" step="0.01" inputMode="decimal" defaultValue={goal?.allocated_amount ?? 0} /></label>
    <label><span>Planned per month ($)</span><input name="monthly_contribution" type="number" min="0" step="0.01" inputMode="decimal" defaultValue={goal?.monthly_contribution ?? 0} /></label>
    {mode === "full_balance" && <p className="muted goal-form-wide">{account ? "Uses the current linked balance. The fallback applies if the account is unlinked." :
      "Choose a linked account to track its balance. Until then, the fallback amount counts toward the goal."}</p>}
    <label className="goal-form-wide"><span>Notes (optional)</span><textarea name="notes" rows={2} defaultValue={goal?.notes ?? ""} /></label>
    {goal && <label className="goal-checkbox goal-form-wide"><input type="checkbox" name="archived" defaultChecked={goal.archived} /> Archive this goal</label>}
  </div>;
}

function GoalDialog({ action, report, disabled, close, refresh, notify }: {
  action: Action; report: GoalsReport; disabled: boolean; close: () => void; refresh: () => void; notify: (message: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => { dialog.current?.showModal(); }, []);
  const goal = "goal" in action ? action.goal : undefined;
  let title: string, content: ReactNode, submitLabel: string;
  if (action.type === "delete") {
    title = "Delete goal?";
    content = <p className="goal-dialog-copy">Delete <strong>{action.goal.name}</strong>? This removes its tracking and allocation only. It does not change your account balance.</p>;
    submitLabel = "Delete goal";
  } else if (action.type === "adjust") {
    title = "Adjust allocation";
    content = <div className="goal-form-grid">
      <p className="goal-dialog-copy goal-form-wide">Set the total amount allocated to <strong>{action.goal.name}</strong>. This does not transfer money.</p>
      <label className="goal-form-wide"><span>Allocated amount ($)</span>
        <input name="allocated_amount" type="number" min="0" step="0.01" inputMode="decimal" required defaultValue={action.goal.allocated_amount} /></label>
    </div>;
    submitLabel = "Save allocation";
  } else {
    title = goal ? "Edit goal" : "New goal";
    content = <GoalFields goal={goal} accounts={report.accounts} />;
    submitLabel = goal ? "Save changes" : "Create goal";
  }
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const path = goal ? `goals/${goal.id}` : "goals";
    setPending(true);
    setError(undefined);
    try {
      if (action.type === "delete") {
        await apiRequest(path, "DELETE");
      } else {
        const body = action.type === "adjust" ? { allocated_amount: Number(form.get("allocated_amount")) } : {
          name: form.get("name"), kind: form.get("kind"), target_amount: Number(form.get("target_amount")),
          target_date: form.get("target_date") || null, account_id: Number(form.get("account_id")) || null,
          funding_mode: form.get("funding_mode"), allocated_amount: Number(form.get("allocated_amount")),
          monthly_contribution: Number(form.get("monthly_contribution")), notes: form.get("notes"),
          archived: form.has("archived"),
        };
        await apiRequest(path, goal ? "PATCH" : "POST", { ...body, demo: report.demo });
      }
      notify(action.type === "delete" ? "Goal deleted." : action.type === "adjust" ? "Allocation updated." : goal ? "Goal saved." : "Goal created.");
      refresh();
      close();
    } catch (error) {
      setError(errorText(error));
      refresh();
    } finally { setPending(false); }
  };
  return <dialog className="panel goal-dialog" ref={dialog} aria-labelledby="goal-dialog-title" onCancel={event => {
    event.preventDefault();
    if (!pending) close();
  }}>
    <div className="panel-heading"><h2 id="goal-dialog-title">{title}</h2></div>
    <Feedback error={error} />
    <form onSubmit={submit}>
      {content}
      <div className="goal-actions">
        <button type="button" className="button" disabled={pending} onClick={close}>Cancel</button>
        <button className={`button ${action.type === "delete" ? "danger" : "primary"}`} disabled={disabled || pending}>{pending ? "Saving…" : submitLabel}</button>
      </div>
    </form>
  </dialog>;
}

function AccountAllocations({ accounts }: { accounts: Accounts }) {
  return <Panel title="Account Allocations" subtitle="See what is earmarked in each linked account. Tracking a goal does not move money.">
    {!accounts.length ? <Empty>No eligible accounts yet. You can still track goals with a manual allocation.</Empty> :
      <ul className="goal-account-list">{accounts.map(account => <li key={account.id}>
        <div><h3>{account.name}</h3><p className="muted">{account.institution}{account.mask && ` · •••• ${account.mask}`}</p></div>
        <dl className="goal-details">
          <div><dt>Balance</dt><dd>{money(account.balance)}</dd></div>
          <div><dt>Allocated</dt><dd>{money(account.allocatedTotal)}</dd></div>
          <div><dt>{account.overAllocated ? "Over-allocated by" : "Unallocated"}</dt>
            <dd className={account.overAllocated ? "rose" : ""}>{money(account.overAllocated ? -account.unallocatedBalance : account.unallocatedBalance)}</dd></div>
        </dl>
      </li>)}</ul>}
  </Panel>;
}

export default function Goals() {
  const { version, refresh } = useFinance();
  const resource = useResource<GoalsReport>("goals", version);
  const { data, error } = resource;
  const loading = "loading" in resource;
  const [filter, setFilter] = useState<Filter>("all");
  const [active, setActive] = useState<{ demo: boolean; action: Action }>();
  const [message, setMessage] = useState<string>();
  const action = active?.demo === data?.demo ? active?.action : undefined;
  const summary = data?.summary;
  const visible = data?.goals.filter(goal => filter === "archived" ? goal.archived : !goal.archived &&
    (filter === "all" || (filter === "completed" ? goal.paceStatus === "completed" : goal.kind === filter))) ?? [];
  const open = (action: Action) => {
    if (!data || loading) return;
    setMessage(undefined);
    setActive({ demo: data.demo, action });
  };
  return <div className="goals-page">
    <div className="goals-heading">
      <PageHeading eyebrow="SAVINGS PLAN" title="Goals" description="Set money aside for milestones and irregular expenses, and see how much you still need to save." />
      <button className="button primary" disabled={!data || loading} onClick={() => open({ type: "create" })}><Plus size={16} /> New goal</button>
    </div>
    <Feedback error={error} />
    {message && <p className="notice success" role="status">{message}</p>}
    {!data || !summary ? !error && <Loading /> : <>
      <div className="stats-grid">
        <Stat label="TOTAL FUNDED" value={money(summary.totalFunded)} detail={`of ${money(summary.totalTarget)} · ${progressLabel(summary.overallProgress)} funded`} color="emerald" />
        <Stat label="MONTHLY NEEDED" value={money(summary.totalMonthlyNeeded)} detail="Includes amounts due now" />
        <Stat label="UNALLOCATED CASH" value={money(summary.unallocatedCash)} detail={`of ${money(summary.totalLiquidCash)} in cash accounts`} color={summary.unallocatedCash < 0 ? "rose" : ""} />
        <Stat label="ACCOUNT ALLOCATIONS" value={money(summary.totalAllocated)} detail="Earmarked across linked accounts" />
      </div>
      {summary.overAllocatedCount > 0 && <div className="notice goal-warning" role="status"><TriangleAlert size={18} />
        <p><strong>{summary.overAllocatedCount === 1 ? "One account is over-allocated." : `${summary.overAllocatedCount} accounts are over-allocated.`}</strong> The total earmarked exceeds the account balance. Review the allocations below.</p>
      </div>}
      <div className="segments goal-filters" role="group" aria-label="Filter goals">
        {filters.map(([value, label]) => <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>)}
      </div>
      {visible.length ? <div className="goal-grid section-gap">{visible.map(goal => <GoalCard key={goal.id} goal={goal} disabled={loading} open={open} />)}</div> :
        <div className="panel section-gap"><Empty>{filter === "all" ? "No goals yet. Create a goal to start setting money aside." : "No goals match this filter."}</Empty></div>}
      <AccountAllocations accounts={data.accounts} />
      {action && <GoalDialog action={action} report={data} disabled={loading} close={() => setActive(undefined)} refresh={refresh}
        notify={text => { setMessage(text); if (action.type === "create") setFilter("all"); }} />}
    </>}
  </div>;
}
