import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";

import { withTransaction } from "../app/db/pool.js";
import {
  badRequest,
  errorStatus,
  notFound,
  publicErrorMessage,
} from "../app/httpError.js";
import {
  FINANCE_MCP_ERROR_CODES,
  normalizeFinanceMcpError,
} from "../app/mcp/errors.js";

function postgresError(code, message = "relation detail") {
  return Object.assign(new Error(message), { code, severity: "ERROR" });
}

test("invalid input is a 400 that still reads as a TypeError", () => {
  const error = badRequest("tags must be unique names");
  assert.ok(error instanceof TypeError);
  assert.equal(errorStatus(error), 400);
  assert.equal(publicErrorMessage(error), "tags must be unique names");
});

test("caller-caused PostgreSQL errors map to client statuses without leaking SQL", () => {
  assert.equal(errorStatus(postgresError("22P02")), 400);
  assert.equal(errorStatus(postgresError("23505")), 409);
  assert.equal(errorStatus(postgresError("57014")), 503);
  assert.doesNotMatch(
    publicErrorMessage(postgresError("23514", 'violates check "x_check"')),
    /check|relation/,
  );
  assert.equal(errorStatus(new TypeError("undefined is not a function")), 500);
  assert.equal(
    errorStatus(Object.assign(new Error("not pg"), { code: "23505" })),
    500,
  );
});

test("zod failures are 400s that name the field", () => {
  const result = z.object({ limit: z.number().int() }).safeParse({ limit: "x" });
  assert.equal(errorStatus(result.error), 400);
  assert.match(publicErrorMessage(result.error), /^limit: /);
});

test("MCP tools see service statuses as typed codes with the public message", () => {
  const missing = normalizeFinanceMcpError(notFound("Transaction not found"));
  assert.equal(missing.code, FINANCE_MCP_ERROR_CODES.NOT_FOUND);
  assert.equal(missing.message, "Transaction not found");
  const invalid = normalizeFinanceMcpError(badRequest("Invalid cursor"));
  assert.equal(invalid.code, FINANCE_MCP_ERROR_CODES.INVALID_REQUEST);
  assert.equal(invalid.message, "Invalid cursor");
  assert.equal(
    normalizeFinanceMcpError(postgresError("40001")).code,
    FINANCE_MCP_ERROR_CODES.CONFLICT,
  );
  assert.equal(
    normalizeFinanceMcpError(new Error("boom")).code,
    FINANCE_MCP_ERROR_CODES.INTERNAL_ERROR,
  );
});

test("a client that cannot roll back is destroyed, not returned to the pool", async () => {
  const released = [];
  const client = {
    async query(sql) {
      if (sql === "ROLLBACK") throw new Error("connection lost");
    },
    release(destroy) {
      released.push(destroy);
    },
  };
  const pool = { connect: async () => client };
  await assert.rejects(
    withTransaction(pool, async () => {
      throw new Error("operation failed");
    }),
    /operation failed/,
  );
  assert.deepEqual(released, [true]);

  await withTransaction(pool, async () => "ok");
  assert.deepEqual(released, [true, false]);
});
