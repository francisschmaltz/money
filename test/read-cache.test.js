import assert from "node:assert/strict";
import test from "node:test";

import express from "express";
import request from "supertest";

import {
  cachedService,
  MAX_ENTRY_BYTES,
  ReadCache,
  WARM_JOB,
} from "../app/cache/readCache.js";
import { readCacheTimings, withReadScope } from "../app/db/readScope.js";
import { badRequest } from "../app/httpError.js";
import { createApiRouter } from "../app/routes/api.js";
import { FinanceWorker } from "../app/worker/financeWorker.js";
import { startReadCacheSchedule } from "../app/worker/index.js";

const silent = () => {};

function fakeRevisions({ revision = 1, timezone = "UTC" } = {}) {
  return {
    revision,
    timezone,
    reads: 0,
    bumps: [],
    failBump: false,
    async read() {
      this.reads += 1;
      return { revision: String(this.revision), timezone: this.timezone };
    },
    async bump(client) {
      if (this.failBump) throw new Error("bump failed");
      this.bumps.push(client ?? null);
      this.revision += 1;
      return String(this.revision);
    },
  };
}

function fakeRedis() {
  const store = new Map();
  return {
    store,
    isReady: true,
    fail: false,
    async get(key) {
      if (this.fail) throw new Error("redis down");
      return store.get(key) ?? null;
    },
    async set(key, value, options) {
      if (this.fail) throw new Error("redis down");
      store.set(key, value);
      this.lastOptions = options;
      return "OK";
    },
    async ping() {
      if (this.fail) throw new Error("redis down");
      return "PONG";
    },
  };
}

function fakeQueue() {
  const jobs = [];
  return {
    jobs,
    async enqueue(type, payload, options = {}) {
      jobs.push({ type, payload, options });
      return { id: String(jobs.length) };
    },
  };
}

function serveCache(options = {}) {
  const revisions = options.revisions ?? fakeRevisions();
  const cache = new ReadCache({
    mode: "serve",
    revisions,
    logger: silent,
    ...options,
  });
  return { cache, revisions };
}

function counter(value = { amount: 1 }) {
  const load = async () => {
    load.calls += 1;
    return structuredClone(value);
  };
  load.calls = 0;
  return load;
}

test("off mode reads the source and never touches revisions", async () => {
  const revisions = fakeRevisions();
  const cache = new ReadCache({ mode: "off", revisions, logger: silent });
  const load = counter();

  await cache.read("finance.listAccounts", [], load);
  await cache.read("finance.listAccounts", [], load);

  assert.equal(load.calls, 2);
  assert.equal(revisions.reads, 0);
  assert.equal(cache.status(), "disabled");
  assert.equal(await cache.etag("viewer"), null);
});

test("serve mode answers repeats from memory with private JSON copies", async () => {
  const { cache } = serveCache();
  const load = counter({ when: new Date("2026-12-01T00:00:00Z"), rows: [1] });

  const first = await cache.read("finance.getPageData", ["dashboard"], load);
  first.rows.push(2);
  const second = await cache.read("finance.getPageData", ["dashboard"], load);

  assert.equal(load.calls, 1);
  assert.deepEqual(second.rows, [1]);
  // Misses come back through JSON like hits, so shapes never differ.
  assert.equal(typeof first.when, "string");
  assert.equal(cache.status(), "ready");
});

test("arguments, revision bumps, and the workspace day each select a fresh entry", async () => {
  let now = new Date("2026-12-20T07:59:00Z");
  const revisions = fakeRevisions({ timezone: "America/Los_Angeles" });
  const { cache } = serveCache({ revisions, now: () => now });
  const load = counter();

  await cache.read("finance.listTransactions", [{ limit: 6 }], load);
  await cache.read("finance.listTransactions", [{ limit: 7 }], load);
  assert.equal(load.calls, 2);

  await cache.bump("finance.updateTransactionNote");
  await cache.read("finance.listTransactions", [{ limit: 6 }], load);
  assert.equal(load.calls, 3);

  now = new Date("2026-12-20T08:01:00Z"); // midnight in Los Angeles
  await cache.read("finance.listTransactions", [{ limit: 6 }], load);
  assert.equal(load.calls, 4);
  assert.equal(await cache.day(), "2026-12-20.2026-12-20");
});

