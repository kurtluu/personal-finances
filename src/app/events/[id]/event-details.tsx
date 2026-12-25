"use client";

import { ArrowLeft, Plus, Search, Unlink } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { apiRequest, count, errorText, money, useResource } from "@/components/data";
import { useFinance } from "@/components/shell";
import { CategoryDot, Empty, Feedback, Loading, PageHeading, Panel, Stat } from "@/components/ui";
import { categoryColor } from "@/lib/categories";
import { eventDates } from "@/lib/event-dates";
import type { EventCandidates, EventDetail, EventTransaction } from "@/lib/events";
import { BudgetProgress, EventDialog } from "../event-ui";

function Amount({ amount }: { amount: number }) {
  return <strong className={amount < 0 ? "emerald nowrap" : "nowrap"}>{amount < 0 ? "+" : ""}{money(Math.abs(amount))}</strong>;
}

function TransactionLabel({ row }: { row: EventTransaction }) {
  return <span className="event-row-label">
    <strong>{row.merchant_name}</strong>
    {row.merchant_name !== row.description && <span className="muted">{row.description}</span>}
    <span className="muted">{row.date} · {row.category}</span>
  </span>;
}

function TransactionPicker({ detail, close, saved }: { detail: EventDetail; close: () => void; saved: (message: string) => void }) {
  const { event, demo } = detail;
  const path = `events/${event.id}/transactions`;
  const hasDates = Boolean(event.start_date || event.end_date);
  const [search, setSearch] = useState("");
  const [allDates, setAllDates] = useState(!hasDates);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<number[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const results = useResource<EventCandidates>(path + "?" + new URLSearchParams({ search, allDates: String(allDates), page: String(page) }));
  const loading = "loading" in results && results.loading;
  const rows = !loading ? results.data?.transactions ?? [] : [];
  const save = async () => {
    setPending(true);
    setError(undefined);
    try {
      await apiRequest(path, "PATCH", { action: "attach", ids: selected, demo });
      close();
      saved(selected.length === 1 ? "Transaction added." : `${count(selected.length)} transactions added.`);
    } catch (err) { setError(errorText(err)); }
    finally { setPending(false); }
  };
  return <EventDialog title="Add transactions" close={close} pending={pending}>
    <p className="muted event-picker-help">Choose unassigned transactions. To move a transaction from another event, use the Transactions page.</p>
    <div className="goal-form-grid">
      <label className="goal-form-wide"><span>Search transactions</span>
        <span className="input-icon"><Search size={15} /><input value={search} placeholder="Merchant, description, or category" onChange={e => { setSearch(e.target.value); setPage(1); }} /></span>
      </label>
      {hasDates && <label className="goal-checkbox goal-form-wide"><input type="checkbox" checked={allDates} onChange={e => { setAllDates(e.target.checked); setPage(1); }} />Search all dates</label>}
    </div>
    {hasDates && !allDates && <p className="muted event-picker-help">Showing up to 5 days before and after the event dates.</p>}
    <Feedback error={error ?? results.error} />
    {loading ? <Loading /> : rows.length ? <ul className="event-rows event-picker-rows">
      {rows.map(row => <li key={row.id}>
        <label className="event-picker-row">
          <input type="checkbox" checked={selected.includes(row.id)} disabled={pending}
            onChange={e => setSelected(ids => e.target.checked ? [...ids, row.id] : ids.filter(id => id !== row.id))} />
          <TransactionLabel row={row} /><Amount amount={row.amount} />
        </label>
      </li>)}
    </ul> : !results.error && <Empty>No unassigned transactions match these filters.</Empty>}
    {(page > 1 || results.data?.hasNext) && <div className="event-pagination">
      <button className="button" disabled={loading || page === 1} onClick={() => setPage(page - 1)}>Previous</button>
      <span className="muted">Page {count(page)}</span>
      <button className="button" disabled={loading || !results.data?.hasNext} onClick={() => setPage(page + 1)}>Next</button>
    </div>}
    <div className="event-dialog-actions">
      <button className="button" disabled={pending} onClick={close}>Cancel</button>
      <button className="button primary" disabled={pending || !selected.length} onClick={() => void save()}>
        {pending ? "Adding…" : `Add selected (${count(selected.length)})`}
      </button>
    </div>
  </EventDialog>;
}

export default function EventDetails({ id }: { id: string }) {
  const { version, refresh } = useFinance();
  const report = useResource<EventDetail>("events/" + encodeURIComponent(id), version);
  const [picker, setPicker] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState<string>();
  const detail = report.data;
  const event = detail?.event;
  const loading = "loading" in report && report.loading;
  const remove = async (transactionId: number) => {
    setBusy(true); setError(undefined); setMessage("");
    try {
      await apiRequest(`events/${id}/transactions`, "PATCH", { action: "remove", ids: [transactionId], demo: detail?.demo });
      setMessage("Transaction removed from event.");
      refresh();
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  };
  return <>
    <Link href="/events" className="events-back"><ArrowLeft size={15} /> All events</Link>
    <Feedback error={error ?? report.error} />
    {message && <p className="notice success" role="status">{message}</p>}
    {loading && !detail ? <Loading /> : event && detail && <>
      <div className="events-heading">
        <PageHeading eyebrow="TRIPS & EVENTS" title={event.name} description={eventDates(event) ?? "No event dates set"} />
        <button className="button primary" disabled={busy || loading} onClick={() => { setMessage(""); setError(undefined); setPicker(true); }}><Plus size={16} />Add transactions</button>
      </div>
      {event.notes && <p className="event-notes muted">{event.notes}</p>}
      <div className="event-summary">
        <Stat label="Gross spend" value={money(event.grossSpend)} detail="Total charges" />
        <Stat label="Reimbursements / refunds" value={money(event.reimbursements)} color="emerald" detail="Credits and repayments" />
        <Stat label="Net cost" value={money(event.netCost)} detail="Gross spend minus credits" />
        {event.budget_amount !== null && <div className="panel event-budget-card"><h2>Budget progress</h2><BudgetProgress event={event} /></div>}
      </div>
      <Panel title="Category breakdown" subtitle="Charges and credits grouped by their existing transaction categories." className="event-section">
        {!detail.categories.length ? <Empty>Attach transactions to see a category breakdown.</Empty> : <div className="table-wrap">
          <table className="event-category-table"><thead><tr><th>Category</th><th className="right">Spend</th><th className="right">Credits</th><th className="right">Net</th></tr></thead>
            <tbody>{detail.categories.map(row => <tr key={row.category}>
              <td><CategoryDot color={categoryColor(row.category)} />{row.category}</td><td className="right">{money(row.grossSpend)}</td>
              <td className="right">{money(row.reimbursements)}</td><td className="right">{money(row.netCost)}</td>
            </tr>)}</tbody>
          </table>
        </div>}
      </Panel>
      <Panel title="Transactions" subtitle={`${count(event.transactionCount)} attached`} className="event-section">
        {!detail.transactions.length ? <Empty>No transactions attached yet.</Empty> : <ul className="event-rows">
          {detail.transactions.map(row => <li className="event-transaction-row" key={row.id}>
            <TransactionLabel row={row} /><Amount amount={row.amount} />
            <button className="icon-button" disabled={busy || loading} aria-label={`Remove ${row.merchant_name} on ${row.date} from event`}
              title="Remove from event" onClick={() => void remove(row.id)}><Unlink size={16} /></button>
          </li>)}
        </ul>}
      </Panel>
      {picker && <TransactionPicker detail={detail} close={() => setPicker(false)} saved={text => { setMessage(text); refresh(); }} />}
    </>}
  </>;
}
