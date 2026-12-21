import test from "node:test";
import assert from "node:assert/strict";

import { PgFinanceRepository } from "../app/db/financeRepository.js";
import { testDatabase } from "./support/database.js";

function fakePool(handler = async () => ({ rows: [] })) {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      const compact = String(sql).replace(/\s+/g, " ").trim();
      calls.push({ sql: compact, params });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(compact)) {
        return { rows: [], rowCount: 0 };
      }
      return (await handler(compact, params)) ?? {
        rows: [],
        rowCount: 0,
      };
    },
    release() {},
  };
  return {
    calls,
    pool: {
      async connect() {
        return client;
      },
      query: client.query.bind(client),
    },
  };
}

function storedFinding(overrides = {}) {
  return {
    id: "finding-1",
    workspace_id: "shared",
    finding_key: "pattern-dining",
    family: "weekly",
    finding_type: "spend_less",
    severity: "attention",
    title: "Spend less on dining",
    explanation: "Dining is higher than the comparison period.",
    period_start: "2026-07-20",
    period_end: "2026-07-27",
    metrics: {},
    rule: { key: "spend_less" },
    confidence_basis_points: 9_000,
    evidence: [],
    actions: [],
    state: "active",
    is_current: true,
    retired_at: null,
    state_changed_at: null,
    state_changed_by: null,
    generated_at: "2026-07-27T12:00:00.000Z",
    data_as_of: "2026-07-27T11:00:00.000Z",
    ...overrides,
  };
}

function generatedFinding(overrides = {}) {
  return {
    id: "finding-new",
    finding_key: "pattern-dining",
    type: "spend_less",
    severity: "attention",
    title: "Spend less on dining",
    explanation: "Dining is higher than the comparison period.",
    period_start: "2026-07-20",
    period_end: "2026-07-27",
    metrics: {},
    rule: { key: "spend_less" },
    confidence_basis_points: 9_000,
    evidence: [],
    actions: [],
    generated_at: "2026-07-27T12:00:00.000Z",
    data_as_of: "2026-07-27T11:00:00.000Z",
    ...overrides,
  };
}

test("nightly insight replacement retires history, applies sticky preferences and keeps deletions", async (context) => {
  const { pool, cleanup } = await testDatabase(context);
  const workspace = `insights_${process.pid}`;
  const user = `${workspace}_user`;
  cleanup(() => pool.query("DELETE FROM workspaces WHERE id = $1", [workspace]));
  await pool.query("INSERT INTO workspaces (id, name) VALUES ($1, 'Insights')", [workspace]);
  await pool.query(
    "INSERT INTO users (id, display_name, email) VALUES ($1, 'User', $1 || '@example.com')",
    [user],
  );
  const repository = new PgFinanceRepository(pool);
  await repository.replaceInsightFindings(workspace, "weekly", [
    generatedFinding({ id: `${workspace}_old`, finding_key: "pattern-old" }),
  ]);
  await pool.query(
    `INSERT INTO insight_finding_preferences
       (workspace_id, finding_key, disposition, updated_by, updated_at)
     VALUES ($1, 'pattern-dining', 'bad', $2, '2026-07-26T10:00:00Z')`,
    [workspace, user],
  );
  await pool.query(
    `INSERT INTO insight_finding_events
       (id, workspace_id, finding_id, finding_key, family, finding_type,
        action, from_state)
     VALUES ($1 || '_event', $1, $1 || '_deleted', 'pattern-dining',
             'weekly', 'spend_less', 'delete', 'active')`,
    [workspace],
  );

  await repository.replaceInsightFindings(workspace, "weekly", [
    generatedFinding({ id: `${workspace}_deleted` }),
    generatedFinding({
      id: `${workspace}_next`,
      period_start: "2026-07-21",
      period_end: "2026-07-28",
    }),
    generatedFinding({
      id: `${workspace}_fees`,
      finding_key: "pattern-fees",
      type: "better_habits",
    }),
  ]);

  const { rows } = await pool.query(
    `SELECT id, state, is_current, retired_at IS NOT NULL AS retired,
            state_changed_by, period_start::text
     FROM insight_findings
     WHERE workspace_id = $1
     ORDER BY id`,
    [workspace],
  );
  assert.deepEqual(
    rows.map((row) => ({ ...row, id: row.id.slice(workspace.length + 1) })),
    [
      { id: "fees", state: "active", is_current: true, retired: false, state_changed_by: null, period_start: "2026-07-20" },
      { id: "next", state: "bad", is_current: true, retired: false, state_changed_by: user, period_start: "2026-07-21" },
      { id: "old", state: "active", is_current: false, retired: true, state_changed_by: null, period_start: "2026-07-20" },
    ],
  );
});

