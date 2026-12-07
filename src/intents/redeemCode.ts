import { validate as uuidValidate } from "uuid";
import { Bot, Context, Composer } from "grammy";
import { DateTime } from "luxon";
import {
  type Conversation,
  type ConversationFlavor,
  conversations,
  createConversation,
} from "@grammyjs/conversations";
import { kv } from "../kv.ts";
import { getDateFromMillis, stripFirst } from "../helpers.ts";
import { getCodeKey, getUserKey } from "../kvKeyParts.ts";
import type { UserState } from "../types.ts";
import { ADMINS, CAPTCHA_ITEMS } from "../../constants.ts";
import type { Message } from "grammy/types";
import { locales } from "../locales.ts";
import { createCaptcha } from "../challenges/captcha.ts";
import { plural } from "../utils.ts";
import { resolveCodegenTargetChat } from "../scopeUtils.ts";
import { getLastSpinDayUtc, settleInactivity } from "../bankTax.ts";
import { getRedeemJournalKey, type RedeemJournalEntry } from "../redeemJournal.ts";
import { getSlotLimits, redeemSlotWindow } from "../slotQuota.ts";
import { getSlotQuotaPolicy } from "../slotSettings.ts";
import { getGameChatScope } from "../chatMigration.ts";
import { getUpdateReceiptKey } from "../updateReceipt.ts";

export type Code =
  | {
      active: true;
      issuedBy: number;
      issuedAt: number;
      messageId?: number;
      chatId?: number; // Коды, выпущенные до разделения групп, могли не иметь чата.
    }
  | {
      active: false;
    };

const hasPlayed = (user: UserState | null): user is UserState =>
  user !== null &&
  (getLastSpinDayUtc(user) !== null || (user.extraAttempts ?? 0) > 0);

const claimFreespin = async (codeText: string, chatId: number, userId: number) => {
  const codeKey = getCodeKey(codeText);

  for (let attempt = 0; attempt < 5; attempt++) {
    const scope = await getGameChatScope(chatId);
    const userKey = getUserKey(scope.chatId, userId);
    const [codeEntry, userEntry] = await kv.getMany<[Code, UserState]>([
      codeKey,
      userKey,
    ]);
    const code = codeEntry.value;
    const user = userEntry.value;
    if (!code?.active || code.chatId !== chatId || code.issuedBy === userId) {
      return { status: "unavailable" } as const;
    }
    if (!hasPlayed(user)) return { status: "no_player" } as const;

    const { policy, checks } = await getSlotQuotaPolicy();
    const redeemedAt = DateTime.now().toMillis();
    const limits = getSlotLimits(user, redeemedAt, policy);
    if (limits.weekRemaining === 0) {
      return { status: "weekly_limit", limits } as const;
    }

    const currentDay = getDateFromMillis(redeemedAt).startOf("day");
    const { state } = settleInactivity(user, currentDay);
    const { quota, restored } = redeemSlotWindow(state, redeemedAt, policy);
    if (restored === 0) return { status: "window_full" } as const;
    const journalEntry: RedeemJournalEntry = {
      chatId: scope.chatId,
      issuerId: code.issuedBy,
      redeemerId: userId,
      issuedAt: code.issuedAt,
      redeemedAt,
    };
    const result = await kv
      .atomic()
      .check(codeEntry, userEntry, ...scope.checks, ...checks)
      .delete(codeKey)
      .set(userKey, {
        ...state,
        slotQuota: quota,
      } satisfies UserState)
      .set(getRedeemJournalKey(redeemedAt, codeText), journalEntry)
      .commit();

    if (result.ok) return { status: "success", code, restored } as const;
  }

  return { status: "retry" } as const;
};

