import { Bot, GrammyError } from "grammy";
import { getGameChatScope } from "../chatMigration.ts";
import { getUserKey, getUserStateSafe, initUserState } from "../helpers.ts";
import { kv } from "../kv.ts";
import { locales } from "../locales.ts";
import { isGameChatType } from "../scopeUtils.ts";
import { getSlotLimits } from "../slotQuota.ts";
import { applySlotReset, listSlotResetGifts } from "../slotResetBank.ts";
import { getSlotQuotaPolicy } from "../slotSettings.ts";
import { formatTelegramTime } from "../telegramTime.ts";
import type { UserState } from "../types.ts";
import { getUpdateReceiptKey } from "../updateReceipt.ts";

const pageSize = 40;
const ephemeralId = (message: object) =>
  "ephemeral_message_id" in message && typeof message.ephemeral_message_id === "number"
    ? message.ephemeral_message_id : undefined;

const snapshot = async (chatId: number, userId: number, user?: UserState) => {
  const now = Date.now();
  const [state, { policy }, gifts] = await Promise.all([
    user ?? getGameChatScope(chatId).then(async (scope) => {
      const { value } = await kv.get<UserState>(getUserKey(scope.chatId, userId));
      return value ?? initUserState(`User ID: ${userId}`);
    }),
    getSlotQuotaPolicy(),
    listSlotResetGifts(userId, now),
  ]);
  return { limits: getSlotLimits(state, now, policy), gifts };
};

const limitView = (
  { limits, gifts }: Awaited<ReturnType<typeof snapshot>>,
  owner: number,
  group: boolean,
  requestedPage = 0,
  confirmation = false,
) => {
  const lines = [
    locales.slotLimits(limits),
    `Использовано — ${limits.windowUsed} за 5 часов, ${limits.weekUsed} за неделю.`,
    "",
    `Сбросов в банке — ${gifts.length}.`,
  ];
  type Button = { text: string; callback_data: string };
  const keyboard: Button[][] = [];
  const pageButton = (text: string, page: number): Button => ({
    text,
    callback_data: `sr:${owner}:p:${page}`,
  });
  if (gifts.length > 0) {
    const pages = Math.ceil(gifts.length / pageSize);
    const page = Math.min(requestedPage, pages - 1);
    const offset = page * pageSize;
    for (const [index, gift] of gifts.slice(offset, offset + pageSize).entries()) {
      lines.push(`${offset + index + 1}. Сгорит ${formatTelegramTime(gift.expiresAt)}.`);
    }
    if (pages > 1) {
      lines.push(`Страница ${page + 1} из ${pages}.`);
      const navigation: Button[] = [];
      if (page > 0) navigation.push(pageButton("← Назад", page - 1));
      if (page + 1 < pages) navigation.push(pageButton("Дальше →", page + 1));
      keyboard.push(navigation);
    }

    lines.push("");
    if (!group) {
      lines.push("Чтобы применить сброс, открой /limits в нужной группе.");
    } else if (limits.windowUsed === 0 && limits.weekUsed === 0) {
      lines.push("Оба лимита уже полные.");
    } else {
      const first = gifts[0];
      lines.push(`Применится сброс, который сгорит первым — ${formatTelegramTime(first.expiresAt)}.`);
      if (confirmation) {
        lines.push(`После сброса — ${limits.windowLimit} круток за 5 часов и ${limits.weekLimit} за неделю.`);
      }
      keyboard.push([{
        text: confirmation ? "Подтвердить сброс обоих лимитов" : "Сбросить оба лимита",
        callback_data: `sr:${owner}:${confirmation ? "c" : "u"}:${first.id}`,
      }, ...(confirmation ? [pageButton("Отмена", page)] : [])]);
    }
  }
  return { text: lines.join("\n"), reply_markup: { inline_keyboard: keyboard } };
};

