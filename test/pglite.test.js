import assert from "node:assert/strict";
import test from "node:test";

import { createPglitePool } from "../app/db/pglite.js";
import { withTransaction } from "../app/db/pool.js";

async function pglite(context) {
  const pool = await createPglitePool();
  context.after(() => pool.end());
  await pool.query("CREATE TABLE notes (id int PRIMARY KEY, body text)");
  return pool;
}

const ids = async (pool) =>
  (await pool.query("SELECT id FROM notes ORDER BY id")).rows.map((row) => row.id);

test("PGlite results match node-postgres shapes", async (context) => {
  const pool = await createPglitePool();
  context.after(() => pool.end());

  const { rows, rowCount } = await pool.query(
    `SELECT 9007199254740993::int8 AS big, '2026-12-20'::date AS day,
            array[1, 2]::int8[] AS bigs, 1.50::numeric AS amount,
            $1::jsonb AS doc, $2::text AS missing`,
    [JSON.stringify({ a: 1 }), undefined],
  );
  assert.deepEqual(rows[0], {
    big: "9007199254740993",
    day: "2026-12-20",
    bigs: ["1", "2"],
    amount: "1.50",
    doc: { a: 1 },
    missing: null,
  });
  assert.equal(rowCount, 1);

  await pool.query("CREATE TABLE counted (id int)");
  const inserted = await pool.query(
    "INSERT INTO counted VALUES (1), (2), (3)",
  );
  assert.equal(inserted.rowCount, 3);
  await assert.rejects(
    pool.query("INSERT INTO counted VALUES ($1)", ["not a number"]),
    (error) => error.code === "22P02" && typeof error.severity === "string",
  );
});

test("a nested transaction becomes a savepoint inside its parent", async (context) => {
  const pool = await pglite(context);

  await withTransaction(pool, async (client) => {
    await client.query("INSERT INTO notes VALUES (1, 'outer')");
    await assert.rejects(
      withTransaction(pool, async (inner) => {
        await inner.query("INSERT INTO notes VALUES (2, 'inner')");
        throw new Error("inner failed");
      }),
      /inner failed/,
    );
    await withTransaction(pool, (inner) =>
      inner.query("INSERT INTO notes VALUES (3, 'kept')"),
    );
    // Plain pool queries inside the transaction see its writes.
    assert.deepEqual(await ids(pool), [1, 3]);
  });

  assert.deepEqual(await ids(pool), [1, 3]);
});

test("independent transactions take turns and outside reads wait", async (context) => {
  const pool = await pglite(context);
  const order = [];
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });

  const first = withTransaction(pool, async (client) => {
    await client.query("INSERT INTO notes VALUES (1, 'first')");
    order.push("first wrote");
    await held;
    order.push("first committing");
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = withTransaction(pool, async (client) => {
    order.push("second began");
    await client.query("INSERT INTO notes VALUES (2, 'second')");
  });
  const read = ids(pool).then((rows) => {
    order.push(`read ${rows.join(",")}`);
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  await Promise.all([first, second, read]);

  assert.equal(order[0], "first wrote");
  assert.equal(order[1], "first committing");
  assert.ok(order.indexOf("second began") > 1);
  assert.ok(order.indexOf("read 1") > 1 || order.indexOf("read 1,2") > 1);
  assert.deepEqual(await ids(pool), [1, 2]);
});

test("a held session lock does not block the work it guards", async (context) => {
  const pool = await pglite(context);
  const lock = await pool.connect();
  await lock.query("SELECT pg_advisory_lock(42)");

  await withTransaction(pool, (client) =>
    client.query("INSERT INTO notes VALUES (1, 'synced')"),
  );
  await lock.query("SELECT pg_advisory_unlock(42)");
  lock.release();

  assert.deepEqual(await ids(pool), [1]);
});

test("releasing a client mid-transaction rolls it back and frees the session", async (context) => {
  const pool = await pglite(context);
  const client = await pool.connect();
  await client.query("BEGIN");
  await client.query("INSERT INTO notes VALUES (1, 'abandoned')");
  client.release(true);

  assert.deepEqual(await ids(pool), []);
  await withTransaction(pool, (next) =>
    next.query("INSERT INTO notes VALUES (2, 'next')"),
  );
  assert.deepEqual(await ids(pool), [2]);
});
