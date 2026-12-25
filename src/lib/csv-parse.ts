export const accountTypes = ["credit", "checking", "savings", "cash"] as const;
export const maxCsvSize = 5_000_000;

export const skipLabels = {
  duplicate: "Duplicate transaction",
  invalid_date: "Invalid date",
  invalid_amount: "Invalid or blank amount",
  zero_amount: "Zero amount",
  pending_status: "Pending or incomplete status",
};

export type SkipReason = keyof typeof skipLabels;
export type SkippedRows = { reason: SkipReason; label: string; count: number; samples: { row: number; detail: string }[] };
type CsvRow = { row: number; values: string[] };
type RowIssue = { reason: Exclude<SkipReason, "duplicate">; detail: string };

export class CsvInputError extends Error {}

export function parseCsv(text: string): CsvRow[] {
  const rows: CsvRow[] = [];
  let values: string[] = [];
  let field = "";
  let quoted = false;
  let closedQuote = false;
  let line = 1;
  let row = 1;
  const finishField = () => { values.push(field.trim()); field = ""; closedQuote = false; };
  const finishRow = () => { finishField(); if (values.some(Boolean)) rows.push({ row, values }); values = []; };
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const char = text[i];
    const newline = char === "\n" || char === "\r";
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (char === '"') { quoted = false; closedQuote = true; }
      else {
        field += char;
        if (newline && !(char === "\r" && text[i + 1] === "\n")) line++;
      }
    } else if (char === ",") finishField();
    else if (newline) {
      if (char === "\r" && text[i + 1] === "\n") i++;
      finishRow();
      row = ++line;
    } else if (char === '"' && !field.trim() && !closedQuote) {
      field = "";
      quoted = true;
    } else if (closedQuote ? !/\s/.test(char) : char === '"') throw new CsvInputError("Invalid CSV quoting.");
    else if (!closedQuote) field += char;
  }
  if (quoted) throw new CsvInputError("Unclosed quote in CSV.");
  finishRow();
  return rows;
}

const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export function parseDate(value: string) {
  const iso = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})(?=$|[Tt\s])/.exec(value);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})(?=$|\s)/.exec(value);
  const short = /^(\d{1,2})-([a-z]{3})-(\d{4})$/i.exec(value);
  const long = /^([a-z]{3})\s+(\d{1,2}),?\s+(\d{4})$/i.exec(value);
  const monthOf = (name: string) => String(months.indexOf(name.toLowerCase()) + 1);
  const parts = iso ? [iso[1], iso[3], iso[4]] :
    us ? [us[3].length === 2 ? "20" + us[3] : us[3], us[1], us[2]] :
    short ? [short[3], monthOf(short[2]), short[1]] :
    long ? [long[3], monthOf(long[1]), long[2]] : undefined;
  if (!parts) return;
  const date = parts.map(part => part.padStart(2, "0")).join("-");
  const d = new Date(`${date}T00:00:00Z`);
  if (!Number.isNaN(d.getTime()) && d.toISOString().startsWith(date)) return date;
}

