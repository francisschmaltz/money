import pg from "pg";
import { log } from "../log.js";

const { Pool, types } = pg;

// PostgreSQL DATE values carry no time zone. node-postgres otherwise turns
// them into local-midnight Date objects, which both changes their displayed
// shape and makes ISO date comparisons fail. Keep them as YYYY-MM-DD strings.
types.setTypeParser(types.builtins.DATE, (value) => value);

function boolean(value, fallback) {
  if (value === undefined || value === "") return fallback;
  if (typeof value === "boolean") return value;
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

export function databaseSslOptions({
  enabled,
  rejectUnauthorized = true,
} = {}) {
  if (enabled === undefined || enabled === "") return undefined;
  if (enabled && typeof enabled === "object") return enabled;
  if (!boolean(enabled, false)) return false;
  return {
    rejectUnauthorized: boolean(rejectUnauthorized, true),
  };
}

function milliseconds(value, fallback) {
  const parsed = Number(value);
  return value === undefined || value === "" || !Number.isFinite(parsed)
    ? fallback
    : Math.max(0, Math.trunc(parsed));
}

export function createPgPool({
  connectionString = process.env.DATABASE_URL,
  max = 10,
  idleTimeoutMillis = 30_000,
  connectionTimeoutMillis = 5_000,
  // A runaway query or a transaction left open should fail on its own
  // instead of pinning a pooled connection and its locks.
  statementTimeoutMillis = milliseconds(
    process.env.DATABASE_STATEMENT_TIMEOUT_MS,
    60_000,
  ),
  idleInTransactionTimeoutMillis = milliseconds(
    process.env.DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS,
    120_000,
  ),
  applicationName = "money",
  ssl = process.env.DATABASE_SSL,
  sslRejectUnauthorized =
    process.env.DATABASE_SSL_REJECT_UNAUTHORIZED,
  onError = (error) =>
    log("error", "PostgreSQL idle client error", {
      code: error?.code,
      error: error?.message,
    }),
} = {}) {
  if (!connectionString) {
    throw new Error("DATABASE_URL is required");
  }

  const resolvedSsl = databaseSslOptions({
    enabled: ssl,
    rejectUnauthorized: sslRejectUnauthorized,
  });
  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis,
    connectionTimeoutMillis,
    application_name: applicationName,
    ...(statementTimeoutMillis
      ? { statement_timeout: statementTimeoutMillis }
      : {}),
    ...(idleInTransactionTimeoutMillis
      ? {
          idle_in_transaction_session_timeout:
            idleInTransactionTimeoutMillis,
        }
      : {}),
    ...(resolvedSsl === undefined ? {} : { ssl: resolvedSsl }),
  });
  // An idle client that loses its server connection emits "error" on the
  // pool; unhandled, that event would crash the process.
  pool.on("error", onError);
  return pool;
}

export async function withTransaction(pool, operation) {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // A client that cannot roll back may still hold an open transaction;
      // never return it to the pool.
      broken = true;
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

export async function checkDatabase(pool) {
  const result = await pool.query("SELECT 1 AS ok");
  return result.rows[0]?.ok === 1;
}
