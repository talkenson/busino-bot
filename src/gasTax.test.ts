import { describe, expect, it } from "bun:test";
import { getBankTax, getGasTax } from "./gasTax.ts";

describe("getGasTax", () => {
  it("returns int for small trade", () => {
    expect(Number.isInteger(getGasTax(5))).toBe(true);
    expect(getGasTax(5)).toBeGreaterThan(0);
  });
  it("scales for large trade", () => {
    expect(getGasTax(100)).toBeGreaterThan(getGasTax(10));
  });
});

describe("getBankTax", () => {
  it("flat -2 below 70", () => {
    expect(getBankTax(50)).toBe(-2);
  });
  it("zero in mid range", () => {
    expect(getBankTax(100)).toBe(0);
  });
  it("positive for large", () => {
    expect(getBankTax(1000)).toBeGreaterThan(0);
  });
});
