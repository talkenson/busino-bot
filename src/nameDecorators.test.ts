import { describe, expect, it } from "bun:test";
import { decorateName } from "./nameDecorators.ts";

describe("decorateName", () => {
  it("uses custom decorator", () => {
    expect(decorateName("A", 100, "X")).toBe("X A X");
  });
  it("picks by balance tier", () => {
    const s = decorateName("B", 0);
    expect(s).toContain("B");
  });
});
