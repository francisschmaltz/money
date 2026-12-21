# Efficiency and design overhaul

Status: proposed · 2026-12-20

Fifteen changes that make Money faster, smaller, more reliable and calmer to
use without dropping any capability. The UI keeps its bones (light-dark
tokens, card layout, Calibre display type); the direction is Apple-grade
restraint and Stripe-grade data density and honesty.

## What we measured

| Where | Finding |
| --- | --- |
| Production, cold load | ~915 KB per page, **uncompressed** (nginx and Express both send identity). `/transactions` HTML alone is 200 KB. |
| Production, render time | `/insights`, `/recurring`, `/accounts` ≈ **5.5 s**; `/settings` 1.8 s. Pages served by the Redis read model: 60–100 ms. |
| Local Postgres 18, 9k synthetic transactions, cache off | Dashboard, Plan, Insights, Recurring, Accounts all **4.6–5.0 s**. One statement, `listRecurringStreams`, takes 4.56 s: the effective-category and effective-treatment views are re-evaluated across every transaction for each stream (40 × 9,000 = 360,000 loops). The cost grows with history × streams. |
| Demo mode | 2–20 ms renders. Demo hides every one of the problems above. |
| Every page | Chart.js (208 KB), a 147 KB icon font for 111 of 1,530 glyphs, a 78 KB icon stylesheet and the full 235 KB `money.js` load whether or not the page uses them. Assets are hand-versioned (`?v=38`) with a one-hour cache. |
| Code | 81.7k app lines; 44k test lines. Demo mode is a second implementation (~8k lines). The Redis read model is ~2.4k lines plus ~2.9k test lines. The cleanup-rule matcher is pasted 14 times in `financeRepository.js`. |
| Tests | 848 pass in ~3 s, but 1,507 assertions are regexes over source, SQL text or migration text. Repository tests run against fake pools that pattern-match SQL. One run hung indefinitely (no test timeout, ephemeral port collided with a local app). |

Real data also exposed bugs the fixtures never show (change 5).

## The fifteen changes

### Performance and reliability

**1. Store effective transaction fields at write time.**
Display name, spending category, cash-flow role and tags are currently derived
on every read by two views and 14 pasted `LATERAL` rule matchers. Persist them
in one `transaction_effective` row per transaction, maintained by a single SQL
function called from the hooks that already refresh search documents (sync,
rule change, override, metadata edit, category merge/split). Reads become a
plain indexed join.
*Impact:* the 4.5 s query drops to tens of milliseconds; ~−1,000 repository
lines and ~−300 SQL lines; every read path agrees on one answer.

**2. Rework the Redis read model into a general, simpler cache.**
Today it hides change 1 for four pages, invalidates through a hand-kept list of
31 method names, warms through the job queue, and wraps Plaid HTTPS calls in an
open database transaction. Rework it into one revision-keyed read-through
cache (key = workspace revision + operation + normalized arguments) used by
pages *and* the REST/MCP reads the iOS app and Open WebUI depend on, with
single-flight loading, an in-process L1 in front of Redis, and a weak ETag on
revision + viewer + asset version so unchanged API responses return 304.
Mutations bump the revision; nothing else needs to know what to invalidate.
*Impact:* every read path gets cache hits, not four pages; roughly half of
`app/cache` and its tests go; no outbound calls inside database transactions.

**3. Demo mode runs the real services on PGlite.**
Replace `demoFinanceService`, `demoPlanningService`, the ~1,050-line demo
branch in `routes/web.js` and `webFixtures.js` with the real services over an
in-process Postgres (PGlite) that applies the real migrations and a seed
generated from the existing scenarios. Playwright then exercises production
code, which would have caught the date-format and sort bugs below.
*Impact:* ~−8k app lines, ~−1.5k test lines; one implementation of every rule.

**4. Stop wasting queries on the request path.**
The dashboard issues ~28 queries (8 unused, ~6 duplicates) against a pool of
10. Add one request-scoped memo shared by finance and planning, skip insight
summaries and narratives that page delivery discards, replace the serial
100-row paging in `getTransactionsForPeriod` with one query, compute category
transaction counts only on Settings, cache `Intl` formatters (measured 90×
faster), and delete the unreachable code after the `return` in
`listTransactionCategories`.
*Impact:* ~28 → ~14 queries per dashboard; lower tail latency.

**5. Fix the real-data correctness bugs.**
- *Transaction order:* rows show the authorized date but SQL sorts and pages by
  `posted_on`, so "newest first" looks shuffled. Sort, cursor and display on
  one `occurred_on` (authorized date, else posted date) with an index.
- *Freshness:* every page header reads "Updated" with the oldest source (a
  manual CSV import from two months ago). Show the latest sync and a separate,
  specific nudge for the stale source.
- *Formatting drift:* production shows ISO dates ("Next 2027-01-15", chart
  axes "2026-11-21") where demo shows "Aug 16". One shared date formatter.
- *Raw labels:* search shows `weekly · better_habits`; loans show "Current
  value". Humanize enums; correct liability copy.

