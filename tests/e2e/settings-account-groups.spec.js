import { expect, test } from "@playwright/test";

test("net worth roles save on change and roll back when a save fails", async ({
  page,
}) => {
  const writes = [];
  let fail = false;
  await page.route("**/api/v1/accounts/*/balance-group", async (route) => {
    const body = route.request().postDataJSON();
    writes.push(body);
    await route.fulfill(
      fail
        ? {
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ message: "Couldn’t reach the database" }),
          }
        : {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              updated: true,
              account: { balance_group: body.balance_group },
            }),
          },
    );
  });
  await page.goto("/settings");

  const row = page.locator("[data-account-group-form]").first();
  const select = row.locator('select[name="balance_group"]');
  await expect(row.locator("button")).toHaveCount(0);

  await select.selectOption("retirement");
  await expect(row.locator("[data-save-status]")).toHaveText("Saved");
  await expect(row.locator("small")).toContainText("currently Retirement");
  expect(writes).toEqual([{ balance_group: "retirement" }]);

  fail = true;
  await select.selectOption("loan");
  await expect(row.locator("[data-save-status]")).toHaveText(
    "Couldn’t reach the database",
  );
  await expect(select).toHaveValue("retirement");
  expect(writes.at(-1)).toEqual({ balance_group: "loan" });
});
