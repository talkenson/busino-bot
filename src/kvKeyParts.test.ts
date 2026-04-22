import { describe, expect, it } from "bun:test";
import { DateTime } from "luxon";
import {
  createHorsesKey,
  getCasinoHorseRevenueKey,
  getCodeKey,
  getUserKey,
} from "./kvKeyParts.ts";
import { CURRENT_KEY } from "../constants.ts";

describe("getUserKey", () => {
  it("builds 3-part key with string ids", () => {
    expect(getUserKey(-10042, 999)).toEqual([
      CURRENT_KEY,
      "-10042",
      "999",
    ]);
  });
});

describe("getCodeKey", () => {
  it("uses code-treasure prefix", () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    expect(getCodeKey(id)).toEqual([`${CURRENT_KEY}-code-treasure`, id]);
  });
});

describe("horse keys", () => {
  const dt = DateTime.fromObject(
    { year: 2026, month: 4, day: 22 },
    { zone: "UTC+7" },
  );
  it("createHorsesKey", () => {
    expect(createHorsesKey(-5, "bet", dt)).toEqual([
      `${CURRENT_KEY}-intent-horse`,
      "-5",
      "bet",
      "04-22-2026",
    ]);
  });
  it("getCasinoHorseRevenueKey", () => {
    expect(getCasinoHorseRevenueKey(10)).toEqual([
      `${CURRENT_KEY}-intent-horse`,
      "10",
      "revenue",
    ]);
  });
});
