import { log } from "../log.js";
import {
  createInsightService,
  LmStudioNarrativeService,
  RecurringService,
} from "../services/index.js";
import {
  FinanceWorker,
  createFinanceWorker,
  enqueueNightlyFinanceJobs,
} from "./financeWorker.js";

const NIGHTLY_RETRY_MS = 5 * 60_000;
const WARM_INTERVAL_MS = 6 * 60 * 60_000;

export {
  FinanceWorker,
  createFinanceWorker,
  enqueueNightlyFinanceJobs,
} from "./financeWorker.js";

/**
 * Advances the revision at startup, so entries cached by an earlier build
 * are never served, then keeps the cache warm when the workspace day turns
 * (keys carry the day) and every six hours (entries expire after twelve).
 */
export async function startReadCacheSchedule({
  readCache,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
  now = () => Date.now(),
} = {}) {
  if (!readCache) return { close() {} };
  await readCache.bump("startup");
  if (readCache.status() === "disabled") return { close() {} };
  let day = await readCache.day().catch(() => null);
  let warmedAt = now();
  const timer = setIntervalImpl(async () => {
    try {
      const today = await readCache.day();
      const reason = today !== day
        ? "date-rollover"
        : now() - warmedAt >= WARM_INTERVAL_MS
          ? "six-hour"
          : null;
      if (!reason) return;
      day = today;
      warmedAt = now();
      await readCache.queueWarm(reason);
    } catch (error) {
      log("warn", "Read cache schedule check failed", {
        error: error?.message,
      });
    }
  }, 60_000);
  timer.unref?.();
  return {
    close() {
      clearIntervalImpl(timer);
    },
  };
}

export async function startFinanceWorker(
  config,
  { onReady = null, applicationRuntime = null } = {},
) {
  if (!config || config.demoMode) {
    throw new Error("The finance worker requires DATABASE_URL");
  }
  const {
    repository,
    jobQueue: queue,
    plaidSyncService,
    planningService,
    readCache = null,
    narrativeService: runtimeNarrativeService,
  } = applicationRuntime ?? {};
  const missing = [
    ["repository", repository],
    ["jobQueue", queue],
    ["plaidSyncService", plaidSyncService],
    ["planningService", planningService],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length) {
    throw new Error(
      `Application runtime is missing worker dependencies: ${missing.join(", ")}`,
    );
  }

  const recurringService = new RecurringService({ repository });
  const narrativeService =
    runtimeNarrativeService ??
    new LmStudioNarrativeService({
      endpoint: config.lmStudio.baseUrl,
      model: config.lmStudio.model,
      apiKey: config.lmStudio.apiKey,
    });
  const insightService = createInsightService({
    repository,
    narrativeService,
    baseUrl: config.mcp.cardBaseUrl,
  });
  const worker = createFinanceWorker({
    queue,
    repository,
    plaidSyncService,
    recurringService,
    insightService,
    planningService,
    readCache,
    pollIntervalMs: config.worker.pollIntervalMs,
  });

  let nightlyTimer = null;
  let readCacheSchedule = null;
  let closed = false;
  const armNightly = (delayMs) => {
    if (closed) return;
    nightlyTimer = setTimeout(() => {
      scheduleNightly().catch((error) => {
        log("error", "Nightly finance jobs could not be scheduled", {
          error: error?.message,
        });
        armNightly(NIGHTLY_RETRY_MS);
      });
    }, Math.max(1_000, delayMs));
    nightlyTimer.unref?.();
  };
  const scheduleNightly = async () => {
    const target = nextUtcHour(config.worker.nightlyInsightsHourUtc);
    await enqueueNightlyFinanceJobs(queue, {
      runAt: target,
      dedupeSuffix: target.toISOString().slice(0, 10),
    });
    if (typeof queue.purgeFinished === "function") {
      await queue.purgeFinished().catch((error) =>
        log("warn", "Finished job cleanup failed", { error: error?.message }),
      );
    }
    armNightly(target.getTime() - Date.now() + 60_000);
  };
  try {
    await worker.start();
    await scheduleNightly();
    readCacheSchedule = await startReadCacheSchedule({ readCache });
    onReady?.();
  } catch (error) {
    if (nightlyTimer) clearTimeout(nightlyTimer);
    readCacheSchedule?.close();
    await worker.stop().catch(() => {});
    throw error;
  }

  return {
    worker,
    async close() {
      closed = true;
      if (nightlyTimer) clearTimeout(nightlyTimer);
      readCacheSchedule?.close();
      await worker.stop();
    },
  };
}

function nextUtcHour(hour) {
  const now = new Date();
  const target = new Date(now);
  target.setUTCHours(hour, 0, 0, 0);
  if (target <= now) target.setUTCDate(target.getUTCDate() + 1);
  return target;
}
