import { ADMINS, CURRENT_KEY, FREECODE_PROB } from "../constants.ts";
import {
  STAKE_PRICE,
  STICKERS,
  getMaxFrequency,
  getPrize,
  getRollsSum,
} from "./slotPrize.ts";
import { getUserKey } from "./kvKeyParts.ts";
import { stripFirst } from "./stripFirstArg.ts";
import type { UserState } from "./types.ts";
import { createFreespinCode } from "./intents/redeemCode.ts";

import { DateTime } from "luxon";
import { getDateFromMillis, getDaysBetween } from "./dayMath.ts";
import type { Bot, CommandContext, Context } from "grammy";
import { kv } from "./kv.ts";

export const initUserState = (
  displayName: string,
  currentDay = getCurrentDay(),
): UserState => {
  const day = currentDay.toMillis();
  return {
    displayName,
    coins: 100,
    lastSpinDayUtc: null,
    lastTaxDayUtc: day,
    lastDayUtc: day,
    attemptCount: 0,
    extraAttempts: 0,
  };
};

export { getUserKey };

export {
  getMaxFrequency,
  getPrize,
  getRollsSum,
  STAKE_PRICE,
  STICKERS,
};

export const getFreespinCode = async (userId: number, chatId: number) => {
  if (Math.random() <= FREECODE_PROB) {
    const code = await createFreespinCode(userId, chatId);
    return code;
  }
  return undefined;
};

export const getCurrentDate = () => {
  return DateTime.now().setZone("UTC+7").set({
    hour: 0,
    minute: 0,
    second: 0,
    millisecond: 0,
  });
};

export { DateTime };

export { stripFirst };

export const getUserStateSafe = async (ctx: CommandContext<Context>) => {
  const id = ctx.from?.id;
  const chatId = ctx.chat?.id;
  if (!id || !chatId) return;

  const key = getUserKey(chatId, id);
  const entry = await kv.get<UserState>(key);
  if (entry.value) return entry.value;

  const user = initUserState(
    ctx.from?.username || ctx.from?.first_name || `User ID: ${id}`,
  );
  const initialized = await kv.atomic().check(entry).set(key, user).commit();
  return initialized.ok ? user : (await kv.get<UserState>(key)).value;
};

export const getCurrentDay = () => {
  return DateTime.now().setZone("UTC+7").set({
    hour: 0,
    minute: 0,
    second: 0,
    millisecond: 0,
  });
};

export { getDateFromMillis, getDaysBetween };

export const isAdmin = async (
  bot: Bot,
  ctx: CommandContext<Context>,
  requireOwner = false,
) => {
  const userId = ctx.from?.id;

  if (!userId) return false;

  const chatAdmins = [];

  try {
    const chatInfo = await bot.api.getChatAdministrators(ctx.chat.id);
    chatAdmins.push(
      ...chatInfo
        .filter((user) => (requireOwner ? user.status === "creator" : true))
        .map((admin) => admin.user.id),
    );
  } catch (e) {
    console.error(e);
    return false;
  }

  if (!chatAdmins.includes(userId)) return false;

  return true;
};
