import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import ts from "typescript";
import { statementPdf } from "./statement-fixture.mjs";

const require = createRequire(import.meta.url);
const modules = new Map();
function load(name) {
  if (!modules.has(name)) {
    const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), "utf8");
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext },
    });
    const exports = {};
    new Function("require", "exports", outputText)(path => path.startsWith("./") ? load(path.slice(2)) : require(path), exports);
    modules.set(name, exports);
  }
  return modules.get(name);
}
const { parseStatement, statementAmount, maxPdfSize } = load("pdf-parse");
const { extractStatementLines } = load("pdf-text");
const values = rows => rows.map(({ date, description, amount }) => [date, description, amount]);

test("parses Apple Card dates and uses payment/refund signs", () => {
  const { rows } = parseStatement([
    "Apple Card", "December 1 – December 31, 2026", "Payments",
    "Dec 4 Payment received $50.00", "Transactions", "Dec 5 Coffee Cafe $7.25", "Dec 6 Returned item $32.50 CR",
  ]);
  assert.deepEqual(values(rows), [
    ["2026-12-04", "Payment received", -50], ["2026-12-05", "Coffee Cafe", 7.25], ["2026-12-06", "Returned item", -32.5],
  ]);
});

test("parses Chase two-date columns with a closing date and Dec/Jan rollover", () => {
  const { rows } = parseStatement([
    "Closing Date: 01/13/27", "PAYMENTS AND OTHER CREDITS", "12/31 01/02 Payment Thank You -50.00",
    "PURCHASES", "01/02 01/03 SHELL STATION 43.20", "01/04 Total Wine 12.00",
  ]);
  assert.deepEqual(values(rows), [
    ["2026-12-31", "Payment Thank You", -50], ["2027-01-02", "SHELL STATION", 43.2], ["2027-01-04", "Total Wine", 12],
  ]);
});

test("parses Amex credits, purchases, parentheses, and year-bearing dates", () => {
  const { rows } = parseStatement([
    "Payments and Credits", "12/20/26 MOBILE PAYMENT - THANK YOU 500.00",
    "New Charges", "12/21/26 COFFEE SHOP 10.05", "22-Dec-2026 SHOP RETURN ($14.05)", "2026-12-23 GROCERY $24.90-",
  ]);
  assert.deepEqual(values(rows), [
    ["2026-12-20", "MOBILE PAYMENT - THANK YOU", -500], ["2026-12-21", "COFFEE SHOP", 10.05],
    ["2026-12-22", "SHOP RETURN", -14.05], ["2026-12-23", "GROCERY", -24.9],
  ]);
});

test("uses statement period, discards running balances, and preserves raw signs for review", () => {
  const { rows, ignoredLines } = parseStatement([
    "Bank of America Checking", "12/19/2026 to 01/18", "Date Description Amount Balance",
    "12/19 Beginning balance $15.00", "12/24 Corner Store -$4.50 $10.50",
    "01/05 Direct Deposit $1,000.00 $1,010.50", "01/18 Ending balance $1,010.50",
  ]);
  assert.deepEqual(values(rows), [["2026-12-24", "Corner Store", -4.5], ["2027-01-05", "Direct Deposit", 1000]]);
  assert.deepEqual(rows.map(row => statementAmount(row.amount, true)), [4.5, -1000]);
  assert.deepEqual(rows.map(row => statementAmount(row.amount, false)), [-4.5, 1000]);
  assert.equal(ignoredLines, 5);
});

test("reports invalid and unparseable rows, caps samples, and handles empty input", () => {
  const { rows, skippedReasons, ignoredLines } = parseStatement([
    "A heading", "", "02/30/2027 Invalid 12.25", "02/05 Missing statement year 12.25",
    ...Array(7).fill("02/05/2027 No usable amount"), "02/07/2027 Zero $0.00",
  ]);
  assert.deepEqual(rows, []);
  assert.equal(ignoredLines, 1);
  assert.deepEqual(skippedReasons.map(group => [group.reason, group.count, group.samples.map(sample => sample.row)]), [
    ["invalid_date", 2, [3, 4]], ["invalid_amount", 7, [5, 6, 7, 8, 9]], ["zero_amount", 1, [12]],
  ]);
  assert.deepEqual(parseStatement([]), { rows: [], skippedReasons: [], ignoredLines: 0 });
});

test("extracts PDF text by position even when cells are drawn out of order", async () => {
  const lines = await extractStatementLines(statementPdf([
    "Statement Date: January 19, 2027",
    [[500, "$12.50"], [100, "Coffee Shop"], [50, "01/13"]],
  ]));
  assert.deepEqual(lines, ["Statement Date: January 19, 2027", "01/13 Coffee Shop $12.50"]);
  assert.deepEqual(values(parseStatement(lines).rows), [["2027-01-13", "Coffee Shop", 12.5]]);
});

test("rejects empty, invalid, unreadable, and oversized PDFs", async () => {
  await assert.rejects(extractStatementLines(statementPdf([])), /No selectable text/);
  await assert.rejects(extractStatementLines(Buffer.from("not a PDF")), /valid PDF/);
  await assert.rejects(extractStatementLines(Buffer.from("%PDF-1.4\n")), /Could not read/);
  await assert.rejects(extractStatementLines(new Uint8Array(maxPdfSize + 1)), { status: 413 });
});
