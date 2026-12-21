import { Router } from "express";
import {
  parseAppleCardUploadBody,
  readAppleCardUpload,
} from "./appleCardUpload.js";
import {
  isAppearancePreference,
} from "../services/appearancePreferenceService.js";

const TOOL_ROUTES = Object.freeze([
  ["overview", "getFinanceOverview"],
  ["insights", "getFinanceInsights"],
  ["accounts", "listAccounts"],
  ["transactions", "listTransactions"],
  ["spending", "getSpendingSummary"],
  ["cash-flow", "getCashFlow"],
  ["recurring", "listRecurringPayments"],
  ["net-worth", "getNetWorthHistory"],
  ["portfolio", "getPortfolioSummary"],
]);
const BALANCE_GROUPS = new Set([
  "cash",
  "taxable_investment",
  "retirement",
  "credit_card",
  "loan",
  "other_asset",
  "other_liability",
  "excluded",
]);
const CASH_FLOW_ROLES = new Set([
  "spending",
  "obligation",
  "transfer",
]);
const MANUAL_ASSET_TYPES = new Set([
  "vehicle",
  "real_estate",
  "business",
  "collectible",
  "other",
]);
const INSIGHT_REASON_CODES = new Set([
  "not_subscription",
  "wrong_data",
  "wrong_interpretation",
  "other_false_positive",
]);
const INSIGHT_BULK_ACTIONS = new Set([
  "archive",
  "ignore",
  "report_incorrect",
  "restore",
  "dismiss",
  "mark_bad",
]);

function unavailable(response, capability) {
  response.status(503).json({
    error: "capability_unavailable",
    message: `${capability} is unavailable until the database-backed service is configured.`,
  });
}

function stringValue(value, maximum = 200) {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized ? normalized.slice(0, maximum) : undefined;
}

function booleanValue(value) {
  return value === true || value === "true" || value === "1";
}

function safeQuery(query) {
  return Object.fromEntries(
    Object.entries(query)
      .filter(([, value]) => typeof value === "string")
      .map(([key, value]) => [key, value.slice(0, 512)]),
  );
}

function integerValue(value, { minimum = 1, maximum = 500 } = {}) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed)) return undefined;
  return Math.max(minimum, Math.min(maximum, parsed));
}

function exactInteger(value, { minimum = 0 } = {}) {
  if (value === "" || value === null || value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) return undefined;
  return parsed;
}

