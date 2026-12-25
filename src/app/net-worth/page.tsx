"use client";

import Link from "next/link";
import { type FormEvent, useState } from "react";
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { apiRequest, errorText, money, monthLabel, shortMoney, useResource } from "@/components/data";
import { ExportLinks } from "@/components/export-links";
import { useFinance } from "@/components/shell";
import { axisColor, chartTooltip, Empty, Feedback, Loading, PageHeading, Panel, Stat } from "@/components/ui";
import { assetTypes, isLiability, liabilityTypes } from "@/lib/account-types";
import type { Investments } from "@/lib/investments";
import type { netWorth } from "@/lib/reporting";

type Worth = ReturnType<typeof netWorth>;
type Account = Worth["assets"][number];
type Mutate = (method: "POST" | "PATCH" | "DELETE", id?: number, body?: unknown) => Promise<boolean>;

function AccountRow({ row, busy, mutate }: { row: Account; busy: boolean; mutate: Mutate }) {
  const [editing, setEditing] = useState(false);
  const manual = row.source === "manual";
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const balance = Number(new FormData(event.currentTarget).get("balance"));
    if (await mutate("PATCH", row.id, { balance })) setEditing(false);
  };
  return <li className={manual ? "manual-account" : undefined}>
    <div><strong>{row.name}</strong><small>{row.institution}{row.mask && ` · •••• ${row.mask}`}{manual && " · Manual"}</small></div>
    <b>{money(row.balance)}</b>
    {manual && !editing && <span className="manual-actions">
      <button type="button" className="button" disabled={busy} aria-label={`Edit balance for ${row.name}`} onClick={() => setEditing(true)}>Edit balance</button>
      <button type="button" className="button" disabled={busy} aria-label={`Delete ${row.name}`} onClick={() => {
        if (window.confirm(`Delete ${row.name}?`)) void mutate("DELETE", row.id);
      }}>Delete</button>
    </span>}
    {manual && editing && <form className="filters compact manual-balance" onSubmit={save}>
      <label><span>New balance</span><input name="balance" type="number" step="any" min={isLiability(row.type) ? 0 : undefined}
        defaultValue={row.balance ?? ""} aria-label={`New balance for ${row.name}`} required disabled={busy} /></label>
      <button className="button primary" disabled={busy}>Save</button>
      <button type="button" className="button" disabled={busy} onClick={() => setEditing(false)}>Cancel</button>
    </form>}
  </li>;
}

function Balances({ accounts, busy, mutate }: { accounts: Account[]; busy: boolean; mutate: Mutate }) {
  return accounts.length ? <ul className="record-list">{accounts.map(row => <AccountRow key={row.id} row={row} busy={busy} mutate={mutate} />)}</ul> : <Empty>No accounts in this group.</Empty>;
}

