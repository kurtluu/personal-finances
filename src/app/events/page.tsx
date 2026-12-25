"use client";

import { ArrowUpRight, CalendarDays, Luggage, Plus } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { count, money, useResource } from "@/components/data";
import { useFinance } from "@/components/shell";
import { Empty, Feedback, Loading, PageHeading } from "@/components/ui";
import { eventDates } from "@/lib/event-dates";
import type { EventsReport } from "@/lib/events";
import { BudgetProgress, EventEditor, type EditAction } from "./event-ui";

export default function EventsPage() {
  const { version, refresh } = useFinance();
  const report = useResource<EventsReport>("events", version);
  const [action, setAction] = useState<EditAction>();
  const [message, setMessage] = useState("");
  const loading = "loading" in report && report.loading;
  return <>
    <div className="events-heading">
      <PageHeading eyebrow="SPENDING TRACKER" title="Trips & Events" description="Bring trip expenses and reimbursements together without changing your monthly budget categories." />
      <button className="button primary" disabled={!report.data || loading} onClick={() => { setMessage(""); setAction({ kind: "edit" }); }}><Plus size={16} />New event</button>
    </div>
    <Feedback error={report.error} />
    {message && <p className="notice success" role="status">{message}</p>}
    {loading ? <Loading /> : report.data && (report.data.events.length ? <div className="events-grid">
      {report.data.events.map(event => {
        const dates = eventDates(event);
        return <article className="panel event-card" key={event.id}>
          <div className="event-card-heading">
            <span className="event-icon"><Luggage size={18} aria-hidden="true" /></span>
            <h2><Link href={`/events/${event.id}`}>{event.name}<ArrowUpRight size={16} aria-hidden="true" /></Link></h2>
          </div>
          {dates && <p className="event-dates muted"><CalendarDays size={14} aria-hidden="true" />{dates}</p>}
          <dl className="event-card-metrics">
            <div><dt>Net cost</dt><dd>{money(event.netCost)}</dd></div>
            <div><dt>Transactions</dt><dd>{count(event.transactionCount)}</dd></div>
          </dl>
          <BudgetProgress event={event} />
          <div className="event-card-actions">
            <button className="button" aria-label={`Edit ${event.name}`} onClick={() => setAction({ kind: "edit", event })}>Edit</button>
            <button className="button danger" aria-label={`Delete ${event.name}`} onClick={() => setAction({ kind: "delete", event })}>Delete</button>
          </div>
        </article>;
      })}
    </div> : <section className="panel"><Empty>No events yet. Create one to start tracking a trip or event.</Empty></section>)}
    {action && report.data && <EventEditor action={action} demo={report.data.demo} close={() => setAction(undefined)}
      saved={text => { setMessage(text); refresh(); }} />}
  </>;
}
