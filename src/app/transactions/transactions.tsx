"use client";

import { ArrowDown, ArrowUp, ArrowUpDown, CalendarDays, Check, Plus, Search, Tag as TagIcon, Trash2, X } from "lucide-react";
import Link from "next/link";
import { type FormEvent, useEffect, useState } from "react";
import { apiRequest, count, errorText, money, useResource } from "@/components/data";
import { ExportLinks } from "@/components/export-links";
import { useFinance } from "@/components/shell";
import { CategoryDot, Empty, Feedback, Loading, PageHeading, Panel } from "@/components/ui";
import { canonicalCategory, categories, categoryColor } from "@/lib/categories";
import { eventOptionLabel } from "@/lib/event-dates";
import type { EventOption } from "@/lib/events";
import { periodQuery } from "@/lib/transaction-ranges";
import type { ReviewReason, Tag } from "@/lib/transaction-review";
import { defaultSort, nextSort, sortTransactions, type SortKey, type TransactionSort } from "@/lib/transaction-sort";

type Transaction = { id: number; date: string; merchant_name: string; account_name: string; category: string; amount: number; is_transfer: number; is_cc_payment: number; is_pending: number; hidden_by_rule: number; is_returned: number; return_pair_id: number | null; uncategorized: boolean; reviewReasons: ReviewReason[]; tags: Tag[]; event_id: number | null; event_name: string | null };
type Rule = { id: number; pattern: string; category: string; hide_from_spending: number };
type TransactionsData = { demo: boolean; transactions: Transaction[]; accounts: { id: number; label: string }[]; totals: { count: number; inflows: number; outflows: number; net: number }; tags: Tag[]; events: EventOption[]; largeTransaction: number };
type TagAction = { action: "add" | "remove"; tagId: number } | { action: "create"; name: FormDataEntryValue | null };
type EventAssignment = Pick<Transaction, "event_id" | "event_name">;

function TransactionTags({ row, tags, editing, busy, toggle, save }: {
  row: Transaction; tags: Tag[]; editing: boolean; busy: boolean; toggle: () => void; save: (action: TagAction) => Promise<boolean>;
}) {
  const available = tags.filter(tag => !row.tags.some(assigned => assigned.id === tag.id));
  return <>
    <div className="transaction-badges">
      {row.tags.map(tag => <span className="badge transaction-tag" key={tag.id}>{tag.name}
        {editing && <button type="button" aria-label={`Remove tag ${tag.name}`} disabled={busy} onClick={() => void save({ action: "remove", tagId: tag.id })}><X size={14} /></button>}
      </span>)}
      <button type="button" className="button tag-toggle" aria-label={`Edit tags for ${row.merchant_name} on ${row.date}`} aria-expanded={editing} onClick={toggle}><TagIcon size={14} />{editing ? "Done" : row.tags.length ? "Edit" : "Add tag"}</button>
    </div>
    {editing && <div className="tag-editor">
      {available.length > 0 && <select aria-label="Apply existing tag" disabled={busy} value="" onChange={e => void save({ action: "add", tagId: Number(e.target.value) })}>
        <option value="" disabled>Apply existing tag…</option>{available.map(tag => <option value={tag.id} key={tag.id}>{tag.name}</option>)}
      </select>}
      <form onSubmit={async e => {
        e.preventDefault();
        const form = e.currentTarget;
        if (await save({ action: "create", name: new FormData(form).get("name") })) form.reset();
      }}>
        <input name="name" aria-label="New tag name" placeholder="e.g. reimbursable" maxLength={40} required disabled={busy} />
        <button type="submit" className="button" disabled={busy}>Create tag</button>
      </form>
    </div>}
  </>;
}

function SortButton({ column, label, sort, onSort }: { column: SortKey; label: string; sort: TransactionSort; onSort: (key: SortKey) => void }) {
  const active = sort.key === column;
  const Icon = !active ? ArrowUpDown : sort.direction === "asc" ? ArrowUp : ArrowDown;
  return <button type="button" className={`sort-button ${active ? "active" : ""}`} aria-pressed={active} onClick={() => onSort(column)}>{label}<Icon size={13} aria-hidden="true" /></button>;
}

