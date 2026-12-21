import { dateTimeFormat, numberFormat } from "../intl.js";
import express from "express";
import { formatMinorMoney } from "../currency.js";
import { readCacheTimings } from "../db/readScope.js";
import { freshnessLabel, relativeTimeLabel, shortDate } from "../dates.js";

const SEARCH_ENTITY_TYPES = new Set([
  "transaction",
  "account",
  "recurring",
  "insight",
  "manual_asset",
]);

const SEARCH_ENTITY_OPTIONS = Object.freeze([
  { value: "", label: "Everything" },
  { value: "transaction", label: "Transactions" },
  { value: "account", label: "Accounts" },
  { value: "recurring", label: "Recurring" },
  { value: "manual_asset", label: "Assets" },
  { value: "insight", label: "Insights" },
]);
// Formatting helpers every template can call.
export const viewHelpers = {
  dateTimeFormat,
  numberFormat,
  formatMoney: (...args) => formatMoney(...args),
  formatDate: (value) => shortDate(value) ?? value ?? "",
  timeAgo: (value) => relativeTimeLabel(value) ?? "",
};

export function formatMoney(
  value,
  { sign = false, fractionDigits = null } = {},
) {
  return (
    formatMinorMoney(value, {
      signDisplay: sign ? "exceptZero" : "auto",
      fractionDigits,
    }) ?? "—"
  );
}

function pageMeta(pathname) {
  const pages = {
    "/": "Dashboard",
    "/plan": "Plan",
    "/insights": "Insights",
    "/transactions": "Transactions",
    "/recurring": "Recurring",
    "/portfolio": "Portfolio",
    "/credit": "Credit",
    "/accounts": "Accounts",
    "/search": "Search",
    "/settings": "Settings",
    "/format-rules": "Format Rules",
    "/format-rules/categories": "Format Rules",
    "/plaid/oauth": "Finish connecting",
  };
  return pages[pathname] || "Money";
}

function viewerFromRequest(request, fallback) {
  const identity = request.user;
  if (!identity) return fallback;
  const name = identity.name || identity.email?.split("@")[0] || "Finance user";
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("") || "FU";
  return {
    id: identity.id,
    name,
    email: identity.email || "",
    initials,
    is_admin: Boolean(identity.isAdmin ?? identity.is_admin),
    isAdmin: Boolean(identity.isAdmin ?? identity.is_admin),
  };
}

// Reports where each cached read was answered, without leaking arguments.
function setCacheServerTiming(response, timings) {
  if (!Array.isArray(timings) || timings.length === 0) return;
  const value = timings
    .slice(0, 6)
    .map((timing, index) => {
      const operation = String(timing.operation ?? `read-${index + 1}`)
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .slice(0, 48);
      const duration = Number.isFinite(timing.ms) ? Math.max(0, timing.ms) : 0;
      const outcome = ["memory", "redis", "miss"].includes(timing.outcome)
        ? timing.outcome
        : "miss";
      return `cache-${operation};dur=${duration};desc="${outcome}"`;
    })
    .join(", ");
  response.set("Server-Timing", value);
}

