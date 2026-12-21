import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

import { createClient } from "redis";

import {
  currentReadScope,
  recordReadCacheTiming,
  withReadScope,
} from "../db/readScope.js";
import {
  bumpWorkspaceReadModelRevision,
  readWorkspaceReadModelVersion,
} from "../db/workspaceReadModelRevision.js";
import { errorStatus } from "../httpError.js";
import { dateTimeFormat } from "../intl.js";
import { log } from "../log.js";

export const CACHE_TTL_SECONDS = 12 * 60 * 60;
export const MAX_ENTRY_BYTES = 1024 * 1024;
export const COMMAND_TIMEOUT_MS = 150;
export const WARM_JOB = "finance.warm_read_models";

const MODES = new Set(["off", "warm", "serve"]);
const MEMORY_BYTES = 32 * 1024 * 1024;
const HOT_READS = 48;
const READ_METHOD = /^(get|list|search|find)([A-Z]|$)/;
// Services mark a result that changed nothing (an ignored webhook).
const CHANGED = Symbol.for("money.readModelChanged");
// Entries and ETags from an earlier process may predate a code change.
const BOOT_ID = Date.now().toString(36);

function digest(text) {
  return createHash("sha256").update(text).digest("base64url").slice(0, 22);
}

function localDate(now, timeZone) {
  try {
    return dateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

function withTimeout(operation, timeoutMs) {
  let timer;
  return Promise.race([
    Promise.resolve().then(operation),
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Read cache command timed out")),
        timeoutMs,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function scoped(key, factory) {
  const store = currentReadScope();
  if (!store) return factory();
  if (!store.has(key)) {
    const pending = Promise.resolve().then(factory);
    store.set(key, pending);
    pending.catch(() => store.delete(key));
  }
  return store.get(key);
}

/**
 * A read-through cache keyed by workspace revision, workspace-local day,
 * operation, and arguments. Writes advance the revision and a new day
 * changes the key, so readers move to fresh entries and nothing is ever
 * invalidated by hand. An in-process LRU sits in front of optional Redis;
 * concurrent misses for one key share a single load.
 *
 * Modes: off (no caching), warm (fill Redis but always read the source),
 * serve (memory, then Redis, then the source).
 */
export class ReadCache {
  #mode;
  #redis;
  #revisions;
  #jobQueue;
  #workspaceId;
  #namespace;
  #logger;
  #now;
  #timeoutMs;
  #memoryLimit;
  #memory = new Map();
  #memoryBytes = 0;
  #inFlight = new Map();
  #hot = new Map();
  #redisFailed = false;
  #unsafe = false;
  #warmDefaults = null;

  constructor({
    mode = "off",
    redis = null,
    pool = null,
    revisions = null,
    jobQueue = null,
    workspaceId = "shared",
    namespace = "development",
    logger = log,
    now = () => new Date(),
    commandTimeoutMs = COMMAND_TIMEOUT_MS,
    memoryBytes = MEMORY_BYTES,
  } = {}) {
    if (!MODES.has(mode)) {
      throw new TypeError("Read cache mode must be off, warm, or serve.");
    }
    if (!revisions && !pool) throw new TypeError("pool is required");
    this.#mode = mode;
    this.#redis = redis;
    this.#revisions = revisions ?? {
      read: () => readWorkspaceReadModelVersion(pool, workspaceId),
      bump: (db = pool) => bumpWorkspaceReadModelRevision(db, workspaceId),
    };
    this.#jobQueue = jobQueue;
    this.#workspaceId = workspaceId;
    this.#namespace = namespace;
    this.#logger = logger;
    this.#now = now;
    this.#timeoutMs = commandTimeoutMs;
    this.#memoryLimit = memoryBytes;
  }

  get mode() {
    return this.#mode;
  }

  status() {
    if (this.#mode === "off") return "disabled";
    const redisReady = this.#redisReady();
    if (this.#mode === "warm") return redisReady ? "warming" : "degraded";
    return !this.#redis || redisReady ? "ready" : "degraded";
  }

  async probe() {
    if (this.#mode === "off") return false;
    if (!this.#redis) return true;
    try {
      await withTimeout(() => this.#redis.ping(), this.#timeoutMs);
      this.#redisFailed = false;
      return true;
    } catch {
      this.#redisFailed = true;
      return false;
    }
  }

  /** The revision and workspace day shared by every key in one request. */
  version() {
    return scoped("read-cache:version", async () => {
      const { revision, timezone } = await this.#revisions.read();
      return `${revision}.${this.#day(timezone)}`;
    });
  }

  /** The UTC and workspace-local dates that every key carries. */
  async day() {
    const { timezone } = await this.#revisions.read();
    return this.#day(timezone);
  }

  #day(timezone) {
    const now = this.#now();
    return `${now.toISOString().slice(0, 10)}.${localDate(now, timezone)}`;
  }

  /** A weak ETag for responses built only from revisioned reads. */
  async etag(viewer = "") {
    if (this.#mode === "off" || this.#unsafe) return null;
    try {
      return `W/"${await this.version()}.${BOOT_ID}.${digest(String(viewer))}"`;
    } catch {
      return null;
    }
  }

  async read(operation, args, load, { remember = true } = {}) {
    if (this.#mode === "off" || this.#unsafe) return load();
    const started = performance.now();
    let argsText;
    let version;
    try {
      argsText = JSON.stringify(args ?? []);
      version = await this.version();
    } catch (error) {
      this.#logger("warn", "Read cache bypassed", {
        cache_operation: operation,
        error: error?.message,
      });
      return load();
    }
    if (remember) this.#remember(operation, args, argsText, load);
    const key = [
      "money",
      this.#namespace,
      "v2",
      this.#workspaceId,
      version,
      operation,
      digest(argsText),
    ].join(":");

    const remembered =
      this.#mode === "serve" ? this.#memoryGet(key) : undefined;
    const result = remembered
      ? { value: remembered.value, outcome: "memory" }
      : await this.#singleFlight(key, () => this.#fill(key, load));
    recordReadCacheTiming({
      operation,
      outcome: result.outcome,
      ms: Math.round((performance.now() - started) * 10) / 10,
    });
    return result.value === undefined
      ? result.value
      : structuredClone(result.value);
  }

  /** Runs a write, then advances the revision unless it was rejected. */
  async afterWrite(reason, operation) {
    let result;
    try {
      result = await operation();
    } catch (error) {
      if (errorStatus(error) >= 500) await this.bump(reason);
      throw error;
    }
    if (result?.[CHANGED] !== false && result?.replayed !== true) {
      await this.bump(reason);
    }
    return result;
  }

  /**
   * Advances the revision. With a client the bump and its warm job join
   * the caller's transaction and failures roll it back. Without one, a
   * failed bump stops this process serving cached reads until the next
   * bump succeeds, because the write it follows has already committed.
   */
  async bump(reason, client = null) {
    if (client) {
      const revision = await this.#revisions.bump(client);
      await this.queueWarm(reason, client);
      this.#unsafe = false;
      return revision;
    }
    try {
      const revision = await this.#revisions.bump();
      this.#unsafe = false;
      await this.queueWarm(reason);
      return revision;
    } catch (error) {
      this.#unsafe = true;
      this.#logger("error", "Read cache revision bump failed", {
        cache_reason: reason,
        error: error?.message,
      });
      return null;
    }
  }

  async queueWarm(reason, client = null) {
    if (this.#mode === "off" || !this.#jobQueue) return null;
    const enqueue = () =>
      this.#jobQueue.enqueue(
        WARM_JOB,
        { workspaceId: this.#workspaceId, reason },
        {
          dedupeKey: this.#workspaceId,
          maxAttempts: 3,
          ...(client ? { client } : {}),
        },
      );
    if (client) return enqueue();
    try {
      return await enqueue();
    } catch (error) {
      this.#logger("warn", "Read cache warm could not be queued", {
        cache_reason: reason,
        error: error?.message,
      });
      return null;
    }
  }

  /** Reads to warm even before anyone has asked for them. */
  setWarmDefaults(load) {
    this.#warmDefaults = load;
  }

  /** Reloads the defaults and recently used reads at the current version. */
  async warm() {
    if (this.#mode === "off") return 0;
    return withReadScope(async () => {
      let count = 0;
      const attempt = async (operation, run) => {
        try {
          await run();
          count += 1;
        } catch (error) {
          this.#logger("warn", "Read cache warm read failed", {
            cache_operation: operation,
            error: error?.message,
          });
        }
      };
      if (this.#warmDefaults) {
        await attempt("defaults", () => this.#warmDefaults());
      }
      for (const entry of [...this.#hot.values()].reverse()) {
        await attempt(entry.operation, () =>
          this.read(entry.operation, entry.args, entry.load),
        );
      }
      return count;
    });
  }

  async #fill(key, load) {
    if (this.#mode === "serve") {
      const text = await this.#redisCommand((redis) => redis.get(key));
      if (typeof text === "string") {
        try {
          const value = JSON.parse(text);
          this.#memorySet(key, value, Buffer.byteLength(text));
          return { value, outcome: "redis" };
        } catch {
          // A corrupt entry is a miss; the fresh load overwrites it.
        }
      }
    }
    const payload = await load();
    let text;
    try {
      text = JSON.stringify(payload);
    } catch {
      return { value: payload, outcome: "miss" };
    }
    if (text === undefined) return { value: payload, outcome: "miss" };
    // Hits come back through JSON, so misses do too: every caller sees
    // the same shapes whichever layer answered.
    const value = JSON.parse(text);
    const bytes = Buffer.byteLength(text);
    if (bytes <= MAX_ENTRY_BYTES) {
      if (this.#mode === "serve") this.#memorySet(key, value, bytes);
      await this.#redisCommand((redis) =>
        redis.set(key, text, { EX: CACHE_TTL_SECONDS }),
      );
    }
    return { value, outcome: "miss" };
  }

  #redisReady() {
    return this.#redis?.isReady === true && !this.#redisFailed;
  }

  async #redisCommand(command) {
    if (this.#redis?.isReady !== true) return undefined;
    try {
      const value = await withTimeout(
        () => command(this.#redis),
        this.#timeoutMs,
      );
      this.#redisFailed = false;
      return value;
    } catch {
      this.#redisFailed = true;
      return undefined;
    }
  }

  #memoryGet(key) {
    const entry = this.#memory.get(key);
    if (!entry) return undefined;
    this.#memory.delete(key);
    this.#memory.set(key, entry);
    return entry;
  }

  #memorySet(key, value, bytes) {
    if (bytes > this.#memoryLimit / 4) return;
    const existing = this.#memory.get(key);
    if (existing) {
      this.#memory.delete(key);
      this.#memoryBytes -= existing.bytes;
    }
    this.#memory.set(key, { value, bytes });
    this.#memoryBytes += bytes;
    for (const [oldest, entry] of this.#memory) {
      if (this.#memoryBytes <= this.#memoryLimit) break;
      this.#memory.delete(oldest);
      this.#memoryBytes -= entry.bytes;
    }
  }

  #remember(operation, args, argsText, load) {
    const id = `${operation}\u0000${argsText}`;
    this.#hot.delete(id);
    this.#hot.set(id, { operation, args, load });
    if (this.#hot.size > HOT_READS) {
      this.#hot.delete(this.#hot.keys().next().value);
    }
  }

  async #singleFlight(key, operation) {
    const existing = this.#inFlight.get(key);
    if (existing) return existing;
    const pending = Promise.resolve().then(operation);
    this.#inFlight.set(key, pending);
    try {
      return await pending;
    } finally {
      this.#inFlight.delete(key);
    }
  }
}

/**
 * Proxies a service so get/list/search/find methods read through the cache
 * and every other method advances the revision after it runs. `uncached`
 * reads and `passthrough` methods run untouched. `keys[method]` maps a
 * call's arguments to the arguments that both key the entry and load it,
 * or to null to skip the cache for that call.
 */
export function cachedService(
  service,
  cache,
  { name, uncached = [], passthrough = [], keys = {} } = {},
) {
  const untouched = new Set([...uncached, ...passthrough]);
  const wrappers = new Map();
  const wrap = (target, property, method) => {
    const operation = `${name}.${property}`;
    if (untouched.has(property)) return method.bind(target);
    if (!READ_METHOD.test(property)) {
      return (...args) =>
        cache.afterWrite(operation, () => method.apply(target, args));
    }
    return (...args) => {
      const loadArgs = keys[property] ? keys[property](...args) : args;
      if (loadArgs === null) return method.apply(target, args);
      return cache.read(
        operation,
        loadArgs,
        () => method.apply(target, loadArgs),
        { remember: property !== "search" },
      );
    };
  };
  return new Proxy(service, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (
        typeof value !== "function" ||
        typeof property !== "string" ||
        property === "constructor"
      ) {
        return value;
      }
      if (!wrappers.has(property)) {
        wrappers.set(property, wrap(target, property, value));
      }
      return wrappers.get(property);
    },
  });
}

/** Connects to Redis for the cache, or returns null when it is not used. */
export function createReadCacheRedis({
  mode = "off",
  url = "",
  logger = log,
  createClientImpl = createClient,
} = {}) {
  if (mode === "off" || !url) return null;
  let client;
  try {
    client = createClientImpl({
      url,
      name: "money-read-cache",
      commandsQueueMaxLength: 32,
      disableOfflineQueue: true,
      pingInterval: 5_000,
      socket: {
        connectTimeout: 1_500,
        socketTimeout: 10_000,
        keepAlive: true,
        reconnectStrategy: (retries) =>
          Math.min(10_000, 250 * 2 ** Math.min(retries, 6)),
      },
    });
  } catch {
    logger("warn", "Read cache Redis client could not be created");
    return null;
  }
  let healthy = null;
  const report = (ready) => {
    if (healthy === ready) return;
    healthy = ready;
    logger(ready ? "info" : "warn", ready
      ? "Read cache Redis is ready"
      : "Read cache Redis is unavailable");
  };
  client.on?.("error", () => report(false));
  client.on?.("end", () => report(false));
  client.on?.("ready", () => report(true));
  client.connect().catch(() => report(false));
  return client;
}

export async function closeReadCacheRedis(client) {
  if (!client) return;
  try {
    if (client.isOpen) await client.close();
  } catch {
    client.destroy?.();
  }
}