export default (bot: Bot) => {
  bot.command("codegen", async (ctx) => {
    const userId = ctx.from?.id;
    if (!userId || !ctx.chat || !ctx.message?.text) return;
    if (!ADMINS.includes(userId.toString())) return;

    const target = resolveCodegenTargetChat({
      chatType: ctx.chat.type,
      ctxChatId: ctx.chat.id,
      restAfterCommand: stripFirst(ctx.message.text),
    });
    if (!target.ok) {
      return await ctx.reply(target.message);
    }

    const codeText = await createFreespinCode(
      userId,
      target.targetChatId,
      getUpdateReceiptKey(ctx.me.id, ctx.update.update_id),
    );
    if (codeText) return await ctx.reply(codeText);
  });

  async function redeemFlow(conversation: Conversation, ctx: Context) {
    if (!ctx.message?.text || !ctx.chat) return;

    if (ctx.chat.type !== "private") {
      return await ctx.reply(
        "Чтобы восстановить пятичасовой лимит, отправь эту команду мне в личку 😄",
        {
          reply_parameters: {
            message_id: ctx.message?.message_id,
          },
        },
      );
    }

    const userId = ctx.from?.id;

    if (!userId) return;

    const codeText = ctx.message?.text.split(/\s+/)[1];

    if (!codeText || !uuidValidate(codeText)) {
      return await ctx.reply(`Код недействителен`);
    }

    const code = await conversation.external(() =>
      kv.get<Code>(getCodeKey(codeText)).then(
        (state): Code =>
          state.value ?? {
            active: false,
          },
      ),
    );

    if (code.active) {
      if (code.issuedBy === userId) {
        return await ctx.reply("Упс, а вот свой код обналичить нельзя 🥲");
      }

      if (!code.chatId) {
        return await ctx.reply("Этот код сгенерирован в неизвестном чате 🧐");
      }

      const issueChatId = code.chatId;

      const userState = await conversation.external(async () => {
        const scope = await getGameChatScope(issueChatId);
        return (await kv.get<UserState>(getUserKey(scope.chatId, userId))).value;
      });

      if (!hasPlayed(userState)) {
        return await ctx.reply(
          "Пока ты не сделаешь хотя бы одну крутку - ты не сможешь пользоваться чужими кодами 🥲",
        );
      }

      const { policy, now } = await conversation.external(async () => {
        const { policy } = await getSlotQuotaPolicy();
        return { policy, now: DateTime.now().toMillis() };
      });
      const limits = getSlotLimits(userState, now, policy);
      if (limits.weekRemaining === 0) {
        return await ctx.reply(locales.attemptsLimit(limits), { parse_mode: "HTML" });
      }
      if (limits.windowRemaining === limits.windowLimit) {
        return await ctx.reply("Пятичасовой лимит уже полный. Код можно использовать позже.");
      }

      let captchaPassed = false;
      let captchaAttempts = 0;
      let captchaMessage: Message | undefined;
      let captcha: ReturnType<typeof createCaptcha> | undefined;
      const limit = 1;

      while (!captchaPassed && captchaAttempts < limit) {
        captcha = await conversation.external(() =>
          createCaptcha(codeText, CAPTCHA_ITEMS),
        );

        if (!captcha) {
          captchaAttempts++;
          continue;
        }

        const captchaText = `${captchaAttempts > 0 ? `Увы, неверно, у Вас осталось ${plural(limit - captchaAttempts, ["попытка", "попытки", "попыток"], true)}` : ""}
<b>${captcha.pattern}</b>\nВыбери снизу самый подходящий смайлик`;

        const rows = Math.ceil(captcha.items.length / 5);
        const splitAfter = Math.max(0, Math.ceil(captcha.items.length / rows));
        const splittedData = [];
        for (let i = 0; i < rows; i++) {
          splittedData.push(
            captcha.items
              .slice(i * splitAfter, (i + 1) * splitAfter)
              .map((emojiData) => {
                return {
                  text: emojiData.text,
                  callback_data: emojiData.data.toString(),
                };
              }),
          );
        }

        const keyboard = {
          inline_keyboard: splittedData,
        };

        if (captchaMessage) {
          const cm = await ctx.api.editMessageText(
            captchaMessage.chat.id,
            captchaMessage.message_id,
            captchaText,
            {
              parse_mode: "HTML",
              reply_markup: keyboard,
            },
          );
          if (cm !== true) {
            captchaMessage = cm;
          }
        } else {
          captchaMessage = await ctx.reply(captchaText, {
            parse_mode: "HTML",
            reply_markup: keyboard,
          });
        }

        const cb = await conversation.waitFor("callback_query:data");

        if (captcha && cb.callbackQuery.data === captcha.targetId.toString()) {
          captchaPassed = true;
        } else {
          captchaAttempts++;
          continue;
        }
      }

      if (captchaMessage)
        await ctx.api
          .deleteMessage(captchaMessage.chat.id, captchaMessage.message_id)
          .catch(() => {});

      if (!captchaPassed) {
        return await ctx.reply("Увы, неверно. Сделайте /redeem снова");
      }

      const claim = await conversation.external(() =>
        claimFreespin(codeText, issueChatId, userId),
      );

      if (claim.status === "unavailable") {
        return await ctx.reply(
          "Ойй 😬, кажется пока кто-то решал капчу – кодик уже уплыл! 😜",
        );
      }
      if (claim.status === "no_player") {
        return await ctx.reply("Сначала сыграй в группе, где выдали код.");
      }
      if (claim.status === "weekly_limit") {
        return await ctx.reply(locales.attemptsLimit(claim.limits), { parse_mode: "HTML" });
      }
      if (claim.status === "window_full") {
        return await ctx.reply("Пятичасовой лимит уже полный. Код можно использовать позже.");
      }
      if (claim.status === "retry") {
        return await ctx.reply(
          "Не удалось восстановить лимит. Попробуй /redeem снова.",
        );
      }

      if (claim.code.messageId) {
        await bot.api
          .editMessageText(issueChatId, claim.code.messageId, locales.freespinRedeemedQuote(), {
            parse_mode: "HTML",
          })
          .catch((err) => console.error("Could not update the redeemed code message", err));
      }

      return await ctx.reply(
        `В пятичасовом лимите группы восстановлено ${plural(claim.restored, ["крутка", "крутки", "круток"], true)}.`,
      );
    }

    return await ctx.reply("Сорри, этот код уже кто-то успел активировать 🤯");
  }

  const composer = new Composer<ConversationFlavor<Context>>();

  composer.use(
    conversations({
      onExit(id: string, ctx: Context) {
        ctx.reply("Вы отвечали слишком долго, используйте /redeem снова");
      },
    }),
  );

  composer.use(
    createConversation(redeemFlow, {
      maxMillisecondsToWait: 15_000,
    }),
  );

  composer.command("redeem", async (ctx) => {
    await ctx.conversation.enter("redeemFlow");
  });

  // @ts-ignore -- Композер нужен только в этом контексте
  bot.use(composer);
};

export const createFreespinCode = async (
  userId: number,
  chatId: number,
  receiptKey?: ReturnType<typeof getUpdateReceiptKey>,
) => {
  const codeText = crypto.randomUUID();
  for (let attempt = 0; attempt < 5; attempt++) {
    const scope = await getGameChatScope(chatId);
    const receipt = receiptKey && await kv.get<boolean>(receiptKey);
    if (receipt?.value) return;

    const operation = kv.atomic().check(...scope.checks).set(getCodeKey(codeText), {
      active: true,
      issuedBy: userId,
      issuedAt: Date.now(),
      chatId,
    } satisfies Code);
    if (receipt) operation.check(receipt).set(receipt.key, true);
    if ((await operation.commit()).ok) return codeText;
  }
  throw new Error("Не удалось создать код из-за одновременного изменения чата");
};

export const linkFreespinCode = async (
  code: string,
  message: Message.TextMessage,
) => {
  const entry = await kv.get<Code>(getCodeKey(code));
  const codeState = entry.value;

  if (!codeState?.active || codeState.chatId !== message.chat.id) return;

  await kv
    .atomic()
    .check(entry)
    .set(entry.key, { ...codeState, messageId: message.message_id })
    .commit();
};
