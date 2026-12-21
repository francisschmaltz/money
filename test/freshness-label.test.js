import assert from "node:assert/strict";
import test from "node:test";

import {
  freshnessLabel,
  relativeTimeLabel,
} from "../app/services/financeService.js";

const now = new Date("2026-12-20T18:00:00Z");

test("relative times read like a person wrote them", () => {
  assert.equal(relativeTimeLabel("2026-12-20T17:59:40Z", now), "just now");
  assert.equal(relativeTimeLabel("2026-12-20T17:48:00Z", now), "12 minutes ago");
  assert.equal(relativeTimeLabel("2026-12-20T15:00:00Z", now), "3 hours ago");
  assert.equal(relativeTimeLabel("2026-12-19T12:00:00Z", now), "yesterday");
  assert.equal(relativeTimeLabel("2026-10-13T07:00:00Z", now), "on Oct 13");
  assert.equal(relativeTimeLabel("not a date", now), null);
});

test("the header uses the latest sync and counts sources needing attention", () => {
  assert.equal(
    freshnessLabel(
      {
        data_as_of: "2026-10-13T00:00:00Z",
        last_synced_at: "2026-12-20T17:00:00Z",
        attention_count: 1,
      },
      now,
    ),
    "Synced 1 hour ago · 1 source needs attention",
  );
  assert.equal(
    freshnessLabel({ last_synced_at: "2026-12-20T17:55:00Z" }, now),
    "Synced 5 minutes ago",
  );
  assert.equal(freshnessLabel({}, now), "Waiting for first sync");
});
