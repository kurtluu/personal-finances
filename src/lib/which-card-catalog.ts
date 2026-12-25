import { transitMerchant, type Category, type RateRules } from "./categories";
import { whichCardCategories, type CategoryRule, type WhichCardCategory } from "./which-card";

const sources: Readonly<Record<string, string>> = {
  "amex-gold": "https://www.americanexpress.com/us/credit-cards/card/gold-card/",
  "chase-sapphire-reserve": "https://creditcards.chase.com/rewards-credit-cards/sapphire/reserve",
  "chase-freedom-flex": "https://creditcards.chase.com/cash-back-credit-cards/freedom/flex",
  "chase-freedom-unlimited": "https://creditcards.chase.com/cash-back-credit-cards/freedom/unlimited",
  "capital-one-quicksilver": "https://www.capitalone.com/credit-cards/quicksilver/",
  "apple-card": "https://www.apple.com/apple-card/",
  "chase-amazon-prime": "https://creditcards.chase.com/cash-back-credit-cards/amazon-prime-rewards",
};

const quarterlyCategories: Partial<Record<Category, readonly WhichCardCategory[]>> = {
  Dining: ["Dining"], Groceries: ["Groceries"], Travel: ["Travel (other)"], Gas: ["Gas"],
  Shopping: ["Online Shopping", "Amazon"], Health: ["Drugstore"], Subscriptions: ["Streaming/Subscriptions"],
};

const rateCategories: Record<WhichCardCategory, keyof NonNullable<RateRules["categories"]> | null> = {
  Dining: "Dining", Groceries: "Groceries", Delivery: "Dining", Flights: "Travel", Hotels: "Travel",
  "Travel (other)": "Travel", Gas: "Gas", "Transit/Rideshare": "Transit", Drugstore: "Health",
  "Streaming/Subscriptions": "Streaming", "Online Shopping": "Shopping", Amazon: "Shopping", "Apple Pay": null,
  "Everything Else": null,
};

