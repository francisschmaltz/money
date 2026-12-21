import assert from "node:assert/strict";
import test from "node:test";

import { PgFinanceRepository } from "../app/db/financeRepository.js";

test("finance repository transactions reuse one client for nested mutations", async () => {
  const statements = [];
  let connections = 0;
  const client = {
    async query(sql) {
      statements.push(String(sql));
      return { rows: [] };
    },
    release() {
      statements.push("RELEASE");
    },
  };
  const repository = new PgFinanceRepository({
    async connect() {
      connections += 1;
      return client;
    },
  });
  let outerClient;
  let nestedClient;

  await repository.transaction(async (outer) => {
    outerClient = outer;
    await repository.transaction(async (nested) => {
      nestedClient = nested;
    });
  });

  assert.equal(connections, 1);
  assert.equal(outerClient, client);
  assert.equal(nestedClient, client);
  assert.deepEqual(statements, ["BEGIN", "COMMIT", "RELEASE"]);
});

test("Plaid sync locks are held on a dedicated PostgreSQL session", async () => {
  const events = [];
  const client = {
    async query(sql, params) {
      events.push({ sql: String(sql), params });
      return { rows: [{ pg_advisory_lock: null }] };
    },
    release(destroy = false) {
      events.push({ release: true, destroy });
    },
  };
  const repository = new PgFinanceRepository({
    async connect() {
      events.push({ connect: true });
      return client;
    },
  });

  const result = await repository.withPlaidSyncLock(
    "connection-a",
    async () => {
      events.push({ operation: true });
      return "settled";
    },
  );

  assert.equal(result, "settled");
  assert.match(events[1].sql, /pg_advisory_lock\(hashtextextended/);
  assert.deepEqual(events[1].params, [
    "money:plaid-sync:connection-a",
  ]);
  assert.deepEqual(events[2], { operation: true });
  assert.match(events[3].sql, /pg_advisory_unlock\(hashtextextended/);
  assert.deepEqual(events[4], { release: true, destroy: false });
});

