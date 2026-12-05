import { describe, expect, it } from "bun:test";
import { createSpeeds, getFinishTime, getKs } from "./horse_sequence.ts";
import { createSeededRandom } from "../rng.ts";

describe("getKs", () => {
  it("equal stakes give same k", () => {
    const stakes = { 0: 10, 1: 10, 2: 10, 3: 10 };
    const ks = getKs(stakes);
    expect(ks[0]).toBeCloseTo(ks[1], 5);
  });
  it("zero stake edge: value 0 in dict", () => {
    const stakes = { 0: 0, 1: 10, 2: 10, 3: 10 };
    const ks = getKs(stakes);
    expect(ks[1]).toBeDefined();
  });
});
describe("race finish", () => {
  it("recreates the entire field from the same race seed", () => {
    const speeds = createSpeeds(4, 3, createSeededRandom(42));
    expect(createSpeeds(4, 3, createSeededRandom(42))).toEqual(speeds);
  });

  it("uses the actual distance crossing rather than the number of samples", () => {
    expect(getFinishTime([0, 60, 60])).toBeCloseTo(2 + 40 / 60);
    expect(getFinishTime([50, 50, 0, 0])).toBe(2);
    expect(getFinishTime([10, 10])).toBe(Infinity);
  });

  it("puts the selected winner first even when generated trajectories finish together", () => {
    const originalRandom = crypto.getRandomValues.bind(crypto);
    let seed = 0;
    crypto.getRandomValues = ((array: Uint16Array) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      array[0] = seed >>> 16;
      return array;
    }) as typeof crypto.getRandomValues;

    try {
      for (let race = 1; race <= 100; race++) {
        seed = race;
        const winner = race % 4;
        const series = createSpeeds(4, winner);
        const finishes = series.map(getFinishTime);
        const first = Math.min(...finishes);
        expect(finishes[winner]).toBe(first);
        expect(finishes.filter((time) => time === first)).toHaveLength(1);
        expect(finishes.every(Number.isFinite)).toBe(true);
      }
    } finally {
      crypto.getRandomValues = originalRandom;
    }
  });
});
