import { numberFrom, parseDate, skipLabels, type SkippedRows } from "./csv-parse";

export const maxPdfSize = 5_000_000;

type StatementRow = { row: number; date: string; description: string; amount: number };
export type StatementPreview = { rows: StatementRow[]; skippedReasons: SkippedRows[]; ignoredLines: number };

const month = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
const monthFirst = `${month}\\.?\\s+\\d{1,2}(?:(?:,\\s*|\\s+)\\d{4})?`;
const dayFirst = `\\d{1,2}[- ]${month}\\.?(?:[- ]\\d{4})?`;
const datePattern = `(?:\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}|\\d{1,2}/\\d{1,2}(?:/(?:\\d{4}|\\d{2}))?|${monthFirst}|${dayFirst})`;
const leadingDate = new RegExp(`^(${datePattern})(?=\\s|$)`, "i");
const period = new RegExp(`(${datePattern})\\s*(?:[–—-]|to|through)\\s*(${datePattern})(?![a-z0-9/])`, "i");
const closing = new RegExp(`(?:closing date|statement (?:date|ending)|period end(?:ing)?|cycle end(?:ing)?)\\s*:?\\s*(${datePattern})(?![a-z0-9/])`, "i");
const money = "(?:\\(\\s*\\$?\\s*[\\d,]+\\.\\d{2}\\s*\\)|[+−-]?\\s*\\$?\\s*[+−-]?[\\d,]+\\.\\d{2}(?:[-−])?)(?:\\s*(?:CR|DR))?";
const trailingAmount = new RegExp(`(?:^|\\s)(${money})$`, "i");
const summaryLine = /^(?:(?:opening|beginning|ending|closing|previous|new|daily)(?: account)? balance\b|balance (?:forward|brought forward|as of)\b|(?:sub)?total(?=\s+[$+−(\d-]|$)|total (?:deposits|withdrawals|payments|purchases|fees|interest|transactions)\b)/i;

function dateToken(value: string, year?: number) {
  const normalized = value.replace(new RegExp(`(${month})\\.?`, "i"), name => name.slice(0, 3))
    .replace(/^(\d{1,2})[ -]([a-z]{3})(?:[ -](\d{4}))?$/i, (_, day, name, year) => `${name} ${day}${year ? ` ${year}` : ""}`);
  const explicit = parseDate(normalized);
  if (explicit || !year || !/^(?:\d{1,2}\/\d{1,2}|[a-z]{3}\s+\d{1,2})$/i.test(normalized)) return explicit;
  return parseDate(`${normalized}${normalized.includes("/") ? "/" : " "}${year}`);
}

function statementDates(lines: string[]) {
  let end: string | undefined;
  let start: string | undefined;
  for (const line of lines) {
    const range = period.exec(line);
    if (range) {
      const explicitStart = dateToken(range[1]);
      const explicitEnd = dateToken(range[2]);
      if (explicitEnd) {
        const year = Number(explicitEnd.slice(0, 4));
        const candidate = dateToken(range[1], year);
        if (candidate) return { start: !explicitStart && candidate > explicitEnd ? dateToken(range[1], year - 1) : candidate, end: explicitEnd };
      }
      if (explicitStart && !explicitEnd) {
        const year = Number(explicitStart.slice(0, 4));
        const candidate = dateToken(range[2], year);
        if (candidate) { start = explicitStart; end = candidate < start ? dateToken(range[2], year + 1) : candidate; }
      }
    }
    const close = closing.exec(line);
    if (close) end ??= dateToken(close[1]);
  }
  return { start, end };
}

function transactionDate(token: string, { start, end }: ReturnType<typeof statementDates>) {
  const explicit = dateToken(token);
  if (explicit || !end) return explicit;
  const year = Number(end.slice(0, 4));
  for (const candidateYear of [year, year - 1]) {
    const candidate = dateToken(token, candidateYear);
    if (candidate && candidate <= end && (!start || candidate >= start)) return candidate;
  }
}

function amountFrom(value: string) {
  const raw = value.replace(/−/g, "-").replace(/\s*(?:CR|DR)$/i, "").replace(/\s*-$/, "").trim();
  const amount = numberFrom(raw.replace(/-\s*\$/, "-$").replace(/\$\s*-/, "-$"));
  if (/CR$|-$/i.test(value.replace(/−/g, "-"))) return -Math.abs(amount);
  return amount;
}

export function statementAmount(amount: number, flipSign: boolean) {
  return flipSign ? -amount : amount;
}

export function parseStatement(rawLines: string[]): StatementPreview {
  const lines = rawLines.map(line => line.normalize("NFKC").trim());
  const dates = statementDates(lines);
  const rows: StatementRow[] = [];
  const groups = new Map<SkippedRows["reason"], SkippedRows>();
  const skip = (row: number, reason: SkippedRows["reason"], detail: string) => {
    let group = groups.get(reason);
    if (!group) {
      group = { reason, label: skipLabels[reason], count: 0, samples: [] };
      groups.set(reason, group);
    }
    group.count++;
    if (group.samples.length < 5) group.samples.push({ row, detail: detail.length > 160 ? `${detail.slice(0, 159)}…` : detail });
  };
  let ignoredLines = 0;
  let runningBalance = false;
  let cardCredits = false;

  lines.forEach((line, index) => {
    if (!line) return;
    const first = leadingDate.exec(line);
    if (!first || period.test(line)) {
      if (/\bdate\b.*\b(?:description|details|payee|transaction)\b.*\b(?:amount|balance)\b/i.test(line)) {
        runningBalance = /\bbalance\b/i.test(line);
      }
      if (/^(?:payments(?:\s+and\s+(?:other\s+)?credits)?|credits(?:\s+and\s+adjustments)?)(?:\s*\(continued\))?$/i.test(line)) cardCredits = true;
      if (/^(?:(?:new )?purchases(?:\s+and\s+(?:other\s+)?(?:charges|debits))?|(?:new )?charges|fees(?: charged)?|interest(?: charged)?|transactions|cash advances)(?:\s*\(continued\))?$/i.test(line)) {
        cardCredits = false;
      }
      ignoredLines++;
      return;
    }
    const row = index + 1;
    const body = line.slice(first[0].length).trim();
    const second = leadingDate.exec(body);
    const details = second ? body.slice(second[0].length).trim() : body;
    if (summaryLine.test(details)) { ignoredLines++; return; }
    const date = transactionDate(first[1], dates);
    if (!date) { skip(row, "invalid_date", line); return; }
    const lastAmount = trailingAmount.exec(details);
    const amountMatch = runningBalance && lastAmount ? trailingAmount.exec(details.slice(0, lastAmount.index).trimEnd()) : lastAmount;
    const description = amountMatch ? details.slice(0, amountMatch.index).trim() : "";
    const amount = amountMatch ? amountFrom(amountMatch[1]) : NaN;
    if (!description || !Number.isFinite(amount)) { skip(row, "invalid_amount", line); return; }
    if (!amount) { skip(row, "zero_amount", line); return; }
    rows.push({ row, date, description, amount: cardCredits ? -Math.abs(amount) : amount });
  });
  return { rows, skippedReasons: [...groups.values()], ignoredLines };
}
