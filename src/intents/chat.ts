import { Bot, type CommandContext, type Context } from "grammy";
import { ADMINS } from "../../constants.ts";
import {
  getChatDataKey,
  getChatSettingsKey,
  getChatNotificationKey,
} from "../keys.ts";
import { kv } from "../kv.ts";
import { createDefaultSettings, type ChatData, type ChatSettings } from "./types.ts";
import { isAdmin } from "../helpers.ts";
import { getGameChatScope } from "../chatMigration.ts";
import { setSlotCleanup } from "../slotCleanupSettings.ts";
import { getUpdateReceiptKey } from "../updateReceipt.ts";

const canManageChat = async (
  bot: Bot,
  ctx: CommandContext<Context>,
  requireOwner = false,
) =>
  !ctx.message?.sender_chat &&
  (ADMINS.includes(String(ctx.from?.id)) || await isAdmin(bot, ctx, requireOwner));

export default (bot: Bot) => {
  bot.command("slotcleanup", async (ctx) => {
    if (!ctx.message || !ctx.from) return;
    if (ctx.chat.type !== "group" && ctx.chat.type !== "supergroup") {
      return await ctx.reply("Настройка доступна в группе.");
    }

    const args = ctx.match.trim().split(/\s+/).filter(Boolean);
    const [action] = args;
    if (args.length === 0) {
      const { chatId } = await getGameChatScope(ctx.chat.id);
      const { value } = await kv.get<ChatSettings>(getChatSettingsKey(chatId));
      return await ctx.reply(value?.slotCleanup === true
        ? "Очистка слотов включена."
        : "Очистка слотов отключена.");
    }
    if (args.length !== 1 || (action !== "on" && action !== "off")) {
      return await ctx.reply("/slotcleanup on — включить · /slotcleanup off — отключить");
    }
    if (ctx.message.sender_chat) {
      return await ctx.reply("Отправь команду от своего имени.");
    }
    if (!(await canManageChat(bot, ctx))) {
      return await ctx.reply("Настройка доступна администратору группы или бота.");
    }

    const receiptKey = getUpdateReceiptKey(ctx.me.id, ctx.update.update_id);
    const result = await setSlotCleanup(ctx.chat.id, action === "on", receiptKey);
    if (result === "duplicate") return;
    if (result === "updated") {
      return await ctx.reply(action === "on"
        ? "Очистка слотов включена. Боту нужно право «Удаление сообщений»."
        : "Очистка слотов отключена.");
    }

    return await ctx.reply("Настройки чата меняются. Попробуй ещё раз.");
  });

  bot.command("regchat", async (ctx) => {
    if (!ctx.message || !ctx.from) return;
    if (ctx.chat.type === "private" || !(await canManageChat(bot, ctx, true))) {
      return await ctx.reply("Команда доступна владельцу группы и администратору бота.");
    }

    for (let attempt = 0; attempt < 5; attempt++) {
      const { chatId, checks } = await getGameChatScope(ctx.chat.id);
      const [notification, settings] = await kv.getMany([
        getChatNotificationKey(chatId),
        getChatSettingsKey(chatId),
      ]);
      const operation = kv.atomic()
        .check(notification, settings, ...checks)
        .set(getChatDataKey(chatId), {
          name: ctx.chat.title,
          username: ctx.chat.username ?? "",
        } satisfies ChatData);
      if (notification.value === null) operation.set(notification.key, true);
      if (settings.value === null) operation.set(settings.key, createDefaultSettings());
      if ((await operation.commit()).ok) {
        return await ctx.reply("Чат успешно зарегистрирован.");
      }
    }

    return await ctx.reply("Настройки чата меняются. Попробуй ещё раз.");
  });

  bot.command("notification", async (ctx) => {
    if (!ctx.message || !ctx.from) return;
    if (ctx.chat.type === "private" || !(await canManageChat(bot, ctx, true))) {
      return await ctx.reply("Команда доступна владельцу группы и администратору бота.");
    }

    const [action] = ctx.match.trim().split(/\s+/);
    if (action === "get") {
      const { chatId } = await getGameChatScope(ctx.chat.id);
      const { value } = await kv.get<boolean>(getChatNotificationKey(chatId));
      return await ctx.reply(value === null
        ? "Уведомления не настроены."
        : `Уведомления ${value ? "включены" : "отключены"}.`);
    }
    if (action !== "allow" && action !== "deny") {
      return await ctx.reply("/notification get · /notification allow · /notification deny");
    }

    const receiptKey = getUpdateReceiptKey(ctx.me.id, ctx.update.update_id);
    for (let attempt = 0; attempt < 5; attempt++) {
      const { chatId, checks } = await getGameChatScope(ctx.chat.id);
      const receipt = await kv.get<boolean>(receiptKey);
      if (receipt.value) return;

      const enabled = action === "allow";
      const result = await kv.atomic()
        .check(receipt, ...checks)
        .set(getChatNotificationKey(chatId), enabled)
        .set(receiptKey, true)
        .commit();
      if (result.ok) {
        return await ctx.reply(enabled ? "Уведомления включены." : "Уведомления отключены.");
      }
    }

    return await ctx.reply("Настройки чата меняются. Попробуй ещё раз.");
  });
};
