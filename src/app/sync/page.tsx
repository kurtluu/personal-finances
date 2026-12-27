"use client";

import { ChevronDown, Download, Link2, RefreshCw, UploadCloud } from "lucide-react";
import Script from "next/script";
import { type FormEvent, useMemo, useRef, useState } from "react";
import { apiRequest, errorText } from "@/components/data";
import { PdfUpload } from "@/components/pdf-upload";
import { useFinance } from "@/components/shell";
import { Empty, Feedback, Loading, PageHeading, Panel } from "@/components/ui";
import { accountTypes, detectCsvMapping, maxCsvSize, parseCsv, previewCsv, readCsvMapping, skipLabels,
  type CsvMapping, type MappingColumn, type SkippedRows } from "@/lib/csv-parse";

const samples = {
  apple_card: { name: "Apple Card", text: "Transaction Date,Description,Merchant,Category,Type,Amount (USD)\n12/06/2026,Apple Store purchase,Apple Store,Shopping,Purchase,36.25\n12/08/2026,Payment received,Apple,Payment,Payment,-50.00\n" },
  venmo: { name: "Venmo", text: "ID,Datetime,Type,Status,Note,From,To,Amount (total)\nexample-01,2026-12-06T13:00:00,Payment,Complete,Pizza,Account Holder,Friend,-$18.50\nexample-02,2026-12-08T09:00:00,Standard Transfer,Complete,Bank transfer,Account Holder,Bank,-$20.00\n" },
  apple_cash: { name: "Apple Cash", text: "Date,Description,Type,Amount\n2026-12-06,Coffee,Payment,-6.75\n2026-12-08,Add Cash,Transfer,25.00\n" },
  custom: { name: "Any Bank / Card (Custom CSV)", text: "Date,Description,Debit,Credit,Category\n2026-12-06,Coffee shop,6.75,,Dining\n2026-12-08,Payroll,,1250.00,Income\n2026-12-09,Monthly fee,0.00,,Fees\n" },
};

type Source = keyof typeof samples;
type Product = "transactions" | "investments";
type LinkSession = { token: string; product: Product; itemId?: string };
const linkSessionKey = "finances.plaidLinkSession";
type Result = { imported: number; skipped: number; hidden: number; skippedReasons: SkippedRows[] };
const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const accountTypeLabels = { credit: "Credit", checking: "Checking", savings: "Savings", cash: "Cash" };
type PlaidWindow = Window & { Plaid?: { create: (config: {
  token: string;
  receivedRedirectUri?: string;
  onSuccess: (token: string, metadata: { institution?: { name?: string } | null }) => void;
  onExit: (error: unknown) => void;
}) => { open: () => void; destroy: () => void } } };

