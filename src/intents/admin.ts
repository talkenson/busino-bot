import { Bot, GrammyError, type Context } from "grammy";
import type { KvKey } from "@deno/kv";
import { ADMINS, BOT_OWNER_ID, CURRENT_KEY } from "../../constants.ts";
import { formatAdminHelp } from "../adminHelp.ts";
import { getGameChatScope } from "../chatMigration.ts";
import { getChatSettingsKey } from "../keys.ts";
import { kv } from "../kv.ts";
import { setSlotCleanup } from "../slotCleanupSettings.ts";
import { getRedeemChance, getSlotPrice, getSlotQuotaPolicy, resetAllSlotQuotas, setRedeemChance, setSlotPrice } from "../slotSettings.ts";
import { grantSlotReset } from "../slotResetBank.ts";
import { getSlotResetMassGiftStatus, queueSlotResetMassGift } from "../slotResetMassGift.ts";
import { getUpdateReceiptKey } from "../updateReceipt.ts";
import type { ChatSettings } from "./types.ts";

type PanelSection = "home" | "price" | "redeemchance" | "limits" | "group" | "commands";

type ResetConfirmation = { ownerId: number; chatId: number };

const resetConfirmationKey = (botId: number, updateId: number) =>
  [`${CURRENT_KEY}-admin-reset-confirmation`, botId, updateId] as const;
const resetApplicationKey = (botId: number, updateId: number) =>
  [`${CURRENT_KEY}-admin-reset-applied`, botId, updateId] as const;
const giftConfirmationKey = (botId: number, updateId: number) =>
  [`${CURRENT_KEY}-admin-gift-confirmation`, botId, updateId] as const;

const isBotOwner = (ctx: Context) =>
  BOT_OWNER_ID !== undefined && String(ctx.from?.id) === BOT_OWNER_ID;

const redeemChanceText = async () => {
  const percentage = new Intl.NumberFormat("ru", {
    style: "percent",
    maximumFractionDigits: 2,
  }).format(await getRedeemChance());
  return `Шанс выпадения ридима — ${percentage} за крутку в группе.\n/admin redeemchance 8 — установить 8 %.`;
};

const saveConfirmation = async (ctx: Context, key: KvKey) => {
  if (!ctx.from || !ctx.chat) throw new Error("Missing confirmation owner");
  for (let attempt = 0; attempt < 5; attempt++) {
    const entry = await kv.get<ResetConfirmation>(key);
    if (entry.value) break;
    const result = await kv.atomic().check(entry).set(key, {
      ownerId: ctx.from.id,
      chatId: ctx.chat.id,
    } satisfies ResetConfirmation).commit();
    if (result.ok) break;
    if (attempt === 4) throw new Error("Could not save admin confirmation");
  }
};

const prepareGiftConfirmation = async (ctx: Context) => {
  if (!ctx.from || !ctx.chat) throw new Error("Missing gift confirmation owner");
  await saveConfirmation(ctx, giftConfirmationKey(ctx.me.id, ctx.update.update_id));
  return {
    text: "Подарить по одному сбросу в банк всем, кто уже крутил в игровых группах этого сезона?\n\nКаждый Telegram ID получит один подарок на 14 дней. Игрок сам применит его через /limits в нужной группе.",
    reply_markup: { inline_keyboard: [[{
      text: "Да, подарить сброс всем",
      callback_data: `admin-gift:${ctx.from.id}:${ctx.update.update_id}`,
    }], [{
      text: "← Панель",
      callback_data: `admin:${ctx.from.id}:home`,
    }]] },
  };
};

const massGiftStatusText = async (botId: number, ownerId: number) => {
  const status = await getSlotResetMassGiftStatus(botId, ownerId);
  if (!status) return "Массовых выдач пока не было.";
  const count = `Подарков выдано — ${status.granted}.`;
  if (status.status === "done") return `Последняя выдача завершена. ${count}`;
  if (status.status === "expired") return `Срок подарков последней выдачи истёк. ${count}`;
  return `Последняя выдача идёт. ${count}\n/admin giftreset status — обновить статус.`;
};

