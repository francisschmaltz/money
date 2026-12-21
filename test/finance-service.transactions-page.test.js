import assert from "node:assert/strict";
import test from "node:test";

import { PgFinanceRepository } from "../app/db/financeRepository.js";
import { createFinanceService } from "../app/services/financeService.js";

const FRESHNESS = {
  data_as_of: "2026-07-26T18:42:00.000Z",
  partial: false,
  warnings: [],
};

function transaction({
  id,
  postedOn,
  amountMinor,
  category,
  merchant = id,
  pending = false,
  excludedFromSpending = false,
  splitVersion = 0,
}) {
  return {
    id,
    posted_on: postedOn,
    authorized_at: null,
    merchant_name: merchant,
    name: merchant,
    category_primary: category,
    category_detailed: category,
    account_id: "account-checking",
    account_name: "Checking",
    account_mask: "1234",
    institution_name: "Test Bank",
    amount_minor: amountMinor,
    currency_code: "USD",
    pending,
    excluded_from_spending: excludedFromSpending,
    is_fixed: false,
    split_version: splitVersion,
  };
}

function daysBetween(start, end) {
  return (
    (new Date(`${end}T00:00:00.000Z`) -
      new Date(`${start}T00:00:00.000Z`)) /
    86_400_000
  );
}

test("the production repository path reads a split-aware 90-day analysis past a non-spending first page in one query", async () => {
  const rows = Array.from({ length: 205 }, (_, index) => {
    const postedOn = new Date("2026-07-28T00:00:00.000Z");
    postedOn.setUTCDate(postedOn.getUTCDate() - (index % 90));
    const firstPage = index < 100;
    const pending = firstPage && index % 3 === 1;
    const excludedFromSpending =
      firstPage && index % 3 === 2;
    const income = firstPage && index % 3 === 0;
    return {
      id: `repository-90-${String(index).padStart(3, "0")}`,
      provider_transaction_id: `provider-${index}`,
      account_id: "account-checking",
      account_name: "Checking",
      account_mask: "1234",
      institution_name: "Test Bank",
      merchant_name: income
        ? "Payroll"
        : `Merchant ${index}`,
      name: income ? "Payroll" : `Merchant ${index}`,
      display_name: income ? "Payroll" : `Merchant ${index}`,
      category_primary: income ? "Income" : "Shopping",
      effective_category_primary: income ? "Income" : "Shopping",
      category_detailed: null,
      effective_category_detailed: null,
      amount_minor: String(income ? 100_000 : -1_000),
      currency_code: "USD",
      posted_on: postedOn.toISOString().slice(0, 10),
      pending,
      excluded_from_spending: excludedFromSpending,
      effective_excluded_from_spending: excludedFromSpending,
      is_fixed: false,
      split_version: index === 150 ? "1" : "0",
      transaction_sort_merchant: `merchant ${index}`,
      transaction_sort_category: income ? "income" : "shopping",
      transaction_sort_cost: income ? "-1" : "1000",
    };
  });
  const transactionQueries = [];
  const pool = {
    async query(sql, params) {
      transactionQueries.push({
        sql: String(sql),
        params,
      });
      const cursorId = params[9];
      const offset = cursorId
        ? rows.findIndex((row) => row.id === cursorId) + 1
        : 0;
      return {
        rows: rows.slice(offset, offset + Number(params[10])),
      };
    },
  };
  class PaginatedRepository extends PgFinanceRepository {
    async getDataFreshness() {
      return FRESHNESS;
    }

    async listAccounts() {
      return [];
    }

    async listManualAssets() {
      return [];
    }

    async getManualAssetValuations() {
      return [];
    }

    async listTransactionCategories() {
      return ["Dining", "Groceries", "Income", "Shopping"];
    }

    async listSpendingCategories() {
      return [
        {
          id: "category_dining",
          name: "Dining",
          path: "Dining",
          classification: "flexible",
        },
        {
          id: "category_groceries",
          name: "Groceries",
          path: "Groceries",
          classification: "flexible",
        },
        {
          id: "category_income",
          name: "Income",
          path: "Income",
          classification: "flexible",
        },
        {
          id: "category_shopping",
          name: "Shopping",
          path: "Shopping",
          classification: "flexible",
        },
      ];
    }

    async listTransactionSplits(_workspaceId, options) {
      assert.deepEqual(options, {
        startOn: "2026-01-30",
        endOn: "2026-07-29",
      });
      return [
        {
          id: "split-150-1",
          transaction_id: "repository-90-150",
          split_version: 1,
          line_index: 0,
          category_id: "category_dining",
          category: "Dining",
          amount_minor: -600,
          is_fixed: false,
        },
        {
          id: "split-150-2",
          transaction_id: "repository-90-150",
          split_version: 1,
          line_index: 1,
          category_id: "category_groceries",
          category: "Groceries",
          amount_minor: -400,
          is_fixed: false,
        },
      ];
    }
  }
  const service = createFinanceService({
    repository: new PaginatedRepository(pool),
    now: () => new Date("2026-07-28T19:00:00.000Z"),
  });

  const page = await service.getPageData("transactions", {
    query: { period: "90" },
  });

  assert.equal(page.transactions.length, 100);
  assert.equal(page.transactionPageInfo.has_more, true);
  assert.equal(page.spendingDetails.hasEligibleSpending, true);
  assert.equal(page.spendingDetails.emptyReason, null);
  assert.equal(page.spendingDetails.total.amount_minor, 105_000);
  assert.equal(page.spendingDetails.transactionCount, 105);
  assert.equal(
    page.spendingDetails.seriesValues.reduce(
      (sum, value) => sum + value,
      0,
    ),
    105_000,
  );
  assert.ok(
    page.spendingDetails.groupings.category.segments.some(
      (segment) => segment.label === "Dining",
    ),
  );
  assert.ok(
    transactionQueries.filter(
      (call) =>
        call.params[1] === "2026-01-30" &&
        call.params[2] === "2026-07-29",
    ).length === 1,
  );
  assert.ok(
    transactionQueries
      .filter((call) => call.params[1] === "2026-01-30")
      .every((call) => call.params[5] === true),
  );
});

