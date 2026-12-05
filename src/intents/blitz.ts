import { Bot, GrammyError, type Context } from "grammy";
import type { KvKey } from "@deno/kv";
import { ADMINS } from "../../constants.ts";
import {
  BLITZ_DURATION_MS,
  BLITZ_MAX_OPTIONS,
  cancelBlitzDraft,
  claimBlitzFallback,
  finishBlitz,
  listPendingBlitzIds,
  markBlitzPublished,
  openBlitz,
  recordBlitzAnswer,
  reserveBlitz,
  type BlitzQuestion,
  type BlitzResult,
} from "../blitz.ts";
import { getCurrentTelegramChatId } from "../chatMigration.ts";
import { plural } from "../ruPlural.ts";
import { getUpdateReceiptKey } from "../updateReceipt.ts";
import {
  getBlitzForm,
  getBlitzFormEntry,
  setBlitzFormOptions,
  setBlitzFormQuestion,
  startBlitzForm,
} from "../blitzForm.ts";
import { listBlitzGroupIds } from "../blitzGroups.ts";
import {
  claimBlitzQuestion,
  enqueueFromBlitzForm,
  finishBlitzQueueClaim,
  peekBlitzQueue,
  validateBlitzQueueQuestion,
} from "../blitzQueue.ts";
import {
  BLITZ_MOSCOW_TIMES,
  startBlitzBroadcastScheduler,
} from "../blitzSchedule.ts";

const durationSeconds = BLITZ_DURATION_MS / 1000;
const prize = 10;
const maxQuizTextLength = 3800;

const coins = (amount: number) => plural(amount, ["монета", "монеты", "монет"], true);
const escapeHtml = (input: string) => input
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;");

const publishBlitzResult = async (bot: Bot, result: BlitzResult) => {
  const text = [
    "⚡ Блиц завершён",
    "",
    escapeHtml(result.question),
    "",
    `Правильный ответ — <b>${escapeHtml(result.options[result.correctIndex])}</b>.`,
    `Правильных ответов — ${result.correctCount}.`,
    result.winner
      ? `Победитель — <a href="tg://user?id=${result.winner.id}">${escapeHtml(result.winner.displayName)}</a>. Приз — ${coins(result.prize)}.`
      : result.correctCount > 0 ? "Приз превышает допустимый баланс игроков." : "",
  ].join("\n").trimEnd();
  const chatId = await getCurrentTelegramChatId(result.chatId);
  const sendFallback = async () => {
    if (!(await claimBlitzFallback(result.id, Date.now()))) return;
    await bot.api.sendMessage(chatId, text, { parse_mode: "HTML" });
    await markBlitzPublished(result.id);
  };
  if (chatId !== result.messageChatId) {
    return await sendFallback();
  }
  try {
    await bot.api.editMessageText(result.messageChatId, result.messageId, text, {
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [] },
    });
  } catch (error) {
    if (!(error instanceof GrammyError) || error.error_code !== 400) throw error;
    if (/message to edit not found|message can(?:not|'t) be edited|chat not found/i.test(error.description)) {
      return await sendFallback();
    } else if (!/message is not modified/i.test(error.description)) {
      throw error;
    }
  }
  await markBlitzPublished(result.id);
};

export const publishDueBlitz = async (bot: Bot, now = Date.now()) => {
  for (const id of await listPendingBlitzIds()) {
    try {
      const result = await finishBlitz(id, now);
      if (result) await publishBlitzResult(bot, result);
    } catch (error) {
      console.error("Could not finish blitz", id, error);
    }
  }
};

export const startBlitzScheduler = (bot: Bot) => {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await publishDueBlitz(bot);
    } catch (error) {
      console.error("Blitz scheduler failed", error);
    } finally {
      busy = false;
    }
  };
  void tick();
  setInterval(tick, 1000).unref();
  startBlitzBroadcastScheduler(async (slot, now) => {
    const result = await publishNextBlitz(bot, slot.receiptKey, now, bot.botInfo.id);
    return result.status !== "busy";
  });
};

const postBlitz = async (
  bot: Bot,
  chatId: number,
  creatorId: number,
  question: BlitzQuestion,
  receiptKey: KvKey,
  queueQuestionId: string,
): Promise<"posted" | "already_posted" | "busy" | "failed" | "uncertain"> => {
  try {
    const reserved = await reserveBlitz(
      chatId,
      creatorId,
      question,
      [...receiptKey, chatId],
      Date.now(),
      queueQuestionId,
    );
    if (reserved.status === "already_posted") return "already_posted";
    if (reserved.status !== "reserved") return "busy";

    let sending = false;
    try {
      const physicalChatId = await getCurrentTelegramChatId(reserved.chatId);
      sending = true;
      const post = await bot.api.sendMessage(
        physicalChatId,
        `⚡ Блиц на ${durationSeconds} секунд\n\n${question.question}\n\nПриз — ${coins(question.prize)}.`,
        {
          reply_markup: { inline_keyboard: question.options.map((text, option) => [{
            text,
            callback_data: `blitz:${reserved.id}:${option}`,
          }]) },
        },
      );
      if (await openBlitz(reserved.id, post.chat.id, post.message_id, Date.now())) {
        return "posted";
      }
      await bot.api.editMessageReplyMarkup(post.chat.id, post.message_id, {
        reply_markup: { inline_keyboard: [] },
      });
      return "failed";
    } catch (error) {
      if (sending && !(error instanceof GrammyError)) {
        console.error("Could not confirm blitz delivery to chat", chatId, error);
        return "uncertain";
      }
      await cancelBlitzDraft(reserved.id);
      throw error;
    }
  } catch (error) {
    console.error("Could not post blitz in chat", chatId, error);
    return "failed";
  }
};

