import { expect, test } from "@playwright/test";

test.use({ timezoneId: "America/Los_Angeles" });

// Transaction ids come from the seeded ledger, so read them from the page.
async function transactionIdFor(page, query, rowText) {
  await page.goto(`/transactions?q=${encodeURIComponent(query)}`);
  const href = await page
    .locator(".transaction-row")
    .filter({ hasText: rowText })
    .first()
    .getAttribute("href");
  return new URL(href, page.url()).searchParams.get("transaction");
}

// The newest Whole Foods Market purchase, which the demo seed annotates.
function wholeFoodsTransactionId(page) {
  return transactionIdFor(
    page,
    "Whole Foods",
    "Dinner supplies for the family visit",
  );
}

test("transaction details open in place and restore URL state through history", async ({
  page,
}) => {
  const wholeFoods = await wholeFoodsTransactionId(page);
  // The search keeps the row on the first page of the merchant-sorted ledger.
  await page.goto("/transactions?period=90&sort=merchant&q=Whole%20Foods");

  const initialUrl = page.url();
  const trigger = page.locator(
    `.transaction-row[href*="transaction=${wholeFoods}"]`,
  );
  const destination = new URL(
    await trigger.getAttribute("href"),
    initialUrl,
  ).href;
  const documentNavigations = [];
  page.on("request", (request) => {
    if (
      request.isNavigationRequest() &&
      request.frame() === page.mainFrame()
    ) {
      documentNavigations.push(request.url());
    }
  });
  await page.evaluate(() => {
    window.__transactionModalDocument = "same-document";
  });

  await trigger.click();

  const dialog = page.locator(".entity-detail-dialog--transaction");
  await expect(page).toHaveURL(destination);
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveJSProperty("open", true);
  expect(new URL(page.url()).searchParams.get("period")).toBe("90");
  expect(new URL(page.url()).searchParams.get("sort")).toBe("merchant");
  expect(new URL(page.url()).searchParams.get("q")).toBe("Whole Foods");
  expect(
    await page.evaluate(() => window.__transactionModalDocument),
  ).toBe("same-document");
  expect(documentNavigations).toEqual([]);

  await page.goBack();
  await expect(page).toHaveURL(initialUrl);
  await expect(dialog).toBeHidden();
  expect(
    await page.evaluate(() => window.__transactionModalDocument),
  ).toBe("same-document");
  expect(documentNavigations).toEqual([]);

  await page.goForward();
  await expect(page).toHaveURL(destination);
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveJSProperty("open", true);
  expect(
    await page.evaluate(() => window.__transactionModalDocument),
  ).toBe("same-document");
  expect(documentNavigations).toEqual([]);

  await dialog
    .getByRole("button", { name: "Close transaction details" })
    .click();
  await expect(page).toHaveURL(initialUrl);
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  expect(
    await page.evaluate(() => window.__transactionModalDocument),
  ).toBe("same-document");
  expect(documentNavigations).toEqual([]);
});

test("transaction detail deep links still open natively and close in place", async ({
  page,
}) => {
  const wholeFoods = await wholeFoodsTransactionId(page);
  await page.goto(
    `/transactions?period=90&sort=merchant&transaction=${wholeFoods}`,
  );

  const directUrl = new URL(page.url());
  directUrl.searchParams.delete("transaction");
  const documentNavigations = [];
  page.on("request", (request) => {
    if (
      request.isNavigationRequest() &&
      request.frame() === page.mainFrame()
    ) {
      documentNavigations.push(request.url());
    }
  });
  await page.evaluate(() => {
    window.__transactionModalDocument = "direct-link-document";
  });

  const dialog = page.locator(".entity-detail-dialog--transaction");
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveJSProperty("open", true);
  await expect(
    dialog.getByRole("heading", {
      name: "Whole Foods Market",
      level: 2,
    }),
  ).toBeVisible();

  await dialog
    .getByRole("button", { name: "Close transaction details" })
    .click();

  await expect(page).toHaveURL(directUrl.href);
  await expect(dialog).toBeHidden();
  expect(
    await page.evaluate(() => window.__transactionModalDocument),
  ).toBe("direct-link-document");
  expect(documentNavigations).toEqual([]);
});