function ManualAccountForm({ busy, mutate }: { busy: boolean; mutate: Mutate }) {
  const [type, setType] = useState("cash");
  const add = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    if (await mutate("POST", undefined, { name: values.get("name"), institution: values.get("institution"), type, balance: Number(values.get("balance")) })) {
      form.reset();
      setType("cash");
    }
  };
  return <Panel title="Add manual account" subtitle="Track assets and debts that aren’t linked. Enter the amount owed as a positive balance." className="section-gap">
    <form className="filters compact" onSubmit={add}>
      <label><span>Account name</span><input name="name" placeholder="e.g. Home" required disabled={busy} /></label>
      <label><span>Institution</span><input name="institution" placeholder="e.g. Self-held" required disabled={busy} /></label>
      <label><span>Account type</span><select value={type} onChange={e => setType(e.target.value)} disabled={busy}>
        <optgroup label="Assets">{assetTypes.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</optgroup>
        <optgroup label="Liabilities">{liabilityTypes.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</optgroup>
      </select></label>
      <label><span>Balance</span><input name="balance" type="number" step="any" min={isLiability(type) ? 0 : undefined}
        placeholder="0.00" required disabled={busy} /></label>
      <button className="button primary" disabled={busy}>Add account</button>
    </form>
  </Panel>;
}

function InvestmentSummary({ version }: { version: number }) {
  const { data, error } = useResource<Investments>("investments", version);
  if (!data?.accounts.length) return <Feedback error={error} />;
  const largest = data.allocation.assetClass[0];
  return <Panel title="Investments" className="section-gap" action={<Link className="button" href="/investments">View holdings &amp; allocation</Link>}
    subtitle={data.holdings.length ? `${money(data.totalValue)} across ${data.holdings.length} holdings` : "No holdings synced yet"}>
    {largest && <p className="muted">Largest asset class: {largest.name} ({largest.percent.toFixed(1)}%) · Top holding: {data.holdings[0].ticker ?? data.holdings[0].name} ({data.holdings[0].percent.toFixed(1)}%)</p>}
  </Panel>;
}

export default function NetWorth() {
  const { version, refresh } = useFinance();
  const { data, error } = useResource<Worth>("net-worth", version);
  const [busy, setBusy] = useState(false);
  const [mutationError, setMutationError] = useState<string>();
  const [message, setMessage] = useState("");
  const mutate: Mutate = async (method, id, body) => {
    setBusy(true); setMutationError(undefined); setMessage("");
    try {
      await apiRequest(id === undefined ? "accounts" : `accounts/${id}`, method, body);
      setMessage(method === "POST" ? "Manual account added." : method === "PATCH" ? "Balance updated." : "Manual account deleted.");
      refresh();
      return true;
    } catch (e) { setMutationError(errorText(e)); return false; }
    finally { setBusy(false); }
  };
  const month = (value: string) => monthLabel(value, true);
  const axis = { tick: { fill: axisColor, fontSize: 12 }, tickLine: false, axisLine: false };
  return <>
    <div className="export-heading"><PageHeading eyebrow="FINANCIAL POSITION" title="Net Worth & Cash Flow" description="Track what you own, what you owe, and what you keep each month." /><ExportLinks type="net-worth" /></div>
    <Feedback error={error} />
    {!data ? !error && <Loading /> : <>
      <div className="stats-grid three-stats"><Stat label="NET WORTH" value={money(data.netWorth)} detail="Assets minus liabilities" color={data.netWorth < 0 ? "rose" : "emerald"} /><Stat label="TOTAL ASSETS" value={money(data.assetsTotal)} detail={`${data.assets.length} accounts`} /><Stat label="TOTAL LIABILITIES" value={money(data.liabilitiesTotal)} detail={`${data.liabilities.length} accounts`} /></div>
      <Feedback error={mutationError} />
      {message && <p className="notice success" role="status">{message}</p>}
      <ManualAccountForm busy={busy} mutate={mutate} />
      <div className="two-grid">
        <Panel title="Net Worth Over Time" subtitle="Monthly balance snapshots">
          {data.history.length ? <div className="chart-medium"><ResponsiveContainer width="100%" height="100%"><AreaChart data={data.history} margin={{ right: 12 }}>
            <CartesianGrid vertical={false} stroke="#27272a" strokeDasharray="4 5" /><XAxis dataKey="month" tickFormatter={month} {...axis} /><YAxis width={60} tickFormatter={shortMoney} {...axis} /><Legend /><Tooltip contentStyle={chartTooltip} labelFormatter={label => monthLabel(String(label))} formatter={value => money(Number(value))} />
            <Area type="monotone" dataKey="assets" name="Assets" stroke="#38bdf8" fill="#38bdf822" strokeWidth={2} /><Area type="monotone" dataKey="liabilities" name="Liabilities" stroke="#fb7185" fill="#fb718522" strokeWidth={2} /><Area type="monotone" dataKey="net_worth" name="Net worth" stroke="#6ee7b7" fill="#6ee7b744" strokeWidth={2} />
          </AreaChart></ResponsiveContainer></div> : <Empty>Snapshots appear after adding a manual account or syncing a linked account.</Empty>}
        </Panel>
        <Panel title="Monthly Cash Flow" subtitle="Income, spending, and net savings">
          <div className="chart-medium"><ResponsiveContainer width="100%" height="100%"><BarChart data={data.cashFlow} margin={{ right: 12 }}>
            <CartesianGrid vertical={false} stroke="#27272a" strokeDasharray="4 5" /><XAxis dataKey="month" tickFormatter={month} {...axis} /><YAxis width={60} tickFormatter={shortMoney} {...axis} /><Legend /><Tooltip contentStyle={chartTooltip} labelFormatter={label => monthLabel(String(label))} formatter={value => money(Number(value))} />
            <Bar dataKey="income" name="Income" fill="#38bdf8" radius={[3, 3, 0, 0]} /><Bar dataKey="spending" name="Spending" fill="#a78bfa" radius={[3, 3, 0, 0]} /><Bar dataKey="net" name="Net savings" fill="#34d399" radius={[3, 3, 0, 0]} />
          </BarChart></ResponsiveContainer></div>
        </Panel>
      </div>
      <div className="two-grid"><Panel title="Assets" subtitle="Bank, investment, cash, and other assets"><Balances accounts={data.assets} busy={busy} mutate={mutate} /></Panel><Panel title="Liabilities" subtitle="Credit cards, loans, and other debts"><Balances accounts={data.liabilities} busy={busy} mutate={mutate} /></Panel></div>
      <InvestmentSummary version={version} />
    </>}
  </>;
}
