"use client";

import Link from "next/link";
import { type FormEvent, useState } from "react";
import { CartesianGrid, Legend, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { apiRequest, errorText, money, shortMoney, useResource } from "@/components/data";
import { useFinance } from "@/components/shell";
import { axisColor, chartTooltip, Empty, Feedback, Loading, PageHeading, Panel, Stat } from "@/components/ui";
import type { CashFlow } from "@/lib/cash-flow";

const horizons = [30, 60, 90] as const;
const shortDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const fullDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const dateLabel = (date: string, full = false) => (full ? fullDate : shortDate).format(new Date(`${date}T00:00:00Z`));
const eventLabels = { income: "Expected income", bill: "Recurring bill", payment: "Statement payment" };
const checkingColor = "#6ee7b7";
const creditColor = "#c4b5fd";

function StatementForm({ cardId, statement, checking, afterSave }: {
  cardId: number; statement?: CashFlow["statements"][number]; checking: CashFlow["accounts"]; afterSave: () => void;
}) {
  const [error, setError] = useState<string>();
  const [success, setSuccess] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(Boolean(statement));
  async function save(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    const form = event ? new FormData(event.currentTarget) : null;
    setBusy(true); setError(undefined); setSuccess(undefined);
    try {
      await apiRequest("cash-flow", "PUT", form
        ? { cardId, checkingId: Number(form.get("checking")), date: form.get("date"), amount: Number(form.get("amount")) }
        : { cardId, date: null });
      setSaved(Boolean(form));
      setSuccess(form ? "Statement saved." : "Statement removed.");
      afterSave();
    } catch (error) { setError(errorText(error)); }
    finally { setBusy(false); }
  }
  return <form className="stack" onSubmit={save}>
    <div className="cash-flow-form">
      <label>Pay from<select name="checking" defaultValue={statement ? statement.checkingId ?? "" : checking.length === 1 ? checking[0].id : ""} required>
        <option value="" disabled>Select checking account</option>
        {checking.map(account => <option key={account.id} value={account.id}>{account.name}</option>)}
      </select></label>
      <label>Due date<input name="date" type="date" defaultValue={statement?.date} required /></label>
      <label>Remaining amount ($)<input name="amount" type="number" min="0.01" max="100000000" step="0.01" inputMode="decimal" defaultValue={statement && statement.amountCents / 100} required /></label>
    </div>
    <div className="button-row">
      <button className="button primary" disabled={busy || !checking.length}>Save statement</button>
      {saved && <button className="button danger" type="button" disabled={busy} onClick={() => void save()}>Remove statement</button>}
      {success && <span className="muted" role="status">{success}</span>}
    </div>
    <Feedback error={error} />
  </form>;
}

function Statements({ data, refresh }: { data: CashFlow; refresh: () => void }) {
  const [cardId, setCardId] = useState(0);
  const cards = data.accounts.filter(account => account.type === "credit");
  const checking = data.accounts.filter(account => account.type === "checking");
  const selectable = checking.length ? cards : cards.filter(account => data.statements.some(row => row.cardId === account.id));
  const selected = selectable.find(account => account.id === cardId);
  return <Panel title="Credit card statements" subtitle="Enter the remaining amount you plan to pay by the due date. Update or remove it when it’s paid; later statements aren’t guessed.">
    {(!cards.length || !checking.length) && <Empty>A checking account and a credit card are needed to schedule statement payments.</Empty>}
    {data.statements.length > 0 && <ul className="record-list cash-flow-statements">{data.statements.map(row =>
      <li key={row.cardId}><div><strong>{cards.find(account => account.id === row.cardId)?.name}</strong>
        <small>Due {dateLabel(row.date, true)}{row.checkingId === null ? " · Select a funding account to include in the forecast"
          : row.date < data.asOf && " · Past due (outside projection)"}</small></div>
        <b>{money(row.amountCents / 100)}</b></li>)}</ul>}
    {selectable.length > 0 && <>
      <label className="cash-flow-field">Credit card<select value={selected?.id ?? ""} onChange={event => setCardId(Number(event.target.value))}>
        <option value="">Select a card to add or edit</option>
        {selectable.map(account => <option key={account.id} value={account.id}>{account.name}</option>)}
      </select></label>
      {selected && <StatementForm key={selected.id} cardId={selected.id} checking={checking}
        statement={data.statements.find(row => row.cardId === selected.id)} afterSave={refresh} />}
    </>}
  </Panel>;
}

function Forecast({ data, refresh }: { data: CashFlow; refresh: () => void }) {
  const [horizon, setHorizon] = useState<(typeof horizons)[number]>(30);
  const [accountId, setAccountId] = useState(0);
  const [activityOnly, setActivityOnly] = useState(false);
  const daily = data.daily.slice(0, horizon);
  const last = daily[daily.length - 1];
  const points = [data.today ?? data.opening, ...daily];
  const lowest = [data.opening, ...points].reduce<CashFlow["opening"] | undefined>((min, row) =>
    row.checking !== null && (!min || row.checking < min.checking!) ? row : min, undefined);
  const selected = data.accounts.find(account => account.id === accountId);
  const accountNames = new Map(data.accounts.map(account => [account.id, account.name]));
  const visibleDays = (data.today ? points : daily).map(row => ({ ...row, events: selected
    ? row.events.filter(event => event.accountId === selected.id || event.fromAccountId === selected.id) : row.events }))
    .filter(row => !activityOnly || row.events.length);
  const hasBalance = selected ? selected.balance !== null : data.opening.checking !== null || data.opening.credit !== null;
  const excluded = data.excludedBills.filter(row => row.date <= last.date);
  const axis = { tick: { fill: axisColor, fontSize: 11 }, axisLine: false, tickLine: false };

  return <div className="cash-flow-stack">
    <div className="cash-flow-toolbar">
      <p className="muted">{data.demo ? "Demo snapshot" : "Starting balances"} · {dateLabel(data.asOf, true)} → {dateLabel(last.date, true)}</p>
      <div className="button-row" role="group" aria-label="Projection horizon">{horizons.map(days =>
        <button key={days} type="button" className={days === horizon ? "button primary" : "button"} aria-pressed={days === horizon} onClick={() => setHorizon(days)}>{days} days</button>)}</div>
    </div>
    <div className="stats-grid three-stats cash-flow-stats">
      <Stat label="PROJECTED CHECKING" value={money(last.checking)} detail={`On ${dateLabel(last.date)}`} color={last.checking !== null && last.checking < 0 ? "rose" : "emerald"} />
      <Stat label="PROJECTED CARD BALANCE" value={money(last.credit)} detail={`Amount owed on ${dateLabel(last.date)}`} />
      <Stat label="LOWEST CHECKING" value={money(lowest?.checking ?? null)} detail={lowest ? `On ${dateLabel(lowest.date)}` : "No account balance"} color={lowest?.checking != null && lowest.checking < 0 ? "rose" : ""} />
    </div>
    <Panel title="Projected balances" subtitle="Combined balances by default. Choose an account to see its forecast." action={
      <label className="month-control"><select aria-label="Forecast account" value={selected?.id ?? 0} onChange={event => setAccountId(Number(event.target.value))}>
        <option value={0}>All accounts</option>
        {data.accounts.map(account => <option key={account.id} value={account.id}>{account.name}</option>)}
      </select></label>
    }>
      {hasBalance ? <div className="chart-medium"><ResponsiveContainer width="100%" height="100%"><LineChart data={points} margin={{ top: 8, right: 8 }}>
        <CartesianGrid vertical={false} stroke="#27272a" strokeDasharray="4 5" />
        <XAxis dataKey="date" interval="preserveStartEnd" minTickGap={27} tickFormatter={value => dateLabel(value)} {...axis} />
        <YAxis width={59} tickFormatter={shortMoney} {...axis} />
        <ReferenceLine y={0} stroke="#62626b" />
        <Tooltip contentStyle={chartTooltip} labelFormatter={label => dateLabel(String(label), true)} formatter={value => money(Number(value))} />
        <Legend wrapperStyle={{ fontSize: 12 }} />
        {selected ? <Line type="stepAfter" dataKey={`balances.${selected.id}`} name={selected.name} stroke={selected.type === "checking" ? checkingColor : creditColor} strokeWidth={2} dot={false} isAnimationActive={false} /> : <>
          {data.opening.checking !== null && <Line type="stepAfter" dataKey="checking" name="Checking" stroke={checkingColor} strokeWidth={2} dot={false} isAnimationActive={false} />}
          {data.opening.credit !== null && <Line type="stepAfter" dataKey="credit" name="Cards (owed)" stroke={creditColor} strokeWidth={2} dot={false} isAnimationActive={false} />}
        </>}
      </LineChart></ResponsiveContainer></div> : <Empty>No current balance to project for this selection. Sync a linked account to populate its balance.</Empty>}
      <div className="cash-flow-notes muted">
        <p>Estimates use the latest account balances and expected pay, active bills, and entered card payments. Everyday spending, budget targets, and unscheduled payments are not included.</p>
        {data.accounts.some(account => account.balance === null) && <p>Accounts without a current balance are excluded from the totals.</p>}
        {excluded.length > 0 && <p>{excluded.length} recurring {excluded.length === 1 ? "bill has" : "bills have"} no checking or card account in this forecast. Review them in <Link href="/recurring">Bills &amp; Subscriptions</Link>.</p>}
      </div>
    </Panel>
    <Statements data={data} refresh={refresh} />
    <Panel title="Day-by-day forecast" subtitle={selected ? `End-of-day balance for ${selected.name}` : "End-of-day balances and scheduled activity"} action={
      <label className="inline-label muted"><input type="checkbox" checked={activityOnly} onChange={event => setActivityOnly(event.target.checked)} /> Activity only</label>
    }>
      {visibleDays.length ? <div className="table-wrap cash-flow-table"><table>
        <thead><tr><th scope="col">Date</th>{selected ? <th scope="col" className="right">Balance</th> : <>
          <th scope="col" className="right">Checking</th><th scope="col" className="right">Cards owed</th>
        </>}</tr></thead>
        <tbody>{visibleDays.map(row => <ForecastRow key={row.date} row={row} selected={selected} accountNames={accountNames} />)}</tbody>
      </table></div> : <Empty>No scheduled activity for this selection.</Empty>}
    </Panel>
  </div>;
}

function ForecastRow({ row, selected, accountNames }: {
  row: CashFlow["daily"][number]; selected?: CashFlow["accounts"][number]; accountNames: Map<number, string>;
}) {
  return <>
    <tr><th scope="row"><time dateTime={row.date}>{dateLabel(row.date)}</time></th>
      {selected ? <td className="right">{money(row.balances[selected.id])}</td> : <>
        <td className={row.checking !== null && row.checking < 0 ? "right rose" : "right"}>{money(row.checking)}</td>
        <td className="right">{money(row.credit)}</td>
      </>}
    </tr>
    {row.events.length > 0 && <tr><td colSpan={selected ? 2 : 3}><ul className="cash-flow-events">
      {row.events.map((event, i) => <li key={i}><span><strong>{event.name}</strong><small>
        {eventLabels[event.kind]} · {event.fromAccountId ? `From ${accountNames.get(event.fromAccountId)}` : accountNames.get(event.accountId)}
      </small></span><b className={event.kind === "income" ? "emerald" : ""}>{money(event.amount)}</b></li>)}
    </ul></td></tr>}
  </>;
}

export default function CashFlowPage() {
  const { version, refresh } = useFinance();
  const { data, error } = useResource<CashFlow>("cash-flow", version);
  return <>
    <PageHeading eyebrow="LOOKING AHEAD" title="Cash flow projection" description="See where checking and credit card balances could land after expected income, bills, and statement payments." />
    <Feedback error={error} />
    {data ? <Forecast data={data} refresh={refresh} /> : !error && <Loading />}
  </>;
}
