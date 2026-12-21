import { AsyncLocalStorage } from "node:async_hooks";

// PGlite is PostgreSQL compiled to WebAssembly, running in this process.
// Demo mode and the test suite use it so neither needs a Postgres install.
// This adapter gives it the part of the node-postgres Pool interface the
// app uses, with node-postgres result shapes.
//
// PGlite is one session, so only one transaction can be open at a time.
// BEGIN leases the session until COMMIT or ROLLBACK; other work waits.
// Work started inside the transaction (nested repository calls, a second
// repository's transaction) reuses the lease, and a nested BEGIN becomes
// a savepoint, so a transaction never waits on itself.

const lease = new AsyncLocalStorage();
const STATEMENT = /^\s*(BEGIN|START TRANSACTION|COMMIT|END|ROLLBACK)\s*;?\s*$/i;
// A wait this long means something inside a transaction is waiting on work
// started outside it. Proceed rather than hang; the work still runs.
const DEADLOCK_BREAK_MS = 5_000;

const OID = Object.freeze({
  INT8: 20,
  DATE: 1082,
  INT8_ARRAY: 1016,
  DATE_ARRAY: 1182,
});

function identity(value) {
  return value;
}

// One-dimensional arrays of unquoted scalars, which is all int8[] and
// date[] can contain.
function scalarArray(value) {
  if (typeof value !== "string") return value;
  const body = value.slice(1, -1);
  if (!body) return [];
  return body.split(",").map((item) => (item === "NULL" ? null : item));
}

function keyword(text) {
  const match = STATEMENT.exec(text);
  if (!match) return null;
  const word = match[1].toUpperCase();
  if (word === "START TRANSACTION") return "BEGIN";
  if (word === "END") return "COMMIT";
  return word;
}

function shape(result) {
  const rows = result?.rows ?? [];
  return {
    rows,
    rowCount: result?.affectedRows || rows.length,
    fields: result?.fields ?? [],
  };
}

class PgliteClient {
  savepoints = [];
  #pool;
  #released = false;

  constructor(pool) {
    this.#pool = pool;
  }

  query(sql, params) {
    return this.#pool._statement(this, sql, params);
  }

  release() {
    if (this.#released) return;
    this.#released = true;
    this.#pool._released(this);
  }
}

export class PglitePool {
  #db;
  #holder = null;
  #wake = null;
  #savepoint = 0;

  constructor(db) {
    this.#db = db;
  }

  get db() {
    return this.#db;
  }

  on() {
    return this;
  }

  query(sql, params) {
    return this._statement(null, sql, params);
  }

  async connect() {
    return new PgliteClient(this);
  }

  async end() {
    await this.#db.close();
  }

  // Not async: a BEGIN must enter its lease in the caller's own execution,
  // so everything the transaction's code awaits afterwards carries it.
  _statement(client, sql, params) {
    const text = typeof sql === "string" ? sql : sql?.text;
    const values = params ?? (typeof sql === "object" ? sql?.values : undefined);
    const word = client ? keyword(text) : null;
    if (word === "BEGIN") return this.#begin(client);
    if (word) return this.#finish(client, word);
    if (client && this.#holder?.client === client) return this.#run(text, values);
    return this.#whenFree().then(() => this.#run(text, values));
  }

  _released(client) {
    if (this.#holder?.client !== client) return;
    // A client released with its transaction still open rolls it back,
    // as a destroyed node-postgres connection would.
    this.#run("ROLLBACK")
      .catch(() => {})
      .finally(() => this.#release());
  }

  #mine() {
    return this.#holder !== null && lease.getStore() === this.#holder.token;
  }

  #begin(client) {
    if (this.#mine()) {
      const name = `pglite_savepoint_${++this.#savepoint}`;
      client.savepoints.push(name);
      return this.#run(`SAVEPOINT ${name}`);
    }
    const token = {};
    lease.enterWith(token);
    return (async () => {
      while (this.#holder) await this.#nextRelease();
      this.#holder = { token, client };
      try {
        return await this.#run("BEGIN");
      } catch (error) {
        this.#release();
        throw error;
      }
    })();
  }

  async #finish(client, word) {
    const savepoint = client.savepoints.pop();
    if (savepoint) {
      if (word === "ROLLBACK") {
        await this.#run(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      }
      return this.#run(`RELEASE SAVEPOINT ${savepoint}`);
    }
    if (this.#holder?.client !== client) return this.#run(word);
    try {
      return await this.#run(word);
    } finally {
      this.#release();
    }
  }

  async #whenFree() {
    while (this.#holder && !this.#mine()) {
      const released = await Promise.race([
        this.#nextRelease().then(() => true),
        new Promise((resolve) => {
          setTimeout(resolve, DEADLOCK_BREAK_MS, false).unref?.();
        }),
      ]);
      if (!released) return;
    }
  }

  #nextRelease() {
    if (!this.#wake) {
      let resolve;
      const promise = new Promise((done) => {
        resolve = done;
      });
      this.#wake = { promise, resolve };
    }
    return this.#wake.promise;
  }

  #release() {
    this.#holder = null;
    const wake = this.#wake;
    this.#wake = null;
    wake?.resolve();
  }

  async #run(text, values) {
    if (values?.length) {
      return shape(
        await this.#db.query(
          text,
          values.map((value) => (value === undefined ? null : value)),
        ),
      );
    }
    const results = await this.#db.exec(text);
    return shape(results.at(-1));
  }
}

/**
 * Starts PGlite with the extensions the migrations need and node-postgres
 * type parsing (int8 and dates as strings). PGlite is a dev dependency:
 * production never runs demo mode, so it is imported only here.
 */
export async function createPglitePool({ dataDir, loadDataDir } = {}) {
  const [{ PGlite }, { pg_trgm }, { unaccent }] = await Promise.all([
    import("@electric-sql/pglite"),
    import("@electric-sql/pglite/contrib/pg_trgm"),
    import("@electric-sql/pglite/contrib/unaccent"),
  ]);
  const db = await PGlite.create({
    dataDir,
    loadDataDir,
    extensions: { pg_trgm, unaccent },
    parsers: {
      [OID.INT8]: identity,
      [OID.DATE]: identity,
      [OID.INT8_ARRAY]: scalarArray,
      [OID.DATE_ARRAY]: scalarArray,
    },
  });
  return new PglitePool(db);
}
