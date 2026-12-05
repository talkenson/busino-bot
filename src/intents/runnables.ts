import { Bot, type CommandContext, type Context } from "grammy";
import { DateTime } from "luxon";
import {
  getCurrentDay,
  getDateFromMillis,
  getDaysBetween,
  getUserKey,
  getUserStateSafe,
  initUserState,
  stripFirst,
} from "../helpers.ts";
import { locales } from "../locales.ts";
import {
  ADMINS,
  CURRENT_KEY,
  DAYS_OF_INACTIVITY_TO_HIDE_IN_TOP,
} from "../../constants.ts";
import { collectList, kv } from "../kv.ts";
import { formatUserToPlace } from "../utils.ts";
import type { UserState } from "../types.ts";
import {
  applyRunGetUserGroupChat,
  applyRunPayGroupChat,
  isGameChatType,
  parseRunGetUserArgs,
  parseRunPayArgs,
  parseUserStateKey,
} from "../scopeUtils.ts";
import {
  getSlotPrice,
  getSlotQuotaPolicy,
  parsePositiveInteger,
  resetAllSlotWeeks,
  setSlotPrice,
  setSlotQuotaPolicy,
} from "../slotSettings.ts";
import { getSlotLimits, resetSlotQuota, SLOT_WINDOW_HOURS } from "../slotQuota.ts";
import { getLastSpinDayUtc, settleInactivity } from "../bankTax.ts";
import { formatRedeemAnalytics } from "../redeemJournal.ts";
import { getGameChatScope } from "../chatMigration.ts";
import { getUpdateReceiptKey } from "../updateReceipt.ts";

