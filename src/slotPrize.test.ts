import { describe, expect, it } from "bun:test";
import { getMaxFrequency, getPrize, getRollsSum } from "./slotPrize.ts";

describe("getRollsSum", () => {
  it("sums stake prices for indices", () => {
    expect(getRollsSum([0, 1, 2, 3])).toBe(1 + 1 + 2 + 3);
  });
});

describe("getPrize (casino, not redeem)", () => {
  it("777 jackpot (seven = index 3)", () => {
    const rolls = [3, 3, 3];
    expect(getPrize(3, 3, rolls, false)).toBe(77);
  });
  it("otherwise subtracts 3 from roll sum", () => {
    const rolls = [0, 1, 2];
    const sum = 1 + 1 + 2;
    expect(getPrize(0, 1, rolls, false)).toBe(sum - 3);
  });
});

describe("getMaxFrequency", () => {
  it("finds mode", () => {
    const [k, n, r] = getMaxFrequency([1, 1, 1, 0]);
    expect(n).toBe(3);
    expect(k).toBe(1);
    expect(r).toEqual([1, 1, 1, 0]);
  });
});