function signedIntegerValue(value) {
  if (value === "" || value === null || value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function currencyValue(value) {
  const currency = stringValue(value, 3)?.toUpperCase();
  return currency && /^[A-Z]{3}$/.test(currency) ? currency : undefined;
}

function dateValue(value) {
  const date = stringValue(value, 10);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== date
    ? undefined
    : date;
}

function invalidRequest(response, message) {
  response.status(400).json({
    error: "invalid_request",
    message,
  });
}

function creditScoreSourceInput(body, { partial = false } = {}) {
  const input = {};
  if (Object.hasOwn(body ?? {}, "label")) {
    const label =
      typeof body.label === "string" ? body.label.trim() : "";
    if (!label || label.length > 120) return null;
    input.label = label;
  }
  for (const field of ["bureau", "model"]) {
    if (!Object.hasOwn(body ?? {}, field)) continue;
    if (body[field] == null || String(body[field]).trim() === "") {
      input[field] = null;
      continue;
    }
    if (typeof body[field] !== "string") return null;
    const value = body[field].trim();
    if (!value || value.length > 80) return null;
    input[field] = value;
  }
  if ((!partial && !input.label) || Object.keys(input).length === 0) {
    return null;
  }
  return input;
}

function apiInput(path, query) {
  const values = safeQuery(query);
  const commonPeriod = {
    startOn: stringValue(values.start_on, 10),
    endOn: stringValue(values.end_on, 10),
  };
  if (path === "overview") {
    return { asOf: stringValue(values.as_of, 40) };
  }
  if (path === "insights") {
    return {
      section: stringValue(values.section, 20) || "all",
      asOf: stringValue(values.as_of, 40),
      limitPerSection: integerValue(values.limit_per_section, {
        maximum: 25,
      }),
    };
  }
  if (path === "accounts") {
    return {
      accountType: stringValue(values.account_type, 40) || "all",
      institutionId: stringValue(values.institution_id, 128),
      balanceGroup: stringValue(values.balance_group, 32),
      includeClosed: booleanValue(values.include_closed),
      limit: integerValue(values.limit, { maximum: 100 }),
      cursor: stringValue(values.cursor, 512),
    };
  }
  if (path === "transactions") {
    return {
      ...commonPeriod,
      accountId: stringValue(values.account_id, 128),
      category: stringValue(values.category, 100),
      search: stringValue(values.search, 120),
      merchant: stringValue(values.merchant, 160),
      currencyCode: currencyValue(values.currency_code),
      sort: stringValue(values.sort, 20),
      status: stringValue(values.status, 20) || "all",
      minAmountMinor: signedIntegerValue(values.min_amount_minor),
      maxAmountMinor: signedIntegerValue(values.max_amount_minor),
      includePending:
        values.include_pending === undefined
          ? true
          : booleanValue(values.include_pending),
      limit: integerValue(values.limit, { maximum: 100 }),
      cursor: stringValue(values.cursor, 512),
    };
  }
  if (path === "spending") {
    return {
      ...commonPeriod,
      period: stringValue(values.period, 20) || "month",
      previousStartOn: stringValue(values.previous_start_on, 10),
      groupBy: stringValue(values.group_by, 20) || "category",
      accountId: stringValue(values.account_id, 128),
      category: stringValue(values.category, 100),
      search: stringValue(values.search, 120),
      merchant: stringValue(values.merchant, 160),
      segmentLimit: integerValue(values.segment_limit, { maximum: 30 }),
    };
  }
  if (path === "cash-flow") {
    return {
      ...commonPeriod,
      period: stringValue(values.period, 20) || "month",
      interval: stringValue(values.interval, 12) || "week",
      accountId: stringValue(values.account_id, 128),
      category: stringValue(values.category, 100),
      search: stringValue(values.search, 120),
      merchant: stringValue(values.merchant, 160),
    };
  }
  if (path === "recurring") {
    return {
      kind: stringValue(values.kind, 20) || "all",
      type: stringValue(values.type, 20) || "all",
      cadence: stringValue(values.cadence, 20) || "all",
      status: stringValue(values.status, 20) || "active",
      includeInactive: booleanValue(values.include_inactive),
      includeFrequentSpending: booleanValue(values.include_frequent_spending),
      limit: integerValue(values.limit, { maximum: 100 }),
      cursor: stringValue(values.cursor, 512),
    };
  }
  if (path === "net-worth") {
    return {
      ...commonPeriod,
      includeComponents: booleanValue(values.include_components),
      interval: stringValue(values.interval, 20) || "week",
      limit: integerValue(values.limit, { maximum: 366 }),
    };
  }
  if (path === "portfolio") {
    return {
      ...commonPeriod,
      period: stringValue(values.period, 20) || "1m",
      accountId: stringValue(values.account_id, 128),
      scope: stringValue(values.scope, 20),
      retirementScope: stringValue(values.retirement_scope, 20),
      holdingsLimit: integerValue(values.holdings_limit, {
        maximum: 100,
      }),
      ...(values.holdings_cursor ? { holdingsCursor: stringValue(values.holdings_cursor, 512) } : {}),
    };
  }
  return {};
}

function invoke(service, method, input, response, next) {
  if (typeof service?.[method] !== "function") {
    unavailable(response, "Finance data");
    return;
  }
  Promise.resolve(service[method](input))
    .then((result) => response.json(result))
    .catch(next);
}

function invokeWithActor(
  service,
  method,
  input,
  actor,
  response,
  next,
) {
  if (typeof service?.[method] !== "function") {
    unavailable(response, "Finance data");
    return;
  }
  Promise.resolve(service[method](input, actor))
    .then((result) => response.json(result))
    .catch(next);
}

function invokeWithStatus(
  service,
  method,
  input,
  status,
  response,
  next,
) {
  if (typeof service?.[method] !== "function") {
    unavailable(response, "Finance data");
    return;
  }
  Promise.resolve(service[method](input))
    .then((result) => response.status(status).json(result))
    .catch(next);
}

function invokeWithActorAndStatus(
  service,
  method,
  input,
  actor,
  status,
  response,
  next,
) {
  if (typeof service?.[method] !== "function") {
    unavailable(response, "Finance data");
    return;
  }
  Promise.resolve(service[method](input, actor))
    .then((result) => response.status(status).json(result))
    .catch(next);
}

function noStore(_request, response, next) {
  response.set("Cache-Control", "no-store");
  next();
}

function invokeInsightLlmSave(
  service,
  input,
  actor,
  response,
  next,
) {
  if (typeof service?.saveInsightLlmSettings !== "function") {
    unavailable(response, "LLM ranking settings");
    return;
  }
  Promise.resolve()
    .then(() => service.saveInsightLlmSettings(input, actor))
    .then((result) => response.json(result))
    .catch((error) => {
      if (error?.code !== "INSIGHT_LLM_REVISION_CONFLICT") {
        next(error);
        return;
      }
      response.status(409).json({
        error: "insight_llm_revision_conflict",
        message: error.message,
        current_settings: error.currentSettings,
      });
    });
}

function invokePlanWrite(
  service,
  operation,
  method,
  input,
  actor,
  response,
  next,
  status = 200,
) {
  if (
    typeof input?.idempotency_key !== "string" ||
    input.idempotency_key.trim().length < 8
  ) {
    invalidRequest(
      response,
      "idempotency_key is required for planning writes.",
    );
    return;
  }
  const promise =
    typeof service?.executeIdempotentWrite === "function"
      ? service.executeIdempotentWrite(operation, input, actor)
      : typeof service?.[method] === "function"
        ? service[method](input, actor)
        : null;
  if (!promise) {
    unavailable(response, "Finance planning");
    return;
  }
  Promise.resolve(promise)
    .then((result) => response.status(status).json(result))
    .catch(next);
}

// Reads under /api/v1 depend only on the workspace revision, its day, and
// the viewer, so a client holding the current ETag costs one revision
// lookup. Viewer preferences and job status are not revisioned.
const UNREVISIONED_API = /^\/(me|settings)\//;

function etagMatches(header, tag) {
  return typeof header === "string" &&
    header.split(",").some((value) => [tag, "*"].includes(value.trim()));
}

function revisionedReads(readCache) {
  return async (request, response, next) => {
    if (
      !readCache ||
      !["GET", "HEAD"].includes(request.method) ||
      UNREVISIONED_API.test(request.path)
    ) {
      next();
      return;
    }
    const user = request.user ?? {};
    const admin = Boolean(user.isAdmin ?? user.is_admin);
    const tag = await readCache.etag(`${user.id ?? ""}:${admin}`);
    if (!tag) {
      next();
      return;
    }
    const headers = { ETag: tag, "Cache-Control": "private, no-cache" };
    if (etagMatches(request.get("if-none-match"), tag)) {
      response.set(headers).status(304).end();
      return;
    }
    const json = response.json.bind(response);
    response.json = (body) => {
      if (response.statusCode >= 200 && response.statusCode < 300) {
        response.set(headers);
      }
      return json(body);
    };
    next();
  };
}

export function createApiRouter({
  requireAuth = (_request, _response, next) => next(),
  requireAdmin = (_request, _response, next) => next(),
  requireCsrf = (_request, _response, next) => next(),
  appearancePreferenceService = null,
  financeService,
  planningService = null,
  plaidSyncService,
  plaidRedirectUri = null,
  plaidIosRedirectUri = null,
  appleCardImportService,
  readCache = null,
} = {}) {
  const router = Router();

  router.use("/api", requireAuth);
  router.use("/api/v1", revisionedReads(readCache));

  function plaidRedirectForRequest(request) {
    const platform = request.body?.platform ?? "web";
    if (!["web", "ios"].includes(platform)) {
      const error = new Error("platform must be web or ios.");
      error.statusCode = 400;
      error.expose = true;
      throw error;
    }
    if (platform === "ios" && !plaidIosRedirectUri) {
      const error = new Error("Native Plaid OAuth is unavailable.");
      error.statusCode = 503;
      error.expose = true;
      throw error;
    }
    return platform === "ios" ? plaidIosRedirectUri : plaidRedirectUri;
  }

  router.get(
    "/api/v1/me/appearance",
    noStore,
    async (request, response) => {
      if (
        typeof appearancePreferenceService?.getAppearancePreference !==
        "function"
      ) {
        unavailable(response, "Appearance preferences");
        return;
      }
      try {
        const appearance =
          await appearancePreferenceService.getAppearancePreference(
            request.user.id,
          );
        if (!isAppearancePreference(appearance)) {
          throw new Error("The stored appearance preference is invalid.");
        }
        if (request.session) {
          request.session.appearancePreference = appearance;
        }
        response.json({ appearance });
      } catch {
        unavailable(response, "Appearance preferences");
      }
    },
  );

  router.put(
    "/api/v1/me/appearance",
    noStore,
    requireCsrf,
    async (request, response) => {
      const appearance = request.body?.appearance;
      if (!isAppearancePreference(appearance)) {
        invalidRequest(
          response,
          "appearance must be exactly system, light, or dark.",
        );
        return;
      }
      if (
        typeof appearancePreferenceService?.setAppearancePreference !==
        "function"
      ) {
        unavailable(response, "Appearance preferences");
        return;
      }
      try {
        const saved =
          await appearancePreferenceService.setAppearancePreference(
            request.user.id,
            appearance,
          );
        if (!isAppearancePreference(saved)) {
          throw new Error("The stored appearance preference is invalid.");
        }
        if (request.session) {
          request.session.appearancePreference = saved;
        }
        response.json({ updated: true, appearance: saved });
      } catch {
        unavailable(response, "Appearance preferences");
      }
    },
  );

  for (const [path, method] of TOOL_ROUTES) {
    router.get(`/api/v1/${path}`, (request, response, next) => {
      invoke(
        financeService,
        method,
        apiInput(path, request.query),
        response,
        next,
      );
    });
  }

  router.get("/api/v1/credit", (request, response, next) => {
    const period = stringValue(request.query.period, 8) || "1m";
    if (!["1w", "1m", "1y", "all"].includes(period)) {
      invalidRequest(response, "period must be 1w, 1m, 1y, or all.");
      return;
    }
    invoke(financeService, "getCreditSummary", { period }, response, next);
  });

  router.get("/api/v1/connections", requireAdmin, (_request, response, next) => {
    invoke(financeService, "listConnections", {}, response, next);
  });

  router.get("/api/v1/manual-assets", (request, response, next) => {
    invoke(financeService, "listManualAssets", {
      include_inactive: booleanValue(request.query.include_inactive),
      limit: integerValue(request.query.limit, { maximum: 100 }),
      cursor: stringValue(request.query.cursor, 512),
    }, response, next);
  });

  router.get("/api/v1/recurring/:streamId", (request, response, next) => {
    invoke(financeService, "getRecurringDetail", {
      stream_id: request.params.streamId,
    }, response, next);
  });

  router.get("/api/v1/insight-feed", (request, response, next) => {
    invoke(financeService, "getInsightFeed", {
      section: stringValue(request.query.section, 20) || "all",
      view: stringValue(request.query.view, 20) || "active",
      limit: integerValue(request.query.limit, { maximum: 100 }),
      cursor: stringValue(request.query.cursor, 512),
    }, response, next);
  });

  router.get(["/api/v1/insight-feed/:findingId", "/api/v1/insights/:findingId"], (request, response, next) => {
    invoke(financeService, "getInsightDetail", {
      finding_id: request.params.findingId,
    }, response, next);
  });

  router.get("/api/v1/search", (request, response, next) => {
    const entityType = stringValue(request.query.entity_type, 30);
    if (entityType && !["transaction", "account", "recurring", "insight", "manual_asset"].includes(entityType)) {
      invalidRequest(response, "The requested search filter is not supported.");
      return;
    }
    if (typeof financeService?.search !== "function") {
      unavailable(response, "Finance search");
      return;
    }
    Promise.resolve(financeService.search(stringValue(request.query.q, 120) || "", {
      entityTypes: entityType ? [entityType] : null,
      limit: integerValue(request.query.limit, { maximum: 50 }),
      includeEntityIds: true,
    })).then((result) => response.json(result)).catch(next);
  });

  router.get("/api/v1/plan/overview", async (request, response, next) => {
    if (typeof planningService?.getPlanningOverview !== "function") {
      unavailable(response, "Finance planning");
      return;
    }
    try {
      const model = await planningService.getPlanningOverview({ month_on: request.query.month_on ?? null });
      response.json({
        data: {
          safe_to_spend: model.safeToSpend,
          obligations: model.obligations,
          goals: model.goals,
          archived_goals: model.archivedGoals,
          history_insights: model.historyInsights,
          budget: model.budget,
          previous_budget: model.previousBudget,
          schedule_runs: model.scheduleRuns,
          audit_events: model.auditEvents,
          alerts: model.alerts,
        },
        data_as_of: model.freshness,
        partial: model.partial === true,
        warnings: model.warnings ?? [],
      });
    } catch (error) { next(error); }
  });

  router.get("/api/v1/plan/goals/:goalId", (request, response, next) => {
    invoke(planningService, "getFinanceGoal", { goal_id: request.params.goalId }, response, next);
  });


  router.get(
    "/api/v1/credit-scores",
    (request, response, next) => {
      const period = stringValue(request.query.period, 8) || "1y";
      if (!["1w", "1m", "1y", "all"].includes(period)) {
        invalidRequest(response, "period must be 1w, 1m, 1y, or all.");
        return;
      }
      invoke(
        financeService,
        "getCreditScoreSummary",
        {
          period,
          current_user_id: request.user?.id,
        },
        response,
        next,
      );
    },
  );

  router.get(
    "/api/v1/plan/safe-to-spend",
    (request, response, next) => {
      invoke(
        planningService,
        "getSafeToSpend",
        {},
        response,
        next,
      );
    },
  );

  router.get(
    "/api/v1/plan/goals",
    (request, response, next) => {
      invoke(
        planningService,
        "listFinanceGoals",
        {
          status: stringValue(request.query.status, 16),
          purpose: stringValue(request.query.purpose, 16),
          limit: integerValue(request.query.limit, {
            minimum: 1,
            maximum: 8,
          }),
          cursor: stringValue(request.query.cursor, 128),
        },
        response,
        next,
      );
    },
  );

  router.get(
    "/api/v1/plan/budget",
    (request, response, next) => {
      invoke(
        planningService,
        "getBudgetStatus",
        {
          month_on: request.query.month_on ?? null,
          include_available_categories: booleanValue(request.query.include_available_categories),
        },
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/plan/scenarios",
    requireCsrf,
    (request, response, next) => {
      invoke(
        planningService,
        "modelFinancePlan",
        request.body ?? {},
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/plan/goals",
    requireCsrf,
    (request, response, next) => {
      invokePlanWrite(
        planningService,
        "create_finance_goal",
        "createFinanceGoal",
        request.body ?? {},
        request.user,
        response,
        next,
        201,
      );
    },
  );

  router.put(
    "/api/v1/plan/goals/:goalId",
    requireCsrf,
    (request, response, next) => {
      invokePlanWrite(
        planningService,
        "update_finance_goal",
        "updateFinanceGoal",
        {
          ...(request.body ?? {}),
          goal_id: request.params.goalId,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/plan/goals/:goalId/allocations",
    requireCsrf,
    (request, response, next) => {
      invokePlanWrite(
        planningService,
        "allocate_finance_goal",
        "allocateFinanceGoal",
        {
          ...(request.body ?? {}),
          goal_id: request.params.goalId,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.put(
    "/api/v1/plan/goals/:goalId/schedule",
    requireCsrf,
    (request, response, next) => {
      invokePlanWrite(
        planningService,
        "set_goal_funding_schedule",
        "setGoalFundingSchedule",
        {
          ...(request.body ?? {}),
          goal_id: request.params.goalId,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/plan/goals/:goalId/finish",
    requireCsrf,
    (request, response, next) => {
      invokePlanWrite(
        planningService,
        "finish_finance_goal",
        "finishFinanceGoal",
        {
          ...(request.body ?? {}),
          goal_id: request.params.goalId,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.put(
    "/api/v1/plan/budget/settings",
    requireCsrf,
    (request, response, next) => {
      invokePlanWrite(
        planningService,
        "set_budget_income_categories",
        "setBudgetIncomeCategories",
        request.body ?? {},
        request.user,
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/plan/budget/batch",
    requireCsrf,
    (request, response, next) => {
      invokePlanWrite(
        planningService,
        "set_category_budgets",
        "setCategoryBudgets",
        request.body ?? {},
        request.user,
        response,
        next,
      );
    },
  );

  router.put(
    "/api/v1/plan/budget/:categoryId",
    requireCsrf,
    (request, response, next) => {
      invokePlanWrite(
        planningService,
        "set_category_budget",
        "setCategoryBudget",
        {
          ...(request.body ?? {}),
          category_id: request.params.categoryId,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.delete(
    "/api/v1/plan/budget/:categoryId",
    requireCsrf,
    (request, response, next) => {
      invokePlanWrite(
        planningService,
        "clear_category_budget",
        "clearCategoryBudget",
        {
          ...(request.body ?? {}),
          category_id: request.params.categoryId,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/plan/budget",
    requireCsrf,
    (request, response, next) => {
      invokePlanWrite(
        planningService,
        "set_category_budget",
        "setCategoryBudget",
        {
          ...(request.body ?? {}),
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.put(
    "/api/v1/transactions/:transactionId/splits",
    requireCsrf,
    (request, response, next) => {
      invokePlanWrite(
        planningService,
        "split_transaction",
        "splitTransaction",
        {
          ...(request.body ?? {}),
          transaction_id: request.params.transactionId,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.get(
    "/api/v1/transactions/:transactionId/goal-spends",
    (request, response, next) => {
      invoke(
        planningService,
        "getTransactionGoalSpending",
        {
          transaction_id: request.params.transactionId,
        },
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/transactions/:transactionId/goal-spends",
    requireCsrf,
    (request, response, next) => {
      invokePlanWrite(
        planningService,
        "spend_from_finance_goal",
        "spendFromFinanceGoal",
        {
          ...(request.body ?? {}),
          transaction_id: request.params.transactionId,
        },
        request.user,
        response,
        next,
        201,
      );
    },
  );

  router.delete(
    "/api/v1/transactions/:transactionId/goal-spends/:goalSpendId",
    requireCsrf,
    (request, response, next) => {
      invokePlanWrite(
        planningService,
        "reverse_goal_spend",
        "reverseGoalSpend",
        {
          ...(request.body ?? {}),
          transaction_id: request.params.transactionId,
          goal_spend_id: request.params.goalSpendId,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/credit-score-sources",
    requireCsrf,
    (request, response, next) => {
      const input = creditScoreSourceInput(request.body);
      if (!input) {
        invalidRequest(
          response,
          "label is required; bureau and model are optional.",
        );
        return;
      }
      invokeWithActorAndStatus(
        financeService,
        "createCreditScoreSource",
        input,
        request.user,
        201,
        response,
        next,
      );
    },
  );

  router.put(
    "/api/v1/credit-score-sources/:sourceId",
    requireCsrf,
    (request, response, next) => {
      const input = creditScoreSourceInput(request.body, {
        partial: true,
      });
      if (!input) {
        invalidRequest(
          response,
          "At least one valid label, bureau, or model field is required.",
        );
        return;
      }
      invokeWithActor(
        financeService,
        "updateCreditScoreSource",
        {
          source_id: request.params.sourceId,
          ...input,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.delete(
    "/api/v1/credit-score-sources/:sourceId",
    requireCsrf,
    (request, response, next) => {
      invokeWithActor(
        financeService,
        "archiveCreditScoreSource",
        { source_id: request.params.sourceId },
        request.user,
        response,
        next,
      );
    },
  );

  router.put(
    "/api/v1/credit-score-sources/:sourceId/observations/:observedOn",
    requireCsrf,
    (request, response, next) => {
      const observedOn = dateValue(request.params.observedOn);
      const score = exactInteger(request.body?.score, {
        minimum: 300,
      });
      if (
        !observedOn ||
        score == null ||
        score > 850
      ) {
        invalidRequest(
          response,
          "observedOn must be a valid date and score must be an integer from 300 to 850.",
        );
        return;
      }
      invokeWithActor(
        financeService,
        "upsertCreditScoreObservation",
        {
          source_id: request.params.sourceId,
          observed_on: observedOn,
          score,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/plaid/link-token",
    requireAdmin,
    requireCsrf,
    async (request, response, next) => {
      if (!plaidSyncService?.createLinkToken) {
        unavailable(response, "Plaid Link");
        return;
      }
      try {
        const result = await plaidSyncService.createLinkToken({
          userId: request.user?.id || request.user?.email,
          redirectUri: plaidRedirectForRequest(request),
        });
        response.json({
          link_token: result.linkToken,
          expiration: result.expiration,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/api/v1/plaid/exchange",
    requireAdmin,
    requireCsrf,
    async (request, response, next) => {
      if (!plaidSyncService?.exchangeAndLink) {
        unavailable(response, "Plaid Link");
        return;
      }
      const publicToken = stringValue(request.body?.public_token, 2_048);
      if (!publicToken) {
        response.status(400).json({
          error: "invalid_request",
          message: "public_token is required.",
        });
        return;
      }
      try {
        const result = await plaidSyncService.exchangeAndLink({
          publicToken,
          institutionId: stringValue(request.body?.institution_id),
          institutionName: stringValue(request.body?.institution_name),
          workspaceId: "shared",
        });
        response.status(201).json({
          item_id: result.itemId,
          status: result.status || "syncing",
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/api/v1/plaid/items/:itemId/link-token",
    requireAdmin,
    requireCsrf,
    async (request, response, next) => {
      if (!plaidSyncService?.createUpdateLinkToken) {
        unavailable(response, "Plaid update mode");
        return;
      }
      try {
        const result = await plaidSyncService.createUpdateLinkToken({
          itemId: request.params.itemId,
          userId: request.user?.id || request.user?.email,
          redirectUri: plaidRedirectForRequest(request),
        });
        response.json({
          link_token: result.linkToken,
          expiration: result.expiration,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/api/v1/plaid/items/:itemId/sync",
    requireAdmin,
    requireCsrf,
    async (request, response, next) => {
      if (!plaidSyncService?.queueSync && !plaidSyncService?.syncItem) {
        unavailable(response, "Plaid sync");
        return;
      }
      try {
        const result = plaidSyncService.queueSync
          ? await plaidSyncService.queueSync(request.params.itemId)
          : await plaidSyncService.syncItem(request.params.itemId);
        response.status(202).json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    "/api/v1/plaid/items/:itemId",
    requireAdmin,
    requireCsrf,
    async (request, response, next) => {
      if (!plaidSyncService?.removeItem) {
        unavailable(response, "Plaid connection removal");
        return;
      }
      try {
        await plaidSyncService.removeItem(request.params.itemId, {
          retainHistory: booleanValue(request.body?.retain_history),
        });
        response.status(204).end();
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/api/v1/apple-card/imports/preview",
    requireAdmin,
    requireCsrf,
    parseAppleCardUploadBody,
    async (request, response, next) => {
      if (!appleCardImportService?.preview) {
        unavailable(response, "Apple Card CSV import");
        return;
      }
      try {
        const upload = readAppleCardUpload(request);
        const result = await appleCardImportService.preview(upload);
        response.json(result);
      } catch (error) {
        if (error instanceof TypeError && !error.statusCode) {
          error.statusCode = 400;
          error.expose = true;
        }
        next(error);
      }
    },
  );

  router.post(
    "/api/v1/apple-card/imports",
    requireAdmin,
    requireCsrf,
    parseAppleCardUploadBody,
    async (request, response, next) => {
      if (!appleCardImportService?.import) {
        unavailable(response, "Apple Card CSV import");
        return;
      }
      try {
        const upload = readAppleCardUpload(request);
        const result = await appleCardImportService.import(
          upload,
          request.user,
        );
        response.status(201).json(result);
      } catch (error) {
        if (error instanceof TypeError && !error.statusCode) {
          error.statusCode = 400;
          error.expose = true;
        }
        next(error);
      }
    },
  );

  router.patch(
    "/api/v1/apple-card/account",
    requireAdmin,
    requireCsrf,
    async (request, response, next) => {
      if (!appleCardImportService?.updateAccount) {
        unavailable(response, "Apple Card account updates");
        return;
      }
      try {
        const result = await appleCardImportService.updateAccount(
          {
            balance: request.body?.balance,
            creditLimit: request.body?.credit_limit,
            balanceAsOf: request.body?.balance_as_of,
            lastFour: request.body?.last_four,
          },
          request.user,
        );
        response.json(result);
      } catch (error) {
        if (error instanceof TypeError && !error.statusCode) {
          error.statusCode = 400;
          error.expose = true;
        }
        next(error);
      }
    },
  );

  router.delete(
    "/api/v1/apple-card/connection",
    requireAdmin,
    requireCsrf,
    async (request, response, next) => {
      if (!appleCardImportService?.remove) {
        unavailable(response, "Apple Card connection removal");
        return;
      }
      try {
        await appleCardImportService.remove({
          retainHistory: booleanValue(request.body?.retain_history),
        });
        response.status(204).end();
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    "/api/v1/transaction-cleanup-rules",
    requireAdmin,
    (request, response, next) => {
      invoke(
        financeService,
        "listTransactionCleanupRules",
        {
          include_disabled:
            request.query?.include_disabled === undefined
              ? true
              : booleanValue(request.query.include_disabled),
        },
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/transaction-cleanup-rules",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      const input = transactionCleanupRuleInput(request.body);
      if (!input) {
        invalidRequest(
          response,
          "a valid matcher and optional valid cleanup changes are required.",
        );
        return;
      }
      invokeWithActorAndStatus(
        financeService,
        "createTransactionCleanupRule",
        input,
        request.user,
        201,
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/transaction-cleanup-rules/rerun",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invokeWithActor(
        financeService,
        "rerunTransactionCleanupRules",
        request.body ?? {},
        request.user,
        response,
        next,
      );
    },
  );

  router.put(
    "/api/v1/transaction-cleanup-rules/:ruleId",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      const input = transactionCleanupRuleInput(request.body);
      if (!input) {
        invalidRequest(
          response,
          "a valid matcher and optional valid cleanup changes are required.",
        );
        return;
      }
      invokeWithActor(
        financeService,
        "updateTransactionCleanupRule",
        {
          rule_id: request.params.ruleId,
          ...input,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.delete(
    "/api/v1/transaction-cleanup-rules/:ruleId",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invokeWithActor(
        financeService,
        "deleteTransactionCleanupRule",
        { rule_id: request.params.ruleId },
        request.user,
        response,
        next,
      );
    },
  );

  router.get(
    "/api/v1/transactions/matches",
    requireAdmin,
    (request, response, next) => {
      const transactionId = stringValue(
        request.query?.transaction_id,
        128,
      );
      const query = stringValue(request.query?.q, 120);
      if (!transactionId && !query) {
        invalidRequest(
          response,
          "transaction_id or a nonblank q value is required.",
        );
        return;
      }
      invokeWithActor(
        financeService,
        "findTransactionMatches",
        {
          transaction_id: transactionId,
          q: query,
          limit:
            integerValue(request.query?.limit, { maximum: 50 }) ?? 50,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.get(
    "/api/v1/pending-edit-recoveries",
    requireAdmin,
    (request, response, next) => {
      invokeWithActor(
        financeService,
        "listPendingEditRecoveries",
        {
          include_resolved: booleanValue(
            request.query?.include_resolved,
          ),
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/pending-edit-recoveries/:recoveryId/attach",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      const transactionId = stringValue(
        request.body?.transaction_id,
        128,
      );
      if (!transactionId) {
        invalidRequest(response, "transaction_id is required.");
        return;
      }
      invokeWithActor(
        financeService,
        "attachPendingEditRecovery",
        {
          recovery_id: request.params.recoveryId,
          transaction_id: transactionId,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/pending-edit-recoveries/:recoveryId/dismiss",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invokeWithActor(
        financeService,
        "dismissPendingEditRecovery",
        { recovery_id: request.params.recoveryId },
        request.user,
        response,
        next,
      );
    },
  );

  router.get(["/api/v1/transactions/:transactionId", "/api/v1/transactions/:transactionId/detail"], async (request, response, next) => {
    if (typeof financeService?.getTransactionDetail !== "function" ||
        typeof planningService?.getTransactionSplit !== "function" ||
        typeof planningService?.getTransactionGoalSpending !== "function") {
      unavailable(response, "Transaction details");
      return;
    }
    try {
      const input = { transaction_id: request.params.transactionId };
      const [detail, splits, spending] = await Promise.all([
        financeService.getTransactionDetail(input),
        planningService.getTransactionSplit(input),
        planningService.getTransactionGoalSpending(input),
      ]);
      response.json({ ...detail, data: { ...detail.data, splits, goal_spending: spending.data } });
    } catch (error) { next(error); }
  });

  router.put(
    "/api/v1/transactions/:transactionId/note",
    requireCsrf,
    (request, response, next) => {
      const input = transactionNoteInput(request.body);
      if (!input) {
        invalidRequest(
          response,
          "note and expected_note_version are required.",
        );
        return;
      }
      invokeWithActor(
        financeService,
        "updateTransactionNote",
        {
          transaction_id: request.params.transactionId,
          ...input,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/transactions/batch-edit",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      const input = transactionBatchEditInput(request.body);
      if (!input) {
        invalidRequest(
          response,
          "transaction_ids and at least one valid change are required.",
        );
        return;
      }
      invokeWithActor(
        financeService,
        "batchEditTransactions",
        input,
        request.user,
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/transactions/:transactionId/classification",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invoke(
        financeService,
        "updateTransactionClassification",
        {
          transaction_id: request.params.transactionId,
          category_primary: stringValue(request.body?.category_primary, 100),
          category_detailed: stringValue(request.body?.category_detailed, 100),
          excluded_from_spending:
            request.body?.excluded_from_spending === undefined
              ? undefined
              : booleanValue(request.body.excluded_from_spending),
          cash_flow_role:
            request.body?.cash_flow_role === undefined
              ? undefined
              : stringValue(request.body.cash_flow_role, 16),
          user_id: request.user?.id,
        },
        response,
        next,
      );
    },
  );

  router.put(
    "/api/v1/accounts/:accountId/balance-group",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      const rawGroup = request.body?.balance_group;
      const balanceGroup =
        rawGroup === null || rawGroup === ""
          ? null
          : stringValue(rawGroup, 32);
      if (
        balanceGroup !== null &&
        !BALANCE_GROUPS.has(balanceGroup)
      ) {
        invalidRequest(response, "balance_group is not supported.");
        return;
      }
      invoke(
        financeService,
        "updateAccountBalanceGroup",
        {
          account_id: request.params.accountId,
          balance_group: balanceGroup,
          user_id: request.user?.id,
        },
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/manual-assets",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      const input = manualAssetInput(request.body);
      if (!input) {
        invalidRequest(
          response,
          "name, asset_type, currency_code, value_minor, and valued_on are required.",
        );
        return;
      }
      invokeWithStatus(
        financeService,
        "createManualAsset",
        { ...input, user_id: request.user?.id },
        201,
        response,
        next,
      );
    },
  );

  router.put(
    "/api/v1/manual-assets/:assetId",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      const input = manualAssetInput(request.body);
      if (!input) {
        invalidRequest(
          response,
          "name, asset_type, currency_code, value_minor, and valued_on are required.",
        );
        return;
      }
      invoke(
        financeService,
        "updateManualAsset",
        {
          asset_id: request.params.assetId,
          ...input,
          user_id: request.user?.id,
        },
        response,
        next,
      );
    },
  );

  router.delete(
    "/api/v1/manual-assets/:assetId",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invoke(
        financeService,
        "archiveManualAsset",
        {
          asset_id: request.params.assetId,
          user_id: request.user?.id,
        },
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/insights/batch-action",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      const input = insightBatchActionInput(request.body);
      if (!input) {
        invalidRequest(
          response,
          "Provide 1–100 unique finding_ids, a supported action, and a reason_code only when reporting incorrect insights.",
        );
        return;
      }
      invokeWithActor(
        financeService,
        "batchActOnFindings",
        input,
        request.user,
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/insights/:findingId/actions/:action",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      const action = request.params.action;
      if (
        ![
          "review",
          "recategorize",
          "mark_expected",
          "confirm",
          "dismiss",
          "ignore",
          "archive",
          "mark_bad",
          "report_incorrect",
          "restore",
        ].includes(action)
      ) {
        response.status(400).json({
          error: "invalid_action",
          message: "This insight action is not supported.",
        });
        return;
      }
      const reasonCode =
        action === "report_incorrect"
          ? stringValue(request.body?.reason_code, 40)
          : undefined;
      if (
        action === "report_incorrect" &&
        !INSIGHT_REASON_CODES.has(reasonCode)
      ) {
        response.status(400).json({
          error: "invalid_reason_code",
          message: "Choose a supported incorrect-insight reason.",
        });
        return;
      }
      invokeWithActor(
        financeService,
        "actOnFinding",
        {
          finding_id: request.params.findingId,
          action,
          ...(reasonCode ? { reason_code: reasonCode } : {}),
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.delete(
    "/api/v1/insights/:findingId",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invokeWithActor(
        financeService,
        "actOnFinding",
        {
          finding_id: request.params.findingId,
          action: "delete",
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.put(
    "/api/v1/recurring/:streamId/classification",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invokeWithActor(
        financeService,
        "updateRecurringClassification",
        {
          stream_id: request.params.streamId,
          type: stringValue(request.body?.type, 40),
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.put(
    "/api/v1/transactions/:transactionId/recurring-pattern",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invokeWithActor(
        financeService,
        "upsertTransactionRecurringPattern",
        {
          transaction_id: request.params.transactionId,
          type: stringValue(request.body?.type, 40),
          cadence: stringValue(request.body?.cadence, 40),
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.delete(
    "/api/v1/transactions/:transactionId/recurring-pattern",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invokeWithActor(
        financeService,
        "removeTransactionRecurringPattern",
        {
          transaction_id: request.params.transactionId,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.get(
    "/api/v1/categories",
    (request, response, next) => {
      invoke(
        financeService,
        "listSpendingCategories",
        {
          include_merged: booleanValue(request.query.include_merged),
        },
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/categories",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invokeWithActorAndStatus(
        financeService,
        "createSpendingCategory",
        request.body ?? {},
        request.user,
        201,
        response,
        next,
      );
    },
  );

  router.patch(
    "/api/v1/categories/:categoryId",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invokeWithActor(
        financeService,
        "updateSpendingCategory",
        {
          ...(request.body ?? {}),
          category_id: request.params.categoryId,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.delete(
    "/api/v1/categories/:categoryId",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invokeWithActor(
        financeService,
        "deleteSpendingCategory",
        {
          ...(request.body ?? {}),
          category_id: request.params.categoryId,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/categories/merge",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invokeWithActor(
        financeService,
        "mergeSpendingCategories",
        request.body ?? {},
        request.user,
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/categories/:categoryId/split",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invokeWithActor(
        financeService,
        "splitSpendingCategory",
        {
          ...(request.body ?? {}),
          category_id: request.params.categoryId,
        },
        request.user,
        response,
        next,
      );
    },
  );

  router.put(
    "/api/v1/settings/insight-rules/:ruleId",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invoke(
        financeService,
        "updateInsightRule",
        {
          rule_id: request.params.ruleId,
          enabled:
            request.body?.enabled === undefined
              ? undefined
              : booleanValue(request.body.enabled),
          settings: request.body?.settings,
        },
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/settings/insights/llm/preview",
    noStore,
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invoke(
        financeService,
        "previewInsightLlm",
        request.body ?? {},
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/settings/insights/llm/test",
    noStore,
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invoke(
        financeService,
        "testInsightLlmDraft",
        request.body ?? {},
        response,
        next,
      );
    },
  );

  router.put(
    "/api/v1/settings/insights/llm",
    noStore,
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invokeInsightLlmSave(
        financeService,
        request.body ?? {},
        request.user,
        response,
        next,
      );
    },
  );

  router.get(
    "/api/v1/settings/insights/status",
    requireAdmin,
    (request, response, next) => {
      invoke(
        financeService,
        "getInsightStatus",
        {},
        response,
        next,
      );
    },
  );

  router.put(
    "/api/v1/settings/insights/status",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invokeWithActor(
        financeService,
        "setInsightsEnabled",
        request.body ?? {},
        request.user,
        response,
        next,
      );
    },
  );

  router.post(
    "/api/v1/settings/insights/run",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invokeWithActorAndStatus(
        financeService,
        "forceRunInsights",
        {},
        request.user,
        202,
        response,
        next,
      );
    },
  );

  router.delete(
    "/api/v1/settings/insights",
    requireAdmin,
    requireCsrf,
    (request, response, next) => {
      invokeWithActor(
        financeService,
        "clearInsights",
        {},
        request.user,
        response,
        next,
      );
    },
  );

  return router;
}

function insightBatchActionInput(body = {}) {
  if (
    !Array.isArray(body.finding_ids) ||
    body.finding_ids.length < 1 ||
    body.finding_ids.length > 100
  ) {
    return null;
  }
  const findingIds = body.finding_ids.map((value) => {
    if (typeof value !== "string") return undefined;
    const normalized = value.trim();
    return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(normalized)
      ? normalized
      : undefined;
  });
  if (
    findingIds.some((value) => !value) ||
    new Set(findingIds).size !== findingIds.length
  ) {
    return null;
  }

  const action = stringValue(body.action, 40);
  if (!INSIGHT_BULK_ACTIONS.has(action)) return null;
  const hasReasonCode = Object.hasOwn(body, "reason_code");
  const reasonCode = hasReasonCode
    ? stringValue(body.reason_code, 40)
    : undefined;
  if (
    action === "report_incorrect" &&
    !INSIGHT_REASON_CODES.has(reasonCode)
  ) {
    return null;
  }
  if (
    action === "mark_bad" &&
    reasonCode !== undefined &&
    !INSIGHT_REASON_CODES.has(reasonCode)
  ) {
    return null;
  }
  if (
    !["report_incorrect", "mark_bad"].includes(action) &&
    hasReasonCode
  ) {
    return null;
  }

  return {
    finding_ids: findingIds,
    action,
    ...(reasonCode ? { reason_code: reasonCode } : {}),
  };
}

function transactionBatchEditInput(body = {}) {
  if (
    !Array.isArray(body.transaction_ids) ||
    body.transaction_ids.length < 1 ||
    body.transaction_ids.length > 100 ||
    !body.changes ||
    typeof body.changes !== "object" ||
    Array.isArray(body.changes)
  ) {
    return null;
  }
  const transactionIds = body.transaction_ids.map((value) => {
    if (typeof value !== "string") return undefined;
    const normalized = value.trim();
    return normalized && normalized.length <= 128
      ? normalized
      : undefined;
  });
  if (
    transactionIds.some((value) => !value) ||
    new Set(transactionIds).size !== transactionIds.length
  ) {
    return null;
  }

  const changes = {};
  if (Object.hasOwn(body.changes, "display_name")) {
    const rawValue = body.changes.display_name;
    if (rawValue === null || rawValue === "") {
      changes.display_name = null;
    } else {
      if (typeof rawValue !== "string") return null;
      const value = rawValue.trim();
      if (!value || value.length > 160) return null;
      changes.display_name = value;
    }
  }
  if (Object.hasOwn(body.changes, "category_primary")) {
    const rawValue = body.changes.category_primary;
    if (typeof rawValue !== "string") return null;
    const value = rawValue.trim();
    if (!value || value.length > 100) return null;
    changes.category_primary = value;
  }
  for (const field of ["excluded_from_spending"]) {
    if (!Object.hasOwn(body.changes, field)) continue;
    if (typeof body.changes[field] !== "boolean") return null;
    changes[field] = body.changes[field];
  }
  if (Object.hasOwn(body.changes, "cash_flow_role")) {
    const value = body.changes.cash_flow_role;
    if (typeof value !== "string" || !CASH_FLOW_ROLES.has(value)) {
      return null;
    }
    changes.cash_flow_role = value;
  }
  if (Object.hasOwn(body.changes, "budget_month_offset")) {
    const value = body.changes.budget_month_offset;
    if (!Number.isInteger(value) || ![-1, 0, 1].includes(value)) {
      return null;
    }
    changes.budget_month_offset = value;
  }

  if (Object.hasOwn(body.changes, "tags")) {
    if (
      !Array.isArray(body.changes.tags) ||
      body.changes.tags.length > 20
    ) {
      return null;
    }
    const tags = body.changes.tags.map((value) => {
      if (typeof value !== "string") return undefined;
      const normalized = value.trim();
      return normalized && normalized.length <= 64
        ? normalized
        : undefined;
    });
    if (
      tags.some((value) => !value) ||
      new Set(tags).size !== tags.length
    ) {
      return null;
    }
    changes.tags = tags;
  }

  if (Object.keys(changes).length === 0) return null;
  return {
    transaction_ids: transactionIds,
    changes,
  };
}

function transactionNoteInput(body = {}) {
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).some(
      (key) => !["note", "expected_note_version"].includes(key),
    ) ||
    !Object.hasOwn(body, "note")
  ) {
    return null;
  }
  const expectedVersion = exactInteger(body.expected_note_version, {
    minimum: 0,
  });
  if (expectedVersion === undefined) return null;
  if (body.note !== null && typeof body.note !== "string") return null;
  const note = body.note == null ? null : body.note.trim();
  if (note != null && note.length > 2000) return null;
  return {
    note: note || null,
    expected_note_version: expectedVersion,
  };
}

function transactionCleanupRuleInput(body = {}) {
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).some(
      (key) => !["matcher", "changes", "enabled"].includes(key),
    ) ||
    !body.matcher ||
    typeof body.matcher !== "object" ||
    Array.isArray(body.matcher) ||
    Object.keys(body.matcher).some(
      (key) => !["field", "mode", "value", "amount"].includes(key),
    ) ||
    !body.changes ||
    typeof body.changes !== "object" ||
    Array.isArray(body.changes) ||
    Object.keys(body.changes).some(
      (key) =>
        ![
          "display_name",
          "category_primary",
          "cash_flow_role",
          "tags",
        ].includes(key),
    )
  ) {
    return null;
  }
  const field = body.matcher.field;
  if (!["normalized_merchant", "normalized_name"].includes(field)) {
    return null;
  }
  const mode = body.matcher.mode ?? "exact";
  if (!["exact", "contains"].includes(mode)) return null;
  if (typeof body.matcher.value !== "string") return null;
  const value = body.matcher.value.trim();
  if (!value || value.length > 160) return null;

  let amount;
  if (Object.hasOwn(body.matcher, "amount")) {
    const input = body.matcher.amount;
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).some(
        (key) => !["operator", "amount_minor"].includes(key),
      ) ||
      !["exact", "less_than", "more_than"].includes(input.operator)
    ) {
      return null;
    }
    const amountMinor = exactInteger(input.amount_minor, { minimum: 1 });
    if (amountMinor === undefined) return null;
    amount = { operator: input.operator, amount_minor: amountMinor };
  }

  const changes = {};
  if (Object.hasOwn(body.changes, "display_name")) {
    if (typeof body.changes.display_name !== "string") return null;
    const displayName = body.changes.display_name.trim();
    if (!displayName || displayName.length > 160) return null;
    changes.display_name = displayName;
  }
  if (Object.hasOwn(body.changes, "category_primary")) {
    if (typeof body.changes.category_primary !== "string") return null;
    const category = body.changes.category_primary.trim();
    if (!category || category.length > 100) return null;
    changes.category_primary = category;
  }
  if (Object.hasOwn(body.changes, "cash_flow_role")) {
    if (typeof body.changes.cash_flow_role !== "string") return null;
    const cashFlowRole = body.changes.cash_flow_role.trim().toLowerCase();
    if (!["spending", "obligation", "transfer"].includes(cashFlowRole)) {
      return null;
    }
    changes.cash_flow_role = cashFlowRole;
  }
  if (Object.hasOwn(body.changes, "tags")) {
    if (
      !Array.isArray(body.changes.tags) ||
      body.changes.tags.length > 20
    ) {
      return null;
    }
    const tags = body.changes.tags.map((tag) => {
      if (typeof tag !== "string") return undefined;
      const clean = tag.trim();
      return clean && clean.length <= 64 ? clean : undefined;
    });
    if (
      tags.some((tag) => !tag) ||
      new Set(tags).size !== tags.length
    ) {
      return null;
    }
    changes.tags = tags;
  }
  if (
    body.enabled !== undefined &&
    typeof body.enabled !== "boolean"
  ) {
    return null;
  }
  return {
    matcher: { field, mode, value, ...(amount ? { amount } : {}) },
    changes,
    ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
  };
}

function manualAssetInput(body = {}) {
  const name = stringValue(body.name, 120);
  const assetType = stringValue(body.asset_type, 40);
  const currencyCode = currencyValue(body.currency_code);
  const valueMinor = exactInteger(body.value_minor);
  const valuedOn = dateValue(body.valued_on);
  if (
    !name ||
    !MANUAL_ASSET_TYPES.has(assetType) ||
    !currencyCode ||
    valueMinor === undefined ||
    !valuedOn
  ) {
    return null;
  }
  return {
    name,
    asset_type: assetType,
    description: stringValue(body.description, 500) ?? null,
    currency_code: currencyCode,
    value_minor: valueMinor,
    valued_on: valuedOn,
  };
}

export function createPlaidWebhookRouter({ plaidSyncService } = {}) {
  const router = Router();

  router.post("/webhooks/plaid", async (request, response, next) => {
    if (!plaidSyncService?.handleWebhook) {
      unavailable(response, "Plaid webhooks");
      return;
    }
    try {
      const rawBody = request.rawBody;
      const verificationHeader = request.get("plaid-verification");
      const result = await plaidSyncService.handleWebhook({
        rawBody,
        verificationHeader,
      });
      response.status(result?.accepted === false ? 400 : 202).json({
        accepted: result?.accepted !== false,
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