test("date-only transactions render without fake precision", async ({
  page,
}) => {
  const appleServices = await transactionIdFor(
    page,
    "Apple Services",
    "Apple Services",
  );
  await page.goto("/transactions");

  const dateOnly = page
    .locator(`.transaction-row[href*="transaction=${appleServices}"] time`)
    .first();
  await expect(dateOnly).toHaveText("Jul 24, 2026");
  await expect(dateOnly).toHaveAttribute("datetime", "2026-07-24");
  await expect(dateOnly).not.toHaveAttribute("data-local-date-time", /.+/);
  // The date-sorted ledger moves the date into a header for the day.
  await expect(dateOnly).toBeHidden();
  await expect(
    page
      .locator(".transaction-day-group", {
        has: page.locator(`.transaction-row[href*="transaction=${appleServices}"]`),
      })
      .locator(".transaction-day"),
  ).toHaveText("Fri, Jul 24, 2026");
  const rowDates = await page
    .locator(".transaction-row time:not([data-local-date-time])")
    .allTextContents();
  expect(rowDates.length).toBeGreaterThan(0);
  for (const text of rowDates) {
    expect(text.trim()).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{4}$/);
  }

  await page.goto("/transactions?sort=merchant");
  await expect(page.locator(".transaction-row").first()).toBeVisible();
  await expect(page.locator(".transaction-day")).toHaveCount(0);

  await page.goto(`/transactions?transaction=${appleServices}`);
  const detailDate = page.locator(".selected-detail time").first();
  await expect(detailDate).toHaveText("Jul 24, 2026");
  await expect(detailDate).not.toHaveAttribute("data-local-date-time", /.+/);
});

// The demo seed stores posted dates only (no authorized_at or posted_at
// timestamps), so no row exercises the browser-timezone path. Re-enable
// once the seed carries a transaction timestamp.
test.fixme("precise transaction times use the browser timezone", async ({
  page,
}) => {
  await page.goto("/transactions");

  const precise = page
    .locator(".transaction-row time[data-local-date-time]")
    .first();
  const instant = await precise.getAttribute("datetime");
  const local = (options) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      ...options,
    }).format(new Date(instant));
  const expected = local({
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  // In the ledger the row shows the local time under its local day.
  await expect(precise).toHaveText(local({ hour: "numeric", minute: "2-digit" }));
  await expect(
    page
      .locator(".transaction-day-group", { has: precise })
      .locator(".transaction-day"),
  ).toHaveText(
    local({ weekday: "short", month: "short", day: "numeric", year: "numeric" }),
  );

  const href = await precise
    .locator("xpath=ancestor::a[contains(@class, 'transaction-row')]")
    .getAttribute("href");
  await page.goto(href);
  await expect(
    page.locator(".selected-detail time[data-local-date-time]").first(),
  ).toHaveText(expected);
});

