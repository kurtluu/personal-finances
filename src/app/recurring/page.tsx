"use client";

import { ArrowUpRight, ChevronLeft, ChevronRight, Plus, RefreshCw } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { apiRequest, count, errorText, money, monthLabel, type RecurringCalendarEvent, type RecurringData, type RecurringSchedule, useResource } from "@/components/data";
import { useFinance } from "@/components/shell";
import { CategoryDot, Empty, Feedback, Loading, PageHeading, Panel, Stat } from "@/components/ui";
import { categoryColor, categories } from "@/lib/categories";

const cadenceLabels = { weekly: "Weekly", biweekly: "Every two weeks", monthly: "Monthly", quarterly: "Quarterly", annual: "Annual" } satisfies Record<RecurringSchedule["cadence"], string>;
const statusLabels = { active: "Active", paused: "Paused", canceled: "Canceled", ignored: "Ignored" } satisfies Record<RecurringSchedule["status"], string>;
const filters = [["all", "All"], ["active", "Active"], ["hikes", "Price Hikes"], ["paused", "Paused"], ["canceled", "Canceled"], ["ignored", "Ignored"]] as const;
const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const kindLabels = { subscription: "Subscription", bill: "Bill" };
const utc = (date: string) => new Date(`${date}T00:00:00Z`);
const dateFormatter = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const formatDate = (date: string) => dateFormatter.format(utc(date));
const shiftMonth = (month: string, shift: number) => {
  const date = utc(`${month}-01`);
  date.setUTCMonth(date.getUTCMonth() + shift);
  return date.toISOString().slice(0, 7);
};

function Calendar({ calendar, asOf }: Pick<RecurringData, "calendar" | "asOf">) {
  const first = utc(`${calendar.month}-01`);
  const last = new Date(first);
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  const days = last.getUTCDate();
  const offset = first.getUTCDay();
  const eventsByDate = new Map<string, RecurringCalendarEvent[]>();
  for (const event of calendar.events) {
    const events = eventsByDate.get(event.date) ?? [];
    events.push(event);
    eventsByDate.set(event.date, events);
  }
  return <>
    <div className="recurring-calendar">
      {weekdays.map(day => <span className="recurring-weekday" key={day}>{day}</span>)}
      {Array.from({ length: Math.ceil((days + offset) / 7) * 7 }, (_, index) => {
        const day = index - offset + 1;
        if (day < 1 || day > days) return <div className="recurring-day outside" key={index} aria-hidden="true" />;
        const date = `${calendar.month}-${String(day).padStart(2, "0")}`;
        const events = eventsByDate.get(date) ?? [];
        const total = events.reduce((sum, event) => sum + event.amount, 0);
        const hike = events.some(event => event.hasPriceHike);
        return <div className={`recurring-day${events.length ? " has-events" : ""}`} key={index}>
          <div className="recurring-day-heading"><time dateTime={date} aria-current={date === asOf ? "date" : undefined}>{day}</time>
            {events.length > 0 && <span className="recurring-day-total" title={`${events.length} charges · ${money(total)}`}>{money(total)}</span>}
          </div>
          {events.length > 0 && <span className={`recurring-day-count${hike ? " rose" : ""}`} aria-label={`${events.length} charges${hike ? ", including a price hike" : ""}`}>
            {hike && <ArrowUpRight size={11} aria-hidden="true" />}{events.length}
          </span>}
          {events.length > 0 && <ul className="recurring-day-events">{events.map(event => <li key={event.id} title={`${event.merchantName} · ${money(event.amount)}${event.hasPriceHike ? " · Price hike" : ""}`}>
            <CategoryDot color={categoryColor(event.category)} /><span>{event.merchantName}</span>
            {event.hasPriceHike && <ArrowUpRight size={12} className="rose" aria-label="Price hike" />}
          </li>)}</ul>}
        </div>;
      })}
    </div>
    {calendar.events.length ? <div className="recurring-agenda">
      <h3>This month&apos;s charges</h3>
      {[...eventsByDate].map(([date, events]) => <div className="recurring-agenda-day" key={date}>
        <time dateTime={date}>{formatDate(date)}</time>
        <ul>{events.map(event => <li key={event.id}>
          <CategoryDot color={categoryColor(event.category)} /><span>{event.merchantName}</span>
          {event.hasPriceHike && <ArrowUpRight size={14} className="rose" aria-label="Price hike" />}<b>{money(event.amount)}</b>
        </li>)}</ul>
      </div>)}
    </div> : <Empty>No scheduled charges for this month.</Empty>}
  </>;
}

