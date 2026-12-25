"use client";

import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { apiRequest, count, errorText, money } from "@/components/data";
import { Feedback } from "@/components/ui";
import type { EventItem } from "@/lib/events";

export function BudgetProgress({ event }: { event: EventItem }) {
  const target = event.budget_amount;
  if (target === null) return null;
  const percent = Math.max(0, event.netCost / target * 100);
  return <div className="event-budget">
    <div><span>{money(event.netCost)} of {money(target)}</span><strong className={percent > 100 ? "event-over" : ""}>{count(Math.round(percent))}%</strong></div>
    <progress aria-label={`Budget used for ${event.name}`} className={percent > 100 ? "event-over" : ""} max={100} value={Math.min(percent, 100)} />
  </div>;
}

export function EventDialog({ title, pending, close, children }: {
  title: string; pending: boolean; close: () => void; children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="panel event-dialog" aria-labelledby="event-dialog-title"
    onCancel={e => { e.preventDefault(); if (!pending) close(); }}>
    <div className="panel-heading"><h2 id="event-dialog-title">{title}</h2></div>
    {children}
  </dialog>;
}

export type EditAction = { event?: EventItem; kind: "edit" } | { event: EventItem; kind: "delete" };

export function EventEditor({ action, demo, close, saved }: {
  action: EditAction; demo: boolean; close: () => void; saved: (message: string) => void;
}) {
  const { event } = action;
  const deleting = action.kind === "delete";
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const title = deleting ? "Delete event?" : event ? "Edit event" : "New event";
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const budget = form.get("budget_amount");
    const path = event ? `events/${event.id}` : "events";
    setPending(true);
    setError(undefined);
    try {
      if (deleting) await apiRequest(path, "DELETE");
      else await apiRequest(path, event ? "PATCH" : "POST", {
        name: form.get("name"), start_date: form.get("start_date") || null, end_date: form.get("end_date") || null,
        budget_amount: budget === "" ? null : Number(budget), notes: form.get("notes") || null, demo,
      });
      close();
      saved(deleting ? "Event deleted." : event ? "Event updated." : "Event created.");
    } catch (err) { setError(errorText(err)); }
    finally { setPending(false); }
  };
  return <EventDialog title={title} close={close} pending={pending}>
    <Feedback error={error} />
    <form onSubmit={submit}>
      {deleting ? <p className="event-notes">Delete <strong>{action.event.name}</strong>? Its transactions will be unassigned but remain in Transactions.</p> :
        <div className="goal-form-grid">
          <label className="goal-form-wide"><span>Name</span><input name="name" required placeholder="e.g. Weekend trip" defaultValue={event?.name} /></label>
          <label><span>Start date (optional)</span><input name="start_date" type="date" defaultValue={event?.start_date ?? ""} /></label>
          <label><span>End date (optional)</span><input name="end_date" type="date" defaultValue={event?.end_date ?? ""} /></label>
          <label><span>Target budget (optional)</span><input name="budget_amount" type="number" min="0.01" step="0.01" inputMode="decimal" placeholder="0.00" defaultValue={event?.budget_amount ?? ""} /></label>
          <label className="goal-form-wide"><span>Notes (optional)</span><textarea name="notes" rows={3} defaultValue={event?.notes ?? ""} /></label>
        </div>}
      <div className="event-dialog-actions">
        <button className="button" type="button" disabled={pending} onClick={close}>Cancel</button>
        <button className={`button ${deleting ? "danger" : "primary"}`} disabled={pending}>{pending ? "Saving…" : deleting ? "Delete event" : "Save event"}</button>
      </div>
    </form>
  </EventDialog>;
}
