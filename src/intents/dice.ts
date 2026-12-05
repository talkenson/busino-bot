import { Bot } from "grammy";
import { ATTEMPTS_LIMIT, CASINO_DICE } from "../../constants.ts";
import { settleInactivity } from "../bankTax.ts";
import {
  getCurrentDay,
  getFreespinCode,
  getMaxFrequency,
  getPrize,
  getUserKey,
  initUserState,
} from "../helpers.ts";
import { kv } from "../kv.ts";
import { locales } from "../locales.ts";
import type { UserState } from "../types.ts";
import { linkFreespinCode } from "./redeemCode.ts";
import { isMoreRollsAvailable, plural } from "../utils.ts";
import { isGameChatType } from "../scopeUtils.ts";
import { getSlotPrice } from "../slotPricing.ts";

const playSlots = async (
  chatId: number,
  userId: number,
  displayName: string,
  values: number[],
) => {
  const key = getUserKey(chatId, userId);
  const { price: fixedLoss } = await getSlotPrice();
  const prize = getPrize(...getMaxFrequency(values));

  for (let attempt = 0; attempt < 5; attempt++) {
    const entry = await kv.get<UserState>(key);
    const currentDay = getCurrentDay();
    const today = currentDay.toMillis();
    const user = entry.value ?? initUserState(displayName, currentDay);
    const isCurrentDay = today === user.lastDayUtc;
    const attemptsLimit = ATTEMPTS_LIMIT + (user.extraAttempts ?? 0);

    if (isCurrentDay && user.attemptCount >= attemptsLimit) {
      return { status: "limit", attemptsLimit } as const;
    }

    const { state, tax, days } = settleInactivity(user, currentDay);
    if (state.coins < fixedLoss) {
      return { status: "not_enough_coins", fixedLoss } as const;
    }

    const nextUserState: UserState = {
      ...state,
      coins: state.coins + prize - fixedLoss,
      lastDayUtc: today,
      lastSpinDayUtc: today,
      attemptCount: isCurrentDay ? user.attemptCount + 1 : 1,
      extraAttempts: isCurrentDay ? user.extraAttempts : 0,
    };

    const result = await kv
      .atomic()
      .check(entry)
      .set(key, nextUserState)
      .commit();
    if (result.ok) {
      return {
        status: "success",
        nextUserState,
        prize,
        fixedLoss,
        tax,
        days,
      } as const;
    }
  }

  return { status: "retry" } as const;
};

export default (bot: Bot) =>
  bot.on(":dice", async (ctx) => {
    if (ctx.update.message?.dice.emoji === CASINO_DICE) {
      if (!ctx.chat || !isGameChatType(ctx.chat.type)) {
        return;
      }

      const { value } = ctx.update.message.dice;

      // https://core.telegram.org/api/dice
      const values = [0, 2, 4].map((shift) => ((value - 1) >> shift) & 0b11);

      const userId = ctx.from?.id;

      if (!userId) return;

      const isForwarded = Boolean(ctx.update.message?.forward_origin);

      if (isForwarded) {
        await ctx.reply(locales.doNotCheat(), {
          reply_to_message_id: ctx.update.message?.message_id,
        });
        return;
      }
      const spin = await playSlots(
        ctx.chat.id,
        userId,
        ctx.from?.username || ctx.from?.first_name || `User ID: ${userId}`,
        values,
      );
      if (spin.status === "limit") {
        await ctx.reply(locales.attemptsLimit(spin.attemptsLimit), {
          reply_to_message_id: ctx.update.message?.message_id,
          parse_mode: "HTML",
        });
        return;
      }

      if (spin.status === "not_enough_coins") {
        await ctx.reply(locales.notEnoughCoins(spin.fixedLoss), {
          reply_to_message_id: ctx.update.message?.message_id,
        });
        return;
      }

      if (spin.status === "retry") {
        return await ctx.reply(
          "Баланс обновился одновременно с круткой. Попробуй ещё раз.",
        );
      }

      const { nextUserState, prize, fixedLoss, tax, days } = spin;
      const isWin = prize > fixedLoss;
      const taxText = days > 0 ? locales.bankTax(tax, days) : "";
      const isNotPrivateChat = ctx.chat.type !== "private";

      const result = isWin
        ? locales.win(prize, fixedLoss)
        : locales.lose(fixedLoss, prize);
      const yourBalance = locales.yourBalance(nextUserState.coins);

      const moreRolls = isMoreRollsAvailable(nextUserState);

      const attemptsLeft =
        moreRolls > 0
          ? `(у Вас ещё ${plural(moreRolls, ["попытка", "попытки", "попыток"], true)})`
          : "(у Вас больше не осталось попыток)";

      try {
        await ctx.reply(
          [result, yourBalance, attemptsLeft, taxText].join("\n"),
          {
            reply_to_message_id: ctx.update.message?.message_id,
            parse_mode: "HTML",
          },
        );
      } catch (error) {
        console.error("error on reply user", userId);
        return;
      }

      const freespinCode =
        isNotPrivateChat && (await getFreespinCode(userId, ctx.chat.id));
      const freespinCodeIntergration =
        freespinCode && locales.freespinQuote(freespinCode);

      if (freespinCode && freespinCodeIntergration) {
        try {
          const reply = await ctx.reply(freespinCodeIntergration, {
            reply_to_message_id: ctx.update.message?.message_id,
            parse_mode: "HTML",
          });

          await linkFreespinCode(freespinCode, reply);
        } catch (error) {
          console.error("error on reply user", userId);
        }
      }

      return;
    }
  });
