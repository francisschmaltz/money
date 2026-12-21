import { normalizeMerchant, normalizeTransactionName } from "../providers/plaidNormalizer.js";
import { workspaceDate } from "../services/planningAnalytics.js";

// Demo data for the real app: plain rows inserted into a fresh, migrated
// database, after which the real recurring and insight jobs run over them.
// Everything is dated relative to `today` and drawn from a seeded random
// sequence, so a scenario always produces the same ledger for the same day.

const WORKSPACE = "shared";
const DAYS = 400;

const INSTITUTIONS = [
  ["seacomm", "Seacomm Federal Credit Union"],
  ["chase", "Chase"],
  ["vanguard", "Vanguard"],
  ["fidelity", "Fidelity"],
  ["amex", "American Express"],
];

// [key, institution, name, mask, type, subtype, balance (cash and debt), limit]
const ACCOUNTS = [
  ["checking", "seacomm", "Everyday checking", "4821", "depository", "checking", 845_329],
  ["savings", "seacomm", "High-yield savings", "1038", "depository", "savings", 3_642_451],
  ["loan", "seacomm", "Personal loan", "6418", "loan", "personal", 1_618_327],
  ["sapphire", "chase", "Sapphire Preferred", "9204", "credit", "credit card", 193_240, 700_000],
  ["brokerage", "vanguard", "Brokerage", "7714", "investment", "brokerage"],
  ["roth", "vanguard", "Roth IRA", "3009", "investment", "roth"],
  ["401k", "fidelity", "401(k)", "2881", "investment", "401k"],
  ["amex", "amex", "Blue Cash Preferred", "1184", "credit", "credit card", 88_223, 500_000],
];

// [account, ticker, name, type, quantity, price, cost basis]
const HOLDINGS = [
  ["brokerage", "VTI", "Vanguard Total Stock Market ETF", "etf", 148.2, 25_826, 3_050_400],
  ["brokerage", "VXUS", "Vanguard Total International Stock ETF", "etf", 384.1, 6_394, 1_943_400],
  ["brokerage", "VMFXX", "Vanguard Federal Money Market Fund", "cash", 596.89, 100, 59_689],
  ["roth", "BND", "Vanguard Total Bond Market ETF", "etf", 120.5, 7_377, 820_000],
  ["roth", "AAPL", "Apple Inc.", "equity", 70.4, 21_164, 1_120_000],
  ["401k", "FFFHX", "Fidelity Freedom 2050 Fund", "mutual fund", 1_874.3, 1_777, 2_510_000],
];

// Monthly bills: [day, account, merchant, raw name, category, amount, role]
const BILLS = [
  [1, "checking", "Parkside Residences", "PARKSIDE RESIDENCES RENT", "Housing", -245_000, "obligation"],
  [1, "checking", "Fidelis Care", "FIDELIS CARE PREMIUM", "Insurance", -31_000],
  [5, "checking", "GEICO", "GEICO AUTO INS", "Insurance", -14_230],
  [12, "checking", "Verizon Fios", "VERIZON FIOS BILL PAY", "Utilities", -8_999],
  [15, "checking", "Wells Fargo Auto", "WELLS FARGO AUTO LOAN", "Loan Payments", -41_200, "obligation"],
  [20, "checking", "Seacomm Loan", "SEACOMM LOAN PMT 6418", "Loan Payments", -38_500, "obligation"],
  [3, "sapphire", "Google Workspace", "GOOGLE *WORKSPACE", "Subscriptions", -1_440],
  [6, "sapphire", "Squarespace", "SQSP* INV SQUARESPACE", "Subscriptions", -2_300],
  [8, "sapphire", "Adobe", "ADOBE *CREATIVE CLOUD", "Subscriptions", -6_499],
  [9, "sapphire", "Spotify", "SPOTIFY P1A2B3C4", "Subscriptions", -1_199],
  [21, "amex", "Spotify", "SPOTIFY USA", "Subscriptions", -1_199],
  [18, "sapphire", "iCloud", "APPLE.COM/BILL ICLOUD", "Subscriptions", -299],
  [24, "sapphire", "Apple Services", "AAPL SRV 0042", "Subscriptions", -2_803],
  [10, "amex", "Disney+", "DISNEYPLUS", "Subscriptions", -1_599],
];

// Bills whose price changed recently: [merchant, earlier amount, days ago].
const PRICE_CHANGES = new Map([["Adobe", [-5_499, 35]]]);

