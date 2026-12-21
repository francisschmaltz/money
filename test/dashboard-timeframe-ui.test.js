import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";

import ejs from "ejs";

import { demoPage } from "./support/demo.js";
import { formatMoney, viewHelpers } from "../app/routes/web.js";

const dashboardView = path.resolve("app/views/dashboard.ejs");
const demo = await demoPage(test, "dashboard");

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function trendClass(direction) {
  return direction === "up"
    ? "trend--negative"
    : direction === "down"
      ? "trend--positive"
      : "";
}

async function renderDashboard(overrides = {}) {
  return ejs.renderFile(dashboardView, {
    ...demo,
    ...viewHelpers,
    activePath: "/",
    currentPath: "/",
    pageTitle: "Dashboard",
    pageDescription: "Description",
    query: {},
    csrfToken: "csrf-test-value",
    dashboardPeriod: {
      name: "1m",
      label: "Past month",
      comparison_label: "in the past month",
      start_on: "2026-06-26",
      end_on: "2026-07-27",
    },
    ...overrides,
  });
}

test("dashboard makes the one-month balance-history timeframe explicit by default", async () => {
  const html = await renderDashboard();

  assert.match(html, /aria-label="Balance history timeframe"/);
  assert.match(
    html,
    /href="\/\?period=1w"[^>]*>1W<\/a>/,
  );
  assert.match(
    html,
    /href="\/\?period=1m"[^>]*aria-current="true"[^>]*>1M<\/a>/,
  );
  assert.match(
    html,
    /href="\/\?period=1y"[^>]*>1Y<\/a>/,
  );
  assert.match(
    html,
    /href="\/\?period=all"[^>]*>All<\/a>/,
  );
});

test("dashboard keeps the compact balance selector below the history chart without segment rows", async () => {
  const html = await renderDashboard();
  const chartPosition = html.indexOf('data-chart="line"');
  const balanceSwitcherPosition = html.indexOf(
    'aria-label="Dashboard balance view"',
  );

  assert.notEqual(chartPosition, -1);
  assert.notEqual(balanceSwitcherPosition, -1);
  assert.ok(
    chartPosition < balanceSwitcherPosition,
    "expected the balance metric switcher below the history chart",
  );
  assert.match(
    html,
    /data-balance-metric="cash"[\s\S]*?aria-pressed="true"[\s\S]*?>Cash<\/button>/,
  );
  assert.match(html, />Short Term<\/button>/);
  assert.match(html, />Retirement<\/button>/);
  assert.match(html, />Net Worth<\/button>/);
  assert.doesNotMatch(html, /class="split-metrics/);
  assert.doesNotMatch(html, /data-balance-detail-/);
});

test("dashboard labels every independently scoped section instead of implying one global timeframe", async () => {
  const html = await renderDashboard();

  const [weekly, investments, subscriptions] = [
    "weekly",
    "investments",
    "subscriptions",
  ].map((family) =>
    demo.insights[family].find((insight) => !insight.isDemoted),
  );
  assert.ok(weekly && investments && subscriptions);
  assert.match(
    weekly.timeframe,
    /^[A-Z][a-z]{2} \d{1,2}–(?:[A-Z][a-z]{2} )?\d{1,2} vs [A-Z][a-z]{2} \d{1,2}–(?:[A-Z][a-z]{2} )?\d{1,2}$/,
  );
  assert.ok(
    html.includes(`<p class="insight-timeframe">${weekly.timeframe}</p>`),
  );
  assert.equal(investments.timeframe, "Last 1 month");
  assert.match(html, /<p class="insight-timeframe">Last 1 month<\/p>/);
  assert.equal(subscriptions.timeframe, "Current active subscriptions");
  assert.match(
    html,
    /<p class="insight-timeframe">Current active subscriptions<\/p>/,
  );
  assert.match(
    html,
    /<p class="card-kicker">This month<\/p>\s*<h2 id="spending-heading">Spend by category<\/h2>/,
  );
  assert.match(demo.spendingMoMLabel, /^[+-]?\d+\.\d% MoM$/);
  assert.match(
    html,
    new RegExp(
      `<strong>${escapeRegExp(formatMoney(demo.overview.spending))}</strong>\\s*<span class="mom-change ${trendClass(demo.spendingTrendDirection)}">${escapeRegExp(demo.spendingMoMLabel)}</span>`,
    ),
  );
  assert.ok(demo.categories.length > 0);
  for (const category of demo.categories) {
    const momClass =
      category.momBasisPoints == null ? "" : trendClass(category.momDirection);
    assert.match(
      html,
      new RegExp(
        `class="category-row__label"><strong>${escapeRegExp(category.label)}</strong><small>${escapeRegExp(category.percent)}% of spending</small></span>\\s*<span class="category-row__value">\\s*<strong>${escapeRegExp(formatMoney(category.amount))}</strong>\\s*<small class="${momClass}">${escapeRegExp(category.momLabel)}</small>`,
      ),
      `${category.label} shows its amount and month-over-month change`,
    );
  }
  assert.match(html, /Latest activity across all accounts/);
  assert.doesNotMatch(html, />Current period</);
  assert.doesNotMatch(html, /over the displayed history/);
});

test("dashboard marks a selected non-default history timeframe", async () => {
  const html = await renderDashboard({
    query: { period: "1y", metric: "retirement" },
    dashboardPeriod: {
      name: "1y",
      label: "Past year",
      comparison_label: "in the past year",
      start_on: "2025-07-26",
      end_on: "2026-07-27",
    },
  });

  assert.match(
    html,
    /href="\/\?period=1y(?:&amp;metric=retirement)?"[^>]*aria-current="true"[^>]*>1Y<\/a>/,
  );
  assert.doesNotMatch(
    html,
    /href="\/\?period=1m(?:&amp;metric=retirement)?"[^>]*aria-current="true"/,
  );
});
