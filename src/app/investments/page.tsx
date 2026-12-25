"use client";

import Link from "next/link";
import { useState } from "react";
import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from "recharts";
import { money, useResource } from "@/components/data";
import { useFinance } from "@/components/shell";
import { CategoryDot, chartTooltip, Empty, Feedback, Loading, PageHeading, Panel, Stat } from "@/components/ui";
import type { Allocation, Investments } from "@/lib/investments";

const colors = ["#6ee7b7", "#38bdf8", "#a78bfa", "#fcd68a", "#fda4af", "#f472b6", "#a1a1aa"];
const classColors: Record<string, string> = {
  Equities: colors[0], ETFs: colors[1], "Mutual Funds": colors[2], "Fixed Income": colors[3],
  Cash: colors[4], Crypto: colors[5], Other: colors[6],
};
const percent = (value: number) => `${value.toFixed(1)}%`;
const shares = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });
const gainText = (value: number) => `${value > 0 ? "+" : ""}${money(value)}`;
const gainColor = (value: number) => value > 0 ? "emerald" : value < 0 ? "rose" : "";
const topCount = 10;

function Breakdown({ rows, color }: { rows: (Allocation & { key?: string })[]; color: (row: Allocation, index: number) => string }) {
  return <div className="category-table category-table-current">
    {rows.map((row, i) => <div className="category-row" key={row.key ?? row.name}>
      <span className="category-link"><CategoryDot color={color(row, i)} />{row.name}</span>
      <div><span>{money(row.value)} · {percent(row.percent)}</span><i className="bar-track"><b style={{ width: `${row.percent}%`, background: color(row, i) }} /></i></div>
    </div>)}
  </div>;
}

function HoldingsStatus({ account }: { account: Investments["accounts"][number] }) {
  const reason = account.plaidProduct === "transactions" ? "Linked for Banking / credit cards only. Link with Investments on"
    : account.plaidStatus === "reconnect_required" ? "Connection needs to be reconnected on"
    : account.plaidStatus === "sync_error" ? "Holdings sync failed. Retry Sync Now on"
    : account.plaidProduct !== null && account.lastSyncedAt === null ? "Not yet synced. Run Sync Now on"
    : "No holdings reported yet. Manage connections on";
  return <>{reason} <Link className="category-link inline" href="/sync">Import &amp; Sync</Link>.</>;
}