export default (bot: Bot) => {
  bot.command(["limits", "limit"], async (ctx) => {
    if (!ctx.chat || !ctx.from || ctx.message?.sender_chat || !isGameChatType(ctx.chat.type)) return;
    const user = await getUserStateSafe(ctx);
    if (!user) return;

    const group = ctx.chat.type !== "private";
    const { text, reply_markup } = limitView(
      await snapshot(ctx.chat.id, ctx.from.id, user),
      ctx.from.id,
      group,
    );
    const options = { reply_markup, parse_mode: "HTML" as const };
    if (!group) {
      await ctx.reply(text, {
        ...options,
        message_thread_id: ctx.msg.message_thread_id,
      });
    } else {
      const incomingId = ephemeralId(ctx.msg);
      const delivery = {
        ...options,
        ephemeral_message_parameters: { receiver_user_id: ctx.from.id },
        ...(incomingId === undefined
          ? { message_thread_id: ctx.msg.message_thread_id }
          : { reply_parameters: { ephemeral_message_id: incomingId } }),
      };
      try {
        // Older grammY types require a regular message ID even for ephemeral replies.
        await ctx.reply(text, delivery as Parameters<typeof ctx.reply>[1]);
      } catch (error) {
        if (incomingId !== undefined || !(error instanceof GrammyError) || ![400, 403].includes(error.error_code)) throw error;
        await ctx.reply("Лимиты откроются только тебе.", {
          message_thread_id: ctx.msg.message_thread_id,
          reply_markup: { inline_keyboard: [[{
            text: "Показать мои лимиты",
            callback_data: `sr:${ctx.from.id}:open`,
          }]] },
        });
      }
    }

    if (ctx.msg.message_id > 0) {
      await ctx.deleteMessage().catch((error) => {
        if (error instanceof GrammyError && [400, 403].includes(error.error_code)) return;
        console.error("Could not delete the limits command", error);
      });
    }
  });

  bot.callbackQuery(/^sr:(\d{1,16}):(?:p:(\d{1,10})|([uc]):([0-9a-f-]{36})|open)$/, async (ctx) => {
    const [, owner, requestedPage, action, gift] = ctx.match;
    if (String(ctx.from.id) !== owner) {
      return await ctx.answerCallbackQuery({ text: "Это лимиты другого игрока." });
    }
    const message = ctx.callbackQuery.message;
    if (!message || !ctx.chat || !isGameChatType(ctx.chat.type)) {
      return await ctx.answerCallbackQuery({ text: "Открой /limits в игровой группе." });
    }
    const group = ctx.chat.type !== "private";
    if (action && !group) {
      return await ctx.answerCallbackQuery({ text: "Применить сброс можно только в игровой группе." });
    }

    let notice: string | undefined;
    if (action === "c") {
      const outcome = await applySlotReset(
        ctx.chat.id,
        ctx.from.id,
        gift,
        getUpdateReceiptKey(ctx.me.id, ctx.update.update_id),
      );
      notice = {
        applied: "Оба лимита сброшены.",
        duplicate: "Этот сброс уже применён.",
        changed: "Банк изменился. Проверь список перед новым нажатием.",
        full: "Оба лимита уже полные. Сброс остался в банке.",
        retry: "Лимиты обновляются. Попробуй ещё раз.",
        unsupported: "Применить сброс можно только в игровой группе.",
      }[outcome];
    }
    const data = await snapshot(ctx.chat.id, ctx.from.id);
    const confirmation = action === "u" && data.gifts[0]?.id === gift;
    if (action === "u" && !confirmation) {
      notice = "Банк изменился. Проверь список перед новым нажатием.";
    }
    const { text, reply_markup } = limitView(data, ctx.from.id, group, Number(requestedPage ?? 0), confirmation);
    const options = { reply_markup, parse_mode: "HTML" as const };
    try {
      if (group) {
        const id = ephemeralId(message);
        if (id !== undefined) {
          const edit = {
            ...options, text, chat_id: ctx.chat.id, receiver_user_id: ctx.from.id, ephemeral_message_id: id,
          };
          // grammY's raw API proxy also supports methods newer than its type definitions.
          const raw = ctx.api.raw as typeof ctx.api.raw & {
            editEphemeralMessageText: (payload: typeof edit) => Promise<true>;
          };
          await raw.editEphemeralMessageText(edit);
        } else {
          const delivery = {
            ...options,
            ephemeral_message_parameters: { callback_query_id: ctx.callbackQuery.id },
          };
          await ctx.reply(text, delivery);
        }
      } else {
        await ctx.editMessageText(text, options);
      }
    } catch (error) {
      if (!(error instanceof GrammyError && /message is not modified/i.test(error.description))) {
        console.error("Could not refresh slot limits", error);
        if (group) {
          notice = [notice, "Открой /limits заново для просмотра."].filter(Boolean).join(" ");
        } else {
          await ctx.reply(text, options);
        }
      }
    }
    await ctx.answerCallbackQuery({ text: notice }).catch((error) =>
      console.error("Could not acknowledge slot reset", error)
    );
  });
};
