"use client";

import { Download, Link2, RefreshCw, UploadCloud } from "lucide-react";
import Script from "next/script";
import { type FormEvent, useRef, useState } from "react";
import { apiRequest, errorText } from "@/components/data";
import { useFinance } from "@/components/shell";
import { Empty, Feedback, Loading, PageHeading, Panel } from "@/components/ui";

const samples = {
  apple_card: { name: "Apple Card", text: "Transaction Date,Description,Merchant,Category,Type,Amount (USD)\n12/06/2026,Apple Store purchase,Apple Store,Shopping,Purchase,36.25\n12/08/2026,Payment received,Apple,Payment,Payment,-50.00\n" },
  venmo: { name: "Venmo", text: "ID,Datetime,Type,Status,Note,From,To,Amount (total)\nexample-01,2026-12-06T13:00:00,Payment,Complete,Pizza,Account Holder,Friend,-$18.50\nexample-02,2026-12-08T09:00:00,Standard Transfer,Complete,Bank transfer,Account Holder,Bank,-$20.00\n" },
  apple_cash: { name: "Apple Cash", text: "Date,Description,Type,Amount\n2026-12-06,Coffee,Payment,-6.75\n2026-12-08,Add Cash,Transfer,25.00\n" },
};

type Source = keyof typeof samples;
type Product = "transactions" | "investments";
type LinkSession = { token: string; product: Product; itemId?: string };
const linkSessionKey = "finances.plaidLinkSession";
type Result = { imported: number; skipped: number; hidden: number };
type PlaidWindow = Window & { Plaid?: { create: (config: {
  token: string;
  receivedRedirectUri?: string;
  onSuccess: (token: string, metadata: { institution?: { name?: string } | null }) => void;
  onExit: (error: unknown) => void;
}) => { open: () => void; destroy: () => void } } };