**6. Harden the runtime.**
`pool.on("error")` (an idle-connection error currently crashes the process),
`statement_timeout` and `idle_in_transaction_session_timeout`,
`release(true)` after a failed rollback, an advisory lock in `migrate.js`, a
nightly scheduler that re-arms after failure and logs, job retention and
jittered backoff, immediate stale-job recovery at boot, one `HttpError` so bad
input returns 400 instead of a logged 500 (and maps to MCP error codes), and
fix `#assertBudgetHierarchy`, which never enforces anything.

### Delivery and code size

**7. Serve assets like a product, not a prototype.**
Hash assets at boot, serve them `immutable` for a year from memory,
pre-compressed with brotli/gzip; compress HTML and JSON; send authenticated
HTML `private, no-cache`. No new dependency.
*Impact:* first visit ~915 KB → ~280 KB, repeat visits ~0 KB of assets;
`/transactions` HTML 200 KB → ~15 KB on the wire. Manual `?v=` bumps and the
tests that pin them disappear.

**8. Load only what a page uses.**
Chart.js on the four chart pages only. Split `money.js` into a ~22 KB core and
per-page ES modules keyed by `data-page`. Ship one grouping of the spending
explorer JSON instead of both (44 KB inline today). Replace 6 hand-rolled
fetch helpers and 18 CSRF header copies with one `api()` helper; replace 11
`window.confirm` calls with the existing styled dialog.

**9. Icons and type without the weight.**
Replace the Phosphor font (225 KB, invisible until loaded) with an SVG sprite
of the 111 icons in use (~9 KB brotli) behind one `icon()` helper. Preconnect
and `font-display: swap` for Calibre.

**10. One schema layer for REST and MCP.**
Zod schemas shared by `api.js` and the MCP tools; a declarative route table
(`api.js` 2.4k → ~900 lines); remove 60+ `optionalRepositoryCall` /
`typeof fn === "function"` guards that exist only for test doubles; one search
API instead of two; slim the MCP envelope (it serializes, re-parses and
deep-compares every result).
*Impact:* ~−3k lines and one place to change a contract.

**11. Split the monoliths along domain seams.**
`financeRepository.js` (12.4k lines) into ~8 domain modules sharing SQL
fragments and row mappers; `getPageData` (623 lines) and ~40 `web*`
presenters into `app/pageModels/<view>.js`; delete repository methods nothing
calls (~400 lines); set-based writes for recurring streams and findings.

**12. Rebuild the tests around behaviour.**
A real-Postgres harness (transaction per test, rolled back) replaces 9.7k lines
of SQL-pattern fakes; delete migration-text and source-regex tests (~2.4k
lines); one `views.test.js` replaces ~3.7k lines of rendered-HTML regexes; a
table-driven CSRF/admin test over the real router; shared `test/support`
helpers; `--test-timeout` and loopback-only listeners. Playwright keeps its
unique flows, merges the overlap and keeps ~5 baselines.
*Impact:* 44k → ~24k test lines, no hangs, and tests that fail when behaviour
breaks rather than when text moves.

### Design

**13. A real design system under the existing look.**
Keep the colour tokens; add what is missing: a 6-step type scale (56 sizes
today), a 4 px spacing scale (49 values today), 3 radii (20 today), 2
elevations, a text hierarchy with real contrast (`--ink-soft` and
`--ink-faint` are 1.09:1 apart), a focus ring that meets 3:1 (and restore focus
on the seven inputs that remove it), tabular numerals for all money, shared
primitives (panel, row, field, dialog, empty state), `@layer`, one container
width, and fold the 1,140-line "UX repair" override layer back into the base
rules.
*Impact:* `money.css` 174 KB → ~90 KB; consistent rhythm on every page.

**14. Data-honest charts and lists.**
Daily spending as bars, not a smoothed line; balances as monotone lines so
step changes don't draw dips that never happened; credit utilization as one
total line plus a per-card bar list (production renders 10 overlapping
series); score history on a fitted axis instead of 300–850; portfolio
allocation as top five plus Other (production renders 21 slivers); the
category bar filling its track; transactions grouped by day under sticky date
headers; title-case fallbacks for ALL-CAPS bank descriptors.

**15. Calmer information architecture.**
One compact status callout instead of stacked amber banners (Plan shows
three); on mobile, a search field with a Filters sheet and chips instead of
five stacked selects that fill the first screen; fix the header actions that
collide with "All transactions" on mobile; goal cards that lead with three
numbers and disclose the other nine; Settings that saves on change instead of
20 Save buttons; Safe to Spend shown in full once; one layout partial instead
of head/header/footer in 15 views; account nicknames stored server-side so
they don't flash in and do sync to the iOS app.

## Sequencing

1. Changes 7, 5, 6 and the query fix inside 1 (safe, high impact, no
   architectural decision).
2. Change 1 in full, then 4, then measure; then 2.
3. Change 3 together with 12 (both move to real Postgres).
4. Changes 8–11 as the code shrinks.
5. Changes 13–15, verified page by page in light, dark and mobile.

## Decisions (2026-12-20)

- **Redis stays**, reworked per change 2 to speed up API reads as well as
  pages.
- **Demo mode runs the real services on PGlite** (change 3).
- **Repository tests use real Postgres in CI** (the workflow already starts
  Postgres 17) **and PGlite locally**, so local development and `npm test`
  never require a Postgres install.
