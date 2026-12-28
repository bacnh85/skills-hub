import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeTimeZone,
  isValidTimeZone,
  resolveTimeZone,
  browserTimeZone,
  parseUtcTimestamp,
  formatTzOffset,
  formatTzLabel,
  formatTime,
  formatTimeTooltip,
  listTimeZones,
} from "../public/time.js";

test("normalizeTimeZone and isValidTimeZone handle canonical casing, UTC aliases, and invalid values", () => {
  assert.equal(normalizeTimeZone("UTC"), "UTC");
  assert.equal(normalizeTimeZone("utc"), "UTC");
  assert.equal(normalizeTimeZone("Etc/UTC"), "UTC");
  assert.equal(normalizeTimeZone("GMT"), "UTC");
  assert.equal(normalizeTimeZone("Etc/GMT"), "UTC");
  assert.equal(normalizeTimeZone("asia/tokyo"), "Asia/Tokyo");
  assert.equal(normalizeTimeZone("asia/ho_chi_minh"), "Asia/Ho_Chi_Minh");
  assert.equal(normalizeTimeZone("  Europe/Berlin  "), "Europe/Berlin");
  assert.equal(normalizeTimeZone("Asia/Kolkata"), "Asia/Kolkata");
  assert.equal(normalizeTimeZone(":Asia/Tokyo", { allowPosixColon: true }), "Asia/Tokyo");
  assert.equal(normalizeTimeZone(":Asia/Tokyo"), null);

  assert.equal(normalizeTimeZone(""), null);
  assert.equal(normalizeTimeZone("   "), null);
  assert.equal(normalizeTimeZone("Mars/Olympus_Mons"), null);
  assert.equal(normalizeTimeZone(null as any), null);
  assert.equal(normalizeTimeZone(undefined as any), null);
  assert.equal(normalizeTimeZone("a".repeat(101)), null);

  assert.equal(isValidTimeZone("UTC"), true);
  assert.equal(isValidTimeZone("Asia/Ho_Chi_Minh"), true);
  assert.equal(isValidTimeZone("America/New_York"), true);
  assert.equal(isValidTimeZone("Mars/Olympus_Mons"), false);
  assert.equal(isValidTimeZone(""), false);
});

test("resolveTimeZone handles null, auto, casing, and invalid fallback", () => {
  const local = normalizeTimeZone(browserTimeZone()) ?? "UTC";
  assert.equal(resolveTimeZone(null), local);
  assert.equal(resolveTimeZone("auto"), local);
  assert.equal(resolveTimeZone("AUTO"), local);
  assert.equal(resolveTimeZone("Mars/Olympus_Mons"), local);
  assert.equal(resolveTimeZone("asia/tokyo"), "Asia/Tokyo");
  assert.equal(resolveTimeZone("Etc/UTC"), "UTC");
});

test("parseUtcTimestamp handles SQLite UTC, ISO-8601 (with and without Z), epoch ms, Date, and empties", () => {
  const sq = parseUtcTimestamp("2026-07-15 12:30:45");
  assert.ok(sq instanceof Date);
  assert.equal(sq.toISOString(), "2026-07-15T12:30:45.000Z");

  const sqFrac = parseUtcTimestamp("2026-07-15 12:30:45.123");
  assert.equal(sqFrac?.toISOString(), "2026-07-15T12:30:45.123Z");

  // Timezone-less ISO-8601 must parse as UTC, never browser local time
  const isoNoZ = parseUtcTimestamp("2026-07-15T12:30:45");
  assert.equal(isoNoZ?.toISOString(), "2026-07-15T12:30:45.000Z");

  const isoNoZFrac = parseUtcTimestamp("2026-07-15T12:30:45.500");
  assert.equal(isoNoZFrac?.toISOString(), "2026-07-15T12:30:45.500Z");

  const midnight = parseUtcTimestamp("2026-01-01 00:00:00");
  assert.equal(midnight?.toISOString(), "2026-01-01T00:00:00.000Z");

  const iso = parseUtcTimestamp("2026-07-15T12:30:45.000Z");
  assert.equal(iso?.toISOString(), "2026-07-15T12:30:45.000Z");

  const dateOnly = parseUtcTimestamp("2026-07-15");
  assert.equal(dateOnly?.toISOString(), "2026-07-15T00:00:00.000Z");

  const fromMs = parseUtcTimestamp(Date.UTC(2026, 6, 15, 12, 30, 45));
  assert.equal(fromMs?.toISOString(), "2026-07-15T12:30:45.000Z");

  const fromDate = parseUtcTimestamp(new Date("2026-07-15T12:30:45Z"));
  assert.equal(fromDate?.toISOString(), "2026-07-15T12:30:45.000Z");

  assert.equal(parseUtcTimestamp(null), null);
  assert.equal(parseUtcTimestamp(undefined), null);
  assert.equal(parseUtcTimestamp(""), null);
  assert.equal(parseUtcTimestamp("not-a-date"), null);
  assert.equal(parseUtcTimestamp(NaN), null);
});