export default function InvestmentsPage() {
  const { version } = useFinance();
  const [accountId, setAccountId] = useState("");
  const [showAll, setShowAll] = useState(false);
  const { data, error } = useResource<Investments>(accountId ? `investments?accountId=${accountId}` : "investments", version);
  const selected = data?.accounts.filter(account => data.accountId === null || account.id === data.accountId) ?? [];
  const withoutHoldings = selected.filter(account => !account.holdingsCount);
  const knownBalances = selected.flatMap(account => account.balance === null ? [] : [account.balance]);
  const balance = knownBalances.reduce((sum, value) => sum + value, 0);
  const difference = balance - (data?.totalValue ?? 0);
  const classes = data?.allocation.assetClass.map(row => ({ ...row, fill: classColors[row.name] })) ?? [];
  const holdingLabel = (row: Investments["holdings"][number]) => !row.ticker ? row.name
    : data?.holdings.some(other => other.key !== row.key && other.ticker === row.ticker) ? `${row.ticker} · ${row.name}` : row.ticker;
  const holdings = data?.holdings.slice(0, showAll ? undefined : topCount) ?? [];
  return <>
    <PageHeading eyebrow="PORTFOLIO" title="Investments" description="See what you hold, how it’s allocated, and where it’s concentrated." />
    {data && data.accounts.length > 0 && <div className="filters">
      <label className="account-filter"><span>Account</span><select value={accountId} onChange={event => { setAccountId(event.target.value); setShowAll(false); }}>
        <option value="">All investment accounts</option>
        {data.accounts.map(account => <option key={account.id} value={account.id}>{account.name} · {account.institution}</option>)}
      </select></label>
    </div>}
    <Feedback error={error} />
    {!data ? !error && <Loading /> : !data.accounts.length ? <Panel title="No investment accounts">
      <Empty>Link a brokerage or retirement account with Plaid Investments to see holdings.</Empty>
      <Link className="button primary" href="/sync">Go to Import &amp; Sync</Link>
    </Panel> : <>
      {!data.holdings.length ? <>
        <div className="stats-grid">
          <Stat label="ACCOUNT BALANCES" value={money(knownBalances.length ? balance : null)}
            detail={knownBalances.length ? `Known for ${knownBalances.length} of ${selected.length} accounts` : "No balances reported"} />
          <Stat label="INVESTMENT ACCOUNTS" value={String(selected.length)} detail="No holdings to show yet" />
        </div>
        <Panel title="Investment Accounts" subtitle="Balances are shown separately from holdings.">
          <ul className="record-list">{selected.map(account => <li key={account.id}>
            <div><strong>{account.name}</strong><small>{account.institution}</small><small><HoldingsStatus account={account} /></small></div>
            <b>{account.balance === null ? "Not reported" : money(account.balance)}</b>
          </li>)}</ul>
        </Panel>
      </> : <>
        {withoutHoldings.map(account => <div key={account.id} className="notice" role="status"><span>
          <strong>{account.name}:</strong> <HoldingsStatus account={account} /> This account is not included in the holdings figures.
        </span></div>)}
        <div className="stats-grid">
          <Stat label="HOLDINGS VALUE" value={money(data.totalValue)} detail={Math.abs(difference) < 0.005 ? "Matches account balances"
            : `Account balances: ${money(balance)}`} />
          <Stat label="UNREALIZED GAIN / LOSS" value={data.gains ? gainText(data.gains.unrealized) : "—"} color={gainColor(data.gains?.unrealized ?? 0)}
            detail={data.gains ? `On ${money(data.gains.coveredValue)} of holdings with cost basis` : "No cost basis reported"} />
          <Stat label="LARGEST POSITION" value={percent(data.concentration.top1)} detail={holdingLabel(data.holdings[0])} />
          <Stat label="TOP 5 POSITIONS" value={percent(data.concentration.top5)} detail={`Of ${data.holdings.length} holdings`} />
        </div>
        <div className="two-grid">
          <Panel title="Asset Allocation" subtitle="By asset class">
            <div className="donut-wrap">
              <div className="donut-center"><strong>{money(classes.reduce((sum, row) => sum + row.value, 0))}</strong><span>ALLOCATED</span></div>
              <ResponsiveContainer width="100%" height={224}><PieChart>
                <Pie data={classes} dataKey="value" nameKey="name" innerRadius={72} outerRadius={98} paddingAngle={2} stroke="none">
                  {classes.map(row => <Cell key={row.name} fill={row.fill} />)}
                </Pie>
                <Tooltip contentStyle={chartTooltip} itemStyle={{ color: "#f4f4f5" }} formatter={value => money(Number(value))} />
              </PieChart></ResponsiveContainer>
            </div>
            <Breakdown rows={data.allocation.assetClass} color={row => classColors[row.name]} />
          </Panel>
          <Panel title="Concentration" subtitle="Share of the portfolio in the largest positions, combined across accounts">
            <dl className="concentration-stats">
              {([["Top 1", data.concentration.top1], ["Top 3", data.concentration.top3], ["Top 5", data.concentration.top5], ["Top 10", data.concentration.top10]] as const)
                .map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{percent(value)}</dd></div>)}
            </dl>
            <Breakdown rows={data.holdings.slice(0, 5).filter(row => row.value > 0).map(row => ({ key: row.key, name: holdingLabel(row), value: row.value, percent: row.percent }))}
              color={() => colors[1]} />
            <h3 className="breakdown-heading">By account</h3>
            <Breakdown rows={data.allocation.account} color={(_, i) => colors[i % colors.length]} />
          </Panel>
        </div>
        <Panel title={showAll ? "All Holdings" : "Top Holdings"} subtitle="Latest synced positions, largest first"
          action={data.holdings.length > topCount && <button className="button" onClick={() => setShowAll(!showAll)}>{showAll ? `Show top ${topCount}` : `Show all ${data.holdings.length}`}</button>}>
          <div className="table-wrap"><table className="holdings-table">
            <thead><tr><th>HOLDING</th><th className="holding-extra">CLASS</th><th className="holding-extra">ACCOUNTS</th><th className="right holding-extra">QUANTITY</th><th className="right holding-extra">PRICE</th><th className="right">VALUE</th><th className="right">GAIN / LOSS</th></tr></thead>
            <tbody>{holdings.map(row => <tr key={row.key}>
              <td><strong>{row.ticker ?? row.name}</strong>{row.ticker && <small>{row.name}</small>}</td>
              <td className="holding-extra">{row.assetClass}</td>
              <td className="holding-extra">{row.accounts.join(", ")}</td>
              <td className="right holding-extra">{shares.format(row.quantity)}</td>
              <td className="right holding-extra">{money(row.price)}</td>
              <td className="right nowrap">{money(row.value)}<small>{percent(row.percent)}</small></td>
              <td className={`right nowrap ${gainColor(row.gain ?? 0)}`}>{row.gain === null ? "—" : gainText(row.gain)}</td>
            </tr>)}</tbody>
          </table></div>
        </Panel>
      </>}
    </>}
  </>;
}
