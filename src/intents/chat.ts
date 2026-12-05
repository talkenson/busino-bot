import { Bot } from "grammy";
import {
  getChatDataKey,
  getChatSettingsKey,
  getChatNotificationKey,
} from "../keys.ts";
import { kv } from "../kv.ts";
import { createDefaultSettings, type ChatData } from "./types.ts";
import { isAdmin } from "../helpers.ts";
import { getGameChatScope } from "../chatMigration.ts";
import { getUpdateReceiptKey } from "../updateReceipt.ts";

export default (bot: Bot) => {
  bot.command("regchat", async (ctx) => {
    if (!ctx.message || !ctx.from) return;
    if (ctx.chat.type === "private" || !(await isAdmin(bot, ctx, true))) {
      return await ctx.reply("Команда доступна владельцу группы.");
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
    if (ctx.chat.type === "private" || !(await isAdmin(bot, ctx, true))) {
      return await ctx.reply("Команда доступна владельцу группы.");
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
