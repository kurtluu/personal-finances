"use client";

import { BellRing, Check, RefreshCw, Send, Settings2, X } from "lucide-react";
import { type FormEvent, useState } from "react";
import { apiRequest, type AlertData, count, errorText } from "@/components/data";
import { useFinance } from "@/components/shell";
import { Empty, Feedback, Loading, PageHeading, Panel, Stat } from "@/components/ui";
import type { Alert, AlertSettings, AlertStatus, AlertType } from "@/lib/alerts";
import type { NotificationChannel } from "@/lib/notifications";

const types: Record<AlertType, string> = {
  spending_spike: "Spending spike", duplicate_charge: "Duplicate charge", price_increase: "Price increase",
  credit_expiring: "Expiring credit", sync_error: "Sync issue",
};
const filters = [["all", "All"], ["unread", "Unread"], ["dismissed", "Dismissed"]] as const;
const channels = { slack: "Slack", email: "Email", push: "Push (ntfy)" } as const;
const channelNames = Object.keys(channels) as NotificationChannel[];
const thresholds = [
  ["spike_percent", "Category increase (%)", 0, "any"], ["spike_min_dollars", "Category increase ($)", 0, "0.01"],
  ["large_charge_dollars", "Large charge ($)", 0.01, "0.01"], ["price_increase_percent", "Price increase (%)", 0, "any"],
  ["price_increase_min_dollars", "Price increase ($)", 0, "0.01"], ["credit_expiry_days", "Credit notice (days)", 1, 1],
  ["sync_stale_hours", "Stale sync (hours)", 1, 1], ["cooldown_hours", "Sync alert cooldown (hours)", 1, 1],
] as const;
const typeNames = Object.keys(types) as AlertType[];
const formatter = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });

function AlertCard({ alert, busy, onStatus }: { alert: Alert; busy: boolean; onStatus: (status: AlertStatus) => void }) {
  const { id, severity, status, type, title, body, created_at, delivered_at, delivery_error } = alert;
  return <article className="alert-card" data-status={status}>
    <div className="alert-card-meta">
      <span className={`badge alert-severity ${severity}`}>{severity}</span>
      <span className="badge">{types[type]}</span>
      {status === "unread" && <span className="alert-new"><span className="dot" />Unread</span>}
      {status === "dismissed" && <span className="alert-new">Dismissed</span>}
      <time dateTime={created_at}>{formatter.format(new Date(created_at))}</time>
    </div>
    <h3 id={`alert-title-${id}`}>{title}</h3>
    <p>{body}</p>
    {delivery_error && <p className="rose">Delivery pending: {delivery_error}</p>}
    {delivered_at && <p className="alert-delivered">Notification sent</p>}
    <div className="alert-actions" role="group" aria-labelledby={`alert-title-${id}`}>
      {status === "unread" && <button className="button" disabled={busy} onClick={() => onStatus("read")}><Check size={14} />Mark read</button>}
      {status === "read" && <button className="button" disabled={busy} onClick={() => onStatus("unread")}>Mark unread</button>}
      {status !== "dismissed" ? <button className="button" disabled={busy} onClick={() => onStatus("dismissed")}><X size={14} />Dismiss</button>
        : <button className="button" disabled={busy} onClick={() => onStatus("unread")}>Restore</button>}
    </div>
  </article>;
}

function Settings({ data, busy, onSave, onTest }: {
  data: AlertData; busy: boolean; onSave: (settings: Partial<AlertSettings>) => void; onTest: (channel: NotificationChannel | "all") => void;
}) {
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const changes: Partial<AlertSettings> = {};
    for (const type of typeNames) changes[`${type}_enabled`] = form.has(`${type}_enabled`);
    for (const channel of channelNames) {
      if (data.channels[channel]) changes[`${channel}_enabled`] = form.has(`${channel}_enabled`);
    }
    for (const [field] of thresholds) changes[field] = Number(form.get(field));
    onSave(changes);
  };
  const [testChannel, setTestChannel] = useState<NotificationChannel | "all">("all");
  const configured = channelNames.filter(channel => data.channels[channel]);
  return <div id="alert-settings">
    <Panel title="Alert settings" subtitle="Choose what to watch and where alerts go.">
      <form onSubmit={submit} key={JSON.stringify(data.settings)} className="alert-settings-form">
        <fieldset>
          <legend>Detectors</legend>
          {typeNames.map(type => <label key={type} className="alert-toggle">
            {types[type]}<input type="checkbox" name={`${type}_enabled`} defaultChecked={data.settings[`${type}_enabled`]} />
          </label>)}
        </fieldset>
        <fieldset>
          <legend>Thresholds</legend>
          <div className="alert-thresholds">{thresholds.map(([field, label, min, step]) => <label key={field}>{label}
            <input type="number" name={field} min={min} step={step} defaultValue={data.settings[field]} required />
          </label>)}</div>
        </fieldset>
        <fieldset>
          <legend>Delivery channels</legend>
          {channelNames.map(channel => <label key={channel} className="alert-toggle">
            <span>{channels[channel]}<small>{data.channels[channel] ? "Configured" : "Not configured"}</small></span>
            <input type="checkbox" name={`${channel}_enabled`} defaultChecked={data.settings[`${channel}_enabled`]}
              disabled={!data.channels[channel]} />
          </label>)}
          <p className="alert-settings-note">{data.demo ? "Outbound messages are disabled in demo mode."
            : "Configure delivery channels on your server. Alerts always appear in this inbox."}</p>
        </fieldset>
        <div className="alert-actions"><button type="submit" className="button primary" disabled={busy}>Save settings</button></div>
      </form>
      {!data.demo && configured.length > 0 && <div className="alert-test">
        <select aria-label="Test channel" value={testChannel} onChange={event => setTestChannel(event.target.value as typeof testChannel)}>
          <option value="all">All configured channels</option>
          {configured.map(channel => <option key={channel} value={channel}>{channels[channel]}</option>)}
        </select>
        <button className="button" disabled={busy} onClick={() => onTest(testChannel)}><Send size={14} />Send test</button>
      </div>}
    </Panel>
  </div>;
}

