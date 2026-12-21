import { expect, test } from "@playwright/test";

// Calls a JSON write endpoint from the page so it carries the session and
// CSRF token. Planning writes also need an idempotency key.
async function apiWrite(page, method, path, body) {
  return page.evaluate(
    async ({ method, path, body }) => {
      const csrfToken =
        document.querySelector('meta[name="csrf-token"]')?.content || "";
      const response = await fetch(path, {
        method,
        credentials: "same-origin",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        body: await response.json().catch(() => null),
      };
    },
    { method, path, body },
  );
}

function planWrite(page, method, path, body) {
  return apiWrite(page, method, path, {
    ...body,
    idempotency_key: `e2e-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  });
}

function categoryIdFromHref(href) {
  return new URL(href, "http://money.test").searchParams.get("category");
}

// The newest Whole Foods Market purchase, which the demo seed annotates.
async function wholeFoodsTransactionId(page) {
  await page.goto("/transactions?q=Whole%20Foods");
  const href = await page
    .locator(".transaction-row")
    .filter({ hasText: "Dinner supplies for the family visit" })
    .getAttribute("href");
  return new URL(href, page.url()).searchParams.get("transaction");
}

test("Safe to Spend explains its four-part calculation without overflowing", async ({
  page,
}) => {
  await page.goto("/plan");
  const card = page.getByRole("region", { name: "Safe to Spend" });

  await expect(card.locator("dt")).toHaveText([
    "Liquid cash",
    "Credit card balances",
    "Expected bills",
    "Goals",
  ]);
  const help = card.locator(".safe-to-spend-help summary");
  const explanation = card.locator(".safe-to-spend-help > p");
  await help.focus();
  await help.press("Enter");
  await expect(explanation).toBeVisible();
  await expect(explanation).toContainText(
    "Bill amounts and dates are estimates based on recurring history.",
  );
  await help.press("Enter");
  await expect(explanation).toBeHidden();

  for (const width of [1024, 480]) {
    await page.setViewportSize({ width, height: 900 });
    const geometry = await card.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return {
        left: bounds.left,
        right: bounds.right,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        viewport: document.documentElement.clientWidth,
      };
    });
    expect(geometry.left).toBeGreaterThanOrEqual(-1);
    expect(geometry.right).toBeLessThanOrEqual(geometry.viewport + 1);
    expect(geometry.scrollWidth).toBeLessThanOrEqual(
      geometry.clientWidth + 1,
    );
  }
});

test("Plan shows a paid obligation and keeps its next payment visible", async ({
  page,
}) => {
  await page.goto("/plan");
  const obligations = page.getByRole("region", {
    name: "Obligations",
  });

  await expect(obligations).toContainText(
    "Outside Spending, but reserved in Safe to Spend.",
  );
  await expect(
    obligations.getByRole("link", { name: "Wells Fargo Auto" }),
  ).toHaveAttribute("href", /^\/recurring\?item=recurring_[\w-]+$/);
  const paid = obligations.getByRole("link", { name: /Paid Jul 15, 2026/ });
  await expect(paid).toHaveAttribute(
    "href",
    /^\/transactions\?transaction=txn_[\w-]+$/,
  );
  await expect(obligations).toContainText("Next Aug 15, 2026");
  await expect(obligations).toContainText("$412.00");

  await page.setViewportSize({ width: 390, height: 844 });
  const width = await obligations.evaluate((element) => ({
    scroll: element.scrollWidth,
    client: element.clientWidth,
  }));
  expect(width.scroll).toBeLessThanOrEqual(width.client + 1);

  await paid.click();
  await expect(
    page
      .locator("dialog[open][data-detail-dialog]")
      .getByRole("heading", { name: "Wells Fargo Auto", level: 2 }),
  ).toBeVisible();
});

test("Plan keeps one Safe to Spend card and a fixed, editable budget", async ({
  page,
}) => {
  await page.goto("/plan");
  const budget = page.getByRole("region", { name: "Budget" });
  const diningId = categoryIdFromHref(
    await budget
      .getByRole("link", { name: "Dining", exact: true })
      .getAttribute("href"),
  );
  const travelId = categoryIdFromHref(
    await budget
      .getByRole("link", { name: "Travel", exact: true })
      .getAttribute("href"),
  );

  // The demo categories are flat; give Travel a child so the budget tree
  // has something to collapse. It is deleted again at the end.
  const created = await apiWrite(page, "POST", "/api/v1/categories", {
    name: "Airlines",
    classification: "flexible",
    parent_category_id: travelId,
  });
  expect(created.status).toBe(201);
  const airlines = created.body.category;

  try {
    const diningWriteKeys = [];
    const budgetBatches = [];
    page.on("request", (request) => {
      if (
        request.method() === "PUT" &&
        request.url().endsWith(`/api/v1/plan/budget/${diningId}`)
      ) {
        diningWriteKeys.push(
          request.postDataJSON().idempotency_key,
        );
      }
      if (
        request.method() === "POST" &&
        request.url().endsWith("/api/v1/plan/budget/batch")
      ) {
        budgetBatches.push(request.postDataJSON());
      }
    });
    await page.reload();

    const planSafeToSpend = page.getByRole("region", {
      name: "Safe to Spend",
    });
    const safeToSpendText = await planSafeToSpend.evaluate((element) =>
      element.innerText.replace(/\s+/g, " ").trim(),
    );
    await expect(planSafeToSpend.getByRole("link")).toHaveCount(0);

    await expect(budget).toContainText("90-day monthly income");
    await expect(budget).toContainText("Estimated leftover");
    await expect(budget).toContainText("Actual leftover");
    await expect(budget.getByRole("link", { name: "Airlines" })).toHaveCount(0);
    await expect(budget.getByRole("columnheader")).toHaveText([
      "Category",
      "Planned",
      "Actual",
      "Remaining",
      "Previous month actual",
    ]);
    await expect(budget.locator('input[type="month"]')).toHaveCount(0);
    await expect(budget.getByRole("row").nth(1)).toContainText("Total");
    await expect(
      budget.getByRole("link", { name: "Dining" }),
    ).toHaveAttribute("href", `/transactions?category=${diningId}`);
    await expect(
      budget.getByRole("row", { name: /^Groceries / }),
    ).toContainText("over");

    await budget.getByRole("link", { name: /Edit budget/ }).click();
    const diningInput = page.getByRole("textbox", {
      name: "Dining planned amount",
    });
    await diningInput.fill("451.00");
    await page
      .getByRole("row", { name: /^Dining / })
      .getByRole("button", { name: "Save" })
      .click();
    await page.waitForTimeout(450);
    await page.reload();
    await expect(diningInput).toHaveValue("451.00");

    await diningInput.fill("450.00");
    await page
      .getByRole("row", { name: /^Dining / })
      .getByRole("button", { name: "Save" })
      .click();
    await page.waitForTimeout(450);
    await page.reload();
    await expect(diningInput).toHaveValue("450.00");
    expect(diningWriteKeys).toHaveLength(2);
    expect(diningWriteKeys[0]).not.toBe(diningWriteKeys[1]);

    await page.getByText("Add budget categories").click();
    const addBudgetForm = page.locator("[data-budget-batch-form]");
    const selectedIds = [];
    const selectBudget = async (name, amount, tracking = "tracked") => {
      const row = addBudgetForm
        .locator("[data-budget-add-row]")
        .filter({ hasText: name });
      const toggle = row.getByRole("checkbox");
      selectedIds.push(await toggle.getAttribute("value"));
      await toggle.check();
      await row.locator("[data-budget-add-amount]").fill(amount);
      await row
        .locator("[data-budget-add-tracking]")
        .selectOption(tracking);
    };
    await selectBudget("Transportation", "300.00");
    await selectBudget("Entertainment", "500.00");
    await selectBudget("Airlines", "100.00", "informational");
    expect(selectedIds.at(-1)).toBe(airlines.id);
    await addBudgetForm
      .getByRole("button", { name: "Add 3 categories" })
      .click();
    expect(budgetBatches).toHaveLength(1);
    expect(
      budgetBatches[0].lines.map((line) => line.category_id).sort(),
    ).toEqual([...selectedIds].sort());
    expect(
      new Set(budgetBatches[0].lines.map((line) => line.expected_version)),
    ).toEqual(new Set([0]));
    await expect(
      page.getByRole("row", { name: /^Airlines / }),
    ).toContainText("Informational");
    await expect(
      page.getByRole("row", { name: /^Transportation / }),
    ).toBeVisible();
    const travelRow = page
      .getByRole("row")
      .filter({
        has: page.getByRole("link", { name: "Travel", exact: true }),
      });
    await expect(travelRow).toContainText("allocated");
    await travelRow
      .getByRole("button", { name: /Collapse Travel child budgets/ })
      .click();
    await expect(
      page.getByRole("row", { name: /^Airlines / }),
    ).not.toBeVisible();
    await travelRow
      .getByRole("button", { name: /Expand Travel child budgets/ })
      .click();
    await expect(
      page.getByRole("row", { name: /^Airlines / }),
    ).toBeVisible();

    await page
      .getByRole("row", { name: /^Airlines / })
      .getByRole("button", { name: "Remove" })
      .click();
    await page
      .getByRole("dialog", { name: "Remove this budget?" })
      .getByRole("button", { name: "Remove" })
      .click();
    await expect(page.getByRole("row", { name: /^Airlines / })).toHaveCount(0);

    await page.getByRole("link", { name: /Done/ }).click();
    await expect(
      page.getByRole("textbox", { name: "Dining planned amount" }),
    ).toHaveCount(0);

    await page.goto("/");
    const dashboardSafeToSpendText = await page
      .getByRole("region", { name: "Safe to Spend" })
      .evaluate((element) => element.innerText.replace(/\s+/g, " ").trim());
    expect(dashboardSafeToSpendText).toBe(safeToSpendText);
  } finally {
    await apiWrite(page, "DELETE", `/api/v1/categories/${airlines.id}`, {
      expected_version: airlines.version,
    });
  }
});

test("Plan reflows budget data without widening the mobile page", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/plan");

  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    viewport: document.documentElement.clientWidth,
    table: document.querySelector(".budget-table")?.scrollWidth ?? 0,
    tableViewport:
      document.querySelector(".budget-table")?.clientWidth ?? 0,
  }));
  expect(widths.page).toBeLessThanOrEqual(widths.viewport);
  expect(widths.table).toBeLessThanOrEqual(widths.tableViewport);

  const firstBudgetRow = page
    .locator(".budget-row--view[data-budget-category-id]")
    .first();
  await expect(firstBudgetRow.locator(".budget-cell-label")).toHaveText([
    "Planned",
    "Actual",
    "Remaining",
    "Previous month",
  ]);
  const firstToggle = page.locator(".budget-tree-toggle").first();
  if (await firstToggle.count()) {
    const toggleBox = await firstToggle.boundingBox();
    expect(toggleBox?.width).toBeGreaterThanOrEqual(44);
    expect(toggleBox?.height).toBeGreaterThanOrEqual(44);
  }

  await page.goto("/plan?edit_budget=1");
  const firstEditRow = page
    .locator(".budget-row--edit[data-budget-category-id]")
    .first();
  const editRowMetrics = await firstEditRow.evaluate((row) => {
    const table = row.closest(".budget-table");
    const actionCell = row.querySelector(".budget-row__actions");
    return {
      rowWidth: row.getBoundingClientRect().width,
      tableWidth: table?.getBoundingClientRect().width ?? 0,
      actionWidth: actionCell?.getBoundingClientRect().width ?? 0,
    };
  });
  expect(editRowMetrics.rowWidth).toBeLessThanOrEqual(
    editRowMetrics.tableWidth,
  );
  expect(editRowMetrics.actionWidth).toBeGreaterThan(0);

  const incomeDisclosure = page.locator(
    '[data-plan-disclosure="income-categories"]',
  );
  await expect(incomeDisclosure).not.toHaveAttribute("open", "");
  const summary = incomeDisclosure.locator("summary");
  await summary.focus();
  await summary.press("Enter");
  await expect(incomeDisclosure).toHaveAttribute("open", "");
  const firstIncomeRow = incomeDisclosure.locator(".income-category-row").first();
  const checkbox = firstIncomeRow.getByRole("checkbox");
  const metrics = await firstIncomeRow.evaluate((row) => {
    const input = row.querySelector('input[type="checkbox"]');
    const label = row.querySelector("span");
    const inputBox = input.getBoundingClientRect();
    const labelBox = label.getBoundingClientRect();
    return {
      width: inputBox.width,
      height: inputBox.height,
      adjacent: labelBox.left > inputBox.right,
    };
  });
  expect(metrics).toEqual({
    width: 18,
    height: 18,
    adjacent: true,
  });
  await expect(checkbox).toBeVisible();
  await incomeDisclosure
    .getByRole("button", { name: "Save income categories" })
    .click();
  await expect(incomeDisclosure).toHaveAttribute("open", "");
  await expect(incomeDisclosure.locator("[data-plan-status]")).toContainText(
    "Income categories saved",
  );
});

test("goal summaries use compact actions and modal editing", async ({
  page,
}) => {
  await page.goto("/plan");

  const goals = page.getByRole("region", { name: "Goals" });
  await expect(goals.locator(".goal-card form")).toHaveCount(0);
  await expect(goals.locator(".goal-card details")).toHaveCount(0);

  const actionButtons = goals.locator(
    '[data-goal-dialog-open="edit"], [data-goal-dialog-open="allocate"]',
  );
  expect(await actionButtons.count()).toBeGreaterThan(0);
  const actionButtonMetrics = await actionButtons.evaluateAll((buttons) =>
    buttons.map((button) => ({
      height: button.getBoundingClientRect().height,
      classes: [...button.classList],
    })),
  );
  expect(
    actionButtonMetrics.every(
      ({ height, classes }) =>
        Math.round(height) === 28 &&
        classes.includes("button") &&
        !classes.includes("button--full"),
    ),
  ).toBe(true);

  const createButton = goals.locator(
    '[data-goal-dialog-open="create"]',
  );
  await expect(createButton).toHaveText("New goal");
  await createButton.click();
  const createDialog = page.locator(
    '[data-goal-dialog="create"][open]',
  );
  await expect(createDialog).toBeVisible();
  await expect(createDialog.locator('input[name="name"]')).toBeFocused();
  await createDialog.getByRole("heading", { name: "New goal" }).click();
  await expect(createDialog).toBeVisible();
  await createDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(createDialog).not.toBeVisible();
  await expect(createButton).toBeFocused();

  await createButton.click();
  await expect(createDialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(createDialog).not.toBeVisible();
  await expect(createButton).toBeFocused();

  await createButton.click();
  await expect(createDialog).toBeVisible();
  await createDialog.dispatchEvent("click");
  await expect(createDialog).not.toBeVisible();

  const houseGoal = goals.locator(".goal-card", {
    hasText: "House down payment",
  });
  await expect(
    houseGoal.getByRole("button", {
      name: "Edit House down payment",
    }),
  ).toBeVisible();
  await expect(
    houseGoal.getByRole("button", {
      name: "Fund goal House down payment",
    }),
  ).toHaveText("Fund goal");
  await houseGoal.locator('[data-goal-dialog-open="edit"]').click();
  const editDialog = page.locator('[data-goal-dialog="edit"][open]');
  await expect(editDialog).toBeVisible();
  // Goal ids are generated when the demo is seeded; the seed allocates
  // twice after creating the goal, so the form carries version 3.
  const editGoalForm = editDialog
    .locator('form[data-endpoint^="/api/v1/plan/goals/"][data-method="PUT"]')
    .filter({ has: page.locator('input[name="name"]') });
  const goalEndpoint = await editGoalForm.getAttribute("data-endpoint");
  expect(goalEndpoint).toMatch(/^\/api\/v1\/plan\/goals\/goal_[\w-]+$/);
  await expect(editGoalForm.locator('input[name="name"]')).toHaveValue(
    "House down payment",
  );
  await expect(
    editGoalForm.locator(
      'input[data-money-minor="target_amount_minor"]',
    ),
  ).toHaveValue("100000.00");
  await expect(
    editGoalForm.locator('input[name="expected_version"]'),
  ).toHaveValue("3");
  await expect(
    editGoalForm.locator('select[name="purpose"]'),
  ).toHaveValue("home");
  await expect(
    editDialog.locator(`form[data-endpoint="${goalEndpoint}/schedule"]`),
  ).toHaveCount(1);
  const finishForm = editDialog.locator(
    `form[data-endpoint="${goalEndpoint}/finish"][data-method="POST"]`,
  );
  await expect(
    finishForm.getByRole("combobox", {
      name: "Outcome for House down payment",
    }),
  ).toHaveValue("completed");
  await expect(
    finishForm.getByRole("button", { name: "Finish goal" }),
  ).toBeVisible();
  await editDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(editDialog).not.toBeVisible();

  await houseGoal
    .locator('[data-goal-dialog-open="allocate"]')
    .click();
  const allocateDialog = page.locator(
    '[data-goal-dialog="allocate"][open]',
  );
  await expect(allocateDialog).toBeVisible();
  await expect(
    allocateDialog.locator('input[name="expected_version"]'),
  ).toHaveValue("3");
  const fundingSummary = allocateDialog.locator(
    ".plan-dialog__funding-summary",
  );
  await expect(fundingSummary).toHaveAttribute(
    "aria-label",
    "Current goal funding",
  );
  await expect(fundingSummary).toContainText("Cash");
  await expect(fundingSummary).toContainText("$5,000.00");
  await expect(fundingSummary).toContainText("Brokerage");
  await expect(fundingSummary).toContainText("$15,000.00");
  await expect(fundingSummary).toContainText("Still needed");
  await expect(fundingSummary).toContainText("$80,000.00");
  await expect(allocateDialog.locator("form")).toHaveAttribute(
    "data-endpoint",
    `${goalEndpoint}/allocations`,
  );
  await allocateDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(allocateDialog).not.toBeVisible();
});

test("finished goals keep over-plan history and learned patterns", async ({
  page,
}) => {
  // The seed finishes one vacation goal with nothing spent. A learned
  // pattern needs three finished goals of one purpose with spending, so
  // finish three trips that each spent 110% of plan on a seeded flight.
  await page.goto("/transactions?period=365&q=Delta%20Air%20Lines");
  const flights = await page
    .locator(".transaction-row")
    .evaluateAll((rows) =>
      rows.map((row) => new URL(row.href).searchParams.get("transaction")),
    );
  expect(flights).toHaveLength(3);
  const trips = ["Spring city break", "Fall foliage trip", "Winter ski trip"];
  for (const [index, name] of trips.entries()) {
    const created = await planWrite(page, "POST", "/api/v1/plan/goals", {
      name,
      target_amount_minor: 30_000,
      purpose: "vacation",
    });
    expect(created.status).toBe(201);
    const goal = created.body.changed.goal;
    const spent = await planWrite(
      page,
      "POST",
      `/api/v1/transactions/${flights[index]}/goal-spends`,
      {
        goal_id: goal.id,
        source: "cash",
        amount_minor: 33_000,
        expected_goal_version: goal.version,
        expected_transaction_version: 0,
      },
    );
    expect(spent.status).toBe(201);
    const finished = await planWrite(
      page,
      "POST",
      `/api/v1/plan/goals/${goal.id}/finish`,
      {
        outcome: "completed",
        expected_version: spent.body.changed.goals[0].version,
      },
    );
    expect(finished.status).toBe(200);
  }

  await page.goto("/plan");

  const finishedGoals = page.locator("details.finished-goals");
  await expect(finishedGoals).toHaveCount(1);
  await expect(finishedGoals).not.toHaveAttribute("open", "");
  await finishedGoals.locator(":scope > summary").click();
  await expect(finishedGoals).toHaveAttribute("open", "");

  const summer = finishedGoals.locator(".finished-goal-card", {
    hasText: "Summer vacation",
  });
  await expect(summer).toBeVisible();
  await expect(summer).toContainText("Vacation");
  await expect(summer).toContainText("Completed");
  await expect(
    summer.locator("dl > div", { hasText: "Planned" }),
  ).toContainText("$3,000.00");
  await expect(
    summer.locator("dl > div", { hasText: "Actual" }),
  ).toContainText("$0.00");
  await expect(
    summer.locator("dl > div", { hasText: "Unused" }),
  ).toContainText("$3,000.00");
  await expect(summer.locator("form, button, a")).toHaveCount(0);

  const trip = finishedGoals.locator(".finished-goal-card", {
    hasText: "Winter ski trip",
  });
  await expect(trip).toBeVisible();
  await expect(trip).toContainText("Vacation");
  await expect(trip).toContainText("Completed");
  await expect(trip).toContainText("Planned");
  await expect(trip).toContainText("$300.00");
  await expect(trip).toContainText("Actual");
  await expect(trip).toContainText("$330.00");
  await expect(
    trip.locator(".goal-plan-summary__usage--over"),
  ).toContainText("110%");
  await expect(
    trip.locator(".goal-plan-overage"),
  ).toContainText("$30.00");
  await expect(
    trip.locator("dl > div", { hasText: "Remaining" }),
  ).toContainText("$0.00");
  await expect(trip).not.toContainText("-$30.00");
  await expect(trip.locator("form, button, a")).toHaveCount(0);
  await expect(
    finishedGoals.getByText(
      "You tend to spend 10% more on vacation goals than planned.",
      { exact: true },
    ),
  ).toBeVisible();
});

test("goal dialogs do not widen the mobile page", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto("/plan");
  const firstGoal = page.locator(".goal-card").first();
  const compactGoalMetrics = await firstGoal.evaluate((card) => {
    const summaryItems = [
      ...card.querySelectorAll(".goal-plan-summary > div"),
    ];
    const compositionItems = [
      ...card.querySelectorAll(".goal-composition > div"),
    ];
    const targetDate = card.querySelector(".goal-target-date");
    return {
      summaryFirstRow:
        summaryItems.length >= 2 &&
        summaryItems[0].getBoundingClientRect().top ===
          summaryItems[1].getBoundingClientRect().top,
      compositionFirstRow:
        compositionItems.length >= 2 &&
        compositionItems[0].getBoundingClientRect().top ===
          compositionItems[1].getBoundingClientRect().top,
      targetDateWhiteSpace: targetDate
        ? getComputedStyle(targetDate).whiteSpace
        : null,
    };
  });
  expect(compactGoalMetrics.summaryFirstRow).toBe(true);
  expect(compactGoalMetrics.compositionFirstRow).toBe(true);
  expect(compactGoalMetrics.targetDateWhiteSpace).toBe("nowrap");

  await page
    .locator('.goal-card [data-goal-dialog-open="edit"]')
    .first()
    .click();
  await expect(
    page.locator('[data-goal-dialog="edit"][open]'),
  ).toBeVisible();

  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    viewport: document.documentElement.clientWidth,
    dialog: document.querySelector('[data-goal-dialog="edit"][open]')
      ?.scrollWidth,
    dialogViewport: document.querySelector(
      '[data-goal-dialog="edit"][open]',
    )?.clientWidth,
  }));
  expect(widths.page).toBe(widths.viewport);
  expect(widths.dialog).toBe(widths.dialogViewport);
});

test("a zero-earmark goal can overspend, undo, and finish", async ({
  page,
}) => {
  const goalName = "Unfunded weekend";
  // The newest Whole Foods purchase is $107.40 against a $100.00 goal.
  const wholeFoods = await wholeFoodsTransactionId(page);
  await page.goto("/plan");
  await page
    .locator('[data-goal-dialog-open="create"]')
    .click();
  const createDialog = page.locator(
    '[data-goal-dialog="create"][open]',
  );
  await createDialog.locator('input[name="name"]').fill(goalName);
  await createDialog
    .locator('select[name="purpose"]')
    .selectOption("vacation");
  await createDialog
    .locator('input[data-money-minor="target_amount_minor"]')
    .fill("100.00");
  const createdResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/v1/plan/goals") &&
      response.request().method() === "POST",
  );
  await createDialog
    .getByRole("button", { name: "Create goal" })
    .click();
  expect((await createdResponse).status()).toBe(201);
  await page.waitForTimeout(400);
  await expect(
    page.locator(".goal-card", { hasText: goalName }),
  ).toBeVisible();

  await page.goto(`/transactions?transaction=${wholeFoods}`);

  const editor = page.locator("details.transaction-goal-editor");
  await editor.getByText("Spend from goal", { exact: true }).click();
  await editor.locator('select[name="goal_id"]').selectOption({
    label: goalName,
  });
  const cashSource = editor.locator(
    'select[name="source"] option[value="cash"]',
  );
  const brokerageSource = editor.locator(
    'select[name="source"] option[value="brokerage"]',
  );
  await expect(cashSource).toHaveText(
    "Cash · $0.00 earmarked · overspend allowed",
  );
  await expect(brokerageSource).toHaveText(
    "Brokerage · $0.00 earmarked · overspend allowed",
  );
  await expect(cashSource).toBeEnabled();
  await expect(brokerageSource).toBeEnabled();
  const savedResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith(
        `/api/v1/transactions/${wholeFoods}/goal-spends`,
      ) && response.request().method() === "POST",
  );
  await editor
    .getByRole("button", { name: "Use goal" })
    .click();
  expect((await savedResponse).status()).toBe(201);
  await page.waitForTimeout(400);

  const savedEditor = page.locator(
    "details.transaction-goal-editor",
  );
  await savedEditor
    .getByText("Spend from goal", { exact: true })
    .click();
  await expect(savedEditor).toContainText("Cash · $107.40");
  const reversedResponse = page.waitForResponse(
    (response) =>
      response.url().includes(
        `/api/v1/transactions/${wholeFoods}/goal-spends/`,
      ) && response.request().method() === "DELETE",
  );
  await savedEditor.getByRole("button", { name: /^Undo / }).click();
  expect((await reversedResponse).status()).toBe(200);
  await page.waitForTimeout(400);
  const restoredEditor = page.locator(
    "details.transaction-goal-editor",
  );
  await restoredEditor
    .getByText("Spend from goal", { exact: true })
    .click();
  await expect(
    restoredEditor.getByRole("button", { name: "Use goal" }),
  ).toHaveCount(1);
  await restoredEditor.locator('select[name="goal_id"]').selectOption({
    label: goalName,
  });
  const resavedResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith(
        `/api/v1/transactions/${wholeFoods}/goal-spends`,
      ) && response.request().method() === "POST",
  );
  await restoredEditor
    .getByRole("button", { name: "Use goal" })
    .click();
  expect((await resavedResponse).status()).toBe(201);
  await page.waitForTimeout(400);

  await page.goto("/plan");
  const activeGoal = page.locator(".goal-card", {
    hasText: goalName,
  });
  await expect(
    activeGoal.locator(".goal-plan-summary__usage--over"),
  ).toContainText("107.4%");
  await expect(
    activeGoal.locator(".goal-plan-overage"),
  ).toContainText("$7.40");
  await expect(
    activeGoal.locator(".goal-plan-summary > div", {
      hasText: "Remaining",
    }),
  ).toContainText("$0.00");
  await expect(activeGoal).not.toContainText("-$7.40");
  await activeGoal
    .locator('[data-goal-dialog-open="edit"]')
    .click();
  const editDialog = page.locator('[data-goal-dialog="edit"][open]');
  const finishForm = editDialog.locator(
    'form[data-endpoint$="/finish"]',
  );
  await finishForm
    .locator('select[name="outcome"]')
    .selectOption("completed");
  const finishedResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith("/finish") &&
      response.request().method() === "POST",
  );
  await finishForm
    .getByRole("button", { name: "Finish goal" })
    .click();
  expect((await finishedResponse).status()).toBe(200);
  await page.waitForTimeout(400);
  await expect(
    page.locator(".goal-card", { hasText: goalName }),
  ).toHaveCount(0);
  const finishedGoals = page.locator("details.finished-goals");
  await finishedGoals.locator(":scope > summary").click();
  const finishedGoal = finishedGoals.locator(
    ".finished-goal-card",
    { hasText: goalName },
  );
  await expect(finishedGoal).toContainText("Completed");
  await expect(
    finishedGoal.locator(".goal-plan-summary__usage--over"),
  ).toContainText("107.4%");
  await expect(
    finishedGoal.locator(".goal-plan-overage"),
  ).toContainText("$7.40");
  await expect(
    finishedGoal.locator("dl > div", { hasText: "Remaining" }),
  ).toContainText("$0.00");
  await expect(finishedGoal).not.toContainText("-$7.40");

});
