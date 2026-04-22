import { describe, expect, it } from "bun:test";
import { plural } from "./ruPlural.ts";

describe("plural", () => {
  it("Russian cases", () => {
    expect(plural(1, ["попытка", "попытки", "попыток"])).toBe("попытка");
    expect(plural(2, ["попытка", "попытки", "попыток"])).toBe("попытки");
    expect(plural(5, ["попытка", "попытки", "попыток"])).toBe("попыток");
    expect(plural(11, ["попытка", "попытки", "попыток"])).toBe("попыток");
  });
  it("include number", () => {
    expect(plural(3, ["день", "дня", "дней"], true)).toBe("3 дня");
  });
});