test("bulk selection checkboxes share one centerline", async ({ page }) => {
  for (const viewport of [
    { width: 1024, height: 900 },
    { width: 480, height: 900 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/transactions");
    const startSelection = page.getByRole("button", {
      name: "Select & edit",
    });
    await startSelection.focus();
    await page.keyboard.press("Enter");
    await expect(
      page
        .locator(
          '[data-bulk-transaction-row][data-transaction-status="pending"] [data-bulk-transaction-select]',
        )
        .first(),
    ).toBeEnabled();

    const alignment = await page.evaluate(() => {
      const center = (element) => {
        const bounds = element.getBoundingClientRect();
        return {
          x: bounds.x + bounds.width / 2,
          y: bounds.y + bounds.height / 2,
        };
      };
      const selectAll = document.querySelector("[data-bulk-select-all]");
      const selectAllCenter = center(selectAll);

      return [
        ...document.querySelectorAll("[data-bulk-transaction-select]"),
      ].map((input) => {
        const inputCenter = center(input);
        const controlCenter = center(
          input.closest(".transaction-select-control"),
        );
        return {
          horizontalDelta: Math.abs(inputCenter.x - selectAllCenter.x),
          verticalDelta: Math.abs(inputCenter.y - controlCenter.y),
        };
      });
    });

    expect(alignment.length).toBeGreaterThan(0);
    for (const { horizontalDelta, verticalDelta } of alignment) {
      expect(horizontalDelta).toBeLessThanOrEqual(0.5);
      expect(verticalDelta).toBeLessThanOrEqual(0.5);
    }

    await expect(page.locator("[data-transaction-filter]")).toHaveJSProperty(
      "inert",
      true,
    );
    await expect(page.locator("[data-transaction-filter]")).toHaveAttribute(
      "data-selection-frozen",
      "",
    );
    await expect(page.locator(".pagination")).toHaveJSProperty(
      "inert",
      true,
    );

    const firstSelectable = page
      .locator("[data-bulk-transaction-select]:not(:disabled)")
      .first();
    await expect(firstSelectable).toBeFocused();
    await expect(
      page.locator("[data-bulk-transaction-row] .transaction-row").first(),
    ).toHaveJSProperty("inert", true);
    const selectionUrl = page.url();
    await page.keyboard.press("Space");
    await expect(firstSelectable).toBeChecked();
    expect(page.url()).toBe(selectionUrl);

    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("button", { name: "Select & edit" }),
    ).toBeFocused();
    await expect(firstSelectable).not.toBeChecked();
    await expect(page.locator("[data-transaction-filter]")).toHaveJSProperty(
      "inert",
      false,
    );
    await expect(
      page.locator("[data-bulk-transaction-row] .transaction-row").first(),
    ).toHaveJSProperty("inert", false);

    if (viewport.width === 1024) {
      await startSelection.click();
      const selectableRow = firstSelectable.locator(
        "xpath=ancestor::*[@data-bulk-transaction-row]",
      );
      const pointerUrl = page.url();
      await selectableRow.click({ position: { x: 100, y: 32 } });
      await expect(firstSelectable).toBeChecked();
      expect(page.url()).toBe(pointerUrl);
      await page
        .locator("[data-bulk-selection-bar]")
        .getByRole("button", { name: "Cancel" })
        .click();
      await expect(startSelection).toBeFocused();
      await expect(firstSelectable).not.toBeChecked();
    }
  }
});

test("transaction controls submit compact URL state and restore it through history", async ({
  page,
}) => {
  await page.goto("/transactions");
  const filters = page.locator("[data-transaction-filter]");

  await filters.getByLabel("Search").fill("Whole Foods");
  await filters.getByLabel("Timeline").selectOption("90");
  await filters.getByLabel("Sort").selectOption("merchant");
  const applyFilters = filters.getByRole("button", { name: "Apply" });
  await applyFilters.focus();
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(/q=Whole(\+|%20)Foods/);
  await expect(page).toHaveURL(/period=90/);
  await expect(page).toHaveURL(/sort=merchant/);
  expect(page.url()).not.toMatch(/category=&|account=&/);
  await expect(page.locator(".transaction-row")).not.toHaveCount(0);

  await filters.getByLabel("Sort").selectOption("category");
  await filters.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/sort=category/);
  await expect(filters.getByLabel("Search")).toHaveValue("Whole Foods");
  await expect(filters.getByLabel("Timeline")).toHaveValue("90");

  await page.goBack();
  await expect(page).toHaveURL(/sort=merchant/);
  await expect(filters.getByLabel("Search")).toHaveValue("Whole Foods");
});