export default function SyncPage() {
  const { status, statusError, version, refresh, sync, busy } = useFinance();
  const [source, setSource] = useState<Source>("apple_card");
  const [csv, setCsv] = useState("");
  const [fileName, setFileName] = useState("");
  const [accountName, setAccountName] = useState("");
  const [accountType, setAccountType] = useState<(typeof accountTypes)[number]>("credit");
  const [mappingOverride, setMappingOverride] = useState<CsvMapping>();
  const fileRead = useRef(0);
  const [result, setResult] = useState<Result>();
  const [importError, setImportError] = useState<string>();
  const [importing, setImporting] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState("");
  const [sampleFeedback, setSampleFeedback] = useState<{ error?: string; message?: string }>({});
  const [product, setProduct] = useState<Product>("transactions");
  const [expanded, setExpanded] = useState<boolean>();
  const [editing, setEditing] = useState(false);
  const resumed = useRef(false);
  const plaidOpen = expanded ?? Boolean(status?.configured || status?.items.length);
  const custom = source === "custom";
  const csvData = useMemo(() => {
    if (!custom || !csv.trim()) return {};
    try {
      if (csv.length > maxCsvSize) throw new Error("CSV exceeds the 5 MB limit.");
      const rows = parseCsv(csv);
      if (!rows.length) throw new Error("Select a CSV with a header row.");
      return { rows, headers: rows[0].values, detected: detectCsvMapping(rows[0].values) };
    } catch (error) { return { error: errorText(error) }; }
  }, [csv, custom]);
  const mapping = mappingOverride ?? csvData.detected;
  const preview = useMemo(() => {
    if (!csvData.rows || !mapping) return {};
    try {
      const validMapping = readCsvMapping(mapping, csvData.headers);
      return { rows: previewCsv(csvData.rows, validMapping) };
    } catch (error) { return { error: errorText(error) }; }
  }, [csvData, mapping]);
  const defaultAccountName = fileName.replace(/\.csv$/i, "").trim() || "Custom CSV";

  async function changeSync(body: Record<string, unknown>, success: string, onSuccess?: () => void) {
    setWorking(true); setError(undefined); setMessage("");
    try {
      await apiRequest("sync", "POST", body);
      onSuccess?.();
      setMessage(success);
      refresh();
    } catch (e) { setError(errorText(e)); }
    finally { setWorking(false); }
  }
  async function resetSamples() {
    if (!window.confirm("Reset the sample transactions? Imported and Plaid data will stay intact.")) return;
    setWorking(true); setSampleFeedback({});
    try {
      await apiRequest("sync", "POST", { action: "reset_demo" });
      setSampleFeedback({ message: "Sample transactions reset." });
      refresh();
    } catch (e) { setSampleFeedback({ error: errorText(e) }); }
    finally { setWorking(false); }
  }
  function saveConfig(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void changeSync({ action: "save_plaid_config", clientId: fields.get("clientId"), secret: fields.get("secret"), env: fields.get("env") },
      "Plaid settings saved.", () => { form.reset(); setEditing(false); });
  }
  function removeConfig() {
    if (!window.confirm("Remove the saved Plaid credentials? Syncing will pause, but your linked accounts and imported transactions will stay here.")) return;
    setExpanded(true);
    void changeSync({ action: "clear_plaid_config" }, "Saved Plaid credentials removed.", () => setEditing(false));
  }
  async function disconnect(itemId: string, institution: string) {
    if (!window.confirm(`Disconnect ${institution}? This removes its linked accounts and transaction history from this app. Other Plaid connections and statement imports into other accounts will stay intact.`)) return;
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
    if (!file || importing) return;
    const read = ++fileRead.current;
    changeCsv("");
    try {
      if (file.size > maxCsvSize) throw new Error("Choose a CSV file under 5 MB.");
      const text = await file.text();
      if (read === fileRead.current) changeCsv(text, file.name);
    } catch (e) { if (read === fileRead.current) setImportError(errorText(e)); }
  }
  function changeCsv(text: string, name = "") {
    setCsv(text); setFileName(name); setMappingOverride(undefined);
    setImportError(undefined); setResult(undefined);
  }
  function updateMapping(next: CsvMapping) {
    setMappingOverride(next); setResult(undefined); setImportError(undefined);
  }
  function columnSelect(key: MappingColumn, label: string, optional = false) {
    if (!mapping || !csvData.headers) return null;
    return <label><span>{label}</span>
      <select value={mapping[key] ?? ""} onChange={event => updateMapping({ ...mapping, [key]: event.target.value === "" ? undefined : Number(event.target.value) })}>
        <option value="">{optional ? "None" : "Choose a column"}</option>
        {csvData.headers.map((header, index) => <option value={index} key={index}>{header || `Column ${index + 1}`}</option>)}
      </select>
    </label>;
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
    try {
      const options = custom ? { mapping, accountName: accountName.trim() || defaultAccountName, accountType } : {};
      setResult(await apiRequest<Result>("import/csv", "POST", { source, csvText: csv, ...options }));
      refresh();
    }
    catch (e) { setImportError(errorText(e)); }
    finally { setImporting(false); }
  }

  return <>
    <PageHeading eyebrow="DATA CONNECTIONS" title="Import & Sync" description="Upload a statement to get started. You don’t need to connect an account." />
    {status?.configured && <Script src="https://cdn.plaid.com/link/v2/stable/link-initialize.js" strategy="afterInteractive" onReady={resumeLink} />}
    <div className="sync-page">
      <Panel title="CSV Upload" subtitle="The quickest way to import transactions. No setup required.">
        <ol className="sync-steps">
          <li>Download a statement as a CSV file from your bank, card, or payment app.</li>
          <li>Choose where the statement came from, then select or drop in the file.</li>
          <li>For a custom CSV, check the column mapping and preview, then choose <strong>Import CSV</strong>.</li>
        </ol>
        <form className="stack" onSubmit={upload}>
          <div className="filters compact"><label><span>Statement from</span><select value={source} onChange={event => { setSource(event.target.value as Source); setResult(undefined); setImportError(undefined); }} disabled={importing}>{Object.entries(samples).map(([value, sample]) => <option value={value} key={value}>{sample.name}</option>)}</select></label><button type="button" className="button" onClick={download}><Download size={15} />Download Sample CSV</button></div>
          <label className="drop-zone" onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); void loadFile(event.dataTransfer.files[0]); }}>
            <UploadCloud size={25} /><strong>Drop a CSV here or choose a file</strong><input type="file" accept=".csv,text/csv" disabled={importing} onChange={event => { void loadFile(event.target.files?.[0]); event.target.value = ""; }} />
            {fileName && <span className="sync-file-name">{fileName}</span>}
          </label>
          <details className="csv-paste">
            <summary>Paste CSV text instead</summary>
            <textarea aria-label="CSV text" rows={6} value={csv} spellCheck={false} disabled={importing} placeholder="Date,Description,Type,Amount…" onChange={event => { fileRead.current++; changeCsv(event.target.value); }} />
          </details>
          {custom && mapping && <>
            <fieldset className="csv-fields" disabled={importing}>
              <legend>Account and column mapping</legend>
              <div className="csv-grid">
                <label><span>Account name</span><input value={accountName} placeholder={defaultAccountName} onChange={event => { setAccountName(event.target.value); setResult(undefined); }} /></label>
                <label><span>Account type</span><select value={accountType} onChange={event => { setAccountType(event.target.value as typeof accountType); setResult(undefined); }}>
                  {accountTypes.map(type => <option value={type} key={type}>{accountTypeLabels[type]}</option>)}
                </select></label>
                {columnSelect("date", "Date")}
                {columnSelect("merchant", "Merchant / Description")}
                <label><span>Amount mode</span><select value={mapping.amountMode} onChange={event => updateMapping({ ...mapping, amountMode: event.target.value as CsvMapping["amountMode"] })}>
                  <option value="single">Single Amount</option><option value="split">Debit / Credit</option>
                </select></label>
                {mapping.amountMode === "single" ? columnSelect("amount", "Amount") : <>{columnSelect("debit", "Debit")}{columnSelect("credit", "Credit")}</>}
                {columnSelect("category", "Category (optional)", true)}
                {columnSelect("status", "Status (optional)", true)}
                {columnSelect("id", "Transaction ID (optional)", true)}
              </div>
              <label className="checkbox"><input type="checkbox" checked={mapping.flipSign} onChange={event => updateMapping({ ...mapping, flipSign: event.target.checked })} />Flip signs (use if expenses are negative)</label>
            </fieldset>
            {preview.rows && <div className="csv-preview">
              <h3>Preview (first 5 rows)</h3>
              {preview.rows.length ? <div className="table-wrap" tabIndex={0} role="region" aria-label="CSV import preview">
                <table><thead><tr><th scope="col">Date</th><th scope="col">Merchant</th><th scope="col">Amount</th><th scope="col">Category</th><th scope="col">Status</th></tr></thead>
                  <tbody>{preview.rows.map(row => <tr key={row.row}>
                    <td>{row.date ?? "—"}</td><td>{row.merchant || accountName.trim() || defaultAccountName}</td>
                    <td>{Number.isFinite(row.amount) ? <>{currency.format(Math.abs(row.amount))}{row.amount !== 0 && <small>{row.amount > 0 ? "Expense" : "Income / refund"}</small>}</> : "—"}</td>
                    <td>{row.category || "Auto"}</td>
                    <td>{row.issue ? <>{skipLabels[row.issue.reason]}<small>{row.issue.detail}</small></> : row.status || "Ready"}</td>
                  </tr>)}</tbody>
                </table>
              </div> : <p className="sync-help">No transaction rows found below the header.</p>}
            </div>}
          </>}
          <Feedback error={importError ?? csvData.error ?? preview.error} />
          {result && <>
            <p className="notice success" role="status">{result.imported} imported · {result.skipped} skipped{result.hidden > 0 && <> · {result.hidden} hidden from spending</>}</p>
            {result.hidden > 0 && <p className="sync-help">Transfers, card payments, matched returns, and transactions hidden by rules don’t count toward spending.</p>}
            {result.skipped > 0 && <div className="csv-skipped">
              <h3>Why rows were skipped</h3>
              <ul>{result.skippedReasons.map(group => <li key={group.reason}>
                <strong>{group.label} ({group.count})</strong>
                <ul>{group.samples.map(sample => <li key={sample.row}>Row {sample.row}: {sample.detail}</li>)}</ul>
                {group.count > group.samples.length && <small>Showing {group.samples.length} of {group.count} rows.</small>}
              </li>)}</ul>
            </div>}
          </>}
          <button className="button primary" disabled={importing || !csv.trim() || (custom && (!preview.rows || !preview.rows.length))}>{importing ? "Importing…" : "Import CSV"}</button>
        </form>
      </Panel>
      <PdfUpload version={version} refresh={refresh} />
      <details className="panel plaid-panel" open={plaidOpen}>
        <summary onClick={event => { event.preventDefault(); setExpanded(!plaidOpen); }}>
          <span><strong>Automatic Bank Sync (Optional / Advanced)</strong><small>Let Plaid bring in new transactions from eligible accounts.</small></span>
          <ChevronDown size={19} aria-hidden="true" />
        </summary>
        <div className="plaid-content">
          <Feedback error={error ?? statusError} />
          {message && <p className="notice success" role="status">{message}</p>}
          {!status ? !statusError && <Loading /> : <>
            {(!status.configured || editing) && <form className="stack plaid-form" onSubmit={saveConfig} autoComplete="off">
              <ol className="sync-steps">
                <li>Sign in to the <a href="https://dashboard.plaid.com/" target="_blank" rel="noreferrer">Plaid Dashboard</a> or create a free developer account.</li>
                <li>Copy your Client ID and the Secret for the mode you want to use. Plaid must approve access before you can use real accounts.</li>
                <li>Save your settings here, then choose <strong>Connect with Plaid</strong>. This app saves your credentials locally.</li>
              </ol>
              <label><span>Client ID</span><input name="clientId" defaultValue={status.plaid_client_id ?? ""} required /></label>
              <label><span>Secret</span><input type="password" name="secret" autoComplete="new-password" required={!editing} aria-describedby={editing ? "plaid-secret-hint" : undefined} />
                {editing && <small id="plaid-secret-hint">Leave blank to keep your saved secret.</small>}
              </label>
              <fieldset>
                <legend>Account mode</legend>
                <label className="checkbox"><input type="radio" name="env" value="sandbox" defaultChecked={status.plaid_env === "sandbox"} />Test Mode (sample accounts)</label>
                <label className="checkbox"><input type="radio" name="env" value="limited_production" defaultChecked={status.plaid_env === "limited_production"} />Real Accounts</label>
              </fieldset>
              <div className="button-row">
                <button className="button primary" disabled={working || busy}>Save Plaid Settings</button>
                {editing && <button type="button" className="button" disabled={working} onClick={() => setEditing(false)}>Cancel</button>}
              </div>
            </form>}
            {status.configured && !editing && <>
              <p className="sync-help">Account mode: {status.plaid_env === "sandbox" ? "Test Mode (sample accounts)" : "Real Accounts"}</p>
              <div className="filters compact"><label><span>Account type</span><select value={product} onChange={event => setProduct(event.target.value as Product)}><option value="transactions">Banking / credit cards</option><option value="investments">Investments</option></select></label><button className="button primary" disabled={working || busy} onClick={() => void connect()}><Link2 size={16} />Connect with Plaid</button></div>
              {status.config_source === "local" && <div className="button-row"><button className="button" disabled={working || busy} onClick={() => { setError(undefined); setMessage(""); setEditing(true); }}>Edit credentials</button><button className="button danger" disabled={working || busy} onClick={removeConfig}>Remove credentials</button></div>}
            </>}
            {status.items.length ? <ul className="record-list plaid-items">{status.items.map(item => <li key={item.item_id}>
              <div><strong>{item.institution_name}</strong><small>{item.product === "investments" ? "Investments" : "Banking / credit cards"}</small>
                <small>{item.last_synced_at ? new Date(item.last_synced_at).toLocaleString() : "Not yet synced"}</small></div>
              <span className="badge">{item.status.replaceAll("_", " ")}</span>
              {status.configured && item.status === "reconnect_required" && <button className="button" disabled={working || busy} onClick={() => void connect(item.item_id)}>Reconnect</button>}
              <button className="button danger" aria-label={`Disconnect ${item.institution_name}`} disabled={working || busy} onClick={() => void disconnect(item.item_id, item.institution_name)}>Disconnect</button>
            </li>)}</ul> : status.configured && <Empty>No institutions connected yet.</Empty>}
            {status.configured && status.items.length > 0 && <div className="sync-settings">
              <label className="checkbox"><input type="checkbox" checked={Boolean(status.auto_sync_enabled)} disabled={working || busy} onChange={event => void changeSync({ action: "toggle_auto_sync", enabled: event.target.checked }, "Sync preference saved.")} />Automatically sync each day</label>
              <div className="button-row"><button className="button primary" disabled={busy || working} onClick={() => void sync()}><RefreshCw size={15} className={busy ? "spin" : ""} />{busy ? "Syncing…" : "Sync Now"}</button></div>
            </div>}
          </>}
        </div>
      </details>
      {status?.demo && <Panel title="Sample Data" subtitle="Start over with the example transactions." className="sync-samples">
        <Feedback error={sampleFeedback.error} />
        {sampleFeedback.message && <p className="notice success" role="status">{sampleFeedback.message}</p>}
        <button className="button" disabled={working || busy} onClick={() => void resetSamples()}>Reset Demo Data</button>
      </Panel>}
    </div>
  </>;
}
