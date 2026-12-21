import {
  createPgPool,
  PgFinanceRepository,
  PgJobQueue,
  PgPlanningRepository,
  PgPlaidSecretRepository,
} from "./db/index.js";
import { createPlaidProvider } from "./providers/index.js";
import { PlaidApiError } from "./providers/plaidProvider.js";
import { createFinanceService } from "./services/financeService.js";
import { LmStudioNarrativeService } from "./services/narrativeService.js";
import { createPlanningService } from "./services/planningService.js";
import { createPlaidSyncService } from "./services/plaidSyncService.js";
import { createAppleCardImportService } from "./services/appleCardImportService.js";
import { createAppearancePreferenceService } from "./services/appearancePreferenceService.js";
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
  "getWorkspaceTimezone",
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

// Without Plaid keys (the keyless demo) every Plaid call fails cleanly
// instead of reaching Plaid; with sandbox keys the demo links for real.
async function plaidNotConfigured() {
  throw new PlaidApiError(
    "Plaid is not configured. Set PLAID_CLIENT_ID and PLAID_SECRET.",
    { status: 503 },
  );
}

/**
 * Builds the services over `pool` when one is given (demo mode passes a
 * seeded PGlite), otherwise over a PostgreSQL pool from the config.
 */
export function createRuntime(config, { pool: givenPool = null } = {}) {
  const narrativeService = new LmStudioNarrativeService({
    endpoint: config.lmStudio.baseUrl,
    model: config.lmStudio.model,
    apiKey: config.lmStudio.apiKey,
  });
  const pool = givenPool ?? createPgPool({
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
  const plaidConfigured = Boolean(config.plaid.clientId && config.plaid.secret);
  const provider = createPlaidProvider({
    clientId: config.plaid.clientId || "not-configured",
    secret: config.plaid.secret || "not-configured",
    environment: config.plaid.environment,
    webhookUrl: config.plaid.webhookUrl,
    ...(plaidConfigured ? {} : { fetchImpl: plaidNotConfigured }),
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