test("recurring replacement refreshes streams and carries an override to a new stream ID", async (context) => {
  const { pool, cleanup } = await testDatabase(context);
  const workspace = `recurring_${process.pid}`;
  cleanup(() => pool.query("DELETE FROM workspaces WHERE id = $1", [workspace]));
  await pool.query("INSERT INTO workspaces (id, name) VALUES ($1, 'Recurring')", [workspace]);
  await pool.query(
    "INSERT INTO users (id, display_name, email) VALUES ($1 || '_admin', 'Admin', $1 || '@example.com')",
    [workspace],
  );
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
  const id = (suffix) => `${workspace}_${suffix}`;
  for (const suffix of ["t1", "t2", "t3"]) {
    await pool.query(
      `INSERT INTO transactions
         (id, workspace_id, account_id, provider_transaction_id, name,
          amount_minor, posted_on, cash_flow_role)
       VALUES ($1, $2, $2 || '_acct', $1, 'Shell Oil', -5000, '2026-04-01', 'spending')`,
      [id(suffix), workspace],
    );
  }
  const stream = (suffix, transactionIds, overrides = {}) => ({
    id: id(suffix),
    service_family: "shell oil",
    display_name: "Shell Oil",
    stream_type: "bill",
    cadence: "monthly",
    account_id: id("acct"),
    expected_amount_minor: 5_000,
    min_amount_minor: 4_900,
    max_amount_minor: 5_100,
    monthly_equivalent_minor: 5_000,
    currency_code: "USD",
    first_seen_on: "2026-01-01",
    last_seen_on: "2026-04-01",
    next_expected_on: "2026-05-01",
    confidence_basis_points: 9_000,
    status: "active",
    classification_signals: {},
    transaction_ids: transactionIds.map(id),
    ...overrides,
  });
  const repository = new PgFinanceRepository(pool);
  await repository.replaceRecurringStreams(workspace, [
    stream("old", ["t1", "t2"]),
    stream("back", []),
  ]);
  await pool.query(
    `UPDATE recurring_streams
     SET stream_type_override = 'subscription',
         override_updated_by = $2,
         override_updated_at = '2026-07-26T10:00:00Z'
     WHERE id = $1`,
    [id("old"), id("admin")],
  );
  await pool.query("UPDATE recurring_streams SET status = 'canceled' WHERE id = $1", [id("back")]);

  await repository.replaceRecurringStreams(workspace, [
    stream("new", ["t2", "t3"], { display_name: "Stale" }),
    stream("new", ["t2", "t3"], {
      classification_signals: { hard_negative: true },
    }),
    stream("back", ["t1"]),
  ]);

  const { rows } = await pool.query(
    `SELECT r.id, r.display_name, r.status, r.stream_type_override,
            r.override_updated_by, r.classification_signals,
            array_agg(rst.transaction_id ORDER BY rst.transaction_id)
              FILTER (WHERE rst.transaction_id IS NOT NULL) AS transaction_ids
     FROM recurring_streams r
     LEFT JOIN recurring_stream_transactions rst ON rst.stream_id = r.id
     WHERE r.workspace_id = $1
     GROUP BY r.id
     ORDER BY r.id`,
    [workspace],
  );
  assert.deepEqual(
    rows.map((row) => ({ ...row, id: row.id.slice(workspace.length + 1) })),
    [
      {
        id: "back",
        display_name: "Shell Oil",
        status: "resumed",
        stream_type_override: null,
        override_updated_by: null,
        classification_signals: {},
        transaction_ids: [id("t1")],
      },
      {
        id: "new",
        display_name: "Shell Oil",
        status: "active",
        stream_type_override: "subscription",
        override_updated_by: id("admin"),
        classification_signals: { hard_negative: true },
        transaction_ids: [id("t2"), id("t3")],
      },
      {
        id: "old",
        display_name: "Shell Oil",
        status: "canceled",
        stream_type_override: "subscription",
        override_updated_by: id("admin"),
        classification_signals: {},
        transaction_ids: [id("t1"), id("t2")],
      },
    ],
  );
});

