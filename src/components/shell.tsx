"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowDownUp, Bell, CalendarDays, ChartNoAxesCombined, ChartPie, CreditCard, LayoutDashboard, LockKeyhole, Luggage, Menu, PiggyBank, RefreshCw, Repeat2, Settings, Target, TrendingUp, Wallet, X } from "lucide-react";
import { createContext, type ReactNode, useContext, useState } from "react";
import { timePeriod, transactionRanges, type ExtendedPeriod, type TimePeriod } from "@/lib/transaction-ranges";
import { apiRequest, type AlertData, type Dashboard, errorText, monthLabel, type SyncStatus, useResource } from "./data";

const links = [
  ["/", "Overview", LayoutDashboard], ["/transactions", "Transactions", ArrowDownUp],
  ["/budgets", "Budgets", PiggyBank],
  ["/goals", "Goals", Target],
  ["/events", "Events", Luggage],
  ["/recurring", "Bills & Subscriptions", Repeat2],
  ["/cash-flow", "Cash Flow", TrendingUp],
  ["/cards", "Cards & Rewards", CreditCard], ["/net-worth", "Net Worth", ChartNoAxesCombined],
  ["/investments", "Investments", ChartPie],
  ["/alerts", "Alerts", Bell],
  ["/sync", "Import & Sync", RefreshCw],
  ["/settings", "Settings", Settings],
] as const;

export type AuthStatus = { enabled: boolean; authenticated: boolean };

type Context = {
  overviewPeriod: TimePeriod; transactionsPeriod: TimePeriod;
  setSelectedTransactionsPeriod: (value: string) => void;
  version: number; status?: SyncStatus; statusError?: string; busy: boolean;
  alertData?: AlertData; alertsError?: string; refreshAlerts: () => void;
  auth?: AuthStatus; authError?: string; refreshAuth: () => void;
  sync: () => Promise<void>; refresh: () => void;
};
const Finance = createContext<Context | null>(null);

export function useFinance() {
  const ctx = useContext(Finance);
  if (!ctx) throw new Error("Finance shell is missing.");
  return ctx;
}

export function AppShell({ children }: { children: ReactNode }) {
  const path = usePathname();
  if (path === "/unlock") return children;
  return <WorkspaceShell path={path}>{children}</WorkspaceShell>;
}

