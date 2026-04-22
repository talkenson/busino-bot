import { describe, expect, it } from "bun:test";
import { getSafeNumber } from "./safeNumber.ts";

describe("getSafeNumber", () => {
  it("rejects non-finite", () => {
    expect(getSafeNumber(NaN)).toEqual({ safe: false, value: 0 });
    expect(getSafeNumber(Infinity)).toEqual({ safe: false, value: 0 });
  });
  it("accepts finite", () => {
    expect(getSafeNumber(42)).toEqual({ safe: true, value: 42 });
  });
});
