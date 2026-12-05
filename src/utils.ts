import { DateTime } from "luxon";
import { decorateName } from "./nameDecorators";
import type { UserState } from "./types";
import { getSlotLimits, type SlotQuotaPolicy } from "./slotQuota.ts";
import { plural } from "./ruPlural.ts";
import { getSafeNumber } from "./safeNumber.ts";
import { uuidToFloat } from "./uuidToFloat.ts";
import {
  createSeededRandom,
  getRandomFromArray,
  getSomeRandomFromArray,
  shuffleArray,
} from "./rng.ts";

export {
  createSeededRandom,
  getRandomFromArray,
  getSomeRandomFromArray,
  plural,
  getSafeNumber,
  shuffleArray,
  uuidToFloat,
};

export const isMoreRollsAvailable = (
  user: UserState,
  policy?: SlotQuotaPolicy,
) => {
  const { windowRemaining, weekRemaining, bonusRemaining } = getSlotLimits(
    user,
    DateTime.now().toMillis(),
    policy,
  );
  return Math.min(windowRemaining + bonusRemaining, weekRemaining);
};

export const formatUserToPlace = (
  user: UserState,
  isFirstPlace: boolean = false,
  showAttempts: boolean = true,
  policy?: SlotQuotaPolicy,
) => {
  const moreRolls = showAttempts ? isMoreRollsAvailable(user, policy) : 0;
  return (
    `${decorateName(user.displayName, user.coins, isFirstPlace ? "👑" : undefined)} - ${user.coins}` +
    (moreRolls > 0
      ? ` (ещё ${plural(moreRolls, ["попытка", "попытки", "попыток"], true)})`
      : "")
  );
};

