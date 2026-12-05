import { Bot } from "grammy";
import { getChatNotificationKey, withoutId } from "../keys.ts";
import { kv } from "../kv.ts";
import { getCurrentTelegramChatId } from "../chatMigration.ts";

export default (bot: Bot) => {
  bot.on("channel_post", async (ctx) => {
    if (ctx.chat.username !== "businonews") {
      try {
        await bot.api.leaveChat(ctx.chat.id);
      } catch (e) {
        console.error(e);
      }
      return;
    }

    const chats = await kv.list<boolean>({
      prefix: withoutId(getChatNotificationKey(1)),
    });

    const allowedChats = new Set<number>();

    for await (const chat of chats) {
      if (chat.value === true) {
        const id = parseInt(chat.key.at(-1)! as string);

        allowedChats.add(await getCurrentTelegramChatId(id));
      }
    }

    await Promise.all([...allowedChats].map(async (chatId) => {
      try {
        await bot.api.forwardMessage(
          chatId,
          ctx.chat.id,
          ctx.channelPost.message_id,
        );
      } catch (e) {
        console.error("Could not forward channel post", e);
      }
    }));
  });
};
