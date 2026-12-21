import { expect, test } from "@playwright/test";

// Titles the real insight engine produces for the seeded demo household at
// DEMO_NOW. Finding, transaction, and recurring ids are read from the page.
const TRANSACTION_INSIGHT = "Review the Xi'an Famous Foods charge";
const HOLDING_INSIGHT = "Review VTI concentration";
const RECURRING_INSIGHT = "Decide whether Apple Services is worth it";
const DUPLICATE_INSIGHT = "Check whether you need both Spotify subscriptions";
const HABIT_INSIGHT = "Spend less on Groceries";

function insightCard(page, title) {
  return page.locator("[data-insight-card]").filter({ hasText: title });
}

async function findingId(page, title) {
  return insightCard(page, title).getAttribute("data-finding-id");
}

async function batchInsightAction(page, body) {
  return page.evaluate(async (payload) => {
    const csrfToken =
      document.querySelector('meta[name="csrf-token"]')?.content || "";
    const response = await fetch("/api/v1/insights/batch-action", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
      },
      body: JSON.stringify(payload),
    });
    return response.status;
  }, body);
}

test("insight review links open the exact transaction, holding, and recurring dialogs", async ({
  page,
}) => {
  await page.goto("/insights");

  const transactionReview = insightCard(page, TRANSACTION_INSIGHT).locator(
    ".insight-card__solve",
  );
  const transactionHref = await transactionReview.getAttribute("href");
  expect(transactionHref).toMatch(/^\/transactions\?transaction=txn_[\w-]+$/);
  await transactionReview.click();
  await expect(page).toHaveURL(
    new RegExp(`${transactionHref.replace(/[?]/g, "\\?")}$`),
  );
  const transactionDialog = page.locator(
    "dialog[open][data-detail-dialog]",
  );
  await expect(
    transactionDialog.getByRole("heading", {
      name: "Xi'an Famous Foods",
    }),
  ).toBeVisible();

  await page.goto("/insights");
  await insightCard(page, HOLDING_INSIGHT)
    .locator(".insight-card__solve")
    .click();
  await expect(page).toHaveURL(/\/portfolio\?holding=VTI$/);
  const holdingDialog = page.locator("dialog[open][data-detail-dialog]");
  await expect(
    holdingDialog.getByRole("heading", { name: "VTI" }),
  ).toBeVisible();

  await page.goto("/insights");
  const recurringReview = insightCard(page, RECURRING_INSIGHT).locator(
    ".insight-card__solve",
  );
  const recurringHref = await recurringReview.getAttribute("href");
  expect(recurringHref).toMatch(/^\/recurring\?item=recurring_[\w-]+$/);
  const recurringId = new URL(recurringHref, page.url()).searchParams.get(
    "item",
  );
  await recurringReview.click();
  await expect(page).toHaveURL(
    new RegExp(`/recurring\\?item=${recurringId}$`),
  );
  const recurringDialog = page.locator("dialog[open][data-detail-dialog]");
  await expect(
    recurringDialog.getByRole("heading", {
      name: "Apple Services",
    }),
  ).toBeVisible();
  await expect(recurringDialog).toContainText("Known subscription service");
  await expect(
    recurringDialog.getByRole("heading", {
      name: "Supporting transactions",
    }),
  ).toBeVisible();

  await page.goto(`/recurring?stream=${recurringId}`);
  await expect(
    page
      .locator("dialog[open][data-detail-dialog]")
      .getByRole("heading", {
        name: "Apple Services",
      }),
  ).toBeVisible();
  const frequentSpending = page
    .getByRole("heading", { name: "Frequent spending" })
    .locator("xpath=ancestor::section[1]");
  await expect(
    page.getByRole("heading", { name: "Frequent spending" }),
  ).toBeVisible();
  await expect(
    frequentSpending.getByText("Whole Foods Market", { exact: true }),
  ).toBeVisible();
});

