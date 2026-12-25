import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

function moduleUrl(filename, imports = {}) {
  const source = readFileSync(new URL(`../src/lib/${filename}.ts`, import.meta.url), "utf8");
  let { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2017 } });
  for (const [path, url] of Object.entries(imports)) outputText = outputText.replace(`"${path}"`, `"${url}"`);
  return `data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`;
}

const rankingUrl = moduleUrl("which-card");
const { rankCardsForCategory, resolveCategorySearch, whichCardCategories } = await import(rankingUrl);
const { categoryRules } = await import(moduleUrl("which-card-catalog", { "./which-card": rankingUrl, "./categories": moduleUrl("categories") }));

const today = new Date("2026-12-23T00:00:00Z");
const base = { rate: 1, capAmount: null, capPeriod: null, fallbackRate: 1, activationRequired: false,
  rotatingQuarterly: false, exclusions: "", sourceUrl: "https://example.com/terms", lastVerified: "2026-12-23" };
const card = (id, rate, cpp = 1, rule = {}, credits = []) => ({
  id, name: `Card ${id}`, slug: `card-${id}`, cpp_cents: cpp, cppIsDefault: true,
  categoryRules: { Dining: { ...base, rate, ...rule } }, credits,
});
const credit = { name: "Dining credit", amount: 50, used: 0, categories: ["Dining"], expiresOn: "2026-12-31" };
const override = fields => ({ card_id: 1, category: "Dining", rate: null, cap_amount: null,
  cap_period: null, fallback_rate: null, is_activated: null, is_capped: null, updated_at: today.toISOString(), ...fields });
const rank = (cards, options = {}) => rankCardsForCategory("Dining", cards, { now: today, ...options });

test("custom multipliers rank across ordinary, transit and streaming reward categories", () => {
  const rules = categoryRules("custom-wallet-card", {
    base: 1.5, categories: { Dining: 4, Groceries: 2, Travel: 3, Transit: 5, Shopping: 2.5, Streaming: 6, Gas: 0 },
    merchantRates: [{ pattern: "Apple Pay", rate: 3 }],
  }, null);
  const custom = { ...card(1, 1, 1.5), categoryRules: rules };
  assert.deepEqual(Object.keys(rules), whichCardCategories);
  for (const [category, rate] of Object.entries({ Delivery: 4, Flights: 3, Hotels: 3, "Transit/Rideshare": 5,
    "Streaming/Subscriptions": 6, "Online Shopping": 2.5, Amazon: 2.5, "Apple Pay": 3, "Everything Else": 1.5, Gas: 0 })) {
    const [ranked] = rankCardsForCategory(category, [custom], { now: today });
    assert.equal(ranked.earnRate, rate);
    assert.equal(ranked.effectivePercent, rate * 1.5);
    assert.equal(ranked.rule.sourceUrl, "");
  }
  assert.deepEqual(rank([]), []);
});

test("generic rideshare search does not apply Sapphire Reserve's Lyft-only rate", () => {
  const categoryRulesForReserve = categoryRules("chase-sapphire-reserve", {
    base: 1, merchantRates: [{ pattern: "Lyft", rate: 5 }],
  }, null);
  const { category } = resolveCategorySearch("uber");
  assert.equal(category, "Transit/Rideshare");
  const [result] = rankCardsForCategory(category, [{ ...card(1, 1, 2), categoryRules: categoryRulesForReserve }], { now: today });
  assert.equal(result.earnRate, 1);
  assert.equal(result.effectivePercent, 2);
  assert.match(result.rule.exclusions, /5× only on eligible Lyft rides/);
});

test("Freedom Flex quarterly Shopping bonus includes Amazon and uses the shared shopping cap estimate", () => {
  const flex = { ...card(1, 1, 2), categoryRules: categoryRules("chase-freedom-flex", { base: 1 }, "Shopping") };
  const estimatedCategorySpend = { 1: { "Online Shopping": { annual: 2000, quarterly: 1200, monthly: 500 },
    Amazon: { annual: 1000, quarterly: 700, monthly: 400 } } };
  for (const category of ["Online Shopping", "Amazon"]) {
    const [result] = rankCardsForCategory(category, [flex], { now: today, estimatedCategorySpend });
    assert.equal(result.effectivePercent, 10);
    assert.equal(result.rule.activationRequired, true);
    assert.equal(result.rule.capAmount, 1500);
    assert.equal(result.estimatedCapUsage, 1200);
  }
  assert.equal(categoryRules("chase-freedom-flex", { base: 1 }, "Gas").Amazon.rate, 1);
  assert.equal(categoryRules("chase-freedom-unlimited", { base: 1.5 }, "Shopping").Amazon.rate, 1.5);
});

