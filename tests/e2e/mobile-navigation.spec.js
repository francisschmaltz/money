import { expect, test } from "@playwright/test";

test("mobile navigation exposes its state and dismisses predictably", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");

  const trigger = page.locator("[data-mobile-menu]");
  const nav = page.locator("[data-mobile-nav]");
  const firstLink = nav.locator("a").first();

  await expect(nav).toBeHidden();
  await expect(nav).toHaveAttribute("inert", "");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  expect(
    await firstLink.evaluate((link) => {
      link.focus();
      return document.activeElement === link;
    }),
  ).toBe(false);

  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(nav).toBeVisible();
  await expect(nav).not.toHaveAttribute("inert", "");
  await expect(trigger).toHaveAccessibleName("Close navigation");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");

  await firstLink.focus();
  await page.keyboard.press("Escape");
  await expect(nav).toBeHidden();
  await expect(trigger).toHaveAccessibleName("Open navigation");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();

  await trigger.click();
  await page.locator(".brand").focus();
  await page.locator("main").click({ position: { x: 8, y: 8 } });
  await expect(nav).toBeHidden();
  await expect(trigger).toHaveAccessibleName("Open navigation");
  await expect(trigger).toBeFocused();
});

test.describe("touch screens", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });

  test("small controls keep a 44px touch area", async ({ page }) => {
    await page.goto("/transactions");

    const reach = await page.evaluate(() => {
      // A tap 21px above or below a control's center lands on the control.
      const reaches = (selector) => {
        const control = document.querySelector(selector);
        control.scrollIntoView({ block: "center", behavior: "instant" });
        const bounds = control.getBoundingClientRect();
        const x = bounds.left + bounds.width / 2;
        const y = bounds.top + bounds.height / 2;
        return {
          height: Math.round(bounds.height),
          reached: [y - 21, y + 21].every((point) =>
            control.contains(document.elementFromPoint(x, point)),
          ),
        };
      };
      return {
        coarse: matchMedia("(pointer: coarse)").matches,
        apply: reaches("[data-transaction-filter-submit]"),
        search: reaches(".search-trigger"),
        group: reaches(".spending-group-control > a"),
      };
    });

    // Apply sits beside the search field, so it takes the 36px field height.
    expect(reach).toEqual({
      coarse: true,
      apply: { height: 36, reached: true },
      search: { height: 28, reached: true },
      group: { height: 24, reached: true },
    });
  });
});
