"use client";

import Link from "next/link";
import { ArrowDownRight, ArrowUpRight, Repeat2 } from "lucide-react";
import { useState } from "react";
import { Area, AreaChart, CartesianGrid, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { count, type Dashboard, money, monthLabel, shortMoney, useResource } from "@/components/data";
import { ExportLinks } from "@/components/export-links";
import { SafeToSpend } from "@/components/safe-to-spend";
import { useFinance } from "@/components/shell";
import { axisColor, CategoryDot, chartTooltip, Empty, Feedback, Loading, PageHeading, Panel, Stat } from "@/components/ui";
import { categoryColor } from "@/lib/categories";
import { periodQuery, transactionRange } from "@/lib/transaction-ranges";

function Comparison({ current, previous, label }: { current: number; previous: number; label: string }) {
  const delta = current - previous;
  const sign = delta > 0 ? "+" : delta < 0 ? "−" : "";
  const Icon = delta > 0 ? ArrowUpRight : ArrowDownRight;
  return <Stat label={label} value={sign + money(Math.abs(delta))} color={delta > 0 ? "rose" : delta < 0 ? "emerald" : ""} detail={
    <span className="inline-label">{delta !== 0 && <Icon size={14} />}{previous ? `${sign}${count(Math.abs(delta / previous) * 100)}% vs. ${money(previous)}` : "No spending in comparison period"}</span>
  } />;
}

export default function Home() {
  const { overviewPeriod, version } = useFinance();
  const [includeHidden, setIncludeHidden] = useState(false);
  const params = new URLSearchParams(periodQuery(overviewPeriod));
  if (includeHidden) params.set("includeHidden", "true");
  const query = params.toString();
  const { data, error } = useResource<Dashboard>(query ? `dashboard?${query}` : "dashboard", version);
  const [daily, setDaily] = useState(false);
  const [highlight, setHighlight] = useState<string>();
  const categoryData = data?.spendByCategory.map(row => ({ ...row, fill: categoryColor(row.category) })) ?? [];
  const pie = categoryData.filter(row => row.current > 0);
  const range = data?.range ? transactionRange(data.range) : undefined;
  const year = data?.year;
  const multiMonth = Boolean(range || year);
  const compare = range?.value !== "all";
  const periodLabel = year ?? range?.label ?? (data ? monthLabel(data.month) : "");
  const previousLabel = year ? "Last year" : range ? "Previous period" : "Last month";
  const averageLabel = year ? "3-year avg." : range ? "3-period avg." : "3-month avg.";
  const max = Math.max(1, ...categoryData.flatMap(row => [row.current, row.previousPeriod, row.priorPeriodsAverage]));
  const drilldown = year ? { year } : data?.range ? { range: data.range } : { month: data?.month ?? "" };
  let running = 0;
  const trend = daily ? data?.spendOverTime.daily.map(row => ({ label: multiMonth ? row.date : row.date.slice(-2), spending: running += row.spending })) :
    data?.spendOverTime.monthly.map(row => ({ label: monthLabel(row.month, !range), spending: row.spending }));
  return <>
    <div className="export-heading">
      <PageHeading eyebrow="SPENDING INTELLIGENCE" title="Spending Overview" description="Know where your money goes, what’s changed, and what keeps coming back." />
      <div className="overview-actions">
        <label className="checkbox"><input type="checkbox" checked={includeHidden} onChange={e => setIncludeHidden(e.target.checked)} />Show hidden CC payments &amp; transfers</label>
        <ExportLinks type="dashboard" query={query} />
      </div>
    </div>
    <Feedback error={error} />
    {!data ? !error && <Loading /> : <>
      <SafeToSpend budget={data.budget} pinned={multiMonth || data.budget.month !== data.month}><Link className="button" href="/budgets">Manage budgets</Link></SafeToSpend>
      <div className="stats-grid">
        <Stat label="TOTAL SPEND" value={money(data.kpis.spending)} detail={includeHidden ? "Including hidden CC payments & transfers" : `${data.hidden.count} transfers, payments & exclusions hidden`} />
        {compare && <>
          <Comparison label={`VS. ${previousLabel.toUpperCase()}`} current={data.kpis.spending} previous={data.kpis.previousPeriodSpending} />
          <Comparison label={`VS. ${averageLabel.toUpperCase()}`} current={data.kpis.spending} previous={data.kpis.priorPeriodsAverage} />
        </>}
        <Stat label="RECURRING SUBSCRIPTIONS" value={money(data.recurringSubscriptions.reduce((sum, row) => sum + row.amount, 0))} detail={`${data.recurringSubscriptions.length} recurring merchants`} />
      </div>
      <div className="overview-grid">
        <Panel title="Spend by Category" subtitle={compare ? `${periodLabel} · compare your spending` : periodLabel}>
          {pie.length ? <div className="donut-wrap">
            <div className="donut-center"><strong>{money(highlight ? pie.find(row => row.category === highlight)?.current ?? data.kpis.spending : data.kpis.spending)}</strong><span>{highlight ?? "TOTAL SPEND"}</span></div>
            <ResponsiveContainer width="100%" height={224}><PieChart>
              <Pie data={pie} dataKey="current" nameKey="category" innerRadius={69} outerRadius={96} paddingAngle={3} stroke="none" onMouseLeave={() => setHighlight(undefined)}>
                {pie.map(row => <Cell key={row.category} fill={row.fill} opacity={highlight && highlight !== row.category ? .45 : 1} onMouseEnter={() => setHighlight(row.category)} />)}
              </Pie>
              <Tooltip contentStyle={chartTooltip} itemStyle={{ color: "#f4f4f5" }} formatter={value => money(Number(value))} />
            </PieChart></ResponsiveContainer>
          </div> : <Empty>No category spending for this period.</Empty>}
          <div className={compare ? "category-table" : "category-table category-table-current"}>
            <div className="category-head"><span>Category</span><span>Current</span>{compare && <><span>{previousLabel}</span><span>{multiMonth ? averageLabel : "3-mo avg."}</span></>}</div>
            {categoryData.map(row => <div className="category-row" key={row.category}>
              <Link className="category-link" href={{ pathname: "/transactions", query: { category: row.category, ...periodQuery(drilldown), ...(includeHidden && { includeHidden: "true" }) } }}><CategoryDot color={row.fill} />{row.category}</Link>
              {(compare ? [row.current, row.previousPeriod, row.priorPeriodsAverage] : [row.current]).map((amount, j) => <div key={j}><span>{money(amount)}</span><i className="bar-track"><b style={{ width: `${Math.max(0, amount) / max * 100}%`, background: row.fill, opacity: 1 - .26 * j }} /></i></div>)}
            </div>)}
          </div>
        </Panel>
        <Panel title="Spend Over Time" subtitle={daily ? `Running total within the selected ${year ? "year" : range ? "range" : "month"}` : multiMonth ? `Monthly totals within the selected ${year ? "year" : "range"}` : "Monthly totals across the last six months"} action={<div className="segments" aria-label="Spending timeframe"><button aria-pressed={!daily} onClick={() => setDaily(false)}>Monthly</button><button aria-pressed={daily} onClick={() => setDaily(true)}>Daily cumulative</button></div>}>
          <div className="trend-chart"><ResponsiveContainer width="100%" height="100%"><AreaChart data={trend} margin={{ top: 12, right: 14, left: 4, bottom: 0 }}>
            <defs><linearGradient id="spendFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#818cf8" stopOpacity={.42} /><stop offset="100%" stopColor="#818cf8" stopOpacity={.04} /></linearGradient></defs>
            <CartesianGrid vertical={false} stroke="#27272a" strokeDasharray="4 5" />
            <XAxis dataKey="label" tick={{ fill: axisColor, fontSize: 12 }} tickLine={false} axisLine={false} minTickGap={20} />
            <YAxis width={62} tick={{ fill: axisColor, fontSize: 12 }} tickFormatter={shortMoney} tickLine={false} axisLine={false} />
            <Tooltip contentStyle={chartTooltip} formatter={value => money(Number(value))} />
            <Area type="monotone" dataKey="spending" name={daily ? "Cumulative spend" : "Spend"} stroke="#a5b4fc" strokeWidth={2.5} fill="url(#spendFill)" />
          </AreaChart></ResponsiveContainer></div>
        </Panel>
      </div>
      <div className="two-grid">
        <Panel title="Top Merchants" subtitle={`Ranked by net spending ${year ? `in ${year}` : range ? "in the selected range" : "this month"}`}>{data.topMerchants.length ? <ol className="record-list">{data.topMerchants.map((row, i) => <li key={row.merchant}><span className="rank">{String(i + 1).padStart(2, "0")}</span><div><strong>{row.merchant}</strong><small>{row.count} transaction{row.count === 1 ? "" : "s"}</small></div><b>{money(row.amount)}</b></li>)}</ol> : <Empty>No merchants to show.</Empty>}</Panel>
        <Panel title="Recurring Subscriptions" subtitle={`Recurring charges ${year ? `in ${year}` : range ? "in the selected range" : "this month"}`}
          action={<Link className="button" href="/recurring">View calendar &amp; tracker</Link>}>
          {data.recurringSummary && <p className="recurring-overview-note">
            <span className={data.recurringSummary.priceHikeCount ? "rose" : undefined}>{data.recurringSummary.priceHikeCount} price {data.recurringSummary.priceHikeCount === 1 ? "hike" : "hikes"}</span>
            {" · "}{money(data.recurringSummary.upcoming30dTotal)} in upcoming charges over 30 days
          </p>}
          {data.recurringSubscriptions.length ? <ul className="record-list">{data.recurringSubscriptions.map(row => <li key={row.merchant + row.category}><span className="rank"><Repeat2 size={15} /></span><div><strong>{row.merchant}</strong><small>{row.category}</small></div><b>{money(row.amount)}</b></li>)}</ul> : <Empty>No recurring subscriptions found.</Empty>}
        </Panel>
      </div>
    </>}
  </>;
}