test("transactions page builds detailed spending from one complete filtered analysis fetch", async () => {
  const ledgerCalls = [];
  const analysisCalls = [];
  const paginatedLedger = transaction({
    id: "ledger-only",
    postedOn: "2026-07-02",
    amountMinor: -999_999,
    category: "Shopping",
    merchant: "Paginated sentinel",
    splitVersion: 4,
  });
  const analysisTransactions = [
    transaction({
      id: "previous-dining",
      postedOn: "2026-06-01",
      amountMinor: -8_000,
      category: "Dining",
    }),
    transaction({
      id: "previous-fee",
      postedOn: "2026-06-15",
      amountMinor: -4_000,
      category: "Fees & interest",
    }),
    transaction({
      id: "current-dining-boundary",
      postedOn: "2026-06-27",
      amountMinor: -4_000,
      category: "Dining",
    }),
    transaction({
      id: "current-groceries",
      postedOn: "2026-07-01",
      amountMinor: -10_000,
      category: "Groceries",
    }),
    transaction({
      id: "current-dining",
      postedOn: "2026-07-03",
      amountMinor: -3_000,
      category: "Dining",
    }),
    transaction({
      id: "current-dining-refund",
      postedOn: "2026-07-03",
      amountMinor: 500,
      category: "Dining",
    }),
    transaction({
      id: "pending-is-not-spending",
      postedOn: "2026-07-04",
      amountMinor: -70_000,
      category: "Travel",
      pending: true,
    }),
    transaction({
      id: "excluded-is-not-spending",
      postedOn: "2026-07-05",
      amountMinor: -80_000,
      category: "Transfer",
      excludedFromSpending: true,
    }),
  ];
  const repository = {
    async getDataFreshness() {
      return FRESHNESS;
    },
    async listTransactions(_workspaceId, options) {
      ledgerCalls.push(options);
      return {
        transactions: [paginatedLedger],
        pageInfo: { has_more: true, next_cursor: "ledger-page-2" },
      };
    },
    async getTransactionsForPeriod(_workspaceId, options) {
      analysisCalls.push(options);
      return analysisTransactions;
    },
    async listAccounts() {
      return [];
    },
    async listTransactionCategories() {
      return ["Dining", "Fees & interest", "Groceries", "Shopping"];
    },
  };
  const service = createFinanceService({
    repository,
    now: () => new Date("2026-07-26T19:00:00.000Z"),
  });

  const result = await service.getPageData("transactions", {
    query: {
      period: "30",
      q: "coffee",
      account: "account-checking",
      category: "Dining",
      cursor: "ledger-page-1",
    },
  });

  assert.equal(analysisCalls.length, 1);
  assert.deepEqual(analysisCalls[0], {
    startOn: "2026-05-28",
    endOn: "2026-07-27",
    accountId: "account-checking",
    category: "Dining",
    search: "coffee",
    includePending: true,
  });
  assert.equal(ledgerCalls.length, 1);
  assert.deepEqual(ledgerCalls[0], {
    search: "coffee",
    startOn: "2026-06-27",
    endOn: "2026-07-27",
    accountId: "account-checking",
    category: "Dining",
    status: "all",
    includePending: true,
    sort: "date",
    limit: 100,
    cursor: "ledger-page-1",
  });
  assert.equal(
    daysBetween(analysisCalls[0].startOn, ledgerCalls[0].startOn),
    daysBetween(ledgerCalls[0].startOn, ledgerCalls[0].endOn),
  );
  assert.equal(analysisCalls[0].endOn, ledgerCalls[0].endOn);

  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].merchant, "Paginated sentinel");
  assert.equal(result.transactions[0].splitVersion, 4);
  assert.equal(result.transactionPageInfo.has_more, true);
  assert.equal(
    result.categories.filter(
      (category) => category.label.toLocaleLowerCase() === "fees & interest",
    ).length,
    1,
  );
  assert.ok(
    result.categories.some(
      (category) => category.label === "Fees & Interest",
    ),
  );
  assert.equal(result.spendingDetails.total.amount_minor, 16_500);
  assert.equal(result.spendingDetails.previousTotal.amount_minor, 12_000);
  assert.equal(result.spendingDetails.change.amount_minor, 4_500);
  assert.equal(result.spendingDetails.trendDirection, "up");
  assert.equal(
    result.spendingDetails.trendLabel,
    "37.5% more than the prior period",
  );
  assert.equal(result.spendingDetails.transactionCount, 4);
  assert.equal(result.spendingDetails.averageTransaction.amount_minor, 4_125);
  assert.equal(
    result.spendingDetails.periodLabel,
    "Jun 27, 2026–Jul 26, 2026",
  );
  assert.equal(
    result.spendingDetails.previousPeriodLabel,
    "May 28, 2026–Jun 26, 2026",
  );
  assert.deepEqual(
    result.spendingDetails.categories.map((category) => ({
      label: category.label,
      amount: category.amount.amount_minor,
      count: category.count,
    })),
    [
      { label: "Groceries", amount: 10_000, count: 1 },
      { label: "Dining", amount: 6_500, count: 3 },
    ],
  );
  assert.equal(result.spendingDetails.seriesLabels.length, 30);
  assert.equal(result.spendingDetails.seriesLabels[0], "Jun 27");
  assert.equal(result.spendingDetails.seriesValues[0], 4_000);
  assert.equal(result.spendingDetails.seriesValues[4], 10_000);
  assert.equal(result.spendingDetails.seriesValues[5], 0);
  assert.equal(result.spendingDetails.seriesValues[6], 2_500);
  assert.equal(
    result.spendingDetails.seriesValues.reduce(
      (sum, amount) => sum + amount,
      0,
    ),
    16_500,
  );
  assert.equal(
    result.spendingDetails.categories.some(
      (category) => category.label === "Shopping",
    ),
    false,
  );
});

