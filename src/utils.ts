import { ATTEMPTS_LIMIT } from "../constants";
import { getCurrentDay } from "./helpers";
import { decorateName } from "./nameDecorators";
import type { UserState } from "./types";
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

export const isMoreRollsAvailable = (user: UserState) => {
  const isCurrentDay = getCurrentDay().toMillis() === user.lastDayUtc;
  const total = ATTEMPTS_LIMIT + (user.extraAttempts || 0);
  return Math.max(0, isCurrentDay ? total - user.attemptCount : ATTEMPTS_LIMIT);
};

export const formatUserToPlace = (
  user: UserState,
  isFirstPlace: boolean = false,
  showAttempts: boolean = true,
) => {
  const moreRolls = showAttempts ? isMoreRollsAvailable(user) : 0;
  return (
    `${decorateName(user.displayName, user.coins, isFirstPlace ? "👑" : undefined)} - ${user.coins}` +
    (moreRolls > 0
      ? ` (ещё ${plural(moreRolls, ["попытка", "попытки", "попыток"], true)})`
      : "")
  );
};

