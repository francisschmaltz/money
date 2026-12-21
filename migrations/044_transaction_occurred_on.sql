BEGIN;

-- Transaction rows display the authorized date when the provider has one,
-- but the ledger sorted and paged by posted date. With real Plaid data the
-- two differ by days, so "newest first" looked shuffled. Sort, page, and
-- display on the same date.
ALTER TABLE transactions
  ADD COLUMN occurred_on date
  GENERATED ALWAYS AS (COALESCE(authorized_on, posted_on)) STORED;

CREATE INDEX transactions_workspace_occurred_on_idx
  ON transactions (workspace_id, occurred_on DESC, id DESC);

COMMIT;
