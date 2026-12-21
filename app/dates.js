import { dateTimeFormat } from "./intl.js";

// Shared, cached date formatting for page models and templates. Dates are
// calendar dates (YYYY-MM-DD) or ISO timestamps rendered in UTC so the
// server and every client agree on the day.
function formatter(options) {
  return dateTimeFormat("en-US", { timeZone: "UTC", ...options });
}

function toDate(value) {
  if (value == null || value === "") return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  const text = String(value);
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00Z` : text);
  return Number.isFinite(date.getTime()) ? date : null;
}

const SIX_MONTHS_MS = 183 * 24 * 60 * 60 * 1000;

/** "Dec 16"; adds the year when it is far from now in another year. */
export function shortDate(value, now = new Date()) {
  const date = toDate(value);
  if (!date) return null;
  const showYear =
    date.getUTCFullYear() !== now.getUTCFullYear() &&
    Math.abs(date.getTime() - now.getTime()) > SIX_MONTHS_MS;
  return formatter({
    month: "short",
    day: "numeric",
    ...(showYear ? { year: "numeric" } : {}),
  }).format(date);
}

/** Axis labels sized to the span: days for short ranges, months for long. */
export function axisLabels(values) {
  const dates = values.map(toDate);
  const known = dates.filter(Boolean);
  if (!known.length) return values.map((value) => String(value ?? ""));
  const spanDays = (known.at(-1).getTime() - known[0].getTime()) / 86_400_000;
  const options =
    spanDays > 370
      ? { month: "short", year: "numeric" }
      : { month: "short", day: "numeric" };
  return dates.map((date, index) =>
    date ? formatter(options).format(date) : String(values[index] ?? ""),
  );
}

const relativeTimeFormat = new Intl.RelativeTimeFormat("en-US", {
  numeric: "auto",
});

/** "just now", "3 hours ago", "yesterday", then "on Oct 13" past a week. */
export function relativeTimeLabel(value, now = new Date()) {
  const date = toDate(value);
  if (!date) return null;
  const minutes = Math.round((now.getTime() - date.getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return relativeTimeFormat.format(-minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return relativeTimeFormat.format(-hours, "hour");
  const days = Math.round(hours / 24);
  if (days < 7) return relativeTimeFormat.format(-days, "day");
  return `on ${shortDate(date, now)}`;
}

// Page headers say when data last arrived and whether a source needs a
// look. The conservative oldest-source data_as_of stays in API envelopes.
export function freshnessLabel(freshness = {}, now = new Date()) {
  const synced = relativeTimeLabel(
    freshness.last_synced_at ?? freshness.data_as_of,
    now,
  );
  if (!synced) return "Waiting for first sync";
  const attention = Number(freshness.attention_count ?? 0);
  return attention > 0
    ? `Synced ${synced} · ${attention} source${attention === 1 ? " needs" : "s need"} attention`
    : `Synced ${synced}`;
}
