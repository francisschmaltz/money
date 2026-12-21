import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const DEFAULT_DIRECTORY = fileURLToPath(
  new URL("../../migrations/", import.meta.url),
);

// Every process that boots runs migrations; an advisory lock lets one apply
// them while the others wait and then find nothing left to do.
const MIGRATION_LOCK_KEY = 4_206_131;

export async function migrate(pool, { directory = DEFAULT_DIRECTORY } = {}) {
  const filenames = (await readdir(directory))
    .filter((filename) => /^\d+.*\.sql$/.test(filename))
    .sort();

  const client = await pool.connect();
  let broken = false;
  try {
    // Backfills can outlast the request-path statement timeout.
    await client.query("SET statement_timeout = 0");
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const appliedResult = await client.query(
      "SELECT version FROM schema_migrations",
    );
    const applied = new Set(appliedResult.rows.map((row) => row.version));
    const completed = [];

    for (const filename of filenames) {
      if (applied.has(filename)) continue;
      const sql = await readFile(path.join(directory, filename), "utf8");
      // Migration files own their transaction boundaries. Running their SQL
      // and the bookkeeping insert in one transaction keeps them atomic.
      const withoutBoundary = sql
        .replace(/^\s*BEGIN\s*;\s*/i, "")
        .replace(/\s*COMMIT\s*;\s*$/i, "");
      try {
        await client.query("BEGIN");
        await client.query(withoutBoundary);
        await client.query(
          "INSERT INTO schema_migrations (version) VALUES ($1)",
          [filename],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {
          broken = true;
        });
        error.message = `${filename}: ${error.message}`;
        throw error;
      }
      completed.push(filename);
    }
    return completed;
  } finally {
    if (!broken) {
      await client
        .query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY])
        .catch(() => {
          broken = true;
        });
      await client.query("RESET statement_timeout").catch(() => {
        broken = true;
      });
    }
    client.release(broken);
  }
}

export async function runMigrationsFromEnvironment() {
  const { createPgPool } = await import("./pool.js");
  const pool = createPgPool();
  try {
    const completed = await migrate(pool);
    process.stdout.write(
      completed.length
        ? `Applied migrations: ${completed.join(", ")}\n`
        : "Database is current.\n",
    );
  } finally {
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMigrationsFromEnvironment().catch((error) => {
    process.stderr.write(`Migration failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
