import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import ejs from "ejs";
import express from "express";
import request from "supertest";
import {
  createWebRouter,
  formatMoney,
  viewHelpers,
} from "../app/routes/web.js";
import {
  readScopeMiddleware,
  recordReadCacheTiming,
} from "../app/db/readScope.js";
import { DEMO_VIEWER, demoServices } from "./support/demo.js";

const viewsRoot = path.resolve("app/views");
// Read-only tests share one seeded runtime; tests that write get their own.
const services = await demoServices(test);

// The model the web router renders for `view`, from the real services.
async function pageModel(view, query = {}, { financeService } = services) {
  const model = await financeService.getPageData(view, {
    query,
    user: { id: DEMO_VIEWER.id },
  });
  return { viewer: DEMO_VIEWER, ...model };
}

async function latestPostedTransactionId(
  merchant,
  { financeService } = services,
) {
  const { data } = await financeService.listTransactions({
    merchant,
    status: "posted",
    limit: 1,
  });
  assert.ok(data.transactions.length, `no posted ${merchant} transaction`);
  return data.transactions[0].id;
}

function webApp(router) {
  const app = express();
  app.set("views", viewsRoot);
  app.set("view engine", "ejs");
  app.use(router);
  return app;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Matches EJS's `<%= %>` escaping.
function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&#34;")
    .replaceAll("'", "&#39;");
}

function monthLabel(dateOnly, offset = 0, month = "long") {
  const date = new Date(`${dateOnly.slice(0, 7)}-01T00:00:00.000Z`);
  date.setUTCMonth(date.getUTCMonth() + offset);
  return new Intl.DateTimeFormat("en-US", {
    month,
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}

const pages = Object.fromEntries(
  await Promise.all(
    [
      "dashboard",
      "insights",
      "transactions",
      "recurring",
      "portfolio",
      "credit",
      "accounts",
      "settings",
    ].map(async (view) => [view, await pageModel(view)]),
  ),
);
pages["format-rules"] = pages.settings;
const wholeFoodsPage = await pageModel("transactions", {
  transaction: await latestPostedTransactionId("Whole Foods Market"),
});
const wholeFoods = wholeFoodsPage.selectedTransaction;

function locals(view, overrides = {}) {
  return {
    viewer: DEMO_VIEWER,
    ...(pages[view] ?? {}),
    ...viewHelpers,
    activePath: "/",
    currentPath: "/",
    pageTitle: "Dashboard",
    pageDescription: "Description",
    query: {},
    csrfToken: "csrf-test-value",
    ...overrides,
  };
}

async function render(view, overrides = {}) {
  return ejs.renderFile(
    path.join(viewsRoot, `${view}.ejs`),
    locals(view, overrides),
  );
}

test("all primary finance views render with shared navigation and local assets", async () => {
  const pages = [
    ["dashboard", "/"],
    ["insights", "/insights"],
    ["transactions", "/transactions"],
    ["recurring", "/recurring"],
    ["portfolio", "/portfolio"],
    ["credit", "/credit"],
    ["accounts", "/accounts"],
    ["settings", "/settings"],
    ["format-rules", "/format-rules"],
  ];

  for (const [view, activePath] of pages) {
    const html = await render(view, {
      pageTitle:
        view === "format-rules"
          ? "Format Rules"
          : view[0].toUpperCase() + view.slice(1),
      activePath,
      formatRulesSection: "rules",
    });
    assert.match(html, /\/css\/icons\.css/);
    assert.equal(
      /\/vendor\/chart\/chart\.umd\.js/.test(html),
      ["/", "/transactions", "/portfolio", "/credit"].includes(activePath),
    );
    assert.match(html, /data-search-dialog/);
    if (activePath !== "/settings") {
      assert.match(html, new RegExp(`href="${activePath === "/" ? "\\/" : activePath}" aria-current="page"`));
    } else {
      assert.match(html, /<h1>Settings<\/h1>/);
    }
  }
});

test("Format Rules routes split automatic rules from spending categories", async () => {
  const app = webApp(createWebRouter({
    financeService: services.financeService,
    planningService: services.planningService,
  }));

  const rules = await request(app).get("/format-rules").expect(200);
  assert.match(rules.text, /<h1>Format Rules<\/h1>/);
  assert.match(
    rules.text,
    /href="\/format-rules" aria-current="page">Rules</,
  );
  assert.match(rules.text, /data-cleanup-rules/);
  assert.doesNotMatch(rules.text, /data-category-manager/);

  const categories = await request(app)
    .get("/format-rules/categories")
    .expect(200);
  assert.match(
    categories.text,
    /href="\/format-rules\/categories" aria-current="page">Categories</,
  );
  assert.match(categories.text, /data-category-manager/);
  assert.doesNotMatch(categories.text, /data-cleanup-rules/);
});

test("page cache timing is bounded and safe for Server-Timing", async () => {
  const app = express();
  app.set("views", viewsRoot);
  app.set("view engine", "ejs");
  const planning = services.planningService;
  app.use(readScopeMiddleware);
  app.use(createWebRouter({
    financeService: services.financeService,
    planningService: {
      async getSafeToSpend(input) {
        recordReadCacheTiming({
          operation: "planning.getSafeToSpend\"\r\nx-private",
          outcome: "memory",
          ms: 12.3,
        });
        return planning.getSafeToSpend(input);
      },
    },
  }));

  const response = await request(app).get("/").expect(200);
  const timings = response.headers["server-timing"].split(", ");
  // The stubbed read is recorded first; the real cached reads follow it.
  assert.equal(
    timings[0],
    'cache-planning-getsafetospend-x-private;dur=12.3;desc="memory"',
  );
  assert.ok(timings.length <= 6);
  for (const timing of timings) {
    assert.match(
      timing,
      /^cache-[a-z0-9-]{1,48};dur=\d+(?:\.\d+)?;desc="(?:memory|redis|miss)"$/,
    );
  }
  assert.doesNotMatch(response.headers["server-timing"], /[\r\n]/);
});

test("Plaid OAuth callback renders a resumable authenticated return page", async () => {
  const app = webApp(createWebRouter({
    financeService: services.financeService,
    planningService: services.planningService,
  }));

  const response = await request(app)
    .get("/plaid/oauth?oauth_state_id=plaid-state")
    .expect(200);

  assert.match(response.text, /data-page="plaid-oauth"/);
  assert.match(response.text, /data-plaid-oauth-return/);
  assert.match(response.text, /Returning to Plaid/);
  assert.match(response.text, /\/js\/money\.js/);
  assert.doesNotMatch(response.text, /data-search-dialog/);
});

test("primary page headings omit redundant subtitles", async () => {
  const sharedHeadingPages = [
    "Dashboard",
    "Plan",
    "Insights",
    "Transactions",
    "Recurring",
    "Portfolio",
    "Credit",
    "Accounts",
    "Settings",
  ];
  const redundantSubtitle = "This page already explains itself.";

  for (const pageTitle of sharedHeadingPages) {
    const html = await render("partials/page-heading", {
      pageTitle,
      pageDescription: redundantSubtitle,
      eyebrow: "Your finances",
    });

    assert.doesNotMatch(
      html,
      /class="page-description"/,
      `${pageTitle} should not render a page subtitle`,
    );
    assert.doesNotMatch(
      html,
      new RegExp(redundantSubtitle),
      `${pageTitle} should not render pageDescription`,
    );
  }

  const searchHtml = await render("search", {
    pageTitle: "Search",
    pageDescription: redundantSubtitle,
    activePath: "/search",
  });
  assert.doesNotMatch(searchHtml, /class="page-description"/);
  assert.doesNotMatch(searchHtml, new RegExp(redundantSubtitle));
});

test("dashboard defaults to cash and exposes four truthful balance views", async () => {
  const html = await render("dashboard");
  const { insights } = pages.dashboard;
  assert.match(html, /data-chart="line"/);
  assert.match(html, /data-chart="spending"/);
  for (const family of ["weekly", "investments", "subscriptions"]) {
    const lead = insights[family].find((insight) => !insight.isDemoted);
    assert.ok(lead, `${family} has an actionable insight`);
    assert.ok(
      html.includes(`<h3>${escapeHtml(lead.actionTitle)}</h3>`),
      `dashboard leads ${family} with ${lead.actionTitle}`,
    );
  }
  assert.match(html, /<h3>Review VTI concentration<\/h3>/);
  const background = Object.values(pages.insights.insights)
    .flat()
    .filter((insight) => insight.bucket === "context");
  assert.ok(background.length);
  for (const insight of background) {
    assert.ok(!html.includes(escapeHtml(insight.actionTitle)));
  }
  assert.match(html, /data-dashboard-balance/);
  assert.match(
    html,
    /role="group" aria-label="Dashboard balance view"/,
  );
  assert.match(
    html,
    /data-balance-metric="cash"[\s\S]*?aria-pressed="true"[\s\S]*?>Cash<\/button>/,
  );
  for (const [metric, label] of [
    ["short_term", "Short Term"],
    ["retirement", "Retirement"],
    ["net_worth", "Net Worth"],
  ]) {
    assert.match(
      html,
      new RegExp(
        `data-balance-metric="${metric}"[\\s\\S]*?aria-pressed="false"[\\s\\S]*?>${label}<\\/button>`,
      ),
    );
  }
  assert.match(html, /data-balance-label>Cash balance</);
  assert.match(
    html,
    /data-balance-value>\$108,308\.17<\/h2>/,
  );
  assert.doesNotMatch(html, /class="wealth-ladder/);
  assert.match(
    html,
    /aria-label="Cash balance history · Last month"/,
  );
  assert.match(html, />Spending this month</);
  assert.match(html, />Cash flow this month</);

  const encodedMetrics = html.match(/data-metrics="([^"]+)"/)?.[1];
  assert.ok(encodedMetrics);
  const metricPayload = JSON.parse(
    encodedMetrics
      .replaceAll("&#34;", '"')
      .replaceAll("&#39;", "'")
      .replaceAll("&amp;", "&"),
  );
  assert.deepEqual(Object.keys(metricPayload), [
    "cash",
    "short_term",
    "retirement",
    "net_worth",
  ]);
  assert.equal(metricPayload.short_term.label, "Short-term worth");
  assert.equal(metricPayload.short_term.action_label, "Credit details");
  assert.equal(metricPayload.short_term.action_href, "/credit");
  assert.equal(
    metricPayload.short_term.description,
    "Cash and brokerage balance − credit-card debt",
  );
  assert.equal(metricPayload.retirement.label, "Retirement");
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(metricPayload).map(([key, metric]) => [
        key,
        metric.value.amount_minor,
      ]),
    ),
    {
      cash: 10_830_817,
      short_term: 10_549_354,
      retirement: 5_709_506,
      net_worth: 18_111_993,
    },
  );
  for (const metric of Object.values(metricPayload)) {
    assert.equal(metric.value.currency, "USD");
    assert.equal(
      metric.series.at(-1),
      metric.value.amount_minor,
    );
  }
});

