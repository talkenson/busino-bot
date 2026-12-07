import { describe, expect, it } from "bun:test";
import { DateTime } from "luxon";
import {
  claimSlotAttempt,
  getSlotLimits,
  redeemSlotWindow,
  resetSlotQuota,
  SLOT_WEEK_LIMIT,
  SLOT_WINDOW_LIMIT,
} from "./slotQuota.ts";
import type { SlotQuota, UserState } from "./types.ts";

const millis = (date: string) =>
  DateTime.fromISO(date, { zone: "UTC+7" }).toMillis();
const monday = millis("2026-12-07T18:00");
const hour = 60 * 60 * 1000;
const week = 7 * 24 * hour;
const user = (quota?: SlotQuota): UserState => ({
  displayName: "Player",
  coins: 100,
  slotQuota: quota,
});
const spend = (state: UserState, now: number): UserState => {
  const result = claimSlotAttempt(state, now);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("Expected an available attempt");
  return { ...state, slotQuota: result.quota };
};
const fullWindow = (now = monday) => {
  let state = user();
  for (let i = 0; i < SLOT_WINDOW_LIMIT; i++) state = spend(state, now);
  return state;
};

describe("slot quota", () => {
  it("starts the five-hour window with the first spin and resets at its boundary", () => {
    const fresh = user();
    expect(getSlotLimits(fresh, monday).windowResetsAt).toBeNull();
    expect(getSlotLimits(fresh, monday).weekResetsAt).toBeNull();
    expect(getSlotLimits(fresh, monday).weekRemaining).toBe(SLOT_WEEK_LIMIT);
    const state = fullWindow();
    expect(getSlotLimits(state, monday + hour).nextSpinAt).toBe(monday + 5 * hour);
    expect(claimSlotAttempt(state, monday + 5 * hour - 1).ok).toBe(false);
    const reopened = getSlotLimits(state, monday + 5 * hour);
    expect(reopened.windowRemaining).toBe(6);
    expect(reopened.windowResetsAt).toBeNull();
    expect(reopened.weekRemaining).toBe(26);
    const next = spend(state, monday + 7 * hour);
    expect(next.slotQuota?.windowStartedAt).toBe(monday + 7 * hour);
  });

  it("limits the whole week to 32 successful spins", () => {
    let state = user();
    for (let i = 0; i < SLOT_WEEK_LIMIT; i++) {
      state = spend(state, monday + Math.floor(i / 6) * 5 * hour);
    }
    const limits = getSlotLimits(state, monday + 25 * hour);
    expect(limits.weekRemaining).toBe(0);
    expect(limits.nextSpinAt).toBe(monday + week);
    expect(claimSlotAttempt(state, monday + 30 * hour).ok).toBe(false);
    expect(getSlotLimits(state, monday + week).weekRemaining).toBe(32);
  });

  it("allows only three spins in a reopened window when three remain for the week", () => {
    let state = user();
    for (let i = 0; i < SLOT_WEEK_LIMIT - 3; i++) {
      state = spend(state, monday + Math.floor(i / SLOT_WINDOW_LIMIT) * 5 * hour);
    }

    const windowReset = monday + 25 * hour;
    const resetLimits = getSlotLimits(state, windowReset);
    expect(resetLimits.windowRemaining).toBe(6);
    expect(resetLimits.weekRemaining).toBe(3);
    for (let i = 0; i < 3; i++) state = spend(state, windowReset);

    const fourth = claimSlotAttempt(state, windowReset);
    expect(fourth.ok).toBe(false);
    expect(fourth.limits.windowRemaining).toBe(3);
    expect(fourth.limits.weekRemaining).toBe(0);
    expect(fourth.limits.nextSpinAt).toBe(monday + week);
  });

  it("spends regular attempts before bonuses and preserves individual expiry", () => {
    const fresh = user({
      ...resetSlotQuota(user(), monday, "all"),
      bonusExpiresAt: [monday + 5 * hour],
    });
    const state = spend(fresh, monday + hour);
    expect(state.slotQuota?.bonusExpiresAt).toEqual([monday + 5 * hour]);
    expect(state.slotQuota?.windowUsed).toBe(1);
    expect(state.slotQuota?.windowStartedAt).toBe(monday + hour);
    const updated = user({
      ...state.slotQuota!,
      bonusExpiresAt: [monday + 5 * hour, monday + 7 * hour],
    });
    expect(getSlotLimits(updated, monday + 5 * hour).bonusRemaining).toBe(1);
    expect(getSlotLimits(updated, monday + 7 * hour).bonusRemaining).toBe(0);
    expect(fresh.slotQuota?.windowStartedAt).toBeNull();
  });

  it("uses the nearest-expiring bonus beyond the short quota and counts it weekly", () => {
    const second = user({
      ...fullWindow().slotQuota!,
      bonusExpiresAt: [monday + 6 * hour, monday + 7 * hour],
    });
    const result = claimSlotAttempt(second, monday + 3 * hour);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quota.windowUsed).toBe(6);
    expect(result.quota.bonusExpiresAt).toEqual([monday + 7 * hour]);
    expect(result.limits.weekRemaining).toBe(25);
    expect(second.slotQuota?.bonusExpiresAt).toHaveLength(2);
  });

  it("redeems the five-hour window to half or full without restarting either timer", () => {
    const now = monday + hour;
    for (const [remaining, target] of [[0, 3], [1, 3], [2, 3], [3, 6], [4, 6], [5, 6], [6, 6]]) {
      const state = user({
        ...fullWindow().slotQuota!,
        windowUsed: 6 - remaining,
        bonusExpiresAt: [monday + 2 * hour],
      });
      const { quota, restored } = redeemSlotWindow(state, now);
      expect(restored).toBe(target - remaining);
      expect(getSlotLimits(user(quota), now).windowRemaining).toBe(target);
      expect(quota).toEqual({ ...state.slotQuota!, windowUsed: 6 - target });
      expect(state.slotQuota!.windowUsed).toBe(6 - remaining);
    }
  });

  it("uses the configured window and rounds its halfway point up", () => {
    const state = fullWindow();
    const policy = { windowLimit: 5, weekLimit: 32 };
    const partial = redeemSlotWindow(state, monday, policy);
    expect(partial.restored).toBe(3);
    expect(getSlotLimits(user(partial.quota), monday, policy).windowRemaining).toBe(3);
    const full = redeemSlotWindow(user(partial.quota), monday, policy);
    expect(full.restored).toBe(2);
    expect(getSlotLimits(user(full.quota), monday, policy).windowRemaining).toBe(5);
  });

  it("keeps a short window across the weekly reset and accounts for bonus expiry", () => {
    const sunday = millis("2026-12-13T23:00");
    const reset = millis("2026-12-14T00:00");
    const exhausted = fullWindow(sunday);
    const quota = {
      ...exhausted.slotQuota!,
      weekStartedAt: reset - week,
      weekUsed: 32,
    };
    expect(getSlotLimits(user(quota), sunday).nextSpinAt).toBe(sunday + 5 * hour);
    expect(getSlotLimits(user({ ...quota, bonusExpiresAt: [reset] }), sunday).nextSpinAt)
      .toBe(sunday + 5 * hour);
    expect(getSlotLimits(user({ ...quota, bonusExpiresAt: [reset + hour] }), sunday).nextSpinAt)
      .toBe(reset);
    const atReset = getSlotLimits(user(quota), reset);
    expect(atReset.weekRemaining).toBe(32);
    expect(atReset.weekResetsAt).toBeNull();
    expect(atReset.windowRemaining).toBe(0);
    expect(atReset.nextSpinAt).toBe(sunday + 5 * hour);
  });

  it("waits for the week even when the short window reopens earlier", () => {
    const sunday = millis("2026-12-13T10:00");
    const quota = { ...fullWindow(sunday).slotQuota!, weekUsed: 32 };
    expect(getSlotLimits(user(quota), sunday).nextSpinAt)
      .toBe(sunday + week);
  });

  it("carries remaining legacy bonuses once until their old midnight deadline", () => {
    const day = millis("2026-12-07T00:00");
    const legacy: UserState = {
      ...user(),
      lastDayUtc: day,
      attemptCount: Number(Bun.env.ATTEMPTS_LIMIT ?? 3) + 1,
      extraAttempts: 3,
    };
    const limits = getSlotLimits(legacy, monday);
    expect(limits.windowRemaining).toBe(6);
    expect(limits.weekRemaining).toBe(32);
    expect(limits.bonusRemaining).toBe(2);
    const saved = spend(legacy, monday);
    expect(saved.slotQuota?.bonusExpiresAt).toEqual([day + 24 * hour, day + 24 * hour]);
    expect(getSlotLimits(saved, monday).bonusRemaining).toBe(2);
    expect(getSlotLimits(saved, day + 24 * hour).bonusRemaining).toBe(0);
    expect(getSlotLimits(legacy, day + 24 * hour).bonusRemaining).toBe(0);
  });

  it("resets selected quotas while preserving active bonuses and the source state", () => {
    const state = user({
      ...fullWindow().slotQuota!,
      weekUsed: 32,
      bonusExpiresAt: [monday - 1, monday + hour],
    });
    const resetWindow = resetSlotQuota(state, monday, "window");
    expect(resetWindow.windowStartedAt).toBeNull();
    expect(resetWindow.windowUsed).toBe(0);
    expect(resetWindow.weekUsed).toBe(32);
    const resetWeek = resetSlotQuota(state, monday, "week");
    expect(resetWeek.windowStartedAt).toBe(monday);
    expect(resetWeek.windowUsed).toBe(6);
    expect(resetWeek.weekStartedAt).toBeNull();
    expect(resetWeek.weekUsed).toBe(0);
    const resetAll = resetSlotQuota(state, monday, "all");
    expect(resetAll.windowStartedAt).toBeNull();
    expect(resetAll.windowUsed).toBe(0);
    expect(resetAll.weekStartedAt).toBeNull();
    expect(resetAll.weekUsed).toBe(0);
    expect(resetAll.bonusExpiresAt).toEqual([monday + hour]);
    expect(state.slotQuota?.windowUsed).toBe(6);
    expect(state.slotQuota?.weekUsed).toBe(32);
  });

  it("applies changed limits to the usage already recorded", () => {
    const state = user({ ...fullWindow().slotQuota!, weekUsed: 30 });
    const raised = getSlotLimits(state, monday, { windowLimit: 8, weekLimit: 35 });
    expect(raised.windowLimit).toBe(8);
    expect(raised.weekLimit).toBe(35);
    expect(raised.windowRemaining).toBe(2);
    expect(raised.weekRemaining).toBe(5);
    expect(raised.nextSpinAt).toBeNull();
    const claim = claimSlotAttempt(state, monday, { windowLimit: 8, weekLimit: 35 });
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;
    expect(claim.quota.windowUsed).toBe(7);
    expect(claim.quota.weekUsed).toBe(31);
    const lowered = getSlotLimits(state, monday, { windowLimit: 4, weekLimit: 20 });
    expect(lowered.windowUsed).toBe(6);
    expect(lowered.weekUsed).toBe(30);
    expect(lowered.windowRemaining).toBe(0);
    expect(lowered.weekRemaining).toBe(0);
    expect(lowered.nextSpinAt).toBe(monday + week);
    expect(claimSlotAttempt(state, monday, { windowLimit: 4, weekLimit: 20 }).ok)
      .toBe(false);
    expect(state.slotQuota?.windowUsed).toBe(6);
    expect(state.slotQuota?.weekUsed).toBe(30);
  });

  it("gives players separate seven-day windows from their first successful spin", () => {
    const first = spend(user(), monday);
    const otherStart = monday + 26 * hour;
    const second = spend(user(), otherStart);
    expect(getSlotLimits(first, otherStart).weekResetsAt).toBe(monday + week);
    expect(getSlotLimits(second, otherStart).weekResetsAt).toBe(otherStart + week);
    const nextMonday = millis("2026-12-14T00:00");
    expect(getSlotLimits(first, nextMonday).weekRemaining).toBe(31);
    expect(getSlotLimits(second, nextMonday).weekRemaining).toBe(31);
    expect(first.slotQuota?.weekStartedAt).toBe(monday);
  });

  it("opens a new week only on a successful spin after a long break", () => {
    const original = spend(user(), monday);
    const later = monday + 4 * week;
    const before = structuredClone(original);
    expect(getSlotLimits(original, monday + week - 1).weekRemaining).toBe(31);
    expect(getSlotLimits(original, monday + week).weekResetsAt).toBeNull();
    expect(getSlotLimits(original, later).weekResetsAt).toBeNull();
    const bonus = user(redeemSlotWindow(original, later).quota);
    expect(bonus.slotQuota?.weekStartedAt).toBeNull();
    expect(bonus.slotQuota?.weekUsed).toBe(0);
    const renewed = spend(bonus, later + hour);
    expect(renewed.slotQuota?.weekStartedAt).toBe(later + hour);
    expect(getSlotLimits(renewed, later + hour).weekResetsAt).toBe(later + hour + week);
    expect(original).toEqual(before);
  });

  it("starts a renewed week on a bonus spin while the short window remains full", () => {
    const start = monday + week - hour;
    const quota = {
      ...fullWindow(start).slotQuota!,
      weekStartedAt: monday,
      weekUsed: 32,
      bonusExpiresAt: [monday + week + hour],
    };
    const renewed = spend(user(quota), monday + week);
    expect(renewed.slotQuota?.windowStartedAt).toBe(start);
    expect(renewed.slotQuota?.windowUsed).toBe(6);
    expect(renewed.slotQuota?.weekStartedAt).toBe(monday + week);
    expect(renewed.slotQuota?.weekUsed).toBe(1);
    expect(renewed.slotQuota?.bonusExpiresAt).toEqual([]);
  });

  it("keeps a saved calendar-week anchor until its own seven days expire", () => {
    const oldMonday = millis("2026-12-07T00:00");
    const saved = user({
      windowStartedAt: null,
      windowUsed: 0,
      weekStartedAt: oldMonday,
      weekUsed: 17,
      bonusExpiresAt: [],
    });
    expect(getSlotLimits(saved, oldMonday + week - 1).weekRemaining).toBe(15);
    expect(getSlotLimits(saved, oldMonday + week - 1).weekResetsAt).toBe(oldMonday + week);
    expect(getSlotLimits(saved, oldMonday + week).weekRemaining).toBe(32);
    expect(getSlotLimits(saved, oldMonday + week).weekResetsAt).toBeNull();
  });

  it("uses the global reset version to reopen only the weekly quota", () => {
    const state = user({
      ...fullWindow().slotQuota!,
      weekUsed: 32,
      bonusExpiresAt: [monday + hour],
    });
    const policy = { windowLimit: 6, weekLimit: 32, weekResetVersion: "reset-1" };
    const reset = getSlotLimits(state, monday, policy);
    expect(reset.weekRemaining).toBe(32);
    expect(reset.weekResetsAt).toBeNull();
    expect(reset.windowRemaining).toBe(0);
    expect(reset.bonusRemaining).toBe(1);
    expect(reset.nextSpinAt).toBeNull();
    const bonus = redeemSlotWindow(state, monday, policy).quota;
    expect(bonus.weekResetVersion).toBe("reset-1");
    expect(bonus.weekStartedAt).toBeNull();
    expect(bonus.windowUsed).toBe(3);
    const result = claimSlotAttempt(state, monday, policy);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quota.weekStartedAt).toBe(monday);
    expect(result.quota.weekUsed).toBe(1);
    expect(result.quota.weekResetVersion).toBe("reset-1");
    expect(getSlotLimits(user(result.quota), monday, policy).weekRemaining).toBe(31);
    expect(state.slotQuota?.weekUsed).toBe(32);
  });

  it("treats missing and null reset versions alike before a global reset", () => {
    const state = fullWindow();
    expect(state.slotQuota?.weekResetVersion).toBeNull();
    const saved = user({ ...state.slotQuota!, weekResetVersion: undefined });
    expect(getSlotLimits(saved, monday, {
      windowLimit: 6,
      weekLimit: 32,
      weekResetVersion: null,
    }).weekRemaining).toBe(26);
    expect(getSlotLimits(state, monday).weekRemaining).toBe(26);
    const reset = resetSlotQuota(saved, monday, "window", {
      windowLimit: 6,
      weekLimit: 32,
      weekResetVersion: "reset-1",
    });
    expect(reset.weekResetVersion).toBe("reset-1");
    expect(reset.weekStartedAt).toBeNull();
    expect(reset.weekUsed).toBe(0);
  });

  it("reopens both windows once per full reset while preserving active bonuses", () => {
    const saved = user({
      ...fullWindow().slotQuota!,
      weekUsed: 32,
      bonusExpiresAt: [monday - 1, monday + 3 * hour],
    });
    const policy = { windowLimit: 6, weekLimit: 32, allResetVersion: "full-reset-1" };
    const limits = getSlotLimits(saved, monday + hour, policy);
    expect(limits.windowRemaining).toBe(6);
    expect(limits.weekRemaining).toBe(32);
    expect(limits.windowResetsAt).toBeNull();
    expect(limits.weekResetsAt).toBeNull();
    expect(limits.bonusRemaining).toBe(1);

    const first = claimSlotAttempt(saved, monday + 2 * hour, policy);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.quota.windowStartedAt).toBe(monday + 2 * hour);
    expect(first.quota.weekStartedAt).toBe(monday + 2 * hour);
    expect(first.quota.allResetVersion).toBe("full-reset-1");
    expect(first.quota.bonusExpiresAt).toEqual([monday + 3 * hour]);
    const after = getSlotLimits(user(first.quota), monday + 2 * hour, policy);
    expect(after.windowRemaining).toBe(5);
    expect(after.weekRemaining).toBe(31);

    const nextReset = getSlotLimits(user(first.quota), monday + 2 * hour, {
      ...policy,
      allResetVersion: "full-reset-2",
    });
    expect(nextReset.windowRemaining).toBe(6);
    expect(nextReset.weekRemaining).toBe(32);
    expect(saved.slotQuota?.windowUsed).toBe(6);
    expect(saved.slotQuota?.weekUsed).toBe(32);
  });

  it("keeps legacy quotas until the first full reset", () => {
    const old = user({
      windowStartedAt: monday,
      windowUsed: 4,
      weekStartedAt: monday,
      weekUsed: 19,
      bonusExpiresAt: [],
    });
    const limits = getSlotLimits(old, monday, {
      windowLimit: 6,
      weekLimit: 32,
      allResetVersion: null,
    });
    expect(limits.windowRemaining).toBe(2);
    expect(limits.weekRemaining).toBe(13);
    const normalized = resetSlotQuota(old, monday, "window");
    expect(normalized.allResetVersion).toBeNull();
    expect(normalized.weekUsed).toBe(19);
  });
});
