import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/lib/categories.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } });
const { categories, categoryColor, detectCategory, detectKnownCategory, isAIUsageCharge } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);

test("spending categories have distinct colors tied to their names", () => {
  const spending = categories.filter(category => category !== "Income" && category !== "Transfer");
  const colors = spending.map(categoryColor);
  assert.equal(new Set(colors).size, spending.length);
  assert.equal(categoryColor("Dining"), "#34d399");
  assert.equal(categoryColor("  DINING  "), categoryColor("Dining"));
  assert.equal(categoryColor("Groceries"), "#818cf8");
  assert.equal(categoryColor(" fitness "), "#a3e635");
  assert.ok(spending.includes("Festivals/Shows"));
  assert.equal(categoryColor(" festivals/shows "), "#c084fc");
  assert.ok(spending.includes("AI"));
  assert.equal(categoryColor(" ai "), "#22d3ee");
  assert.ok(spending.includes("Education"));
  assert.equal(categoryColor(" education "), "#facc8a");
});

test("AI subscriptions and API charges map from merchant names and payment memos", () => {
  for (const descriptor of [
    "ChatGPT", "ChatGPT Plus", "ChatGPT Pro", "CHATGPT API", "OPENAI *API CREDITS",
    "ClaudeCode", "Claude Code", "Claude", "ANTHROPIC*CLAUDE", "Claude.ai Pro",
    "Cursor", "CURSOR.COM *PRO", "CURSOR, AI POWERED IDE", "Cursor AI-powered IDE", "Cursor,AI-powered IDE",
    "GitHub Copilot", "GITHUB*COPILOT", "Perplexity",
    "Midjourney", "Windsurf", "Cognition", "Devin", "COGNITION *DEVIN",
    "xAI", "Grok", "X.AI *GROK", "ElevenLabs", "Replicate", "Runway", "RUNWAYML.COM",
    "Suno", "Hugging Face", "IDEOGRAM.AI",
  ]) {
    assert.equal(detectKnownCategory(descriptor, 20, "GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE"), "AI", descriptor);
    assert.equal(detectKnownCategory("Card purchase", 20, "", `PADDLE *${descriptor} Purchase`), "AI", descriptor);
  }
});

test("AI usage detection distinguishes usage credits from credit card purchases", () => {
  assert.equal(isAIUsageCharge("ChatGPT Plus", "Credit Card Purchase"), false);
  assert.equal(isAIUsageCharge("ChatGPT Plus", ""), false);
  assert.equal(isAIUsageCharge("Replicate Credit", "Card Purchase"), true);
  assert.equal(isAIUsageCharge("Replicate", "API Credits - Credit Card Purchase"), true);
});

test("AI classifier avoids unrelated merchants and defers to non-spending hints", () => {
  for (const descriptor of [
    "", "NotAnthropic", "ChatGPTExample", "Open Air Market", "Cursor Electronics", "Cursor, AI Powered Tools", "Cursor, Electronics",
    "GitHub", "Copilot Car Insurance", "Windsurf Hawaii", "Cognition Learning Center",
    "Devin's Hardware", "Suno Sushi", "Runway Fashion", "Runway Cafe", "Claude's Diner",
    "Replicate Printing", "Stripe", "API Credits",
  ]) {
    assert.notEqual(detectKnownCategory(descriptor, 20), "AI", descriptor);
  }
  assert.equal(detectKnownCategory("", 20), undefined);
  assert.equal(detectKnownCategory("OpenAI", 20, "TRANSFER_OUT"), "Transfer");
  assert.equal(detectKnownCategory("Anthropic", -20, "INCOME_WAGES"), "Income");
  assert.equal(detectKnownCategory("ChatGPT", -20, "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT"), "Transfer");
});

test("course and interview-prep merchants override generic Plaid categories", () => {
  for (const descriptor of [
    "Hellointerview", "Hello Interview", "GreatFrontEnd", "Great Front End", "FAANG - Tech Leads Resume Handbook",
    "Udemy React", "Udemy TS", "UDEMY*PYTHON", "UdemyPython", "LinkedIn Premium", "LINKEDIN *PREMIUM", "BCtCi",
    "Beyond Cracking the Coding Interview", "Mastering Behavioral Interviews", "Mastering Behavorial Interviews",
    "LeetCode", "NeetCode", "Educative", "ByteByteGo", "Coursera", "Frontend Masters", "AlgoExpert",
  ]) {
    assert.equal(detectCategory(descriptor, 50, "GENERAL_MERCHANDISE"), "Education", descriptor);
  }
  assert.equal(detectKnownCategory("Card Purchase", -25, "GENERAL_MERCHANDISE", "PAYPAL *UDEMY REFUND"), "Education");
  assert.equal(detectKnownCategory("Udemy", 25, "TRANSFER_OUT"), "Transfer");
  assert.equal(detectKnownCategory("Coursera", -25, "INCOME_WAGES"), "Income");
  for (const descriptor of ["", "LinkedIn Ads", "Tech Leads Consulting", "MyUdemy", "Great Front Endurance"]) {
    assert.equal(detectKnownCategory(descriptor, 50, "GENERAL_MERCHANDISE"), undefined, descriptor);
  }
});

test("unrecognized merchants fall back to Shopping unless a category hint matches", () => {
  assert.equal(detectCategory("Independent Gym", 125, "MEDICAL_OTHER_MEDICAL"), "Health");
  assert.equal(detectCategory("Independent Gym", 125), "Shopping");
  assert.equal(detectCategory("", 125), "Shopping");
});

test("non-spending, blank and unknown categories use a neutral color", () => {
  for (const category of ["Income", "Transfer", "", "Unknown"]) {
    assert.equal(categoryColor(category), "#a1a1aa");
  }
});

test("generic entertainment hints do not force a specific event category", () => {
  assert.equal(detectCategory("Box Office", 100, "ENTERTAINMENT_MUSIC_AND_AUDIO"), "Entertainment");
  assert.equal(detectCategory("Box Office", 100, "TRANSFER_OUT"), "Transfer");
  assert.equal(detectCategory("Box Office", -100, "INCOME_WAGES"), "Income");
  assert.equal(detectKnownCategory("Box Office", 100), undefined);
});