export default function SyncPage() {
  const { status, statusError, refresh, sync, busy } = useFinance();
  const [source, setSource] = useState<Source>("apple_card");
  const [csv, setCsv] = useState("");
  const [result, setResult] = useState<Result>();
  const [importError, setImportError] = useState<string>();
  const [importing, setImporting] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState("");
  const [product, setProduct] = useState<Product>("transactions");
  const resumed = useRef(false);

  async function changeSync(action: string, enabled?: boolean) {
    if (action === "reset_demo" && !window.confirm("Reset the sample transactions? Imported and Plaid data will stay intact.")) return;
    setWorking(true); setError(undefined); setMessage("");
    try {
      await apiRequest("sync", "POST", { action, enabled });
      setMessage(action === "reset_demo" ? "Demo transactions reset." : "Sync preference saved.");
      refresh();
    } catch (e) { setError(errorText(e)); }
    finally { setWorking(false); }
  }
  async function disconnect(itemId: string, institution: string) {
    if (!window.confirm(`Disconnect ${institution}? This removes its linked accounts and transaction history from this app. Other Plaid connections and CSV imports will stay intact.`)) return;
    setWorking(true); setError(undefined); setMessage("");
    try {
      const { plaidRemovalUnconfirmed } = await apiRequest<{ plaidRemovalUnconfirmed: boolean }>("sync", "POST", { action: "disconnect_plaid", itemId });
      setMessage(plaidRemovalUnconfirmed
        ? `${institution} disconnected from this app. Plaid revocation could not be confirmed.`
        : `${institution} disconnected.`);
      refresh();
    } catch (e) { setError(errorText(e)); }
    finally { setWorking(false); }
  }
  function openLink(session: LinkSession, receivedRedirectUri?: string) {
    const plaid = (window as PlaidWindow).Plaid;
    if (!plaid) throw new Error("Plaid Link is still loading or could not be reached. Try again.");
    const finish = () => {
      sessionStorage.removeItem(linkSessionKey);
      if (receivedRedirectUri) {
        const url = new URL(window.location.href);
        url.searchParams.delete("oauth_state_id");
        window.history.replaceState(window.history.state, "", url);
      }
      handler.destroy();
      setWorking(false);
    };
    const handler = plaid.create({
      token: session.token,
      ...(receivedRedirectUri ? { receivedRedirectUri } : {}),
      onSuccess: async (public_token, metadata) => {
        try {
          const result = await apiRequest<{ configured: boolean; message?: string }>("plaid/exchange", "POST",
            session.itemId ? { itemId: session.itemId } : { public_token, institution_name: metadata.institution?.name, product: session.product });
          if (!result.configured) throw new Error(result.message ?? "Plaid is not configured.");
          setMessage(session.itemId ? "Institution reconnected." : "Institution linked. Initial sync started.");
          await sync();
        } catch (e) { setError(errorText(e)); }
        finally { finish(); refresh(); }
      },
      onExit: err => { finish(); if (err) setError("Plaid Link did not finish. Please try again."); },
    });
    handler.open();
  }
  function resumeLink() {
    if (resumed.current || !new URLSearchParams(window.location.search).has("oauth_state_id")) return;
    resumed.current = true;
    try {
      const session = JSON.parse(sessionStorage.getItem(linkSessionKey) ?? "null") as LinkSession | null;
      if (!session?.token) throw new Error("The Plaid Link session expired. Start a new connection.");
      setWorking(true);
      openLink(session, window.location.href);
    } catch (e) { setWorking(false); setError(errorText(e)); }
  }
  async function connect(itemId?: string) {
    setWorking(true); setError(undefined); setMessage("");
    try {
      const { link_token, message } = await apiRequest<{ link_token?: string; message?: string }>("plaid/link-token", "POST", itemId ? { itemId } : { product });
      if (!link_token) throw new Error(message ?? "Could not start Plaid Link.");
      const session = { token: link_token, product, itemId };
      sessionStorage.setItem(linkSessionKey, JSON.stringify(session));
      openLink(session);
    } catch (e) { setWorking(false); setError(errorText(e)); }
  }
  async function loadFile(file?: File) {
    if (!file) return;
    setImportError(undefined); setResult(undefined);
    try {
      if (file.size > 5_000_000) throw new Error("Choose a CSV file under 5 MB.");
      setCsv(await file.text());
    } catch (e) { setImportError(errorText(e)); }
  }
  function download() {
    const href = URL.createObjectURL(new Blob([samples[source].text], { type: "text/csv" }));
    const anchor = document.createElement("a");
    anchor.href = href; anchor.download = `${source}-sample.csv`; anchor.click();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  }
  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setImporting(true); setResult(undefined); setImportError(undefined);
    try { setResult(await apiRequest<Result>("import/csv", "POST", { source, csvText: csv })); refresh(); }
    catch (e) { setImportError(errorText(e)); }
    finally { setImporting(false); }
  }

  return <>
    <PageHeading eyebrow="DATA CONNECTIONS" title="Import & Sync" description="Connect accounts, bring in CSV statements, and control how often your data updates." />
    {status?.configured && <Script src="https://cdn.plaid.com/link/v2/stable/link-initialize.js" strategy="afterInteractive" onReady={resumeLink} />}
    <div className="two-grid">
      <Panel title="Plaid Connection" subtitle="Sync eligible bank, card, and investment accounts." action={<span className="badge">{status?.configured ? "Configured" : status ? "Not configured" : "Loading"}</span>}>
        <Feedback error={error ?? statusError} />
        {message && <p className="notice success" role="status">{message}</p>}
        {!status ? !statusError && <Loading /> : <>
          {status.configured ?
            <div className="filters compact"><label><span>Account type</span><select value={product} onChange={event => setProduct(event.target.value as Product)}><option value="transactions">Banking / credit cards</option><option value="investments">Investments</option></select></label><button className="button primary" disabled={working || busy} onClick={() => void connect()}><Link2 size={16} />Connect with Plaid</button></div>
            : <div className="setup"><p>Demo data and CSV uploads work without Plaid.</p><ol><li>Create a Plaid developer account and copy <code>.env.example</code> to <code>.env.local</code>.</li><li>Set <code>PLAID_CLIENT_ID</code>, <code>PLAID_SECRET</code>, and <code>PLAID_ENV=sandbox</code> for test accounts.</li><li>For real accounts, get Plaid approval, set <code>PLAID_ENV=limited_production</code> in a separate database, and restart the server. Link each institution here.</li></ol></div>}
          {status.items.length ? <ul className="record-list plaid-items">{status.items.map(item => <li key={item.item_id}>
            <div><strong>{item.institution_name}</strong><small>{item.product === "investments" ? "Investments" : "Banking / credit cards"}</small>
              <small>{item.last_synced_at ? new Date(item.last_synced_at).toLocaleString() : "Not yet synced"}</small></div>
            <span className="badge">{item.status.replaceAll("_", " ")}</span>
            {status.configured && item.status === "reconnect_required" && <button className="button" disabled={working || busy} onClick={() => void connect(item.item_id)}>Reconnect</button>}
            <button className="button danger" aria-label={`Disconnect ${item.institution_name}`} disabled={working || busy} onClick={() => void disconnect(item.item_id, item.institution_name)}>Disconnect</button>
          </li>)}</ul> : status.configured && <Empty>No institutions connected yet.</Empty>}
          <div className="sync-settings">
            <label className="checkbox"><input type="checkbox" checked={Boolean(status.auto_sync_enabled)} disabled={working} onChange={event => void changeSync("toggle_auto_sync", event.target.checked)} />Auto Daily Sync</label>
            <div className="button-row"><button className="button primary" disabled={busy || working} onClick={() => void sync()}><RefreshCw size={15} className={busy ? "spin" : ""} />{busy ? "Syncing…" : "Sync Now"}</button><button className="button danger" disabled={working || busy} onClick={() => void changeSync("reset_demo")}>Reset Demo Data</button></div>
          </div>
        </>}
      </Panel>
      <Panel title="CSV Upload" subtitle="Import statements without linking an institution.">
        <form className="stack" onSubmit={upload}>
          <div className="filters compact"><label><span>Source</span><select value={source} onChange={event => { setSource(event.target.value as Source); setResult(undefined); }} disabled={importing}>{Object.entries(samples).map(([value, sample]) => <option value={value} key={value}>{sample.name}</option>)}</select></label><button type="button" className="button" onClick={download}><Download size={15} />Download Sample CSV</button></div>
          <label className="drop-zone" onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); void loadFile(event.dataTransfer.files[0]); }}>
            <UploadCloud size={25} /><strong>Drop a CSV here or choose a file</strong><input type="file" accept=".csv,text/csv" onChange={event => { void loadFile(event.target.files?.[0]); event.target.value = ""; }} />
          </label>
          <label><span>Or paste CSV contents</span><textarea rows={6} value={csv} spellCheck={false} placeholder="Date,Description,Type,Amount…" onChange={event => setCsv(event.target.value)} /></label>
          <Feedback error={importError} />
          {result && <p className="notice success" role="status">{result.imported} imported · {result.skipped} skipped · {result.hidden} hidden from spending</p>}
          <button className="button primary" disabled={importing || !csv.trim()}>{importing ? "Importing…" : "Import CSV"}</button>
        </form>
      </Panel>
    </div>
  </>;
}
