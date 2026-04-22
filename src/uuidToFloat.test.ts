import { describe, expect, it } from "bun:test";
import { uuidToFloat } from "./uuidToFloat.ts";

describe("uuidToFloat", () => {
  it("parses first 12 hex digits after un-dash", () => {
    const u = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const hex = u.replace(/-/g, "").substring(0, 12);
    expect(uuidToFloat(u)).toBe(parseInt(hex, 16));
  });
});