test("dashboard places insights before spending", async () => {
  const html = await render("dashboard");
  const insightsPosition = html.indexOf('aria-labelledby="insight-heading"');
  const spendingPosition = html.indexOf('aria-labelledby="spending-heading"');

  assert.notEqual(insightsPosition, -1);
  assert.notEqual(spendingPosition, -1);
  assert.ok(
    insightsPosition < spendingPosition,
    "expected Insights to render before Spend by category",
  );
});

test("dashboard insight actions are obvious to admins and absent for members", async () => {
  const adminHtml = await render("dashboard");
  const lead = pages.dashboard.insights.weekly.find(
    (insight) => !insight.isDemoted,
  );
  assert.match(
    adminHtml,
    new RegExp(
      `aria-label="Actions for ${escapeRegExp(escapeHtml(lead.actionTitle))}"[^>]*>\\s*Actions`,
    ),
  );
  assert.match(adminHtml, /data-insight-action="archive"/);
  assert.doesNotMatch(adminHtml, /data-bulk-insight-card/);
  assert.doesNotMatch(adminHtml, /data-insight-bulk-start/);

  const memberHtml = await render("dashboard", {
    viewer: {
      id: "member-1",
      name: "Member",
      email: "member@example.com",
      initials: "MM",
      is_admin: false,
    },
  });
  assert.doesNotMatch(memberHtml, /data-insight-action=/);
  assert.doesNotMatch(memberHtml, /aria-label="Actions for /);
});

test("dashboard hides insight promotion only when insights are manually paused", async () => {
  const html = await render("dashboard", {
    pageTitle: "Overview",
    activePath: "/",
    insightsPaused: true,
    insights: { weekly: [], investments: [], subscriptions: [] },
  });

  assert.match(html, /Insights are paused/);
  assert.match(html, /Turn insights on in Settings/);
  assert.match(html, /class="notification notification--warning"/);
  assert.match(
    html,
    /data-dismissible-notification="insights-paused"/,
  );
  assert.match(html, /data-notification-dismiss/);
  assert.doesNotMatch(
    html,
    /class="card insight-empty-state" role="status"/,
  );
});

test("transactions puts detailed spending analysis before the ledger", async () => {
  const query = { period: "30" };
  const model = await pageModel("transactions", query);
  const details = model.spendingDetails;
  // Seeded activity carries dates only; give one row a full timestamp so
  // both date renderings are covered.
  const [timed, ...rest] = model.transactions;
  const dateTime = `${timed.dateIso}T20:34:00.000Z`;
  const dated = rest.find((transaction) => !transaction.dateTime);
  const html = await render("transactions", {
    ...model,
    transactions: [{ ...timed, dateTime }, ...rest],
    pageTitle: "Transactions",
    activePath: "/transactions",
    query,
  });
  const spendingPosition = html.indexOf(
    'aria-labelledby="transaction-spending-heading"',
  );
  const ledgerPosition = html.indexOf("<h2>All transactions</h2>");

  assert.notEqual(spendingPosition, -1);
  assert.notEqual(ledgerPosition, -1);
  assert.ok(spendingPosition < ledgerPosition);
  assert.match(html, /<h2 id="transaction-spending-heading">Spending detail<\/h2>/);
  assert.ok(details.transactionCount > 0);
  assert.match(
    html,
    new RegExp(
      `<div class="card-total">\\s*<strong>${escapeRegExp(formatMoney(details.total))}</strong>\\s*<span class="trend [^"]*">\\s*${escapeRegExp(details.trendLabel)}\\s*</span>`,
    ),
  );
  assert.match(
    details.trendLabel,
    /^(?:\d+\.\d% (?:more|less) than the prior period|No change from the prior period)$/,
  );
  assert.match(
    html,
    new RegExp(
      `<dt>Prior period</dt>\\s*<dd>${escapeRegExp(formatMoney(details.previousTotal))}<small>`,
    ),
  );
  assert.match(
    html,
    new RegExp(
      `>${details.transactionCount}<small>Posted spending and refunds\\. Pending and excluded items are left out\\.</small></dd>`,
    ),
  );
  assert.match(
    html,
    new RegExp(
      `<dd>${escapeRegExp(formatMoney(details.averageTransaction))}<small>Across included spending and refunds</small>`,
    ),
  );
  assert.match(html, /data-chart="spending"/);
  assert.match(html, /data-chart="line"/);
  assert.match(
    details.periodLabel,
    /^[A-Z][a-z]{2} \d{1,2}, \d{4}–[A-Z][a-z]{2} \d{1,2}, \d{4}$/,
  );
  assert.ok(
    html.includes(`aria-label="Daily spending for ${details.periodLabel}"`),
  );
  const [topCategory] = details.categories;
  assert.match(
    html,
    new RegExp(
      `<strong>${escapeRegExp(escapeHtml(topCategory.label))}</strong>\\s*<small>${escapeRegExp(topCategory.percent)}% · ${topCategory.count} transactions</small>`,
    ),
  );
  assert.doesNotMatch(html, /Show matching transactions/);
  assert.doesNotMatch(html, /Remaining groups combined/);
  assert.doesNotMatch(html, />Clear<\/a>/);
  assert.match(html, />Posted spending</);
  assert.match(html, /<h3 data-spending-segment-heading>All categories<\/h3>/);
  assert.doesNotMatch(html, /<h3>Top categories<\/h3>/);
  assert.match(html, />Fees &amp; Interest</);
  assert.equal(
    (html.match(/data-spending-segment-item/g) ?? []).length,
    details.categories.length,
  );
  assert.match(
    html,
    new RegExp(
      `datetime="${escapeRegExp(dateTime)}"\\s+data-local-date-time="${escapeRegExp(dateTime)}"\\s+data-local-date-time-style="transaction"`,
    ),
  );
  assert.match(
    html,
    new RegExp(
      `datetime="${dated.dateIso}"\\s*>\\s*${escapeRegExp(dated.date)}</time>`,
    ),
  );
  assert.match(dated.date, /^[A-Z][a-z]{2} \d{1,2}, \d{4}$/);

  const feeQuery = { category: "Fees & Interest", period: "90" };
  const fees = await pageModel("transactions", feeQuery);
  assert.ok(fees.transactions.length > 0);
  assert.ok(
    fees.transactions.every(
      (transaction) => transaction.category === "Fees & Interest",
    ),
  );
  const feeFilteredHtml = await render("transactions", {
    ...fees,
    pageTitle: "Transactions",
    activePath: "/transactions",
    query: feeQuery,
  });
  assert.match(feeFilteredHtml, /<strong>Interest charge<\/strong>/);
  assert.doesNotMatch(feeFilteredHtml, /<strong>Whole Foods Market<\/strong>/);
});

test("transactions exposes every timeline and preserves sorting in links", async () => {
  const query = { period: "365", sort: "merchant" };
  const model = await pageModel("transactions", query);
  const nextCursor = model.transactionPageInfo.next_cursor;
  assert.equal(model.transactionPageInfo.has_more, true);
  assert.ok(nextCursor);
  const html = await render("transactions", {
    ...model,
    pageTitle: "Transactions",
    activePath: "/transactions",
    query,
  });

  for (const label of [
    "This Month",
    "Past 30 Days",
    "Past 90 Days",
    "Past 365 Days",
    "This Year",
    "Last Year",
  ]) {
    assert.match(html, new RegExp(`>${label}<`));
  }
  assert.match(
    html,
    /<option value="365" selected>Past 365 Days<\/option>/,
  );
  assert.match(
    html,
    /<option value="merchant" selected>Merchant \(A–Z\)<\/option>/,
  );
  assert.doesNotMatch(html, /Show matching transactions/);
  assert.ok(
    html.includes(
      `href="/transactions?period=365&amp;sort=merchant&amp;transaction=${model.transactions[0].id}"`,
    ),
  );
  assert.ok(
    html.includes(
      `href="/transactions?period=365&amp;sort=merchant&amp;cursor=${encodeURIComponent(nextCursor)}"`,
    ),
  );

  const garbage = { period: "garbage", sort: "garbage" };
  const normalized = await render("transactions", {
    ...(await pageModel("transactions", garbage)),
    pageTitle: "Transactions",
    activePath: "/transactions",
    query: garbage,
  });
  assert.match(
    normalized,
    /<option value="month" selected>This Month<\/option>/,
  );
  assert.match(
    normalized,
    /<option value="date" selected>Date \(newest first\)<\/option>/,
  );
});

test("transaction ledger supports selecting rows and choosing bulk overrides", async () => {
  const html = await render("transactions", {
    pageTitle: "Transactions",
    activePath: "/transactions",
  });

  assert.match(html, /data-bulk-select-start/);
  assert.match(html, /> Select &amp; edit/);
  assert.match(html, /data-bulk-selection-bar hidden/);
  assert.match(html, /data-bulk-transaction-select/);
  assert.match(html, /class="transaction-select-control" hidden/);
  assert.match(html, /data-bulk-edit-dialog/);
  assert.match(html, /Fields to override/);
  for (const field of [
    "display_name",
    "category_primary",
    "tags",
    "cash_flow_role",
    "budget_month_offset",
  ]) {
    assert.match(
      html,
      new RegExp(`data-bulk-change="${field}"`),
    );
  }
  assert.doesNotMatch(html, /data-bulk-change="is_fixed"/);
  assert.match(
    html,
    /No automatic cleanup rule is created; provider data stays untouched/,
  );

  const memberHtml = await render("transactions", {
    pageTitle: "Transactions",
    activePath: "/transactions",
    viewer: { ...DEMO_VIEWER, is_admin: false },
  });
  assert.doesNotMatch(memberHtml, /data-bulk-select-start/);
  assert.doesNotMatch(memberHtml, /data-bulk-edit-dialog/);
});

test("selected transactions expose notes and one-time organization", async () => {
  const html = await render("transactions", {
    pageTitle: "Transactions",
    activePath: "/transactions",
    selectedTransaction: wholeFoods,
  });

  assert.ok(
    html.includes(
      `href="/format-rules?transaction=${wholeFoods.id}#transaction-cleanup"`,
    ),
  );
  assert.match(html, /Edit similar transactions or create a rule/);
  assert.match(html, /data-transaction-note-form/);
  assert.match(html, /maxlength="2000"/);
  assert.match(html, /data-transaction-category-form/);
  assert.match(html, /data-transaction-category-status/);
  assert.match(html, /data-transaction-organize-form/);
  assert.match(html, /data-transaction-organize-category/);
  assert.match(html, /data-transaction-recurring-form/);
  assert.ok(
    html.includes(
      `data-endpoint="/api/v1/transactions/${wholeFoods.id}/recurring-pattern"`,
    ),
  );
  assert.match(
    html,
    /<strong id="transaction-recurring-heading">Mark as recurring<\/strong>/,
  );
  assert.match(html, /<option value="subscription"/);
  assert.match(html, /<option value="bill"/);
  assert.match(html, /<option value="monthly"/);
  assert.match(html, /name="budget_month_offset"/);
  assert.match(html, /Apply to Plan month/);
  assert.ok(
    html.includes(`${monthLabel(wholeFoods.dateIso, -1)} · Previous month`),
  );
  assert.ok(
    html.includes(`${monthLabel(wholeFoods.dateIso)} · Posted month`),
  );
  assert.ok(
    html.includes(`${monthLabel(wholeFoods.dateIso, 1)} · Next month`),
  );
  assert.match(
    html,
    /Only Plan actuals move\. The posted date and every other report stay unchanged\./,
  );
  assert.ok(html.includes(`data-transaction-id="${wholeFoods.id}"`));
  assert.match(html, /Save category/);
  assert.match(html, /Save note/);
  assert.match(html, /Save changes/);
  assert.match(
    html,
    /One-time edits only\. No automatic cleanup rule is created\./,
  );
  assert.match(
    html,
    /<dialog[\s\S]*data-detail-query-key="transaction"/,
  );
  assert.match(html, /data-detail-auto-open/);
  assert.match(html, /<dt>Original merchant<\/dt><dd>Whole Foods Market<\/dd>/);
  assert.match(html, /<dt>Statement description<\/dt><dd>WHOLE FOODS MARKET<\/dd>/);
  assert.match(html, /<h3 id="transaction-provider-heading">Provider details<\/h3>/);
  assert.match(html, /data-detail-dialog-close aria-label="Close transaction details"/);
  assert.match(html, /data-detail-dialog-link/);
  assert.doesNotMatch(html, /data-transaction-classification/);

  const bodyOrder = [
    "Transaction allocation",
    'class="plan-disclosure transaction-disclosure transaction-note-editor"',
    'class="plan-disclosure transaction-disclosure transaction-organize"',
    'class="plan-disclosure transaction-disclosure transaction-recurring-pattern"',
    "Provider details",
  ].map((needle) => html.indexOf(needle));
  assert.ok(bodyOrder.every((position) => position >= 0));
  assert.deepEqual(bodyOrder, [...bodyOrder].sort((left, right) => left - right));
  assert.match(
    html,
    /<details class="plan-disclosure transaction-disclosure transaction-note-editor">/,
  );
  const providerStart = html.indexOf("transaction-provider-details");
  const providerEnd = html.indexOf("</section>", providerStart);
  const providerHtml = html.slice(providerStart, providerEnd);
  assert.doesNotMatch(providerHtml, /<dt>Spending category<\/dt>/);
  assert.doesNotMatch(providerHtml, /<dt>Plan month<\/dt>/);
  assert.doesNotMatch(providerHtml, /<dt>Excluded from spending<\/dt>/);
  assert.doesNotMatch(providerHtml, /<dt>Fixed expense<\/dt>/);

  const memberHtml = await render("transactions", {
    pageTitle: "Transactions",
    activePath: "/transactions",
    selectedTransaction: wholeFoods,
    viewer: { ...DEMO_VIEWER, is_admin: false },
  });
  assert.doesNotMatch(memberHtml, /data-transaction-recurring-form/);
});

test("transactions visibly mark a manually overridden Plan month", async () => {
  const previousMonth = new Date(
    `${wholeFoods.dateIso.slice(0, 7)}-01T00:00:00.000Z`,
  );
  previousMonth.setUTCMonth(previousMonth.getUTCMonth() - 1);
  const planMonth = previousMonth.toISOString().slice(0, 10);
  const overridden = {
    ...wholeFoods,
    budgetMonthOn: planMonth,
    effectiveBudgetMonthOn: planMonth,
  };
  const html = await render("transactions", {
    pageTitle: "Transactions",
    activePath: "/transactions",
    transactions: [
      overridden,
      ...pages.transactions.transactions.filter(
        (transaction) => transaction.id !== wholeFoods.id,
      ),
    ],
    selectedTransaction: overridden,
  });

  assert.ok(
    html.includes(
      `transaction-row__plan-month">Plan: ${monthLabel(planMonth, 0, "short")}`,
    ),
  );
  assert.ok(
    html.includes(`Name, tags, spending · ${monthLabel(planMonth)}`),
  );
  assert.doesNotMatch(html, /<dt>Plan month<\/dt>/);
});

test("selected transaction location renders a compact MapKit handoff", async () => {
  const selectedTransaction = {
    ...wholeFoods,
    location: {
      address: "123 Main Street",
      city: "Oakland",
      region: "CA",
      postalCode: "94612",
      country: "US",
      latitude: 37.8044,
      longitude: -122.2712,
      formattedAddress: "123 Main Street, Oakland, CA 94612, US",
    },
  };
  const html = await render("transactions", {
    pageTitle: "Transactions",
    activePath: "/transactions",
    selectedTransaction,
  });

  assert.match(html, /data-transaction-location/);
  assert.doesNotMatch(html, /data-mapkit-token/);
  assert.match(html, /data-location-address="123 Main Street, Oakland, CA 94612, US"/);
  assert.match(html, /data-location-lat="37\.8044"/);
  assert.match(html, /data-location-lon="-122\.2712"/);
  assert.match(html, /data-location-title="Whole Foods Market"/);
  assert.match(html, /data-mapkit-map/);
  assert.match(html, /data-mapkit-map\s+hidden/);
  assert.match(html, /Open in Maps\s*<i/);
  assert.match(html, /https:\/\/maps\.apple\.com\/\?ll=/);

  const noLocationHtml = await render("transactions", {
    pageTitle: "Transactions",
    activePath: "/transactions",
    selectedTransaction: { ...wholeFoods, location: null },
  });
  assert.doesNotMatch(noLocationHtml, /data-transaction-location/);
});

test("manual recurring patterns render editable type, cadence, and removal", async () => {
  const html = await render("transactions", {
    pageTitle: "Transactions",
    activePath: "/transactions",
    selectedTransaction: {
      ...wholeFoods,
      recurringPattern: {
        eligible: true,
        manual: true,
        patternId: "pattern-1",
        streamId: "stream-1",
        type: "bill",
        cadence: "quarterly",
        cadenceSuggested: false,
      },
    },
  });

  assert.match(
    html,
    /<option value="bill"\s+selected\s*>Bill<\/option>/,
  );
  assert.match(
    html,
    /<option value="quarterly" selected>Quarterly<\/option>/,
  );
  assert.match(html, /data-remove-recurring-pattern/);
  assert.match(html, /Save pattern/);
});

test("transaction split editing preserves custom categories and hides unsupported currencies", async () => {
  const customCategory = "Shared family expense";
  const customHtml = await render("transactions", {
    pageTitle: "Transactions",
    activePath: "/transactions",
    selectedTransaction: wholeFoods,
    selectedTransactionSplits: [
      { category: customCategory, amount_minor: -5_000 },
      { category: "Groceries", amount_minor: -8_842 },
    ],
  });
  assert.match(
    customHtml,
    new RegExp(
      `<option value="${customCategory}" selected>${customCategory}<\\/option>`,
    ),
  );

  const foreignHtml = await render("transactions", {
    pageTitle: "Transactions",
    activePath: "/transactions",
    selectedTransaction: {
      ...wholeFoods,
      amount: { amount_minor: -13_842, currency: "CAD" },
    },
  });
  assert.match(
    foreignHtml,
    /Transaction splits currently support USD only\./,
  );
  assert.doesNotMatch(foreignHtml, /data-transaction-split/);
});

test("category-filtered transaction HTTP keeps the split projection in rows and detail", async () => {
  const projected = {
    id: "split-parent",
    merchant: "Family market",
    displayName: "Family market",
    rawMerchant: "Family market",
    rawName: "Family market",
    tags: [],
    category: "Dining",
    account: "Checking",
    amount: { amount_minor: -4_250, currency: "USD" },
    providerAmount: { amount_minor: -10_000, currency: "USD" },
    date: "2026-07-20",
    status: "posted",
    excludedFromSpending: false,
    isFixed: false,
    splitVersion: 3,
    isSplitCategoryProjection: true,
    splitCategoryLineCount: 2,
    icon: "ph-fork-knife",
  };
  const app = webApp(
    createWebRouter({
      financeService: {
        async getPageData() {
          return {
            ...pages.transactions,
            freshness: "Fresh",
            transactions: [projected],
            transactionPageInfo: {
              has_more: false,
              next_cursor: null,
            },
            selectedTransaction: projected,
          };
        },
      },
      planningService: {
        async getTransactionSplit() {
          return {
            split_version: 3,
            lines: [
              { category: "Dining", amount_minor: -4_250 },
              { category: "Groceries", amount_minor: -5_750 },
            ],
          };
        },
      },
    }),
  );

  const result = await request(app)
    .get(
      "/transactions?category=Dining&transaction=split-parent",
    )
    .expect(200);

  assert.match(
    result.text,
    /href="\/transactions\?category=Dining&amp;transaction=split-parent"/,
  );
  assert.match(
    result.text,
    /id="selected-transaction-heading">Family market<\/h2>/,
  );
  assert.match(
    result.text,
    /Dining · Checking<\/span>\s+· <time[\s\S]*?>2026-07-20<\/time>/,
  );
  assert.match(result.text, /data-source-amount="-10000"/);
  assert.match(result.text, /name="expected_version" value="3"/);
  assert.match(result.text, /-\$42\.50/);
  assert.doesNotMatch(result.text, /Shopping · Checking/);
});

test("accounts show inventory with local rename and disclosed Settings controls", async () => {
  const html = await render("accounts", {
    pageTitle: "Accounts",
    activePath: "/accounts",
    query: { account: "account_demo_checking", asset: "asset_demo_vehicle" },
  });
  assert.match(html, /Cash balance/);
  assert.match(html, /\$108,308\.17/);
  assert.match(html, /Short-term worth/);
  assert.match(html, /\$105,493\.54/);
  assert.match(
    html,
    /Cash and brokerage balance − credit-card debt/,
  );
  assert.match(html, /Trading investments/);
  assert.match(html, /Retirement investments/);
  assert.match(html, /Manually tracked assets/);
  assert.match(html, /2024 vehicle/);
  assert.match(html, /\$34,714\.60/);
  assert.match(html, /id="account-account_demo_checking"/);
  assert.match(
    html,
    /<details class="account-row__actions" name="account-actions" data-account-actions>/,
  );
  assert.match(
    html,
    /data-account-actions-trigger="account_demo_checking"[\s\S]*?aria-label="Actions for Everyday checking"/,
  );
  assert.match(html, /ph-dots-three-vertical/);
  assert.match(html, /data-account-alias-edit="account_demo_checking"/);
  assert.match(html, /data-account-display-name="account_demo_checking"/);
  assert.match(html, /data-account-alias-dialog/);
  assert.match(html, /Plaid’s original name stays unchanged/);
  assert.match(html, /href="\/settings#account-account_demo_checking"/);
  assert.match(
    html,
    /href="\/settings\?asset=asset_demo_vehicle#asset-asset_demo_vehicle"/,
  );
  assert.doesNotMatch(html, /\/accounts\?account=/);
  assert.doesNotMatch(html, /Selected account/);
  assert.doesNotMatch(html, /Close account details/);
});

test("account balance-group changes survive an accounts page-model refresh", async (t) => {
  const { financeService, planningService } = await demoServices(t);
  const app = webApp(createWebRouter({ financeService, planningService }));
  const before = await request(app).get("/accounts").expect(200);
  assert.match(before.text, /\$108,308\.17/);

  await financeService.updateAccountBalanceGroup({
    account_id: "account_demo_brokerage",
    balance_group: "retirement",
  });

  const response = await request(app).get("/accounts").expect(200);
  const brokerageRow = response.text.match(
    /id="account-account_demo_brokerage"[\s\S]*?<\/div>\s*<\/section>/,
  )?.[0];

  assert.ok(brokerageRow);
  assert.match(brokerageRow, /Retirement/);
  assert.match(response.text, /\$44,877\.80/);
  assert.doesNotMatch(response.text, /\$108,308\.17/);
});

test("accounts show relative sync times with the exact instant in markup", async () => {
  const [account] = pages.accounts.accounts;
  assert.equal(account.syncLabel, "Synced");
  const html = await render("accounts", {
    pageTitle: "Accounts",
    activePath: "/accounts",
  });
  assert.match(
    html,
    new RegExp(
      `<time datetime="${escapeRegExp(account.syncedAt)}">Synced (?:just now|\\d+ minutes? ago)</time>`,
    ),
  );

  // The label is drawn at render time, so a cached model never goes stale.
  const syncedAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
  const staleHtml = await render("accounts", {
    pageTitle: "Accounts",
    activePath: "/accounts",
    accounts: [{ ...account, institution: "Chase", syncedAt }],
  });
  assert.ok(
    staleHtml.includes(`<time datetime="${syncedAt}">Synced 2 hours ago</time>`),
  );

  const partialHtml = await render("accounts", {
    pageTitle: "Accounts",
    activePath: "/accounts",
    accounts: [
      {
        ...account,
        institution: "Fidelity",
        syncedAt,
        syncStatus: "partial",
        syncLabel: "Partial sync",
      },
    ],
  });
  assert.match(partialHtml, />Partial sync 2 hours ago<\/time>/);
});

test("backend account controls stay admin-only while local aliases stay available", async () => {
  const html = await render("accounts", {
    pageTitle: "Accounts",
    activePath: "/accounts",
    viewer: {
      name: "Read only",
      email: "reader@example.com",
      initials: "RO",
      is_admin: false,
    },
  });
  assert.match(html, /href="\/accounts" aria-current="page"/);
  assert.match(html, /account-row--readonly/);
  assert.match(html, /data-account-actions-trigger="account_demo_checking"/);
  assert.match(html, /data-account-alias-edit="account_demo_checking"/);
  assert.doesNotMatch(html, /href="\/settings#account-/);
  assert.doesNotMatch(html, /Connect account/);
  assert.doesNotMatch(html, /Manage manual assets/);
});

test("portfolio exposes all, trading, and retirement views while preserving period", async () => {
  const retirement = { period: "1y", scope: "retirement" };
  const html = await render("portfolio", {
    ...(await pageModel("portfolio", retirement)),
    pageTitle: "Portfolio",
    activePath: "/portfolio",
    query: retirement,
  });
  assert.match(html, /aria-label="Investment account scope"/);
  assert.match(html, />All<\/a>/);
  assert.match(html, />Trading<\/a>/);
  assert.match(html, />Retirement<\/a>/);
  assert.match(html, /scope=all/);
  assert.match(html, /scope=trading/);
  assert.match(html, /scope=retirement/);
  assert.match(
    html,
    /href="\/portfolio\?period=1y&amp;scope=retirement" aria-current="page"/,
  );
  assert.match(html, /aria-label="Portfolio timeframe"/);
  assert.doesNotMatch(
    html,
    /<span>Selected period<\/span>/,
  );

  const taxable = { period: "1m", scope: "taxable" };
  const legacyModel = await pageModel("portfolio", taxable);
  assert.equal(legacyModel.portfolioData.scope, "trading");
  const legacy = await render("portfolio", {
    ...legacyModel,
    pageTitle: "Portfolio",
    activePath: "/portfolio",
    query: taxable,
  });
  assert.match(
    legacy,
    /href="\/portfolio\?period=1m&amp;scope=trading" aria-current="page"/,
  );
});

test("selected holdings open a detail dialog with position facts", async () => {
  const query = { period: "1m", scope: "all", holding: "VTI" };
  const model = await pageModel("portfolio", query);
  assert.equal(model.selectedHolding.symbol, "VTI");
  const html = await render("portfolio", {
    ...model,
    pageTitle: "Portfolio",
    activePath: "/portfolio",
    query,
  });

  assert.match(
    html,
    /<dialog[\s\S]*data-detail-query-key="holding"/,
  );
  assert.match(html, /data-detail-auto-open/);
  assert.match(html, /<dt>Account<\/dt><dd>Brokerage<\/dd>/);
  assert.match(html, /<dt>Shares<\/dt><dd>148\.2<\/dd>/);
  assert.match(html, /<dt>Cost basis<\/dt><dd>\$30,504\.00<\/dd>/);
  assert.match(html, /<dt>Holding ID<\/dt><dd><code>holding_demo_vti<\/code>/);
  assert.match(
    html,
    /data-detail-dialog-link\s+aria-current="true"/,
  );
  assert.doesNotMatch(html, /<section class="card selected-detail"/);
});

test("portfolio renders future equity only when Plaid exposes a positive value", async () => {
  const portfolioData = {
    scope: "trading",
    series: [],
    total_value: {
      amount_minor: 1_000_000,
      currency: "USD",
    },
    estimated_return_basis_points: null,
    external_cash_flow: {
      amount_minor: 0,
      currency: "USD",
    },
    period: { name: "1m" },
    warnings: [],
    future_equity: {
      total_value: {
        amount_minor: 425_000,
        currency: "USD",
      },
      valuation_basis: "provider_reported_price",
      holdings: [
        {
          holding_id: "holding-acme",
          account_id: "account-stock-plan",
          account_name: "Company stock plan",
          security_id: "security-acme",
          name: "Acme Corp.",
          ticker_symbol: "ACME",
          unvested_quantity: 4.25,
          estimated_share_price: {
            amount_minor: 100_000,
            currency: "USD",
          },
          value: {
            amount_minor: 425_000,
            currency: "USD",
          },
          observed_at: "2026-07-28T01:08:58.000Z",
          valuation_basis: "reported_vested_value",
        },
      ],
    },
  };
  const html = await render("portfolio", {
    pageTitle: "Portfolio",
    activePath: "/portfolio",
    query: { period: "1m", scope: "trading" },
    portfolioData,
    allocation: [{ label: "CUR:USD", value: 100 }],
  });

  assert.match(html, /id="future-equity-heading">Future equity</);
  assert.match(html, /aria-label="Unvested equity holdings"/);
  assert.match(html, /Company stock plan/);
  assert.match(html, />\s*4\.25\s*</);
  assert.match(html, /Estimated share price/);
  assert.match(html, /\$1,000\.00/);
  assert.match(html, /\$4,250\.00/);
  assert.match(
    html,
    /allocation-chart__center"><strong>1<\/strong><span>holdings<\/span>/,
  );
  assert.match(
    html,
    /Estimated at the provider’s reported price\. Not included in current portfolio value\./,
  );

  const hidden = await render("portfolio", {
    pageTitle: "Portfolio",
    activePath: "/portfolio",
    query: { period: "1m", scope: "trading" },
    portfolioData: { ...portfolioData, future_equity: null },
  });
  assert.doesNotMatch(hidden, /future-equity-heading/);
  assert.doesNotMatch(hidden, /No future equity/);
});

test("settings exposes account grouping and manual asset CRUD controls", async () => {
  const html = await render("settings", {
    pageTitle: "Settings",
    activePath: "/settings",
    query: { asset: "asset_demo_vehicle" },
  });
  assert.match(html, /data-account-group-form/);
  // Roles save on change, so the row has no Save button.
  const groupForm = html.match(/<form[^>]*data-account-group-form[\s\S]*?<\/form>/)?.[0] ?? "";
  assert.match(groupForm, /<select name="balance_group">/);
  assert.doesNotMatch(groupForm, /<button/);
  assert.match(html, /id="account-account_demo_checking"/);
  assert.match(html, /value="taxable_investment"/);
  assert.match(
    html,
    /Cash and brokerage balance − credit-card debt/,
  );
  assert.match(html, /data-manual-asset-create/);
  assert.match(html, /data-manual-asset-edit/);
  assert.match(
    html,
    /name="value" type="text" inputmode="decimal"/,
  );
  assert.match(
    html,
    /id="asset-asset_demo_vehicle"[\s\S]*?data-manual-asset-item="asset_demo_vehicle"[\s\S]*?open/,
  );
  assert.match(html, /data-manual-asset-archive="asset_demo_vehicle"/);
  assert.match(html, /value="34714\.60"/);
  assert.match(html, />Home \/ real estate</);
  assert.doesNotMatch(html, /href="#transaction-cleanup"/);
  assert.doesNotMatch(html, /data-transaction-cleanup/);
  assert.doesNotMatch(html, /data-cleanup-search/);
  assert.doesNotMatch(html, /data-cleanup-rules/);
  assert.doesNotMatch(html, /data-category-manager/);
});

test("settings shows insight status, timestamps, and admin toggle, run, and clear controls", async () => {
  const html = await render("settings", {
    pageTitle: "Settings",
    activePath: "/settings",
    insightStatus: {
      state: "paused",
      enabled: false,
      can_run: false,
      pause_reasons: [
        {
          message: "Insights were paused manually.",
        },
      ],
      data_stale: true,
      data_warnings: [
        {
          message: "Everyday checking has not finished syncing.",
        },
      ],
      last_run_at: "2026-07-28T09:00:00.000Z",
      last_run_status: "succeeded",
      next_scheduled_at: "2026-07-29T09:00:00.000Z",
      last_findings_generated_at: "2026-07-28T09:00:01.000Z",
      active_count: 4,
      archived_count: 2,
      total_count: 6,
    },
  });

  assert.match(html, /href="#insights">Insights</);
  assert.match(html, /<h2>Insight status<\/h2>/);
  assert.match(html, />\s*Paused\s*</);
  assert.match(html, /Why it’s paused/);
  assert.match(html, /Insights were paused manually\./);
  assert.match(html, /Connection warnings/);
  assert.match(html, /Everyday checking has not finished syncing\./);
  assert.match(html, /<dt>Last run<\/dt>/);
  assert.match(html, /Job succeeded/);
  assert.match(html, /<dt>Next scheduled run<\/dt>/);
  assert.match(html, /4 active · 2 archived/);
  assert.match(html, /data-insights-run/);
  assert.match(html, /data-insights-toggle/);
  assert.match(html, /data-insights-enabled="false"/);
  assert.match(html, />\s*Turn on insights\s*</);
  assert.match(
    html,
    /<button[^>]*data-insights-run[^>]*data-insights-can-run="false"[^>]*disabled[^>]*>/,
  );
  assert.match(
    html,
    /aria-describedby="insight-run-disabled-reason"/,
  );
  assert.match(html, />\s*Run insights now\s*</);
  assert.match(html, /class="insight-admin__danger"/);
  assert.match(html, /data-insights-clear-dialog-open/);
  assert.match(html, /<dialog[\s\S]*data-insights-clear-dialog/);
  assert.match(html, /Remove 6 stored insights/);
  assert.match(html, /Clear 6 insights/);
  assert.match(html, /data-insights-clear/);
  assert.match(html, />\s*Clear all insights\s*</);
  assert.match(
    html,
    /Feedback, ignored patterns, and classification corrections remain/,
  );
});

test("stale connection data warns without disabling insights", async () => {
  const html = await render("settings", {
    pageTitle: "Settings",
    activePath: "/settings",
    insightStatus: {
      state: "ready",
      enabled: true,
      can_run: true,
      pause_reasons: [],
      data_stale: true,
      data_warnings: [
        {
          message: "Vehicle loan is more than 24 hours out of date.",
        },
      ],
      last_run_at: null,
      last_run_status: null,
      next_scheduled_at: null,
      last_findings_generated_at: null,
      active_count: 0,
      archived_count: 0,
      total_count: 0,
    },
  });

  assert.match(html, /Insights are on and use the latest available data/);
  assert.match(html, /Using the latest available data/);
  assert.match(html, /Vehicle loan is more than 24 hours out of date/);
  assert.match(html, /data-insights-enabled="true"/);
  assert.match(html, />\s*Pause insights\s*</);
  assert.match(
    html,
    /<button[^>]*data-insights-run[^>]*data-insights-can-run="true"[^>]*>/,
  );
});

test("Format Rules manages nested spending categories without visibility switches", async () => {
  const html = await render("format-rules", {
    pageTitle: "Format Rules",
    activePath: "/format-rules/categories",
    formatRulesSection: "categories",
    spendingCategories: [
      {
        id: "category-car",
        name: "Car",
        path: "Car",
        depth: 0,
        classification: "flexible",
        parent_category_id: null,
        version: 2,
        transaction_count: 0,
        budget_line_count: 0,
        aliases: [],
      },
      {
        id: "category-gas",
        name: "Gas",
        path: "Car / Gas",
        depth: 1,
        classification: "flexible",
        parent_category_id: "category-car",
        version: 3,
        transaction_count: 12,
        budget_line_count: 2,
        aliases: [{ label: "TRANSPORTATION", type: "observed" }],
      },
      {
        id: "category-loan",
        name: "Auto Loan",
        path: "Car / Auto Loan",
        depth: 1,
        classification: "fixed",
        parent_category_id: "category-car",
        version: 1,
        transaction_count: 4,
        budget_line_count: 1,
        aliases: [],
      },
      {
        id: "category-tolls",
        name: "Tolls",
        path: "Car / Tolls",
        depth: 1,
        classification: "flexible",
        parent_category_id: "category-car",
        merged_into_category_id: "category-gas",
        merged_into_path: "Car / Gas",
        status: "merged",
        version: 4,
        transaction_count: 0,
        budget_line_count: 0,
        aliases: [{ label: "TOLLS", type: "observed" }],
      },
      {
        id: "category-other",
        name: "Other",
        path: "Other",
        depth: 0,
        classification: "flexible",
        parent_category_id: null,
        status: "active",
        is_system: true,
        version: 1,
        transaction_count: 2,
        budget_line_count: 0,
        aliases: [],
      },
    ],
  });

  assert.match(html, />Spending categories</);
  assert.match(
    html,
    /href="\/format-rules\/categories" aria-current="page">Categories</,
  );
  assert.match(html, /data-category-create-form/);
  assert.match(html, /data-category-edit-form/);
  assert.match(html, /data-category-edit-toggle/);
  assert.match(html, /data-category-merge-form/);
  assert.match(html, />Car \/ Gas</);
  assert.match(html, />Car \/ Auto Loan</);
  assert.match(html, />Car \/ Tolls</);
  assert.match(html, /Merged into <b>Car \/ Gas/);
  assert.match(html, /data-category-split/);
  assert.match(html, />Split out</);
  assert.match(html, /TRANSPORTATION/);
  assert.match(html, /value="fixed" selected>Fixed/);
  assert.match(html, />Fallback</);
  assert.match(html, /data-category-delete/);
  assert.doesNotMatch(html, /list-icon/);
  const otherRow = html.match(
    /<article[^>]*category-manager-row--system[\s\S]*?<\/article>/,
  )?.[0];
  assert.ok(otherRow);
  assert.doesNotMatch(otherRow, /data-category-select/);
  assert.match(
    otherRow,
    /data-category-merge-control hidden aria-hidden="true"/,
  );
  assert.doesNotMatch(otherRow, /data-category-edit-form/);
  assert.doesNotMatch(otherRow, /data-category-delete/);
  assert.ok(
    html.lastIndexOf("category-manager-row--system") >
      html.lastIndexOf('data-category-id="category-loan"'),
  );
  const categoryEditForms = [
    ...html.matchAll(
      /<form[^>]*data-category-edit-form[\s\S]*?<\/form>/g,
    ),
  ];
  assert.ok(categoryEditForms.length > 0);
  categoryEditForms.forEach(([form]) => {
    assert.doesNotMatch(form, />Save</);
  });
  assert.doesNotMatch(html, /data-classification-form/);
  assert.doesNotMatch(html, /name="fixed_category"/);
});

test("settings exposes Apple Card CSV preview, manual freshness, and card values", async () => {
  const html = await render("settings", {
    pageTitle: "Settings",
    activePath: "/settings",
    connections: [
      {
        id: "connection-apple-card",
        provider: "apple_card",
        ingestion_method: "csv",
        institution_name: "Apple Card",
        status: "active",
        imported_through_on: "2026-07-19",
        balance_as_of: "2026-07-18",
        current_balance_minor: 12_345,
        credit_limit_minor: 500_000,
        manual_update_due: true,
        last_imported_at: "2026-07-19T12:00:00.000Z",
        last_import: {
          new_row_count: 4,
          existing_row_count: 2,
          warning_count: 1,
        },
      },
    ],
  });

  assert.match(html, /Connect with Plaid/);
  assert.match(html, /Import Apple Card CSV/);
  assert.match(html, /Manual CSV · Posted through Jul 19/);
  assert.match(html, /Balance \$123\.45\s+as of Jul 18/);
  assert.match(html, /Limit \$5,000\.00/);
  assert.match(html, /Manual update due/);
  assert.match(html, /data-apple-card-import-form/);
  assert.match(html, /data-apple-card-values-form/);
  assert.match(html, /data-apple-card-remove/);
  assert.match(html, /never stored/);
  assert.doesNotMatch(html, /synced through/i);
});

test("Format Rules cleanup preloads raw values and leaves fuzzy rows unchecked", async () => {
  const html = await render("format-rules", {
    pageTitle: "Format Rules",
    activePath: "/format-rules",
    formatRulesSection: "rules",
    transactionTags: ["Household", "Reimbursable"],
    transactionCleanup: {
      query: "WHOLE FOODS MKT #1024",
      anchor: {
        id: "txn_anchor",
        display_name: "Whole Foods Market",
        raw_merchant: "WHOLE FOODS MKT #1024",
        raw_name: "WHOLE FOODS MKT #1024 BROOKLYN",
        category_primary: "Groceries",
        tags: ["Household"],
        posted_on: "2026-07-25",
        account_id: "account_checking",
        account_name: "Everyday checking",
        amount: { amount_minor: -13_842, currency: "USD" },
        similarity_basis_points: 10_000,
        match_reason: "source",
        preselected: true,
      },
      matches: [
        {
          id: "txn_fuzzy",
          display_name: "Whole Foods Mkt 117",
          raw_merchant: "WHOLEFDS MKT 117",
          raw_name: "WHOLEFDS MKT 117 BROOKLYN",
          category_primary: "Groceries",
          tags: [],
          posted_on: "2026-07-14",
          account_id: "account_sapphire",
          account_name: "Sapphire card",
          amount: { amount_minor: -6_249, currency: "USD" },
          similarity_basis_points: 7_642,
          match_reason: "similar_name",
          preselected: false,
        },
      ],
      available_tags: ["Household", "Reimbursable"],
    },
  });

  assert.equal(
    (html.match(/data-cleanup-match(?=\s)/g) ?? []).length,
    2,
  );
  assert.match(html, /Provider: WHOLE FOODS MKT #1024/);
  assert.match(html, /data-account-display-name="account_checking"/);
  assert.match(html, /76% match/);
  assert.match(
    html,
    /value="txn_anchor"[^>]*data-cleanup-select[^>]*checked/,
  );
  assert.match(
    html,
    /value="txn_fuzzy"[^>]*data-cleanup-select/,
  );
  assert.doesNotMatch(
    html,
    /value="txn_fuzzy"[^>]*checked/,
  );
  assert.match(html, /data-cleanup-change="display_name"/);
  assert.match(html, /data-cleanup-change="category_primary"/);
  assert.match(html, /data-cleanup-change="tags"/);
  assert.match(html, /data-cleanup-rerun/);
  assert.match(html, />Re-Run All</);
});

test("Format Rules exposes exact and contains automatic cleanup rules", async () => {
  const html = await render("format-rules", {
    pageTitle: "Format Rules",
    activePath: "/format-rules",
    formatRulesSection: "rules",
    transactionRules: [
      {
        id: "cleanup_rule_apple",
        matcher: {
          field: "normalized_name",
          mode: "contains",
          value: "AAPL SRV 0042",
          normalized_value: "aapl srv",
          amount: {
            operator: "less_than",
            amount_minor: 500_000,
          },
        },
        changes: {
          display_name: "Apple billing",
          category_primary: "Subscriptions",
          tags: ["Business"],
        },
        enabled: false,
        matched_transaction_count: 1,
        updated_at: "2026-07-27T10:00:00.000Z",
      },
    ],
  });

  assert.match(html, /data-cleanup-rules/);
  assert.match(
    html,
    /Transaction name contains “AAPL SRV 0042”/,
  );
  assert.match(html, /amount under \$5,000\.00/);
  assert.match(
    html,
    /Rename to Apple billing · Subscriptions · Business/,
  );
  assert.match(html, /1 matching posted transaction/);
  assert.match(html, /cleanup-rule-row--disabled/);
  assert.match(html, /data-cleanup-rule-new/);
  assert.match(html, /data-cleanup-rule-dialog/);
  assert.match(html, /data-cleanup-rule-edit/);
  assert.match(html, /data-cleanup-rule-delete/);
  assert.match(html, /data-cleanup-rule-toggle/);
  assert.match(
    html,
    /href="\/format-rules" aria-current="page">Rules</,
  );
  assert.match(html, /data-cleanup-search/);
  assert.match(html, /One-time cleanup/);
  assert.match(html, /data-cleanup-rerun/);
  assert.match(html, /data-cleanup-rule-amount-enabled/);
  assert.match(html, /Automatic matching/);
  assert.match(html, /class="cleanup-rule-form__amount-toggle"/);
  assert.match(html, /class="cleanup-rule-form__amount-value"/);
  assert.match(html, /aria-label="Amount comparison"/);
  assert.match(html, /aria-label="Amount"/);
  assert.match(html, /Changes to apply <small>\(optional\)<\/small>/);

  const matcherSelect = html.match(
    /<select[^>]*data-cleanup-rule-matcher-field[\s\S]*?<\/select>/,
  )?.[0];
  assert.ok(matcherSelect);
  assert.match(matcherSelect, /value="normalized_merchant"/);
  assert.match(matcherSelect, /value="normalized_name"/);
  const matcherModeSelect = html.match(
    /<select[^>]*data-cleanup-rule-matcher-mode[\s\S]*?<\/select>/,
  )?.[0];
  assert.ok(matcherModeSelect);
  assert.match(matcherModeSelect, /value="exact">Exact/);
  assert.match(
    matcherModeSelect,
    /value="contains">Contains \(fuzzy\)/,
  );
});

test("transaction pages follow cleanup-rule create, disable, and delete", async (t) => {
  const runtime = await demoServices(t);
  const { financeService, planningService } = runtime;
  const app = webApp(createWebRouter({ financeService, planningService }));
  const appleId = await latestPostedTransactionId("Apple Services", runtime);
  const before = await request(app)
    .get(`/transactions?transaction=${appleId}`)
    .expect(200);
  assert.match(
    before.text,
    /id="selected-transaction-heading">Apple Services</,
  );
  assert.match(before.text, /Subscriptions · Sapphire Preferred/);

  const created = await financeService.createTransactionCleanupRule({
    matcher: {
      field: "normalized_name",
      value: "AAPL SRV 0042",
    },
    changes: {
      display_name: "Apple billing",
      category_primary: "Shopping",
      tags: ["Tax"],
    },
    enabled: true,
  });
  const rule = created.rule;

  let rendered = await request(app)
    .get(`/transactions?transaction=${appleId}`)
    .expect(200);
  assert.match(
    rendered.text,
    /id="selected-transaction-heading">Apple billing</,
  );
  assert.match(rendered.text, /Shopping · Sapphire Preferred/);

  rendered = await request(app)
    .get(`/format-rules?transaction=${appleId}`)
    .expect(200);
  assert.match(
    rendered.text,
    /value="Apple billing"[\s\S]*?data-cleanup-display-name/,
  );
  assert.match(rendered.text, /Provider: Apple Services/);

  await financeService.updateTransactionCleanupRule({
    rule_id: rule.id,
    matcher: {
      field: rule.matcher.field,
      value: rule.matcher.value,
    },
    changes: rule.changes,
    enabled: false,
  });
  rendered = await request(app)
    .get(`/transactions?transaction=${appleId}`)
    .expect(200);
  assert.match(
    rendered.text,
    /id="selected-transaction-heading">Apple Services</,
  );
  assert.doesNotMatch(
    rendered.text,
    /id="selected-transaction-heading">Apple billing</,
  );

  await financeService.updateTransactionCleanupRule({
    rule_id: rule.id,
    matcher: {
      field: rule.matcher.field,
      value: rule.matcher.value,
    },
    changes: rule.changes,
    enabled: true,
  });
  rendered = await request(app)
    .get(`/transactions?transaction=${appleId}`)
    .expect(200);
  assert.match(
    rendered.text,
    /id="selected-transaction-heading">Apple billing</,
  );

  await financeService.deleteTransactionCleanupRule({
    rule_id: rule.id,
  });
  rendered = await request(app)
    .get(`/transactions?transaction=${appleId}`)
    .expect(200);
  assert.match(
    rendered.text,
    /id="selected-transaction-heading">Apple Services</,
  );
  assert.doesNotMatch(
    rendered.text,
    /id="selected-transaction-heading">Apple billing</,
  );
});

test("global search offers compact entity filters", async () => {
  const html = await render("dashboard");
  assert.match(html, /data-search-entity-type/);
  assert.match(html, /value="manual_asset">Assets</);
  assert.match(html, /value="transaction">Transactions</);
});

test("active insights lead with actions and keep lifecycle controls compact", async () => {
  const html = await render("insights", {
    pageTitle: "Insights",
    activePath: "/insights",
    insightView: "active",
  });
  const allInsights = Object.values(pages.insights.insights).flat();
  const spendLess = allInsights.find(
    (insight) => insight.bucket === "spend_less",
  );
  assert.ok(spendLess);
  assert.equal((html.match(/class="insight-summary card"/g) ?? []).length, 1);
  assert.match(html, /aria-label="Insight status"/);
  assert.match(html, /href="\/insights" aria-current="page"/);
  assert.match(html, /data-bulk-insights data-insight-view="active"/);
  assert.match(html, /data-insight-bulk-start/);
  assert.match(html, />\s*Select multiple\s*</);
  assert.match(html, /data-insight-selection-bar[\s\S]*?hidden/);
  assert.match(html, /data-bulk-insight-card/);
  assert.match(html, /class="insight-select-control" hidden/);
  assert.ok(
    html.includes(`>Select ${escapeHtml(spendLess.actionTitle)}<`),
  );
  assert.match(html, /data-insight-select-all/);
  assert.match(html, /data-insight-bulk-action/);
  assert.match(html, /<option value="archive">Archive<\/option>/);
  assert.match(html, /<option value="ignore">Ignore similar<\/option>/);
  assert.match(
    html,
    /<option value="report_incorrect">Incorrect<\/option>/,
  );
  assert.match(html, /data-insight-bulk-reason/);
  assert.doesNotMatch(html, /<option value="restore">Restore<\/option>/);
  const groups = [
    ["review_now", "review-now", "Review now"],
    ["spend_less", "spend-less", "Spend less"],
    ["change_habit", "change-a-habit", "Change a habit"],
    ["investment_risk", "investment-risk", "Investment risk"],
  ];
  for (const [bucket, id, title] of groups) {
    const shown = allInsights.some((insight) => insight.bucket === bucket);
    assert.equal(html.includes(`id="${id}"`), shown, `${id} section`);
    assert.equal(
      html.includes(`<h2 id="${id}-heading">${title}</h2>`),
      shown,
      `${title} heading`,
    );
  }
  for (const id of ["review-now", "spend-less", "investment-risk"]) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(
    html,
    new RegExp(
      `<h3>${escapeRegExp(escapeHtml(spendLess.actionTitle))}</h3>\\s*<p class="insight-timeframe">${escapeRegExp(spendLess.timeframe)}</p>\\s*<p class="insight-card__detail">${escapeRegExp(escapeHtml(spendLess.detail))}</p>`,
    ),
  );
  assert.match(html, /class="button button--secondary insight-card__solve"/);
  assert.match(
    html,
    new RegExp(
      `aria-label="Actions for ${escapeRegExp(escapeHtml(spendLess.actionTitle))}"[^>]*>\\s*Actions`,
    ),
  );
  assert.match(html, /data-insight-action="archive"/);
  assert.match(html, /data-insight-action="ignore"/);
  assert.match(html, /data-insight-action="report_incorrect"/);
  assert.match(html, /data-reason-code="not_subscription"/);
  assert.match(html, /data-insight-action="delete"/);
  const background = allInsights.filter(
    (insight) => insight.bucket === "context",
  );
  assert.ok(background.length);
  const contextStart = html.indexOf('<details class="insight-context">');
  assert.notEqual(contextStart, -1);
  for (const insight of background) {
    assert.ok(
      html.indexOf(`<h3>${escapeHtml(insight.actionTitle)}</h3>`) >
        contextStart,
      `${insight.actionTitle} sits in background context`,
    );
  }
  assert.doesNotMatch(
    html,
    /class="insight-card__topline"|class="tag">Spend less/,
  );

  const memberHtml = await render("insights", {
    pageTitle: "Insights",
    activePath: "/insights",
    insightView: "active",
    viewer: { ...DEMO_VIEWER, is_admin: false },
  });
  assert.doesNotMatch(memberHtml, /data-insight-bulk-start/);
  assert.doesNotMatch(memberHtml, /data-insight-selection-bar/);
  assert.doesNotMatch(memberHtml, /data-bulk-insight-card/);
  assert.doesNotMatch(memberHtml, /data-insight-select/);
});

test("stale insight data warns without claiming generation is paused", async () => {
  const html = await render("insights", {
    pageTitle: "Insights",
    activePath: "/insights",
    insightData: { enabled: true, partial: true },
  });

  assert.match(html, /class="notification notification--warning"/);
  assert.match(html, /data-dismissible-notification="insights-stale"/);
  assert.match(html, /data-notification-dismiss/);
  assert.match(html, /Some data may be out of date/);
  assert.match(html, /Insights still run with the latest available data/);
  assert.doesNotMatch(html, /Insights are paused/);
});

test("insight archive exposes restore, incorrect, and confirmed delete actions", async (t) => {
  const runtime = await demoServices(t);
  const { insights } = await pageModel("insights", {}, runtime);
  const actor = { id: DEMO_VIEWER.id, isAdmin: true };
  const archived = insights.investments.find((insight) => !insight.isDemoted);
  const incorrect = insights.subscriptions.find(
    (insight) => !insight.isDemoted,
  );
  await runtime.financeService.actOnFinding(
    { finding_id: archived.id, action: "archive" },
    actor,
  );
  await runtime.financeService.actOnFinding(
    {
      finding_id: incorrect.id,
      action: "report_incorrect",
      reason_code: "wrong_data",
    },
    actor,
  );
  const archive = await pageModel("insights", { view: "archive" }, runtime);
  assert.equal(archive.insightView, "archive");
  assert.deepEqual(
    Object.values(archive.insights)
      .flat()
      .map((insight) => insight.id)
      .sort(),
    [archived.id, incorrect.id].sort(),
  );
  const html = await render("insights", {
    ...archive,
    pageTitle: "Insights",
    activePath: "/insights",
  });

  assert.match(html, /href="\/insights\?view=archive" aria-current="page"/);
  assert.match(html, /Restore a finding or delete it permanently\./);
  assert.match(html, /id="archive-heading"/);
  assert.match(html, /data-insight-view="archive"/);
  assert.match(html, /data-insight-bulk-start/);
  assert.match(html, /<option value="restore">Restore<\/option>/);
  assert.doesNotMatch(html, /<option value="archive">Archive<\/option>/);
  assert.doesNotMatch(html, /<option value="ignore">Ignore similar<\/option>/);
  assert.match(html, /data-insight-action="restore"/);
  assert.match(html, /data-insight-action="report_incorrect"/);
  assert.match(html, /data-insight-action="delete"/);
  assert.match(html, /Delete this insight permanently\?/);
  assert.match(html, />Archived</);
  assert.match(html, />Incorrect</);
  assert.ok(html.includes(`<h3>${escapeHtml(archived.actionTitle)}</h3>`));
  assert.ok(html.includes(`<h3>${escapeHtml(incorrect.actionTitle)}</h3>`));
  assert.doesNotMatch(html, /id="review-now"/);

  const memberHtml = await render("insights", {
    ...archive,
    pageTitle: "Insights",
    activePath: "/insights",
    viewer: { ...DEMO_VIEWER, is_admin: false },
  });
  assert.doesNotMatch(memberHtml, /data-insight-bulk-start/);
  assert.doesNotMatch(memberHtml, /data-bulk-insight-card/);
});

test("recurring view includes functional monthly and annual values", async () => {
  const html = await render("recurring", {
    pageTitle: "Recurring",
    activePath: "/recurring",
  });
  const { subscriptions, overview } = pages.recurring;
  const monthly = subscriptions.reduce(
    (sum, subscription) => sum + subscription.amount.amount_minor,
    0,
  );
  const annual = subscriptions.reduce(
    (sum, subscription) => sum + subscription.annual.amount_minor,
    0,
  );
  assert.ok(subscriptions.length > 0);
  assert.equal(monthly, overview.subscriptions.amount_minor);
  assert.equal(annual, monthly * 12);
  assert.match(html, /data-period="monthly"/);
  assert.match(html, /data-period="annual"/);
  assert.ok(
    html.includes(
      `data-recurring-total data-monthly="${formatMoney({ amount_minor: monthly, currency: "USD" })}" data-annual="${formatMoney({ amount_minor: annual, currency: "USD" })}"`,
    ),
  );
  assert.match(html, /Utilities/);
  assert.doesNotMatch(html, /Inactive recurring payments/);
});

test("recurring view separates frequent spending and opens classification evidence in a modal", async () => {
  const selectedRecurring = {
    id: "stream-shell",
    name: "Shell Oil",
    cadence: "Monthly",
    account: "Everyday card",
    accountId: "account-card",
    amount: { amount_minor: 5_000, currency: "USD" },
    annual: { amount_minor: 60_000, currency: "USD" },
    icon: "ph-repeat",
    state: "active",
    next: "2026-08-01",
    type: "frequent_spending",
    category: "Transportation",
    detectedType: "frequent_spending",
    classificationSignals: {
      classification_confidence_basis_points: 9_000,
    },
    transactions: [
      {
        id: "txn-shell",
        merchant: "Shell Oil",
        date: "Jul 1",
        amount: { amount_minor: -5_000, currency: "USD" },
      },
    ],
  };
  const html = await render("recurring", {
    pageTitle: "Recurring",
    activePath: "/recurring",
    frequentSpending: [selectedRecurring],
    selectedRecurring,
  });

  assert.match(html, /id="frequent-spending-heading"/);
  assert.match(html, /Merchants you buy from often\./);
  assert.match(html, /Transportation/);
  assert.match(html, /data-detail-query-key="item"/);
  assert.match(
    html,
    /data-endpoint="\/api\/v1\/recurring\/stream-shell\/classification"/,
  );
  assert.match(
    html,
    /href="\/transactions\?transaction=txn-shell"/,
  );
});

test("shared header keeps account tools in the user menu, not primary navigation", async () => {
  const html = await render("accounts", {
    pageTitle: "Accounts",
    activePath: "/accounts",
    viewer: {
      name: "Authenticated Person",
      email: "person@example.com",
      initials: "AP",
      is_admin: true,
    },
  });
  assert.match(html, /<form class="account-menu__logout" action="\/auth\/logout" method="post">/);
  assert.match(html, /name="_csrf" value="csrf-test-value"/);
  assert.match(html, /Authenticated Person/);
  assert.match(html, /summary aria-label="Open user menu"/);
  assert.match(
    html,
    /href="\/accounts" aria-current="page"[\s\S]*?ph-bank[\s\S]*?Accounts/,
  );
  assert.match(
    html,
    /href="\/format-rules"[\s\S]*?ph-magic-wand[\s\S]*?Format Rules/,
  );
  const primaryNavigation =
    html.match(
      /<nav class="desktop-nav" aria-label="Primary navigation">([\s\S]*?)<\/nav>/,
    )?.[1] ?? "";
  const mobileNavigation =
    html.match(
      /<nav class="mobile-nav" aria-label="Mobile navigation"[\s\S]*?>([\s\S]*?)<\/nav>/,
    )?.[1] ?? "";
  assert.doesNotMatch(primaryNavigation, />Accounts</);
  assert.doesNotMatch(primaryNavigation, />Format Rules</);
  assert.doesNotMatch(mobileNavigation, />Accounts/);
  assert.doesNotMatch(mobileNavigation, />Format Rules/);
  assert.doesNotMatch(html, /Francis/);
});

test("auth, empty, and error states render without application data dependencies", async () => {
  const login = await render("auth/login", { pageTitle: "Sign in", error: "not-allowed" });
  const empty = await render("states/empty", { pageTitle: "Connect your finances" });
  const error = await render("states/error", { pageTitle: "Something needs attention", requestId: "req_test", statusCode: 503 });
  const notFound = await render("states/error", { pageTitle: "Page not found", requestId: "req_404", statusCode: 404, message: "That page does not exist." });

  assert.match(login, /Continue with Duo/);
  assert.match(login, /Sign-in failed/);
  assert.match(empty, /Connect finances/);
  assert.doesNotMatch(empty, /\$3,000|Example category|data-chart="spending"/);
  assert.match(error, /Request ID: req_test/);
  assert.match(notFound, /That page isn’t here/);
  assert.match(notFound, /Back to dashboard/);
});

test("page models stay arithmetically consistent across views", () => {
  const sum = (items, amount) =>
    items.reduce((total, item) => total + amount(item), 0);
  const { dashboard, transactions, recurring, portfolio, accounts } = pages;
  const spending = dashboard.overview.spending.amount_minor;
  const details = transactions.spendingDetails;

  // Both pages default to this month.
  assert.equal(details.total.amount_minor, spending);
  assert.equal(transactions.overview.spending.amount_minor, spending);
  assert.equal(
    sum(details.categories, (category) => category.amount.amount_minor),
    spending,
  );
  assert.equal(sum(details.seriesValues, (value) => value), spending);
  assert.equal(
    sum(details.categories, (category) => category.count),
    details.transactionCount,
  );
  // Categories with no spending this month drop out of the list, so their
  // prior-period spending appears only in the prior total.
  assert.ok(
    sum(details.categories, (category) => category.previousAmount.amount_minor) <=
      details.previousTotal.amount_minor,
  );
  // The dashboard previews the largest categories as shares of the total.
  assert.ok(
    sum(dashboard.categories, (category) => category.amount.amount_minor) <=
      spending,
  );
  for (const category of dashboard.categories) {
    assert.equal(
      category.percent,
      Math.round((category.amount.amount_minor * 10_000) / spending) / 100,
    );
  }

  assert.equal(
    sum(recurring.subscriptions, (item) => item.amount.amount_minor),
    recurring.overview.subscriptions.amount_minor,
  );
  assert.equal(
    recurring.overview.subscriptions.amount_minor,
    dashboard.overview.subscriptions.amount_minor,
  );

  const groupTotal = (...groups) =>
    sum(
      accounts.accounts.filter((account) =>
        groups.includes(account.balanceGroup),
      ),
      (account) => account.balance.amount_minor,
    );
  const portfolioTotal = portfolio.overview.portfolio.amount_minor;
  assert.equal(
    sum(portfolio.holdings, (holding) => holding.value.amount_minor),
    portfolioTotal,
  );
  assert.equal(groupTotal("taxable_investment", "retirement"), portfolioTotal);
  assert.equal(accounts.overview.portfolio.amount_minor, portfolioTotal);

  const cashBalance = groupTotal("cash", "taxable_investment");
  const shortTermWorth = cashBalance - groupTotal("credit_card");
  const netWorth =
    groupTotal("cash", "taxable_investment", "retirement") +
    sum(accounts.manualAssets, (asset) => asset.value.amount_minor) -
    groupTotal("credit_card", "loan");
  for (const overview of [accounts.overview, dashboard.overview]) {
    assert.equal(overview.cashBalance.amount_minor, cashBalance);
    assert.equal(overview.shortTermWorth.amount_minor, shortTermWorth);
    assert.equal(overview.netWorth.amount_minor, netWorth);
  }
  assert.equal(formatMoney({ amount_minor: 8564, currency: "USD" }), "$85.64");
  assert.equal(formatMoney({ amount_minor: 219100, currency: "USD" }, { sign: true }), "+$2,191.00");
});