export function createWebRouter({
  requireAuth = (_req, _res, next) => next(),
  requireAdmin = (_req, _res, next) => next(),
  financeService = null,
  planningService = null,
  mapkitTokenProvider = null,
} = {}) {
  const router = express.Router();

  async function executeSearch(
    query,
    { entityTypes = [], limit } = {},
  ) {
    const effectiveLimit = boundedSearchLimit(limit, 30);
    let payload;
    if (typeof financeService?.search === "function") {
      const options = {
        entityTypes: entityTypes.length ? entityTypes : null,
        limit: effectiveLimit,
      };
      payload = await financeService.search(query, options);
    } else {
      const error = new Error("Finance search is unavailable.");
      error.statusCode = 503;
      error.expose = true;
      throw error;
    }
    return normalizeSearchPayload(payload, {
      query,
      entityTypes,
      limit: effectiveLimit,
    });
  }

  router.use((req, res, next) => {
    res.set("Cache-Control", "private, no-cache");
    Object.assign(res.locals, viewHelpers);
    res.locals.currentPath = req.path;
    res.locals.query = req.query;
    res.locals.csrfToken =
      typeof req.csrfToken === "function"
        ? req.csrfToken()
        : res.locals.csrfToken || "";
    next();
  });

  async function renderPage(
    req,
    res,
    view,
    { dataView = view, locals = {} } = {},
  ) {
    const pageTitle = pageMeta(req.path);
    let planning = null;
    let serviceModel = null;
    if (
      dataView === "dashboard" &&
      typeof planningService?.getSafeToSpend === "function"
    ) {
      const [safeToSpend, finance] = await Promise.all([
        planningService.getSafeToSpend({}),
        financeService?.getPageData?.(dataView, req),
      ]);
      planning = { safeToSpend: safeToSpend.data };
      serviceModel = finance;
    } else if (
      dataView === "plan" &&
      typeof planningService?.getPlanningOverview === "function"
    ) {
      const [overview, freshness] = await Promise.all([
        planningService.getPlanningOverview({ month_on: null }),
        financeService?.getFreshnessLabel?.() ?? null,
      ]);
      planning = overview;
      serviceModel = overview && freshness
        ? { ...overview, freshnessLabel: freshness }
        : overview;
    } else {
      serviceModel = await financeService?.getPageData?.(dataView, req);
    }
    if (serviceModel?.freshnessSource) {
      serviceModel.freshness = freshnessLabel(serviceModel.freshnessSource);
    }
    if (dataView !== "plan") {
      assertPageModel(dataView, serviceModel);
    }
    if (view === "plan" && !serviceModel) {
      const error = new Error("Planning is unavailable.");
      error.statusCode = 503;
      error.expose = true;
      throw error;
    }
    if (
      view === "transactions" &&
      serviceModel?.selectedTransaction?.id
    ) {
      const transactionId = serviceModel.selectedTransaction.id;
      const [split, goalSpending, safeToSpend] = await Promise.all([
        typeof planningService?.getTransactionSplit === "function"
          ? planningService.getTransactionSplit({
              transaction_id: transactionId,
            })
          : null,
        typeof planningService?.getTransactionGoalSpending === "function"
          ? planningService.getTransactionGoalSpending({
              transaction_id: transactionId,
            }).catch((error) => {
              if (Number(error?.statusCode ?? error?.status) === 404) {
                return null;
              }
              throw error;
            })
          : null,
        typeof planningService?.getSafeToSpend === "function"
          ? planningService.getSafeToSpend({})
          : null,
      ]);
      if (split) {
        serviceModel.selectedTransactionSplits = split.lines;
        serviceModel.selectedTransactionSplitVersion =
          split.split_version;
      }
      serviceModel.selectedTransactionGoalSpending =
        goalSpending?.data ?? null;
      serviceModel.selectedTransactionGoals =
        safeToSpend?.data?.goals ?? [];
    }
    setCacheServerTiming(res, readCacheTimings());
    if (view === "dashboard" && serviceModel?.hasAccounts === false) {
      res.render("states/empty", {
        viewer: viewerFromRequest(req, null),
        pageTitle: "Connect your finances",
        currentPath: "/empty",
      });
      return;
    }
    res.render(view, {
      ...(serviceModel || {}),
      planning,
      viewer: viewerFromRequest(
        req,
        serviceModel?.viewer || emptyViewer(),
      ),
      pageTitle,
      activePath: req.path,
      ...locals,
    });
  }

  router.get("/login", (req, res) => res.render("auth/login", {
    pageTitle: "Sign in",
    currentPath: "/login",
    error: req.query.error || null,
  }));

  router.get("/empty", requireAuth, (req, res) => res.render("states/empty", {
    pageTitle: "Connect your finances",
    currentPath: "/empty",
    viewer: viewerFromRequest(req, null),
  }));

  router.get("/error", requireAuth, (req, res) => res.status(503).render("states/error", {
    pageTitle: "Something needs attention",
    currentPath: "/error",
    viewer: viewerFromRequest(req, emptyViewer()),
    requestId: req.query.request_id || null,
  }));

  router.get("/", requireAuth, (req, res, next) => renderPage(req, res, "dashboard").catch(next));
  router.get("/plan", requireAuth, (req, res, next) => renderPage(req, res, "plan").catch(next));
  router.get("/insights", requireAuth, (req, res, next) => renderPage(req, res, "insights").catch(next));
  router.get("/transactions", requireAuth, (req, res, next) => renderPage(req, res, "transactions").catch(next));
  router.get("/recurring", requireAuth, (req, res, next) => renderPage(req, res, "recurring").catch(next));
  router.get("/portfolio", requireAuth, (req, res, next) => renderPage(req, res, "portfolio").catch(next));
  router.get("/credit", requireAuth, (req, res, next) => renderPage(req, res, "credit").catch(next));
  router.get("/accounts", requireAuth, (req, res, next) => renderPage(req, res, "accounts").catch(next));
  router.get("/search", requireAuth, async (req, res, next) => {
    try {
      const request = normalizedSearchPageRequest(req);
      if (request.currentTarget !== request.canonicalTarget) {
        res.redirect(302, request.canonicalTarget);
        return;
      }

      const entityTypes = request.entityType
        ? [request.entityType]
        : [];
      let searchPayload = emptySearchPayload(request.query, entityTypes);
      let searchState =
        request.query.length === 0
          ? "initial"
          : request.query.length < 2
            ? "too_short"
            : "empty";
      let searchError = null;
      let statusCode = 200;

      if (request.query.length >= 2) {
        try {
          searchPayload = await executeSearch(request.query, {
            entityTypes,
            limit: 50,
          });
          searchState =
            searchPayload.returned_count > 0 ? "results" : "empty";
        } catch {
          searchState = "error";
          searchError =
            "Search is unavailable right now. Try again in a moment.";
          statusCode = 503;
        }
      }

      const pageTitle = pageMeta("/search");
      res.status(statusCode).render("search", {
          viewer: viewerFromRequest(req, emptyViewer()),
        pageTitle,
        activePath: "/search",
        searchQuery: request.query,
        searchEntityType: request.entityType,
        searchEntityTypes: SEARCH_ENTITY_OPTIONS,
        searchPayload,
        searchState,
        searchError,
      });
    } catch (error) {
      next(error);
    }
  });
  router.get(
    "/plaid/oauth",
    requireAuth,
    requireAdmin,
    (req, res) =>
      res.render("plaid-oauth", {
        pageTitle: pageMeta("/plaid/oauth"),
        currentPath: "/plaid/oauth",
        activePath: "/settings",
        viewer: viewerFromRequest(req, emptyViewer()),
        includeSearchDialog: false,
      }),
  );
  router.get("/settings", requireAuth, requireAdmin, (req, res, next) => renderPage(req, res, "settings").catch(next));
  router.get(
    "/format-rules",
    requireAuth,
    requireAdmin,
    (req, res, next) =>
      renderPage(req, res, "format-rules", {
        dataView: "settings",
        locals: { formatRulesSection: "rules" },
      }).catch(next),
  );
  router.get(
    "/format-rules/categories",
    requireAuth,
    requireAdmin,
    (req, res, next) =>
      renderPage(req, res, "format-rules", {
        dataView: "settings",
        locals: { formatRulesSection: "categories" },
      }).catch(next),
  );

  router.get(
    "/api/mapkit-token",
    (_req, res, next) => {
      res.set("Cache-Control", "no-store");
      next();
    },
    requireAuth,
    (_req, res) => {
      try {
        if (typeof mapkitTokenProvider?.getToken !== "function") {
          throw new Error("MapKit token signing is unavailable.");
        }
        res.json(mapkitTokenProvider.getToken());
      } catch {
        res.status(503).json({
          error: "map_unavailable",
          message: "The map preview is unavailable.",
        });
      }
    },
  );

  router.get("/api/search", requireAuth, async (req, res, next) => {
    try {
      const query = normalizedSearchQuery(firstQueryValue(req.query.q));
      const entityTypes = searchEntityTypes(req.query.entity_type);
      if (req.query.entity_type && !entityTypes.length) {
        return res.status(400).json({
          error: "invalid_entity_type",
          message: "The requested search filter is not supported.",
        });
      }
      if (query.length < 2) {
        return res.json(emptySearchPayload(query, entityTypes));
      }
      const hasLimit = Object.hasOwn(req.query, "limit");
      return res.json(await executeSearch(query, {
        entityTypes,
        limit: hasLimit
          ? boundedSearchLimit(firstQueryValue(req.query.limit), 30)
          : undefined,
      }));
    } catch (error) {
      next(error);
    }
  });

  return router;
}