export const publishNextBlitz = async (
  bot: Bot,
  receiptKey: KvKey,
  now: number,
  fallbackCreatorId: number,
) => {
  const groups = await listBlitzGroupIds();
  if (groups.length === 0) return { status: "no_groups" } as const;

  const claim = await claimBlitzQuestion(receiptKey, now);
  if (claim.status !== "claimed") return claim;

  const question: BlitzQuestion = { ...claim.question, prize };
  const creatorId = claim.authorId ?? fallbackCreatorId;
  const outcomes = [];
  try {
    for (let offset = 0; offset < groups.length; offset += 8) {
      const batch = await Promise.all(groups.slice(offset, offset + 8).map((chatId) =>
        postBlitz(bot, chatId, creatorId, question, receiptKey, claim.id)
      ));
      outcomes.push(...batch);
    }
  } finally {
    await finishBlitzQueueClaim(
      claim.id,
      claim.token,
      outcomes.some((status) =>
        status === "posted" || status === "already_posted" || status === "uncertain"
      ),
    );
  }

  const posted = outcomes.filter((status) => status === "posted").length;
  const alreadyPosted = outcomes.filter((status) => status === "already_posted").length;
  const busy = outcomes.filter((status) => status === "busy").length;
  const uncertain = outcomes.filter((status) => status === "uncertain").length;
  const failed = outcomes.length - posted - alreadyPosted - busy - uncertain;
  return {
    status: "published",
    posted,
    alreadyPosted,
    busy,
    uncertain,
    failed,
    targets: groups.length,
  } as const;
};

const isAdmin = (ctx: Context) => ADMINS.includes(String(ctx.from?.id));