export function categoryRules(slug: string, rates: RateRules, quarterly: Category | null, edited = false) {
  const merchantRate = (pattern: string) => rates.merchantRates?.find(rule => rule.pattern === pattern)?.rate ?? rates.base;
  const dining = rates.categories?.Dining ?? rates.base;
  const sourceUrl = edited ? "" : sources[slug] ?? "";
  const base: CategoryRule = {
    rate: rates.base, capAmount: null, capPeriod: null, fallbackRate: rates.base,
    activationRequired: false, rotatingQuarterly: false, exclusions: "",
    sourceUrl, lastVerified: sourceUrl ? "2026-12-23" : "",
  };
  const eligibleDelivery = "Only delivery services that code as eligible restaurant dining.";
  const rules: Partial<Record<WhichCardCategory, Partial<CategoryRule>>> = Object.fromEntries(
    whichCardCategories.map(category => {
      const key = rateCategories[category];
      const fallback = key === "Transit" ? rates.categories?.Travel : key === "Streaming" ? rates.categories?.Subscriptions : undefined;
      const merchant = category === "Amazon" || category === "Apple Pay"
        ? rates.merchantRates?.find(rule => rule.pattern.toLowerCase() === category.toLowerCase())?.rate : undefined;
      return [category, { rate: merchant ?? (key ? rates.categories?.[key] : undefined) ?? fallback ?? rates.base }];
    }),
  );
  switch (edited ? "" : slug) {
    case "amex-gold": {
      const restaurants = { rate: dining, capAmount: 50000, capPeriod: "annual" } as const;
      rules.Dining = { ...restaurants, exclusions: "Restaurants worldwide. The cap is shared with qualifying restaurant delivery." };
      rules.Delivery = { ...restaurants, capSpendCategory: "Dining", exclusions: "Only eligible U.S. takeout and delivery that code as restaurant purchases. Shares the dining cap." };
      rules.Groceries = { rate: rates.categories?.Groceries ?? rates.base, capAmount: 25000, capPeriod: "annual",
        exclusions: "U.S. supermarkets only; superstores and warehouse clubs are excluded." };
      rules.Flights = { rate: merchantRate("Airlines"), exclusions: "Book directly with the airline or through Amex Travel." };
      rules.Hotels = { rate: 5, exclusions: "Only prepaid hotels through Amex Travel; direct bookings earn 1×." };
      rules["Travel (other)"] = { exclusions: "2× on eligible prepaid car rentals and cruises through Amex Travel." };
      break;
    }
    case "chase-sapphire-reserve":
      rules.Dining = { rate: dining };
      rules.Delivery = { rate: dining, exclusions: eligibleDelivery };
      rules.Flights = { rate: merchantRate("Airlines"), exclusions: "Direct airline bookings only; 8× through Chase Travel and 1× elsewhere." };
      rules.Hotels = { rate: merchantRate("Hotel"), exclusions: "Direct hotel bookings only; 8× through Chase Travel and 1× elsewhere." };
      rules["Travel (other)"] = { exclusions: "8× through Chase Travel. Travel covered by the annual travel credit does not earn points." };
      rules["Transit/Rideshare"] = { exclusions: "5× only on eligible Lyft rides through September 30, 2027; 1× on other transit and rideshares." };
      break;
    case "chase-freedom-flex":
    case "chase-freedom-unlimited": {
      rules.Dining = { rate: dining };
      rules.Delivery = { rate: dining, exclusions: eligibleDelivery };
      rules.Drugstore = { rate: merchantRate("CVS"), exclusions: "Must code as a drugstore, not a pharmacy inside a supermarket or superstore." };
      for (const category of ["Flights", "Hotels", "Travel (other)"] as const) {
        rules[category] = { exclusions: "5× through Chase Travel only." };
      }
      rules["Transit/Rideshare"] = { exclusions: "2× on qualifying Lyft purchases through September 30, 2027." };
      break;
    }
    case "capital-one-quicksilver":
      rules["Everything Else"] = { exclusions: "5% on eligible Capital One Travel bookings and Capital One Entertainment purchases." };
      rules.Hotels = { exclusions: "5% on eligible hotels booked through Capital One Travel." };
      rules["Travel (other)"] = { exclusions: "5% on eligible vacation rentals, rental cars and activities booked through Capital One Travel." };
      break;
    case "apple-card":
      rules["Apple Pay"] = { rate: merchantRate("Apple Pay"), exclusions: "3% at Apple and select partners; 1% without Apple Pay outside Apple." };
      rules["Everything Else"] = { exclusions: "1% with the physical card or virtual card number outside Apple; use Apple Pay for 2%." };
      break;
    case "chase-amazon-prime":
      rules.Amazon = { rate: merchantRate("Amazon"), exclusions: "Eligible Prime membership required for 5% at Amazon, Whole Foods and Chase Travel; 3% without Prime." };
      rules.Dining = { rate: dining };
      rules.Gas = { rate: rates.categories?.Gas ?? rates.base };
      rules["Transit/Rideshare"] = { rate: merchantRate("Transit"), exclusions: "Eligible local transit and commuting purchases, including rideshare." };
      rules.Groceries = { exclusions: "5% at Whole Foods Market and eligible Amazon Fresh purchases with Prime; not a general supermarket bonus." };
      rules["Streaming/Subscriptions"] = { exclusions: "5% on eligible Prime Video and Amazon Prime subscriptions with Prime." };
      for (const category of ["Flights", "Hotels", "Travel (other)"] as const) {
        rules[category] = { exclusions: "5% on eligible bookings through Chase Travel with Prime." };
      }
      break;
    case "amex-platinum":
      rules.Flights = { rate: merchantRate("Airlines"), capAmount: 500000, capPeriod: "annual", exclusions: "Book directly with the airline or through Amex Travel." };
      rules.Hotels = { rate: merchantRate("Amex Travel prepaid hotel"), exclusions: "Only eligible prepaid bookings through Amex Travel." };
      break;
    case "amex-blue-cash-preferred":
      rules.Groceries = { ...rules.Groceries, capAmount: 6000, capPeriod: "annual", exclusions: "U.S. supermarkets only; excludes superstores and warehouse clubs." };
      break;
  }
  const bonusCategories = quarterly ? quarterlyCategories[quarterly] : undefined;
  if (bonusCategories && slug !== "chase-freedom-unlimited") {
    const isCapped = slug === "chase-freedom-flex" || slug === "discover-it-cash-back";
    for (const category of bonusCategories) {
      rules[category] = {
        rate: 5, capAmount: isCapped ? 1500 : null, capPeriod: isCapped ? "quarterly" : null,
        capSpendCategory: bonusCategories[0], activationRequired: isCapped, rotatingQuarterly: true,
        exclusions: isCapped ? "Only eligible purchases in the activated bonus category. The cap is shared across qualifying quarterly purchases." : "",
        fallbackRate: rules[category]?.rate ?? rates.base,
      };
    }
  }
  return Object.fromEntries(whichCardCategories.map(category => [category, { ...base, ...rules[category] }])) as Record<WhichCardCategory, CategoryRule>;
}

export function transactionRewardCategories(category: Category, merchant: string): WhichCardCategory[] {
  switch (category) {
    case "Dining": return /\b(doordash|uber eats|grubhub|seamless|postmates|deliveroo)\b/i.test(merchant) ? ["Dining", "Delivery"] : ["Dining"];
    case "Groceries": return ["Groceries"];
    case "Travel":
      if (/\b(airlines?|airways|air fare|airfare|flight|air canada|jetblue)\b/i.test(merchant)) return ["Flights"];
      if (/\b(hotels?|inn|resort|hilton|marriott|hyatt|sheraton|westin)\b/i.test(merchant)) return ["Hotels"];
      if (transitMerchant.test(merchant)) return ["Transit/Rideshare"];
      return ["Travel (other)"];
    case "Gas": return ["Gas"];
    case "Health": return /\b(cvs|walgreens|pharmacy|drugstore|duane reade|rite aid)\b/i.test(merchant) ? ["Drugstore"] : ["Everything Else"];
    case "Subscriptions": return ["Streaming/Subscriptions"];
    case "Shopping":
      if (/\b(amazon|amzn)\b/i.test(merchant)) return ["Online Shopping", "Amazon"];
      if (/\b(online|ebay|etsy|shopify)\b/i.test(merchant)) return ["Online Shopping"];
      return ["Everything Else"];
    default: return ["Everything Else"];
  }
}
