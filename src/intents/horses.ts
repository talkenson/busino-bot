import { Bot } from "grammy";
import { kv } from "../kv.ts";
import {
  getCurrentDay,
  getUserKey,
  initUserState,
  stripFirst,
} from "../helpers.ts";
import { createHorsesKey, getHorseKey } from "../kvKeyParts.ts";
import type { UserState } from "../types.ts";
import { ADMINS } from "../../constants.ts";
import { drawHorses } from "../generators/draw.ts";
import { createSpeeds } from "../generators/horse_sequence.ts";
import {
  getRaceAnimationDuration,
  renderFramesToGIF,
} from "../generators/renderFramesToGIF.ts";
import { InputFile } from "grammy";
import { locales } from "../locales.ts";
import { isGameChatType } from "../scopeUtils.ts";
import { settleInactivity } from "../bankTax.ts";
import { getGameChatScope } from "../chatMigration.ts";
import { getUpdateReceiptKey } from "../updateReceipt.ts";
import { createSeededRandom } from "../rng.ts";
import {
  getHorsePool,
  getActiveHorsePoolKey,
  startHorseRace,
  settleHorseRace,
  HORSE_COUNT,
  type HorseBet,
  type HorseRace,
  type HorseResult,
  type RunningRace,
} from "../horseSettlement.ts";
import {
  formatHorseSchedule,
  getHorseSchedule,
  parseHorseTime,
  setHorseSchedule,
} from "../horseSchedule.ts";

export { createHorsesKey };

