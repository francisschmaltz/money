import {
  createPgPool,
  PgFinanceRepository,
  PgJobQueue,
  PgPlanningRepository,
  PgPlaidSecretRepository,
} from "./db/index.js";
import { createPlaidProvider } from "./providers/index.js";
import { createDemoFinanceService } from "./services/demoFinanceService.js";
import { createDemoPlanningService } from "./services/demoPlanningService.js";
import { createFinanceService } from "./services/financeService.js";
import { LmStudioNarrativeService } from "./services/narrativeService.js";
import { createPlanningService } from "./services/planningService.js";
import { createPlaidSyncService } from "./services/plaidSyncService.js";
import { createAppleCardImportService } from "./services/appleCardImportService.js";
import {
  createAppearancePreferenceService,
  createDemoAppearancePreferenceService,
} from "./services/appearancePreferenceService.js";
import {
  cachedService,
  closeReadCacheRedis,
  createReadCacheRedis,
  ReadCache,
} from "./cache/readCache.js";
import { log } from "./log.js";
import { memoizeReads } from "./db/readScope.js";

const FINANCE_READS = [
  "getAccountSnapshots",
  "getDataFreshness",
  "getHoldingSnapshots",
  "getHoldings",
  "getInsightRules",
  "getInvestmentTransactions",
  "getLatestNarrative",
  "getManualAssetValuations",
  "getTransactionsForPeriod",
  "listAccounts",
  "listFinanceConnections",
  "listInsightFindings",
  "listManualAssets",
  "listRecurringStreams",
  "listSpendingCategories",
  "listTransactionCategories",
  "listTransactionCleanupRules",
  "listTransactionSplits",
];

export function createRuntime(config) {
  const narrativeService = new LmStudioNarrativeService({
    endpoint: config.lmStudio.baseUrl,
    model: config.lmStudio.model,
    apiKey: config.lmStudio.apiKey,
  });
  if (config.demoMode) {
    const financeService = createDemoFinanceService({
      scenario: config.demoScenario,
    });
    return {
      pool: null,
      narrativeService,
      appearancePreferenceService:
        createDemoAppearancePreferenceService(),
      financeService,
      planningService: createDemoPlanningService({
        scenario: config.demoScenario,
        financeService,
      }),
      plaidSyncService: null,
      appleCardImportService: null,
      jobQueue: null,
      async close() {},
    };
  }

  const pool = createPgPool({
    connectionString: config.database.url,
    ssl: config.database.ssl,
    sslRejectUnauthorized: config.database.sslRejectUnauthorized,
    applicationName: "money",
  });
  const repository = new PgFinanceRepository(pool);
  // Services read through a per-request cache; writers use the repository.
  const readRepository = memoizeReads(repository, FINANCE_READS);
  const secretRepository = new PgPlaidSecretRepository(pool);
  const jobQueue = new PgJobQueue(pool);
  const cacheMode = config.readModelCache?.mode ?? "off";
  const redis = createReadCacheRedis({
    mode: cacheMode,
    url: config.readModelCache?.redisUrl ?? "",
  });
  const readCache = new ReadCache({
    mode: cacheMode,
    redis,
    pool,
    jobQueue,
    namespace: config.nodeEnvironment,
  });
  const planningRepository = new PgPlanningRepository(pool, {
    publishReadModelRevision: ({ client, reason }) =>
      readCache.queueWarm(reason, client),
  });
  const provider = createPlaidProvider({
    clientId: config.plaid.clientId,
    secret: config.plaid.secret,
    environment: config.plaid.environment,
    webhookUrl: config.plaid.webhookUrl,
  });
  const rawFinanceService = createFinanceService({
    repository: readRepository,
    jobQueue,
    narrativeService,
    baseUrl: config.mcp.cardBaseUrl,
  });
  const rawPlanningService = createPlanningService({
    repository: planningRepository,
    financeRepository: readRepository,
    baseUrl: config.mcp.cardBaseUrl,
  });
  const rawAppleCardImportService = createAppleCardImportService({
    repository,
    jobQueue,
  });
  const rawPlaidSyncService = createPlaidSyncService({
    provider,
    repository,
    planningRepository,
    secretRepository,
    jobQueue,
    logger: log,
    publishReadModelBoundary: (client, _workspaceId, _connectionId, reason) =>
      readCache.bump(reason, client),
  });
  const financeService = cachedService(rawFinanceService, readCache, {
    name: "finance",
    // Insight status reports job progress, which no write announces.
    uncached: [
      "getFreshnessLabel",
      "getInsightLlmAdminState",
      "getInsightStatus",
    ],
    passthrough: ["previewInsightLlm", "testInsightLlmDraft"],
    keys: {
      // Settings shows live insight job progress, so it is never cached.
      getPageData: (view, request = {}) =>
        view === "settings"
          ? null
          : [
              view,
              {
                query: request.query ?? {},
                ...(request.user?.id ? { user: { id: request.user.id } } : {}),
              },
            ],
    },
  });
  const planningService = cachedService(rawPlanningService, readCache, {
    name: "planning",
    passthrough: ["modelFinancePlan"],
  });
  const plaidSyncService = cachedService(rawPlaidSyncService, readCache, {
    name: "plaid",
    // A sync advances the revision inside its own final transaction.
    passthrough: ["createLinkToken", "createUpdateLinkToken", "syncItem"],
  });
  const appleCardImportService = cachedService(
    rawAppleCardImportService,
    readCache,
    { name: "apple-card", passthrough: ["preview"] },
  );
  readCache.setWarmDefaults(() =>
    Promise.all([
      financeService.getPageData("dashboard", { query: {} }),
      financeService.getPageData("transactions", { query: {} }),
      planningService.getSafeToSpend({}),
      planningService.getPlanningOverview({ month_on: null }),
    ]),
  );
  return {
    pool,
    repository,
    planningRepository,
    appearancePreferenceService: createAppearancePreferenceService({
      repository,
    }),
    secretRepository,
    jobQueue,
    narrativeService,
    financeService,
    planningService,
    plaidSyncService,
    appleCardImportService,
    readCache,
    async close() {
      await closeReadCacheRedis(redis);
      await pool.end();
    },
  };
}
