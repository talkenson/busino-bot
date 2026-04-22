import { describe, expect, it } from "bun:test";
import { createSeededRandom, shuffleArray } from "./rng.ts";

describe("createSeededRandom", () => {
  it("is deterministic for same seed", () => {
    const a = createSeededRandom(42);
    const b = createSeededRandom(42);
    expect(a()).toBe(b());
    expect(a()).toBe(b());
  });
  it("returns [0,1)", () => {
    const r = createSeededRandom(1);
    for (let i = 0; i < 10; i++) {
      const v = r();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});

describe("shuffleArray", () => {
  it("keeps multiset", () => {
    const rng = createSeededRandom(99);
    const out = shuffleArray([1, 2, 3, 4], rng);
    expect([...out].sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  });
});
