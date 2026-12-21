BEGIN;

-- The effective category and cash-flow treatment of a transaction were views
-- that re-ran cleanup-rule matching for every transaction they touched. Any
-- query that joined them per row (recurring streams, transaction pages,
-- spending summaries) re-evaluated them across the whole workspace, which is
-- quadratic in practice. Keep the view definitions as the single source of
-- truth, store their output in tables of the same name, and refresh affected
-- rows from statement-level triggers on everything the views read.

ALTER VIEW transaction_effective_spending_categories
  RENAME TO transaction_effective_spending_categories_source;
ALTER VIEW transaction_effective_spending_treatments
  RENAME TO transaction_effective_spending_treatments_source;

CREATE TABLE transaction_effective_spending_categories (
  transaction_id text PRIMARY KEY
    REFERENCES transactions(id) ON DELETE CASCADE,
  workspace_id text NOT NULL,
  original_category_primary text,
  original_category_detailed text,
  source_category_label text,
  category_id text,
  category_name text
);
CREATE INDEX transaction_effective_spending_categories_category_idx
  ON transaction_effective_spending_categories (workspace_id, category_id);

CREATE TABLE transaction_effective_spending_treatments (
  transaction_id text PRIMARY KEY
    REFERENCES transactions(id) ON DELETE CASCADE,
  workspace_id text NOT NULL,
  effective_excluded_from_spending boolean,
  effective_cash_flow_role text
);
CREATE INDEX transaction_effective_spending_treatments_role_idx
  ON transaction_effective_spending_treatments
  (workspace_id, effective_cash_flow_role);

-- Recompute the given transactions (and any refund/replacement rows that
-- point at them), or the whole workspace when target_transaction_ids is NULL.
CREATE FUNCTION refresh_transaction_effective(
  target_workspace_id text,
  target_transaction_ids text[]
)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  affected text[];
  row_filter text := 'true';
BEGIN
  IF target_transaction_ids IS NOT NULL THEN
    SELECT array_agg(t.id) INTO affected
    FROM transactions t
    WHERE t.workspace_id = target_workspace_id
      AND (
        t.id = ANY(target_transaction_ids)
        OR t.original_transaction_id = ANY(target_transaction_ids)
      );
    IF affected IS NULL THEN
      RETURN;
    END IF;
    row_filter := 'source.transaction_id = ANY($2)';
  END IF;

  -- Dynamic SQL so each call is planned for its own filter. Each distinct
  -- label is resolved once; calling the recursive label functions per
  -- transaction dominated the refresh cost.
  EXECUTE format($sql$
    WITH base AS MATERIALIZED (
      SELECT
        source.transaction_id,
        source.workspace_id,
        source.original_category_primary,
        source.original_category_detailed,
        source.source_category_label
      FROM transaction_effective_spending_categories_source source
      WHERE source.workspace_id = $1 AND %s
    ),
    resolved AS MATERIALIZED (
      SELECT
        labels.label,
        spending_category_id_for_label($1, labels.label) AS category_id,
        spending_category_name_for_label($1, labels.label) AS category_name
      FROM (
        SELECT DISTINCT source_category_label AS label
        FROM base
        WHERE source_category_label IS NOT NULL
      ) labels
    )
    INSERT INTO transaction_effective_spending_categories AS target (
      transaction_id,
      workspace_id,
      original_category_primary,
      original_category_detailed,
      source_category_label,
      category_id,
      category_name
    )
    SELECT
      base.transaction_id,
      base.workspace_id,
      base.original_category_primary,
      base.original_category_detailed,
      base.source_category_label,
      resolved.category_id,
      resolved.category_name
    FROM base
    LEFT JOIN resolved ON resolved.label = base.source_category_label
    ON CONFLICT (transaction_id) DO UPDATE SET
      original_category_primary = EXCLUDED.original_category_primary,
      original_category_detailed = EXCLUDED.original_category_detailed,
      source_category_label = EXCLUDED.source_category_label,
      category_id = EXCLUDED.category_id,
      category_name = EXCLUDED.category_name
    WHERE (
      target.original_category_primary,
      target.original_category_detailed,
      target.source_category_label,
      target.category_id,
      target.category_name
    ) IS DISTINCT FROM (
      EXCLUDED.original_category_primary,
      EXCLUDED.original_category_detailed,
      EXCLUDED.source_category_label,
      EXCLUDED.category_id,
      EXCLUDED.category_name
    )
  $sql$, row_filter)
  USING target_workspace_id, affected;

  EXECUTE format($sql$
    INSERT INTO transaction_effective_spending_treatments AS target (
      transaction_id,
      workspace_id,
      effective_excluded_from_spending,
      effective_cash_flow_role
    )
    SELECT
      source.transaction_id,
      source.workspace_id,
      source.effective_excluded_from_spending,
      source.effective_cash_flow_role
    FROM transaction_effective_spending_treatments_source source
    WHERE source.workspace_id = $1 AND %s
    ON CONFLICT (transaction_id) DO UPDATE SET
      effective_excluded_from_spending =
        EXCLUDED.effective_excluded_from_spending,
      effective_cash_flow_role = EXCLUDED.effective_cash_flow_role
    WHERE (
      target.effective_excluded_from_spending,
      target.effective_cash_flow_role
    ) IS DISTINCT FROM (
      EXCLUDED.effective_excluded_from_spending,
      EXCLUDED.effective_cash_flow_role
    )
  $sql$, row_filter)
  USING target_workspace_id, affected;
