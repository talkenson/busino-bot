import { describe, expect, it } from "bun:test";
import { DateTime } from "luxon";
import { getDaysBetween, getDateFromMillis } from "./dayMath.ts";

describe("getDaysBetween", () => {
  it("zero for same calendar day in zone", () => {
    const d = DateTime.fromObject(
      { year: 2026, month: 1, day: 15 },
      { zone: "UTC+7" },
    );
    expect(getDaysBetween(d, d)).toBe(0);
  });
  it("full days difference", () => {
    const a = DateTime.fromObject({ year: 2026, month: 1, day: 10 }, { zone: "UTC+7" });
    const b = DateTime.fromObject({ year: 2026, month: 1, day: 15 }, { zone: "UTC+7" });
    expect(getDaysBetween(b, a)).toBe(5);
  });
});

describe("getDateFromMillis", () => {
  it("round-trips a fixed instant in UTC+7", () => {
    const ms = DateTime.fromObject(
      { year: 2026, month: 6, day: 1, hour: 12 },
      { zone: "UTC+7" },
    ).toMillis();
    const dt = getDateFromMillis(ms);
    expect(dt.setZone("UTC+7").day).toBe(1);
  });
});
