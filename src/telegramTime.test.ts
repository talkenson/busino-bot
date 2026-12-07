import { expect, test } from "bun:test";
import { formatTelegramTime } from "./telegramTime.ts";

const now = Date.parse("2026-12-07T16:30:00Z");
const hour = 60 * 60 * 1000;

test("formats nearby times with separate relative time and clock tags", () => {
  const future = formatTelegramTime(now + 2 * hour, now);
  expect(future).toMatch(/format="r">через 2 часа<\/tg-time> · <tg-time[^>]+format="t">21:30<\/tg-time>/);
  expect(formatTelegramTime(now - 2 * hour, now)).toContain('format="r">2 часа назад');
  expect(formatTelegramTime(now + 24 * hour - 1, now)).toContain('format="r"');
});

test("uses a localized date and time at 24 hours or farther away", () => {
  for (const offset of [-25, -24, 24, 25]) {
    const formatted = formatTelegramTime(now + offset * hour, now);
    expect(formatted).toContain('format="dt"');
    expect(formatted).not.toContain('format="r"');
  }
});