const prepareResetConfirmation = async (ctx: Context) => {
  if (!ctx.from || !ctx.chat) throw new Error("Missing reset confirmation owner");
  await saveConfirmation(ctx, resetConfirmationKey(ctx.me.id, ctx.update.update_id));
  return {
    text: "Сбросить пятичасовые и недельные лимиты у всех игроков во всех группах?\n\nНовые периоды начнутся со следующей успешной крутки каждого игрока. Сбросы в банке сохранят свои сроки.",
    reply_markup: { inline_keyboard: [[{
      text: "Да, сбросить оба лимита всем",
      callback_data: `admin-reset:${ctx.from.id}:${ctx.update.update_id}`,
    }], [{
      text: "← Панель",
      callback_data: `admin:${ctx.from.id}:home`,
    }]] },
  };
};

const isGroup = (ctx: Context) =>
  ctx.chat?.type === "group" || ctx.chat?.type === "supergroup";

const isBotAdmin = (ctx: Context) =>
  ctx.from !== undefined && ADMINS.includes(ctx.from.id.toString());

const panel = async (ctx: Context, ownerId: number, section: PanelSection) => {
  const callback = (action: string) => `admin:${ownerId}:${action}`;
  const back = [{ text: "← Панель", callback_data: callback("home") }];
  const keyboard = { inline_keyboard: [back] };

  if (section === "price") {
    const { price } = await getSlotPrice();
    keyboard.inline_keyboard.unshift([8, 9, 10, 11].map((value) => ({
      text: `${value === price ? "✓ " : ""}${value} монет`,
      callback_data: callback(`price-${value}`),
    })));
    return {
      text: `Цена крутки — ${price} монет во всех группах.\n\nВыбери цену кнопкой или отправь /admin price 9.\n/admin price reset — вернуть цену из настроек запуска.`,
      reply_markup: keyboard,
    };
  }

  if (section === "redeemchance") {
    return { text: await redeemChanceText(), reply_markup: keyboard };
  }

  if (section === "limits") {
    const { policy } = await getSlotQuotaPolicy();
    keyboard.inline_keyboard.unshift([{
      text: "Сбросить оба лимита всем",
      callback_data: callback("resetall"),
    }]);
    if (isBotOwner(ctx)) {
      keyboard.inline_keyboard.unshift([{
        text: "Подарить сброс в банк всем",
        callback_data: callback("giftall"),
      }, {
        text: "Статус выдачи",
        callback_data: callback("giftstatus"),
      }]);
    }
    return {
      text: [
        `Квоты всех групп — ${policy.windowLimit} круток за 5 часов и ${policy.weekLimit} за неделю.`,
        "",
        "/admin limits 6 32 — изменить квоты",
        "/admin limits reset — вернуть настройки запуска",
        "/admin resetall — сбросить оба лимита всем после подтверждения",
        "/admin resetweek — обновить недельную квоту всем",
        ...(isBotOwner(ctx) ? [
          "/admin giftreset <id игрока> — подарить сброс обоих лимитов на 14 дней",
          "Можно отправить /admin giftreset ответом на сообщение игрока.",
          "/admin giftreset all — подарить по одному сбросу всем",
          "/admin giftreset status — статус массовой выдачи",
        ] : []),
        isGroup(ctx)
          ? "/admin resetlimits <id игрока> [window|week|all] — сбросить квоты игрока здесь"
          : "/admin resetlimits <id группы> <id игрока> [window|week|all] — сбросить квоты игрока",
      ].join("\n"),
      reply_markup: keyboard,
    };
  }

  if (section === "group") {
    if (!isGroup(ctx) || !ctx.chat) {
      return {
        text: "Открой /admin в нужной группе, чтобы настроить очистку и скачки.",
        reply_markup: keyboard,
      };
    }
    const { chatId } = await getGameChatScope(ctx.chat.id);
    const { value } = await kv.get<ChatSettings>(getChatSettingsKey(chatId));
    const enabled = value?.slotCleanup === true;
    keyboard.inline_keyboard.unshift([{
      text: enabled ? "Отключить очистку 🎰" : "Включить очистку 🎰",
      callback_data: callback(enabled ? "cleanup-off" : "cleanup-on"),
    }]);
    return {
      text: [
        `Настройки этой группы · ${ctx.chat.id}`,
        `Очистка слотов ${enabled ? "включена" : "отключена"}. Боту нужно право «Удаление сообщений».`,
        "",
        "/horse time — время скачек",
        "/horse time 16:00 — изменить время, UTC+7",
        "/horserun — запустить скачки сейчас",
        "/slotcleanup on или off — изменить очистку командой",
        "/notification get — статус уведомлений",
        "/notification allow или deny — включить или отключить уведомления",
        "/regchat — зарегистрировать группу",
      ].join("\n"),
      reply_markup: keyboard,
    };
  }

  if (section === "commands") {
    return { text: formatAdminHelp(isBotOwner(ctx)), reply_markup: keyboard };
  }

  const [{ price }, { policy }] = await Promise.all([
    getSlotPrice(),
    getSlotQuotaPolicy(),
  ]);
  return {
    text: `Управление ботом\n\nКрутка — ${price} монет.\nКвоты — ${policy.windowLimit} за 5 часов и ${policy.weekLimit} за неделю.\nЦена и квоты действуют во всех группах.`,
    reply_markup: { inline_keyboard: [
      ...(isBotOwner(ctx) ? [[
        { text: "Цена крутки", callback_data: callback("price") },
        { text: "Шанс ридима", callback_data: callback("redeemchance") },
      ]] : []),
      [{ text: "Квоты и сброс", callback_data: callback("limits") }],
      ...(isGroup(ctx) ? [[{ text: "Настройки этой группы", callback_data: callback("group") }]] : []),
      [{ text: "Все команды", callback_data: callback("commands") }],
    ] },
  };
};

