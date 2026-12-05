import { describe, expect, it } from "bun:test";
import { DateTime } from "luxon";
import { getLastSpinDayUtc, settleInactivity } from "./bankTax.ts";
import type { UserState } from "./types.ts";

const gameDay = (day: number) =>
  DateTime.fromObject(
    { year: 2026, month: 12, day },
    { zone: "UTC+7" },
  );

const userState = (overrides: Partial<UserState> = {}): UserState => ({
  displayName: "Player",
  coins: 200,
  lastDayUtc: gameDay(1).toMillis(),
  attemptCount: 1,
  lastSpinDayUtc: gameDay(1).toMillis(),
  lastTaxDayUtc: gameDay(1).toMillis(),
  ...overrides,
});

describe("getLastSpinDayUtc", () => {
  it("uses the explicit last spin date", () => {
    expect(getLastSpinDayUtc(userState())).toBe(gameDay(1).toMillis());
  });

  it("uses the legacy date when the player has spun", () => {
    expect(
      getLastSpinDayUtc(
        userState({
          lastSpinDayUtc: undefined,
          lastDayUtc: gameDay(4).toMillis(),
          attemptCount: 1,
        }),
      ),
    ).toBe(gameDay(4).toMillis());
  });

  it("does not mistake the legacy reset date for a spin on a new account", () => {
    expect(
      getLastSpinDayUtc(
        userState({
          lastSpinDayUtc: undefined,
          attemptCount: 0,
        }),
      ),
    ).toBeNull();
  });
});

describe("settleInactivity", () => {
  it("charges each elapsed day and records the settlement date", () => {
    const result = settleInactivity(userState(), gameDay(4));

    expect(result.days).toBe(3);
    expect(result.tax).toBe(14);
    expect(result.state.coins).toBe(186);
    expect(result.state.lastSpinDayUtc).toBe(gameDay(1).toMillis());
    expect(result.state.lastTaxDayUtc).toBe(gameDay(4).toMillis());
  });

  it("produces the same balance when settlement is split across views", () => {
    const once = settleInactivity(userState(), gameDay(4));
    const firstView = settleInactivity(userState(), gameDay(2));
    const secondView = settleInactivity(firstView.state, gameDay(4));

    expect(secondView.state.coins).toBe(once.state.coins);
    expect(secondView.tax + firstView.tax).toBe(once.tax);
  });

  it("does not settle twice or move the cursor backwards", () => {
    const first = settleInactivity(userState(), gameDay(4));
    const repeated = settleInactivity(first.state, gameDay(4));
    const earlier = settleInactivity(first.state, gameDay(3));

    expect(repeated.days).toBe(0);
    expect(repeated.state.coins).toBe(first.state.coins);
    expect(earlier.state.lastTaxDayUtc).toBe(gameDay(4).toMillis());
  });

  it("falls back to the legacy activity date", () => {
    const result = settleInactivity(
      userState({
        lastDayUtc: gameDay(2).toMillis(),
        lastSpinDayUtc: undefined,
        lastTaxDayUtc: undefined,
      }),
      gameDay(4),
    );

    expect(result.days).toBe(2);
    expect(result.state.lastSpinDayUtc).toBe(gameDay(2).toMillis());
  });

  it("keeps the starting balance while the player has not spun", () => {
    const result = settleInactivity(
      userState({
        coins: 100,
        lastSpinDayUtc: null,
        attemptCount: 0,
      }),
      gameDay(12),
    );

    expect(result.days).toBe(0);
    expect(result.tax).toBe(0);
    expect(result.state.coins).toBe(100);
    expect(result.state.lastSpinDayUtc).toBeNull();
  });

  it("starts counting from the first spin even if the settlement date is older", () => {
    const result = settleInactivity(
      userState({ lastSpinDayUtc: gameDay(10).toMillis() }),
      gameDay(11),
    );

    expect(result.days).toBe(1);
    expect(result.tax).toBe(4);
    expect(result.state.coins).toBe(196);
  });

  it("preserves the existing daily two-coin adjustment below 70 after a spin", () => {
    const result = settleInactivity(userState({ coins: 50 }), gameDay(2));
    expect(result.tax).toBe(-2);
    expect(result.state.coins).toBe(52);
  });
});
