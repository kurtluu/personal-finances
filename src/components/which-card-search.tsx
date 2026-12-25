"use client";

import { ChevronDown, CreditCard, Search } from "lucide-react";
import Image from "next/image";
import { type FormEvent, useState } from "react";
import { apiRequest, count, errorText, money } from "@/components/data";
import { Empty, Feedback, Panel } from "@/components/ui";
import { rankCardsForCategory, resolveCategorySearch, type CategorySpend, type RankingCard, type RuleOverride, type WhichCardCategory } from "@/lib/which-card";

const quickPicks = ["Dining", "Groceries", "Gas", "Flights", "Amazon", "Everything Else"] as const;
const capLabels = { annual: "per year", quarterly: "per quarter", monthly: "per month" };
type Result = ReturnType<typeof rankCardsForCategory>[number];

function RuleEditor({ category, result, onSave }: { category: WhichCardCategory; result: Result; onSave: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const key = { card_id: result.cardId, category };

  const change = async (update: () => Promise<void>) => {
    setBusy(true); setError(undefined); setSaved(false);
    try { await update(); setSaved(true); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); onSave(); }
  };
  const patch = (fields: Partial<Pick<RuleOverride, "rate" | "cap_amount" | "cap_period" | "is_activated" | "is_capped">>) =>
    apiRequest("cards/overrides", "PATCH", { ...key, ...fields });
  const edit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const inputs = new FormData(event.currentTarget);
    const rate = Number(inputs.get("rate"));
    const cap = Number(inputs.get("cap")) || null;
    const capChanged = cap !== result.rule.capAmount;
    const cpp = Number(inputs.get("cpp"));
    void change(async () => {
      if (rate !== result.rule.rate || capChanged) {
        await patch({
          ...(rate !== result.rule.rate && { rate }),
          ...(capChanged && { cap_amount: cap }),
          ...(capChanged && cap !== null && { cap_period: result.capEditPeriod }),
          ...(capChanged && (cap === null || result.rule.capAmount === null) && { is_capped: 0 }),
        });
      }
      if (cpp !== result.cppCents) await apiRequest(`cards/${result.cardId}`, "PATCH", { cpp_cents: cpp });
    });
  };

  return <div className="which-card-editor">
    <h4>Edit reward assumptions</h4>
    <Feedback error={error} />
    <form onSubmit={edit}>
      <fieldset disabled={busy}>
        <div className="form-grid which-card-fields" key={`${result.rule.rate}:${result.rule.capAmount}:${result.cppCents}`}>
          <label><span>Earn rate (×)</span><input name="rate" type="number" inputMode="decimal" min={0} max={100} step="any" required defaultValue={result.rule.rate} /></label>
          <label><span>Cap ($, {capLabels[result.capEditPeriod]})</span><input name="cap" type="number" inputMode="decimal" min={0} step=".01" defaultValue={result.rule.capAmount ?? ""} /></label>
          <label><span>Cents per point (CPP)</span><input name="cpp" type="number" inputMode="decimal" min={0} max={100} step="any" required defaultValue={result.cppCents} /></label>
        </div>
        <div className="which-card-edit-actions">
          <button className="button">{busy ? "Saving…" : "Save changes"}</button>
          {result.isOverridden && <button className="button which-card-secondary" type="button" onClick={() => void change(async () => {
            await apiRequest("cards/overrides", "DELETE", key);
          })}>Reset to seed</button>}
        </div>
      </fieldset>
    </form>
    <div className="which-card-toggles">
      {result.rule.activationRequired && <label className="form-field"><span>Bonus activation</span>
        <select disabled={busy} value={result.isActivated === null ? "" : Number(result.isActivated)} onChange={event => {
          const value = event.currentTarget.value;
          void change(async () => { await patch({ is_activated: value === "" ? null : value === "1" ? 1 : 0 }); });
        }}>
          <option value="">Not recorded</option><option value="1">Activated</option><option value="0">Not activated</option>
        </select>
      </label>}
      {result.rule.capAmount !== null && <label className="checkbox"><input type="checkbox" checked={result.isCapped} disabled={busy}
        onChange={event => {
          const checked = event.currentTarget.checked;
          void change(async () => { await patch({ is_capped: checked ? 1 : 0 }); });
        }} /> Mark as capped</label>}
    </div>
    {saved && !busy && <p className="emerald" role="status">Saved</p>}
  </div>;
}

