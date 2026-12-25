export const whichCardCategories = [
  "Dining", "Groceries", "Delivery", "Flights", "Hotels", "Travel (other)", "Gas",
  "Transit/Rideshare", "Drugstore", "Streaming/Subscriptions", "Online Shopping",
  "Amazon", "Apple Pay", "Everything Else",
] as const;
export type WhichCardCategory = typeof whichCardCategories[number];
export const capPeriods = ["annual", "quarterly", "monthly"] as const;
export type CapPeriod = typeof capPeriods[number];

const foodCategories = ["Dining", "Groceries", "Delivery"] as const;
const aliases: Record<WhichCardCategory, string[]> = {
  Dining: ["dine", "takeout"], Groceries: ["grocery", "supermarket", "supermarkets"],
  Delivery: ["food delivery", "restaurant delivery"], Flights: ["flight", "plane", "planes", "airfare", "airline"],
  Hotels: ["hotel", "lodging"], "Travel (other)": ["travel", "other travel", "car rental"],
  Gas: ["fuel", "gas station", "gasoline"], "Transit/Rideshare": ["uber", "lyft", "transit", "rideshare", "commuting"],
  Drugstore: ["drugstores", "pharmacy", "pharmacies"], "Streaming/Subscriptions": ["subscription", "subscriptions", "streaming"],
  "Online Shopping": ["online", "shopping", "ecommerce"], Amazon: [], "Apple Pay": ["applepay"],
  "Everything Else": ["other", "general", "base"],
};

export type CategorySearch =
  | { kind: "match"; category: WhichCardCategory }
  | { kind: "ambiguous"; chips: readonly WhichCardCategory[] }
  | { kind: "fallback"; category: "Everything Else"; suggestions: WhichCardCategory[] };

const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const foodTerms = ["food", "foods", "eats", "restaurant", "restaurants"];
const candidates = whichCardCategories.flatMap(category =>
  [category, ...aliases[category]].map(term => ({ term: normalize(term), category })));

function editDistance(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + Number(a[i - 1] !== b[j - 1]));
    }
    row = next;
  }
  return row[b.length];
}

export function resolveCategorySearch(query: string): CategorySearch {
  const value = normalize(query).slice(0, 80);
  if (!value) return { kind: "match", category: "Everything Else" };
  if (foodTerms.includes(value)) return { kind: "ambiguous", chips: foodCategories };
  const exact = candidates.find(({ term }) => term === value);
  if (exact) return { kind: "match", category: exact.category };
  if (value.length >= 3 && foodTerms.some(term => term.startsWith(value) ||
    (value.length >= 4 && editDistance(value, term) <= (term.length >= 8 ? 2 : 1)))) {
    return { kind: "ambiguous", chips: foodCategories };
  }
  const scored = candidates.map(candidate => {
    const { term } = candidate;
    const distance = editDistance(value, term);
    const partial = value.length >= 2 && (term.startsWith(value) || (value.length >= 3 && term.includes(value)));
    const score = partial ? (term.startsWith(value) ? 0 : 1) : 2 + distance / Math.max(value.length, term.length);
    return { ...candidate, score, distance, partial };
  }).sort((a, b) => a.score - b.score || a.distance - b.distance);
  const best = scored[0];
  if (best.partial || (value.length >= 4 && best.distance <= (value.length >= 7 ? 2 : 1))) {
    return { kind: "match", category: best.category };
  }
  const suggestions = [...new Set(scored.map(({ category }) => category))]
    .filter(category => category !== "Everything Else").slice(0, 3);
  return { kind: "fallback", category: "Everything Else", suggestions };
}

export type CategoryRule = {
  rate: number; capAmount: number | null; capPeriod: CapPeriod | null; fallbackRate: number;
  activationRequired: boolean; rotatingQuarterly: boolean; exclusions: string;
  capSpendCategory?: WhichCardCategory;
  sourceUrl: string; lastVerified: string;
};
export type RuleOverride = {
  card_id: number; category: WhichCardCategory; rate: number | null;
  cap_amount: number | null; cap_period: CapPeriod | null; fallback_rate: number | null;
  is_activated: 0 | 1 | null; is_capped: 0 | 1 | null; updated_at: string;
};
export type CategorySpend = Partial<Record<WhichCardCategory, Record<CapPeriod, number>>>;
export type RankingCredit = {
  name: string; amount: number; used: number; categories: readonly WhichCardCategory[];
  expiresOn?: string; merchantSpecific?: boolean;
};
export type RankingCard = {
  id: number; slug: string; name: string; cpp_cents: number; cppIsDefault: boolean;
  categoryRules: Record<WhichCardCategory, CategoryRule>;
  credits: RankingCredit[];
};