test("multi-object review stays on insight detail with linked evidence", async ({
  page,
}) => {
  await page.goto("/recurring");
  const subscriptionHrefs = await page
    .locator("[data-recurring-section]")
    .filter({ has: page.getByRole("heading", { name: "Subscriptions" }) })
    .locator("a.recurring-row")
    .filter({ hasText: "Spotify" })
    .evaluateAll((links) => links.map((link) => link.getAttribute("href")));
  expect(subscriptionHrefs).toHaveLength(2);

  await page.goto("/insights");
  const duplicateId = await findingId(page, DUPLICATE_INSIGHT);
  await insightCard(page, DUPLICATE_INSIGHT)
    .locator(".insight-card__solve")
    .click();

  await expect(page).toHaveURL(
    new RegExp(`/insights\\?finding=${duplicateId}$`),
  );
  const detail = page.locator(".selected-detail--insight");
  await expect(
    detail.getByRole("heading", {
      name: DUPLICATE_INSIGHT,
    }),
  ).toBeVisible();
  const evidenceHrefs = await detail
    .getByRole("link", { name: /Spotify recurring/ })
    .evaluateAll((links) => links.map((link) => link.getAttribute("href")));
  expect([...evidenceHrefs].sort()).toEqual([...subscriptionHrefs].sort());
});

test("incorrect feedback sends a structured reason code", async ({
  page,
}) => {
  await page.goto("/insights");
  const subscriptionId = await findingId(page, RECURRING_INSIGHT);

  let requestBody;
  await page.route(
    `**/api/v1/insights/${subscriptionId}/actions/report_incorrect`,
    async (route) => {
      requestBody = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ updated: true, state: "bad" }),
      });
    },
  );
  const card = insightCard(page, RECURRING_INSIGHT);
  await card.getByLabel(`Actions for ${RECURRING_INSIGHT}`).click();
  await card.getByRole("button", { name: "Not a subscription" }).click();

  await expect.poll(() => requestBody).toEqual({
    reason_code: "not_subscription",
  });
});

test("bulk insight selection applies one action to the exact checked findings", async ({
  page,
}) => {
  let requestBody;
  await page.route("**/api/v1/insights/batch-action", async (route) => {
    requestBody = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ updated: true, updated_count: 2 }),
    });
  });

  await page.goto("/insights");
  const habitId = await findingId(page, HABIT_INSIGHT);
  const subscriptionId = await findingId(page, RECURRING_INSIGHT);
  await page.getByRole("button", { name: "Select multiple" }).click();

  const habit = page.getByRole("checkbox", {
    name: `Select ${HABIT_INSIGHT}`,
  });
  const subscription = page.getByRole("checkbox", {
    name: `Select ${RECURRING_INSIGHT}`,
  });
  await expect(habit).toBeVisible();
  await expect(subscription).toBeVisible();
  await habit.check();
  await subscription.check();
  await expect(page.getByText("2 selected", { exact: true })).toBeVisible();
  await expect(
    page.locator("[data-insight-selection-announcement]"),
  ).toHaveText(
    "2 insights selected. Available actions: Archive, Ignore similar, Incorrect.",
  );
  await expect(page.locator("[data-insight-select-all]")).toHaveJSProperty(
    "indeterminate",
    true,
  );

  const action = page.locator("[data-insight-bulk-action]");
  const reason = page.locator("[data-insight-bulk-reason]");
  const apply = page.locator("[data-insight-bulk-apply]");
  await action.selectOption("report_incorrect");
  await expect(reason).toBeVisible();
  await expect(apply).toBeDisabled();
  const notSubscription = reason.locator(
    'option[value="not_subscription"]',
  );
  await expect(notSubscription).toHaveAttribute("disabled", "");
  await expect(notSubscription).toHaveAttribute("hidden", "");
  await reason.selectOption("wrong_interpretation");
  await expect(apply).toBeEnabled();
  await apply.click();

  await expect.poll(() => requestBody).toEqual({
    finding_ids: [habitId, subscriptionId],
    action: "report_incorrect",
    reason_code: "wrong_interpretation",
  });
});

