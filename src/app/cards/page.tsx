"use client";

import { ChevronDown, CreditCard, Plus, Trophy } from "lucide-react";
import Image from "next/image";
import { type FormEvent, useState } from "react";
import { apiRequest, count, errorText, money, useResource } from "@/components/data";
import { useFinance } from "@/components/shell";
import { Empty, Feedback, Loading, PageHeading, Panel, Stat } from "@/components/ui";
import { WhichCardSearch } from "@/components/which-card-search";
import type { CardDetails, CardTemplate } from "@/lib/card-catalog";
import type { CreditAccount } from "@/lib/cards";
import { categories, earningRate } from "@/lib/categories";
import type { CategorySpend, RankingCard, RuleOverride } from "@/lib/which-card";
import { CardWalletEditor } from "./card-editor";

type Card = Parameters<typeof earningRate>[0] & RankingCard & CardDetails & {
  catalog_slug: string | null;
  manual_points_balance: number; estimated_points: number; estimated_value: number; manual_value: number;
};
type Pick = { id: number; name: string; rate: number; returnPercent: number };
type Report = {
  cards: Card[]; recommendations: { label: string; category: string; cards: Pick[] }[];
  creditAccounts: CreditAccount[];
  ruleOverrides: RuleOverride[]; estimatedCategorySpend: Record<number, CategorySpend>; catalog: CardTemplate[];
};

const cardArtwork = new Map([
  ["amex-gold", "/cards/amex-gold.webp"],
  ["chase-sapphire-reserve", "/cards/chase-sapphire-reserve.webp"],
  ["chase-freedom-flex", "/cards/chase-freedom-flex.webp"],
  ["chase-freedom-unlimited", "/cards/chase-freedom-unlimited.webp"],
  ["capital-one-quicksilver", "/cards/capital-one-quicksilver.webp"],
  ["apple-card", "/cards/apple-card.webp"],
  ["chase-amazon-prime", "/cards/chase-amazon-prime.webp"],
]);

function EarningRates({ card }: { card: Card }) {
  const rules = card.earning_rules;
  const rates = [
    ...Object.entries(rules.categories ?? {}).map(([label, rate]) => ({ label, rate, key: `category-${label}` })),
    ...(rules.merchantRates ?? []).map(({ pattern, rate }, i) => ({ label: pattern, rate, key: `merchant-${i}` })),
    ...(card.quarterly_category
      ? [{ label: `${card.quarterly_category} (quarterly)`, rate: 5, key: "quarterly" }] : []),
    { label: "Base", rate: rules.base, key: "base" },
  ].sort((a, b) => b.rate - a.rate);
  return <div className="card-rates">
    <h3>Earning rates</h3>
    <ul>{rates.map(({ label, rate, key }) => <li className="badge" key={key}>{count(rate)}× {label}</li>)}</ul>
  </div>;
}

function accountLabel(account: CreditAccount) {
  return [account.name, ...(account.institution_name === account.name ? [] : [account.institution_name]),
    ...(account.mask ? [`•••• ${account.mask}`] : [])].join(" · ");
}

