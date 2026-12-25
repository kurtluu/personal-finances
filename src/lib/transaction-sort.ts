export type SortKey = "date" | "merchant" | "amount";
export type TransactionSort = { key: SortKey; direction: "asc" | "desc" };

export const defaultSort: TransactionSort = { key: "date", direction: "desc" };

export function nextSort(current: TransactionSort, key: SortKey): TransactionSort {
  if (current.key === key) return { key, direction: current.direction === "asc" ? "desc" : "asc" };
  return { key, direction: key === "merchant" ? "asc" : "desc" };
}

type SortableRow = { date: string; merchant_name: string; amount: number };

const compare: Record<SortKey, (a: SortableRow, b: SortableRow) => number> = {
  date: (a, b) => a.date.localeCompare(b.date),
  merchant: (a, b) => a.merchant_name.localeCompare(b.merchant_name, "en-US", { sensitivity: "base" }),
  amount: (a, b) => a.amount - b.amount,
};

// Ties keep the order rows arrive in (newest first).
export function sortTransactions<T extends SortableRow>(rows: T[], { key, direction }: TransactionSort): T[] {
  const sign = direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => sign * compare[key](a, b));
}