// Everyday spending: [visits a week, account, category, low, high, merchants]
const SPENDING = [
  [2, "amex", "Groceries", 4_200, 16_500, ["Whole Foods Market", "Trader Joe's", "Fairway Market"]],
  [3, "sapphire", "Dining", 480, 1_350, ["Blue Bottle Coffee", "Joe Coffee"]],
  [1.6, "sapphire", "Dining", 1_400, 6_800, ["Sweetgreen", "Joe's Pizza", "Xi'an Famous Foods", "Carbone"]],
  [4, "sapphire", "Transportation", 290, 290, ["MTA OMNY"]],
  [0.6, "sapphire", "Transportation", 1_600, 4_800, ["Uber"]],
  [0.7, "amex", "Transportation", 4_200, 6_900, ["Shell"]],
  [1, "sapphire", "Shopping", 1_500, 14_000, ["Amazon", "Target", "Uniqlo"]],
  [0.3, "amex", "Medical", 800, 4_500, ["CVS Pharmacy"]],
  [0.25, "sapphire", "Entertainment", 1_800, 6_400, ["AMC Theatres", "Brooklyn Bowl"]],
];

const CATEGORIES = [
  ["Housing", "fixed"],
  ["Utilities", "fixed"],
  ["Insurance", "fixed"],
  ["Loan Payments", "fixed"],
  ["Subscriptions", "fixed"],
  ["Groceries", "flexible"],
  ["Dining", "flexible"],
  ["Transportation", "flexible"],
  ["Shopping", "flexible"],
  ["Travel", "flexible"],
  ["Medical", "flexible"],
  ["Entertainment", "flexible"],
  ["Fees & Interest", "flexible"],
  ["Income", "flexible"],
];

const BUDGETS = [
  ["Housing", 245_000],
  ["Groceries", 75_000],
  ["Dining", 45_000],
  ["Shopping", 40_000],
  ["Travel", 50_000],
  ["Utilities", 40_000],
  ["Fees & Interest", 5_000],
];

const STRESS_MERCHANTS = [
  "The Unreasonably Long Neighborhood Grocery Cooperative and Community Market",
  "Metropolitan Transportation Authority",
  "North Star Family Dental and Orthodontic Specialists",
  "Cloud Infrastructure Services International",
  "Juniper Street Coffee Roasters",
  "Lakeside Veterinary Hospital",
];

