import { Bot, GrammyError } from "grammy";
import { BOT_OWNER_ID } from "../../constants.ts";
import { getCurrentTelegramChatId } from "../chatMigration.ts";
import {
  acknowledgeClosedHorseAuction,
  closeHorseAuction,
  getHorseAuction,
  HORSE_NICKNAME_DURATION_MS,
  listPendingHorseAuctions,
  normalizeHorseAuctionName,
  placeHorseAuctionBid,
  settleDueHorseAuction,
  startHorseAuction,
  type HorseAuction,
} from "../horseAuction.ts";
import { kv } from "../kv.ts";
import { getHorseKey } from "../kvKeyParts.ts";
import { formatTelegramTime } from "../telegramTime.ts";
import { getUpdateReceiptKey } from "../updateReceipt.ts";

type AuctionPost = {
  messageId?: number;
  messageChatId?: number;
  revision: number;
  leaseOwner: string | null;
  leaseUntil: number;
};

const postKey = (canonicalChatId: number, auctionId: string) =>
  [...getHorseKey(canonicalChatId, "auction-post"), auctionId] as const;
const emptyPost = (): AuctionPost => ({ revision: -1, leaseOwner: null, leaseUntil: 0 });
const publishing = new WeakMap<Bot, Promise<void>>();
const publishers = new WeakSet<Bot>();
const escapeHtml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const auctionText = (auction: HorseAuction) => {
  const { leader } = auction;
  const lines = [
    `🏇 Имя для лошади №${auction.horseId + 1}`,
    auction.status === "closed" ? "Аукцион завершён." : `Торги до ${formatTelegramTime(auction.closesAt)}.`,
    "",
  ];
  if (leader) {
    lines.push(
      `${auction.status === "closed" ? "Победитель" : "Лидирует"} — <a href="tg://user?id=${leader.userId}">${escapeHtml(leader.displayName)}</a>.`,
      `«${escapeHtml(leader.name)}» · ${leader.amount} монет.`,
    );
  } else {
    lines.push(auction.status === "closed" ? "Ставок не было. Лошадь сохраняет прежнее имя." : "Первой ставки пока нет.");
  }
  if (auction.status === "open") {
    lines.push(
      "",
      "/auction bid 35 Пельмень — предложить сумму и имя",
      "Новая сумма должна быть выше текущей. Залог возвращается, если ставку перебили.",
    );
  } else if (leader) {
    lines.push(
      `Имя действует до ${formatTelegramTime(auction.closesAt + HORSE_NICKNAME_DURATION_MS)}.`,
      "Ставка победителя списана.",
    );
  }
  return lines.join("\n");
};

