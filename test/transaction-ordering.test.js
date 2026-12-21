import assert from "node:assert/strict";
import test from "node:test";

import pg from "pg";

import { PgFinanceRepository } from "../app/db/financeRepository.js";

test("the ledger sorts and pages by the date it shows", async (context) => {
  if (!process.env.DATABASE_URL) {
    context.skip("DATABASE_URL is not configured");
    return;
  }
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  const workspace = `ordering_${process.pid}`;
  context.after(async () => {
    await pool.query("DELETE FROM workspaces WHERE id = $1", [workspace]);
    await pool.end();
  });
  await pool.query("INSERT INTO workspaces (id, name) VALUES ($1, 'Ordering')", [workspace]);
  await pool.query(
    `INSERT INTO finance_connections
       (id, workspace_id, provider, ingestion_method, freshness_mode, status)
     VALUES ($1 || '_conn', $1, 'plaid', 'plaid', 'automatic', 'active')`,
    [workspace],
  );
  await pool.query(
    `INSERT INTO accounts (id, workspace_id, connection_id, provider_account_id, name, type)
     VALUES ($1 || '_acct', $1, $1 || '_conn', 'pa', 'Card', 'credit')`,
    [workspace],
  );
  // Posted order (c, b, a) disagrees with authorized order (a, c, b).
  for (const [suffix, postedOn, authorizedOn] of [
    ["a", "2026-12-16", "2026-12-19"],
    ["b", "2026-12-18", "2026-11-27"],
    ["c", "2026-12-19", "2026-12-18"],
  ]) {
    await pool.query(
      `INSERT INTO transactions
         (id, workspace_id, account_id, provider_transaction_id, name,
          amount_minor, posted_on, authorized_on, cash_flow_role)
       VALUES ($1 || '_' || $2, $1, $1 || '_acct', $2, 'Shop ' || $2,
               -1000, $3, $4, 'spending')`,
      [workspace, suffix, postedOn, authorizedOn],
    );
  }

  const repository = new PgFinanceRepository(pool);
  const seen = [];
  let cursor = null;
  do {
    const page = await repository.listTransactions(workspace, { limit: 1, cursor });
    seen.push(...page.transactions.map((row) => [row.id.split("_").at(-1), row.occurred_on]));
    cursor = page.pageInfo.next_cursor;
  } while (cursor);

  assert.deepEqual(seen, [
    ["a", "2026-12-19"],
    ["c", "2026-12-18"],
    ["b", "2026-11-27"],
  ]);
});