const resultCaption = ({
  winner,
  bank,
  paid,
}: Pick<HorseResult, "winner" | "bank" | "paid">) =>
  [
    `Выиграла лошадь ${winner + 1}.`,
    bank && paid === 0
      ? `На неё никто не поставил. Весь банк (${bank}) забирает бот.`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

export const runHorseRace = async (
  bot: Bot,
  physicalChatId: number,
  race: RunningRace,
  replyTo?: number,
) => {
  const { winner } = race;
  const seed = Number.parseInt(race.id.slice(0, 8), 16);
  const { buffers, height, width } = drawHorses(
    createSpeeds(HORSE_COUNT, winner, createSeededRandom(seed)),
  );
  const settled = await settleHorseRace(
    physicalChatId,
    race.id,
    Uint8Array.from(buffers.at(-1)!),
  );
  if (settled === null) return false;

  const { payouts: txs, result } = settled;
  const resultLines =
    txs.length > 0
      ? [
          resultCaption({ winner }),
          "<b>Поздравляем победителей!</b>",
          ...txs.map(
            (tx, index) =>
              `<a href="tg://user?id=${tx.to}">Победитель ${index + 1}</a> — <b>+${tx.amount}</b>`,
          ),
        ]
      : [resultCaption(result)];
  const announceResult = async () => {
    try {
      let message = "";
      for (const line of resultLines) {
        if (message.length + line.length + 1 > 4096) {
          await bot.api.sendMessage(physicalChatId, message, { parse_mode: "HTML" });
          message = "";
        }
        message += message ? `\n${line}` : line;
      }
      if (message) {
        await bot.api.sendMessage(physicalChatId, message, { parse_mode: "HTML" });
      }
    } catch (error) {
      console.error("Could not announce horse race result", error);
    }
  };
  try {
    const gifBuffer = await renderFramesToGIF(buffers, { height, width });
    await bot.api.sendAnimation(
      physicalChatId,
      new InputFile(gifBuffer, "horses.gif"),
      replyTo === undefined
        ? { caption: "🏁 Ежедневные скачки" }
        : { reply_parameters: { message_id: replyTo } },
    );
    setTimeout(announceResult, getRaceAnimationDuration(buffers.length));
  } catch (error) {
    console.error("Could not send horse race animation", error);
    await announceResult();
  }
  return true;
};

export default (bot: Bot) => {
  bot.command("horserun", async (ctx) => {
    const userId = ctx.from?.id;
    if (!userId || !ctx.chat) return;
    if (!isGameChatType(ctx.chat.type) || ctx.chat.type === "private") return;
    if (!ADMINS.includes(userId.toString())) return;

    const race = await startHorseRace(ctx.chat.id, ctx.me.id, ctx.update.update_id);
    if (!race) {
      return await ctx.reply("Забег уже запустили другой командой.");
    }

    await ctx
      .reply("Ставки закрыты. Скачки начались!", {
        reply_to_message_id: ctx.message?.message_id,
      })
      .catch((error) => console.error("Could not announce horse race", error));
    if (!(await runHorseRace(bot, ctx.chat.id, race, ctx.message?.message_id))) {
      return await ctx.reply("Эти ставки уже рассчитаны другим запуском скачек.");
    }
  });

  bot.command("horse", async (ctx) => {
    if (!ctx.message?.text || !ctx.from.id) return;
    if (!ctx.chat || !isGameChatType(ctx.chat.type)) {
      return;
    }
    if (ctx.chat.type === "private") {
      return await ctx.reply("Скачки доступны в группе.");
    }

    const physicalChatId = ctx.chat.id;

    const [action, _horseId, _amount] = stripFirst(ctx.message.text).split(
      /\s+/,
    );
    if (action === "bet") {
      if (!_horseId) {
        return await ctx.reply(
          `Вы не указали номер лошади (1-${HORSE_COUNT})`,
          {
            reply_to_message_id: ctx.update.message?.message_id,
          },
        );
      }
      const horseId = Number(_horseId);
      if (
        !/^\d+$/.test(_horseId) ||
        !Number.isInteger(horseId) ||
        horseId < 1 ||
        horseId > HORSE_COUNT
      ) {
        return await ctx.reply(
          `Указан неверный номер лошади (1-${HORSE_COUNT})`,
          {
            reply_to_message_id: ctx.update.message?.message_id,
          },
        );
      }

      const betId = crypto.randomUUID();
      const receiptKey = getUpdateReceiptKey(ctx.me.id, ctx.update.update_id);
      const currentDay = getCurrentDay();
      const amount = Number(_amount);
      let raceVersion: string | null | undefined;

      for (let attempt = 0; attempt < 5; attempt++) {
        const scope = await getGameChatScope(physicalChatId);
        const userKey = getUserKey(scope.chatId, ctx.from.id);
        const raceKey = getHorseKey(scope.chatId, "race");
        const betKey = [...getHorseKey(scope.chatId, "bet"), betId] as const;
        const [entry, race, receipt] = await kv.getMany<
          [UserState, HorseRace, boolean]
        >([userKey, raceKey, receiptKey]);
        if (receipt.value) {
          return await ctx.reply("Эта ставка уже принята.");
        }
        if (race.value?.status === "running") {
          return await ctx.reply(
            "Забег уже начался. Ставки откроются после расчёта.",
            {
              reply_to_message_id: ctx.update.message?.message_id,
            },
          );
        }
        if (raceVersion !== undefined && race.versionstamp !== raceVersion) {
          return await ctx.reply(
            "Забег уже рассчитан. Повтори ставку на следующий.",
          );
        }
        raceVersion = race.versionstamp;
        const initial =
          entry.value ??
          initUserState(
            ctx.from.username ||
              ctx.from.first_name ||
              `User ID: ${ctx.from.id}`,
            currentDay,
          );
        const { state: user } = settleInactivity(initial, currentDay);

        if (!_amount) {
          return await ctx.reply(
            `Вы не указали ставку (ваш баланс: ${user.coins})`,
            { reply_to_message_id: ctx.update.message?.message_id },
          );
        }
        if (
          !/^\d+$/.test(_amount) ||
          !Number.isSafeInteger(amount) ||
          amount <= 0 ||
          amount > user.coins
        ) {
          return await ctx.reply(
            `Указана неверная ставка (ваш баланс: ${user.coins})`,
            { reply_to_message_id: ctx.update.message?.message_id },
          );
        }

        const { ok } = await kv
          .atomic()
          .check(entry, race, receipt, ...scope.checks)
          .set(receiptKey, true)
          .set(betKey, {
            user: ctx.from.id,
            amount,
            horseId: horseId - 1,
          } satisfies HorseBet)
          .set(getActiveHorsePoolKey(scope.chatId), true)
          .set(userKey, {
            ...user,
            displayName:
              user.displayName === `User ID: ${ctx.from.id}`
                ? ctx.from.username || ctx.from.first_name || user.displayName
                : user.displayName,
            coins: user.coins - amount,
          })
          .commit();

        if (ok) {
          return await ctx.reply(
            `Вы поставили ${amount} на лошадь под номером ${horseId} на следующие скачки!`,
            { reply_to_message_id: ctx.update.message?.message_id },
          );
        }
      }

      return await ctx.reply(
        "Баланс сейчас меняется. Попробуйте поставить ещё раз.",
        { reply_to_message_id: ctx.update.message?.message_id },
      );
    } else if (action === "result") {
      const { chatId } = await getGameChatScope(physicalChatId);
      const latest = await kv.get<HorseResult>(
        getHorseKey(chatId, "latest-result"),
      );
      const result =
        latest.value ??
        (
          await kv.get<HorseResult>(
            createHorsesKey(chatId, "result", getCurrentDay()),
          )
        ).value;

      if (result) {
        return await ctx.replyWithPhoto(
          new InputFile(result.image, "horses.png"),
          {
            caption: resultCaption(result),
            reply_to_message_id: ctx.update.message?.message_id,
          },
        );
      } else {
        return await ctx.reply("Пока нет результата скачек.", {
          reply_to_message_id: ctx.update.message?.message_id,
        });
      }
    } else if (action === "info") {
      const { chatId } = await getGameChatScope(physicalChatId);
      const [{ stakeCount, bank, ks, running }, { minutes }] = await Promise.all([
        getHorsePool(physicalChatId),
        getHorseSchedule(chatId),
      ]);

      return await ctx.reply(
        [
          running
            ? "<b>Забег начался. Ставки закрыты.</b>"
            : "<b>Приём ставок открыт.</b>",
          `Ежедневный старт — ${formatHorseSchedule(minutes)}.`,
          locales.stakesCreated(stakeCount),
          bank > 0 && `Банк — ${bank} монет.`,
          bank > 0 && locales.koefs(ks),
        ]
          .filter(Boolean)
          .join("\n\n"),
        {
          reply_to_message_id: ctx.update.message?.message_id,
          parse_mode: "HTML",
        },
      );
    } else if (action === "time") {
      if (_horseId !== undefined) {
        if (!ADMINS.includes(ctx.from.id.toString())) {
          return await ctx.reply("Время скачек может изменить админ бота.");
        }
        const minutes = _horseId === "reset" ? null : parseHorseTime(_horseId);
        if (minutes === undefined || _amount !== undefined) {
          return await ctx.reply("/horse time HH:MM (UTC+7) или /horse time reset");
        }
        const receiptKey = getUpdateReceiptKey(ctx.me.id, ctx.update.update_id);
        if (!(await setHorseSchedule(physicalChatId, minutes, receiptKey))) return;
      }

      const { chatId } = await getGameChatScope(physicalChatId);
      const { minutes } = await getHorseSchedule(chatId);
      return await ctx.reply(`Ежедневные скачки в этой группе — ${formatHorseSchedule(minutes)}.`);
    } else if (action === "help") {
      return await ctx.reply(locales.horsesHelp(), {
        reply_to_message_id: ctx.update.message?.message_id,
        parse_mode: "HTML",
      });
    } else {
      return await ctx.reply(
        `Неизвестное действие ${action}\nМожно: bet, result, info, time`,
        {
          reply_to_message_id: ctx.update.message?.message_id,
        },
      );
    }
  });
};