test("concurrent misses share one load and one request reads the revision once", async () => {
  const { cache, revisions } = serveCache();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const load = async () => {
    calls += 1;
    await gate;
    return { ok: true };
  };

  const results = withReadScope(() =>
    Promise.all([
      cache.read("planning.getSafeToSpend", [{}], load),
      cache.read("planning.getSafeToSpend", [{}], load),
      cache.read("planning.getSafeToSpend", [{}], load),
    ]),
  );
  await new Promise((resolve) => setImmediate(resolve));
  release();

  assert.deepEqual(await results, [{ ok: true }, { ok: true }, { ok: true }]);
  assert.equal(calls, 1);
  assert.equal(revisions.reads, 1);
});

test("Redis shares entries across processes and failures fall back to the source", async () => {
  const redis = fakeRedis();
  const revisions = fakeRevisions();
  const writer = serveCache({ redis, revisions }).cache;
  const reader = serveCache({ redis, revisions }).cache;
  const load = counter({ total: 10 });

  await writer.read("finance.getFinanceOverview", [{}], load);
  assert.equal(redis.store.size, 1);
  assert.equal(redis.lastOptions.EX, 12 * 60 * 60);
  const [key] = redis.store.keys();
  assert.match(key, /^money:development:v2:shared:1\.\d{4}-\d{2}-\d{2}\.\d{4}-\d{2}-\d{2}:finance\.getFinanceOverview:/);

  await withReadScope(async () => {
    assert.deepEqual(
      await reader.read("finance.getFinanceOverview", [{}], load),
      { total: 10 },
    );
    assert.deepEqual(readCacheTimings().map((timing) => timing.outcome), ["redis"]);
  });
  assert.equal(load.calls, 1);

  redis.fail = true;
  const fresh = serveCache({ redis, revisions: fakeRevisions({ revision: 9 }) }).cache;
  assert.deepEqual(await fresh.read("finance.getFinanceOverview", [{}], load), { total: 10 });
  assert.equal(load.calls, 2);
  assert.equal(fresh.status(), "degraded");
  assert.equal(await fresh.probe(), false);
  redis.fail = false;
  assert.equal(await fresh.probe(), true);
  assert.equal(fresh.status(), "ready");
});

test("corrupt and oversized entries are never served or stored", async () => {
  const redis = fakeRedis();
  const revisions = fakeRevisions();
  const { cache } = serveCache({ redis, revisions, memoryBytes: 1 });
  const small = counter({ ok: true });

  await cache.read("finance.listAccounts", [], small);
  const [key] = redis.store.keys();
  redis.store.set(key, "{not json");
  assert.deepEqual(await cache.read("finance.listAccounts", [], small), { ok: true });
  assert.equal(small.calls, 2);

  const big = counter({ text: "x".repeat(MAX_ENTRY_BYTES) });
  await cache.read("finance.getPageData", ["transactions"], big);
  await cache.read("finance.getPageData", ["transactions"], big);
  assert.equal(big.calls, 2);
});

test("warm mode fills Redis but always reads the source", async () => {
  const redis = fakeRedis();
  const cache = new ReadCache({
    mode: "warm",
    redis,
    revisions: fakeRevisions(),
    logger: silent,
  });
  const load = counter();

  await cache.read("finance.listAccounts", [], load);
  await cache.read("finance.listAccounts", [], load);

  assert.equal(load.calls, 2);
  assert.equal(redis.store.size, 1);
  assert.equal(cache.status(), "warming");
});