export default (bot: Bot) => {
  bot.command("admin", async (ctx, next) => {
    const [action, ...args] = ctx.match.trim().split(/\s+/);
    if (action && action !== "help" && action !== "giftreset" && action !== "resetall" && action !== "redeemchance") return await next();
    if (!isBotAdmin(ctx) || !ctx.from || ctx.message?.sender_chat) {
      return await ctx.reply("Панель доступна администратору бота от своего имени.");
    }
    if (!ctx.chat || !["private", "group", "supergroup"].includes(ctx.chat.type)) return;
    if (action === "help") {
      return await ctx.reply(formatAdminHelp(isBotOwner(ctx)));
    }
    if (action === "redeemchance") {
      if (!isBotOwner(ctx)) return await ctx.reply("Шанс ридима настраивается владельцем бота.");
      if (args.length > 0) {
        const [input] = args;
        const percent = Number(input.replace(",", "."));
        if (args.length !== 1 || !/^\d+(?:[.,]\d{1,2})?$/.test(input) || percent > 100) {
          return await ctx.reply("Укажи шанс от 0 до 100 %. Например, /admin redeemchance 8.");
        }
        const receipt = getUpdateReceiptKey(ctx.me.id, ctx.update.update_id);
        if (!(await setRedeemChance(percent / 100, receipt))) return;
      }
      return await ctx.reply(await redeemChanceText());
    }
    if (action === "giftreset") {
      if (!isBotOwner(ctx)) return await ctx.reply("Дарить сбросы может только владелец бота.");
      if (args.length === 1 && args[0] === "all") {
        const view = await prepareGiftConfirmation(ctx);
        return await ctx.reply(view.text, {
          reply_markup: view.reply_markup,
          message_thread_id: ctx.message?.is_topic_message ? ctx.message.message_thread_id : undefined,
        });
      }
      if (args.length === 1 && args[0] === "status") {
        return await ctx.reply(await massGiftStatusText(ctx.me.id, ctx.from.id));
      }
      const replied = ctx.message?.reply_to_message;
      const target = args.length === 0 && !replied?.sender_chat && !replied?.from?.is_bot
        ? replied?.from?.id
        : args.length === 1 && /^[1-9]\d*$/.test(args[0]) ? Number(args[0]) : undefined;
      if (target === undefined || !Number.isSafeInteger(target) || target <= 0) {
        return await ctx.reply("/admin giftreset <id игрока> или ответь этой командой на сообщение игрока.");
      }
      const result = await grantSlotReset(target, ctx.from.id, getUpdateReceiptKey(ctx.me.id, ctx.update.update_id));
      return await ctx.reply(result === "granted"
        ? `Игроку ${target} выдан сброс обоих лимитов. Он действует 14 дней и доступен через /limits.`
        : result === "duplicate" ? "Этот подарок уже выдан." : "Банк меняется. Попробуй ещё раз.");
    }
    if (action === "resetall") {
      if (args.length > 0) return await ctx.reply("/admin resetall — сбросить оба лимита всем после подтверждения");
      const view = await prepareResetConfirmation(ctx);
      return await ctx.reply(view.text, {
        reply_markup: view.reply_markup,
        message_thread_id: ctx.message?.is_topic_message ? ctx.message.message_thread_id : undefined,
      });
    }
    const view = await panel(ctx, ctx.from.id, "home");
    return await ctx.reply(view.text, {
      reply_markup: view.reply_markup,
      message_thread_id: ctx.message?.is_topic_message ? ctx.message.message_thread_id : undefined,
    });
  });

  bot.callbackQuery(/^admin-gift:(\d+):(\d+)$/, async (ctx) => {
    const [, owner, source] = ctx.match;
    if (!isBotOwner(ctx) || ctx.from.id.toString() !== owner) {
      return await ctx.answerCallbackQuery({ text: "Дарить сбросы может только владелец бота." });
    }
    const sourceUpdateId = Number(source);
    if (!Number.isSafeInteger(sourceUpdateId) || !ctx.chat || !ctx.callbackQuery.message) {
      return await ctx.answerCallbackQuery({ text: "Открой подтверждение через /admin giftreset all." });
    }
    const { value } = await kv.get<ResetConfirmation>(giftConfirmationKey(ctx.me.id, sourceUpdateId));
    if (!value || value.ownerId !== ctx.from.id || value.chatId !== ctx.chat.id) {
      return await ctx.answerCallbackQuery({ text: "Открой подтверждение через /admin giftreset all." });
    }
    const result = await queueSlotResetMassGift(ctx.me.id, sourceUpdateId, ctx.from.id);
    await ctx.answerCallbackQuery({
      text: result === "queued" ? "Выдача подарков запущена." : "Эта выдача уже запущена.",
    });
    try {
      await ctx.editMessageText(await massGiftStatusText(ctx.me.id, ctx.from.id), {
        reply_markup: { inline_keyboard: [[{
          text: "Обновить статус",
          callback_data: `admin:${ctx.from.id}:giftstatus`,
        }]] },
      });
    } catch (error) {
      if (!(error instanceof GrammyError) || !/message is not modified/i.test(error.description)) {
        console.error("Could not update mass gift confirmation", error);
      }
    }
  });

  bot.callbackQuery(/^admin-reset:(\d+):(\d+)$/, async (ctx) => {
    const [, owner, source] = ctx.match;
    if (!isBotAdmin(ctx) || ctx.from.id.toString() !== owner) {
      return await ctx.answerCallbackQuery({ text: "Подтверждение доступно его администратору." });
    }
    const sourceUpdateId = Number(source);
    if (!Number.isSafeInteger(sourceUpdateId) || !ctx.chat || !ctx.callbackQuery.message) {
      return await ctx.answerCallbackQuery({ text: "Открой подтверждение заново через /admin resetall." });
    }
    const { value } = await kv.get<ResetConfirmation>(resetConfirmationKey(ctx.me.id, sourceUpdateId));
    if (!value || value.ownerId !== ctx.from.id || value.chatId !== ctx.chat.id) {
      return await ctx.answerCallbackQuery({ text: "Открой подтверждение заново через /admin resetall." });
    }
    const receiptKey = resetApplicationKey(ctx.me.id, sourceUpdateId);
    const updated = await resetAllSlotQuotas(receiptKey);
    if (!updated && !(await kv.get<boolean>(receiptKey)).value) {
      return await ctx.answerCallbackQuery({ text: "Лимиты меняются. Нажми ещё раз." });
    }
    await ctx.answerCallbackQuery({ text: updated ? "Оба лимита сброшены всем." : "Этот сброс уже применён." });
    try {
      await ctx.editMessageText("Пятичасовые и недельные лимиты сброшены во всех группах. Новые периоды начнутся с первой крутки.", {
        reply_markup: { inline_keyboard: [] },
      });
    } catch (error) {
      if (!(error instanceof GrammyError) || !/message is not modified/i.test(error.description)) {
        console.error("Could not update reset confirmation", error);
      }
    }
  });

  bot.callbackQuery(/^admin:(\d+):(home|price|redeemchance|limits|group|commands|resetall|giftall|giftstatus|price-(?:8|9|10|11)|cleanup-(?:on|off))$/, async (ctx) => {
    const [, owner, action] = ctx.match;
    if (!isBotAdmin(ctx) || ctx.from.id.toString() !== owner) {
      return await ctx.answerCallbackQuery({ text: "Эта панель доступна её администратору." });
    }
    const message = ctx.callbackQuery.message;
    if (!message || !ctx.chat || !["private", "group", "supergroup"].includes(ctx.chat.type)) {
      return await ctx.answerCallbackQuery({ text: "Открой новую панель через /admin." });
    }
    if ((action === "redeemchance" || action === "price" || action.startsWith("price-")) && !isBotOwner(ctx)) {
      return await ctx.answerCallbackQuery({ text: "Настройка доступна владельцу бота." });
    }

    if (action === "giftall" || action === "giftstatus") {
      if (!isBotOwner(ctx)) {
        return await ctx.answerCallbackQuery({ text: "Дарить сбросы может только владелец бота." });
      }
      const view = action === "giftall"
        ? await prepareGiftConfirmation(ctx)
        : {
          text: await massGiftStatusText(ctx.me.id, ctx.from.id),
          reply_markup: { inline_keyboard: [[{
            text: "Обновить статус",
            callback_data: `admin:${ctx.from.id}:giftstatus`,
          }], [{
            text: "← Панель",
            callback_data: `admin:${ctx.from.id}:home`,
          }]] },
        };
      await ctx.answerCallbackQuery();
      try {
        await ctx.editMessageText(view.text, { reply_markup: view.reply_markup });
      } catch (error) {
        if (error instanceof GrammyError && /message is not modified/i.test(error.description)) return;
        await ctx.reply(view.text, {
          reply_markup: view.reply_markup,
          message_thread_id: "is_topic_message" in message && message.is_topic_message
            ? message.message_thread_id : undefined,
        });
      }
      return;
    }

    if (action === "resetall") {
      const view = await prepareResetConfirmation(ctx);
      await ctx.answerCallbackQuery();
      try {
        await ctx.editMessageText(view.text, { reply_markup: view.reply_markup });
      } catch (error) {
        if (error instanceof GrammyError && /message is not modified/i.test(error.description)) return;
        await ctx.reply(view.text, { reply_markup: view.reply_markup });
      }
      return;
    }

    const receiptKey = getUpdateReceiptKey(ctx.me.id, ctx.update.update_id);
    let section: PanelSection;
    let notice: string | undefined;
    if (action.startsWith("price-")) {
      const price = Number(action.slice("price-".length));
      const updated = await setSlotPrice(price, receiptKey);
      const receipt = updated ? undefined : await kv.get<boolean>(receiptKey);
      if (!updated && !receipt?.value) {
        return await ctx.answerCallbackQuery({ text: "Цена меняется. Нажми ещё раз." });
      }
      section = "price";
      notice = updated ? `Цена — ${price} монет во всех группах.` : "Изменение уже сохранено.";
    } else if (action.startsWith("cleanup-")) {
      if (!isGroup(ctx)) {
        return await ctx.answerCallbackQuery({ text: "Настройка доступна в группе." });
      }
      const enabled = action === "cleanup-on";
      const result = await setSlotCleanup(ctx.chat.id, enabled, receiptKey);
      if (result === "retry") {
        return await ctx.answerCallbackQuery({ text: "Настройка меняется. Нажми ещё раз." });
      }
      section = "group";
      notice = result === "duplicate"
        ? "Изменение уже сохранено."
        : enabled ? "Очистка слотов включена." : "Очистка слотов отключена.";
    } else {
      section = action as PanelSection;
    }

    await ctx.answerCallbackQuery({ text: notice });
    const view = await panel(ctx, ctx.from.id, section);
    try {
      await ctx.editMessageText(view.text, { reply_markup: view.reply_markup });
    } catch (error) {
      if (error instanceof GrammyError && /message is not modified/i.test(error.description)) return;
      console.error("Could not update admin panel", error);
      await ctx.reply(view.text, {
        reply_markup: view.reply_markup,
        message_thread_id: "is_topic_message" in message && message.is_topic_message
          ? message.message_thread_id
          : undefined,
      });
    }
  });
};
