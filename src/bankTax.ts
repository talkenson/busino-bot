import type { DateTime } from "luxon";
import { getBankTax } from "./gasTax.ts";
import { getDateFromMillis, getDaysBetween } from "./dayMath.ts";
import type { UserState } from "./types.ts";

export const getLastSpinDayUtc = (user: UserState): number | null => {
  if (user.lastSpinDayUtc !== undefined) return user.lastSpinDayUtc;
  if ((user.attemptCount ?? 0) > 0) return user.lastDayUtc ?? null;
  return null;
};

export const settleInactivity = (
  user: UserState,
  currentDay: DateTime,
): { state: UserState; tax: number; days: number } => {
  const today = getDateFromMillis(currentDay.toMillis()).startOf("day");
  const todayMillis = today.toMillis();
  const lastSpinDay = getLastSpinDayUtc(user);
  const idleSince = lastSpinDay ?? todayMillis;
  const settledThrough = Math.max(
    idleSince,
    user.lastTaxDayUtc ?? user.lastDayUtc ?? idleSince,
  );
  const days = Math.max(0, getDaysBetween(today, getDateFromMillis(settledThrough)));
  const totalIdleDays = getDaysBetween(today, getDateFromMillis(idleSince));

  let coins = user.coins;
  let tax = 0;
  const idleDayBeforeSettlement = Math.max(0, totalIdleDays - days);

  for (let day = 1; day <= days; day++) {
    const idleDay = idleDayBeforeSettlement + day;
    const dailyTax = getBankTax(coins * (1 + idleDay * 0.04));
    coins -= dailyTax;
    tax += dailyTax;
  }

  return {
    state: {
      ...user,
      coins,
      lastSpinDayUtc: lastSpinDay,
      lastTaxDayUtc: Math.max(settledThrough, todayMillis),
    },
    tax,
    days,
  };
};
