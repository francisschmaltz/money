import { randomUUID } from "node:crypto";
import { log } from "../log.js";

export class FinanceWorker {
  #queue;
  #handlers;
  #workerId;
  #pollIntervalMs;
  #timer = null;
  #recoveryTimer = null;
  #recoveryOperation = null;
  #running = false;
  #activeOperation = null;

  constructor({
    queue,
    repository = null,
    plaidSyncService,
    recurringService,
    insightService,
    planningService = null,
    readCache = null,
    workerId = `money-${randomUUID()}`,
    pollIntervalMs = 1_000,
  }) {
    this.#queue = queue;
    this.#workerId = workerId;
    this.#pollIntervalMs = pollIntervalMs;
    // Each stage advances the read-cache revision once its writes land.
    const settle = (reason, operation) =>
      readCache ? readCache.afterWrite(reason, operation) : operation();
    this.#handlers = new Map([
      [
        "plaid.sync_item",
        (payload) => plaidSyncService.syncItem(payload.itemId),
      ],
      [
        "finance.detect_recurring",
        async (payload) => {
          await settle("recurring.settled", () =>
            recurringService.detectAndStore({
              workspaceId: payload.workspaceId,
            }),
          );
          await this.#queue.enqueue(
            "finance.generate_insights",
            { workspaceId: payload.workspaceId },
            { dedupeKey: payload.workspaceId },
          );
        },
      ],
      [
        "finance.generate_insights",
        async (payload) => {
          if (
            typeof this.#queue.hasPendingPlaidSyncs === "function" &&
            (await this.#queue.hasPendingPlaidSyncs(payload.workspaceId))
          ) {
            await this.#queue.enqueue(
              "finance.generate_insights",
              { workspaceId: payload.workspaceId },
              {
                dedupeKey: payload.workspaceId,
                runAt: new Date(Date.now() + 15_000),
              },
            );
            return;
          }
          return settle("insights.settled", () =>
            insightService.generateAll({
              workspaceId: payload.workspaceId,
            }),
          );
        },
      ],
      [
        "finance.nightly_refresh",
        async (payload) => {
          if (!repository) {
            throw new Error(
              "Finance repository is required for nightly refresh",
            );
          }
          const items = await repository.listPlaidItems(
            payload.workspaceId,
          );
          // One failing connection must not hold back everyone's
          // snapshots, recurring detection, and insights.
          for (const item of items.filter(
            (candidate) => candidate.status === "active",
          )) {
            await plaidSyncService
              .syncItem(item.id, { enqueueDerived: false })
              .catch((error) =>
                log("warn", "Nightly Plaid sync failed", {
                  itemId: item.id,
                  error: error?.message,
                }),
              );
          }
          await settle("nightly.snapshots", () =>
            repository.takeDailySnapshots(
              payload.workspaceId,
              new Date().toISOString().slice(0, 10),
            ),
          );
          await settle("nightly.recurring", () =>
            recurringService.detectAndStore({
              workspaceId: payload.workspaceId,
            }),
          );
          await settle("nightly.insights", () =>
            insightService.generateAll({
              workspaceId: payload.workspaceId,
            }),
          );
          await planningService?.processDueGoalSchedules?.();
        },
      ],
      [
        "finance.warm_read_models",
        async () => {
          await readCache?.warm();
        },
      ],
    ]);
  }

  async runOnce() {
    const job = await this.#queue.claim(this.#workerId, {
      jobTypes: [...this.#handlers.keys()],
    });
    if (!job) return false;
    const heartbeatTimer =
      typeof this.#queue.heartbeat === "function"
        ? setInterval(() => {
            this.#queue
              .heartbeat(job.id, this.#workerId)
              .catch(() => {});
          }, 60_000)
        : null;
    heartbeatTimer?.unref?.();
    try {
      await this.#handlers.get(job.type)(job.payload);
      await this.#queue.complete(job.id);
    } catch (error) {
      log("warn", "Job failed", {
        job_type: job.type,
        attempts: job.attempts,
        error: error?.message,
      });
      await this.#queue.fail(job.id, error);
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
    }
    return true;
  }

  async start() {
    if (this.#running) return;
    this.#running = true;
    await this.#queue.recoverStale();
    this.#recoveryTimer = setInterval(() => {
      if (this.#recoveryOperation) return;
      this.#recoveryOperation = this.#queue
        .recoverStale()
        .catch((error) =>
          log("warn", "Stale job recovery failed", { error: error?.message }),
        )
        .finally(() => {
          this.#recoveryOperation = null;
        });
    }, 60_000);
    this.#recoveryTimer.unref?.();
    const tick = async () => {
      if (!this.#running) return;
      try {
        this.#activeOperation = this.runOnce();
        const worked = await this.#activeOperation;
        if (this.#running) {
          this.#timer = setTimeout(tick, worked ? 0 : this.#pollIntervalMs);
        }
      } catch (error) {
        log("error", "Worker poll failed", { error: error?.message });
        if (this.#running) {
          this.#timer = setTimeout(tick, this.#pollIntervalMs);
        }
      } finally {
        this.#activeOperation = null;
      }
      this.#timer?.unref?.();
    };
    void tick();
  }

  async stop() {
    this.#running = false;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#recoveryTimer) clearInterval(this.#recoveryTimer);
    this.#recoveryTimer = null;
    if (this.#activeOperation) {
      await this.#activeOperation.catch(() => {});
    }
    if (this.#recoveryOperation) {
      await this.#recoveryOperation;
    }
  }
}

export async function enqueueNightlyFinanceJobs(
  queue,
  {
    workspaceId = "shared",
    runAt = new Date(),
    dedupeSuffix = runAt.toISOString().slice(0, 10),
  } = {},
) {
  return queue.enqueue(
    "finance.nightly_refresh",
    { workspaceId },
    {
      dedupeKey: `nightly:${workspaceId}:${dedupeSuffix}`,
      runAt,
    },
  );
}

export function createFinanceWorker(options) {
  return new FinanceWorker(options);
}