function firstQueryValue(value) {
  return Array.isArray(value) ? firstQueryValue(value[0]) : value;
}

function normalizedSearchQuery(value) {
  return String(value ?? "").trim().slice(0, 120);
}

function boundedSearchLimit(value, fallback = 30) {
  const number = Number(value ?? fallback);
  return Number.isSafeInteger(number)
    ? Math.max(1, Math.min(50, number))
    : fallback;
}

function normalizedSearchPageRequest(req) {
  const requestUrl = new URL(
    req.originalUrl || req.url || "/search",
    "http://money.local",
  );
  const query = normalizedSearchQuery(
    requestUrl.searchParams.get("q"),
  );
  const entityType =
    requestUrl.searchParams
      .getAll("entity_type")
      .flatMap((value) => value.split(","))
      .map((value) => value.trim().toLowerCase())
      .find((value) => SEARCH_ENTITY_TYPES.has(value)) ?? "";
  const parameters = new URLSearchParams();
  if (query) parameters.set("q", query);
  if (entityType) parameters.set("entity_type", entityType);
  const search = parameters.toString();
  return {
    query,
    entityType,
    currentTarget: `${requestUrl.pathname}${requestUrl.search}`,
    canonicalTarget: `/search${search ? `?${search}` : ""}`,
  };
}

