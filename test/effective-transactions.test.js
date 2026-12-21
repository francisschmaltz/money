import assert from "node:assert/strict";
import test from "node:test";

import pg from "pg";

// The effective category and treatment tables must always equal the views
// that define them, whichever table a write touches.
const DRIFT = `
  SELECT
    (SELECT count(*) FROM (
      SELECT transaction_id, category_id, category_name, source_category_label
      FROM transaction_effective_spending_categories
      EXCEPT
      SELECT transaction_id, category_id, category_name, source_category_label
      FROM transaction_effective_spending_categories_source
    ) stale_categories)
    + (SELECT count(*) FROM (
      SELECT transaction_id, category_id, category_name, source_category_label
      FROM transaction_effective_spending_categories_source
      EXCEPT
      SELECT transaction_id, category_id, category_name, source_category_label
      FROM transaction_effective_spending_categories
    ) missing_categories)
    + (SELECT count(*) FROM (
      SELECT transaction_id, effective_cash_flow_role
      FROM transaction_effective_spending_treatments
      EXCEPT
      SELECT transaction_id, effective_cash_flow_role
      FROM transaction_effective_spending_treatments_source
    ) stale_treatments)
    + (SELECT count(*) FROM (
      SELECT transaction_id, effective_cash_flow_role
      FROM transaction_effective_spending_treatments_source
      EXCEPT
      SELECT transaction_id, effective_cash_flow_role
      FROM transaction_effective_spending_treatments
    ) missing_treatments) AS drift
`;

test("effective transaction tables follow every write that affects them", async (context) => {
  if (!process.env.DATABASE_URL) {
    context.skip("DATABASE_URL is not configured");
    return;
  }
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query("BEGIN");
  context.after(async () => {
    await client.query("ROLLBACK");
    await client.end();
  });

  const drift = async (step) => {
    const { rows } = await client.query(DRIFT);
    assert.equal(Number(rows[0].drift), 0, step);
  };
  const workspace = "effective_test";
  await client.query(
    "INSERT INTO workspaces (id, name) VALUES ($1, 'Effective test')",
    [workspace],
  );
  await client.query(
    `INSERT INTO finance_connections
       (id, workspace_id, provider, ingestion_method, freshness_mode, status)
     VALUES ('effective_conn', $1, 'plaid', 'plaid', 'automatic', 'active')`,
    [workspace],
  );
  await client.query(
    `INSERT INTO accounts
       (id, workspace_id, connection_id, provider_account_id, name, type)
     VALUES ('effective_acct', $1, 'effective_conn', 'pa', 'Checking', 'depository')`,
    [workspace],
  );
  const insertTransaction = (id, merchant, original = null) =>
    client.query(
      `INSERT INTO transactions
         (id, workspace_id, account_id, provider_transaction_id, merchant_name,
          normalized_merchant, name, normalized_name, category_primary,
          amount_minor, posted_on, original_transaction_id, cash_flow_role)
       VALUES ($1, $2, 'effective_acct', $1, $3, lower($3), $3, lower($3),
               'FOOD_AND_DRINK', -1500, current_date, $4, 'spending')`,
      [id, workspace, merchant, original],
    );

  await insertTransaction("effective_txn_1", "Blue Bottle");
  await insertTransaction("effective_txn_2", "Blue Bottle Refund", "effective_txn_1");
  await drift("inserted transactions");

  await client.query(
    "UPDATE transactions SET normalized_merchant = 'corner cafe' WHERE id = 'effective_txn_1'",
  );
  await drift("an original transaction changed under its refund");

  await client.query(
    `INSERT INTO transaction_cleanup_rules
       (id, workspace_id, match_field, match_value, normalized_match_value,
        category_primary, cash_flow_role, match_mode)
     VALUES ('effective_rule', $1, 'normalized_merchant', 'corner cafe',
             'corner cafe', 'TRAVEL', 'transfer', 'exact')`,
    [workspace],
  );
  await drift("a cleanup rule was added");
  const { rows: ruled } = await client.query(
    `SELECT effective_cash_flow_role
     FROM transaction_effective_spending_treatments
     WHERE transaction_id = 'effective_txn_1'`,
  );
  assert.equal(ruled[0].effective_cash_flow_role, "transfer");

  await client.query(
    `INSERT INTO categorization_overrides
       (id, workspace_id, normalized_merchant, cash_flow_role)
     VALUES ('effective_override', $1, 'blue bottle refund', 'obligation')`,
    [workspace],
  );
  await drift("a merchant override was added");
  await client.query(
    "UPDATE categorization_overrides SET normalized_merchant = 'other' WHERE id = 'effective_override'",
  );
  await drift("a merchant override moved to another merchant");
  await client.query("DELETE FROM transaction_cleanup_rules WHERE id = 'effective_rule'");
  await drift("a cleanup rule was removed");

  await client.query("DELETE FROM transactions WHERE id = 'effective_txn_2'");
  const { rows: removed } = await client.query(
    "SELECT count(*) FROM transaction_effective_spending_categories WHERE transaction_id = 'effective_txn_2'",
  );
  assert.equal(Number(removed[0].count), 0);
});
