import { getDateFromMillis } from "./dayMath.ts";
import type { SlotQuota, UserState } from "./types.ts";

export const SLOT_WINDOW_HOURS = 5;
export const SLOT_WINDOW_LIMIT = 6;
export const SLOT_WEEK_LIMIT = 32;

const windowMillis = SLOT_WINDOW_HOURS * 60 * 60 * 1000;
const weekMillis = 7 * 24 * 60 * 60 * 1000;
const configuredLegacyLimit = Number.parseInt(Bun.env.ATTEMPTS_LIMIT || "3", 10);
const legacyLimit = configuredLegacyLimit > 0 ? configuredLegacyLimit : 3;

export type SlotQuotaPolicy = {
  windowLimit: number;
  weekLimit: number;
  weekResetVersion?: string | null;
  allResetVersion?: string | null;
};

const defaultPolicy: SlotQuotaPolicy = {
  windowLimit: SLOT_WINDOW_LIMIT,
  weekLimit: SLOT_WEEK_LIMIT,
};

export type SlotLimits = {
  windowLimit: number;
  weekLimit: number;
  windowUsed: number;
  weekUsed: number;
  windowRemaining: number;
  weekRemaining: number;
  bonusRemaining: number;
  windowResetsAt: number | null;
  weekResetsAt: number | null;
  nextSpinAt: number | null;
};

const getQuota = (
  user: UserState,
  now: number,
  policy: SlotQuotaPolicy,
): SlotQuota => {
  const weekResetVersion = policy.weekResetVersion ?? null;
  const allResetVersion = policy.allResetVersion ?? null;
  const saved = user.slotQuota;
  if (!saved) {
    const oldBonusExpiry = user.lastDayUtc === undefined
      ? 0
      : getDateFromMillis(user.lastDayUtc).startOf("day").plus({ days: 1 }).toMillis();
    const usedBonus = Math.max(0, (user.attemptCount ?? 0) - legacyLimit);
    const remainingBonus = oldBonusExpiry > now
      ? Math.max(0, (user.extraAttempts ?? 0) - usedBonus)
      : 0;
    return {
      windowStartedAt: null,
      windowUsed: 0,
      weekStartedAt: null,
      weekUsed: 0,
      weekResetVersion,
      allResetVersion,
      bonusExpiresAt: Array(remainingBonus).fill(oldBonusExpiry),
    };
  }

  const sameAllReset = (saved.allResetVersion ?? null) === allResetVersion;
  const windowActive = sameAllReset && saved.windowStartedAt !== null &&
    now < saved.windowStartedAt + windowMillis;
  const weekActive = sameAllReset && saved.weekStartedAt !== null &&
    now < saved.weekStartedAt + weekMillis &&
    (saved.weekResetVersion ?? null) === weekResetVersion;
  return {
    windowStartedAt: windowActive ? saved.windowStartedAt : null,
    windowUsed: windowActive ? saved.windowUsed : 0,
    weekStartedAt: weekActive ? saved.weekStartedAt : null,
    weekUsed: weekActive ? saved.weekUsed : 0,
    weekResetVersion,
    allResetVersion,
    bonusExpiresAt: saved.bonusExpiresAt
      .filter((expiry) => expiry > now)
      .sort((a, b) => a - b),
  };
};

const getLimits = (
  quota: SlotQuota,
  now: number,
  policy: SlotQuotaPolicy,
): SlotLimits => {
  const windowRemaining = Math.max(0, policy.windowLimit - quota.windowUsed);
  const weekRemaining = Math.max(0, policy.weekLimit - quota.weekUsed);
  const windowResetsAt = quota.windowStartedAt === null
    ? null
    : quota.windowStartedAt + windowMillis;
  const weekResetsAt = quota.weekStartedAt === null
    ? null
    : quota.weekStartedAt + weekMillis;
  let nextSpinAt: number | null = null;

  if (weekRemaining === 0 || windowRemaining + quota.bonusExpiresAt.length === 0) {
    const afterWeekReset = weekRemaining === 0 ? (weekResetsAt ?? now) : now;
    const windowAvailable = windowRemaining > 0 ||
      windowResetsAt === null || windowResetsAt <= afterWeekReset;
    const bonusAvailable = quota.bonusExpiresAt.some((expiry) => expiry > afterWeekReset);
    nextSpinAt = windowAvailable || bonusAvailable
      ? afterWeekReset
      : (windowResetsAt ?? afterWeekReset);
  }

  return {
    windowLimit: policy.windowLimit,
    weekLimit: policy.weekLimit,
    windowUsed: quota.windowUsed,
    weekUsed: quota.weekUsed,
    windowRemaining,
    weekRemaining,
    bonusRemaining: quota.bonusExpiresAt.length,
    windowResetsAt,
    weekResetsAt,
    nextSpinAt,
  };
};

export const getSlotLimits = (
  user: UserState,
  now: number,
  policy = defaultPolicy,
): SlotLimits => getLimits(getQuota(user, now, policy), now, policy);

export const claimSlotAttempt = (
  user: UserState,
  now: number,
  policy = defaultPolicy,
):
  | { ok: true; quota: SlotQuota; limits: SlotLimits }
  | { ok: false; limits: SlotLimits } => {
  const quota = getQuota(user, now, policy);
  const limits = getLimits(quota, now, policy);
  if (limits.nextSpinAt !== null) return { ok: false, limits };

  quota.weekStartedAt ??= now;
  quota.weekUsed++;
  if (limits.windowRemaining > 0) {
    quota.windowStartedAt ??= now;
    quota.windowUsed++;
  } else {
    quota.bonusExpiresAt.shift();
  }
  return { ok: true, quota, limits: getLimits(quota, now, policy) };
};

export const redeemSlotWindow = (
  user: UserState,
  now: number,
  policy = defaultPolicy,
): { quota: SlotQuota; restored: number } => {
  const quota = getQuota(user, now, policy);
  const remaining = Math.max(0, policy.windowLimit - quota.windowUsed);
  const half = Math.ceil(policy.windowLimit / 2);
  const target = remaining < half ? half : policy.windowLimit;
  quota.windowUsed = policy.windowLimit - target;
  return { quota, restored: target - remaining };
};

export const resetSlotQuota = (
  user: UserState,
  now: number,
  scope: "window" | "week" | "all",
  policy = defaultPolicy,
): SlotQuota => {
  const quota = getQuota(user, now, policy);
  if (scope === "window" || scope === "all") {
    quota.windowStartedAt = null;
    quota.windowUsed = 0;
  }
  if (scope === "week" || scope === "all") {
    quota.weekStartedAt = null;
    quota.weekUsed = 0;
  }
  return quota;
};