function ScheduleEditor({ schedule, asOf, accounts, working, error, close, save }: {
  schedule: RecurringSchedule | null; asOf: string; working: boolean; error?: string;
  accounts: RecurringData["accounts"];
  close: () => void; save: (fields: Record<string, unknown>) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const checking = accounts.filter(account => account.type === "checking");
  const defaultAccountId = schedule ? schedule.accountId ?? "" : checking.length === 1 ? checking[0].id : "";

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    if (schedule && fields.get("nextRenewalDate") === schedule.nextRenewalDate) fields.delete("nextRenewalDate");
    const accountId = fields.get("accountId");
    void save({ ...Object.fromEntries(fields), accountId: accountId ? Number(accountId) : null,
      amount: Number(fields.get("amount")), isVariable: fields.has("isVariable") });
  }

  return <dialog ref={dialog} className="panel recurring-dialog" aria-labelledby="recurring-editor-title"
    onCancel={event => { event.preventDefault(); if (!working) close(); }}>
    <div className="panel-heading"><div><h2 id="recurring-editor-title">{schedule ? "Edit Schedule" : "Add Schedule"}</h2>
      <p>Set the details used to forecast your next charge.</p></div></div>
    <Feedback error={error} />
    <form onSubmit={submit} className="recurring-form">
      <label>Merchant name<input name="merchantName" required maxLength={160} defaultValue={schedule?.merchantName} /></label>
      <label>Category<input name="category" list="recurring-categories" required maxLength={160} defaultValue={schedule?.category ?? "Subscriptions"} />
        <datalist id="recurring-categories">{[...categories.filter(category => category !== "Transfer" && category !== "Income"), "Bills", "Memberships"].map(category => <option key={category} value={category} />)}</datalist>
      </label>
      <label>Kind<select name="kind" defaultValue={schedule?.kind ?? "subscription"}>{Object.entries(kindLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>Cadence<select name="cadence" defaultValue={schedule?.cadence ?? "monthly"}>{Object.entries(cadenceLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>Amount ($)<input name="amount" type="number" inputMode="decimal" min="0.01" step="0.01" required defaultValue={schedule?.amount} /></label>
      <label>Next renewal date<input name="nextRenewalDate" type="date" min="1000-01-01" max="9999-12-31" required defaultValue={schedule?.nextRenewalDate ?? asOf} /></label>
      <label>Status<select name="status" defaultValue={schedule?.status ?? "active"}>{Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label className="recurring-variable"><input type="checkbox" name="isVariable" defaultChecked={schedule?.isVariable} /> Amount varies by charge</label>
      <label className="recurring-form-wide">Payment account<select name="accountId" defaultValue={defaultAccountId}>
        <option value="">No payment account</option>
        {accounts.map(account => <option key={account.id} value={account.id}>{account.name}</option>)}
      </select><small className="muted">Choose a checking or credit card account to include this charge in Cash Flow.</small></label>
      <label className="recurring-form-wide">Notes<textarea name="notes" rows={2} maxLength={2000} defaultValue={schedule?.notes ?? ""} /></label>
      <div className="button-row recurring-form-wide"><button className="button primary" disabled={working}>{working ? "Saving…" : "Save Schedule"}</button>
        <button type="button" className="button" disabled={working} onClick={close}>Dismiss</button></div>
    </form>
  </dialog>;
}

function ScheduleRow({ row, working, edit, changeStatus, remove }: {
  row: RecurringSchedule; working: boolean; edit: () => void;
  changeStatus: (status: RecurringSchedule["status"]) => void; remove: () => void;
}) {
  return <li className="recurring-schedule">
    <div className="recurring-merchant"><strong>{row.merchantName}</strong><div className="recurring-category">
      <CategoryDot color={categoryColor(row.category)} />{row.category}<span className="badge">{kindLabels[row.kind]}</span>
    </div></div>
    <div className="recurring-renewal"><span>{cadenceLabels[row.cadence]}</span><time dateTime={row.nextRenewalDate}>{formatDate(row.nextRenewalDate)}</time></div>
    <div className="recurring-amount"><strong>{money(row.amount)}</strong>
      {row.hasPriceHike && <span className="badge recurring-hike">+{money(row.priceHikeAmount)} (+{count(row.priceHikePct)}%)</span>}
    </div>
    <div><span className={`badge recurring-status ${row.status}`}>{statusLabels[row.status]}</span></div>
    <div className="recurring-row-actions" role="group" aria-label={`Actions for ${row.merchantName}`}>
      <button disabled={working} onClick={edit}>Edit</button>
      {row.status !== "active" && <button disabled={working} onClick={() => changeStatus("active")}>Reactivate</button>}
      {row.status !== "canceled" && <button disabled={working} onClick={() => changeStatus("canceled")}>Cancel</button>}
      {row.status === "active" && <button disabled={working} onClick={() => changeStatus("paused")}>Pause</button>}
      {row.status !== "ignored" && <button disabled={working} onClick={() => changeStatus("ignored")}>Ignore</button>}
      <button disabled={working} onClick={remove} className="rose">Delete</button>
    </div>
  </li>;
}

export default function RecurringPage() {
  const { version, refresh } = useFinance();
  const [requestedMonth, setRequestedMonth] = useState("");
  const [filter, setFilter] = useState<typeof filters[number][0]>("all");
  const [editor, setEditor] = useState<RecurringSchedule | null>();
  const [working, setWorking] = useState(false);
  const [mutationError, setMutationError] = useState<string>();
  const [notice, setNotice] = useState("");
  const { data, error } = useResource<RecurringData>(requestedMonth ? `recurring?month=${requestedMonth}` : "recurring", version);
  const month = requestedMonth || data?.calendar.month;
  const schedules = data?.schedules.filter(row => filter === "all" || (filter === "hikes" ? row.hasPriceHike : row.status === filter)) ?? [];
  const summary = data?.summary;

  async function mutate(operation: () => Promise<string>) {
    setWorking(true);
    setMutationError(undefined);
    setNotice("");
    try {
      setNotice(await operation());
      refresh();
    } catch (error) {
      setMutationError(errorText(error));
    } finally {
      setWorking(false);
    }
  }

  function openEditor(schedule: RecurringSchedule | null) {
    setMutationError(undefined);
    setNotice("");
    setEditor(schedule);
  }

  return <div className="recurring-page">
    <div className="recurring-heading">
      <PageHeading eyebrow="RECURRING TRACKER" title="Bills & Subscriptions" description="See what renews next, track recurring costs, and spot changes in price." />
      <div className="button-row">
        <button className="button" disabled={working} onClick={() => void mutate(async () => {
          const { detectedCount } = await apiRequest<{ detectedCount: number }>("recurring", "POST", { action: "detect" });
          return `Detection complete: ${detectedCount} recurring ${detectedCount === 1 ? "merchant" : "merchants"} found.`;
        })}><RefreshCw size={15} />Re-detect</button>
        <button className="button primary" disabled={working || !data} onClick={() => openEditor(null)}><Plus size={16} />Add Schedule</button>
      </div>
    </div>
    <Feedback error={error ?? (editor === undefined ? mutationError : undefined)} />
    {error && <div className="button-row"><button className="button" onClick={refresh}>Try again</button>
      {requestedMonth && <button className="button" onClick={() => setRequestedMonth("")}>Back to default month</button>}</div>}
    {notice && <div className="notice success" role="status">{notice}</div>}
    {!data && !error && <Loading />}
    {summary && <div className="stats-grid">
      <Stat label="MONTHLY RUN RATE" value={money(summary.monthlyRunRate)} detail="Estimated monthly cost" />
      <Stat label="UPCOMING (30D)" value={money(summary.upcoming30dTotal)} detail={`${summary.upcoming30dCount} expected charges`} />
      <Stat label="ACTIVE SCHEDULES" value={count(summary.activeCount)} detail={`${summary.pausedCount} paused · ${summary.canceledCount} canceled`} />
      <Stat label="PRICE HIKES" value={count(summary.priceHikeCount)} color={summary.priceHikeCount > 0 ? "rose" : ""} detail="Active schedules with an increase" />
    </div>}
    {data && month && <>
      <Panel className="recurring-panel" title="Upcoming Bills Calendar" subtitle="Recurring charges and projected renewals by date" action={
        <div className="recurring-month">
          <button className="icon-button" aria-label="Previous month" disabled={month === "1000-01"} onClick={() => setRequestedMonth(shiftMonth(month, -1))}><ChevronLeft size={18} /></button>
          <strong aria-live="polite">{monthLabel(month)}</strong>
          <button className="icon-button" aria-label="Next month" disabled={month === "9999-12"} onClick={() => setRequestedMonth(shiftMonth(month, 1))}><ChevronRight size={18} /></button>
        </div>
      }>
        {data.calendar.month === month ? <Calendar calendar={data.calendar} asOf={data.asOf} /> : <Loading />}
        <p className="recurring-calendar-key"><ArrowUpRight size={14} className="rose" /> Price hike detected</p>
      </Panel>
      <Panel className="recurring-panel" title="Tracked Schedules" subtitle="Manage detected renewals or add your own." action={
        <div className="segments recurring-filters" role="group" aria-label="Filter schedules">{filters.map(([value, label]) =>
          <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>)}</div>
      }>
        {schedules.length ? <ul className="recurring-list">{schedules.map(row => <ScheduleRow key={row.id} row={row} working={working} edit={() => openEditor(row)}
          changeStatus={status => void mutate(async () => {
            await apiRequest(`recurring/${row.id}`, "PATCH", { status });
            return `${row.merchantName} marked ${status}.`;
          })}
          remove={() => {
            const redetection = row.isManual ? "" : " Re-detect may find it again; use Ignore to keep it out of the calendar.";
            if (!window.confirm(`Delete the schedule for ${row.merchantName}?${redetection}`)) return;
            void mutate(async () => {
              await apiRequest(`recurring/${row.id}`, "DELETE");
              return `Schedule for ${row.merchantName} deleted.`;
            });
          }} />)}</ul> : <Empty>{filter === "all" ? "No recurring schedules yet. Re-detect or add a schedule to get started." : "No schedules match this filter."}</Empty>}
      </Panel>
      {editor !== undefined && <ScheduleEditor schedule={editor} asOf={data.asOf} accounts={data.accounts} error={mutationError} working={working} close={() => {
        setEditor(undefined);
        setMutationError(undefined);
      }} save={fields => mutate(async () => {
        await apiRequest(editor ? `recurring/${editor.id}` : "recurring", editor ? "PATCH" : "POST", fields);
        setEditor(undefined);
        return editor ? "Schedule updated." : "Schedule added.";
      })} />}
    </>}
  </div>;
}