function WorkspaceShell({ children, path }: { children: ReactNode; path: string }) {
  const [open, setOpen] = useState(false);
  const [selectedMonth, setSelectedMonth] = useState("");
  const [overviewFilter, setOverviewFilter] = useState<ExtendedPeriod>();
  const [selectedTransactionsPeriod, setSelectedTransactionsPeriod] = useState("");
  const [version, setVersion] = useState(0);
  const [alertsVersion, setAlertsVersion] = useState(0);
  const [authVersion, setAuthVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [locking, setLocking] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string }>();
  const status = useResource<SyncStatus>("sync", version);
  const dashboard = useResource<Dashboard>("dashboard", version);
  const alerts = useResource<AlertData>("alerts", version + alertsVersion);
  const auth = useResource<AuthStatus>("auth", authVersion);
  const unread = alerts.data?.unreadCount ?? 0;
  const month = dashboard.data?.availableMonths.includes(selectedMonth) ? selectedMonth : dashboard.data?.month ?? "";
  const transactionsValue = selectedTransactionsPeriod || month;
  const transactionsPeriod = timePeriod(transactionsValue);
  const transactionsMonth = "month" in transactionsPeriod ? transactionsPeriod.month : "";
  const overviewPeriod = overviewFilter ?? { month };
  const isTransactions = path === "/transactions";
  const activeLink = path.startsWith("/events/") ? "/events" : path;
  const selectedPeriod = isTransactions ? transactionsPeriod : overviewPeriod;
  const periodValue = "year" in selectedPeriod ? selectedPeriod.year : "range" in selectedPeriod ? selectedPeriod.range : selectedPeriod.month;
  const months = dashboard.data?.availableMonths.length ? dashboard.data.availableMonths : month ? [month] : [];
  const years = [...new Set(months.map(item => item.slice(0, 4)).concat("year" in selectedPeriod ? [selectedPeriod.year] : []))].sort().reverse();
  const monthOptions = (isTransactions && transactionsMonth && !months.includes(transactionsMonth)
    ? [...months, transactionsMonth].sort().reverse() : months).map(item => <option key={item} value={item}>{monthLabel(item)}</option>);
  const selectTimePeriod = (value: string) => {
    const period = timePeriod(value);
    if (!isTransactions) setOverviewFilter("month" in period ? undefined : period);
    if (isTransactions || "month" in period) setSelectedTransactionsPeriod(value);
    if ("month" in period) setSelectedMonth(value);
  };
  const refresh = () => setVersion(n => n + 1);
  const lock = async () => {
    setLocking(true);
    setMessage(undefined);
    try {
      await apiRequest("auth", "POST", { action: "logout" });
      window.location.replace("/unlock");
    } catch (error) {
      setMessage({ error: true, text: errorText(error) });
      setLocking(false);
    }
  };
  const sync = async () => {
    setBusy(true); setMessage(undefined);
    try {
      const result = await apiRequest<SyncStatus>("sync", "POST");
      setMessage({ error: Boolean(result.failed), text: result.failed
        ? `Synced with warnings: ${result.failed} connection(s) failed.`
        : result.demo ? "Demo data is up to date." : "Sync complete." });
    } catch (error) { setMessage({ error: true, text: errorText(error) }); }
    finally { setBusy(false); refresh(); }
  };
  const connected = Boolean(status.data?.configured && status.data.items.length);
  const mode = !status.data ? "Loading" : status.data.demo ? "Demo" :
    connected ? (status.data.plaid_env === "sandbox" ? "Plaid Test Mode" : "Plaid") : "CSV / Local";
  const synced = connected && status.data?.last_synced_at
    ? new Date(status.data.last_synced_at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : "Not yet synced";
  return <Finance.Provider value={{ overviewPeriod, transactionsPeriod, setSelectedTransactionsPeriod, version,
    status: status.data, statusError: status.error, busy, sync, refresh, alertData: alerts.data, alertsError: alerts.error,
    auth: auth.data, authError: auth.error, refreshAuth: () => setAuthVersion(n => n + 1),
    refreshAlerts: () => setAlertsVersion(n => n + 1) }}>
    <div className="app-shell">
      <aside className={`sidebar ${open ? "open" : ""}`}>
        <div className="brand"><span className="brand-icon"><Wallet size={20} /></span><div>Personal Finances<small>PERSONAL WORKSPACE</small></div><button className="icon-button sidebar-close" aria-label="Close menu" onClick={() => setOpen(false)}><X size={19} /></button></div>
        <p className="nav-label">WORKSPACE</p>
        <nav aria-label="Main navigation">{links.map(([href, label, Icon]) => <Link key={href} href={href} aria-current={activeLink === href ? "page" : undefined} onClick={() => setOpen(false)}><Icon size={18} />{label}
          {href === "/alerts" && unread > 0 && <span className="alert-nav-count" aria-label={`${unread} unread`}>{unread > 99 ? "99+" : unread}</span>}</Link>)}</nav>
        <div className="sidebar-footer"><span className="dot" /> Private workspace
          {auth.data?.enabled && <button className="button sidebar-lock" disabled={locking} onClick={() => void lock()}><LockKeyhole size={13} />Lock</button>}
        </div>
      </aside>
      {open && <button aria-label="Close menu overlay" className="nav-backdrop" onClick={() => setOpen(false)} />}
      <div className="main-wrap">
        <header className="topbar">
          <button className="icon-button menu-button" aria-expanded={open} aria-label="Open menu" onClick={() => setOpen(!open)}><Menu size={21} /></button>
          <span className="top-title">{links.find(([href]) => href === activeLink)?.[1]}</span>
          <div className={path === "/" || isTransactions ? "top-controls period-controls" : "top-controls"}>
            {(path === "/" || isTransactions) && <label className="month-control"><CalendarDays size={16} /><select aria-label="Time period" value={periodValue} onChange={e => selectTimePeriod(e.target.value)}>
              {!periodValue && <option value="">Loading…</option>}
              <optgroup label="Time Range">{transactionRanges.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}</optgroup>
              {years.length > 0 && <optgroup label="Calendar Year">{years.map(year => <option key={year} value={year}>{year}</option>)}</optgroup>}
              <optgroup label="Month">{monthOptions}</optgroup>
            </select></label>}
            <span className="status-pill" title={connected ? synced : undefined}><span className="dot" />{mode}{connected && <span className="sync-time"> · {synced}</span>}</span>
            {activeLink !== "/sync" && connected && <button className="button primary" disabled={busy} onClick={() => void sync()}><RefreshCw size={15} className={busy ? "spin" : ""} /><span>{busy ? "Syncing…" : "Sync Now"}</span></button>}
          </div>
        </header>
        <main className="content">
          {message && <div role={message.error ? "alert" : "status"} className={`notice ${message.error ? "error" : "success"}`}>{message.text}<button aria-label="Dismiss notification" onClick={() => setMessage(undefined)}><X size={16} /></button></div>}
          {children}
        </main>
      </div>
    </div>
  </Finance.Provider>;
}
