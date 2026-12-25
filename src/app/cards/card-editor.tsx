"use client";

import { Plus, X } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { apiRequest, count, errorText, money } from "@/components/data";
import { Empty, Feedback, Panel } from "@/components/ui";
import type { CardDetails, CardTemplate } from "@/lib/card-catalog";
import type { RateRules } from "@/lib/categories";

const defaultRewards = ["Dining", "Groceries", "Travel", "Gas", "Transit", "Shopping", "Streaming"] as const;
type RewardCategory = keyof NonNullable<RateRules["categories"]>;
type EditableCard = CardDetails & { id: number };

function CardForm({ card, onSave, onClose }: { card?: EditableCard; onSave: () => void; onClose: () => void }) {
  const nextCreditId = useRef(card?.statement_credits.length ?? 0);
  const [credits, setCredits] = useState(() => card?.statement_credits.map((credit, id) => ({ id, credit })) ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const rateCategories = [...new Set<RewardCategory>([
    ...defaultRewards, ...Object.keys(card?.earning_rules.categories ?? {}) as RewardCategory[],
  ])];
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const value = (key: string) => String(form.get(key) ?? "");
    const categories = Object.fromEntries(rateCategories.flatMap(category => {
      const rate = value(`rate-${category}`);
      return rate === "" ? [] : [[category, Number(rate)]];
    }));
    const payload = {
      name: value("name"), issuer: value("issuer"), annual_fee: Number(value("annual_fee")),
      points_currency: value("points_currency"), ...(card?.cpp_cents === Number(value("cpp")) ? {} : { cpp_cents: Number(value("cpp")) }),
      color: value("color"),
      earning_rules: { base: Number(value("base")), ...(Object.keys(categories).length ? { categories } : {}),
        ...(card?.earning_rules.merchantRates ? { merchantRates: card.earning_rules.merchantRates } : {}) },
      statement_credits: credits.map(({ id, credit }) => {
        const amount = Number(value(`credit-amount-${id}`));
        return { ...credit, name: value(`credit-name-${id}`), amount, used: Math.min(credit.used, amount) };
      }),
    };
    setBusy(true); setError(undefined);
    try {
      await apiRequest(card ? `cards/${card.id}` : "cards", card ? "PATCH" : "POST", payload);
      onSave();
      onClose();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <form className="wallet-form" onSubmit={submit}>
    <Feedback error={error} />
    <fieldset disabled={busy}>
      <legend>Card details</legend>
      <div className="form-grid">
        <label><span>Card name</span><input name="name" required maxLength={120} defaultValue={card?.name} /></label>
        <label><span>Issuer</span><input name="issuer" required maxLength={120} defaultValue={card?.issuer} /></label>
        <label><span>Annual fee ($)</span><input name="annual_fee" type="number" min={0} max={100000} step=".01" required defaultValue={card?.annual_fee ?? 0} /></label>
        <label><span>Rewards currency</span><input name="points_currency" required maxLength={80} defaultValue={card?.points_currency ?? "Cash Back"} /></label>
        <label><span>Cents per point</span><input name="cpp" type="number" min={0} max={100} step="any" required defaultValue={card?.cpp_cents ?? 1} /></label>
        <label><span>Card color</span><input name="color" type="color" defaultValue={card?.color ?? "#78a7c8"} /></label>
      </div>
    </fieldset>
    <fieldset disabled={busy}>
      <legend>Earning rates</legend>
      <p className="card-detail-note">Enter rewards per dollar. Leave a category blank to use the base rate.</p>
      <div className="form-grid">
        <label><span>Everything Else (base rate)</span><input name="base" type="number" min={0} max={100} step="any" required defaultValue={card?.earning_rules.base ?? 1} /></label>
        {rateCategories.map(category => <label key={category}><span>{category}</span><input name={`rate-${category}`} type="number" min={0} max={100} step="any"
          placeholder="Base rate" defaultValue={card?.earning_rules.categories?.[category]} /></label>)}
      </div>
    </fieldset>
    <fieldset disabled={busy}>
      <legend>Statement credits <span className="card-detail-note">(optional)</span></legend>
      {credits.map(({ id, credit }) => <div className="wallet-credit" key={id}>
        <div className="form-grid">
          <label><span>Credit name</span><input name={`credit-name-${id}`} required maxLength={120} defaultValue={credit.name} /></label>
          <label><span>Amount ($)</span><input name={`credit-amount-${id}`} type="number" min={0} max={100000} step=".01" required defaultValue={credit.amount} /></label>
        </div>
        <button className="button danger" type="button" aria-label={`Remove credit ${credit.name || "row"}`}
          onClick={() => setCredits(current => current.filter(row => row.id !== id))}><X size={15} aria-hidden="true" /></button>
      </div>)}
      <button className="button" type="button" disabled={credits.length >= 50} onClick={() => {
        const id = nextCreditId.current++;
        setCredits(current => [...current, { id, credit: { name: "", amount: 0, used: 0 } }]);
      }}><Plus size={15} aria-hidden="true" /> Add credit</button>
    </fieldset>
    <div className="button-row">
      <button className="button primary" disabled={busy}>{busy ? "Saving…" : card ? "Save card" : "Add custom card"}</button>
      <button className="button" type="button" disabled={busy} onClick={onClose}>Cancel</button>
    </div>
  </form>;
}

function PopularCards({ catalog, added, onSave }: { catalog: CardTemplate[]; added: string[]; onSave: () => void }) {
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState<string>();
  const [recent, setRecent] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  const cards = catalog.filter(card => `${card.name} ${card.issuer}`.toLowerCase().includes(query.trim().toLowerCase()));
  async function add(slug: string) {
    setPending(slug); setError(undefined);
    try {
      await apiRequest("cards", "POST", { catalog_slug: slug });
      setRecent(current => [...current, slug]);
      onSave();
    } catch (e) { setError(errorText(e)); }
    finally { setPending(undefined); }
  }
  return <>
    <label className="wallet-search"><span>Search popular cards</span><input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search by card or issuer" /></label>
    <Feedback error={error} />
    {cards.length ? <ul className="wallet-catalog">{cards.map(card => {
      const inWallet = added.includes(card.slug) || recent.includes(card.slug);
      const bonuses = [
        ...Object.entries(card.earning_rules.categories ?? {}).map(([label, rate]) => ({ label, rate })),
        ...(card.earning_rules.merchantRates ?? []).map(({ pattern, rate }) => ({ label: pattern, rate })),
      ].sort((a, b) => b.rate - a.rate).slice(0, 3);
      return <li key={card.slug}>
        <div>
          <strong>{card.name}</strong>
          <p className="card-detail-note">{card.issuer} · {card.annual_fee ? `${money(card.annual_fee)} annual fee` : "No annual fee"}</p>
          <ul className="wallet-bonuses">
            {(bonuses.length ? bonuses : [{ label: "Everything Else", rate: card.earning_rules.base }]).map(({ label, rate }) =>
              <li key={label}><span className="badge">{count(rate)}× {label}</span></li>)}
          </ul>
        </div>
        <button className="button" type="button" disabled={inWallet || !!pending} aria-label={inWallet ? `${card.name} added` : `Add ${card.name}`}
          onClick={() => add(card.slug)}>{inWallet ? "Added" : pending === card.slug ? "Adding…" : "Add"}</button>
      </li>;
    })}</ul> : <Empty>No cards match your search.</Empty>}
  </>;
}

export function CardWalletEditor({ card, catalog, added, onSave, onClose }: {
  card?: EditableCard; catalog: CardTemplate[]; added: string[]; onSave: () => void; onClose: () => void;
}) {
  const [tab, setTab] = useState<"popular" | "custom">("popular");
  const editor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    editor.current?.focus();
    editor.current?.scrollIntoView({ block: "nearest" });
  }, []);
  return <div ref={editor} tabIndex={-1}>
    <Panel className="section-gap wallet-editor" title={card ? `Edit ${card.name}` : "Add a card"}
      action={<button type="button" className="button" onClick={onClose}><X size={15} aria-hidden="true" /> Close</button>}>
      {card ? <CardForm card={card} onSave={onSave} onClose={onClose} /> : <>
        <div className="segments wallet-tabs" aria-label="Card type" role="group">
          <button type="button" aria-pressed={tab === "popular"} onClick={() => setTab("popular")}>Popular Cards</button>
          <button type="button" aria-pressed={tab === "custom"} onClick={() => setTab("custom")}>Custom Card</button>
        </div>
        {tab === "popular" ? <PopularCards catalog={catalog} added={added} onSave={onSave} />
          : <CardForm onSave={onSave} onClose={onClose} />}
      </>}
    </Panel>
  </div>;
}