test("cached services read through the cache and bump after writes", async () => {
  const revisions = fakeRevisions();
  const queue = fakeQueue();
  const { cache } = serveCache({ revisions, jobQueue: queue });
  let reads = 0;
  const raw = {
    async listAccounts(input) {
      reads += 1;
      return { data: [input] };
    },
    async getInsightStatus() {
      reads += 1;
      return { running: true };
    },
    async getPageData(view, requestLike) {
      reads += 1;
      return { view, query: requestLike.query, hasRequest: "id" in requestLike };
    },
    async updateTransactionNote(input) {
      if (input.invalid) throw badRequest("note is too long");
      if (input.crash) throw new Error("database went away");
      return input.replay ? { replayed: true } : { updated: true };
    },
    async previewInsightLlm() {
      return { preview: true };
    },
    async search(query) {
      reads += 1;
      return { query };
    },
  };
  const service = cachedService(raw, cache, {
    name: "finance",
    uncached: ["getInsightStatus"],
    passthrough: ["previewInsightLlm"],
    keys: {
      getPageData: (view, requestLike = {}) =>
        view === "settings" ? null : [view, { query: requestLike.query ?? {} }],
    },
  });

  await service.listAccounts({ limit: 50 });
  await service.listAccounts({ limit: 50 });
  assert.equal(reads, 1);
  await service.search("coffee");
  await service.search("coffee");
  assert.equal(reads, 2);
  reads = 1;

  await service.getInsightStatus();
  await service.getInsightStatus();
  assert.equal(reads, 3);

  const page = await service.getPageData("dashboard", { query: { period: "1m" }, id: "req-1" });
  assert.deepEqual(page, { view: "dashboard", query: { period: "1m" }, hasRequest: false });
  await service.getPageData("settings", { query: {}, id: "req-2" });
  await service.getPageData("settings", { query: {}, id: "req-3" });
  assert.equal(reads, 6);

  await service.previewInsightLlm();
  await assert.rejects(service.updateTransactionNote({ invalid: true }), /too long/);
  await service.updateTransactionNote({ replay: true });
  assert.equal(revisions.bumps.length, 0);

  await service.updateTransactionNote({ note: "ok" });
  await assert.rejects(service.updateTransactionNote({ crash: true }), /went away/);
  assert.equal(revisions.bumps.length, 2);
  assert.deepEqual(queue.jobs.map((job) => [job.type, job.payload.reason]), [
    [WARM_JOB, "finance.updateTransactionNote"],
    [WARM_JOB, "finance.updateTransactionNote"],
  ]);
  assert.equal(queue.jobs[0].options.dedupeKey, "shared");

  await service.listAccounts({ limit: 50 });
  assert.equal(reads, 7);
});

test("ignored webhooks leave the revision alone", async () => {
  const revisions = fakeRevisions();
  const { cache } = serveCache({ revisions });
  const ignored = { accepted: true, ignored: true };
  Object.defineProperty(ignored, Symbol.for("money.readModelChanged"), {
    value: false,
  });
  const plaid = cachedService(
    { async handleWebhook() { return ignored; } },
    cache,
    { name: "plaid" },
  );

  assert.equal(await plaid.handleWebhook(), ignored);
  assert.equal(revisions.bumps.length, 0);
});

test("a failed bump stops serving cached reads until a bump succeeds", async () => {
  const revisions = fakeRevisions();
  const { cache } = serveCache({ revisions });
  const load = counter();

  await cache.read("finance.listAccounts", [], load);
  revisions.failBump = true;
  assert.equal(await cache.bump("finance.createManualAsset"), null);
  await cache.read("finance.listAccounts", [], load);
  await cache.read("finance.listAccounts", [], load);
  assert.equal(load.calls, 3);
  assert.equal(await cache.etag("viewer"), null);

  revisions.failBump = false;
  await cache.bump("finance.createManualAsset");
  await cache.read("finance.listAccounts", [], load);
  await cache.read("finance.listAccounts", [], load);
  assert.equal(load.calls, 4);
});

test("transactional bumps join the caller's transaction and propagate failures", async () => {
  const revisions = fakeRevisions();
  const queue = fakeQueue();
  const { cache } = serveCache({ revisions, jobQueue: queue });
  const client = { name: "tx" };

  assert.equal(await cache.bump("plaid.sync-finished", client), "2");
  assert.equal(revisions.bumps[0], client);
  assert.equal(queue.jobs[0].options.client, client);

  queue.enqueue = async () => {
    throw new Error("enqueue failed");
  };
  await assert.rejects(cache.bump("plaid.sync-finished", client), /enqueue failed/);
  assert.equal(await cache.queueWarm("six-hour"), null);
});

test("warm reloads defaults and recently used reads at the new revision", async () => {
  const revisions = fakeRevisions();
  const { cache } = serveCache({ revisions });
  const recent = counter();
  const searches = counter();
  const defaults = counter();
  cache.setWarmDefaults(() => cache.read("planning.getSafeToSpend", [{}], defaults));

  await cache.read("finance.listAccounts", [{ limit: 50 }], recent);
  await cache.read("finance.search", ["coffee"], searches, { remember: false });
  await cache.bump("finance.updateAccountBalanceGroup");

  // Defaults, then the hot reads: accounts and the default it just read.
  assert.equal(await cache.warm(), 3);
  assert.equal(recent.calls, 2);
  assert.equal(searches.calls, 1);
  assert.equal(defaults.calls, 1);

  await cache.read("finance.listAccounts", [{ limit: 50 }], recent);
  assert.equal(recent.calls, 2);
});