END;
$$;

-- Inserted or updated transactions: refresh just those rows.
CREATE FUNCTION refresh_effective_for_changed_transactions()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  changed record;
BEGIN
  FOR changed IN
    SELECT workspace_id, array_agg(id) AS ids
    FROM changed_rows
    GROUP BY workspace_id
  LOOP
    PERFORM refresh_transaction_effective(changed.workspace_id, changed.ids);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE TRIGGER transactions_refresh_effective_after_insert
  AFTER INSERT ON transactions
  REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION refresh_effective_for_changed_transactions();

CREATE TRIGGER transactions_refresh_effective_after_update
  AFTER UPDATE ON transactions
  REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION refresh_effective_for_changed_transactions();

-- Categorization overrides: a transaction override touches one row; a
-- merchant override touches every transaction for that merchant.
CREATE FUNCTION refresh_effective_for_changed_overrides()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  changed record;
BEGIN
  FOR changed IN
    WITH keys AS (
      SELECT workspace_id, transaction_id, normalized_merchant
      FROM changed_rows
    )
    SELECT
      keys.workspace_id,
      array_agg(DISTINCT keys.transaction_id)
        FILTER (WHERE keys.transaction_id IS NOT NULL) AS ids,
      array_agg(DISTINCT keys.normalized_merchant)
        FILTER (WHERE keys.transaction_id IS NULL) AS merchants
    FROM keys
    GROUP BY keys.workspace_id
  LOOP
    PERFORM refresh_transaction_effective(
      changed.workspace_id,
      COALESCE(changed.ids, '{}'::text[]) || ARRAY(
        SELECT t.id
        FROM transactions t
        WHERE t.workspace_id = changed.workspace_id
          AND t.normalized_merchant = ANY(changed.merchants)
      )
    );
  END LOOP;
  IF TG_OP = 'UPDATE' THEN
    FOR changed IN
      SELECT
        previous.workspace_id,
        array_agg(DISTINCT previous.transaction_id)
          FILTER (WHERE previous.transaction_id IS NOT NULL) AS ids,
        array_agg(DISTINCT previous.normalized_merchant)
          FILTER (WHERE previous.transaction_id IS NULL) AS merchants
      FROM old_rows previous
      GROUP BY previous.workspace_id
    LOOP
      PERFORM refresh_transaction_effective(
        changed.workspace_id,
        COALESCE(changed.ids, '{}'::text[]) || ARRAY(
          SELECT t.id
          FROM transactions t
          WHERE t.workspace_id = changed.workspace_id
            AND t.normalized_merchant = ANY(changed.merchants)
        )
      );
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER categorization_overrides_refresh_effective_after_insert
  AFTER INSERT ON categorization_overrides
  REFERENCING NEW TABLE AS changed_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION refresh_effective_for_changed_overrides();

CREATE TRIGGER categorization_overrides_refresh_effective_after_update
  AFTER UPDATE ON categorization_overrides
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS changed_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION refresh_effective_for_changed_overrides();

CREATE TRIGGER categorization_overrides_refresh_effective_after_delete
  AFTER DELETE ON categorization_overrides
  REFERENCING OLD TABLE AS changed_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION refresh_effective_for_changed_overrides();

-- Cleanup rules and the category tree can affect any transaction in the
-- workspace, so they refresh it whole. These are infrequent admin edits.
CREATE FUNCTION refresh_effective_for_changed_workspaces()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  target_workspace_id text;
BEGIN
  FOR target_workspace_id IN
    SELECT DISTINCT workspace_id FROM changed_rows
  LOOP
    PERFORM refresh_transaction_effective(target_workspace_id, NULL);
  END LOOP;
  RETURN NULL;
END;
$$;

DO $$
DECLARE
  source_table text;
BEGIN
  FOREACH source_table IN ARRAY ARRAY[
    'transaction_cleanup_rules',
    'spending_categories',
    'spending_category_aliases'
  ]
  LOOP
    EXECUTE format(
      'CREATE TRIGGER %1$s_refresh_effective_after_insert
         AFTER INSERT ON %1$I
         REFERENCING NEW TABLE AS changed_rows
         FOR EACH STATEMENT
         EXECUTE FUNCTION refresh_effective_for_changed_workspaces()',
      source_table
    );
    EXECUTE format(
      'CREATE TRIGGER %1$s_refresh_effective_after_update
         AFTER UPDATE ON %1$I
         REFERENCING NEW TABLE AS changed_rows
         FOR EACH STATEMENT
         EXECUTE FUNCTION refresh_effective_for_changed_workspaces()',
      source_table
    );
    EXECUTE format(
      'CREATE TRIGGER %1$s_refresh_effective_after_delete
         AFTER DELETE ON %1$I
         REFERENCING OLD TABLE AS changed_rows
         FOR EACH STATEMENT
         EXECUTE FUNCTION refresh_effective_for_changed_workspaces()',
      source_table
    );
  END LOOP;
END;
$$;

SELECT refresh_transaction_effective(id, NULL) FROM workspaces;

COMMIT;