test("transactions page resolves every timeline and normalizes sort", async () => {
  const cases = [
    {
      query: { period: "month", sort: "cost" },
      name: "month",
      startOn: "2025-01-01",
      endOn: "2025-01-02",
      sort: "cost",
    },
    {
      query: { period: "30", sort: "merchant" },
      name: "30",
      startOn: "2024-12-03",
      endOn: "2025-01-02",
      sort: "merchant",
    },
    {
      query: { period: "90", sort: "category" },
      name: "90",
      startOn: "2024-10-04",
      endOn: "2025-01-02",
      sort: "category",
    },
    {
      query: { period: "365" },
      name: "365",
      startOn: "2024-01-03",
      endOn: "2025-01-02",
      sort: "date",
    },
    {
      query: { period: "this-year" },
      name: "this-year",
      startOn: "2025-01-01",
      endOn: "2025-01-02",
      sort: "date",
    },
    {
      query: { period: "last-year" },
      name: "last-year",
      startOn: "2024-01-01",
      endOn: "2025-01-01",
      sort: "date",
    },
    {
      query: { period: "nonsense", sort: "nonsense" },
      name: "month",
      startOn: "2025-01-01",
      endOn: "2025-01-02",
      sort: "date",
    },
  ];

  for (const expected of cases) {
    const ledgerCalls = [];
    const repository = {
      async getDataFreshness() {
        return FRESHNESS;
      },
      async listTransactions(_workspaceId, options) {
        ledgerCalls.push(options);
        return {
          transactions: [],
          pageInfo: { has_more: false, next_cursor: null },
        };
      },
      async getTransactionsForPeriod() {
        return [];
      },
      async listAccounts() {
        return [];
      },
      async listTransactionCategories() {
        return [];
      },
    };
    const service = createFinanceService({
      repository,
      now: () => new Date("2025-01-01T20:00:00.000Z"),
    });

    const result = await service.getPageData("transactions", {
      query: expected.query,
    });

    assert.equal(ledgerCalls.length, 1);
    assert.equal(ledgerCalls[0].startOn, expected.startOn);
    assert.equal(ledgerCalls[0].endOn, expected.endOn);
    assert.equal(ledgerCalls[0].sort, expected.sort);
    assert.equal(result.transactionPeriod, expected.name);
    assert.equal(result.transactionSort, expected.sort);
  }
});