export function numberFrom(value: string) {
  const raw = value.replace(/[$,\s]/g, "").replace(/^\((.*)\)$/, "-$1");
  return /^[+-]?(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(raw) && Number.isFinite(Number(raw)) ? Number(raw) : NaN;
}

const headerAliases = {
  date: ["date", "transaction date", "trans date", "post date", "posting date", "datetime", "transaction datetime", "timestamp", "date time"],
  merchant: ["merchant", "merchant name", "description", "transaction description", "payee", "name", "memo", "details"],
  amount: ["amount", "amount usd", "transaction amount", "total", "total amount"],
  debit: ["debit", "withdrawal", "outflow", "charge", "money out"],
  credit: ["credit", "deposit", "inflow", "payment", "money in"],
  category: ["category", "type", "group"],
  status: ["status", "state"],
  id: ["id", "transaction id", "reference"],
};
export type MappingColumn = keyof typeof headerAliases;
export type CsvMapping = Partial<Record<MappingColumn, number>> & { amountMode: "single" | "split"; flipSign: boolean };

export function detectCsvMapping(headers: string[]): CsvMapping {
  const normalized = headers.map(header => header.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim());
  const mapping: CsvMapping = { amountMode: "single", flipSign: false };
  for (const key of Object.keys(headerAliases) as MappingColumn[]) {
    const index = headerAliases[key].map(alias => normalized.indexOf(alias)).find(index => index !== -1);
    if (index !== undefined) mapping[key] = index;
  }
  if (mapping.debit !== undefined && mapping.credit !== undefined) mapping.amountMode = "split";
  return mapping;
}

export function activeCsvColumns(mode: CsvMapping["amountMode"]): MappingColumn[] {
  return ["date", "merchant", ...(mode === "split" ? ["debit", "credit"] as const : ["amount"] as const), "category", "status", "id"];
}

export function readCsvMapping(input: unknown, headers: string[]): CsvMapping {
  if (input !== undefined && (!input || typeof input !== "object" || Array.isArray(input))) {
    throw new CsvInputError("Choose a valid CSV column mapping.");
  }
  const raw: Record<string, unknown> = input === undefined ? detectCsvMapping(headers) : input as Record<string, unknown>;
  const { amountMode, flipSign = false } = raw;
  if ((amountMode !== "single" && amountMode !== "split") || typeof flipSign !== "boolean") {
    throw new CsvInputError("Choose a valid amount mode and sign setting.");
  }
  const mapping: CsvMapping = { amountMode, flipSign };
  const columns = activeCsvColumns(amountMode);
  const used = new Set<number>();
  for (const key of columns) {
    const index = raw[key];
    if (index === undefined && (key === "category" || key === "status" || key === "id")) continue;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= headers.length) {
      throw new CsvInputError("Choose columns for the date, merchant or description, and amount fields.");
    }
    if (used.has(index)) throw new CsvInputError("Choose a different column for each field.");
    used.add(index);
    mapping[key] = index;
  }
  return mapping;
}

const settledStatus = /^(complete|completed|settled|posted)$/i;
const bankSettledStatus = /^(cleared|paid|success|succeeded)$/i;

export function rowIssue(date: string | undefined, rawDate: string, amount: number, rawAmount: string, status: string, custom = false): RowIssue | undefined {
  if (!date) return { reason: "invalid_date", detail: rawDate ? `Unrecognized date: ${rawDate}` : "Date is blank." };
  if (!Number.isFinite(amount)) return { reason: "invalid_amount", detail: rawAmount ? `Could not read amount: ${rawAmount}` : "Amount is blank." };
  if (amount === 0) return { reason: "zero_amount", detail: "Amount is zero." };
  if (status && !settledStatus.test(status) && !(custom && bankSettledStatus.test(status))) {
    return { reason: "pending_status", detail: `Status: ${status}` };
  }
}

export function mapCsvRow(record: CsvRow, mapping: CsvMapping) {
  const value = (key: MappingColumn) => record.values[mapping[key] ?? -1] ?? "";
  const rawDate = value("date");
  const date = parseDate(rawDate);
  const debit = value("debit");
  const credit = value("credit");
  const split = mapping.amountMode === "split";
  const rawAmount = split ? (debit || credit ? `Debit: ${debit || "blank"}; Credit: ${credit || "blank"}` : "") : value("amount");
  const amount = (split ? (rawAmount ? Math.abs(numberFrom(debit || "0")) - Math.abs(numberFrom(credit || "0")) : NaN) : numberFrom(rawAmount))
    * (mapping.flipSign ? -1 : 1);
  const status = value("status");
  return {
    row: record.row, date, merchant: value("merchant"), amount, category: value("category"),
    id: value("id"), status, issue: rowIssue(date, rawDate, amount, rawAmount, status, true),
  };
}

export function previewCsv(rows: CsvRow[], mapping: CsvMapping) {
  return rows.slice(1, 6).map(row => mapCsvRow(row, mapping));
}