const publishAuction = async (bot: Bot, canonicalChatId: number, pending: HorseAuction) => {
  const physicalChatId = await getCurrentTelegramChatId(canonicalChatId);
  const auction = pending.status === "open" && pending.closesAt <= Date.now()
    ? await closeHorseAuction(physicalChatId, pending.id)
    : pending;
  if (!auction) return;

  const key = postKey(canonicalChatId, auction.id);
  const entry = await kv.get<AuctionPost>(key);
  const previous = entry.value ?? emptyPost();
  if (previous.revision > auction.revision) return;
  if (previous.revision === auction.revision && previous.messageChatId === physicalChatId) {
    if (auction.status === "closed") {
      await acknowledgeClosedHorseAuction(canonicalChatId, auction.id);
    }
    return;
  }
  if (previous.leaseUntil > Date.now()) return;
  const owner = crypto.randomUUID();
  const claimed = {
    ...previous,
    leaseOwner: owner,
    leaseUntil: Date.now() + 60_000,
  } satisfies AuctionPost;
  if (!(await kv.atomic().check(entry).set(key, claimed).commit()).ok) return;

  try {
    let messageId = previous.messageId;
    let messageChatId = previous.messageChatId;
    if (previous.revision !== auction.revision || messageChatId !== physicalChatId) {
      const text = auctionText(auction);
      const signal = () => AbortSignal.timeout(20_000) as unknown as NonNullable<
        Parameters<Bot["api"]["sendMessage"]>[3]
      >;
      let send = messageId === undefined || messageChatId !== physicalChatId;
      if (!send) {
        try {
          await bot.api.editMessageText(physicalChatId, messageId!, text, {
            parse_mode: "HTML",
          }, signal());
        } catch (error) {
          if (!(error instanceof GrammyError) || error.error_code !== 400) throw error;
          if (/message to edit not found|message can(?:not|'t) be edited/i.test(error.description)) {
            send = true;
          } else if (!/message is not modified/i.test(error.description)) {
            throw error;
          }
        }
      }
      if (send) {
        const post = await bot.api.sendMessage(physicalChatId, text, {
          parse_mode: "HTML",
          message_thread_id: messageChatId === undefined || messageChatId === physicalChatId
            ? auction.threadId
            : undefined,
        }, signal());
        messageId = post.message_id;
        messageChatId = physicalChatId;
      }
    }

    const current = await kv.get<AuctionPost>(key);
    if (current.value?.leaseOwner !== owner) return;
    const saved = await kv.atomic().check(current).set(key, {
      ...current.value,
      messageId,
      messageChatId,
      revision: auction.revision,
      leaseOwner: null,
      leaseUntil: 0,
    } satisfies AuctionPost).commit();
    if (saved.ok && auction.status === "closed") {
      await acknowledgeClosedHorseAuction(canonicalChatId, auction.id);
    }
  } catch (error) {
    const current = await kv.get<AuctionPost>(key);
    if (current.value?.leaseOwner === owner) {
      await kv.atomic().check(current).set(key, {
        ...current.value,
        leaseOwner: null,
        leaseUntil: 0,
      } satisfies AuctionPost).commit();
    }
    throw error;
  }
};

export const publishPendingHorseAuctions = (bot: Bot): Promise<void> => {
  const active = publishing.get(bot);
  if (active) return active;
  const task = (async () => {
    for (const { canonicalChatId, auction } of await listPendingHorseAuctions()) {
      try {
        await publishAuction(bot, canonicalChatId, auction);
      } catch (error) {
        console.error("Could not publish horse auction", error);
      }
    }
  })().finally(() => {
    publishing.delete(bot);
  });
  publishing.set(bot, task);
  return task;
};

const publishInBackground = (bot: Bot) => {
  void publishPendingHorseAuctions(bot).catch((error) =>
    console.error("Could not check horse auctions", error)
  );
};

export const startHorseAuctionPublisher = (bot: Bot): void => {
  if (publishers.has(bot)) return;
  publishers.add(bot);
  publishInBackground(bot);
  setInterval(() => publishInBackground(bot), 5000).unref();
};

export default (bot: Bot) => {
  bot.command("auction", async (ctx) => {
    if (!ctx.message || !ctx.chat || !ctx.from || (ctx.chat.type !== "group" && ctx.chat.type !== "supergroup")) {
      return await ctx.reply("Аукцион доступен в игровой группе.");
    }
    if (ctx.message.sender_chat) {
      return await ctx.reply("Отправь команду от своего имени.");
    }
    const [action, ...args] = ctx.match.trim().split(/\s+/);
    const receipt = getUpdateReceiptKey(ctx.me.id, ctx.update.update_id);
    if (action === "start") {
      if (String(ctx.from.id) !== BOT_OWNER_ID) {
        return await ctx.reply("Аукцион запускает владелец бота.");
      }
      if (args.length !== 1 || !/^[1-4]$/.test(args[0])) {
        return await ctx.reply("/auction start <номер лошади от 1 до 4>");
      }
      const result = await startHorseAuction(
        ctx.chat.id,
        Number(args[0]) - 1,
        receipt,
        undefined,
        ctx.message.is_topic_message ? ctx.message.message_thread_id : undefined,
      );
      if (result.status === "duplicate") return;
      if (result.status !== "started") {
        return await ctx.reply({
          busy: "В группе уже идёт аукцион.",
          named: "У этой лошади уже есть имя на текущую неделю.",
          retry: "Аукцион обновляется. Повтори команду.",
        }[result.status]);
      }
      publishInBackground(bot);
      return;
    }
    if (action === "bid") {
      const amount = Number(args[0]);
      const name = normalizeHorseAuctionName(args.slice(1).join(" "));
      if (!/^[1-9]\d*$/.test(args[0] ?? "") || !Number.isSafeInteger(amount) || !name) {
        return await ctx.reply("/auction bid <сумма> <имя до 24 символов>");
      }
      const result = await placeHorseAuctionBid(
        ctx.chat.id,
        ctx.from.id,
        ctx.from.username || ctx.from.first_name || `User ID: ${ctx.from.id}`,
        amount,
        name,
        receipt,
      );
      if (result.status === "duplicate") return;
      if (result.status !== "accepted") {
        return await ctx.reply({
          missing: "Аукцион ещё не открыт.",
          closed: "Торги уже завершены.",
          low: "Новая сумма должна быть выше текущей ставки.",
          funds: "На такую ставку не хватает монет.",
          retry: "Ставки меняются. Попробуй ещё раз.",
          invalid: "Проверь сумму и имя. Имя — до 24 символов.",
        }[result.status]);
      }
      publishInBackground(bot);
      return;
    }
    if (action) return await ctx.reply("/auction · /auction bid <сумма> <имя>");
    await settleDueHorseAuction(ctx.chat.id);
    publishInBackground(bot);
    const auction = await getHorseAuction(ctx.chat.id);
    return await ctx.reply(
      auction ? auctionText(auction) : "Аукцион ещё не открыт. Бузя может запустить его через /auction start <номер лошади>.",
      { parse_mode: "HTML" },
    );
  });
};
