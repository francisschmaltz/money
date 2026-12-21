import assert from "node:assert/strict";
import test from "node:test";

import { searchResultMeta } from "../app/services/financeService.js";

const now = new Date("2026-12-20T12:00:00Z");

test("search subtitles read as words, not stored keys", () => {
  assert.equal(searchResultMeta("weekly · better_habits", now), "Weekly · Habit change");
  assert.equal(searchResultMeta("monthly · subscription", now), "Monthly · Subscription");
  assert.equal(searchResultMeta("Chase · depository · 1234", now), "Chase · Cash · ••1234");
  assert.equal(
    searchResultMeta("Everyday Checking · Groceries · 2026-12-18", now),
    "Everyday Checking · Groceries · Dec 18",
  );
  assert.equal(searchResultMeta("", now), "");
  assert.equal(searchResultMeta(null, now), "");
});