test("bulk selection keeps checkboxes in the card corner and resets cleanly", async ({
  page,
}) => {
  await page.setViewportSize({ width: 480, height: 860 });
  await page.goto("/insights");
  const start = page.getByRole("button", { name: "Select multiple" });
  await start.focus();
  await page.keyboard.press("Enter");

  const card = insightCard(page, HABIT_INSIGHT);
  const checkbox = card.getByRole("checkbox", {
    name: `Select ${HABIT_INSIGHT}`,
  });
  const firstCheckbox = page.locator("[data-insight-select]").first();
  const [cardBox, checkboxBox] = await Promise.all([
    card.boundingBox(),
    checkbox.boundingBox(),
  ]);
  expect(cardBox).not.toBeNull();
  expect(checkboxBox).not.toBeNull();
  expect(checkboxBox.y - cardBox.y).toBeLessThanOrEqual(24);
  expect(
    cardBox.x + cardBox.width - (checkboxBox.x + checkboxBox.width),
  ).toBeLessThanOrEqual(24);

  await expect(firstCheckbox).toBeFocused();
  await page.keyboard.press("Space");
  await expect(firstCheckbox).toBeChecked();
  await expect(page.getByText("1 selected", { exact: true })).toBeVisible();
  await expect(card.locator(".insight-card__actions")).toHaveAttribute(
    "inert",
    "",
  );
  await expect(card.locator(".insight-card__actions")).toHaveAttribute(
    "aria-hidden",
    "",
  );
  await page.keyboard.press("Escape");
  await expect(checkbox).toBeHidden();
  await expect(start).toBeFocused();
  await expect(card.locator(".insight-card__actions")).not.toHaveAttribute(
    "inert",
    "",
  );

  await start.click();
  await card.getByRole("heading", { name: HABIT_INSIGHT }).click();
  await expect(checkbox).toBeChecked();
  await expect(page.getByText("1 selected", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(checkbox).toBeHidden();
  await expect(start).toBeFocused();
  await expect(
    card.getByLabel(`Actions for ${HABIT_INSIGHT}`),
  ).toBeVisible();
  await expect(page.locator("main[data-bulk-insights]")).not.toHaveAttribute(
    "data-insight-selection-mode",
    "",
  );
});

test("archived insights can be restored together without losing the archive view", async ({
  page,
}) => {
  await page.goto("/insights");
  const archivedIds = [
    await findingId(page, HABIT_INSIGHT),
    await findingId(page, DUPLICATE_INSIGHT),
  ];
  expect(
    await batchInsightAction(page, {
      finding_ids: archivedIds,
      action: "archive",
    }),
  ).toBe(200);

  try {
    await page.goto("/insights?view=archive");
    await page.getByRole("button", { name: "Select multiple" }).click();
    await page
      .getByRole("checkbox", { name: `Select ${HABIT_INSIGHT}` })
      .check();
    await page
      .getByRole("checkbox", { name: `Select ${DUPLICATE_INSIGHT}` })
      .check();

    const action = page.locator("[data-insight-bulk-action]");
    await expect(action.locator('option[value="archive"]')).toHaveCount(0);
    await expect(action.locator('option[value="ignore"]')).toHaveCount(0);
    await action.selectOption("restore");
    const [request, response] = await Promise.all([
      page.waitForRequest("**/api/v1/insights/batch-action"),
      page.waitForResponse("**/api/v1/insights/batch-action"),
      page.locator("[data-insight-bulk-apply]").click(),
    ]);

    const requestBody = request.postDataJSON();
    expect(requestBody.action).toBe("restore");
    expect([...requestBody.finding_ids].sort()).toEqual(
      [...archivedIds].sort(),
    );
    expect(response.ok()).toBe(true);
    await page.waitForURL(/\/insights\?view=archive$/);
    await expect(page.locator("[data-insight-card]")).toHaveCount(0);
  } finally {
    // Leave both findings active for later specs even if a step failed.
    await batchInsightAction(page, {
      finding_ids: archivedIds,
      action: "restore",
    }).catch(() => {});
  }
});