test("custom transaction dates override named timelines", async () => {
  let ledgerOptions;
  const repository = {
    async getDataFreshness() {
      return FRESHNESS;
    },
    async listTransactions(_workspaceId, options) {
      ledgerOptions = options;
      return {
        transactions: [],
        pageInfo: { has_more: false, next_cursor: null },
      };
    },
    async getTransactionsForPeriod() {
      return [];
    },
    async listAccounts() {
      return [];
    },
    async listTransactionCategories() {
      return [];
    },
  };
  const service = createFinanceService({
    repository,
    now: () => new Date("2026-07-28T20:00:00.000Z"),
  });

  const result = await service.getPageData("transactions", {
    query: {
      period: "last-year",
      start: "2024-02-01",
      end: "2024-03-01",
    },
  });

  assert.equal(ledgerOptions.startOn, "2024-02-01");
  assert.equal(ledgerOptions.endOn, "2024-03-01");
  assert.equal(result.transactionPeriod, "custom");
});

test("transactions page presents provider categories and dates as human text", async () => {
  const restaurant = {
    ...transaction({
      id: "restaurant",
      postedOn: "2026-07-27",
      amountMinor: -2_916,
      category: "FOOD_AND_DRINK",
      merchant: "Deans",
      pending: true,
    }),
    posted_on: new Date("2026-07-27T00:00:00.000Z"),
    category_detailed: "FOOD_AND_DRINK_RESTAURANT",
  };
  const mergedRestaurant = {
    ...transaction({
      id: "merged-restaurant",
      postedOn: "2026-07-26",
      amountMinor: -4_200,
      category: "Food & Drink",
      merchant: "Current category wins",
    }),
    category_id: "category-food-and-drink",
    category_detailed: "FOOD_AND_DRINK_RESTAURANT",
  };
  const repository = {
    async getDataFreshness() {
      return FRESHNESS;
    },
    async listTransactions() {
      return {
        transactions: [restaurant, mergedRestaurant],
        pageInfo: { has_more: false, next_cursor: null },
      };
    },
    async getTransactionsForPeriod() {
      return [];
    },
    async listAccounts() {
      return [];
    },
    async listTransactionCategories() {
      return ["FOOD_AND_DRINK", "GENERAL_MERCHANDISE"];
    },
  };
  const service = createFinanceService({
    repository,
    now: () => new Date("2026-07-27T19:00:00.000Z"),
  });

  const result = await service.getPageData("transactions");

  assert.equal(result.transactions[0].category, "Dining");
  assert.equal(
    result.transactions[0].categoryValue,
    "FOOD_AND_DRINK",
  );
  assert.equal(
    result.transactions[0].accountId,
    "account-checking",
  );
  assert.equal(result.transactions[0].accountMask, "1234");
  assert.equal(result.transactions[0].institution, "Test Bank");
  assert.equal(
    result.transactions[0].detailedCategoryValue,
    "FOOD_AND_DRINK_RESTAURANT",
  );
  assert.equal(
    result.transactions.find(
      (transaction) => transaction.id === "merged-restaurant",
    ).category,
    "Food & Drink",
  );
  assert.equal(result.transactions[0].date, "Jul 27, 2026");
  assert.deepEqual(
    result.categories
      .filter((category) =>
        ["FOOD_AND_DRINK", "GENERAL_MERCHANDISE"].includes(
          category.value,
        ),
      ),
    [
      { value: "FOOD_AND_DRINK", label: "Food & Drink" },
      { value: "GENERAL_MERCHANDISE", label: "Shopping" },
    ],
  );
});