test("ranks by rounded effective value, then no activation, then stable card ID", () => {
  const ranked = rank([card(4, 4, 1.3333), card(3, 3, 2), card(2, 3, 2), card(1, 3, 2, { activationRequired: true })]);
  assert.deepEqual(ranked.map(({ rank, cardId, effectivePercent }) => [rank, cardId, effectivePercent]),
    [[1, 2, 6], [2, 3, 6], [3, 1, 6], [4, 4, 5.33]]);
  assert.equal(ranked[0].why, "3× dining × 2¢ = 6%");
  assert.equal(ranked[0].cppIsDefault, true);
  assert.deepEqual(rank([]), []);
});

test("an expiring relevant unused credit breaks a near-tie at 0.1pp but not outside it", () => {
  const near = rank([card(1, 6.1), card(2, 6, 1, {}, [credit])]);
  assert.deepEqual(near.map(row => row.cardId), [2, 1]);
  assert.match(near[0].expiringCreditTieBreakNote, /Dining credit expires 2026-12-31/);
  assert.equal(near[1].expiringCreditTieBreakNote, null);
  const far = rank([card(1, 6.11), card(2, 6, 1, {}, [credit])]);
  assert.deepEqual(far.map(row => row.cardId), [1, 2]);
  assert.equal(far[1].expiringCreditTieBreakNote, null);
  assert.match(far[1].warnings.join(" "), /Unused Dining credit/);
  assert.deepEqual(rank([card(1, 6.2), card(2, 6.1), card(3, 6, 1, {}, [credit])]).map(row => row.cardId), [1, 3, 2]);
});

test("used, expired, distant, irrelevant and merchant-specific credits do not break ties", () => {
  for (const fields of [{ used: 50 }, { expiresOn: "2026-12-22" }, { expiresOn: "2027-02-01" },
    { categories: ["Gas"] }, { expiresOn: undefined }, { merchantSpecific: true }]) {
    const result = rank([card(1, 6.05), card(2, 6, 1, {}, [{ ...credit, ...fields }])]);
    assert.equal(result[0].cardId, 1, JSON.stringify(fields));
    assert.equal(result[1].expiringCreditTieBreakNote, null);
  }
});

test("estimated cap usage only warns; marking capped manually applies the fallback", () => {
  const cards = [card(1, 4, 2, { capAmount: 25000, capPeriod: "annual" }), card(2, 3, 2)];
  const estimatedCategorySpend = { 1: { Dining: { annual: 26000, quarterly: 400, monthly: 300 } } };
  const [estimated] = rank(cards, { estimatedCategorySpend });
  assert.equal(estimated.cardId, 1);
  assert.equal(estimated.effectivePercent, 8);
  assert.equal(estimated.estimatedCapUsage, 26000);
  assert.match(estimated.warnings.join(" "), /Estimated spending has reached the cap/);
  const [first, capped] = rank(cards, { overrides: [override({ is_capped: 1 })], estimatedCategorySpend });
  assert.equal(first.cardId, 2);
  assert.equal(capped.earnRate, 1);
  assert.equal(capped.isOverridden, true);
  assert.match(capped.warnings.join(" "), /Marked capped/);
});

test("an explicitly cleared cap hides the estimate and warnings without changing the earn rate", () => {
  const cards = [card(1, 4, 2, { capAmount: 25000, capPeriod: "annual" })];
  const estimatedCategorySpend = { 1: { Dining: { annual: 26000, quarterly: 400, monthly: 300 } } };
  const [inherited] = rank(cards, { estimatedCategorySpend, overrides: [override({})] });
  assert.equal(inherited.rule.capAmount, 25000);
  assert.match(inherited.warnings.join(" "), /Estimated spending has reached the cap/);
  const [cleared] = rank(cards, { estimatedCategorySpend, overrides: [override({ cap_amount: 0, cap_period: "monthly" })] });
  assert.equal(cleared.rule.capAmount, null);
  assert.equal(cleared.rule.capPeriod, null);
  assert.equal(cleared.estimatedCapUsage, null);
  assert.equal(cleared.effectivePercent, 8);
  assert.deepEqual(cleared.warnings, []);
  const [reset] = rank(cards, { estimatedCategorySpend });
  assert.equal(reset.rule.capAmount, 25000);
  assert.equal(reset.estimatedCapUsage, 26000);
});

