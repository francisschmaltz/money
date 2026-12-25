import assert from "node:assert/strict";
import test from "node:test";

import request from "supertest";

import { createApp } from "../app/app.js";
import {
  FINANCE_TOOL_NAMES,
  PLANNING_READ_TOOL_NAMES,
  PLANNING_WRITE_TOOL_NAMES,
} from "../app/mcp/constants.js";
import { formatMoney } from "../app/routes/web.js";
import { shiftDateOnly } from "../app/services/analytics.js";
import { demoConfig, demoServices } from "./support/demo.js";

const config = demoConfig({
  PUBLIC_BASE_URL: "http://money.test",
  MCP_BEARER_TOKEN: "read-only-token",
  MCP_PLAN_WRITE_TOKEN: "planning-write-token",
  MCP_ALLOWED_HOSTS: "money.test",
  MCP_CARD_BASE_URL: "https://money.example.com",
});
// Read-only tests share one seeded demo; tests that write get their own.
const demo = await demoServices(test, { config });

function demoApp({
  financeService = demo.financeService,
  planningService = demo.planningService,
} = {}) {
  return createApp({ config, financeService, planningService });
}

// The real service with some methods replaced, leaving the runtime intact.
function withOverrides(service, overrides) {
  return new Proxy(service, {
    get(target, property) {
      if (Object.hasOwn(overrides, property)) return overrides[property];
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Matches `value` as EJS renders it: HTML-escaped, then regex-escaped.
function rendered(value) {
  const html = String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&#34;")
    .replaceAll("'", "&#39;");
  return escapeRegExp(html);
}

async function latestPostedWholeFoods(financeService) {
  const listed = await financeService.listTransactions({
    search: "Whole Foods Market",
    status: "posted",
    limit: 1,
  });
  const [transaction] = listed.data.transactions;
  assert.ok(transaction, "the demo ledger has a posted Whole Foods purchase");
  return transaction;
}

function call(app, token, body) {
  return request(app)
    .post("/mcp")
    .set("Host", "money.test")
    .set("Authorization", `Bearer ${token}`)
    .set("Accept", "application/json, text/event-stream")
    .send(body);
}

test("HTTP MCP discovery separates read and plan-write credentials", async () => {
  const app = demoApp();
  const list = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  };
  const read = await call(app, "read-only-token", list).expect(200);
  const write = await call(app, "planning-write-token", list).expect(200);
  const readNames = read.body.result.tools.map((tool) => tool.name);
  const writeNames = write.body.result.tools.map((tool) => tool.name);

  assert.equal(
    readNames.length,
    FINANCE_TOOL_NAMES.length + PLANNING_READ_TOOL_NAMES.length,
  );
  assert.equal(
    writeNames.length,
    FINANCE_TOOL_NAMES.length +
      PLANNING_READ_TOOL_NAMES.length +
      PLANNING_WRITE_TOOL_NAMES.length,
  );
  assert.ok(readNames.includes("get_safe_to_spend"));
  assert.equal(readNames.includes("create_finance_goal"), false);
  assert.ok(readNames.includes("get_transaction_goal_spending"));
  assert.equal(readNames.includes("spend_from_finance_goal"), false);
  assert.ok(writeNames.includes("create_finance_goal"));
  assert.ok(writeNames.includes("spend_from_finance_goal"));
  assert.ok(writeNames.includes("reverse_goal_spend"));
  assert.ok(writeNames.includes("clear_category_budget"));
  assert.ok(writeNames.includes("set_budget_income_categories"));
});

test("only the plan credential can execute an idempotent audited write", async (t) => {
  const app = demoApp(await demoServices(t, { config }));
  const requestBody = {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "create_finance_goal",
      arguments: {
        name: "Roof",
        target_amount: 5_000,
        idempotency_key: "roof-goal-2026-07-27",
      },
    },
  };

  const denied = await call(
    app,
    "read-only-token",
    requestBody,
  ).expect(200);
  assert.equal(denied.body.result.isError, true);
  assert.match(
    denied.body.result.content[0].text,
    /Tool create_finance_goal not found/,
  );

  const first = await call(
    app,
    "planning-write-token",
    requestBody,
  ).expect(200);
  const replay = await call(
    app,
    "planning-write-token",
    { ...requestBody, id: 3 },
  ).expect(200);
  assert.equal(first.body.result.structuredContent.kind, "plan_change");
  assert.equal(
    Object.hasOwn(
      first.body.result.structuredContent.data,
      "safe_to_spend",
    ),
    false,
  );
  assert.equal(
    first.body.result.structuredContent.data.audit_event_id,
    replay.body.result.structuredContent.data.audit_event_id,
  );
});

test("the Plan page renders the daily number, goals, schedules, and budgets", async () => {
  const app = demoApp();
  const response = await request(app)
    .get("/plan?month=2030-01")
    .set("Host", "money.test")
    .expect(200);
  const { budget, previousBudget } =
    await demo.planningService.getPlanningOverview({ month_on: null });
  const dining = budget.lines.find((line) => line.category === "Dining");
  assert.match(response.text, /Safe to Spend/);
  assert.match(response.text, /House down payment/);
  assert.match(response.text, /Every other Friday/);
  assert.match(response.text, /Edit budget/);
  assert.match(response.text, /<h2 id="budget-heading">Budget<\/h2>/);
  assert.match(response.text, /Previous month actual/);
  assert.match(response.text, /budget-row--total/);
  assert.match(
    response.text,
    new RegExp(`href="/transactions\\?category=${dining.category_id}"`),
  );
  // The demo budgets Housing, but rent is an obligation, not spending.
  const housing = budget.lines.find((line) => line.category === "Housing");
  assert.equal(housing.actual.amount_minor, 0);
  assert.match(response.text, /\$2,450\.00 under/);
  assert.doesNotMatch(
    response.text,
    /type="month"|Budget month|View month|Standing plan|[A-Z][a-z]+ \d{4} actuals/,
  );
  assert.doesNotMatch(response.text, /Copy last month|Save month|Future default/);
  assert.doesNotMatch(response.text, /Add a budget category/);
  assert.doesNotMatch(response.text, /Model a scenario|Run scenario/);
  assert.match(response.text, /Allocation and plan history/);
  // History reads as plain words, never raw event types.
  assert.match(response.text, /<strong>Goal created<\/strong><small>You · /);
  assert.doesNotMatch(response.text, /goal allocation_added|goal\.created/);

  // The total leads, then every budget line in the service's order, each
  // showing its plan, actual, over/under status, and last month's actual.
  const totalIndex = response.text.indexOf("budget-row--total");
  const lineIndexes = budget.lines.map((line) =>
    response.text.indexOf(
      `href="/transactions?category=${line.category_id}"`,
    ),
  );
  assert.ok(budget.lines.length >= 5);
  assert.ok(totalIndex >= 0 && totalIndex < lineIndexes[0]);
  assert.deepEqual(
    lineIndexes,
    [...lineIndexes].sort((left, right) => left - right),
  );
  const previousActuals = new Map(
    previousBudget.category_actuals.map((row) => [row.category_id, row.actual]),
  );
  const rows = response.text.split('role="row"');
  const cell = (label, value) =>
    `budget-cell-label">${label}</span><span class="budget-cell-value">${escapeRegExp(value)}</span>`;
  for (const line of budget.lines) {
    const row = rows.find((chunk) =>
      chunk.includes(`href="/transactions?category=${line.category_id}"`),
    );
    const remaining = line.remaining.amount_minor;
    const status =
      remaining < 0
        ? `${formatMoney({ ...line.remaining, amount_minor: -remaining })} over`
        : remaining > 0
          ? `${formatMoney(line.remaining)} under`
          : "On budget";
    const previous = previousActuals.get(line.category_id) ?? {
      amount_minor: 0,
      currency: "USD",
    };
    assert.ok(row, line.category);
    assert.match(row, new RegExp(`>${rendered(line.category)}</a>`));
    assert.match(
      row,
      new RegExp(
        `${cell("Planned", formatMoney(line.planned))}[\\s\\S]*?` +
          `${cell("Actual", formatMoney(line.actual))}[\\s\\S]*?` +
          `${cell("Remaining", status)}[\\s\\S]*?` +
          cell("Previous month", formatMoney(previous)),
      ),
      line.category,
    );
  }
  assert.equal(dining.planned.amount_minor, 45_000);
});

test("the budget is view-only until edit mode is explicit", async () => {
  const app = demoApp();
  const response = await request(app)
    .get("/plan?edit_budget=1")
    .set("Host", "money.test")
    .expect(200);

  assert.match(response.text, /Done<\/a>/);
  assert.match(response.text, /Add budget categories/);
  assert.match(response.text, /Income categories/);
  assert.match(
    response.text,
    /data-endpoint="\/api\/v1\/plan\/budget\/batch"/,
  );
  assert.match(
    response.text,
    /data-budget-version="0"/,
  );
  assert.match(
    response.text,
    /name="expected_version" value="[1-9]\d*"/,
  );
  assert.match(response.text, /data-money-minor="amount_minor"/);
  assert.doesNotMatch(
    response.text,
    /name="scope"|name="effective_month_on"/,
  );
  assert.doesNotMatch(response.text, /Copy last month|Save month|Future default/);
});

test("Dashboard and Plan render one identical Safe to Spend card without a link", async () => {
  const app = demoApp();
  const dashboard = await request(app)
    .get("/")
    .set("Host", "money.test")
    .expect(200);
  const plan = await request(app)
    .get("/plan?month=2026-07")
    .set("Host", "money.test")
    .expect(200);
  const safeCard = (html) =>
    html.match(
      /<section class="card safe-to-spend-hero[\s\S]*?<\/section>/,
    )?.[0];

  assert.ok(safeCard(dashboard.text));
  assert.equal(safeCard(dashboard.text), safeCard(plan.text));
  assert.match(dashboard.text, /<h2 id="safe-to-spend-heading">Safe to Spend<\/h2>/);
  const { data: safeToSpend } = await demo.planningService.getSafeToSpend({});
  assert.match(
    dashboard.text,
    new RegExp(
      `class="display-money">${escapeRegExp(formatMoney(safeToSpend.safe_to_spend))}</p>`,
    ),
  );
  assert.match(
    safeCard(dashboard.text),
    /Liquid cash[\s\S]*Credit card balances[\s\S]*Expected bills[\s\S]*Goals/,
  );
  assert.match(
    safeCard(dashboard.text),
    /How Safe to Spend is calculated[\s\S]*Bill amounts and dates are estimates based on recurring history/,
  );
  assert.doesNotMatch(
    safeCard(dashboard.text),
    /Available after cards and cash-backed goals|Open the family plan|Cash details|quiet-link/,
  );
});

test("demo category drill-down projects saved splits into its ledger and detail", async (t) => {
  const { financeService, planningService } = await demoServices(t, {
    config,
  });
  const purchase = await latestPostedWholeFoods(financeService);
  const amountMinor = purchase.amount.amount_minor;
  const otherAmountMinor = Math.trunc(amountMinor / 2);
  await planningService.splitTransaction({
    transaction_id: purchase.id,
    expected_version: 0,
    lines: [
      { category: "Groceries", amount_minor: amountMinor - otherAmountMinor },
      { category: "Other", amount_minor: otherAmountMinor },
    ],
  });
  const app = demoApp({ financeService, planningService });
  const query = new URLSearchParams({
    start: purchase.date,
    end: shiftDateOnly(purchase.date, 1),
    category: "Other",
    transaction: purchase.id,
  });
  const detailUrl = `/transactions?${query}`;

  const response = await request(app)
    .get(detailUrl)
    .set("Host", "money.test")
    .expect(200);

  const account = rendered(purchase.account.name);
  const otherAmount = rendered(formatMoney({
    ...purchase.amount,
    amount_minor: otherAmountMinor,
  }));
  assert.match(response.text, new RegExp(`href="${rendered(detailUrl)}"`));
  assert.match(
    response.text,
    new RegExp(
      `id="selected-transaction-heading">Whole Foods Market</h2>[\\s\\S]*?<p[^>]*>[\\s\\S]*?Other · ${account}</span>\\s+· <time\\s+datetime="${purchase.date}"[\\s\\S]*?>[A-Z][a-z]{2} \\d{1,2}(?:, \\d{4})?</time>[\\s\\S]*?</p>`,
    ),
  );
  assert.match(
    response.text,
    new RegExp(
      `Whole Foods Market</strong>\\s*<span[^>]*>Other · ${account}(?: · [^<]+)*</span>[\\s\\S]*?${otherAmount}`,
    ),
  );
  assert.match(
    response.text,
    new RegExp(`data-source-amount="${amountMinor}"`),
  );
  assert.match(
    response.text,
    /name="expected_version" value="1"/,
  );
  assert.match(response.text, /Showing 1 transaction</);
});

test("the dashboard does not load the full family plan for Safe to Spend", async () => {
  const planningService = withOverrides(demo.planningService, {
    async getPlanningOverview() {
      throw new Error("dashboard must not load the full family plan");
    },
  });
  const app = demoApp({ planningService });

  await request(app)
    .get("/")
    .set("Host", "money.test")
    .expect(200);
});

test("the transaction goal picker uses every active goal, not the paginated goal list", async () => {
  const purchase = await latestPostedWholeFoods(demo.financeService);
  const getSafeToSpend = async () => {
    const result = await demo.planningService.getSafeToSpend({});
    return {
      ...result,
      data: {
        ...result.data,
        goals: Array.from({ length: 9 }, (_, index) => ({
          id: `goal_${index + 1}`,
          name: `Goal ${index + 1}`,
          status: "active",
          version: 1,
          cash_earmarked: {
            amount_minor: 0,
            currency: "USD",
          },
          brokerage_earmarked: {
            amount_minor: 0,
            currency: "USD",
          },
        })),
      },
    };
  };
  const planningService = withOverrides(demo.planningService, {
    getSafeToSpend,
    async listFinanceGoals() {
      throw new Error(
        "The transaction picker must not use the paginated goal list.",
      );
    },
  });
  const app = demoApp({ planningService });

  const response = await request(app)
    .get(`/transactions?transaction=${purchase.id}`)
    .set("Host", "money.test")
    .expect(200);

  assert.match(
    response.text,
    /value="goal_9"[\s\S]*?>Goal 9<\/option>/,
  );
});