test("transaction filters expose one submitting state and block a second click", async ({
  page,
}) => {
  await page.goto("/transactions");
  await page.evaluate(() => {
    window.__transactionFilterSubmits = 0;
    document
      .querySelector("[data-transaction-filter]")
      .addEventListener("submit", (event) => {
        window.__transactionFilterSubmits += 1;
        event.preventDefault();
      });
  });

  const form = page.locator("[data-transaction-filter]");
  const apply = form.getByRole("button", { name: "Apply" });
  await apply.click();

  await expect(form).toHaveAttribute("aria-busy", "true");
  await expect(apply).toBeDisabled();
  await expect(apply).toHaveText("Applying…");
  await apply.evaluate((button) => button.click());
  expect(
    await page.evaluate(() => window.__transactionFilterSubmits),
  ).toBe(1);
});

test("transaction timelines and sort choices change the ledger", async ({
  page,
}) => {
  await page.goto("/transactions?period=365&sort=merchant");
  await expect(page.getByLabel("Timeline")).toHaveValue("365");
  await expect(page.getByLabel("Sort")).toHaveValue("merchant");

  const merchants = await page
    .locator(".transaction-row__main strong")
    .allTextContents();
  expect(merchants.length).toBeGreaterThan(1);
  expect(merchants).toEqual(
    [...merchants].sort((left, right) =>
      left.localeCompare(right, undefined, { sensitivity: "base" }),
    ),
  );

  await page.goto("/transactions?period=this-year&sort=category");
  const categories = (
    await page
      .locator(".transaction-row__category")
      .allTextContents()
  ).map((value) => value.split("·", 1)[0].trim());
  expect(categories).toEqual(
    [...categories].sort((left, right) =>
      left.localeCompare(right, undefined, { sensitivity: "base" }),
    ),
  );

  // Costs run largest first; money in follows, newest first.
  await page.goto("/transactions?period=month&sort=cost");
  await expect(
    page.locator(".transaction-row__main strong").first(),
  ).toHaveText("Parkside Residences");
  await expect(
    page.locator(".transaction-row__main strong").last(),
  ).toHaveText("Acme Payroll");

  await page.goto("/transactions?period=last-year&sort=date");
  await expect(page.getByLabel("Timeline")).toHaveValue("last-year");
  const lastYearDates = await page
    .locator(".transaction-row time")
    .evaluateAll((times) => times.map((time) => time.dateTime));
  expect(lastYearDates.length).toBeGreaterThan(0);
  expect(lastYearDates.every((date) => date.startsWith("2025-"))).toBe(true);

  await page.goto(
    "/transactions?period=last-year&sort=date&q=No%20such%20merchant",
  );
  await expect(page.locator(".transaction-row")).toHaveCount(0);
  await expect(
    page.getByText("No transactions match these filters."),
  ).toBeVisible();
  await expect(
    page.locator(".ledger-summary").getByText("$0.00"),
  ).toHaveCount(3);
});

test("one transaction can change category without creating a rule", async ({
  page,
}) => {
  let write;
  await page.route(
    "**/api/v1/transactions/batch-edit",
    async (route) => {
      write = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ updated_count: 1 }),
      });
    },
  );
  const wholeFoods = await wholeFoodsTransactionId(page);
  await page.goto(`/transactions?transaction=${wholeFoods}`);

  const form = page.locator("[data-transaction-category-form]");
  await expect(form).toBeVisible();
  await form.getByLabel("Category").selectOption({ label: "Dining" });
  await Promise.all([
    page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname ===
          "/api/v1/transactions/batch-edit",
    ),
    form
      .getByRole("button", { name: "Save category" })
      .click(),
  ]);

  expect(write).toEqual({
    transaction_ids: [wholeFoods],
    changes: { category_primary: "Dining" },
  });
});

