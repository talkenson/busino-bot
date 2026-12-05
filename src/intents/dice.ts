import { Bot } from "grammy";
import { DateTime } from "luxon";
import { CASINO_DICE } from "../../constants.ts";
import { settleInactivity } from "../bankTax.ts";
import {
  getDateFromMillis,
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
import { isGameChatType } from "../scopeUtils.ts";
import { getSlotPrice, getSlotQuotaPolicy } from "../slotSettings.ts";
import { claimSlotAttempt } from "../slotQuota.ts";
import { getGameChatScope } from "../chatMigration.ts";
import { getUpdateReceiptKey } from "../updateReceipt.ts";

const playSlots = async (
  chatId: number,
  userId: number,
  displayName: string,
  values: number[],
  receiptKey: ReturnType<typeof getUpdateReceiptKey>,
) => {
  const { price: fixedLoss } = await getSlotPrice();
  const prize = getPrize(...getMaxFrequency(values));

  for (let attempt = 0; attempt < 5; attempt++) {
    const scope = await getGameChatScope(chatId);
    const key = getUserKey(scope.chatId, userId);
    const [[entry, receipt], { policy, checks }] = await Promise.all([
      kv.getMany<[UserState, boolean]>([key, receiptKey]),
      getSlotQuotaPolicy(),
    ]);
    if (receipt.value) return { status: "duplicate" } as const;
    const now = DateTime.now().toMillis();
    const currentDay = getDateFromMillis(now).startOf("day");
    const user = entry.value ?? initUserState(displayName, currentDay);
    const claim = claimSlotAttempt(user, now, policy);
    if (!claim.ok) {
      return { status: "limit", limits: claim.limits } as const;
    }

    const { state, tax, days } = settleInactivity(user, currentDay);
    if (state.coins < fixedLoss) {
      return { status: "not_enough_coins", fixedLoss } as const;
    }

    const nextUserState: UserState = {
      ...state,
      displayName: state.displayName === `User ID: ${userId}`
        ? displayName
        : state.displayName,
      coins: state.coins + prize - fixedLoss,
      lastSpinDayUtc: currentDay.toMillis(),
      slotQuota: claim.quota,
    };

    const result = await kv
      .atomic()
      .check(entry, receipt, ...scope.checks, ...checks)
      .set(key, nextUserState)
      .set(receiptKey, true)
      .commit();
    if (result.ok) {
      return {
        status: "success",
        nextUserState,
        prize,
        fixedLoss,
        limits: claim.limits,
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
        getUpdateReceiptKey(ctx.me.id, ctx.update.update_id),
      );
      if (spin.status === "duplicate") return;
      if (spin.status === "limit") {
        await ctx.reply(locales.attemptsLimit(spin.limits), {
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

      const { nextUserState, prize, fixedLoss, limits, tax, days } = spin;
      const isWin = prize > fixedLoss;
      const taxText = days > 0 ? locales.bankTax(tax, days) : "";
      const isNotPrivateChat = ctx.chat.type !== "private";

      const result = isWin
        ? locales.win(prize, fixedLoss)
        : locales.lose(fixedLoss, prize);
      const yourBalance = locales.yourBalance(nextUserState.coins);

      try {
        await ctx.reply(
          [result, yourBalance, locales.slotLimits(limits), taxText]
            .filter(Boolean)
            .join("\n"),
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
