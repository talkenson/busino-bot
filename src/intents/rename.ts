import { Bot, type CommandContext, type Context } from "grammy";
import { ADMINS, CURRENT_KEY } from "../../constants.ts";
import { settleInactivity } from "../bankTax.ts";
import { getGameChatScope } from "../chatMigration.ts";
import { getCurrentDay } from "../helpers.ts";
import { collectList, kv } from "../kv.ts";
import { getUserKey } from "../kvKeyParts.ts";
import { isGameChatType } from "../scopeUtils.ts";
import { parsePositiveInteger } from "../slotSettings.ts";
import { formatTelegramTime } from "../telegramTime.ts";
import type { UserState } from "../types.ts";
import { getUpdateReceiptKey } from "../updateReceipt.ts";

type RenameRight = { name?: string; renamedAt?: number };

const rightsPrefix = [`${CURRENT_KEY}-rename-rights`] as const;
const salesKey = [`${CURRENT_KEY}-rename-sales`] as const;
const rightKey = (userId: number) => [...rightsPrefix, String(userId)] as const;
const renameIntervalMs = 24 * 60 * 60 * 1000;
const priceStep = 25;
const renamePrice = (sales: number | null) => 150 + priceStep * (sales ?? 0);
const priceNotice = `После каждой покупки цена для следующих игроков растёт на ${priceStep} монет.`;

export const collectPersonalRenames = async () => {
  const entries = await collectList<RenameRight>(rightsPrefix);
  return new Map(entries.flatMap(({ key, value }) =>
    value.name === undefined ? [] : [[String(key[1]), value.name] as const]
  ));
};

const buyRenameRight = async (ctx: CommandContext<Context>, userId: number, quotedPrice?: number) => {
  if (ctx.chat.type !== "group" && ctx.chat.type !== "supergroup") {
    return await ctx.reply("Право покупается в игровой группе с её баланса.");
  }

  const receiptKey = getUpdateReceiptKey(ctx.me.id, ctx.update.update_id);
  for (let attempt = 0; attempt < 5; attempt++) {
    const scope = await getGameChatScope(ctx.chat.id);
    const userKey = getUserKey(scope.chatId, userId);
    const [right, sales, user, receipt] = await kv.getMany<[RenameRight, number, UserState, boolean]>([
      rightKey(userId), salesKey, userKey, receiptKey,
    ]);
    if (receipt.value) return;
    if (right.value !== null) return await ctx.reply("Право уже куплено. Используй /rename me <новое имя>.");

    const price = renamePrice(sales.value);
    if (quotedPrice !== price) {
      return await ctx.reply(`Текущая цена — ${price} монет. ${priceNotice} Подтверди покупку командой /rename buy ${price}.`);
    }

    const state = user.value && settleInactivity(user.value, getCurrentDay()).state;
    if (!state || !Number.isSafeInteger(state.coins) || state.coins < price) {
      return await ctx.reply(`На балансе этой группы нужно ${price} монет.`);
    }

    const saleNumber = (sales.value ?? 0) + 1;
    const result = await kv.atomic()
      .check(right, sales, user, receipt, ...scope.checks)
      .set(right.key, {} satisfies RenameRight)
      .set(salesKey, saleNumber)
      .set(userKey, { ...state, coins: state.coins - price })
      .set([`${CURRENT_KEY}-events`, "rename_purchase", saleNumber], {
        userId, chatId: scope.chatId, amount: price, purchasedAt: Date.now(),
      })
      .set(receipt.key, true)
      .commit();
    if (result.ok) {
      return await ctx.reply(`Право куплено за ${price} монет. Следующая покупка будет стоить ${renamePrice(saleNumber)} монет. Теперь можно менять своё имя раз в 24 часа командой /rename me <новое имя>.`);
    }
  }
  return await ctx.reply("Баланс или цена обновляются. Попробуй ещё раз.");
};

const changePersonalName = async (ctx: CommandContext<Context>, userId: number, name: string) => {
  if (!name || [...name].length > 32 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) {
    return await ctx.reply("Используй /rename me <новое имя>. Имя должно быть в одну строку и содержать до 32 символов.");
  }

  const receiptKey = getUpdateReceiptKey(ctx.me.id, ctx.update.update_id);
  for (let attempt = 0; attempt < 5; attempt++) {
    const [right, receipt] = await kv.getMany<[RenameRight, boolean]>([rightKey(userId), receiptKey]);
    if (receipt.value) return;
    if (right.value === null) return await ctx.reply("Сначала купи право на смену имени. Цену покажет /rename.");

    const now = Date.now();
    if (right.value.renamedAt !== undefined && now < right.value.renamedAt + renameIntervalMs) {
      const availableAt = formatTelegramTime(right.value.renamedAt + renameIntervalMs);
      return await ctx.reply(`Следующая смена имени — ${availableAt}.`, { parse_mode: "HTML" });
    }
    const result = await kv.atomic()
      .check(right, receipt)
      .set(right.key, { name, renamedAt: now } satisfies RenameRight)
      .set(receipt.key, true)
      .commit();
    if (result.ok) return await ctx.reply(`Твоё имя в рейтингах — «${name}».`);
  }
  return await ctx.reply("Имя обновляется. Попробуй ещё раз.");
};

export default (bot: Bot) => {
  bot.command("rename", async (ctx) => {
    const userId = ctx.from?.id;
    if (!userId || !isGameChatType(ctx.chat.type) || ctx.message?.sender_chat) return;

    const input = ctx.match.trim();
    const [action, ...args] = input.split(/\s+/);
    if (action === "buy") {
      return await buyRenameRight(ctx, userId, args.length === 1 ? parsePositiveInteger(args[0]) : undefined);
    }
    if (action === "me") {
      return await changePersonalName(ctx, userId, input.slice(action.length).trim());
    }
    if (!input) {
      const [right, sales] = await kv.getMany<[RenameRight, number]>([rightKey(userId), salesKey]);
      if (right.value !== null) {
        return await ctx.reply("У тебя есть право менять имя в рейтингах раз в 24 часа. Используй /rename me <новое имя>.");
      }
      const price = renamePrice(sales.value);
      return await ctx.reply(`Право менять своё имя в рейтингах раз в 24 часа стоит ${price} монет за сезон. ${priceNotice} Для покупки отправь /rename buy ${price} в игровой группе.`);
    }
    if (!ADMINS.includes(String(userId))) return await ctx.reply("Используй /rename для просмотра цены или /rename me <новое имя> для смены имени.");

    const [oldName, newName] = ctx.message?.text?.split(" ", 3).slice(1) || [];
    if (!oldName || !newName) {
      return await ctx.reply("/rename <старое имя> <новое имя>. Чтобы убрать замену, укажи * вместо нового имени.");
    }

    const key = ["renames", oldName];
    if (newName === "*") {
      await kv.delete(key);
      return await ctx.reply(`Renaming for ${oldName} cleared`);
    }
    await kv.set(key, newName);
    return await ctx.reply(`Renamed ${oldName} to ${newName}`);
  });
};
