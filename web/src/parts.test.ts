// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { formatTimestamp } from "./parts";

afterEach(() => vi.unstubAllEnvs());

// Timestamp request: show the date outside the reader's today, not outside the UTC day.
it("adds a date only on the older side of the reader's midnight", () => {
  vi.stubEnv("TZ", "Europe/Brussels");
  const now = new Date("2027-01-01T00:05:00Z");
  // Format the worked-out Brussels wall times in UTC to keep expectations portable across locales.
  const clock: Intl.DateTimeFormatOptions = { timeZone: "UTC", hour: "2-digit", minute: "2-digit" };
  const older = new Intl.DateTimeFormat(undefined, { ...clock, year: "numeric", month: "short", day: "numeric" });
  const today = new Intl.DateTimeFormat(undefined, clock);
  expect(formatTimestamp("2026-12-31T22:42:00.027000", now)).toBe(older.format(new Date("2026-12-31T23:42:00Z")));
  expect(formatTimestamp("2027-01-01T00:12:00+01:00", now)).toBe(today.format(new Date("2027-01-01T00:12:00Z")));
});