test("insight finding reads separate active and archive scopes", async () => {
  const db = fakePool(async (sql, params) => {
    if (sql.startsWith("SELECT * FROM insight_findings")) {
      return {
        rows: [
          storedFinding({
            state: params[2] === "archive" ? "archived" : "active",
            is_current: params[2] !== "archive",
          }),
        ],
      };
    }
    return { rows: [] };
  });
  const repository = new PgFinanceRepository(db.pool);

  const active = await repository.listInsightFindings("shared", {
    scope: "active",
  });
  const archive = await repository.listInsightFindings("shared", {
    scope: "archive",
  });

  const queries = db.calls.filter((call) =>
    call.sql.startsWith("SELECT * FROM insight_findings"),
  );
  assert.equal(queries[0].params[2], "active");
  assert.match(
    queries[0].sql,
    /is_current = true AND state = 'active'/,
  );
  assert.match(
    queries[0].sql,
    /WHEN 'important' THEN 0 WHEN 'attention' THEN 1 WHEN 'info' THEN 2/,
  );
  assert.equal(queries[1].params[2], "archive");
  assert.match(
    queries[1].sql,
    /is_current = false OR state <> 'active'/,
  );
  assert.match(
    queries[1].sql,
    /ELSE 0 END, generated_at DESC, id/,
  );
  assert.equal(active[0].is_current, true);
  assert.equal(archive[0].state, "archived");
  assert.equal(archive[0].is_current, false);

  await assert.rejects(
    repository.listInsightFindings("shared", { scope: "deleted" }),
    /Invalid insight finding scope/,
  );
});

test("insight transitions write sticky feedback and an append-only event", async () => {
  const row = storedFinding();
  const db = fakePool(async (sql, params) => {
    if (sql.includes("FROM insight_findings") && sql.includes("FOR UPDATE")) {
      return { rows: [row] };
    }
    if (sql.startsWith("UPDATE insight_findings SET state")) {
      return {
        rows: [
          {
            ...row,
            state: params[2],
            state_changed_at: "2026-07-27T13:00:00.000Z",
            state_changed_by: params[3],
          },
        ],
      };
    }
    return { rows: [] };
  });
  const repository = new PgFinanceRepository(db.pool);

  const result = await repository.transitionInsightFinding(
    "shared",
    "finding-1",
    { action: "mark_bad", actorId: "user-1" },
  );

  assert.equal(result.state, "bad");
  assert.equal(result.state_changed_by, "user-1");
  const event = db.calls.find((call) =>
    call.sql.startsWith("INSERT INTO insight_finding_events"),
  );
  assert.deepEqual(event.params.slice(1), [
    "shared",
    "finding-1",
    "pattern-dining",
    "weekly",
    "spend_less",
    "mark_bad",
    "active",
    "bad",
    "user-1",
    "other_false_positive",
  ]);
  const preference = db.calls.find((call) =>
    call.sql.startsWith("INSERT INTO insight_finding_preferences"),
  );
  assert.deepEqual(preference.params, [
    "shared",
    "pattern-dining",
    "bad",
    "other_false_positive",
    "user-1",
  ]);
});

