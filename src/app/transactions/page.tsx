import { monthOf } from "@/lib/api";
import { isCalendarYear, transactionRange } from "@/lib/transaction-ranges";
import Transactions from "./transactions";

export default async function TransactionsPage({ searchParams }: { searchParams: Promise<{ category?: string | string[]; month?: string | string[]; range?: string | string[]; year?: string | string[]; includeHidden?: string | string[] }> }) {
  const { category, month, range, year, includeHidden } = await searchParams;
  let initialPeriod: string | undefined;
  if (typeof year === "string" && month === undefined && range === undefined && isCalendarYear(year)) {
    initialPeriod = year;
  } else if (typeof range === "string" && month === undefined && year === undefined) {
    initialPeriod = transactionRange(range)?.value;
  } else if (typeof month === "string" && range === undefined && year === undefined) {
    try { initialPeriod = monthOf(month); } catch { /* Ignore invalid month links. */ }
  }
  const initialIncludeHidden = typeof includeHidden === "string" && ["true", "1"].includes(includeHidden);
  return <Transactions key={JSON.stringify([category, initialPeriod, initialIncludeHidden])} initialCategory={typeof category === "string" ? category : ""} initialPeriod={initialPeriod} initialIncludeHidden={initialIncludeHidden} />;
}
