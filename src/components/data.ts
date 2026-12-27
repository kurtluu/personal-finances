"use client";

import { useEffect, useState } from "react";
import type { Alert, AlertSettings } from "@/lib/alerts";
import type { Budget, BudgetMode } from "@/lib/budget-math";
import type { NotificationChannel } from "@/lib/notifications";
import type { TransactionRange } from "@/lib/transaction-ranges";

export async function apiRequest<T>(path: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch("/api/" + path, {
    method, signal, cache: "no-store",
    ...(body === undefined ? {} : body instanceof FormData ? { body } : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = await res.json();
  if (res.status === 401 && path !== "auth" && data.error === "Authentication required.") {
    window.location.replace("/unlock");
  }
  if (!res.ok) throw new Error(data.error ?? "Something went wrong. Please try again.");
  return data as T;
}

export const errorText = (error: unknown) => error instanceof Error ? error.message : "Something went wrong.";
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const compact = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 });
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
export const money = (value: number | null) => value === null ? "—" : usd.format(value);
export const shortMoney = (value: number) => compact.format(value);
export const count = (value: number) => number.format(value);
export const monthLabel = (value: string, short = false) =>
  new Date(value + "-01T00:00:00Z").toLocaleDateString("en-US", { month: short ? "short" : "long", ...(short ? {} : { year: "numeric" }), timeZone: "UTC" });

export function useResource<T>(path: string, version = 0) {
  const key = path + "|" + version;
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    apiRequest<T>(path, "GET", undefined, controller.signal)
      .then(data => setState({ key, data }))
      .catch(error => { if (!controller.signal.aborted) setState({ key, error: errorText(error) }); });
    return () => controller.abort();
  }, [key, path]);
  return state?.key === key ? state : { data: state?.data, error: undefined, loading: true };
}

export type Dashboard = {
  demo: boolean; month: string; availableMonths: string[]; range: TransactionRange | null; year: string | null; includeHidden: boolean;
  kpis: { spending: number; previousPeriodSpending: number; priorPeriodsAverage: number; income: number; cashFlow: number };
  spendByCategory: { category: string; current: number; previousPeriod: number; priorPeriodsAverage: number }[];
  spendOverTime: { monthly: { month: string; spending: number; income: number }[]; daily: { date: string; spending: number }[] };
  topMerchants: { merchant: string; amount: number; count: number }[];
  recurringSubscriptions: { merchant: string; category: string; amount: number; date: string }[];
  recurringSummary: RecurringSummary;
  hidden: { count: number; transfers: number; creditCardPayments: number };
  budget: BudgetData;
};

export type RecurringSchedule = {
  id: number; merchantName: string; category: string; kind: "subscription" | "bill";
  cadence: "weekly" | "biweekly" | "monthly" | "quarterly" | "annual";
  amount: number; previousAmount: number | null; lastChargedDate: string | null; nextRenewalDate: string;
  status: "active" | "paused" | "canceled" | "ignored";
  isVariable: boolean; isManual: boolean; userEdited: boolean; accountId: number | null; notes: string | null;
  hasPriceHike: boolean; priceHikeAmount: number; priceHikePct: number;
};

export type RecurringCalendarEvent = Pick<RecurringSchedule,
  "id" | "merchantName" | "category" | "kind" | "cadence" | "amount" | "hasPriceHike"> & { date: string };

export type RecurringSummary = {
  activeCount: number; canceledCount: number; pausedCount: number; monthlyRunRate: number;
  upcoming30dTotal: number; upcoming30dCount: number; priceHikeCount: number;
};

export type RecurringData = {
  demo: boolean; asOf: string; schedules: RecurringSchedule[]; summary: RecurringSummary;
  accounts: { id: number; name: string; type: string }[];
  calendar: { month: string; events: RecurringCalendarEvent[] };
};

export type BudgetData = Budget & {
  demo: boolean; months: string[];
  settings: { mode: BudgetMode; expected_income: number | null; flex_target: number | null; rollover_start_month: string | null };
};

export type SyncStatus = {
  last_synced_at: string | null; auto_sync_enabled: number; sync_mode: string; configured: boolean; demo: boolean;
  config_source: "env" | "local" | null; plaid_env: "sandbox" | "limited_production"; plaid_client_id: string | null;
  items: { item_id: string; institution_name: string; last_synced_at: string | null; status: string; product: string }[];
  failed?: number;
};

export type AlertData = {
  alerts: Alert[]; unreadCount: number; settings: AlertSettings;
  channels: Record<NotificationChannel, boolean>; demo: boolean;
};