const ariaSort = (sort: TransactionSort, ...columns: SortKey[]) =>
  columns.includes(sort.key) ? sort.direction === "asc" ? "ascending" as const : "descending" as const : undefined;

function TransactionTotals({ count: matches, inflows, outflows, net }: TransactionsData["totals"]) {
  return <dl className="transaction-totals" aria-label="Filtered transaction totals">
    <div><dt>Matching transactions</dt><dd>{count(matches)}</dd></div>
    <div><dt>Inflows</dt><dd className={inflows > 0 ? "emerald" : undefined}>{inflows > 0 ? "+" : ""}{money(inflows)}</dd></div>
    <div><dt>Outflows</dt><dd>{money(outflows)}</dd></div>
    <div><dt>Net total</dt><dd className={net > 0 ? "emerald" : undefined}>{net > 0 ? "+" : ""}{money(net)}</dd></div>
  </dl>;
}

export default function Transactions({ initialCategory, initialPeriod, initialIncludeHidden = false }: { initialCategory: string; initialPeriod?: string; initialIncludeHidden?: boolean }) {
  const { transactionsPeriod, setSelectedTransactionsPeriod, version, refresh } = useFinance();
  useEffect(() => {
    if (initialPeriod) setSelectedTransactionsPeriod(initialPeriod);
  }, [initialPeriod, setSelectedTransactionsPeriod]);
  const [tab, setTab] = useState<"transactions" | "pending" | "review" | "rules">("transactions");
  const [category, setCategory] = useState<string>(canonicalCategory(initialCategory) ?? "");
  const [account, setAccount] = useState("");
  const [search, setSearch] = useState("");
  const [hidden, setHidden] = useState(initialIncludeHidden);
  const [returned, setReturned] = useState(false);
  const [tag, setTag] = useState("");
  const [editingTags, setEditingTags] = useState<number>();
  const [selected, setSelected] = useState<number[]>([]);
  const [prompt, setPrompt] = useState<{ id: number; merchant: string; category: string }>();
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [eventChanges, setEventChanges] = useState<{ version: number; assignments: Record<number, EventAssignment> }>({ version, assignments: {} });
  const [pendingEvent, setPendingEvent] = useState<{ id: number; assignment: EventAssignment }>();
  const [eventNotice, setEventNotice] = useState<{ error: boolean; text: string }>();
  const [sort, setSort] = useState<TransactionSort>(defaultSort);
  const review = tab === "review";
  const pending = tab === "pending";
  const query = new URLSearchParams({ category, accountId: account, search,
    ...(pending ? { pending: "true" } : { includeHidden: String(hidden),
      ...(review ? { review: "true" } : { ...periodQuery(transactionsPeriod), includeReturned: String(returned) }) }) });
  if (tag) query.set("tag", tag);
  const activity = useResource<TransactionsData>("transactions?" + query, version);
  const loading = "loading" in activity && activity.loading;
  if (eventChanges.version !== version) setEventChanges({ version, assignments: {} });
  const rows = sortTransactions(loading ? [] : activity.data?.transactions ?? [], sort);
  const sortBy = (key: SortKey) => setSort(current => nextSort(current, key));
  const selectedIds = rows.filter(row => selected.includes(row.id)).map(row => row.id);
  const tags = activity.data?.tags ?? [];
  const events = activity.data?.events ?? [];
  if (!loading && activity.data && tag && !tags.some(item => String(item.id) === tag)) setTag("");
  const rules = useResource<{ rules: Rule[] }>("rules", version);
  const changeEvent = async (id: number, event: EventOption | null) => {
    const assignment = { event_id: event?.id ?? null, event_name: event?.name ?? null };
    setBusy(true);
    setEventNotice(undefined);
    setPendingEvent({ id, assignment });
    try {
      await apiRequest(`transactions/${id}/event`, "PATCH", { event_id: assignment.event_id, demo: activity.data?.demo });
      setEventChanges(current => ({ ...current, assignments: { ...current.assignments, [id]: assignment } }));
      setEventNotice({ error: false, text: event ? "Transaction assigned to event." : "Transaction removed from event." });
    } catch (e) {
      setEventNotice({ error: true, text: errorText(e) });
    } finally {
      setPendingEvent(undefined);
      setBusy(false);
    }
  };
  const change = async (row: Transaction, next: string) => {
    setBusy(true); setError(undefined); setMessage(""); setPrompt(undefined);
    try {
      await apiRequest(`transactions/${row.id}`, "PATCH", { category: next });
      setPrompt({ id: row.id, merchant: row.merchant_name, category: next });
      refresh();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  };
  const mutate = async (path: string, method: string, body: unknown, success: string) => {
    setBusy(true); setError(undefined); setMessage("");
    try { await apiRequest(path, method, body); setMessage(success); setPrompt(undefined); refresh(); return true; }
    catch (e) { setError(errorText(e)); return false; }
    finally { setBusy(false); }
  };
  const markReviewed = async (ids: number[]) => {
    if (await mutate("transactions/review", "PATCH", { ids }, ids.length === 1 ? "Transaction marked reviewed." : `${count(ids.length)} transactions marked reviewed.`)) {
      setSelected(previous => previous.filter(id => !ids.includes(id)));
    }
  };
  const switchTab = (next: typeof tab) => {
    setTab(next); setSelected([]); setEditingTags(undefined); setError(undefined); setMessage(""); setPrompt(undefined); setEventNotice(undefined);
  };
  const add = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    if (await mutate("rules", "POST", { pattern: data.get("pattern"), category: data.get("category"), hide_from_spending: data.has("hide") }, "Merchant rule saved.")) form.reset();
  };
  return <>
    <PageHeading eyebrow="ACTIVITY" title="Transactions & Rules" description="Review transactions, organize them with tags, and automate merchant cleanup." />
    <div className="segments page-tabs" aria-label="Activity view"><button aria-pressed={tab === "transactions"} onClick={() => switchTab("transactions")}>Transactions</button><button aria-pressed={pending} onClick={() => switchTab("pending")}>Pending</button><button aria-pressed={review} onClick={() => switchTab("review")}>Needs Review</button><button aria-pressed={tab === "rules"} onClick={() => switchTab("rules")}>Merchant Rules</button></div>
    <Feedback error={error ?? (tab === "rules" ? rules.error : activity.error)} />
    {eventNotice && <div className={`notice transaction-event-notice ${eventNotice.error ? "error" : "success"}`} role={eventNotice.error ? "alert" : "status"}>
      {eventNotice.text}<button type="button" aria-label="Dismiss event notification" onClick={() => setEventNotice(undefined)}><X size={16} /></button>
    </div>}
    {message && <p className="notice success" role="status">{message}</p>}
    {prompt && <div className="notice success" role="status"><span>Category updated to {prompt.category}.</span><button className="button" disabled={busy} onClick={() => void mutate(`transactions/${prompt.id}`, "PATCH", { category: prompt.category, createRule: true }, "Merchant rule saved.")}>Save rule for {prompt.merchant}</button></div>}
    {tab !== "rules" ? <Panel title={pending ? "Pending Transactions & Transfers" : review ? "Needs Review" : "Transaction Activity"} subtitle={pending
      ? "Pending purchases, transfers, and credit card payments synced from Plaid across all dates." : review
      ? `New, uncategorized, or large transactions${activity.data ? ` (${money(activity.data.largeTransaction)} or more)` : ""} across all dates.`
      : "Use the time period selector above to view a range or a specific month."} action={<ExportLinks type="transactions" query={query} />}>
      <div className="filters transaction-filters">
        <label><span>Category</span><select value={category} onChange={e => setCategory(e.target.value)}><option value="">All categories</option>{categories.map(item => <option key={item}>{item}</option>)}</select></label>
        <label className="account-filter"><span>Account</span><select value={account} onChange={e => setAccount(e.target.value)}><option value="">All accounts</option>{activity.data?.accounts.map(item => <option value={item.id} key={item.id}>{item.label}</option>)}</select></label>
        <label><span>Tag</span><select value={tag} onChange={e => setTag(e.target.value)}><option value="">All tags</option>{tags.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
        <label><span>Search</span><span className="input-icon"><Search size={15} /><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Merchant or description" /></span></label>
        {!pending && <label className="checkbox"><input type="checkbox" checked={hidden} onChange={e => setHidden(e.target.checked)} />Show hidden CC payments & transfers</label>}
        {!pending && !review && <label className="checkbox"><input type="checkbox" checked={returned} onChange={e => setReturned(e.target.checked)} />Show returned / excluded</label>}
      </div>
      {!review && !loading && activity.data && <TransactionTotals {...activity.data.totals} />}
      {review && rows.length > 0 && <div className="review-toolbar">
        <label className="checkbox"><input type="checkbox" checked={selectedIds.length === rows.length} disabled={busy} onChange={e => setSelected(e.target.checked ? rows.map(row => row.id) : [])} />Select all shown ({count(rows.length)})</label>
        <button className="button primary" disabled={busy || !selectedIds.length} onClick={() => void markReviewed(selectedIds)}><Check size={16} />Mark selected reviewed{selectedIds.length ? ` (${count(selectedIds.length)})` : ""}</button>
      </div>}
      {loading ? <Loading /> : rows.length ? <div className="table-wrap transaction-table"><table role="table"><thead role="rowgroup"><tr role="row">
        {!review && <th role="columnheader" scope="col" className="transaction-number" aria-label="Row number">#</th>}
        {review && <th role="columnheader" scope="col">Select</th>}<th role="columnheader" scope="col" className="sortable" aria-sort={ariaSort(sort, "merchant", "date")}><SortButton column="merchant" label="Merchant" sort={sort} onSort={sortBy} /> / <SortButton column="date" label="Date" sort={sort} onSort={sortBy} /></th><th role="columnheader" scope="col">Account / Card</th><th role="columnheader" scope="col">Category</th><th role="columnheader" scope="col">Event</th><th role="columnheader" scope="col">Status</th><th role="columnheader" scope="col">Tags</th><th role="columnheader" scope="col" className="sortable right" aria-sort={ariaSort(sort, "amount")}><SortButton column="amount" label="Amount" sort={sort} onSort={sortBy} /></th>{review && <th role="columnheader" scope="col">Review</th>}
      </tr></thead><tbody role="rowgroup">
        {rows.map((row, index) => {
          const label = `${row.merchant_name} on ${row.date}`;
          const status = row.is_cc_payment ? "CC payment" : row.is_transfer ? "Transfer" : row.hidden_by_rule ? "Hidden by rule" : "";
          const assignment = pendingEvent?.id === row.id ? pendingEvent.assignment : eventChanges.assignments[row.id] ?? row;
          return <tr role="row" key={row.id}>
            {!review && <td role="cell" className="transaction-number">{count(index + 1)}</td>}
            {review && <td role="cell" className="transaction-select"><label className="checkbox"><input type="checkbox" aria-label={`Select ${label}`} checked={selectedIds.includes(row.id)} disabled={busy} onChange={e => setSelected(previous => e.target.checked ? [...previous, row.id] : previous.filter(id => id !== row.id))} /></label></td>}
            <td role="cell" className="transaction-merchant">
              <strong>{row.merchant_name}</strong><small className="muted nowrap">{row.date}</small>
            </td>
            <td role="cell" className="transaction-account">{row.account_name}</td>
            <td role="cell" className="transaction-classification"><div className="transaction-category"><CategoryDot color={categoryColor(row.uncategorized ? "" : row.category)} /><select aria-label={`Category for ${label}`} value={row.uncategorized ? "" : row.category} disabled={busy} onChange={e => void change(row, e.target.value)}>{row.uncategorized && <option value="" disabled>Uncategorized</option>}{categories.map(item => <option key={item}>{item}</option>)}</select></div></td>
            <td role="cell" className="transaction-event">
              {events.length > 0 && <div className="transaction-event-controls">
                {assignment.event_id !== null && <Link className="icon-button" href={`/events/${assignment.event_id}`} aria-label={`View event: ${assignment.event_name}`} title={assignment.event_name ?? undefined}><CalendarDays size={16} aria-hidden="true" /></Link>}
                <select aria-label={`Event for ${label}`} value={assignment.event_id ?? ""} disabled={busy} onChange={e => {
                  const event = e.target.value ? events.find(item => item.id === Number(e.target.value)) : null;
                  if (event !== undefined) return changeEvent(row.id, event);
                }}>
                  <option value="">{assignment.event_id === null ? "Assign event…" : "No event"}</option>
                  {events.map(event => <option key={event.id} value={event.id}>{eventOptionLabel(event)}</option>)}
                </select>
              </div>}
            </td>
            <td role="cell" className="transaction-status">
              <div className="transaction-badges">{status && <span className="badge">{status}</span>}
                {Boolean(row.is_pending) && <span className="badge">Pending</span>}
                {Boolean(row.is_returned) && <span className="badge">{row.return_pair_id !== null ? "Returned pair" : "Returned / excluded"}</span>}
                {row.reviewReasons.map(reason => <span className="badge review-reason" key={reason}>{reason}</span>)}
                {Boolean(row.is_returned) && <button type="button" className="button" disabled={busy} aria-label={`Restore ${label}`}
                  onClick={() => void mutate(`transactions/${row.id}`, "PATCH", { is_returned: false }, "Transaction restored.")}>
                  Restore
                </button>}
              </div>
            </td>
            <td role="cell" className="transaction-tags"><TransactionTags row={row} tags={tags} busy={busy} editing={editingTags === row.id} toggle={() => setEditingTags(editingTags === row.id ? undefined : row.id)} save={action => mutate(`transactions/${row.id}/tags`, "PATCH", action, action.action === "remove" ? "Tag removed." : "Tag applied.")} /></td>
            <td role="cell" className={`transaction-amount right nowrap ${row.amount < 0 ? "emerald" : ""}`}>{row.amount < 0 ? "+" + money(-row.amount) : money(row.amount)}</td>
            {review && <td role="cell" className="transaction-review-action"><button className="button" aria-label={`Mark ${label} reviewed`} disabled={busy} onClick={() => void markReviewed([row.id])}><Check size={15} />Mark reviewed</button></td>}
          </tr>;
        })}
      </tbody></table></div> : !activity.error && <Empty>{pending ? "No pending transactions or transfers match these filters." : review ? "No transactions need review with these filters." : "No transactions match these filters."}</Empty>}
    </Panel> : <Panel title="Merchant Rules" subtitle="Case-insensitive patterns apply to matching merchant names.">
      <form className="filters" onSubmit={add}>
        <label><span>Merchant pattern</span><input name="pattern" required maxLength={160} placeholder="e.g. Blue Bottle" /></label>
        <label><span>Category</span><select name="category" defaultValue="Dining">{categories.map(item => <option key={item}>{item}</option>)}</select></label>
        <label className="checkbox"><input type="checkbox" name="hide" />Hide from spending</label>
        <button className="button primary" disabled={busy}><Plus size={16} />Save rule</button>
      </form>
      {rules.data?.rules.length ? <div className="table-wrap"><table><thead><tr><th>Pattern</th><th>Category</th><th>Visibility</th><th className="right">Action</th></tr></thead><tbody>{rules.data.rules.map(row => <tr key={row.id}><td>{row.pattern}</td><td>{row.category}</td><td>{row.hide_from_spending ? "Hidden" : "Default"}</td><td className="right"><button className="icon-button" disabled={busy} aria-label={`Delete rule for ${row.pattern}`} onClick={() => void mutate(`rules/${row.id}`, "DELETE", undefined, "Merchant rule deleted.")}><Trash2 size={16} /></button></td></tr>)}</tbody></table></div> : !rules.error && (rules.data ? <Empty>No merchant rules yet.</Empty> : <Loading />)}
    </Panel>}
  </>;
}
