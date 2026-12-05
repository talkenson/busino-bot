import { describe, expect, it } from "bun:test";
import { getMaxFrequency, getPrize, getRollsSum } from "./slotPrize.ts";

describe("getRollsSum", () => {
  it("sums stake prices for indices", () => {
    expect(getRollsSum([0, 1, 2, 3])).toBe(1 + 1 + 2 + 3);
  });
});

describe("getPrize", () => {
  it("pays the configured three-of-a-kind prizes", () => {
    expect(getPrize(3, 3, [3, 3, 3])).toBe(77);
    expect(getPrize(2, 3, [2, 2, 2])).toBe(33);
    expect(getPrize(1, 3, [1, 1, 1])).toBe(21);
    expect(getPrize(0, 3, [0, 0, 0])).toBe(15);
  });

  it("adds the pair bonus to the sum of all symbols", () => {
    expect(getPrize(3, 2, [3, 3, 0])).toBe(8 + 3 + 3 + 1);
    expect(getPrize(2, 2, [2, 2, 0])).toBe(5 + 2 + 2 + 1);
    expect(getPrize(1, 2, [1, 1, 3])).toBe(3 + 1 + 1 + 3);
    expect(getPrize(0, 2, [0, 0, 2])).toBe(3 + 1 + 1 + 2);
  });

  it("pays the symbol sum when all three symbols differ", () => {
    const rolls = [0, 1, 2];
    expect(getPrize(0, 1, rolls)).toBe(getRollsSum(rolls));
  });

  it("enumerates all outcomes and reports the expected value at each price", () => {
    const prizes: number[] = [];
    for (let value = 0; value < 64; value++) {
      const rolls = [0, 2, 4].map((shift) => ((value >> shift) & 3));
      prizes.push(getPrize(...getMaxFrequency(rolls)));
    }

    expect(prizes.reduce((sum, prize) => sum + prize, 0)).toBe(632);
    expect(prizes.reduce((sum, prize) => sum + prize, 0) / prizes.length)
      .toBe(9.875);
    expect(prizes.filter((prize) => prize === 9)).toHaveLength(0);
    expect(prizes.filter((prize) => prize < 9)).toHaveLength(42);
    expect(prizes.filter((prize) => prize > 9)).toHaveLength(22);
    expect(prizes.filter((prize) => prize === 0)).toHaveLength(0);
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
