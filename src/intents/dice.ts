import { Bot, GrammyError } from "grammy";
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
import { getChatSettingsKey } from "../keys.ts";
import { locales } from "../locales.ts";
import type { UserState } from "../types.ts";
import type { ChatSettings } from "./types.ts";
import { linkFreespinCode } from "./redeemCode.ts";
import { isGameChatType } from "../scopeUtils.ts";
import { getSlotPrice, getSlotQuotaPolicy } from "../slotSettings.ts";
import { claimSlotAttempt } from "../slotQuota.ts";
import { getGameChatScope } from "../chatMigration.ts";
import { getUpdateReceiptKey } from "../updateReceipt.ts";

const slotAnimationMillis = 10_000;

const isSlotCleanupEnabled = async (canonicalChatId: number) => {
  try {
    const { value } = await kv.get<ChatSettings>(getChatSettingsKey(canonicalChatId));
    return value?.slotCleanup === true;
  } catch (error) {
    console.error("Could not read slot cleanup setting", error);
    return false;
  }
};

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
        canonicalChatId: scope.chatId,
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
    const { message } = ctx.update;
    if (message?.dice.emoji !== CASINO_DICE) return;
    if (message.forward_origin || message.is_automatic_forward) return;
    if (!ctx.from || !ctx.chat || !isGameChatType(ctx.chat.type)) return;

    const { id: userId, username, first_name } = ctx.from;
    const { id: chatId, type } = ctx.chat;
    const inGroup = type !== "private";
    const displayName = username || first_name || `User ID: ${userId}`;
    const thread = message.is_topic_message ? message.message_thread_id : undefined;
    const replyToSlot = {
      message_id: message.message_id,
      allow_sending_without_reply: true,
    };

    // https://core.telegram.org/api/dice
    const values = [0, 2, 4].map((shift) => ((message.dice.value - 1) >> shift) & 0b11);
    const spin = await playSlots(
      chatId,
      userId,
      displayName,
      values,
      getUpdateReceiptKey(ctx.me.id, ctx.update.update_id),
    );
    if (spin.status === "duplicate") return;
    if (spin.status === "limit") {
      return await ctx.reply(locales.attemptsLimit(spin.limits), {
        parse_mode: "HTML",
        message_thread_id: thread,
        reply_parameters: replyToSlot,
      });
    }
    if (spin.status === "not_enough_coins") {
      return await ctx.reply(locales.notEnoughCoins(spin.fixedLoss), {
        message_thread_id: thread,
        reply_parameters: replyToSlot,
      });
    }
    if (spin.status === "retry") {
      return await ctx.reply("Баланс обновился одновременно с круткой. Попробуй ещё раз.", {
        message_thread_id: thread,
        reply_parameters: replyToSlot,
      });
    }

    const { canonicalChatId, nextUserState, prize, fixedLoss, limits, tax, days } = spin;
    const triple = values.every((value) => value === values[0]);
    const jackpot = triple && values[0] === 3;
    const cleanSlot = inGroup && !triple && await isSlotCleanupEnabled(canonicalChatId);

    const result = locales.slotResult(
      prize - fixedLoss,
      nextUserState.coins,
      jackpot,
      inGroup ? displayName : undefined,
    );
    const text = [
      result,
      locales.slotAvailability(limits),
      tax !== 0 ? locales.bankTax(tax, days).trim() : "",
    ].filter(Boolean).join("\n");

    const announcement = await ctx.reply(text, {
      parse_mode: "HTML",
      message_thread_id: thread,
      reply_parameters: cleanSlot ? undefined : replyToSlot,
    }).catch((error) => {
      console.error("Could not announce slot result", error);
    });
    if (!announcement) return;

    try {
      const code = inGroup && await getFreespinCode(userId, chatId);
      if (code) {
        const reply = await ctx.reply(locales.freespinQuote(code), {
          parse_mode: "HTML",
          message_thread_id: thread,
          reply_parameters: {
            message_id: announcement.message_id,
            allow_sending_without_reply: true,
          },
        });
        await linkFreespinCode(code, reply);
        return;
      }
    } catch (error) {
      console.error("Could not announce slot bonus", error);
    }

    if (!cleanSlot) return;
    const remaining = Math.max(0, message.date * 1000 + slotAnimationMillis - Date.now());
    setTimeout(() => {
      void isSlotCleanupEnabled(canonicalChatId)
        .then((enabled) => {
          if (enabled) return bot.api.deleteMessage(chatId, message.message_id);
        })
        .catch((error) => {
          if (error instanceof GrammyError && (error.error_code === 400 || error.error_code === 403)) return;
          console.error("Could not delete slot message", error);
        });
    }, remaining).unref();
  });
