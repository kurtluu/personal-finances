export const categories = [
  "Dining", "Groceries", "Travel", "Gas", "Shopping", "Subscriptions", "AI", "Utilities",
  "Health", "Fitness", "Education", "Entertainment", "Festivals/Shows", "Transfer", "Income",
] as const;

export type Category = typeof categories[number];

const uncategorizedColor = "#a1a1aa";
const categoryColors: Record<Category, string> = {
  Dining: "#34d399",
  Groceries: "#818cf8",
  Travel: "#38bdf8",
  Gas: "#fbbf24",
  Shopping: "#f472b6",
  Subscriptions: "#fb923c",
  AI: "#22d3ee",
  Utilities: "#a78bfa",
  Health: "#5eead4",
  Fitness: "#a3e635",
  Education: "#facc8a",
  Entertainment: "#f87171",
  "Festivals/Shows": "#c084fc",
  Transfer: uncategorizedColor,
  Income: uncategorizedColor,
};

export function categoryColor(value: string): string {
  const category = canonicalCategory(value);
  return category ? categoryColors[category] : uncategorizedColor;
}

export function canonicalCategory(value: string): Category | undefined {
  return categories.find((category) => category.toLowerCase() === value.trim().toLowerCase());
}

function isAIMerchant(descriptor: string) {
  const text = descriptor.trim().replace(/^(?:sq|sp|tst|paypal|stripe|paddle)\s*\*\s*/i, "");
  if (/\b(?:chat[\s-]*gpt|open[\s-]*ai|anthropic|claude[\s-]*code|github[\s*-]+copilot|perplexity|midjourney|eleven[\s-]*labs|hugging[\s-]+face|ideogram\.ai)\b/i.test(text)) return true;

  return /^(?:claude(?:\.ai)?|cursor(?:\.(?:com|sh))?(?:(?:\s*,\s*|\s+)ai[\s-]+powered[\s-]+ide)?|windsurf(?:\.com)?|cognition(?:[\s-]+ai|\.ai)?(?:[\s*/-]+devin)?|devin(?:\.ai)?|x\.?ai(?:[\s*/-]+grok)?|grok(?:\.com)?|replicate(?:\.com)?|runway(?:ml(?:\.com)?)?|suno(?:\.com|\.ai)?)(?:[\s*/-]+(?:ai|api|pro|plus|max|team|teams|enterprise|standard|unlimited|credits?|usage|subscription|plan|inc\.?|llc))*$/i.test(text);
}

export function isAIUsageCharge(merchant: string, description: string) {
  const usage = /\b(?:api|usage|credits?(?![\s-]+cards?\b)|pay[\s-]+as[\s-]+you[\s-]+go|top[\s-]*up)\b/i;
  return usage.test(merchant) || usage.test(description);
}

function isEducationPurchase(text: string) {
  return /\b(?:hello[\s-]*interview|great[\s-]*front[\s-]*end|faang[\s:–—-]+tech\s+leads\s+resume\s+handbook|linkedin[\s*-]+premium|bctci|beyond\s+cracking\s+the\s+coding\s+interview|mastering\s+behav(?:ior|iour|ori)al\s+interviews?)\b/i.test(text) ||
    /\b(?:leet[\s-]*code|neet[\s-]*code|educative|byte[\s-]*byte[\s-]*go|coursera|front[\s-]*end[\s-]*masters|algo[\s-]*expert|edx|udacity|pluralsight|skillshare|codecademy)\b/i.test(text) ||
    /\budemy/i.test(text);
}

export function detectCategory(text: string, amount: number, hint = ""): Category {
  return detectKnownCategory(text, amount, hint) ?? "Shopping";
}

