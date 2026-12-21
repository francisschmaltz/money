BEGIN;

-- Cache keys now carry the workspace revision and date, and a Plaid sync
-- advances the revision when it starts and when it settles. Per-sync fences
-- and the published clock token are no longer read.
DROP TABLE IF EXISTS workspace_read_model_active_syncs;
ALTER TABLE workspace_read_model_revisions DROP COLUMN IF EXISTS clock_token;

COMMIT;