export default (bot: Bot) => {
  bot.command("run", async (ctx) => {
    const userId = ctx.from?.id;

    if (!userId || !ctx?.message?.message_id) return;

    const isAdminUser = ADMINS.includes(userId.toString());

    if (!isAdminUser) {
      return await ctx.reply("У вас нет прав, доступно только владельцу бота", {
        reply_parameters: {
          message_id: ctx.message?.message_id,
        },
      });
    }

    const [action, ...args] = stripFirst(ctx.message.text).split(/\s+/);
    const receiptKey = getUpdateReceiptKey(ctx.me.id, ctx.update.update_id);

    if (action === "price") {
      const [input] = args;
      if (args.length > 1) {
        return await ctx.reply("/run price <цена или reset>");
      }
      if (input === "reset") {
        if (!(await setSlotPrice(null, receiptKey))) return;
      } else if (input !== undefined) {
        const price = parsePositiveInteger(input);
        if (price === undefined) {
          return await ctx.reply("Цена должна быть целым числом больше нуля.");
        }
        if (!(await setSlotPrice(price, receiptKey))) return;
      }

      const { price, source } = await getSlotPrice();
      return await ctx.reply(
        `Крутка в этом сезоне стоит ${price} (${source}) во всех группах.\n/run price <цена> меняет её, /run price reset возвращает настройку из .env.`,
      );
    } else if (action === "limits") {
      if (args.length === 1 && args[0] === "reset") {
        if (!(await setSlotQuotaPolicy(null, receiptKey))) return;
      } else if (args.length > 0) {
        const [window, week] = args;
        const windowLimit = parsePositiveInteger(window);
        const weekLimit = week === undefined ? undefined : parsePositiveInteger(week);
        if (args.length !== 2 || windowLimit === undefined || weekLimit === undefined) {
          return await ctx.reply("/run limits <круток за окно> <круток за неделю> или /run limits reset");
        }
        if (!(await setSlotQuotaPolicy({ windowLimit, weekLimit }, receiptKey))) return;
      }

      const { policy, hasOverride } = await getSlotQuotaPolicy();
      const source = hasOverride ? "из /run limits" : "из настроек запуска";
      return await ctx.reply(
        `Квоты сезона во всех группах — ${policy.windowLimit} за ${SLOT_WINDOW_HOURS} часов и ${policy.weekLimit} за неделю (${source}).\n/run limits <окно> <неделя> меняет квоты, /run limits reset возвращает настройки запуска.`,
      );
    } else if (action === "resetweek") {
      if (args.length > 0) return await ctx.reply("/run resetweek");

      if (!(await resetAllSlotWeeks(receiptKey))) return;
      return await ctx.reply(
        "Недельные квоты сброшены во всех группах сезона. У каждого игрока новая неделя начнётся со следующей крутки.",
      );
    } else if (action === "resetlimits") {
      const privateChat = ctx.chat.type === "private";
      const targetArgCount = privateChat ? 2 : 1;
      const scope = args[targetArgCount] ?? "all";
      const target = applyRunGetUserGroupChat(
        parseRunGetUserArgs(ctx.chat.type, args.slice(0, targetArgCount)),
        ctx.chat.id,
      );
      if (
        args.length > targetArgCount + 1 ||
        !target.ok ||
        !Number.isSafeInteger(target.forUserId) ||
        target.forUserId < 1 ||
        !Number.isSafeInteger(target.targetChatId) ||
        target.targetChatId >= 0 ||
        (scope !== "window" && scope !== "week" && scope !== "all")
      ) {
        const groupArg = privateChat ? "<id группы> " : "";
        return await ctx.reply(`/run resetlimits ${groupArg}<id игрока> [window|week|all]`);
      }

      const { targetChatId, forUserId } = target;
      for (let attempt = 0; attempt < 5; attempt++) {
        const chatScope = await getGameChatScope(targetChatId);
        const key = getUserKey(chatScope.chatId, forUserId);
        const [[entry, receipt], { policy, checks }] = await Promise.all([
          kv.getMany<[UserState, boolean]>([key, receiptKey]),
          getSlotQuotaPolicy(),
        ]);
        if (receipt.value) return;
        if (!entry.value) return await ctx.reply("У игрока пока нет счёта в этой группе.");

        const now = DateTime.now().toMillis();
        const slotQuota = resetSlotQuota(entry.value, now, scope, policy);
        const result = await kv
          .atomic()
          .check(entry, receipt, ...chatScope.checks, ...checks)
          .set(key, { ...entry.value, slotQuota })
          .set(receiptKey, true)
          .commit();
        if (!result.ok) continue;

        const scopeName = scope === "window" ? "окно" : scope === "week" ? "неделю" : "обе квоты";
        const limits = getSlotLimits({ ...entry.value, slotQuota }, now, policy);
        return await ctx.reply(
          `Сбросил ${scopeName} игроку ${forUserId} в группе ${targetChatId}.\n${locales.slotLimits(limits)}`,
        );
      }

      return await ctx.reply("Лимиты менялись одновременно со сбросом. Попробуй ещё раз.");
    } else if (action === "analytics") {
      if (ctx.chat.type !== "private") {
        return await ctx.reply("Открой /run analytics в личке с ботом.");
      }
      const [period, group] = args;
      const days = period === undefined ? 7 : Number(period);
      const chatId = group === undefined ? undefined : Number(group);
      if (
        args.length > 2 ||
        (period !== undefined && !/^\d+$/.test(period)) ||
        !Number.isSafeInteger(days) ||
        days <= 0 ||
        (group !== undefined &&
          (!/^-[1-9]\d*$/.test(group) || !Number.isSafeInteger(chatId)))
      ) {
        return await ctx.reply("/run analytics [число дней] [id группы]");
      }
      const groupScope = chatId === undefined ? undefined : await getGameChatScope(chatId);
      return await ctx.reply(await formatRedeemAnalytics(days, groupScope?.chatId));
    } else if (action === "userinfo") {
      if (!ctx.message.reply_to_message) {
        await ctx.reply(
          "Ответьте на сообщение пользователя с этой командой чтобы узнать его ID",
          {
            reply_parameters: {
              message_id: ctx.message?.message_id,
            },
          },
        );
        return;
      }
      await ctx.reply(
        `ID отправителя: <code>${ctx.message.reply_to_message.from?.id ?? "unknown"}</code>`,
        {
          reply_parameters: {
            message_id: ctx.message?.message_id,
          },
          parse_mode: "HTML",
        },
      );
    } else if (action === "pay") {
      if (!ctx.chat) return;
      const payParsed = applyRunPayGroupChat(
        parseRunPayArgs(ctx.chat.type, args),
        ctx.chat.id,
      );
      if (!payParsed.ok) {
        await ctx.reply(payParsed.message, {
          reply_parameters: { message_id: ctx.message?.message_id },
        });
        return;
      }
      const { targetChatId, forUserId, amount } = payParsed;

      const repliedUser = ctx.message.reply_to_message?.from;
      const displayName = repliedUser?.id === forUserId
        ? repliedUser.username || repliedUser.first_name
        : `User ID: ${forUserId}`;
      for (let attempt = 0; attempt < 5; attempt++) {
        const scope = await getGameChatScope(targetChatId);
        const key = getUserKey(scope.chatId, forUserId);
        const [entry, receipt] = await kv.getMany<[UserState, boolean]>([key, receiptKey]);
        if (receipt.value) return;
        const currentDay = getCurrentDay();
        const user = entry.value ?? initUserState(displayName, currentDay);
        const { state } = settleInactivity(user, currentDay);
        const coins = state.coins + amount;
        if (!Number.isSafeInteger(coins)) {
          return await ctx.reply("Итоговый баланс должен быть целым числом в допустимом диапазоне.");
        }
        const result = await kv
          .atomic()
          .check(entry, receipt, ...scope.checks)
          .set(key, { ...state, coins })
          .set(receiptKey, true)
          .commit();
        if (!result.ok) continue;

        await ctx.reply(
          `Баланс юзера ${state.displayName} (${forUserId}) \n\
${state.coins}${amount >= 0 ? `+${amount}` : amount} -> ${coins}`,
          { reply_parameters: { message_id: ctx.message.message_id } },
        );

        return;
      }

      return await ctx.reply(
        "Баланс меняется одновременно с начислением. Попробуй ещё раз.",
      );
    } else if (action === "getUser") {
      if (!ctx.chat) return;
      const getParsed = applyRunGetUserGroupChat(
        parseRunGetUserArgs(ctx.chat.type, args),
        ctx.chat.id,
      );
      if (!getParsed.ok) {
        await ctx.reply(getParsed.message, {
          reply_parameters: { message_id: ctx.message?.message_id },
        });
        return;
      }
      const { targetChatId, forUserId } = getParsed;

      const scope = await getGameChatScope(targetChatId);
      const userData = await kv.get<UserState>(getUserKey(scope.chatId, forUserId));

      await ctx.reply(JSON.stringify(userData, null, 2), {
        reply_parameters: {
          message_id: ctx.message?.message_id,
        },
      });
    } else {
      await ctx.reply(
        "available: \n\
- /run price [цена или reset] — цена крутки для всех групп \n\
- /run limits [окно неделя или reset] — квоты всех групп \n\
- /run resetweek — сброс недельной квоты всем группам сезона \n\
- /run resetlimits [id группы в личке] <id игрока> [window|week|all] — сброс квоты игроку \n\
- /run analytics [дни] [id группы] — пары редимов за период, в личке \n\
- userinfo (replied) \n\
- pay: в группе — /run pay <user_id> <amount>; в личке — /run pay <group_chat_id> <user_id> <amount> \n\
- getUser: в группе — /run getUser <user_id>; в личке — /run getUser <group_chat_id> <user_id>",
        {
          reply_parameters: {
            message_id: ctx.message?.message_id,
          },
        },
      );
    }

    return;
  });

  bot.command("__debug", async (ctx) => {
    await ctx.reply(
      Object.entries({
        userId: ctx.from?.id,
        chatId: ctx.chat?.id,
      })
        .map(([key, value]) => `${key} : ${value}`)
        .join("\n"),
      {
        reply_to_message_id: ctx.message?.message_id,
      },
    );
  });

  bot.command("help", async (ctx) => {
    const [{ price }, { policy }] = await Promise.all([
      getSlotPrice(),
      getSlotQuotaPolicy(),
    ]);
    await ctx.reply(locales.help(price, policy), {
      reply_to_message_id: ctx.update.message?.message_id,
    });
  });

  bot.command("rename", async (ctx) => {
    const id = ctx.from?.id;

    if (!id || !ADMINS.includes(id.toString())) return;

    const [oldName, newName] = ctx.message?.text?.split(" ", 3).slice(1) || [];
    if (!oldName || !newName) {
      await ctx.reply("... <old_name> <new_name/* to clear>");
      return;
    }

    if (newName === "*") {
      await kv.delete(["renames", oldName]);
      await ctx.reply(`Renaming for ${oldName} cleared`);
      return;
    }

    const key = ["renames", oldName];
    await kv.set(key, newName);

    await ctx.reply(`Renamed ${oldName} to ${newName}`);
  });

  bot.command("renames", async (ctx) => {
    const id = ctx.from?.id;

    if (!id || !ADMINS.includes(id.toString())) return;

    const renames = await collectList(["renames"]);

    await ctx.reply(`${JSON.stringify(renames, null, 2)}`);
  });

  const showTop = async (ctx: CommandContext<Context>, global: boolean) => {
    if (!ctx.chat || !isGameChatType(ctx.chat.type)) {
      return;
    }

    if (!global && ctx.chat.type === "private") {
      await ctx.reply("Топ группы доступен в самой группе. Общий топ — /topall.");
      return;
    }

    const prefix = global
      ? [CURRENT_KEY]
      : [CURRENT_KEY, (await getGameChatScope(ctx.chat.id)).chatId.toString()];
    const users = kv.list<UserState>({ prefix });
    const full = ctx.match.trim().split(/\s+/)[0] === "full";
    const today = getCurrentDay();

    const bestByUser = new Map<string, UserState>();

    const [renameEntries, quotaSettings] = await Promise.all([
      collectList<string>(["renames"]),
      global ? undefined : getSlotQuotaPolicy(),
    ]);
    const renames = Object.fromEntries(renameEntries.map(({ key, value }) => [key[1], value]));

    for await (const user of users) {
      const key = parseUserStateKey(user.key, CURRENT_KEY);
      if (!key || !/^-[1-9]\d*$/.test(key.chatId)) continue;

      const lastSpinDay = getLastSpinDayUtc(user.value);
      if (
        lastSpinDay === null ||
        !Number.isFinite(user.value.coins) ||
        getDaysBetween(today, getDateFromMillis(lastSpinDay)) >=
          DAYS_OF_INACTIVITY_TO_HIDE_IN_TOP
      ) {
        continue;
      }

      const { state } = settleInactivity(user.value, today);
      const previous = bestByUser.get(key.userId);
      if (previous && previous.coins >= state.coins) continue;

      bestByUser.set(key.userId, {
        ...state,
        displayName: Object.hasOwn(renames, state.displayName)
          ? renames[state.displayName]
          : state.displayName,
      });
    }

    const usersTop = [...bestByUser.values()].sort((a, b) => b.coins - a.coins);
    if (usersTop.length === 0) {
      await ctx.reply(
        "Опа, в топе никого! Похоже никто не крутил последнее время!",
      );
      return;
    }

    const usersByPlace: UserState[][] = [];
    for (const user of usersTop) {
      const currentPlace = usersByPlace.at(-1);
      if (currentPlace?.[0].coins === user.coins) {
        currentPlace.push(user);
      } else {
        if (!full && usersByPlace.length === 15) break;
        usersByPlace.push([user]);
      }
    }

    const lines = usersByPlace.flatMap((users, i) => {
      const names = users.map((user) =>
        formatUserToPlace(user, i === 0, !global, quotaSettings?.policy)
      );
      const place = `${i + 1}.`;
      return names.length === 1
        ? [`${place} ${names[0]}`]
        : [place, ...names.map((name) => `  - ${name}`)];
    });

    const title = global
      ? "🏆 Топ всех групп по лучшему балансу"
      : locales.topPlayers();
    const command = global ? "/topall" : "/top";
    if (!full) lines.push(`\n${command} full — показать всех`);
    if (!global) lines.push(locales.hiddenReminder());

    const replyOptions = {
      reply_parameters: { message_id: ctx.msg.message_id },
    };
    let message = [title, ...lines].join("\n");
    while (message.length > 4096) {
      let end = message.lastIndexOf("\n", 4096);
      if (end < 1) {
        end = /[\uDC00-\uDFFF]/.test(message[4096]) ? 4095 : 4096;
      }
      await ctx.reply(message.slice(0, end), replyOptions);
      message = message.slice(message[end] === "\n" ? end + 1 : end);
    }
    if (message) await ctx.reply(message, replyOptions);
  };

  bot.command("top", (ctx) => showTop(ctx, false));
  bot.command("topall", (ctx) => showTop(ctx, true));

  bot.command("limit", async (ctx) => {
    if (!ctx.chat || !isGameChatType(ctx.chat.type)) return;
    const user = await getUserStateSafe(ctx);
    if (!user) return;

    const { policy } = await getSlotQuotaPolicy();
    const limits = getSlotLimits(user, DateTime.now().toMillis(), policy);
    await ctx.reply(locales.slotLimits(limits), {
      reply_parameters: {
        message_id: ctx.msg.message_id,
        allow_sending_without_reply: true,
      },
    });
  });

  bot.command("balance", async (ctx) => {
    const id = ctx.from?.id;
    if (!id || !ctx.chat || !isGameChatType(ctx.chat.type)) {
      return;
    }

    const user = await getUserStateSafe(ctx);
    if (!user) return;

    const { policy } = await getSlotQuotaPolicy();
    const now = DateTime.now().toMillis();
    const today = getDateFromMillis(now).startOf("day");
    const { state, tax, days } = settleInactivity(user, today);
    const lastSpinDay = getLastSpinDayUtc(state);
    const hiddenText = lastSpinDay === null
      ? "Сыграй в слоты, чтобы попасть в топ."
      : getDaysBetween(today, getDateFromMillis(lastSpinDay)) >=
          DAYS_OF_INACTIVITY_TO_HIDE_IN_TOP
        ? locales.yourBalanceHidden()
        : "";

    await ctx.reply(
      [
        locales.yourBalance(state.coins),
        locales.slotLimits(getSlotLimits(user, now, policy)),
        days > 0 ? locales.bankTax(tax, days).trim() : "",
        hiddenText,
      ].filter(Boolean).join("\n"),
      {
        reply_to_message_id: ctx.update.message?.message_id,
        parse_mode: "HTML",
      },
    );
  });
};