test("bulk incorrect transitions and recurring corrections share one transaction", async () => {
  const rows = [
    storedFinding({
      id: "finding-sub-1",
      finding_key: "subscription-duplicate",
      family: "subscriptions",
      finding_type: "possible_duplicate",
      evidence: [
        {
          entity_type: "recurring_stream",
          entity_id: "stream-1",
        },
      ],
    }),
    storedFinding({
      id: "finding-sub-2",
      finding_key: "subscription-expensive",
      family: "subscriptions",
      finding_type: "expensive",
      evidence: [
        {
          entity_type: "recurring",
          entity_id: "stream-2",
        },
      ],
    }),
  ];
  const db = fakePool(async (sql, params) => {
    if (
      sql.includes("FROM insight_findings") &&
      sql.includes("id = ANY") &&
      sql.includes("FOR UPDATE")
    ) {
      return { rows };
    }
    if (sql.startsWith("UPDATE insight_findings SET state")) {
      return {
        rows: rows.map((row) => ({
          ...row,
          state: params[2],
          state_changed_by: params[3],
        })),
      };
    }
    return { rows: [] };
  });
  const repository = new PgFinanceRepository(db.pool);

  const result = await repository.batchTransitionInsightFindings(
    "shared",
    ["finding-sub-1", "finding-sub-2"],
    {
      action: "report_incorrect",
      actorId: "user-1",
      reasonCode: "not_subscription",
    },
  );

  assert.equal(result.updatedFindings.length, 2);
  assert.deepEqual(
    result.updatedFindings.map((finding) => finding.state),
    ["bad", "bad"],
  );
  assert.equal(db.calls[0].sql, "BEGIN");
  assert.equal(db.calls.at(-1).sql, "COMMIT");
  assert.equal(
    db.calls.filter((call) =>
      call.sql.startsWith("INSERT INTO insight_finding_events"),
    ).length,
    2,
  );
  assert.equal(
    db.calls.filter((call) =>
      call.sql.startsWith(
        "INSERT INTO insight_finding_preferences",
      ),
    ).length,
    2,
  );
  const duplicateCorrection = db.calls.find((call) =>
    call.sql.includes("duplicate_state = 'not_duplicate'"),
  );
  assert.deepEqual(duplicateCorrection.params, [
    "shared",
    ["stream-1"],
  ]);
  const classificationCorrections = db.calls.filter((call) =>
    call.sql.includes(
      "stream_type_override = 'frequent_spending'",
    ),
  );
  assert.deepEqual(
    classificationCorrections.map((call) => call.params),
    [
      ["shared", ["stream-1"], "finding-sub-1", "user-1"],
      ["shared", ["stream-2"], "finding-sub-2", "user-1"],
    ],
  );
});

test("bulk transitions reject missing or incompatible selections before mutation", async () => {
  const subscription = storedFinding({
    id: "finding-sub",
    family: "subscriptions",
    evidence: [
      {
        entity_type: "recurring_stream",
        entity_id: "stream-1",
      },
    ],
  });
  const weekly = storedFinding({
    id: "finding-weekly",
    family: "weekly",
    evidence: [],
  });
  const incompatibleDb = fakePool(async (sql) => {
    if (
      sql.includes("FROM insight_findings") &&
      sql.includes("FOR UPDATE")
    ) {
      return { rows: [subscription, weekly] };
    }
    return { rows: [] };
  });
  const incompatibleRepository = new PgFinanceRepository(
    incompatibleDb.pool,
  );

  const incompatible =
    await incompatibleRepository.batchTransitionInsightFindings(
      "shared",
      ["finding-sub", "finding-weekly"],
      {
        action: "report_incorrect",
        reasonCode: "not_subscription",
      },
    );
  assert.deepEqual(incompatible, {
    incompatibleFindingIds: ["finding-weekly"],
  });
  assert.equal(
    incompatibleDb.calls.some((call) =>
      call.sql.startsWith("INSERT INTO insight_finding_events"),
    ),
    false,
  );
  assert.equal(incompatibleDb.calls.at(-1).sql, "COMMIT");

  const missingDb = fakePool(async (sql) => {
    if (
      sql.includes("FROM insight_findings") &&
      sql.includes("FOR UPDATE")
    ) {
      return { rows: [subscription] };
    }
    return { rows: [] };
  });
  const missingRepository = new PgFinanceRepository(missingDb.pool);
  const missing =
    await missingRepository.batchTransitionInsightFindings(
      "shared",
      ["finding-sub", "finding-missing"],
      { action: "archive" },
    );
  assert.equal(missing, null);
  assert.equal(
    missingDb.calls.some((call) =>
      call.sql.startsWith("INSERT INTO insight_finding_events"),
    ),
    false,
  );
});

