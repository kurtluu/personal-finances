import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const loadPackage = createRequire(import.meta.url);
const root = new URL("../src/", import.meta.url);

function loadTransactions(activity, initialCategory = "", overrides = {}) {
  function loadSource(path) {
    const source = ["tsx", "ts"].map(extension => new URL(`${path}.${extension}`, root)).find(file => ts.sys.fileExists(file.pathname));
    assert.ok(source, path);
    const { outputText } = ts.transpileModule(readFileSync(source, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    });
    const commonJs = { exports: {} };
    const resolve = name => {
      if (name === "react" && overrides.hooks) return overrides.hooks;
      if (name === "@/components/shell") return { useFinance: () => ({ transactionsPeriod: { range: "all" }, refresh: overrides.refresh }) };
      if (name === "@/components/data") return { ...loadSource("components/data"), ...overrides.data, useResource: path => {
        if (!path.startsWith("transactions?")) return {};
        const query = new URLSearchParams(path.split("?")[1]);
        assert.equal(query.get("category"), initialCategory);
        overrides.onQuery?.(query);
        return activity;
      } };
      return name.startsWith("@/") ? loadSource(name.slice(2)) : loadPackage(name);
    };
    new Function("require", "module", "exports", outputText)(resolve, commonJs, commonJs.exports);
    return commonJs.exports;
  }
  return loadSource("app/transactions/transactions").default;
}

function renderTransactions(activity, initialCategory = "") {
  return renderToStaticMarkup(createElement(loadTransactions(activity, initialCategory), { initialCategory }));
}

function rowNumbers(html) {
  return [...html.matchAll(/<td role="cell" class="transaction-number">([^<]+)<\/td>[\s\S]*?<strong>([^<]+)<\/strong>/g)]
    .map(([, number, merchant]) => [number, merchant]);
}

const transactions = [[94, "Market"], [27, "Cafe"], [65, "Bistro"]].map(([id, merchant_name]) => ({
  id, merchant_name, date: "2026-12-01", category: id === 94 ? "Groceries" : "Dining", amount: 5, tags: [], reviewReasons: [], event_id: null,
}));

function loaded(rows) {
  return { data: { transactions: rows, accounts: [], totals: { count: rows.length, inflows: 0, outflows: rows.length * 5, net: rows.length * -5 } } };
}

test("Festivals/Shows is available in transaction filters and category edits", () => {
  const html = renderTransactions(loaded([{ ...transactions[0], category: "Festivals/Shows" }]), "Festivals/Shows");
  assert.match(html, /<option value="">All categories<\/option>.*?<option selected="">Festivals\/Shows<\/option>/);
  assert.match(html, /aria-label="Category for Market on 2026-12-01".*?<option selected="">Festivals\/Shows<\/option>/);
});

test("Education is available in transaction filters and category edits", () => {
  const html = renderTransactions(loaded([{ ...transactions[0], category: "Education" }]), "Education");
  assert.match(html, /<option value="">All categories<\/option>.*?<option selected="">Education<\/option>/);
  assert.match(html, /aria-label="Category for Market on 2026-12-01".*?<option selected="">Education<\/option>/);
});

