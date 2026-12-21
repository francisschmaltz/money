import { expect, test } from "@playwright/test";

// The newest Whole Foods Market purchase, which the demo seed annotates.
async function wholeFoodsTransactionId(page) {
  await page.goto("/transactions?q=Whole%20Foods");
  const href = await page
    .locator(".transaction-row")
    .filter({ hasText: "Dinner supplies for the family visit" })
    .getAttribute("href");
  return new URL(href, page.url()).searchParams.get("transaction");
}

test("recurring lists show current categories and omit inactive history", async ({
  page,
}) => {
  await page.goto("/recurring");

  await expect(
    page
      .getByRole("heading", { name: "Frequent spending" })
      .locator("xpath=ancestor::section")
      .getByText("Groceries")
      .first(),
  ).toBeVisible();
  await expect(
    page
      .getByRole("heading", { name: "Bills" })
      .locator("xpath=ancestor::section")
      .getByText("Utilities")
      .first(),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Inactive recurring payments" }),
  ).toHaveCount(0);
});

test("admins can create and remove a bill pattern from transaction details", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const transactionId = await wholeFoodsTransactionId(page);
  const transactionUrl = `/transactions?period=365&transaction=${transactionId}`;
  await page.goto(transactionUrl);
  const recurring = page.locator("details.transaction-recurring-pattern");
  await recurring.locator("summary").click();
  const form = page.locator("[data-transaction-recurring-form]");
  await expect(form).toBeVisible();
  await form.getByLabel("Type").selectOption("bill");
  await form.getByLabel("Frequency").selectOption("monthly");
  await form.getByRole("button", { name: "Mark recurring" }).click();
  await expect(
    page.locator('[data-transaction-recurring-form][data-manual="true"]'),
  ).toHaveCount(1);
  await page
    .locator("details.transaction-recurring-pattern > summary")
    .click();
  await expect(
    page.getByRole("button", { name: "Remove manual pattern" }),
  ).toBeVisible();

  const organizer = page.locator("details.transaction-organize");
  await organizer.locator("summary").click();
  const organizeForm = organizer.locator(
    "[data-transaction-organize-form]",
  );
  await organizeForm
    .getByLabel("Cash-flow role")
    .selectOption("transfer");
  await organizeForm
    .getByRole("button", { name: "Save changes" })
    .click();
  await expect(organizeForm.getByRole("status")).toContainText(
    "Remove the active Bill or Subscription pattern",
  );

  // Pattern changes queue a real recurring recompute in the worker, so
  // reload until it has run.
  const bills = page
    .locator("[data-recurring-section]")
    .filter({ has: page.getByRole("heading", { name: "Bills" }) });
  await expect(async () => {
    await page.goto("/recurring");
    await expect(bills).toContainText("Whole Foods", { timeout: 1_000 });
  }).toPass({ timeout: 30_000 });

  await page.goto(transactionUrl);
  await page
    .locator("details.transaction-recurring-pattern > summary")
    .click();
  await page
    .getByRole("button", { name: "Remove manual pattern" })
    .click();
  await expect(
    page.locator('[data-transaction-recurring-form][data-manual="false"]'),
  ).toHaveCount(1);

  await expect(async () => {
    await page.goto("/recurring");
    await expect(
      page
        .locator("[data-recurring-section]")
        .filter({ hasText: "Whole Foods" }),
    ).toHaveCount(0, { timeout: 1_000 });
  }).toPass({ timeout: 30_000 });
});