function CardResult({ result, category, artwork, onSave }: { result: Result; category: WhichCardCategory; artwork?: string; onSave: () => void }) {
  const { rule } = result;
  const activation = !rule.activationRequired ? "Not required" : result.isActivated === null ? "Required · not recorded" : result.isActivated ? "Activated" : "Not activated";
  return <li value={result.rank}><details className="which-card-result">
    <summary>
      <span className="which-card-rank" aria-label={`Rank ${result.rank}`}>{result.rank}</span>
      {artwork ? <Image src={artwork} width={48} height={30} alt="" unoptimized /> : <CreditCard size={26} aria-hidden="true" />}
      <span className="which-card-result-title"><strong>{result.name}</strong><small>{result.why}</small></span>
      <span className="which-card-percent">{count(result.effectivePercent)}%</span>
      <ChevronDown className="which-card-chevron" size={16} aria-hidden="true" />
    </summary>
    <div className="which-card-detail">
      <div className="which-card-badges">
        {result.isOverridden && <span className="badge">Override</span>}
        {result.stale && <span className="badge which-card-warning">Stale rule</span>}
        {rule.rotatingQuarterly && <span className="badge which-card-warning">Check current quarter</span>}
      </div>
      <dl>
        <div><dt>Earn rate</dt><dd>{count(result.earnRate)}× active · {count(rule.rate)}× headline</dd></div>
        <div><dt>CPP math</dt><dd>{result.why}{result.cppIsDefault && <span className="badge">Default CPP</span>}</dd></div>
        <div><dt>Cap and fallback</dt><dd>{rule.capAmount === null ? "No cap listed" : `${money(rule.capAmount)} ${capLabels[rule.capPeriod ?? "annual"]}`} · {count(result.fallbackRate)}× fallback
          {rule.capAmount !== null && <small>{result.estimatedCapUsage === null ? "No estimated spending available" : `${money(result.estimatedCapUsage)} spent (estimate)`}</small>}
        </dd></div>
        <div><dt>Activation</dt><dd>{activation}</dd></div>
      </dl>
      {result.expiringCreditTieBreakNote && <p className="which-card-tiebreak">{result.expiringCreditTieBreakNote}</p>}
      {!!result.warnings.length && <ul className="which-card-warnings">{result.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}
      {rule.exclusions && <p className="which-card-exclusions">{rule.exclusions}</p>}
      {rule.sourceUrl && <p className="which-card-source"><a href={rule.sourceUrl} target="_blank" rel="noreferrer">Issuer terms</a> · Verified <time dateTime={rule.lastVerified}>{rule.lastVerified}</time></p>}
      <RuleEditor category={category} result={result} onSave={onSave} />
    </div>
  </details></li>;
}

export function WhichCardSearch({ cards, overrides, estimatedCategorySpend, artwork, onSave }: {
  cards: RankingCard[]; overrides: RuleOverride[]; estimatedCategorySpend: Record<number, CategorySpend>;
  artwork: ReadonlyMap<string, string>; onSave: () => void;
}) {
  const [query, setQuery] = useState("");
  const search = resolveCategorySearch(query);
  const category = search.kind === "ambiguous" ? undefined : search.category;
  const ranked = category ? rankCardsForCategory(category, cards, { overrides, estimatedCategorySpend }) : [];
  const results = ranked.slice(0, 3);
  const otherOverrides = ranked.slice(3).filter(result => result.isOverridden);
  const renderResult = (result: Result, selectedCategory: WhichCardCategory) =>
    <CardResult key={`${selectedCategory}:${result.cardId}`} result={result}
      category={selectedCategory} artwork={artwork.get(result.slug)} onSave={onSave} />;
  const chips = (options: readonly WhichCardCategory[]) => <div className="which-card-chips">
    {options.map(option => <button key={option} type="button" aria-pressed={option === category && search.kind === "match"}
      onClick={() => setQuery(option)}>{option}</button>)}
  </div>;
  return <Panel title="Which card should I use?" subtitle="Find your top three cards by estimated return for a purchase category." className="section-gap which-card">
    <label className="which-card-search-label">
      <span>Search categories</span>
      <span className="input-icon"><Search size={17} aria-hidden="true" /><input type="search" value={query}
        onChange={event => setQuery(event.currentTarget.value)} placeholder="Try food, gas, or Amazon" maxLength={80} /></span>
    </label>
    {search.kind === "ambiguous" ? <>
      <p className="which-card-hint" role="status">Which kind of food purchase?</p>
      {chips(search.chips)}
    </> : <>
      {search.kind === "fallback" ? <>
        <p className="which-card-hint" role="status">No category match. Showing Everything Else as a fallback. Try:</p>
        {chips(search.suggestions)}
      </> : chips(quickPicks)}
      <h3 className="which-card-results-heading" aria-live="polite">{category} · Top cards</h3>
      {results.length && category ? <ol className="which-card-results">
        {results.map(result => renderResult(result, category))}
      </ol> : <Empty>No cards available yet.</Empty>}
      {category && otherOverrides.length > 0 && <>
        <h3 className="which-card-results-heading">Overridden cards outside the top three</h3>
        <ol className="which-card-results">{otherOverrides.map(result => renderResult(result, category))}</ol>
      </>}
    </>}
  </Panel>;
}
