import { describe, expect, it } from "bun:test";
import { stripFirst } from "./stripFirstArg.ts";

describe("stripFirst", () => {
  it("drops first token", () => {
    expect(stripFirst("/codegen -100")).toBe("-100");
  });
  it("empty when single word", () => {
    expect(stripFirst("/codegen")).toBe("");
  });
});
