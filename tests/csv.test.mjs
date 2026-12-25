import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/lib/csv-parse.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext } });
const { detectCsvMapping, parseCsv, previewCsv, readCsvMapping } = await import("data:text/javascript," + encodeURIComponent(outputText));

test("detects single and split mappings and previews exactly five rows", () => {
  assert.deepEqual(detectCsvMapping(["Reference", "Date & Time", "Merchant_Name", "Amount (USD)", "Group", "State"]), {
    amountMode: "single", flipSign: false, id: 0, date: 1, merchant: 2, amount: 3, category: 4, status: 5,
  });
  const rows = parseCsv([
    "Posting Date,Payee,Money Out,Money In,Type",
    "2027/3/1,Coffee,-12.50,,Dining",
    "3/2/27,Payroll,,1000,Income",
    "2027-03-03,Blank,,,",
    "2027-03-04,Invalid,x,5,",
    "2027-03-05,Zero,5,5,",
    "2027-03-06,Not previewed,1,,",
  ].join("\n"));
  const mapping = readCsvMapping(undefined, rows[0].values);
  assert.deepEqual(mapping, { amountMode: "split", flipSign: false, date: 0, merchant: 1, debit: 2, credit: 3, category: 4 });
  const preview = previewCsv(rows, mapping);
  assert.equal(preview.length, 5);
  assert.deepEqual(preview.slice(0, 2).map(({ date, merchant, amount, category }) => [date, merchant, amount, category]), [
    ["2027-03-01", "Coffee", 12.5, "Dining"], ["2027-03-02", "Payroll", -1000, "Income"],
  ]);
  assert.deepEqual(preview.slice(2).map(row => row.issue.reason), ["invalid_amount", "invalid_amount", "zero_amount"]);
  assert.equal(previewCsv(rows, { ...mapping, flipSign: true })[0].amount, -12.5);
  assert.deepEqual(previewCsv(rows.slice(0, 1), mapping), []);
});
