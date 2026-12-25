export const assetTypes = [
  ["cash", "Cash"], ["checking", "Checking"], ["savings", "Savings"], ["investment", "Investment"],
  ["property", "Property"], ["other_asset", "Other asset"],
] as const;

export const liabilityTypes = [
  ["loan", "Loan"], ["credit", "Credit card"], ["other_liability", "Other liability"],
] as const;

const assets = new Set<string>(assetTypes.map(([type]) => type));
const liabilities = new Set<string>(liabilityTypes.map(([type]) => type));

export const isLiability = (type: string) => liabilities.has(type);
export const isAccountType = (type: string) => assets.has(type) || isLiability(type);
