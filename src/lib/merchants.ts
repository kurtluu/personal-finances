export function normalizeMerchantName(name: string): string {
  return /^\s*apple(?:\s+(?:store|retail)\b|\.com\/us(?=$|[\s(/]))/i.test(name)
    ? "Apple Store"
    : name;
}
