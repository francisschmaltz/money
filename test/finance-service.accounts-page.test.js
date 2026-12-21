import assert from "node:assert/strict";
import test from "node:test";

import { createFinanceService } from "../app/services/financeService.js";

const NOW = new Date("2026-12-20T18:00:00.000Z");

function account(overrides) {
  return {
    id: "account-checking",
    name: "Everyday Checking",
    mask: "4821",
    type: "depository",
    subtype: "checking",
    balance_group: "cash",
    current_balance: { amount_minor: 815_329, currency: "USD" },
    available_balance: { amount_minor: 815_329, currency: "USD" },
    ingestion_method: "plaid",
    freshness: {
      synced_at: "2026-12-20T16:00:00.000Z",
      posted_through_on: null,
      status: "healthy",
    },
    ...overrides,
  };
}

test("accounts page labels balances and freshness for every account kind", async () => {
  const service = createFinanceService({
    repository: {
      async getDataFreshness() {
        return { data_as_of: NOW.toISOString(), partial: false, warnings: [] };
      },
    },
    now: () => NOW,
  });
  service.getFinanceOverview = async () => ({ data: {} });
  service.listAccounts = async () => ({
    data: {
      groups: [
        {
          institution_name: "Seacomm",
          accounts: [
            account(),
            account({
              id: "account-loan",
              name: "Personal loan",
              type: "loan",
              subtype: "personal_loan",
              available_balance: null,
            }),
            account({
              id: "account-apple",
              name: "Apple Card",
              type: "credit",
              subtype: "credit card",
              available_balance: null,
              ingestion_method: "csv",
              freshness: {
                synced_at: null,
                posted_through_on: "2026-10-13",
                status: "manual_due",
              },
            }),
          ],
        },
      ],
      manual_assets: [],
    },
  });

  const page = await service.getPageData("accounts");
  const [checking, loan, card] = page.accounts;

  assert.equal(checking.freshness, "Synced 2 hours ago");
  assert.equal(checking.typeLabel, "Checking");
  assert.equal(loan.balanceCaption, "Owed");
  assert.equal(loan.typeLabel, "Personal loan");
  assert.equal(card.balanceCaption, "Balance");
  assert.equal(card.freshness, "Posted through Oct 13");
});