function emptySearchPayload(query, entityTypes = []) {
  return {
    query,
    entity_types: entityTypes,
    groups: [],
    returned_count: 0,
    group_count: 0,
  };
}

function normalizeSearchPayload(
  payload,
  { query, entityTypes = [], limit = 30 },
) {
  const source =
    payload && typeof payload === "object" ? payload : {};
  const groups = [];
  let remaining = boundedSearchLimit(limit, 30);

  for (const rawGroup of Array.isArray(source.groups)
    ? source.groups
    : []) {
    if (remaining === 0) break;
    const items = [];
    for (const rawItem of Array.isArray(rawGroup?.items)
      ? rawGroup.items
      : []) {
      if (remaining === 0) break;
      const url = safeSearchResultPath(rawItem?.url);
      if (!url) continue;
      const item = {
        ...(rawItem && typeof rawItem === "object" ? rawItem : {}),
        title: String(rawItem?.title ?? ""),
        meta: String(rawItem?.meta ?? ""),
        url,
        icon: String(rawItem?.icon ?? "ph-magnifying-glass"),
      };
      delete item.searchText;
      delete item.search_text;
      items.push(item);
      remaining -= 1;
    }
    if (!items.length) continue;
    groups.push({
      ...(rawGroup && typeof rawGroup === "object" ? rawGroup : {}),
      label: String(rawGroup?.label ?? "Other"),
      items,
      returned_count: items.length,
    });
  }

  const returnedCount = groups.reduce(
    (total, group) => total + group.items.length,
    0,
  );
  return {
    ...source,
    query,
    entity_types: entityTypes,
    groups,
    returned_count: returnedCount,
    group_count: groups.length,
  };
}

function safeSearchResultPath(value) {
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\")
  ) {
    return null;
  }
  try {
    const base = new URL("http://money.local");
    const parsed = new URL(value, base);
    if (parsed.origin !== base.origin) return null;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

function searchEntityTypes(value) {
  const raw = Array.isArray(value) ? value : [value];
  return [
    ...new Set(
      raw
        .flatMap((entry) => String(entry ?? "").split(","))
        .map((entry) => entry.trim().toLowerCase())
        .filter((entry) => SEARCH_ENTITY_TYPES.has(entry)),
    ),
  ];
}

function emptyViewer() {
  return {
    name: "Finance user",
    email: "",
    initials: "FU",
    is_admin: false,
  };
}

function assertPageModel(view, model) {
  const required = {
    dashboard: [
      "overview",
      "categories",
      "insights",
      "transactions",
      "netWorthSeries",
      "netWorthLabels",
      "wealthSeries",
      "wealthLabels",
    ],
    insights: ["insights"],
    transactions: [
      "overview",
      "transactions",
      "accounts",
      "categories",
      "spendingDetails",
      "transactionPageInfo",
    ],
    recurring: ["overview", "subscriptions", "bills"],
    portfolio: ["overview", "holdings", "allocation", "portfolioData"],
    credit: ["creditData"],
    accounts: ["overview", "accounts", "manualAssets"],
    settings: [
      "connections",
      "rules",
      "fixedCategories",
      "observedCategories",
      "spendingCategories",
      "accounts",
      "manualAssets",
      "transactionTags",
      "transactionCleanup",
      "transactionRules",
    ],
  }[view] ?? [];
  if (
    !model ||
    required.some((key) => !Object.hasOwn(model, key))
  ) {
    throw new Error(`Finance page data is incomplete for ${view}`);
  }
  if (
    ["dashboard", "accounts"].includes(view) &&
    [
      "cashBalance",
      "shortTermWorth",
      "netWorth",
      "taxableInvestments",
      "retirementInvestments",
    ].some((key) => !Object.hasOwn(model.overview, key))
  ) {
    throw new Error(`Finance wealth totals are incomplete for ${view}`);
  }
  if (view === "portfolio" && !model.overview?.portfolio) {
    throw new Error("Finance portfolio total is incomplete for portfolio");
  }
}

export default createWebRouter;