test("transactions prefer trustworthy source times and keep date-only precision honest", async () => {
  const precise = {
    ...transaction({
      id: "precise",
      postedOn: "2026-07-27",
      amountMinor: -2_916,
      category: "FOOD_AND_DRINK",
    }),
    authorized_on: "2026-07-27",
    authorized_at: "2026-07-27T20:34:00.000Z",
    posted_at: "2026-07-28T15:10:09.000Z",
  };
  const postedFallback = {
    ...transaction({
      id: "posted-fallback",
      postedOn: "2026-07-27",
      amountMinor: -1_000,
      category: "SHOPPING",
    }),
    authorized_on: "2026-07-26",
    authorized_at: "2026-07-26T00:00:00.000Z",
    posted_at: "2026-07-27T15:10:09.000Z",
  };
  const placeholderMidnight = {
    ...transaction({
      id: "placeholder-midnight",
      postedOn: "2026-07-27",
      amountMinor: -500,
      category: "UTILITIES",
    }),
    authorized_on: "2026-07-26",
    authorized_at: "2026-07-26T00:00:00.000Z",
    posted_at: "2026-07-27T00:00:00.000Z",
  };
  const repository = {
    async getDataFreshness() {
      return FRESHNESS;
    },
    async listTransactions() {
      return {
        transactions: [precise, postedFallback, placeholderMidnight],
        pageInfo: { has_more: false, next_cursor: null },
      };
    },
    async getTransactionsForPeriod() {
      return [];
    },
    async listAccounts() {
      return [];
    },
    async listTransactionCategories() {
      return [];
    },
  };
  const service = createFinanceService({
    repository,
    now: () => new Date("2026-07-27T21:00:00.000Z"),
  });

  const result = await service.getPageData("transactions");

  assert.deepEqual(
    result.transactions.map(({ id, dateIso, dateTime }) => ({
      id,
      dateIso,
      dateTime,
    })),
    [
      {
        id: "precise",
        dateIso: "2026-07-27",
        dateTime: "2026-07-27T20:34:00.000Z",
      },
      {
        id: "posted-fallback",
        dateIso: "2026-07-27",
        dateTime: "2026-07-27T15:10:09.000Z",
      },
      {
        id: "placeholder-midnight",
        dateIso: "2026-07-26",
        dateTime: null,
      },
    ],
  );

  const publicResult = await service.listTransactions();
  assert.deepEqual(
    publicResult.data.transactions.map(
      ({ id, authorized_on, posted_at }) => ({
        id,
        authorized_on,
        posted_at,
      }),
    ),
    [
      {
        id: "precise",
        authorized_on: "2026-07-27",
        posted_at: "2026-07-28T15:10:09.000Z",
      },
      {
        id: "posted-fallback",
        authorized_on: "2026-07-26",
        posted_at: "2026-07-27T15:10:09.000Z",
      },
      {
        id: "placeholder-midnight",
        authorized_on: "2026-07-26",
        posted_at: "2026-07-27T00:00:00.000Z",
      },
    ],
  );
});