test("a cap reached flag does not demote a card when its cap has been cleared", () => {
  const cards = [card(1, 4, 2, { capAmount: 25000, capPeriod: "annual" }), card(2, 3, 2)];
  const results = rank(cards, { overrides: [override({ cap_amount: 0, is_capped: 1 })] });
  assert.deepEqual(results.map(row => row.cardId), [1, 2]);
  assert.equal(results[0].isCapped, false);
  assert.equal(results[0].effectivePercent, 8);
  assert.deepEqual(results[0].warnings, []);
});

test("the cap editor retains the period used when restoring a cleared cap", () => {
  for (const [seedPeriod, overridePeriod, expected] of [
    ["quarterly", null, "quarterly"],
    ["quarterly", "monthly", "monthly"],
    [null, null, "annual"],
  ]) {
    const cards = [card(1, 5, 2, { capAmount: seedPeriod ? 1500 : null, capPeriod: seedPeriod })];
    const [cleared] = rank(cards, { overrides: [override({ cap_amount: 0, cap_period: overridePeriod })] });
    assert.equal(cleared.rule.capPeriod, null);
    assert.equal(cleared.capEditPeriod, expected);
    const [restored] = rank(cards, { overrides: [override({ cap_amount: 1000, cap_period: cleared.capEditPeriod })] });
    assert.equal(restored.rule.capAmount, 1000);
    assert.equal(restored.rule.capPeriod, expected);
  }
});

test("only manually recording not activated demotes an activation-required rule", () => {
  const cards = [card(1, 5, 2, { activationRequired: true, rotatingQuarterly: true }), card(2, 3, 2)];
  for (const overrides of [[], [override({ is_activated: 1 })]]) {
    const [top] = rank(cards, { overrides });
    assert.equal(top.effectivePercent, 10);
    assert.match(top.warnings.join(" "), /Quarterly category/);
  }
  const result = rank(cards, { overrides: [override({ is_activated: 0 })] });
  assert.deepEqual(result.map(row => row.cardId), [2, 1]);
  assert.match(result[1].warnings.join(" "), /Marked not activated/);
  const [notRequired] = rank([card(1, 4)], { overrides: [override({ is_activated: 0 })] });
  assert.equal(notRequired.earnRate, 4);
});

test("ambiguous food terms and close variants offer Dining, Groceries and Delivery", () => {
  for (const query of ["food", "eats", "restaurant", "Restaurants", "restarant"]) {
    assert.deepEqual(resolveCategorySearch(query), { kind: "ambiguous", chips: ["Dining", "Groceries", "Delivery"] });
  }
});

test("canonical categories, synonyms, prefixes and fuzzy matches resolve directly", () => {
  for (const category of whichCardCategories) assert.deepEqual(resolveCategorySearch(category), { kind: "match", category });
  for (const [query, category] of Object.entries({ fuel: "Gas", airfare: "Flights", plane: "Flights",
    pharmacy: "Drugstore", uber: "Transit/Rideshare", lyft: "Transit/Rideshare", lodging: "Hotels",
    subscriptions: "Streaming/Subscriptions", "grocer": "Groceries", "amzon": "Amazon" })) {
    assert.deepEqual(resolveCategorySearch(query), { kind: "match", category }, query);
  }
});

test("empty search defaults to Everything Else, unknown search recommends alternatives", () => {
  assert.deepEqual(resolveCategorySearch(""), { kind: "match", category: "Everything Else" });
  const unknown = resolveCategorySearch("zzzzzzzzz");
  assert.equal(unknown.kind, "fallback");
  assert.equal(unknown.category, "Everything Else");
  assert.equal(unknown.suggestions.length, 3);
  assert.ok(unknown.suggestions.every(suggestion => whichCardCategories.includes(suggestion) && suggestion !== unknown.category));
});

test("stale rules warn at more than 90 calendar days without affecting rank", () => {
  const cards = [card(1, 4, 1, { lastVerified: "2026-09-23" }), card(2, 3, 1, { lastVerified: "2026-09-24" })];
  const [stale, fresh] = rank(cards);
  assert.equal(stale.cardId, 1);
  assert.equal(stale.stale, true);
  assert.match(stale.warnings.join(" "), /Stale rule/);
  assert.equal(fresh.stale, false);
});