test("formatTime converts UTC timestamps accurately across zones, offsets, DST, and midnight", () => {
  // UTC
  assert.equal(formatTime("2026-07-15 12:30:45", "UTC", "full"), "2026-07-15 12:30:45");
  assert.equal(formatTime("2026-07-15 12:30:45", "UTC", "minute"), "2026-07-15 12:30");
  assert.equal(formatTime("2026-07-15 12:30:45", "UTC", "short"), "07-15 12:30");
  assert.equal(formatTime("2026-07-15 12:30:45", "UTC", "date"), "2026-07-15");

  // Positive whole-hour offset (UTC+7), crosses date boundary
  assert.equal(formatTime("2026-07-15 18:30:45", "Asia/Ho_Chi_Minh", "full"), "2026-07-16 01:30:45");
  assert.equal(formatTime("2026-07-15 18:30:45", "Asia/Ho_Chi_Minh", "date"), "2026-07-16");

  // Half-hour offset (UTC+5:30)
  assert.equal(formatTime("2026-07-15 12:30:45", "Asia/Kolkata", "full"), "2026-07-15 18:00:45");

  // DST: America/New_York is UTC-5 in January and UTC-4 in July
  assert.equal(formatTime("2026-01-15 17:00:00", "America/New_York", "full"), "2026-01-15 12:00:00");
  assert.equal(formatTime("2026-07-15 16:00:00", "America/New_York", "full"), "2026-07-15 12:00:00");

  // Midnight MUST render as 00:xx:xx, never 24:xx:xx
  assert.equal(formatTime("2026-01-01 00:05:09", "UTC", "full"), "2026-01-01 00:05:09");
  assert.equal(formatTime("2026-07-15 17:00:00", "Asia/Ho_Chi_Minh", "full"), "2026-07-16 00:00:00");

  // Invalid / empty timestamp passthrough
  assert.equal(formatTime(null, "UTC"), "");
  assert.equal(formatTime("not-a-date", "UTC"), "not-a-date");

  // Invalid timezone falls back gracefully without throwing
  const fallback = formatTime("2026-07-15 12:30:45", "Mars/Olympus_Mons", "full");
  assert.match(fallback, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test("formatTzOffset, formatTzLabel, and formatTimeTooltip handle UTC aliases and DST transitions", () => {
  assert.equal(formatTzOffset("UTC", new Date("2026-07-15T12:00:00Z")), "UTC");
  assert.equal(formatTzOffset("Asia/Ho_Chi_Minh", new Date("2026-07-15T12:00:00Z")), "UTC+7");
  assert.equal(formatTzOffset("Asia/Kolkata", new Date("2026-07-15T12:00:00Z")), "UTC+5:30");
  assert.equal(formatTzOffset("America/New_York", new Date("2026-01-15T12:00:00Z")), "UTC-5");
  assert.equal(formatTzOffset("America/New_York", new Date("2026-07-15T12:00:00Z")), "UTC-4");

  // UTC aliases normalize cleanly to "UTC"; Europe/London keeps its name even in winter
  assert.equal(formatTzLabel("UTC", new Date("2026-07-15T12:00:00Z")), "UTC");
  assert.equal(formatTzLabel("Etc/UTC", new Date("2026-07-15T12:00:00Z")), "UTC");
  assert.equal(formatTzLabel("GMT", new Date("2026-07-15T12:00:00Z")), "UTC");
  assert.equal(formatTzLabel("utc", new Date("2026-07-15T12:00:00Z")), "UTC");
  assert.equal(formatTzLabel("Europe/London", new Date("2026-01-15T12:00:00Z")), "Europe/London (UTC)");
  assert.equal(formatTzLabel("Europe/London", new Date("2026-07-15T12:00:00Z")), "Europe/London (UTC+1)");
  assert.equal(formatTzLabel("Asia/Ho_Chi_Minh", new Date("2026-07-15T12:00:00Z")), "Asia/Ho_Chi_Minh (UTC+7)");

  assert.equal(formatTimeTooltip("2026-07-15 12:30:45", "UTC"), "2026-07-15 12:30:45 UTC");
  assert.equal(
    formatTimeTooltip("2026-07-15 12:30:45", "Asia/Ho_Chi_Minh"),
    "2026-07-15 19:30:45 UTC+7 (UTC: 2026-07-15 12:30:45)",
  );
  // DST tooltips
  assert.equal(
    formatTimeTooltip("2026-01-15 17:00:00", "America/New_York"),
    "2026-01-15 12:00:00 UTC-5 (UTC: 2026-01-15 17:00:00)",
  );
  assert.equal(
    formatTimeTooltip("2026-07-15 16:00:00", "America/New_York"),
    "2026-07-15 12:00:00 UTC-4 (UTC: 2026-07-15 16:00:00)",
  );
  assert.equal(
    formatTimeTooltip("2026-01-15 12:00:00", "Europe/London"),
    "2026-01-15 12:00:00 UTC",
  );
  assert.equal(
    formatTimeTooltip("2026-07-15 12:00:00", "Europe/London"),
    "2026-07-15 13:00:00 UTC+1 (UTC: 2026-07-15 12:00:00)",
  );
  assert.equal(formatTimeTooltip(null, "UTC"), "");
});

test("listTimeZones normalizes aliases/casing and avoids duplicates", () => {
  const zones = listTimeZones("asia/tokyo");
  assert.ok(zones.includes("UTC"));
  assert.ok(zones.includes("Asia/Tokyo"));
  assert.ok(!zones.includes("asia/tokyo"));
  assert.equal(zones.length, new Set(zones.map((z: string) => z.toLowerCase())).size);

  const utcZones = listTimeZones("utc");
  assert.ok(utcZones.includes("UTC"));
  assert.ok(!utcZones.includes("utc"));
  assert.equal(utcZones.length, new Set(utcZones.map((z: string) => z.toLowerCase())).size);
});
