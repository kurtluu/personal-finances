"use client";

import { UploadCloud } from "lucide-react";
import { type FormEvent, useState } from "react";
import { apiRequest, errorText, useResource } from "@/components/data";
import { Feedback, Panel } from "@/components/ui";
import { accountTypes, type SkippedRows } from "@/lib/csv-parse";
import { maxPdfSize, statementAmount, type StatementPreview } from "@/lib/pdf-parse";

type Account = { id: number; name: string; institution: string; type: string; mask: string | null };
type Result = { accountId: number; imported: number; skipped: number; hidden: number; skippedReasons: SkippedRows[] };
const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const typeLabels = { credit: "Credit", checking: "Checking", savings: "Savings", cash: "Cash" };

function SkippedLines({ groups }: { groups: SkippedRows[] }) {
  if (!groups.length) return null;
  return <div className="csv-skipped">
    <h3>Why lines were skipped</h3>
    <ul>{groups.map(group => <li key={group.reason}>
      <strong>{group.label} ({group.count})</strong>
      <ul>{group.samples.map(sample => <li key={sample.row}>Line {sample.row}: {sample.detail}</li>)}</ul>
      {group.count > group.samples.length && <small>Showing {group.samples.length} of {group.count} lines.</small>}
    </li>)}</ul>
  </div>;
}

export function PdfUpload({ version, refresh }: { version: number; refresh: () => void }) {
  const accounts = useResource<{ accounts: Account[] }>("accounts?for=import", version);
  const [file, setFile] = useState<File>();
  const [preview, setPreview] = useState<StatementPreview>();
  const [result, setResult] = useState<Result>();
  const [accountId, setAccountId] = useState("");
  const [accountName, setAccountName] = useState("");
  const [accountType, setAccountType] = useState<(typeof accountTypes)[number]>("credit");
  const [flipSign, setFlipSign] = useState(false);
  const [busy, setBusy] = useState<"preview" | "import">();
  const [error, setError] = useState<string>();

  function updateOptions(update: () => void) {
    update();
    setError(undefined);
    setResult(undefined);
  }

  async function load(next?: File) {
    if (!next || busy) return;
    setFile(next); setPreview(undefined); setResult(undefined); setError(undefined); setFlipSign(false);
    if (next.size > maxPdfSize) { setError("Choose a PDF file under 5 MB."); return; }
    setBusy("preview");
    try {
      const form = new FormData();
      form.set("action", "preview");
      form.set("file", next);
      setPreview(await apiRequest<StatementPreview>("import/pdf", "POST", form));
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(undefined); }
  }

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || !preview?.rows.length || busy) return;
    setBusy("import"); setResult(undefined); setError(undefined);
    try {
      const form = new FormData();
      form.set("action", "import");
      form.set("file", file);
      form.set("flipSign", String(flipSign));
      if (accountId) form.set("accountId", accountId);
      else { form.set("accountName", accountName); form.set("accountType", accountType); }
      const next = await apiRequest<Result>("import/pdf", "POST", form);
      setResult(next);
      setAccountId(String(next.accountId));
      refresh();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(undefined); }
  }

  return <Panel title="PDF Statement Upload" subtitle="Import a text-based bank or card statement. The PDF is processed by this app without an external service.">
    <form className="stack" onSubmit={upload}>
      <label className="drop-zone" onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); void load(event.dataTransfer.files[0]); }}>
        <UploadCloud size={25} /><strong>Drop a PDF here or choose a file</strong>
        <input type="file" accept=".pdf,application/pdf" disabled={!!busy} onChange={event => { void load(event.target.files?.[0]); event.target.value = ""; }} />
        {file && <span className="sync-file-name">{file.name}</span>}
      </label>
      {busy === "preview" && <p className="sync-help" role="status">Reading statement…</p>}
      <Feedback error={error} />
      {preview && <>
        <fieldset className="csv-fields" disabled={!!busy}>
          <legend>Account and amount settings</legend>
          <div className="csv-grid">
            <label><span>Import into</span><select value={accountId} onChange={event => updateOptions(() => setAccountId(event.target.value))}>
              <option value="">Create a new account</option>
              {!!accountId && !accounts.data?.accounts.some(account => String(account.id) === accountId) &&
                <option value={accountId}>Selected account</option>}
              {accounts.data?.accounts.map(account => <option key={account.id} value={account.id}>
                {account.name} ({account.institution || account.type}{account.mask ? ` ••${account.mask}` : ""})
              </option>)}
            </select></label>
            {!accountId && <>
              <label><span>Account name</span><input required value={accountName} onChange={event => updateOptions(() => setAccountName(event.target.value))} /></label>
              <label><span>Account type</span><select value={accountType} onChange={event => updateOptions(() => setAccountType(event.target.value as typeof accountType))}>
                {accountTypes.map(type => <option key={type} value={type}>{typeLabels[type]}</option>)}
              </select></label>
            </>}
          </div>
          <Feedback error={accounts.error && "Existing accounts could not be loaded."} />
          <label className="checkbox"><input type="checkbox" checked={flipSign} onChange={event => updateOptions(() => setFlipSign(event.target.checked))} />Flip signs (use if expenses are negative)</label>
        </fieldset>
        <div className="csv-preview">
          <h3>Preview ({preview.rows.length} transactions)</h3>
          {preview.rows.length ? <>
            {preview.rows.length > 20 && <p className="sync-help">Showing the first 20 transactions. Import includes all parsed transactions.</p>}
            <div className="table-wrap" tabIndex={0} role="region" aria-label="PDF import preview">
              <table><thead><tr><th scope="col">Date</th><th scope="col">Merchant / Description</th><th scope="col">Amount</th></tr></thead>
                <tbody>{preview.rows.slice(0, 20).map(row => {
                  const amount = statementAmount(row.amount, flipSign);
                  return <tr key={row.row}><td>{row.date}</td><td>{row.description}</td>
                    <td>{currency.format(amount)}<small>{amount > 0 ? "Expense" : "Income / refund"}</small></td></tr>;
                })}</tbody>
              </table>
            </div>
          </> : <p className="sync-help">No transaction rows could be parsed. Try a CSV if one is available.</p>}
          {preview.ignoredLines > 0 && <p className="sync-help">{preview.ignoredLines} lines not recognized as transactions were ignored (such as headings and balances).</p>}
        </div>
        {result && <>
          <p className="notice success" role="status">{result.imported} imported · {result.skipped} skipped{result.hidden > 0 && <> · {result.hidden} hidden from spending</>}</p>
          {result.hidden > 0 && <p className="sync-help">Transfers, card payments, matched returns, and transactions hidden by rules don’t count toward spending.</p>}
        </>}
        <SkippedLines groups={result?.skippedReasons ?? preview.skippedReasons} />
        <button className="button primary" disabled={!!busy || !preview.rows.length || (!accountId && !accountName.trim())}>
          {busy === "import" ? "Importing…" : "Import PDF"}
        </button>
      </>}
    </form>
  </Panel>;
}