test("bulk restore clears only selected sticky feedback and owned corrections", async () => {
  const rows = [
    storedFinding({
      id: "finding-1",
      state: "bad",
    }),
    storedFinding({
      id: "finding-2",
      finding_key: "pattern-fees",
      state: "dismissed",
    }),
  ];
  const db = fakePool(async (sql, params) => {
    if (
      sql.includes("FROM insight_findings") &&
      sql.includes("FOR UPDATE")
    ) {
      return { rows };
    }
    if (sql.startsWith("UPDATE insight_findings SET state")) {
      return {
        rows: rows.map((row) => ({
          ...row,
          state: params[2],
          state_changed_by: params[3],
        })),
      };
    }
    return { rows: [] };
  });
  const repository = new PgFinanceRepository(db.pool);

  await repository.batchTransitionInsightFindings(
    "shared",
    ["finding-1", "finding-2"],
    { action: "restore", actorId: "user-1" },
  );

  const preferences = db.calls.find((call) =>
    call.sql.startsWith(
      "DELETE FROM insight_finding_preferences",
    ),
  );
  assert.deepEqual(preferences.params, [
    "shared",
    ["pattern-dining", "pattern-fees"],
  ]);
  const corrections = db.calls.find((call) =>
    call.sql.includes(
      "override_source_finding_id = ANY($2::text[])",
    ),
  );
  assert.deepEqual(corrections.params, [
    "shared",
    ["finding-1", "finding-2"],
  ]);
});

test("deleting an insight hard-deletes its body but retains its fingerprint event", async () => {
  const row = storedFinding();
  const db = fakePool(async (sql) => {
    if (sql.includes("FROM insight_findings") && sql.includes("FOR UPDATE")) {
      return { rows: [row] };
    }
    return { rows: [] };
  });
  const repository = new PgFinanceRepository(db.pool);

  const result = await repository.transitionInsightFinding(
    "shared",
    "finding-1",
    { action: "delete", actorId: "user-1" },
  );

  assert.equal(result.deleted, true);
  const eventIndex = db.calls.findIndex((call) =>
    call.sql.startsWith("INSERT INTO insight_finding_events"),
  );
  const deleteIndex = db.calls.findIndex((call) =>
    call.sql.startsWith("DELETE FROM insight_findings"),
  );
  assert.ok(eventIndex > -1);
  assert.ok(deleteIndex > eventIndex);
  assert.deepEqual(db.calls[eventIndex].params.slice(1, 9), [
    "shared",
    "finding-1",
    "pattern-dining",
    "weekly",
    "spend_less",
    "delete",
    "active",
    "deleted",
  ]);
  assert.ok(
    db.calls.some((call) =>
      call.sql.startsWith("DELETE FROM insight_narratives"),
    ),
  );
  assert.ok(
    db.calls.some((call) =>
      call.sql.startsWith("DELETE FROM search_documents"),
    ),
  );
});

test("insight feedback summaries are bounded and contain no financial evidence", async () => {
  const db = fakePool(async (sql) => {
    if (
      sql.includes("FROM insight_finding_events") &&
      sql.includes("action IN")
    ) {
      return {
        rows: [
          {
            feedback_key: "pattern-dining",
            count: "3",
            reason_codes: [
              "other_false_positive",
              "ignored",
              "other_false_positive",
            ],
            last_feedback_at: "2026-07-27T13:00:00.000Z",
          },
        ],
      };
    }
    if (
      sql.includes("FROM insight_finding_events") &&
      sql.includes("action = 'archive'")
    ) {
      return {
        rows: [
          {
            feedback_key: "pattern-fees",
            count: "2",
            last_feedback_at: "2026-07-27T12:00:00.000Z",
          },
        ],
      };
    }
    return { rows: [] };
  });
  const repository = new PgFinanceRepository(db.pool);

  const summary = await repository.getInsightFeedbackSummary("shared", {
    family: "weekly",
    days: 5_000,
    limit: 100,
  });

  const queries = db.calls.filter((call) =>
    call.sql.includes("FROM insight_finding_events"),
  );
  assert.equal(queries.length, 2);
  assert.deepEqual(queries[0].params, ["shared", "weekly", 365, 20]);
  assert.deepEqual(queries[1].params, ["shared", "weekly", 365, 20]);
  for (const query of queries) {
    assert.match(query.sql, /WITH latest_restore AS/);
    assert.match(
      query.sql,
      /r\.restored_at IS NULL OR e\.created_at > r\.restored_at/,
    );
  }
  assert.deepEqual(summary, {
    bad: [
      {
        feedback_key: "pattern-dining",
        count: 3,
        reason_codes: ["ignored", "other_false_positive"],
      },
    ],
    archived: [
      {
        feedback_key: "pattern-fees",
        count: 2,
      },
    ],
  });
  assert.equal(JSON.stringify(summary).includes("amount"), false);
  assert.equal(JSON.stringify(summary).includes("evidence"), false);
});