test("the Transactions tab numbers rows in display order and restarts for a filtered result", () => {
  const all = renderTransactions(loaded(transactions));
  assert.match(all, /<th [^>]*scope="col"[^>]*aria-label="Row number">#<\/th>/);
  assert.deepEqual(rowNumbers(all), [["1", "Market"], ["2", "Cafe"], ["3", "Bistro"]]);
  const dining = renderTransactions(loaded(transactions.filter(row => row.category === "Dining")), "Dining");
  assert.deepEqual(rowNumbers(dining), [["1", "Cafe"], ["2", "Bistro"]]);
});

test("empty, loading and failed Transactions results show no row numbers", () => {
  for (const [activity, message] of [
    [loaded([]), "No transactions match these filters."],
    [{ ...loaded(transactions), loading: true }, "Loading financial data…"],
    [{ error: "Could not load transactions." }, "Could not load transactions."],
  ]) {
    const html = renderTransactions(activity);
    assert.ok(html.includes(message));
    assert.doesNotMatch(html, /transaction-number/);
    assert.doesNotMatch(html, /transaction-event/);
  }
});

test("the Pending tab queries across all dates and shows totals, status, empty state, and errors", () => {
  const pendingBadge = /<span class="badge">Pending<\/span>/;
  for (const [activity, expected] of [
    [loaded([{ ...transactions[0], is_pending: 1, is_transfer: 1 }]), "Matching transactions"],
    [loaded([]), "No pending transactions or transfers match these filters."],
    [{ error: "Could not load pending transactions." }, "Could not load pending transactions."],
  ]) {
    const state = [];
    let hook, query;
    const Component = loadTransactions(activity, "", {
      hooks: {
        useEffect() {},
        useState(initial) {
          const index = hook++;
          if (!(index in state)) state[index] = initial;
          return [state[index], next => { state[index] = next; }];
        },
      },
      onQuery: next => { query = next; },
    });
    const render = () => {
      hook = 0;
      return Component({ initialCategory: "" });
    };
    const initial = render();
    assert.equal(query.get("range"), "all");
    const tabs = initial.props.children.find(node => node?.props["aria-label"] === "Activity view").props.children;
    assert.deepEqual(tabs.map(tab => tab.props.children), ["Transactions", "Pending", "Needs Review", "Merchant Rules"]);
    tabs[1].props.onClick();
    const html = renderToStaticMarkup(render());
    assert.equal(query.get("pending"), "true");
    for (const key of ["month", "range", "year", "includeHidden", "includeReturned"]) assert.equal(query.has(key), false);
    assert.match(html, /aria-pressed="true">Pending<\/button>/);
    assert.match(html, /Pending Transactions &amp; Transfers/);
    assert.match(html, /Pending purchases, transfers, and credit card payments synced from Plaid across all dates\./);
    assert.doesNotMatch(html, /Show hidden CC payments|Show returned \/ excluded/);
    assert.ok(html.includes(expected));
    if (activity.data?.transactions.length) {
      assert.match(html, /<span class="badge">Transfer<\/span>/);
      assert.match(html, pendingBadge);
      assert.match(renderToStaticMarkup(initial), pendingBadge);
    }
    if (activity.error) assert.doesNotMatch(html, /No pending transactions/);
  }
});

test("event assignment and the assigned event link are in a separate Event column", () => {
  const activity = loaded([{ ...transactions[0], event_id: 7, event_name: "Ski weekend" }, transactions[1]]);
  activity.data.events = [{ id: 7, name: "Ski weekend", start_date: "2026-12-18" }];
  const html = renderTransactions(activity);
  assert.match(html, /<th role="columnheader" scope="col">Event<\/th>/);
  const merchants = [...html.matchAll(/<td role="cell" class="transaction-merchant">(.*?)<\/td>/g)];
  assert.equal(merchants.length, 2);
  for (const [, merchant] of merchants) assert.doesNotMatch(merchant, /<select|\/events\//);
  const cells = [...html.matchAll(/<td role="cell" class="transaction-event">(.*?)<\/td>/g)].map(([, cell]) => cell);
  assert.equal(cells.length, 2);
  assert.match(cells[0], /href="\/events\/7"/);
  assert.match(cells[0], /aria-label="Event for Market on 2026-12-01"/);
  assert.match(cells[0], /<option value="">No event<\/option><option value="7" selected="">Ski weekend \(Dec 18, 2026\)<\/option>/);
  assert.match(cells[1], /<option value="" selected="">Assign event…<\/option>/);
});

test("there is no event picker when no events are available", () => {
  const html = renderTransactions(loaded([transactions[0]]));
  assert.match(html, /<th role="columnheader" scope="col">Event<\/th>/);
  assert.match(html, /<td role="cell" class="transaction-event"><\/td>/);
});

function findEventPicker(node, label) {
  if (Array.isArray(node)) return node.map(child => findEventPicker(child, label)).find(Boolean);
  if (node?.type === "select" && node.props["aria-label"] === label) return node.props;
  return node?.props && findEventPicker(node.props.children, label);
}

test("assigning and unassigning update the existing rows before saving and restore the last assignment on failure", async () => {
  const activity = loaded(transactions);
  activity.data.demo = true;
  activity.data.events = [{ id: 7, name: "Ski weekend", start_date: "2026-12-18" }];
  const state = [];
  const requests = [];
  let hook, settle, refreshes = 0;
  const Component = loadTransactions(activity, "", {
    hooks: {
      useEffect() {},
      useState(initial) {
        const index = hook++;
        if (!(index in state)) state[index] = initial;
        return [state[index], next => { state[index] = typeof next === "function" ? next(state[index]) : next; }];
      },
    },
    refresh: () => { refreshes++; },
    data: { apiRequest: (...args) => {
      requests.push(args);
      return new Promise((resolve, reject) => { settle = { resolve, reject }; });
    } },
  });
  const render = () => {
    hook = 0;
    const tree = Component({ initialCategory: "" });
    return { picker: findEventPicker(tree, "Event for Market on 2026-12-01"), html: renderToStaticMarkup(tree) };
  };
  const select = value => render().picker.onChange({ target: { value } });
  const assertRows = () => assert.deepEqual(rowNumbers(render().html), [["1", "Market"], ["2", "Cafe"], ["3", "Bistro"]]);

  const assign = select("7");
  assert.equal(render().picker.value, 7);
  assert.match(render().html, /aria-label="View event: Ski weekend"/);
  assertRows();
  settle.resolve({ event_id: 7 });
  await assign;
  assert.equal(render().picker.value, 7);
  assert.match(render().html, /Transaction assigned to event\./);

  const failedRemoval = select("");
  assert.equal(render().picker.value, "");
  assert.doesNotMatch(render().html, /View event: Ski weekend/);
  assertRows();
  settle.reject(new Error("Could not save the event."));
  await failedRemoval;
  assert.equal(render().picker.value, 7);
  assert.match(render().html, /role="alert">Could not save the event\./);

  const remove = select("");
  settle.resolve({ event_id: null });
  await remove;
  assert.equal(render().picker.value, "");
  assert.match(render().html, /Transaction removed from event\./);
  assertRows();
  assert.equal(refreshes, 0);
  assert.deepEqual(requests, [7, null, null].map(event_id => ["transactions/94/event", "PATCH", { event_id, demo: true }]));
});

test("Transactions shows the default-off return filter and Restore but not Mark returned", () => {
  const html = renderTransactions(loaded([
    { ...transactions[0], is_returned: 1, return_pair_id: 77 },
    { ...transactions[1], is_returned: 1, return_pair_id: null },
    { ...transactions[2], is_returned: 0, return_pair_id: null },
  ]));
  assert.match(html, /<input type="checkbox"\/>Show returned \/ excluded/);
  assert.match(html, /Returned pair<\/span>/);
  assert.match(html, /Returned \/ excluded<\/span>/);
  assert.match(html, /aria-label="Restore Market on 2026-12-01">Restore/);
  assert.match(html, /aria-label="Restore Cafe on 2026-12-01">Restore/);
  assert.doesNotMatch(html, /aria-label="Mark [^"]+ returned"|>Mark returned<|aria-label="Restore Bistro on 2026-12-01"/);
  assert.doesNotMatch(renderTransactions(loaded([])), /Returned pair<\/span>|>Mark returned<\/button>/);
});

function loadSort() {
  const { outputText } = ts.transpileModule(readFileSync(new URL("lib/transaction-sort.ts", root), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  });
  const commonJs = { exports: {} };
  new Function("exports", outputText)(commonJs.exports);
  return commonJs.exports;
}

test("column sorting toggles direction and orders by amount, merchant and date", () => {
  const { defaultSort, nextSort, sortTransactions } = loadSort();
  const rows = [
    { id: 4, date: "2026-12-03", merchant_name: "market", amount: 20 },
    { id: 3, date: "2026-12-02", merchant_name: "Cafe", amount: -100 },
    { id: 2, date: "2026-12-02", merchant_name: "Bistro", amount: 100 },
    { id: 1, date: "2026-12-01", merchant_name: "Cafe", amount: 5 },
  ];
  const ids = sort => sortTransactions(rows, sort).map(row => row.id);
  assert.deepEqual(ids(defaultSort), [4, 3, 2, 1]);
  const high = nextSort(defaultSort, "amount");
  assert.deepEqual(ids(high), [2, 4, 1, 3]);
  assert.deepEqual(ids(nextSort(high, "amount")), [3, 1, 4, 2]);
  const az = nextSort(high, "merchant");
  assert.deepEqual(ids(az), [2, 3, 1, 4]);
  assert.deepEqual(ids(nextSort(az, "merchant")), [4, 3, 1, 2]);
  assert.deepEqual(ids(nextSort(az, "date")), [4, 3, 2, 1]);
  assert.deepEqual(ids(nextSort(defaultSort, "date")), [1, 3, 2, 4]);
  assert.deepEqual(rows.map(row => row.id), [4, 3, 2, 1]);
});

test("Transactions headers offer sorting and start on newest first", () => {
  const html = renderTransactions(loaded(transactions));
  assert.match(html, /aria-sort="descending"><button [^>]*aria-pressed="false"[^>]*>Merchant.*?<button [^>]*aria-pressed="true"[^>]*>Date/);
  assert.match(html, /<button [^>]*aria-pressed="false"[^>]*>Amount/);
});