const STRESS_CATEGORIES = [
  "Groceries",
  "Transportation",
  "Medical / Dental",
  "Server Stuff / Infrastructure",
  "Food & Drink / Coffee",
  "Pets",
];

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function addDays(date, days) {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function dayOfMonth(date) {
  return Number(date.slice(8, 10));
}

function isLastDayOfMonth(date) {
  return addDays(date, 1).endsWith("-01");
}

// Cards: autopay day, today's balance owed, and a store for settling up.
const CARDS = new Map([
  ["sapphire", { payDay: 22, balance: 193_240, store: "Best Buy" }],
  ["amex", { payDay: 27, balance: 88_223, store: "Costco" }],
]);

function payCard(add, date, account, amount) {
  const issuer = account === "sapphire" ? "Chase" : "American Express";
  add(date, "checking", `${issuer} payment`, `${issuer.toUpperCase()} AUTOPAY`, "Transfers", -amount);
  add(date, account, "Payment thank you", "AUTOMATIC PAYMENT - THANK YOU", "Transfers", amount);
}

function accountId(key) {
  return `account_demo_${key}`;
}

function ledger(today, scenario) {
  const next = random(20_260_726);
  // The last two days of purchases are still pending, as at a real bank.
  const pending = (row) =>
    row.date >= addDays(today, -1) && row.amount < 0 && row.role === "spending";
  const rows = [];
  const cardSpend = new Map();
  const add = (date, account, merchant, name, category, amount, role = null) => {
    if (CARDS.has(account) && amount < 0) {
      const key = `${account}:${date.slice(0, 7)}`;
      cardSpend.set(key, (cardSpend.get(key) ?? 0) - amount);
    }
    rows.push({
      id: `txn_demo_${String(rows.length + 1).padStart(5, "0")}`,
      account,
      date,
      merchant,
      name,
      category,
      amount,
      role: role ?? (category === "Transfers" ? "transfer" : "spending"),
    });
  };

  for (let offset = DAYS; offset >= 0; offset -= 1) {
    const date = addDays(today, -offset);
    const day = dayOfMonth(date);
    const lastDay = isLastDayOfMonth(date);
    for (const [billDay, account, merchant, name, category, amount, role] of BILLS) {
      if (day !== billDay) continue;
      const [earlier, since] = PRICE_CHANGES.get(merchant) ?? [amount, 0];
      add(date, account, merchant, name, category, offset > since ? earlier : amount, role);
    }
    if (day === 25) {
      add(date, "checking", "Con Edison", "CON ED OF NY", "Utilities", -Math.round(15_000 + next() * 6_000));
    }
    if (day === 15 || lastDay) {
      add(date, "checking", "Acme Payroll", "ACME CORP PAYROLL", "Income", 465_000);
    }
    if (day === 16) {
      add(date, "checking", "Transfer to savings", "TRANSFER TO SAVINGS 1038", "Transfers", -240_000);
      add(date, "savings", "Transfer from checking", "TRANSFER FROM CHECKING 4821", "Transfers", 240_000);
    }
    if (lastDay) {
      add(date, "savings", "Interest", "INTEREST PAYMENT", "Income", Math.round(12_000 + next() * 2_000));
    }
    // Autopay clears last month's purchases.
    for (const [account, { payDay }] of CARDS) {
      if (day !== payDay) continue;
      const previous = addDays(`${date.slice(0, 8)}01`, -1).slice(0, 7);
      const owed = cardSpend.get(`${account}:${previous}`) ?? 0;
      if (owed > 0) payCard(add, date, account, owed);
    }
    for (const [perWeek, account, category, low, high, merchants] of SPENDING) {
      if (next() >= perWeek / 7) continue;
      const merchant = merchants[Math.floor(next() * merchants.length)];
      const amount = Math.round(low + next() * (high - low));
      add(date, account, merchant, merchant.toUpperCase(), category, -amount);
    }
  }

  // Three trips across the year.
  for (const tripOffset of [300, 120, 24]) {
    const flight = addDays(today, -tripOffset);
    add(flight, "sapphire", "Delta Air Lines", "DELTA AIR LINES", "Travel", -Math.round(38_000 + next() * 24_000));
    add(addDays(flight, 20), "sapphire", "Marriott", "MARRIOTT HOTELS", "Travel", -Math.round(52_000 + next() * 30_000));
  }
  add(addDays(today, -40), "sapphire", "Interest charge", "PURCHASE INTEREST CHARGE", "Fees & Interest", -1_160);

  // Land each card on its stated balance with one recent purchase or extra
  // payment, so its history replays the ledger without going negative.
  for (const [account, { balance, store }] of CARDS) {
    const owed = -rows
      .filter((row) => row.account === account && !pending(row))
      .reduce((sum, row) => sum + row.amount, 0);
    const date = addDays(today, -6);
    if (balance > owed) add(date, account, store, store.toUpperCase(), "Shopping", owed - balance);
    if (balance < owed) payCard(add, date, account, owed - balance);
  }

  // Cash settles the same way: the ledger is dated from today, so on some days
  // a cash account's replayed history would dip below zero. One recent
  // transfer to the brokerage lifts that history without changing today's
  // balance; brokerage history follows the market, not the ledger.
  for (const [key, , , mask, , , balance] of ACCOUNTS.filter(([, , , , type]) => type === "depository")) {
    let running = balance;
    let lowest = balance;
    for (const row of rows
      .filter((entry) => entry.account === key && !pending(entry))
      .sort((left, right) => right.date.localeCompare(left.date))) {
      running -= row.amount;
      lowest = Math.min(lowest, running);
    }
    if (lowest < 0) {
      const amount = Math.ceil(-lowest / 100_000) * 100_000;
      add(addDays(today, -6), key, "Transfer to brokerage", `VANGUARD TRANSFER ${mask}`, "Transfers", -amount);
    }
  }

  if (scenario === "ux-stress") {
    for (let index = 0; index < 280; index += 1) {
      const merchant = STRESS_MERCHANTS[index % STRESS_MERCHANTS.length];
      const amount = index === 7 ? -123_456_789 : index % 31 === 0 ? 1_250_000 : -(1_099 + ((index * 7_919) % 240_000));
      add(
        addDays(today, -Math.round((index * 389) / 279)),
        "stress",
        merchant,
        `${merchant.toUpperCase()} ${index + 1}`,
        index % 31 === 0 ? "Income" : STRESS_CATEGORIES[index % STRESS_CATEGORIES.length],
        amount,
      );
    }
  }

  return rows.map((row) => ({ ...row, pending: pending(row) }));
}

async function insertRows(client, table, columns, rows) {
  if (!rows.length) return;
  const definition = columns.map(([name, type]) => `${name} ${type}`).join(", ");
  const names = columns.map(([name]) => name).join(", ");
  await client.query(
    `INSERT INTO ${table} (${names}) SELECT ${names} FROM jsonb_to_recordset($1::jsonb) AS r(${definition})`,
    [JSON.stringify(rows)],
  );
}

/**
 * Fills a freshly migrated database with a demo household, then builds the
 * search index and runs the same recurring and insight jobs the worker runs
 * after a sync, using the app's real services over that database.
 */
export async function seedDemo(pool, {
  scenario = "default",
  now = new Date(),
  repository,
  recurringService,
  insightService,
  planningService,
}) {
  const today = workspaceDate(now, "America/Los_Angeles");
  const syncedAt = new Date(now.getTime() - 3 * 60_000).toISOString();
  const rows = ledger(today, scenario);
  const accounts = ACCOUNTS.map(([key, institution, name, mask, type, subtype, balance = null, limit = null]) => ({
    key, institution, name, mask, type, subtype, balance, limit,
  }));
  if (scenario === "ux-stress") {
    accounts.push({
      key: "stress",
      institution: "stress",
      name: "Joint household expenses and reimbursements checking",
      mask: "0007",
      type: "depository",
      subtype: "checking",
      balance: 12_345_678,
    });
  }
  const institutions = [
    ...INSTITUTIONS,
    ...(scenario === "ux-stress" ? [["stress", "The Extremely Long Named Community Financial Cooperative"]] : []),
  ];
  const holdingValue = (quantity, price) => Math.round(quantity * price);
  for (const account of accounts.filter((entry) => entry.type === "investment")) {
    account.balance = HOLDINGS
      .filter(([key]) => key === account.key)
      .reduce((sum, [, , , , quantity, price]) => sum + holdingValue(quantity, price), 0);
  }

  await pool.query(
    `
      INSERT INTO users (id, email, display_name, is_admin, last_login_at)
      VALUES ('demo-user', 'demo@example.com', 'Demo User', true, $1),
             ('demo-partner', 'partner@example.com', 'Alex Demo', false, $1)
    `,
    [syncedAt],
  );
  await pool.query(
    `
      INSERT INTO workspace_members (workspace_id, user_id)
      VALUES ($1, 'demo-user'), ($1, 'demo-partner')
    `,
    [WORKSPACE],
  );
  await pool.query(
    `DELETE FROM spending_categories WHERE workspace_id = $1 AND NOT is_system`,
    [WORKSPACE],
  );
  const categoryNames = [
    ...CATEGORIES,
    ...(scenario === "ux-stress" ? STRESS_CATEGORIES.slice(2).map((name) => [name, "flexible"]) : []),
  ];
  await pool.query(
    `
      WITH created AS (
        INSERT INTO spending_categories (id, workspace_id, name, normalized_name, classification)
        SELECT id, $1, name, normalize_spending_category_name(name), classification
        FROM jsonb_to_recordset($2::jsonb) AS r(id text, name text, classification text)
        RETURNING id, name, normalized_name
      )
      INSERT INTO spending_category_aliases (workspace_id, normalized_alias, alias, category_id)
      SELECT $1, normalized_name, name, id FROM created
    `,
    [WORKSPACE, JSON.stringify(categoryNames.map(([name, classification], index) => ({
      id: `category_demo_${index + 1}`, name, classification,
    })))],
  );

  await insertRows(pool, "finance_connections", [
    ["id", "text"], ["workspace_id", "text"], ["provider", "text"], ["ingestion_method", "text"],
    ["freshness_mode", "text"], ["institution_name", "text"], ["status", "text"], ["last_synced_at", "timestamptz"],
  ], institutions.map(([key, name]) => ({
    id: `connection_demo_${key}`, workspace_id: WORKSPACE, provider: "plaid", ingestion_method: "plaid",
    freshness_mode: "automatic", institution_name: name, status: "active", last_synced_at: syncedAt,
  })));
  await insertRows(pool, "plaid_connection_details", [
    ["connection_id", "text"], ["provider_item_id", "text"], ["institution_id", "text"],
  ], institutions.map(([key]) => ({
    connection_id: `connection_demo_${key}`, provider_item_id: `demo-item-${key}`, institution_id: `ins_demo_${key}`,
  })));
  await insertRows(pool, "accounts", [
    ["id", "text"], ["workspace_id", "text"], ["connection_id", "text"], ["provider_account_id", "text"],
    ["institution_name", "text"], ["name", "text"], ["mask", "text"], ["type", "text"], ["subtype", "text"],
    ["current_balance_minor", "bigint"], ["available_balance_minor", "bigint"], ["credit_limit_minor", "bigint"],
    ["is_liability", "boolean"], ["last_synced_at", "timestamptz"],
  ], accounts.map((account) => ({
    id: accountId(account.key),
    workspace_id: WORKSPACE,
    connection_id: `connection_demo_${account.institution}`,
    provider_account_id: `demo-${account.key}`,
    institution_name: institutions.find(([key]) => key === account.institution)[1],
    name: account.name,
    mask: account.mask,
    type: account.type,
    subtype: account.subtype,
    current_balance_minor: account.balance,
    available_balance_minor: account.limit
      ? account.limit - account.balance
      : account.key === "checking" ? account.balance - 30_000 : account.type === "depository" ? account.balance : null,
    credit_limit_minor: account.limit,
    is_liability: account.type === "credit" || account.type === "loan",
    last_synced_at: syncedAt,
  })));
  await insertRows(pool, "transactions", [
    ["id", "text"], ["workspace_id", "text"], ["account_id", "text"], ["provider_transaction_id", "text"],
    ["merchant_name", "text"], ["normalized_merchant", "text"], ["name", "text"], ["normalized_name", "text"],
    ["category_primary", "text"], ["amount_minor", "bigint"], ["posted_on", "date"], ["authorized_on", "date"],
    ["pending", "boolean"], ["excluded_from_spending", "boolean"], ["cash_flow_role", "text"], ["payment_channel", "text"],
  ], rows.map((row) => ({
    id: row.id,
    workspace_id: WORKSPACE,
    account_id: accountId(row.account),
    provider_transaction_id: `demo-${row.id}`,
    merchant_name: row.merchant,
    normalized_merchant: normalizeMerchant(row.merchant),
    name: row.name,
    normalized_name: normalizeTransactionName(row.name),
    category_primary: row.category,
    amount_minor: row.amount,
    posted_on: row.date,
    authorized_on: row.date,
    pending: row.pending,
    excluded_from_spending: row.role !== "spending",
    cash_flow_role: row.role,
    payment_channel: row.category === "Transfers" ? "other" : "in store",
  })));

  await insertRows(pool, "securities", [
    ["id", "text"], ["workspace_id", "text"], ["provider_security_id", "text"], ["name", "text"],
    ["ticker_symbol", "text"], ["security_type", "text"], ["close_price_minor", "bigint"], ["close_price_as_of", "date"],
  ], HOLDINGS.map(([, ticker, name, type, , price]) => ({
    id: `security_demo_${ticker.toLowerCase()}`, workspace_id: WORKSPACE, provider_security_id: `demo-${ticker}`,
    name, ticker_symbol: ticker, security_type: type, close_price_minor: price, close_price_as_of: today,
  })));
  await insertRows(pool, "holdings", [
    ["id", "text"], ["workspace_id", "text"], ["account_id", "text"], ["security_id", "text"], ["quantity", "numeric"],
    ["institution_value_minor", "bigint"], ["institution_price_minor", "bigint"], ["cost_basis_minor", "bigint"], ["as_of", "timestamptz"],
  ], HOLDINGS.map(([account, ticker, , , quantity, price, costBasis]) => ({
    id: `holding_demo_${ticker.toLowerCase()}`, workspace_id: WORKSPACE, account_id: accountId(account),
    security_id: `security_demo_${ticker.toLowerCase()}`, quantity, institution_value_minor: holdingValue(quantity, price),
    institution_price_minor: price, cost_basis_minor: costBasis, as_of: syncedAt,
  })));
  await insertRows(pool, "liabilities", [
    ["id", "text"], ["workspace_id", "text"], ["account_id", "text"], ["liability_type", "text"],
    ["minimum_payment_minor", "bigint"], ["next_payment_due_on", "date"], ["apr_basis_points", "integer"],
    ["principal_minor", "bigint"], ["as_of", "timestamptz"],
  ], [
    ["sapphire", "credit", 4_000, 22, 2_149, null],
    ["amex", "credit", 3_500, 27, 2_399, null],
    ["loan", "student", 38_500, 20, 899, 1_618_327],
  ].map(([account, type, minimum, dueDay, apr, principal]) => {
    const thisMonth = `${today.slice(0, 8)}${String(dueDay).padStart(2, "0")}`;
    return {
      id: `liability_demo_${account}`, workspace_id: WORKSPACE, account_id: accountId(account), liability_type: type,
      minimum_payment_minor: minimum, apr_basis_points: apr, principal_minor: principal, as_of: syncedAt,
      next_payment_due_on: thisMonth >= today ? thisMonth : addDays(thisMonth, 30),
    };
  }));

  // Daily history: cash and card balances replay the ledger backwards;
  // investments drift upward through overlapping swings (1.0 today); the
  // loan amortizes.
  await pool.query(`
    CREATE FUNCTION pg_temp.market_factor(days integer, phase integer)
    RETURNS double precision LANGUAGE sql IMMUTABLE AS $$
      SELECT exp(-0.00024 * days)
        * (1 + 0.006 * sin(days * 1.7 + phase) + 0.015 * sin(days / 6.3 + phase)
             + 0.03 * sin(days / 29.0 + phase))
        / (1 + 0.006 * sin(phase) + 0.015 * sin(phase) + 0.03 * sin(phase))
    $$
  `);
  const history = {
    start: addDays(today, -DAYS),
    today,
  };
  await pool.query(
    `
      INSERT INTO daily_account_snapshots (
        workspace_id, account_id, snapshot_on, current_balance_minor,
        available_balance_minor, credit_limit_minor
      )
      SELECT a.workspace_id, a.id, day::date, balance.value,
        CASE WHEN a.credit_limit_minor IS NOT NULL THEN a.credit_limit_minor - balance.value END,
        a.credit_limit_minor
      FROM accounts a
      CROSS JOIN generate_series($1::date, $2::date, interval '1 day') day
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN a.type IN ('depository', 'credit') THEN a.current_balance_minor
            + CASE WHEN a.is_liability THEN 1 ELSE -1 END * COALESCE((
              SELECT sum(t.amount_minor) FROM transactions t
              WHERE t.account_id = a.id AND t.posted_on > day::date AND NOT t.pending
            ), 0)
          WHEN a.type = 'loan' THEN a.current_balance_minor + ($2::date - day::date) * 1_100
          ELSE round(a.current_balance_minor * pg_temp.market_factor($2::date - day::date, length(a.id)))::bigint
        END AS value
      ) balance
    `,
    [history.start, history.today],
  );
  await pool.query(
    `
      INSERT INTO daily_holding_snapshots (
        workspace_id, account_id, security_id, snapshot_on, value_minor,
        quantity, institution_price_minor
      )
      SELECT h.workspace_id, h.account_id, h.security_id, day::date, value.minor,
        h.quantity, round(value.minor / NULLIF(h.quantity, 0))::bigint
      FROM holdings h
      CROSS JOIN generate_series($1::date, $2::date, interval '1 day') day
      CROSS JOIN LATERAL (
        SELECT round(h.institution_value_minor * pg_temp.market_factor($2::date - day::date, length(h.security_id)))::bigint AS minor
      ) value
    `,
    [history.start, history.today],
  );

  await pool.query(
    `
      INSERT INTO transaction_cleanup_rules (
        id, workspace_id, match_field, match_value, normalized_match_value,
        display_name, category_primary, enabled, created_by, match_mode
      )
      VALUES ('cleanup_rule_demo_apple', $1, 'normalized_name', 'AAPL SRV',
        'aapl srv', 'Apple Services', 'Subscriptions', true, 'demo-user', 'contains')
    `,
    [WORKSPACE],
  );
  await pool.query(
    `
      INSERT INTO manual_assets (id, workspace_id, name, asset_type, description)
      VALUES ('asset_demo_vehicle', $1, '2024 vehicle', 'vehicle', 'Current private-party estimate')
    `,
    [WORKSPACE],
  );
  await insertRows(pool, "manual_asset_valuations", [
    ["asset_id", "text"], ["valued_on", "date"], ["value_minor", "bigint"],
  ], [180, 90, 0].map((offset, index) => ({
    asset_id: "asset_demo_vehicle", valued_on: addDays(today, -offset), value_minor: 3_720_000 - index * 124_270,
  })));
  await insertRows(pool, "credit_score_sources", [
    ["id", "text"], ["workspace_id", "text"], ["user_id", "text"], ["label", "text"], ["bureau", "text"], ["scoring_model", "text"],
  ], [
    ["amex", "demo-user", "American Express", "Experian", "FICO Score 8"],
    ["karma", "demo-user", "Credit Karma–TransUnion", "TransUnion", "VantageScore 3.0"],
    ["partner", "demo-partner", "Experian", "Experian", "FICO Score 8"],
  ].map(([key, user, label, bureau, model]) => ({
    id: `score_source_demo_${key}`, workspace_id: WORKSPACE, user_id: user, label, bureau, scoring_model: model,
  })));
  await insertRows(pool, "credit_score_observations", [
    ["id", "text"], ["source_id", "text"], ["observed_on", "date"], ["score", "smallint"],
  ], [
    ["amex", 250, 732], ["amex", 6, 746], ["karma", 8, 738], ["partner", 16, 765],
  ].map(([key, offset, score], index) => ({
    id: `score_demo_${index + 1}`, source_id: `score_source_demo_${key}`, observed_on: addDays(today, -offset), score,
  })));

  const groceries = rows.findLast((row) => row.merchant === "Whole Foods Market");
  if (groceries) {
    await pool.query(
      `
        INSERT INTO transaction_metadata (
          workspace_id, transaction_id, note, note_version, note_updated_by,
          note_updated_at, created_by
        )
        VALUES ($1, $2, 'Dinner supplies for the family visit', 1, 'demo-user', $3, 'demo-user')
      `,
      [WORKSPACE, groceries.id, syncedAt],
    );
  }

  const member = { type: "member", id: "demo-user" };
  await planningService.setCategoryBudgets({
    lines: BUDGETS.map(([category, amount_minor]) => ({ category, amount_minor, expected_version: 0 })),
  }, member);
  // Payroll and interest count as income, so the budget shows a real leftover.
  const incomeCategory = `category_demo_${CATEGORIES.findIndex(([name]) => name === "Income") + 1}`;
  await planningService.setBudgetIncomeCategories({ income_category_ids: [incomeCategory], expected_version: 0 }, member);
  const goals = [
    ["House down payment", 10_000_000, addDays(today, 1_040), "home", [["cash", 500_000], ["brokerage", 1_500_000]],
      { source: "brokerage", cadence: "monthly", amount_minor: 100_000, monthly_day: 15 }],
    ["Car modifications", 1_200_000, addDays(today, 370), "vehicle", [["cash", 250_000]],
      { source: "cash", cadence: "biweekly_friday", amount_minor: 20_000, anchor_on: nextFriday(today) }],
    ["Summer vacation", 300_000, addDays(today, -10), "vacation", [["cash", 300_000]], null, true],
  ];
  const goalNamed = async (name) => {
    const listed = await planningService.listFinanceGoals({ include_archived: true });
    return (listed.data?.goals ?? listed.goals ?? []).find((goal) => goal.name === name);
  };
  for (const [name, target, targetOn, purpose, allocations, schedule, finished] of goals) {
    await planningService.createFinanceGoal({
      name, target_amount_minor: target, target_on: targetOn, purpose,
    }, member);
    const { id: goalId } = await goalNamed(name);
    for (const [source, amount_minor] of allocations) {
      const { version } = await goalNamed(name);
      await planningService.allocateFinanceGoal({
        goal_id: goalId, source, amount_minor, expected_version: version,
      }, member);
    }
    if (schedule) {
      await planningService.setGoalFundingSchedule({ goal_id: goalId, ...schedule }, member);
    }
    if (finished) {
      const { version } = await goalNamed(name);
      await planningService.finishFinanceGoal({
        goal_id: goalId, expected_version: version, outcome: "completed",
      }, member);
    }
  }

  await repository.rebuildSearchDocuments(WORKSPACE);
  await recurringService.detectAndStore({ workspaceId: WORKSPACE });
  await insightService.generateAll({ workspaceId: WORKSPACE });
  return { today, transactions: rows.length };
}

function nextFriday(date) {
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  return addDays(date, ((5 - weekday + 7) % 7) || 7);
}
