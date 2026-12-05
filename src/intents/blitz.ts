import { Bot, GrammyError, type Context } from "grammy";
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
  setBlitzFormOptions,
  setBlitzFormQuestion,
  startBlitzForm,
  takeBlitzForm,
} from "../blitzForm.ts";
import { listBlitzGroupIds } from "../blitzGroups.ts";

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
};

const postBlitz = async (
  bot: Bot,
  chatId: number,
  creatorId: number,
  question: BlitzQuestion,
  receiptKey: ReturnType<typeof getUpdateReceiptKey>,
): Promise<"posted" | "busy" | "failed"> => {
  try {
    const reserved = await reserveBlitz(
      chatId,
      creatorId,
      question,
      [...receiptKey, chatId],
      Date.now(),
    );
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
      if (!sending || error instanceof GrammyError) await cancelBlitzDraft(reserved.id);
      throw error;
    }
  } catch (error) {
    console.error("Could not post blitz in chat", chatId, error);
    return "failed";
  }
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
    const updated = await setBlitzFormOptions(ctx.from.id, form.id, options);
    if (updated?.status !== "answer") return;

    return await ctx.reply(
      "Нажми на правильный вариант. После выбора бот сразу разошлёт вопрос по группам.",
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
    const draft = await getBlitzForm(ctx.from.id);
    if (draft?.status !== "answer" || draft.id !== id) {
      return await ctx.answerCallbackQuery({ text: "Этот вопрос уже подтверждён или заменён." });
    }

    const groups = await listBlitzGroupIds();
    if (groups.length === 0) {
      return await ctx.answerCallbackQuery({ text: "Бот пока не знает игровых групп." });
    }

    const form = await takeBlitzForm(ctx.from.id, id, Number(choice));
    if (!form) return await ctx.answerCallbackQuery({ text: "Этот вариант уже недоступен." });
    await ctx
      .answerCallbackQuery({ text: "Подтвердили" })
      .catch((error) => console.error("Could not confirm blitz selection", error));

    const question: BlitzQuestion = {
      question: form.question,
      options: form.options,
      correctIndex: form.correctIndex,
      prize,
    };
    const receiptKey = getUpdateReceiptKey(ctx.me.id, ctx.update.update_id);
    const outcomes = [];
    for (let offset = 0; offset < groups.length; offset += 8) {
      const batch = await Promise.all(groups.slice(offset, offset + 8).map((chatId) =>
        postBlitz(bot, chatId, ctx.from.id, question, receiptKey)
      ));
      outcomes.push(...batch);
    }

    const posted = outcomes.filter((status) => status === "posted").length;
    const busy = outcomes.filter((status) => status === "busy").length;
    const failed = outcomes.length - posted - busy;
    const summary = [
      `Блиц открыт в ${posted} из ${groups.length} групп.`,
      busy > 0 ? `Уже шёл блиц — ${busy}.` : "",
      failed > 0 ? `Ошибка доставки — ${failed}.` : "",
    ].filter(Boolean).join("\n");
    try {
      await ctx.editMessageText(summary, { reply_markup: { inline_keyboard: [] } });
    } catch (error) {
      console.error("Could not update blitz confirmation", error);
      await ctx.reply(summary);
    }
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
