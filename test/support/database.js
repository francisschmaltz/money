import { migrate } from "../../app/db/migrate.js";
import { createPgPool } from "../../app/db/pool.js";
import { createPglitePool } from "../../app/db/pglite.js";

/**
 * A migrated database for one test: the CI PostgreSQL when DATABASE_URL is
 * set, otherwise a private in-process PGlite, so `npm test` never needs a
 * Postgres install. Tests that need truly concurrent sessions pass
 * `concurrent: true` and are skipped on PGlite. `cleanup(fn)` runs fn
 * after the test, newest first, before the pool closes.
 */
export async function testDatabase(context, { max = 4, concurrent = false } = {}) {
  if (!process.env.DATABASE_URL && concurrent) {
    context.skip("needs concurrent PostgreSQL sessions; set DATABASE_URL");
    return null;
  }
  const cleanups = [];
  const pool = process.env.DATABASE_URL
    ? createPgPool({
        connectionString: process.env.DATABASE_URL,
        max,
        onError: () => {},
      })
    : await createPglitePool();
  context.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    await pool.end();
  });
  if (!process.env.DATABASE_URL) await migrate(pool);
  return {
    pool,
    engine: process.env.DATABASE_URL ? "postgres" : "pglite",
    cleanup: (fn) => cleanups.push(fn),
  };
}