export function detectKnownCategory(merchant: string, amount: number, hint = "", description = ""): Category | undefined {
  const text = `${merchant} ${description}`;
  if (hint === "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" ||
      /^TRANSFER_(IN|OUT)(_|$)/.test(hint) ||
      /\b(internal transfer|bank transfer|balance transfer|cash out|cashout)\b/i.test(text)) return "Transfer";
  if (/^INCOME(_|$)/.test(hint) || /\b(payroll|direct deposit)\b/i.test(text)) return "Income";
  if (isEducationPurchase(text)) return "Education";
  const memo = description.replace(/(?:\s+(?:purchase|refund|payment))+$/i, "");
  if (isAIMerchant(merchant) || isAIMerchant(memo)) return "AI";
  if (/(?:^|_)UTILITIES(?:_|$)/i.test(hint) || /\bshell\s+energy\b/i.test(text)) return "Utilities";
  if (hint === "TRANSPORTATION_GAS" ||
      /\b(?:g\s*&\s*m\s+oil|chevron|arco|shell|(?:gas|fuel) stations?|TRANSPORTATION_GAS)\b/i.test(text)) return "Gas";
  if (/GROCER|WHOLE FOODS|TRADER JOE|SAFEWAY|COSTCO/i.test(hint + " " + text)) return "Groceries";
  if (/SPOTIFY|NETFLIX|ICLOUD|YOUTUBE PREMIUM|WHOOP|SUBSCRIPTION/i.test(text)) return "Subscriptions";
  if (/FOOD_AND_DRINK|RESTAURANT|COFFEE|CAFE|PIZZA|DINING|DOORDASH|UBER EATS/i.test(hint + " " + text)) return "Dining";
  if (/TRANSPORTATION|TRAVEL|TRANSIT|FLIGHT|AIRLINE|HOTEL|LYFT|UBER/i.test(hint + " " + text)) return "Travel";
  if (/UTILITIES|INTERNET|ELECTRIC|PG&E/i.test(hint + " " + text)) return "Utilities";
  if (/MEDICAL|HEALTH|PHARMA|DRUGSTORE|EQUINOX|CVS|WALGREENS/i.test(hint + " " + text)) return "Health";
  if (/ENTERTAINMENT|CINEMA|IMAX|THEATER/i.test(hint + " " + text)) return "Entertainment";
  if (amount < 0 && /PAYMENT|DEPOSIT/i.test(text)) return "Income";
}

export function detectHidden(text: string, category: Category, hint = "") {
  const is_cc_payment = Number(hint === "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" ||
    /\b(credit card (?:payment|autopay)|card (?:payment|autopay)|payment thank you|payment received|autopay payment)\b/i.test(text));
  return { is_cc_payment, is_transfer: Number(!is_cc_payment && category === "Transfer") };
}

export const rewardCategories = [...categories.filter(category => category !== "Income" && category !== "Transfer"), "Transit", "Streaming"] as const;
type RewardCategory = typeof rewardCategories[number];

export const transitMerchant = /\b(lyft|uber|transit|rideshare|metro|clipper|bart|mta)\b/i;
export const streamingMerchant = /\b(streaming|netflix|spotify|hulu|disney\+?|max|apple (?:tv|music)|prime video|youtube premium|paramount\+?|peacock)\b/i;

export type RateRules = {
  base: number;
  categories?: Partial<Record<RewardCategory, number>>;
  merchantRates?: { pattern: string; rate: number }[];
};

export type RewardCard = {
  id: number;
  earning_rules_json: string;
  quarterly_category: Category | null;
};

export function earningRate(card: RewardCard, category: string, merchant = "") {
  const rules = JSON.parse(card.earning_rules_json) as RateRules;
  const merchantRate = rules.merchantRates?.find(({ pattern }) =>
    merchant.toLowerCase().includes(pattern.toLowerCase()))?.rate;
  const specific = category === "Travel" && transitMerchant.test(merchant) ? rules.categories?.Transit :
    category === "Subscriptions" && streamingMerchant.test(merchant) ? rules.categories?.Streaming : undefined;
  return category === card.quarterly_category ? 5 :
    merchantRate ?? specific ?? rules.categories?.[category as RewardCategory] ?? rules.base;
}

export function estimatePoints(card: RewardCard | undefined, category: string, merchant: string, amount: number, hidden: boolean) {
  return card && amount > 0 && !hidden && category !== "Income"
    ? Math.round(amount * earningRate(card, category, merchant))
    : 0;
}