test("category drill-down keeps split ledger, detail, and summary on the same amount", async () => {
  const parent = transaction({
    id: "split-parent",
    postedOn: "2026-07-20",
    amountMinor: -10_000,
    category: "Shopping",
    merchant: "Family market",
    splitVersion: 3,
  });
  parent.provider_location = {
    address: "123 Main St",
    city: "New York",
    region: "NY",
    postal_code: "10001",
    country: "US",
    lat: 40.7505,
    lon: -73.9934,
    store_number: "42",
  };
  const projected = {
    ...parent,
    amount_minor: -4_250,
    provider_amount_minor: -10_000,
    category_primary: "Dining",
    category_detailed: null,
    is_split_category_projection: true,
    split_category_line_count: 2,
  };
  const splits = [
    {
      id: "split-dining-1",
      transaction_id: parent.id,
      line_index: 0,
      category: "Dining",
      amount_minor: -2_500,
    },
    {
      id: "split-dining-2",
      transaction_id: parent.id,
      line_index: 1,
      category: "Dining",
      amount_minor: -1_750,
    },
    {
      id: "split-groceries",
      transaction_id: parent.id,
      line_index: 2,
      category: "Groceries",
      amount_minor: -5_750,
    },
  ];
  const repository = {
    async getDataFreshness() {
      return FRESHNESS;
    },
    async listTransactions(_workspaceId, options) {
      assert.equal(options.category, "Dining");
      assert.equal(options.search, "family");
      return {
        transactions: [projected],
        pageInfo: { has_more: false, next_cursor: null },
      };
    },
    async getTransactionsForPeriod(_workspaceId, options) {
      assert.equal(options.category, null);
      return [parent];
    },
    async listTransactionSplits() {
      return splits;
    },
    async listAccounts() {
      return [];
    },
    async listTransactionCategories() {
      return ["Dining", "Groceries"];
    },
    async getTransaction(_workspaceId, _transactionId, options) {
      assert.deepEqual(options, { includeProviderLocation: true });
      return parent;
    },
    async getTransactionRecurringContext() {
      return {
        account_active: true,
        has_stable_identity: false,
        pattern: null,
        linked_stream: null,
      };
    },
  };
  const service = createFinanceService({
    repository,
    now: () => new Date("2026-07-26T19:00:00.000Z"),
  });

  const result = await service.getPageData("transactions", {
    query: {
      category: "Dining",
      q: "family",
      transaction: parent.id,
    },
  });

  assert.equal(result.transactions.length, 1);
  assert.equal(result.transactions[0].id, parent.id);
  assert.equal(result.transactions[0].category, "Dining");
  assert.equal(result.transactions[0].amount.amount_minor, -4_250);
  assert.equal(
    result.transactions[0].providerAmount.amount_minor,
    -10_000,
  );
  assert.equal(result.transactions[0].isSplitCategoryProjection, true);
  assert.equal(result.transactions[0].splitCategoryLineCount, 2);
  assert.equal(Object.hasOwn(result.transactions[0], "location"), false);
  assert.equal(result.selectedTransaction.category, "Dining");
  assert.equal(
    result.selectedTransaction.amount.amount_minor,
    -4_250,
  );
  assert.equal(
    result.selectedTransaction.providerAmount.amount_minor,
    -10_000,
  );
  assert.deepEqual(result.selectedTransaction.location, {
    address: "123 Main St",
    city: "New York",
    region: "NY",
    postalCode: "10001",
    country: "US",
    latitude: 40.7505,
    longitude: -73.9934,
    storeNumber: "42",
    formattedAddress: "123 Main St, New York, NY 10001, US",
  });
  assert.equal(
    result.selectedTransaction.recurringPattern.eligible,
    false,
  );
  assert.match(
    result.selectedTransaction.recurringPattern.ineligibleReason,
    /stable merchant or statement description/,
  );
  assert.equal(result.spendingDetails.total.amount_minor, 4_250);
  assert.equal(result.spendingDetails.transactionCount, 1);
  assert.deepEqual(
    result.spendingDetails.categories.map((entry) => ({
      label: entry.label,
      amount: entry.amount.amount_minor,
      count: entry.count,
    })),
    [{ label: "Dining", amount: 4_250, count: 1 }],
  );
});