export default function AlertsPage() {
  const { alertData: data, alertsError, refreshAlerts } = useFinance();
  const [filter, setFilter] = useState<typeof filters[number][0]>("all");
  const [type, setType] = useState<AlertType | "all">("all");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ error?: string; message?: string }>();
  async function act(callback: () => Promise<string | undefined>, refresh = true) {
    setBusy(true);
    setFeedback(undefined);
    try {
      const message = await callback();
      if (message) setFeedback({ message });
      if (refresh) refreshAlerts();
    } catch (error) { setFeedback({ error: errorText(error) }); }
    finally { setBusy(false); }
  }
  const evaluate = () => void act(async () => {
    const { created } = await apiRequest<{ created: number }>("alerts", "POST", { action: "evaluate" });
    return created ? `${count(created)} new ${created === 1 ? "alert" : "alerts"}.` : "No new alerts found.";
  });
  const save = (settings: Partial<AlertSettings>) => void act(async () => {
    await apiRequest("alerts", "PATCH", settings);
    return "Alert settings saved.";
  });
  const testDelivery = (channel: NotificationChannel | "all") => void act(async () => {
    const { results } = await apiRequest<{ results: { channel: NotificationChannel; error: string | null }[] }>("alerts", "POST", { action: "test", channel });
    const failures = results.filter(result => result.error);
    if (failures.length) throw new Error(failures.map(result => `${channels[result.channel]}: ${result.error}`).join(" · "));
    return "Test notification sent.";
  }, false);
  const changeStatus = (alert: Alert, status: AlertStatus) => void act(async () => {
    await apiRequest(`alerts/${alert.id}`, "PATCH", { status });
    return undefined;
  });
  const all = data?.alerts ?? [];
  const active = all.filter(alert => alert.status !== "dismissed");
  const visible = (filter === "all" ? active : all.filter(alert => alert.status === filter))
    .filter(alert => type === "all" || alert.type === type);

  return <>
    <div className="alert-page-heading">
      <PageHeading eyebrow="PROACTIVE MONITORING" title="Alerts" description="A heads-up for unusual spending, bill changes, credit deadlines, and bank connection issues." />
      <div className="alert-actions">
        {data && <a href="#alert-settings" className="button"><Settings2 size={15} />Settings</a>}
        <button className="button primary" onClick={evaluate} disabled={!data || busy}><RefreshCw size={15} />Check now</button>
      </div>
    </div>
    <Feedback error={feedback?.error ?? alertsError} />
    {feedback?.message && <div className="notice success" role="status">{feedback.message}</div>}
    {!data && !alertsError && <Loading />}
    {data && <>
      <div className="stats-grid alert-stats">
        <Stat label="UNREAD" value={count(data.unreadCount)} detail="Awaiting review" color="emerald" />
        <Stat label="ACTIVE ALERTS" value={count(active.length)} detail="In your inbox" />
        <Stat label="DISMISSED" value={count(all.length - active.length)} detail="Archived alerts" />
      </div>
      <div className="alert-layout">
        <Panel title="Alert inbox" subtitle={data.demo ? "Review demo alerts. No notifications will be sent." : "Review what changed and take action when needed."}>
          <div className="alert-filters">
            <div className="alert-actions" role="group" aria-label="Filter by status">
              {filters.map(([value, label]) => <button className="button" key={value} type="button" aria-pressed={filter === value}
                onClick={() => setFilter(value)}>{label}</button>)}
            </div>
            <select aria-label="Filter by alert type" value={type} onChange={event => setType(event.target.value as typeof type)}>
              <option value="all">All alert types</option>
              {typeNames.map(value => <option key={value} value={value}>{types[value]}</option>)}
            </select>
          </div>
          {visible.length ? <div className="alert-list">{visible.map(alert => <AlertCard key={alert.id} alert={alert} busy={busy}
            onStatus={status => changeStatus(alert, status)} />)}</div> : <div className="alert-empty">
            <BellRing size={24} aria-hidden="true" />
            <Empty>{filter === "all" && type === "all" ? "You’re all caught up. New alerts will appear here." : "No alerts match these filters."}</Empty>
          </div>}
        </Panel>
        <Settings data={data} busy={busy} onSave={save} onTest={testDelivery} />
      </div>
    </>}
  </>;
}