function AccountLinkForm({ label, options, onSubmit }: {
  label: string; options?: { id: number; name: string }[]; onSubmit: (value: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const action = options ? "Link" : "Unlink";
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const value = String(new FormData(form).get("target") ?? "");
    if (options && !value) return;
    setBusy(true); setError(undefined);
    try {
      await onSubmit(value);
      form.reset();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <form className="account-link-form" onSubmit={submit}>
    <div className="button-row">
      {options && <select aria-label={label} name="target" required disabled={busy} defaultValue="">
        <option value="" disabled>{label}</option>
        {options.map(option => <option value={option.id} key={option.id}>{option.name}</option>)}
      </select>}
      <button className="button" disabled={busy} aria-label={options ? undefined : label}>{busy ? `${action}ing…` : action}</button>
    </div>
    <Feedback error={error} />
  </form>;
}

type SetCardLink = (accountId: number | string, cardId: number | string | null) => Promise<void>;

function CardPanel({ card, cards, accounts, setCardLink, onSave, onEdit }: {
  card: Card; cards: Card[]; accounts: CreditAccount[]; setCardLink: SetCardLink; onSave: () => void; onEdit: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [removeError, setRemoveError] = useState<string>();
  const supportsQuarter = !card.catalog_slug || ["chase-freedom-flex", "discover-it-cash-back"].includes(card.catalog_slug);
  const remove = async () => {
    setBusy(true); setRemoveError(undefined);
    try {
      await apiRequest(`cards/${card.id}`, "DELETE");
      onSave();
    } catch (e) { setRemoveError(errorText(e)); }
    finally { setBusy(false); }
  };
  const edit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const updatedCredits = card.statement_credits.map((credit, i) => ({
      ...credit, used: Number(values.get(`credit-${i}`)),
      ...(credit.name === "Annual Travel Credit" ? { expiresOn: values.get("travel-credit-expiry") || null } : {}),
    }));
    const cpp = Number(values.get("cpp"));
    setBusy(true); setError(undefined); setSaved(false);
    try {
      await apiRequest(`cards/${card.id}`, "PATCH", {
        manual_points_balance: Number(values.get("points")), ...(cpp !== card.cpp_cents ? { cpp_cents: cpp } : {}),
        ...(supportsQuarter ? { quarterly_category: values.get("quarter") || null } : {}),
        statement_credits_json: updatedCredits,
      });
      setSaved(true); onSave();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  };
  const used = card.statement_credits.reduce((sum, credit) => sum + credit.used, 0);
  const creditCount = card.statement_credits.length;
  const perkCount = card.perks.length;
  const artwork = cardArtwork.get(card.catalog_slug ?? card.slug);
  const linked = accounts.filter(account => account.card_id === card.id);
  const available = accounts.filter(account => account.card_id !== card.id).map(account => {
    const prior = cards.find(other => other.id === account.card_id);
    return { id: account.id, name: `${accountLabel(account)}${prior ? ` — linked to ${prior.name}` : ""}` };
  });
  return <Panel title={card.name} subtitle={card.issuer + " · " + card.points_currency} action={<div className="button-row card-header-actions">
    {!artwork && <span className="card-icon" style={{ color: card.color }}><CreditCard size={23} /></span>}
    <button type="button" className="button" disabled={busy} onClick={onEdit}>Edit</button>
    <button type="button" className="button danger" disabled={busy} onClick={() => { setRemoveError(undefined); setConfirmDelete(true); }}>Remove card</button>
  </div>}>
    {confirmDelete && <div className="wallet-delete">
      <Feedback error={removeError} />
      <p>Remove {card.name} from your wallet? Your transactions will stay, but their card and reward estimates will be removed.</p>
      <div className="button-row">
        <button type="button" className="button danger" disabled={busy} onClick={remove}>{busy ? "Removing…" : "Confirm removal"}</button>
        <button type="button" className="button" disabled={busy} onClick={() => setConfirmDelete(false)}>Cancel</button>
      </div>
    </div>}
    {artwork && <Image className="card-artwork" src={artwork} width={640} height={404} alt={`${card.name} credit card`} unoptimized />}
    <div className="card-account-links">
      <h3>Linked credit accounts</h3>
      {linked.length ? <ul>{linked.map(account => <li key={account.id} className="account-link-row">
        <span>{accountLabel(account)}</span>
        <AccountLinkForm label={`Unlink ${accountLabel(account)}`} onSubmit={() => setCardLink(account.id, null)} />
      </li>)}</ul> : <p className="card-detail-note">No linked credit accounts.</p>}
      {available.length > 0 && <AccountLinkForm label="Choose a credit account" options={available} onSubmit={value => setCardLink(value, card.id)} />}
    </div>
    <div className="card-values"><span>Estimated earned <b>{count(card.estimated_points)}</b> <small>{money(card.estimated_value)}</small></span><span>Manual balance value <b>{money(card.manual_value)}</b></span></div>
    <form onSubmit={edit}>
      <Feedback error={error} />
      <div className="form-grid">
        <label><span>Manual points balance</span><input name="points" type="number" required min={0} step="any" defaultValue={card.manual_points_balance} /></label>
        <label><span>Cents per point (CPP)</span><input key={card.cpp_cents} name="cpp" type="number" required min={0} max={100} step="any" defaultValue={card.cpp_cents} /></label>
      </div>
      {supportsQuarter && <label className="form-field"><span>5× quarterly category</span><select name="quarter" defaultValue={card.quarterly_category ?? ""}><option value="">None</option>{categories.filter(x => x !== "Transfer" && x !== "Income").map(x => <option key={x}>{x}</option>)}</select></label>}
      <div className="fee-summary"><span>Annual fee <b>{money(card.annual_fee)}</b></span><span>Credits used <b>{money(used)}</b></span><span>Effective fee <b>{money(card.annual_fee - used)}</b></span></div>
      <details className="card-rewards" onInvalid={event => { event.currentTarget.open = true; }}>
        <summary>
          <span>Rewards &amp; benefits</span>
          <span className="card-rewards-count">{count(creditCount)} {creditCount === 1 ? "credit" : "credits"} · {count(perkCount)} {perkCount === 1 ? "perk" : "perks"}</span>
          <ChevronDown size={16} aria-hidden="true" />
        </summary>
        <div className="card-rewards-content">
          <EarningRates card={card} />
          {creditCount > 0 && <div>
            <h3 className="card-credits-title">Statement credits</h3>
            {card.statement_credits.map((credit, i) => <div className="credit-row" key={`${i}-${credit.name}-${credit.amount}-${credit.used}`}>
              <div>
                <div className="card-detail-title"><strong>{credit.name}</strong>{credit.cadence && <span className="badge">{credit.cadence}</span>}</div>
                {credit.notes && <p className="card-detail-note">{credit.notes}</p>}
                {credit.name === "Annual Travel Credit" && <label className="travel-credit-expiry">
                  <span>Next expiry (optional)</span><input name="travel-credit-expiry" type="date" defaultValue={credit.expiresOn} />
                </label>}
                <div className="bar-track"><b style={{ width: (credit.amount ? credit.used / credit.amount * 100 : 0) + "%", background: "#34d399" }} /></div>
              </div>
              <label><span>Used / {money(credit.amount)}</span><input aria-label={`${credit.name} amount used`} name={`credit-${i}`} type="number" min={0} max={credit.amount} step=".01" required defaultValue={credit.used} /></label>
            </div>)}
          </div>}
          <div className="card-perks">
            <h3>Perks &amp; benefits</h3>
            {perkCount ? <ul>{card.perks.map(({ name, category, detail }, i) => <li key={i}>
              <div className="card-detail-title"><strong>{name}</strong><span className="badge">{category}</span></div>
              <p className="card-detail-note">{detail}</p>
            </li>)}</ul> : <p className="card-detail-note">No perks listed.</p>}
          </div>
        </div>
      </details>
      <div className="card-actions">
        <button className="button" disabled={busy}>Save tracking</button>
        {saved && <span className="emerald" role="status">Saved</span>}
      </div>
    </form>
  </Panel>;
}

export default function CardsPage() {
  const { version, refresh } = useFinance();
  const { data, error } = useResource<Report>("cards", version);
  const [editor, setEditor] = useState<"add" | number>();
  const selected = data?.cards.find(card => card.id === editor);
  const unlinked = data?.creditAccounts.filter(account => account.card_id === null) ?? [];
  const setCardLink: SetCardLink = async (accountId, cardId) => {
    await apiRequest(`accounts/${accountId}`, "PATCH", { card_id: cardId === null ? null : String(cardId) });
    refresh();
  };
  const total = (fn: (card: Card) => number) => data?.cards.reduce((sum, card) => sum + fn(card), 0) ?? 0;
  const fees = total(card => card.annual_fee);
  const credits = total(card => card.statement_credits.reduce((sum, credit) => sum + credit.used, 0));
  const flex = data?.cards.find(card => card.quarterly_category);
  const quarter = flex?.quarterly_category;
  const recommendations = data?.recommendations.map(row => ({ label: row.label === "Other purchases" ? "Everything Else" : row.label, pick: row.cards[0] })) ?? [];
  const quarterPick = quarter ? data?.cards.map(card => {
    const rate = earningRate(card, quarter);
    return { id: card.id, name: card.name, rate, returnPercent: rate * card.cpp_cents };
  }).sort((a, b) => b.returnPercent - a.returnPercent)[0] : undefined;
  return <>
    <div className="wallet-heading">
      <PageHeading eyebrow="REWARDS PORTFOLIO" title="Cards & Rewards" description="Track the value you earn, use statement credits, and pick the right card for each purchase." />
      <button className="button primary" type="button" onClick={() => setEditor("add")} disabled={!data}><Plus size={17} aria-hidden="true" /> Add Card</button>
    </div>
    <Feedback error={error} />
    {!data ? !error && <Loading /> : <>
      {(editor === "add" || selected) && <CardWalletEditor key={editor} card={selected} catalog={data.catalog}
        added={data.cards.flatMap(card => card.catalog_slug ? [card.catalog_slug] : [])} onSave={refresh} onClose={() => setEditor(undefined)} />}
      {unlinked.length > 0 && <Panel title="Unlinked credit accounts" className="section-gap"
        subtitle={data.cards.length ? "Link these accounts to a card to estimate rewards on their transactions." : "Add a card to start tracking rewards for these accounts."}
        action={!data.cards.length && <button className="button" type="button" onClick={() => setEditor("add")}>Add Card</button>}>
        <ul>{unlinked.map(account => <li key={account.id} className="account-link-row">
          <span>{accountLabel(account)}</span>
          {data.cards.length > 0 && <AccountLinkForm label="Choose a card" options={data.cards} onSubmit={cardId => setCardLink(account.id, cardId)} />}
        </li>)}</ul>
      </Panel>}
      <WhichCardSearch cards={data.cards} overrides={data.ruleOverrides} estimatedCategorySpend={data.estimatedCategorySpend}
        artwork={cardArtwork} onSave={refresh} />
      <div className="stats-grid">
        <Stat label="TOTAL POINTS VALUE" value={money(total(card => card.manual_value))} detail="Based on manual balances · estimates shown separately" color="emerald" />
        <Stat label="ESTIMATED POINTS EARNED" value={count(total(card => card.estimated_points))} detail={`${money(total(card => card.estimated_value))} estimated across transactions`} />
        <Stat label="MANUAL POINTS BALANCES" value={count(total(card => card.manual_points_balance))} detail="Combined units across reward programs" />
        <Stat label="NET EFFECTIVE ANNUAL FEE" value={money(fees - credits)} detail={`${money(fees)} fees − ${money(credits)} credits used`} />
      </div>
      <Panel title="Which Card to Use" subtitle="Estimated return based on your current cents-per-point values." className="section-gap">
        {data.cards.length ? <div className="recommendations">
          {[...recommendations, ...(quarter ? [{ label: `Quarterly 5× · ${quarter}`, pick: quarterPick }] : [])].map(({ label, pick }) => <div className="recommendation" key={label}><span><Trophy size={13} />{label}</span><strong>{pick?.name}</strong><small>{pick && `${count(pick.rate)}× · ${count(pick.returnPercent)}% estimated return`}</small></div>)}
        </div> : <Empty>No card recommendations yet.</Empty>}
      </Panel>
      {data.cards.length
        ? <div className="two-grid cards-grid">{data.cards.map(card => <CardPanel key={card.id} card={card}
          cards={data.cards} accounts={data.creditAccounts} setCardLink={setCardLink} onSave={refresh} onEdit={() => setEditor(card.id)} />)}</div>
        : <Panel title="Your wallet"><Empty>No cards yet. Use Add Card to get started.</Empty></Panel>}
    </>}
  </>;
}