const day = 86_400_000;
const round = (value: number) => Math.round(value * 100) / 100;
const withinNearTie = (a: number, b: number) => Math.abs(Math.round(a * 100) - Math.round(b * 100)) <= 10;

export function rankCardsForCategory(category: WhichCardCategory, cards: readonly RankingCard[], {
  overrides = [], estimatedCategorySpend = {}, now = new Date(),
}: {
  overrides?: readonly RuleOverride[]; estimatedCategorySpend?: Readonly<Record<number, CategorySpend>>; now?: Date;
} = {}) {
  const today = Date.parse(now.toISOString().slice(0, 10));
  const overridesByCard = new Map(overrides.filter(row => row.category === category).map(row => [row.card_id, row]));
  const expiringCredits = new Map<number, RankingCredit>();
  const ranked = cards.map(card => {
    const seed = card.categoryRules[category];
    const override = overridesByCard.get(card.id);
    const capAmount = override?.cap_amount === 0 ? null : override?.cap_amount ?? seed.capAmount;
    const capEditPeriod = override?.cap_period ?? seed.capPeriod ?? "annual";
    const rule = {
      ...seed,
      rate: override?.rate ?? seed.rate,
      capAmount,
      capPeriod: capAmount === null ? null : capEditPeriod,
      fallbackRate: override?.fallback_rate ?? seed.fallbackRate,
    };
    const isActivated = override?.is_activated == null ? null : override.is_activated === 1;
    const isCapped = capAmount !== null && override?.is_capped === 1;
    const earnRate = isCapped || (rule.activationRequired && isActivated === false) ? rule.fallbackRate : rule.rate;
    const effectivePercent = round(earnRate * card.cpp_cents);
    const warnings: string[] = [];
    const stale = today - Date.parse(rule.lastVerified) > 90 * day;
    if (stale) warnings.push("Stale rule: last verified more than 90 days ago.");
    if (rule.rotatingQuarterly) warnings.push("Quarterly category: confirm the current bonus and activation with your issuer.");
    if (rule.activationRequired && isActivated === null) warnings.push("Activation required; headline rate assumes you activated this offer.");
    if (rule.activationRequired && isActivated === false) warnings.push("Marked not activated; using the fallback rate.");
    if (isCapped) warnings.push("Marked capped; using the fallback rate.");
    const estimatedCapUsage = rule.capAmount !== null && rule.capPeriod
      ? estimatedCategorySpend[card.id]?.[rule.capSpendCategory ?? category]?.[rule.capPeriod] ?? null : null;
    if (estimatedCapUsage !== null && rule.capAmount !== null && estimatedCapUsage >= rule.capAmount) {
      warnings.push("Estimated spending has reached the cap; the estimate does not change ranking.");
    }
    const relevant = card.credits.filter(credit => credit.categories.includes(category) && credit.used < credit.amount &&
      (!credit.expiresOn || Date.parse(credit.expiresOn) >= today));
    for (const credit of relevant) warnings.push(
      `Unused ${credit.name}${credit.expiresOn ? ` (expires ${credit.expiresOn})` : ""}. Check eligibility.`);
    const expiringCredit = relevant.filter(credit => !credit.merchantSpecific && credit.expiresOn &&
      Date.parse(credit.expiresOn) - today <= 30 * day)
      .sort((a, b) => a.expiresOn!.localeCompare(b.expiresOn!))[0];
    if (expiringCredit) expiringCredits.set(card.id, expiringCredit);
    return {
      cardId: card.id, slug: card.slug, name: card.name, effectivePercent, earnRate,
      cppCents: card.cpp_cents, cppIsDefault: card.cppIsDefault,
      why: `${earnRate}× ${category.toLowerCase()} × ${card.cpp_cents}¢ = ${effectivePercent}%`,
      warnings, fallbackRate: rule.fallbackRate, rule, isOverridden: Boolean(override),
      estimatedCapUsage, stale, isActivated, isCapped, capEditPeriod, expiringCreditTieBreakNote: null as string | null,
    };
  }).sort((a, b) => b.effectivePercent - a.effectivePercent ||
    Number(a.rule.activationRequired) - Number(b.rule.activationRequired) || a.cardId - b.cardId);

  const ordered: typeof ranked = [];
  for (const result of ranked) {
    const credit = expiringCredits.get(result.cardId);
    let position = ordered.length;
    if (credit) {
      while (position > 0) {
        const previous = ordered[position - 1];
        if (expiringCredits.has(previous.cardId) || !withinNearTie(result.effectivePercent, previous.effectivePercent)) break;
        position--;
      }
      if (position < ordered.length) {
        result.expiringCreditTieBreakNote = `${credit.name} expires ${credit.expiresOn}; moved this card up in a near-tie (within 0.1 percentage point).`;
      }
    }
    ordered.splice(position, 0, result);
  }
  return ordered.map((result, index) => ({ ...result, rank: index + 1 }));
}
