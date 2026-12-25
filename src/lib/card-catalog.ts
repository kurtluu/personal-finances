import type { CardPerk, StatementCredit } from "./cards";
import type { RateRules } from "./categories";

export type CardDetails = {
  name: string; issuer: string; annual_fee: number; points_currency: string; cpp_cents: number;
  color: string; earning_rules: RateRules; statement_credits: StatementCredit[]; perks: CardPerk[];
};

export type CardTemplate = CardDetails & { slug: string };

type CardDefinition = [string, string, string, number, string, number, string, RateRules,
  Omit<StatementCredit, "used">[], CardPerk[]];

const definitions: CardDefinition[] = [
  ["amex-gold", "Amex Gold", "American Express", 325, "Membership Rewards", 2, "#c5a464",
    { base: 1, categories: { Dining: 4, Groceries: 4 }, merchantRates: [{ pattern: "Airlines", rate: 3 }] },
    [
      { name: "Uber Cash", amount: 120, cadence: "Monthly", notes: "$10/mo Uber Cash for U.S. rides & Uber Eats; add card to Uber account" },
      { name: "Dining Credit", amount: 120, cadence: "Monthly", notes: "Up to $10/mo at Grubhub/Seamless, Five Guys, Cheesecake Factory, Buffalo Wild Wings & Wonder; enrollment required" },
      { name: "Resy", amount: 100, cadence: "Semiannual", notes: "$50 Jan–Jun & $50 Jul–Dec at U.S. Resy restaurants; enrollment required" },
      { name: "Dunkin’", amount: 84, cadence: "Monthly", notes: "Up to $7/mo at U.S. Dunkin' locations; enrollment required" },
    ], [
      { name: "The Hotel Collection", category: "Travel", detail: "$100 on-property credit + room upgrade on 2+ night stays via Amex Travel. Earn 5× on prepaid hotels booked through Amex Travel." },
      { name: "Hertz Five Star status", category: "Travel", detail: "Complimentary rental car status with enrollment" },
      { name: "No foreign transaction fees", category: "Fees", detail: "No foreign transaction fees on international purchases" },
      { name: "Travel & purchase protections", category: "Protection", detail: "Baggage insurance, trip delay insurance, purchase & extended warranty protection" },
    ]],
  ["chase-sapphire-reserve", "Chase Sapphire Reserve", "Chase", 795, "Ultimate Rewards", 2, "#537ca3",
    { base: 1, categories: { Dining: 3 }, merchantRates: [{ pattern: "Chase Travel", rate: 8 },
      { pattern: "Lyft", rate: 5 }, { pattern: "Airlines", rate: 4 }, { pattern: "Hotel", rate: 4 }] },
    [
      { name: "Annual Travel Credit", amount: 300, cadence: "Annual", notes: "Automatic on eligible travel purchases each account anniversary year" },
      { name: "The Edit (eligible stays)", amount: 500, cadence: "Annual", notes: "Two up-to-$250 credits for prepaid 2+ night stays via Chase Travel" },
      { name: "Exclusive Tables dining", amount: 300, cadence: "Semiannual", notes: "$150 Jan–Jun & $150 Jul–Dec at Sapphire Reserve Exclusive Tables on OpenTable" },
      { name: "StubHub & Viagogo", amount: 300, cadence: "Semiannual", notes: "$150 Jan–Jun & $150 Jul–Dec; one-time activation required, through 12/31/2027" },
      { name: "DoorDash promos", amount: 420, cadence: "Monthly", notes: "Up to $35/mo: one $15 restaurant promo + two $10 non-restaurant promos with DashPass" },
      { name: "DashPass membership", amount: 120, cadence: "Annual", notes: "Complimentary DashPass membership; activate by 12/31/2029" },
      { name: "Apple TV+ & Apple Music", amount: 324, cadence: "Annual", notes: "Complimentary subscriptions when activated by 6/22/2027" },
      { name: "Lyft ride credits", amount: 120, cadence: "Monthly", notes: "Up to $10/mo in-app Lyft credits through 9/30/2027" },
      { name: "Peloton membership", amount: 120, cadence: "Monthly", notes: "$10/mo statement credit on eligible Peloton memberships; activation required, through 12/31/2027. Separately earn 10× on eligible equipment/accessories over $150." },
      { name: "Global Entry / TSA PreCheck / NEXUS", amount: 120, cadence: "Every 4 years", notes: "Up to $120 application fee credit once every 4 years" },
    ], [
      { name: "Sapphire Lounges & Priority Pass", category: "Lounge", detail: "Complimentary access to Chase Sapphire Lounges & 1,300+ Priority Pass lounges with up to 2 guests" },
      { name: "IHG One Rewards Platinum Elite", category: "Travel", detail: "Complimentary Platinum Elite status through 12/31/2027 (activation required)" },
      { name: "The Edit hotel benefits", category: "Travel", detail: "$100 property credit, daily breakfast for two, room upgrade & early check-in/late check-out" },
      { name: "Primary rental CDW & travel insurance", category: "Protection", detail: "Primary auto rental CDW, trip cancellation/delay, baggage delay, purchase & extended warranty protection; no FX fees" },
    ]],
  ["chase-freedom-flex", "Chase Freedom Flex", "Chase", 0, "Ultimate Rewards", 2, "#8d73d6",
    { base: 1, categories: { Dining: 3 }, merchantRates: [{ pattern: "Chase Travel", rate: 5 }, { pattern: "CVS", rate: 3 }, { pattern: "Walgreens", rate: 3 }] },
    [], [
      { name: "5% rotating quarterly categories", category: "Rewards", detail: "Up to $1,500 in combined purchases each quarter upon activation" },
      { name: "Cell phone protection", category: "Protection", detail: "Up to $800/claim ($1,000/yr, $50 deductible) when paying monthly bill with card" },
      { name: "No annual fee", category: "Fees", detail: "Foreign transaction fees may apply." },
      { name: "Travel & purchase protections", category: "Protection", detail: "Trip cancellation/interruption, auto rental CDW, purchase & extended warranty protection" },
    ]],
  ["chase-freedom-unlimited", "Chase Freedom Unlimited", "Chase", 0, "Ultimate Rewards", 2, "#508cdb",
    { base: 1.5, categories: { Dining: 3 }, merchantRates: [{ pattern: "Chase Travel", rate: 5 }, { pattern: "CVS", rate: 3 }, { pattern: "Walgreens", rate: 3 }] },
    [], [
      { name: "Unlimited 1.5% base cash back", category: "Rewards", detail: "1.5% on all non-bonus purchases; transfers to Ultimate Rewards with Sapphire" },
      { name: "Travel & purchase protections", category: "Protection", detail: "Trip cancellation/interruption, auto rental CDW, purchase & extended warranty protection" },
    ]],
  ["capital-one-quicksilver", "Capital One Quicksilver", "Capital One", 0, "Cash Back", 1, "#8195a9",
    { base: 1.5, merchantRates: [{ pattern: "Capital One Entertainment", rate: 5 }] },
    [], [
      { name: "5% Capital One Travel & Entertainment", category: "Rewards", detail: "Unlimited 5% back on hotels, vacation rentals, rental cars & activities via Capital One Travel and Entertainment" },
      { name: "No foreign transaction fees", category: "Fees", detail: "No foreign transaction fees on international purchases" },
      { name: "Extended warranty & travel coverage", category: "Protection", detail: "Extended warranty protection and travel accident insurance" },
    ]],
  ["apple-card", "Apple Card", "Goldman Sachs Bank USA", 0, "Daily Cash", 1, "#d2d5df",
    { base: 1, merchantRates: [{ pattern: "Apple Store", rate: 3 }, { pattern: "Apple Pay", rate: 2 }] },
    [], [
      { name: "3% Daily Cash partners", category: "Rewards", detail: "3% at Apple and via Apple Pay at Uber, Walgreens, Duane Reade, Exxon/Mobil, Ace Hardware, Booking.com & ChargePoint" },
      { name: "Booking.com & Uber One partner offers", category: "Travel", detail: "2% Booking.com travel credits (stacks with 3% Daily Cash) and 6-month Uber One trial" },
      { name: "No fees & Daily Cash Savings", category: "Fees", detail: "No annual, late, or foreign transaction fees; Daily Cash auto-deposits to Savings or Apple Cash" },
    ]],
  ["chase-amazon-prime", "Chase Amazon Prime Card", "Chase", 0, "Cash Back", 1, "#56a487",
    { base: 1, categories: { Dining: 2, Gas: 2 }, merchantRates: [{ pattern: "Amazon", rate: 5 }, { pattern: "Whole Foods", rate: 5 },
      { pattern: "Chase Travel", rate: 5 }, { pattern: "Prime Video", rate: 5 }, { pattern: "Transit", rate: 2 }] },
    [], [
      { name: "5% Amazon, Whole Foods & Chase Travel", category: "Rewards", detail: "Unlimited 5% back with Prime; 2% at restaurants, gas stations & local transit" },
      { name: "No foreign transaction fees", category: "Fees", detail: "No foreign transaction fees; daily rewards redemption at Amazon checkout" },
      { name: "Travel & purchase protections", category: "Protection", detail: "Extended warranty, purchase protection, baggage delay, lost luggage, travel accident & auto rental CDW" },
    ]],
  ["chase-sapphire-preferred", "Chase Sapphire Preferred", "Chase", 95, "Ultimate Rewards", 1.5, "#3b6e9e",
    { base: 1, categories: { Dining: 3, Travel: 2, Streaming: 3 }, merchantRates: [{ pattern: "Chase Travel", rate: 5 }] },
    [{ name: "Chase Travel hotel credit", amount: 50, cadence: "Annual", notes: "Eligible hotel stays purchased through Chase Travel each account anniversary year." }],
    [{ name: "Online grocery bonus", category: "Rewards", detail: "3× on eligible online groceries, excluding Target, Walmart and wholesale clubs." },
      { name: "Anniversary bonus", category: "Rewards", detail: "10% of the previous year's purchase dollars in bonus points." }]],
  ["amex-platinum", "Amex Platinum", "American Express", 895, "Membership Rewards", 2, "#969da6",
    { base: 1, merchantRates: [{ pattern: "Airlines", rate: 5 }, { pattern: "Amex Travel prepaid hotel", rate: 5 }] },
    [{ name: "Prepaid hotel credit", amount: 600, cadence: "Semiannual", notes: "Up to $300 per half-year for eligible prepaid Fine Hotels + Resorts or The Hotel Collection bookings through Amex Travel." },
      { name: "Airline incidental fee credit", amount: 200, cadence: "Annual", notes: "Eligible incidental fees with your chosen qualifying airline." },
      { name: "Digital entertainment credit", amount: 300, cadence: "Monthly", notes: "Up to $25 a month on eligible subscriptions; enrollment required." }],
    [{ name: "Airport lounge access", category: "Travel", detail: "Access eligible Global Lounge Collection locations; guest and visit limits vary." },
      { name: "Eligible airfare", category: "Rewards", detail: "5× on flights booked directly or through Amex Travel, up to $500,000 per calendar year." }]],
  ["amex-blue-cash-preferred", "Amex Blue Cash Preferred", "American Express", 95, "Cash Back", 1, "#255285",
    { base: 1, categories: { Groceries: 6, Streaming: 6, Gas: 3, Transit: 3 } },
    [{ name: "Disney streaming credit", amount: 120, cadence: "Monthly", notes: "Up to $10 a month on eligible subscriptions after enrollment." }],
    [{ name: "U.S. supermarket rewards", category: "Rewards", detail: "6% on up to $6,000 per year at U.S. supermarkets, then 1%; excludes superstores and warehouse clubs." },
      { name: "Eligible streaming and transit", category: "Rewards", detail: "6% on select U.S. streaming subscriptions and 3% on eligible transit and U.S. gas stations." }]],
  ["capital-one-venture-x", "Capital One Venture X", "Capital One", 395, "Capital One Miles", 1.5, "#324c67",
    { base: 2, merchantRates: [{ pattern: "Capital One Travel hotel", rate: 10 }, { pattern: "Capital One Travel rental car", rate: 10 }, { pattern: "Capital One Travel flight", rate: 5 }] },
    [{ name: "Capital One Travel credit", amount: 300, cadence: "Annual", notes: "Apply to eligible bookings through Capital One Travel." }],
    [{ name: "Anniversary miles", category: "Rewards", detail: "10,000 bonus miles every account anniversary." },
      { name: "Airport lounge access", category: "Travel", detail: "Access to eligible Capital One and Priority Pass lounges; guest access may cost extra." }]],
  ["capital-one-savor", "Capital One Savor", "Capital One", 0, "Cash Back", 1, "#a65a38",
    { base: 1, categories: { Dining: 3, Groceries: 3, Entertainment: 3, Streaming: 3 }, merchantRates: [{ pattern: "Capital One Entertainment", rate: 8 }, { pattern: "Capital One Travel hotel", rate: 5 }, { pattern: "Capital One Travel rental car", rate: 5 }] },
    [], [{ name: "Grocery rewards", category: "Rewards", detail: "3% at eligible grocery stores, excluding superstores like Walmart and Target." }]],
  ["citi-double-cash", "Citi Double Cash", "Citi", 0, "ThankYou Points", 1, "#3392a2",
    { base: 2, merchantRates: [{ pattern: "Citi Travel hotel", rate: 5 }, { pattern: "Citi Travel rental car", rate: 5 }, { pattern: "Citi Travel attraction", rate: 5 }] },
    [], [{ name: "Two stages of rewards", category: "Rewards", detail: "Earn 1 point per dollar when you buy and another when you pay for those purchases." }]],
  ["citi-custom-cash", "Citi Custom Cash", "Citi", 0, "ThankYou Points", 1, "#418bcd",
    { base: 1 }, [], [{ name: "Top eligible category", category: "Rewards", detail: "5 points per dollar in your highest eligible spending category on up to $500 each billing cycle, then 1. The estimate uses the guaranteed base rate." }]],
  ["wells-fargo-active-cash", "Wells Fargo Active Cash", "Wells Fargo", 0, "Cash Back", 1, "#a74848",
    { base: 2 }, [], [{ name: "Cell phone protection", category: "Protection", detail: "Up to $600 per eligible claim, less a $25 deductible, when you pay your monthly phone bill with the card." }]],
  ["discover-it-cash-back", "Discover it Cash Back", "Discover", 0, "Cash Back", 1, "#ba662d",
    { base: 1 }, [], [{ name: "Rotating cash back", category: "Rewards", detail: "5% in quarterly categories after activation, up to the quarterly maximum; 1% elsewhere. Set a quarterly category to reflect an activated offer." },
      { name: "Cashback Match", category: "Rewards", detail: "Discover matches all cash back earned in the first year for eligible new cardmembers." }]],
];

export const cardCatalog: CardTemplate[] = definitions.map(
  ([slug, name, issuer, annual_fee, points_currency, cpp_cents, color, earning_rules, credits, perks]) => ({
    slug, name, issuer, annual_fee, points_currency, cpp_cents, color, earning_rules,
    statement_credits: credits.map(credit => ({ ...credit, used: 0 })), perks,
  }),
);

const templates = new Map(cardCatalog.map(template => [template.slug, template]));

export function findCardTemplate(slug: string) {
  return templates.get(slug);
}