test("a posted transaction can move to an exact adjacent Plan month on mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let write;
  await page.route(
    "**/api/v1/transactions/batch-edit",
    async (route) => {
      write = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ updated_count: 1 }),
      });
    },
  );
  const wholeFoods = await wholeFoodsTransactionId(page);
  await page.goto(`/transactions?transaction=${wholeFoods}`);

  await page.locator("details.transaction-organize > summary").click();
  const form = page.locator("[data-transaction-organize-form]");
  const planMonth = form.getByLabel("Apply to Plan month");
  await expect(planMonth.locator("option")).toHaveText([
    "June 2026 · Previous month",
    "July 2026 · Posted month",
    "August 2026 · Next month",
  ]);
  await planMonth.selectOption("-1");
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect(form.getByRole("status")).toHaveText("Changes saved");

  expect(write).toEqual({
    transaction_ids: [wholeFoods],
    changes: { budget_month_offset: -1 },
  });
  const geometry = await form.evaluate((element) => ({
    right: element.getBoundingClientRect().right,
    viewport: document.documentElement.clientWidth,
  }));
  expect(geometry.right).toBeLessThanOrEqual(geometry.viewport);
});

test("pending charges expose durable edits, roles, recurrence, and splits on mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let write;
  await page.route(
    "**/api/v1/transactions/batch-edit",
    async (route) => {
      write = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ updated_count: 1 }),
      });
    },
  );
  const conEdison = await transactionIdFor(page, "Con Edison", "Pending");
  await page.goto(`/transactions?transaction=${conEdison}`);

  const body = page.locator(
    ".entity-detail-dialog__body--transaction",
  );
  await expect(
    body.getByRole("heading", { name: "Transaction allocation" }),
  ).toBeVisible();
  await expect(body.locator(".transaction-split-editor")).toContainText(
    "final amount may change",
  );
  await expect(
    body.locator("details.transaction-recurring-pattern"),
  ).toContainText("re-anchor to the final amount");

  await body.locator("details.transaction-organize > summary").click();
  const organizer = body.locator("details.transaction-organize");
  const form = organizer.locator("[data-transaction-organize-form]");
  await expect(organizer).toContainText(
    "Pending details may change. Your edits will carry over when the charge posts.",
  );
  await form.getByLabel("Cash-flow role").selectOption("obligation");
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect(form.getByRole("status")).toHaveText("Changes saved");

  expect(write).toEqual({
    transaction_ids: [conEdison],
    changes: { cash_flow_role: "obligation" },
  });
  const geometry = await body.evaluate((element) => ({
    overflow: element.scrollWidth - element.clientWidth,
  }));
  expect(geometry.overflow).toBeLessThanOrEqual(1);
});

test("bulk Plan month changes stay relative to each selected posted month", async ({
  page,
}) => {
  let write;
  await page.route(
    "**/api/v1/transactions/batch-edit",
    async (route) => {
      write = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ updated_count: 2 }),
      });
    },
  );
  await page.goto("/transactions");
  await page.getByRole("button", { name: "Select & edit" }).click();
  const posted = page.locator(
    "[data-bulk-transaction-select]:not(:disabled)",
  );
  await posted.nth(0).check();
  await posted.nth(1).check();
  await page.getByRole("button", { name: "Edit 2 selected" }).click();

  const dialog = page.locator("[data-bulk-edit-dialog]");
  await dialog
    .locator('[data-bulk-change="budget_month_offset"]')
    .check();
  await dialog.locator("[data-bulk-budget-month]").selectOption("1");
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog.getByRole("status")).toHaveText(
    "2 transactions updated",
  );

  expect(write.transaction_ids).toHaveLength(2);
  expect(write.changes).toEqual({ budget_month_offset: 1 });
});

