import { describe, expect, it } from "bun:test";
import { getKs } from "./horse_sequence.ts";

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
