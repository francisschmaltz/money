import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  bumpWorkspaceReadModelRevision,
  readWorkspaceReadModelVersion,
} from "../app/db/index.js";

function fakeDb(results) {
  const calls = [];
  return {
    calls,
    db: {
      async query(sql, params) {
        calls.push({
          sql: String(sql).replace(/\s+/g, " ").trim(),
          params,
        });
        return results.shift() ?? { rows: [] };
      },
    },
  };
}

test("revision migrations seed one row per workspace and drop sync fences", async () => {
  const [seed, cleanup] = await Promise.all(
    [
      "../migrations/039_workspace_read_model_revisions.sql",
      "../migrations/045_drop_read_model_sync_fences.sql",
    ].map((path) => readFile(new URL(path, import.meta.url), "utf8")),
  );

  assert.match(
    seed,
    /workspace_id text PRIMARY KEY\s+REFERENCES workspaces\(id\) ON DELETE CASCADE/,
  );
  assert.match(seed, /revision bigint NOT NULL DEFAULT 1\s+CHECK \(revision >= 1\)/);
  assert.match(
    seed,
    /INSERT INTO workspace_read_model_revisions \(workspace_id\)\s+SELECT id\s+FROM workspaces/,
  );
  assert.match(cleanup, /DROP TABLE IF EXISTS workspace_read_model_active_syncs/);
  assert.match(cleanup, /DROP COLUMN IF EXISTS clock_token/);
});

test("version reads a lossless revision and the workspace timezone in one query", async () => {
  const { db, calls } = fakeDb([
    { rows: [{ revision: "9007199254740993", timezone: "America/New_York" }] },
  ]);

  assert.deepEqual(await readWorkspaceReadModelVersion(db, "workspace-1"), {
    revision: "9007199254740993",
    timezone: "America/New_York",
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, ["workspace-1"]);
  assert.match(calls[0].sql, /LEFT JOIN workspace_read_model_revisions/);
});

test("version creates revision one on first use and defaults the timezone", async () => {
  const { db, calls } = fakeDb([
    { rows: [{ revision: null, timezone: null }] },
    { rows: [] },
    { rows: [{ revision: "1", timezone: null }] },
  ]);

  assert.deepEqual(await readWorkspaceReadModelVersion(db, "new-workspace"), {
    revision: "1",
    timezone: "America/Los_Angeles",
  });
  assert.match(calls[1].sql, /ON CONFLICT \(workspace_id\) DO NOTHING/);
  assert.equal(calls.length, 3);
});

test("version refuses a workspace that does not exist", async () => {
  const { db } = fakeDb([{ rows: [] }]);
  await assert.rejects(
    readWorkspaceReadModelVersion(db, "missing"),
    /Workspace missing does not exist/,
  );
});

test("bump atomically creates or increments the workspace revision", async () => {
  const { db, calls } = fakeDb([{ rows: [{ revision: "8" }] }]);

  assert.equal(await bumpWorkspaceReadModelRevision(db, "workspace-1"), "8");
  assert.deepEqual(calls[0].params, ["workspace-1"]);
  assert.match(
    calls[0].sql,
    /ON CONFLICT \(workspace_id\) DO UPDATE SET revision = workspace_read_model_revisions\.revision \+ 1/,
  );
  assert.match(calls[0].sql, /RETURNING revision/);
});
