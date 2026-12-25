"use client";

import Link from "next/link";
import { type FormEvent, useState } from "react";
import { apiRequest, type BudgetData, errorText, money, monthLabel, useResource } from "@/components/data";
import { SafeToSpend } from "@/components/safe-to-spend";
import { useFinance } from "@/components/shell";
import { CategoryDot, Feedback, Loading, PageHeading, Panel } from "@/components/ui";
import type { BudgetBucket, BudgetMode, CategoryBudget } from "@/lib/budget-math";
import { categoryColor } from "@/lib/categories";

const buckets: { value: BudgetBucket; label: string; help: string }[] = [
  { value: "fixed", label: "Fixed", help: "Bills you expect every month, set aside before they post." },
  { value: "non_monthly", label: "Non-Monthly", help: "Irregular costs you save toward each month." },
  { value: "flex", label: "Flex", help: "Day-to-day spending." },
];

type LineDraft = Partial<{ bucket: BudgetBucket; monthly_target: string; rollover_enabled: boolean; rollover_starting_balance: string }>;
type Draft = { demo?: boolean; expected_income?: string; flex_target?: string; rollover_start_month?: string; lines: Record<string, LineDraft> };

const optionalAmount = (value: string) => value.trim() === "" ? null : Number(value);

export default function Budgets() {
  const { version, refresh } = useFinance();
  const [selected, setSelected] = useState("");
  const { data, error } = useResource<BudgetData>(selected ? `budgets?month=${selected}` : "budgets", version);
  const [stored, setDraft] = useState<Draft>({ lines: {} });
  // Edits made against demo data never carry over to the real plan.
  const draft: Draft = stored.demo === data?.demo ? stored : { lines: {} };
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [saved, setSaved] = useState(false);

  const save = async (body: Record<string, unknown>, after: () => void) => {
    setBusy(true); setSaveError(undefined); setSaved(false);
    try { await apiRequest("budgets", "PUT", { month: data?.month, demo: data?.demo, ...body }); after(); refresh(); }
    catch (e) { setSaveError(errorText(e)); refresh(); }
    finally { setBusy(false); }
  };
  const edit = (change: Partial<Draft>) => { setSaved(false); setDraft({ ...draft, demo: data?.demo, ...change }); };
  const editLine = (category: string, change: LineDraft) => edit({ lines: { ...draft.lines, [category]: { ...draft.lines[category], ...change } } });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!data) return;
    void save({
      ...(draft.expected_income !== undefined && { expected_income: optionalAmount(draft.expected_income) }),
      ...(draft.flex_target !== undefined && { flex_target: optionalAmount(draft.flex_target) }),
      ...(draft.rollover_start_month !== undefined && { rollover_start_month: draft.rollover_start_month || null }),
      categories: data.lines.map(line => {
        const change = draft.lines[line.category] ?? {};
        return {
          category: line.category,
          bucket: change.bucket ?? line.bucket,
          monthly_target: Number(change.monthly_target ?? line.monthly_target),
          rollover_enabled: change.rollover_enabled ?? line.rollover_enabled,
          rollover_starting_balance: Number(change.rollover_starting_balance ?? line.rollover_starting_balance),
        } satisfies CategoryBudget;
      }),
    }, () => { setDraft({ lines: {} }); setSaved(true); });
  };

  const mode = data?.settings.mode;
  const setMode = (next: BudgetMode) => { if (next !== mode) void save({ mode: next }, () => {}); };

  return <>
    <PageHeading eyebrow="SPENDING PLAN" title="Budgets" description="Set monthly targets and see what’s safe to spend." />
    <Feedback error={saveError ?? error} />
    {saved && <p className="notice success" role="status">Budget saved.</p>}
    {!data ? !error && <Loading /> : <>
      <div className="budget-toolbar">
        <label className="month-control"><span>Month</span><select aria-label="Budget month" value={selected || data.month} onChange={e => { setSelected(e.target.value); setSaved(false); }}>
          {data.months.map(month => <option key={month} value={month}>{monthLabel(month)}</option>)}
        </select></label>
        <div className="segments" aria-label="Budget style">
          <button type="button" disabled={busy} aria-pressed={mode === "flex"} onClick={() => setMode("flex")}>Flex Buckets</button>
          <button type="button" disabled={busy} aria-pressed={mode === "category"} onClick={() => setMode("category")}>Category Targets</button>
        </div>
      </div>
      <SafeToSpend budget={data} />
      <form onSubmit={submit}>
        <Panel className="section-gap" title="Plan" subtitle="Targets apply to every month.">
          <div className="filters compact">
            <label><span>Expected monthly income</span><input type="number" inputMode="decimal" min="0" step="0.01" placeholder="3-month average" value={draft.expected_income ?? data.settings.expected_income ?? ""} onChange={e => edit({ expected_income: e.target.value })} /></label>
            {mode === "flex" && <label><span>Flex monthly target</span><input type="number" inputMode="decimal" min="0" step="0.01" placeholder="Income minus set-asides" value={draft.flex_target ?? data.settings.flex_target ?? ""} onChange={e => edit({ flex_target: e.target.value })} /></label>}
            <label><span>Rollover starts</span><input type="month" value={draft.rollover_start_month ?? data.settings.rollover_start_month ?? ""} onChange={e => edit({ rollover_start_month: e.target.value })} /></label>
          </div>
        </Panel>
        {buckets.map(bucket => {
          const lines = data.lines.filter(line => line.bucket === bucket.value);
          const pooled = mode === "flex" && bucket.value === "flex";
          const spent = bucket.value === "flex" ? data.flex.spent : lines.reduce((sum, line) => sum + line.spent, 0);
          const target = pooled ? data.flex.target : lines.reduce((sum, line) => sum + line.monthly_target, 0);
          return <Panel key={bucket.value} className="section-gap" title={bucket.label} subtitle={pooled ? "Day-to-day spending shares one flex target." : bucket.help}
            action={<span className="muted">{money(spent)} spent{target !== null && ` · ${money(target)} target`}</span>}>
            {!lines.length && <p className="muted">No categories in this bucket.</p>}
            {lines.map(line => {
              const change = draft.lines[line.category] ?? {};
              const rollover = change.rollover_enabled ?? line.rollover_enabled;
              return <div className="budget-row" key={line.category}>
                <div className="budget-name">
                  <Link className="category-link" href={{ pathname: "/transactions", query: { category: line.category, month: data.month } }}><CategoryDot color={categoryColor(line.category)} />{line.category}</Link>
                  <small className="muted">{money(line.spent)} spent{!pooled && <> · <span className={line.remaining < 0 ? "rose" : ""}>{money(Math.abs(line.remaining))} {line.remaining < 0 ? "over" : "left"}</span></>}{!pooled && line.carried !== 0 && ` · ${money(line.carried)} rolled over`}</small>
                </div>
                <label><span>Bucket</span><select aria-label={`Bucket for ${line.category}`} value={change.bucket ?? line.bucket} onChange={e => editLine(line.category, { bucket: e.target.value as BudgetBucket })}>{buckets.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label>
                {!pooled && <>
                  <label><span>Monthly target</span><input aria-label={`Monthly target for ${line.category}`} type="number" inputMode="decimal" min="0" step="0.01" required value={change.monthly_target ?? line.monthly_target} onChange={e => editLine(line.category, { monthly_target: e.target.value })} /></label>
                  <label className="checkbox"><input type="checkbox" aria-label={`Rollover for ${line.category}`} checked={rollover} onChange={e => editLine(line.category, { rollover_enabled: e.target.checked })} />Rollover</label>
                  {rollover && <label><span>Starting balance</span><input aria-label={`Starting balance for ${line.category}`} type="number" step="0.01" required value={change.rollover_starting_balance ?? line.rollover_starting_balance} onChange={e => editLine(line.category, { rollover_starting_balance: e.target.value })} /></label>}
                </>}
              </div>;
            })}
          </Panel>;
        })}
        <div className="button-row"><button className="button primary" disabled={busy}>{busy ? "Saving…" : "Save budget"}</button></div>
      </form>
    </>}
  </>;
}