test("ETags change with the revision and the viewer", async () => {
  const revisions = fakeRevisions();
  const { cache } = serveCache({ revisions });

  const first = await cache.etag("user-1:false");
  assert.match(first, /^W\/".+"$/);
  assert.equal(await cache.etag("user-1:false"), first);
  assert.notEqual(await cache.etag("user-2:false"), first);
  await cache.bump("finance.updateTransactionNote");
  assert.notEqual(await cache.etag("user-1:false"), first);
});

test("API reads answer a matching If-None-Match with 304 and skip the service", async () => {
  const revisions = fakeRevisions();
  const { cache } = serveCache({ revisions });
  let overviews = 0;
  const app = express();
  app.use((req, _res, next) => {
    req.user = { id: "user-1", isAdmin: true };
    next();
  });
  app.use(createApiRouter({
    readCache: cache,
    financeService: {
      async getFinanceOverview() {
        overviews += 1;
        return { data: { net_worth: 1 } };
      },
      async getRecurringDetail() {
        throw badRequest("stream_id is invalid");
      },
    },
    appearancePreferenceService: {
      async getAppearancePreference() {
        return "dark";
      },
    },
  }));

  const first = await request(app).get("/api/v1/overview").expect(200);
  const tag = first.headers.etag;
  assert.match(tag, /^W\//);
  assert.equal(first.headers["cache-control"], "private, no-cache");

  const repeat = await request(app)
    .get("/api/v1/overview")
    .set("If-None-Match", tag)
    .expect(304);
  assert.equal(repeat.headers.etag, tag);
  assert.equal(overviews, 1);

  await cache.bump("finance.updateTransactionNote");
  await request(app).get("/api/v1/overview").set("If-None-Match", tag).expect(200);
  assert.equal(overviews, 2);

  const failed = await request(app).get("/api/v1/recurring/bad").expect(400);
  assert.equal(failed.headers["cache-control"], undefined);
  assert.notEqual(failed.headers.etag, tag);

  const appearance = await request(app).get("/api/v1/me/appearance").expect(200);
  assert.equal(appearance.headers["cache-control"], "no-store");
});

test("the worker bumps after each stage and warms on request", async () => {
  const events = [];
  const readCache = {
    afterWrite: async (reason, operation) => {
      const result = await operation();
      events.push(`bump:${reason}`);
      return result;
    },
    warm: async () => {
      events.push("warm");
      return 3;
    },
  };
  // Drive the handlers through runOnce with a one-job queue.
  for (const type of ["finance.detect_recurring", WARM_JOB]) {
    let claimed = false;
    const queue = {
      async claim() {
        if (claimed) return null;
        claimed = true;
        return { id: "job-1", type, payload: { workspaceId: "shared" } };
      },
      async complete() {},
      async fail(id, error) {
        throw error;
      },
      async enqueue(jobType) {
        events.push(`enqueue:${jobType}`);
      },
    };
    const runner = new FinanceWorker({
      queue,
      plaidSyncService: {},
      recurringService: {
        async detectAndStore() {
          events.push("detect");
        },
      },
      insightService: {},
      readCache,
    });
    assert.equal(await runner.runOnce(), true);
  }

  assert.deepEqual(events, [
    "detect",
    "bump:recurring.settled",
    "enqueue:finance.generate_insights",
    "warm",
  ]);
});

test("the schedule bumps at startup and warms when the workspace day turns", async () => {
  const calls = [];
  let tick;
  let day = "2026-12-20.2026-12-20";
  const readCache = {
    async bump(reason) {
      calls.push(`bump:${reason}`);
    },
    status: () => "ready",
    day: async () => day,
    async queueWarm(reason) {
      calls.push(`warm:${reason}`);
    },
  };
  let clock = 0;
  const schedule = await startReadCacheSchedule({
    readCache,
    now: () => clock,
    setIntervalImpl: (callback) => {
      tick = callback;
      return { unref() {} };
    },
    clearIntervalImpl: () => calls.push("closed"),
  });

  await tick();
  day = "2026-12-21.2026-12-21";
  await tick();
  clock = 6 * 60 * 60_000;
  await tick();
  schedule.close();

  assert.deepEqual(calls, [
    "bump:startup",
    "warm:date-rollover",
    "warm:six-hour",
    "closed",
  ]);
});