export default (bot: Bot) => {
  const begin = async (ctx: Context) => {
    if (!isAdmin(ctx) || !ctx.from || !ctx.chat) return;
    if (ctx.chat.type !== "private") {
      return await ctx.reply("Вопрос для блица можно составить в личке с ботом.", {
        reply_markup: { inline_keyboard: [[{
          text: "Создать вопрос",
          url: `https://t.me/${ctx.me.username}?start=blitz`,
        }]] },
      });
    }

    await startBlitzForm(ctx.from.id);
    return await ctx.reply("Какой вопрос зададим? Пришли его одним сообщением.");
  };
  bot.command("blitz", begin);
  bot.command("start", async (ctx, next) => {
    if (ctx.match === "blitz") return await begin(ctx);
    return await next();
  });

  bot.on("message:text", async (ctx, next) => {
    if (ctx.chat.type !== "private" || !isAdmin(ctx) || ctx.message.text.startsWith("/")) {
      return await next();
    }

    const form = await getBlitzForm(ctx.from.id);
    if (!form) return await next();

    const text = ctx.message.text.trim();
    if (form.status === "question") {
      if (!text || text.length >= maxQuizTextLength) {
        return await ctx.reply("Пришли вопрос покороче, чтобы в итоговое сообщение поместился ответ.");
      }
      if (await setBlitzFormQuestion(ctx.from.id, form.id, text)) {
        return await ctx.reply("Теперь пришли варианты ответа одним сообщением. Каждый вариант — на новой строке.");
      }
      return;
    }

    if (form.status === "answer") {
      return await ctx.reply("Нажми кнопку с правильным ответом. Команда /blitz создаёт новый вопрос.");
    }

    const options = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (options.length < 2 || options.length > BLITZ_MAX_OPTIONS) {
      return await ctx.reply(`Пришли от 2 до ${BLITZ_MAX_OPTIONS} вариантов, каждый с новой строки.`);
    }
    if (options.some((option) => form.question.length + option.length > maxQuizTextLength)) {
      return await ctx.reply("Сократи варианты, чтобы ответ поместился вместе с вопросом.");
    }
    try {
      validateBlitzQueueQuestion({ question: form.question, options, correctIndex: 0 });
    } catch (error) {
      return await ctx.reply(error instanceof Error ? error.message : "Проверь варианты ответа.");
    }
    const updated = await setBlitzFormOptions(ctx.from.id, form.id, options);
    if (updated?.status !== "answer") return;

    return await ctx.reply(
      "Нажми на правильный вариант, чтобы сохранить вопрос в очереди.",
      {
        reply_markup: { inline_keyboard: updated.options.map((label, option) => [{
          text: label,
          callback_data: `blitz-correct:${updated.id}:${option}`,
        }]) },
      },
    );
  });

  bot.callbackQuery(/^blitz-correct:([0-9a-f-]{36}):(\d+)$/, async (ctx) => {
    if (ctx.chat?.type !== "private" || !isAdmin(ctx)) {
      return await ctx.answerCallbackQuery({ text: "Форма блица доступна администратору в личке." });
    }

    const [, id, choice] = ctx.match;
    const form = await getBlitzFormEntry(ctx.from.id);
    const draft = form.value;
    if (draft?.status !== "answer" || draft.id !== id) {
      return await ctx.answerCallbackQuery({ text: "Этот вопрос уже подтверждён или заменён." });
    }
    const correctIndex = Number(choice);
    if (!Number.isSafeInteger(correctIndex) || correctIndex >= draft.options.length) {
      return await ctx.answerCallbackQuery({ text: "Этот вариант уже недоступен." });
    }

    const status = await enqueueFromBlitzForm({
      question: draft.question,
      options: draft.options,
      correctIndex,
    }, form, ctx.from.id);
    if (status === "stale") {
      return await ctx.answerCallbackQuery({ text: "Этот черновик уже изменился." });
    }
    const duplicate = status === "duplicate";
    await ctx
      .answerCallbackQuery({ text: duplicate ? "Вопрос уже был сохранён" : "Вопрос сохранён" })
      .catch((error) => console.error("Could not confirm blitz question", error));
    const summary = duplicate
      ? "Такой вопрос уже есть в базе. /blitz_queue покажет следующий в очереди."
      : "Вопрос сохранён в очереди. Блицы выходят по расписанию, /blitz_run запускает следующий вручную.";
    try {
      await ctx.editMessageText(summary, { reply_markup: { inline_keyboard: [] } });
    } catch (error) {
      console.error("Could not update blitz confirmation", error);
      await ctx.reply(summary);
    }
  });

  bot.command("blitz_queue", async (ctx) => {
    if (!isAdmin(ctx) || ctx.chat.type !== "private") return;
    const next = await peekBlitzQueue();
    return await ctx.reply(next
      ? `Следующий вопрос в очереди\n\n${next.question}\n\nРасписание — ${BLITZ_MOSCOW_TIMES.join(", ")} МСК. /blitz_run запускает блиц вручную.`
      : "Очередь пуста. Добавь вопрос через /blitz или пакетным импортом.");
  });

  bot.command("blitz_run", async (ctx) => {
    if (!isAdmin(ctx) || !ctx.from) return;
    if (ctx.chat.type !== "private") {
      return await ctx.reply("Запусти /blitz_run в личке с ботом.");
    }

    const result = await publishNextBlitz(
      bot,
      getUpdateReceiptKey(ctx.me.id, ctx.update.update_id),
      Date.now(),
      ctx.from.id,
    );
    if (result.status === "no_groups") {
      return await ctx.reply("Бот пока не знает игровых групп.");
    }
    if (result.status === "duplicate") return;
    if (result.status === "empty") return await ctx.reply("Очередь вопросов пуста.");
    if (result.status === "busy") return await ctx.reply("Бот уже рассылает вопрос из очереди.");
    const { posted, alreadyPosted, busy, uncertain, failed, targets } = result;
    const summary = [
      `Блиц открыт в ${posted} из ${targets} групп.`,
      alreadyPosted > 0 ? `Уже получали этот вопрос — ${alreadyPosted}.` : "",
      busy > 0 ? `Уже шёл блиц — ${busy}.` : "",
      failed > 0 ? `Ошибка доставки — ${failed}.` : "",
      uncertain > 0 ? `Доставка не подтверждена — ${uncertain}.` : "",
      posted === 0 && alreadyPosted === 0 && uncertain === 0
        ? "Вопрос остаётся первым в очереди."
        : "",
    ].filter(Boolean).join("\n");
    return await ctx.reply(summary);
  });

  bot.callbackQuery(/^blitz:([0-9a-f-]{36}):(\d+)$/, async (ctx) => {
    const [, id, choice] = ctx.match;
    const message = ctx.callbackQuery.message;
    if (!message || (message.chat.type !== "group" && message.chat.type !== "supergroup")) {
      return await ctx.answerCallbackQuery({ text: "Блиц доступен в группе." });
    }

    const { from } = ctx;
    const status = await recordBlitzAnswer(
      id,
      message.chat.id,
      from.id,
      from.username || from.first_name || `User ID: ${from.id}`,
      Number(choice),
      Date.now(),
      message.date > 0 ? { id: message.message_id, publishedAt: message.date * 1000 } : undefined,
    );
    const replies = {
      accepted: "Ответ принят",
      already: "Ответ уже принят",
      closed: "Блиц завершён",
      invalid: "Вариант недоступен",
      author: "Автор вопроса вне розыгрыша",
      retry: "Попробуй нажать ещё раз",
    };
    return await ctx.answerCallbackQuery({ text: replies[status] });
  });
};