test("dynamically loaded transaction notes save and use the full modal width", async ({
  page,
}) => {
  const wholeFoods = await wholeFoodsTransactionId(page);
  let write;
  await page.route(
    `**/api/v1/transactions/${wholeFoods}/note`,
    async (route) => {
      write = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          transaction_id: wholeFoods,
          note: "Dinner with Sam",
          note_version: 2,
        }),
      });
    },
  );
  await page.goto("/transactions");
  await page
    .locator(`.transaction-row[href*="transaction=${wholeFoods}"]`)
    .click();

  const dialog = page.locator(".entity-detail-dialog--transaction");
  await expect(dialog).toBeVisible();
  const body = dialog.locator(".entity-detail-dialog__body--transaction");
  const widths = await Promise.all([
    dialog.locator(".entity-detail-dialog__panel").evaluate(
      (element) => element.getBoundingClientRect().width,
    ),
    body.evaluate((element) => element.getBoundingClientRect().width),
  ]);
  expect(Math.abs(widths[0] - widths[1])).toBeLessThanOrEqual(1);

  const noteDetails = dialog.locator("details.transaction-note-editor");
  await noteDetails.locator(":scope > summary").click();
  const form = dialog.locator("[data-transaction-note-form]");
  await form.getByLabel("Transaction note").fill("Dinner with Sam");
  await form.getByRole("button", { name: "Save note" }).click();
  await expect(form.getByRole("status")).toHaveText("Note saved");
  await noteDetails.locator(":scope > summary").click();
  await expect(
    noteDetails.locator(".transaction-disclosure__preview"),
  ).toHaveText("Dinner with Sam");
  expect(write).toEqual({
    note: "Dinner with Sam",
    expected_note_version: 1,
  });
});

test("transaction details keep custom controls compact and ahead of provider data", async ({
  page,
}) => {
  // The demo seed has no merchant locations, so the map section (and its
  // 160px/140px sizing) is not rendered here.
  const wholeFoods = await wholeFoodsTransactionId(page);
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto(`/transactions?transaction=${wholeFoods}`);
  const desktopSizing = await page
    .locator(".entity-detail-dialog__body--transaction")
    .evaluate((element) => ({
      width: element.getBoundingClientRect().width,
      categoryButtonWidth: element
        .querySelector("[data-transaction-category-form] button")
        ?.getBoundingClientRect().width,
    }));
  expect(desktopSizing.categoryButtonWidth).toBeLessThan(
    desktopSizing.width * 0.6,
  );

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/transactions?transaction=${wholeFoods}`);

  const body = page.locator(".entity-detail-dialog__body--transaction");
  const note = body.locator("details.transaction-note-editor");
  const organize = body.locator("details.transaction-organize");
  const recurring = body.locator("details.transaction-recurring-pattern");
  const provider = body.locator(".transaction-provider-details");

  await expect(
    body.getByRole("heading", { name: "Transaction allocation" }),
  ).toBeVisible();
  await expect(note).not.toHaveAttribute("open", "");
  await expect(organize).not.toHaveAttribute("open", "");
  await expect(recurring).not.toHaveAttribute("open", "");
  await expect(provider).toBeVisible();

  const ordered = await body.evaluate((element) => {
    const selectors = [
      ".transaction-allocation",
      ".transaction-note-editor",
      ".transaction-organize",
      ".transaction-recurring-pattern",
      ".transaction-provider-details",
    ];
    return selectors.map((selector) =>
      element.querySelector(selector)?.getBoundingClientRect().top,
    );
  });
  expect(ordered.every((position) => Number.isFinite(position))).toBe(true);
  expect(ordered).toEqual([...ordered].sort((left, right) => left - right));

  await note.locator("summary").click();
  await organize.locator("summary").click();
  const sizing = await body.evaluate((element) => {
    const width = element.getBoundingClientRect().width;
    const buttonWidths = [
      element.querySelector("[data-transaction-category-form] button"),
      element.querySelector("[data-transaction-note-form] button"),
      element.querySelector("[data-transaction-organize-form] button"),
    ].map((button) => button?.getBoundingClientRect().width);
    return {
      width,
      buttonWidths,
      overflow: element.scrollWidth - element.clientWidth,
    };
  });
  expect(sizing.overflow).toBeLessThanOrEqual(1);
  expect(sizing.buttonWidths.every((width) => width < sizing.width * 0.6)).toBe(
    true,
  );
});
