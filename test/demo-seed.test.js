import assert from "node:assert/strict";
import test from "node:test";

import { workspaceDate } from "../app/services/planningAnalytics.js";
import { demoConfig, demoServices } from "./support/demo.js";

test("the demo seed is a dated household the real jobs have processed", async (t) => {
  const { pool } = await demoServices(t);
  const query = async (sql) => (await pool.query(sql)).rows;
  const today = workspaceDate(new Date(), "America/Los_Angeles");

  const [ledger] = await query(`
    SELECT count(*)::int AS count, min(posted_on)::text AS first,
      max(posted_on)::text AS last
    FROM transactions
  `);
  assert.ok(ledger.count > 900);
  assert.equal(ledger.last, today);
  assert.ok(ledger.first < `${Number(today.slice(0, 4)) - 1}${today.slice(4)}`);

  // Today's snapshot is the account's balance; history replays the ledger.
  const drift = await query(`
    SELECT a.name FROM accounts a
    JOIN daily_account_snapshots s
      ON s.account_id = a.id AND s.snapshot_on = (now() AT TIME ZONE 'America/Los_Angeles')::date
    WHERE s.current_balance_minor IS DISTINCT FROM a.current_balance_minor
  `);
  assert.deepEqual(drift, []);
  const negative = await query(`
    SELECT DISTINCT a.name FROM daily_account_snapshots s
    JOIN accounts a ON a.id = s.account_id
    WHERE s.current_balance_minor < 0
  `);
  assert.deepEqual(negative, []);

  const streams = await query(`
    SELECT display_name FROM recurring_streams
    WHERE stream_type = 'subscription' AND status = 'active'
  `);
  for (const name of ["Adobe", "Disney+", "Spotify"]) {
    assert.ok(streams.some((stream) => stream.display_name === name), name);
  }
  const findings = (await query("SELECT finding_type FROM insight_findings"))
    .map((finding) => finding.finding_type);
  for (const type of ["possible_duplicate", "price_increase", "concentration"]) {
    assert.ok(findings.includes(type), type);
  }
  const [search] = await query(`
    SELECT count(*)::int AS count FROM search_documents
    WHERE entity_type = 'transaction'
  `);
  assert.equal(search.count, ledger.count);
});

test("each demo runtime writes to its own copy", async (t) => {
  const first = await demoServices(t);
  const second = await demoServices(t);
  await first.pool.query("DELETE FROM transactions");

  const count = async ({ pool }) =>
    (await pool.query("SELECT count(*)::int AS count FROM transactions"))
      .rows[0].count;
  assert.equal(await count(first), 0);
  assert.ok((await count(second)) > 900);
});

test("DEMO_NOW pins demo time and is refused outside demo mode", () => {
  assert.equal(
    demoConfig({ DEMO_NOW: "2026-07-26T18:42:00Z" }).demoNow,
    "2026-07-26T18:42:00Z",
  );
  assert.throws(
    () => demoConfig({ DEMO_NOW: "next tuesday" }),
    /DEMO_NOW must be an ISO time/,
  );
  assert.throws(
    () =>
      demoConfig({
        DEMO_MODE: "false",
        DATABASE_URL: "postgres://localhost/money",
        DEMO_NOW: "2026-07-26T18:42:00Z",
      }),
    /needs DEMO_MODE=true/,
  );
});

test("the category settings count each category's transactions", async (t) => {
  const { financeService } = await demoServices(t);
  const page = await financeService.getPageData("settings", {
    query: {},
    user: { id: "demo-user" },
  });
  const groceries = page.spendingCategories.find(
    (category) => category.name === "Groceries",
  );
  assert.ok(groceries.transaction_count > 0);
  assert.ok(groceries.budget_line_count > 0);
});
