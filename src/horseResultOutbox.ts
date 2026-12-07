import { DateTime } from "luxon";
import type { Bot } from "grammy";
import type { KvKey } from "@deno/kv";
import { CURRENT_KEY } from "../constants.ts";
import { kv } from "./kv.ts";
import { getHorseKey } from "./kvKeyParts.ts";
import { escapeHorseLabel, horseLabel } from "./horseNames.ts";
import { getCurrentTelegramChatId, getGameChatScope } from "./chatMigration.ts";

const resultPrefix = [`${CURRENT_KEY}-horse-result-outbox`] as const;
const leaseDuration = 60_000;
const retryDelay = 30_000;
const pollingInterval = 5_000;
const publishers = new WeakSet<Bot>();

export type HorseResultOutbox = {
  winner: number;
  bank: number;
  paid: number;
  horseNames?: string[];
  dueAt: number;
  nextPart: number;
  leaseOwner: string | null;
  leaseUntil: number;
};

export const getHorseResultOutboxKey = (
  canonicalChatId: number,
  raceId: string,
) => [...resultPrefix, canonicalChatId.toString(), raceId] as const;

export const createHorseResultOutbox = (
  winner: number,
  bank: number,
  paid: number,
  horseNames?: string[],
): HorseResultOutbox => ({
  winner,
  bank,
  paid,
  ...(horseNames ? { horseNames } : {}),
  dueAt: DateTime.now().toMillis() + 60_000,
  nextPart: 0,
  leaseOwner: null,
  leaseUntil: 0,
});

export const setHorseResultPublishDelay = async (
  physicalChatId: number,
  raceId: string,
  delayMillis: number,
): Promise<void> => {
  const { chatId } = await getGameChatScope(physicalChatId);
  const key = getHorseResultOutboxKey(chatId, raceId);
  const dueAt = DateTime.now().toMillis() + Math.max(0, delayMillis);
  for (let attempt = 0; attempt < 5; attempt++) {
    const entry = await kv.get<HorseResultOutbox>(key);
    if (!entry.value) return;
    if (
      (
        await kv
          .atomic()
          .check(entry)
          .set(key, { ...entry.value, dueAt })
          .commit()
      ).ok
    )
      return;
  }
  throw new Error("Не удалось обновить время публикации результата скачек.");
};

const resultParts = async (
  canonicalChatId: number,
  raceId: string,
  result: HorseResultOutbox,
): Promise<string[]> => {
  const lines = [`Выиграла ${escapeHorseLabel(horseLabel(result.winner, result.horseNames))}.`];
  if (result.paid > 0) {
    lines.push("<b>Поздравляем победителей!</b>");
    let position = 0;
    for await (const { value } of kv.list<{ to: number; amount: number }>({
      prefix: [...getHorseKey(canonicalChatId, "payout"), raceId],
    })) {
      position++;
      lines.push(
        `<a href="tg://user?id=${value.to}">Победитель ${position}</a> — <b>+${value.amount}</b>`,
      );
    }
  } else if (result.bank > 0) {
    lines.push(
      `На неё никто не поставил. Весь банк (${result.bank}) забирает бот.`,
    );
  }

  const parts: string[] = [];
  let message = "";
  for (const line of lines) {
    if (message.length + line.length + 1 > 4096) {
      parts.push(message);
      message = "";
    }
    message += message ? `\n${line}` : line;
  }
  if (message) parts.push(message);
  return parts;
};

const releaseLease = async (key: KvKey, owner: string, retryAt?: number) => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const entry = await kv.get<HorseResultOutbox>(key);
    if (!entry.value || entry.value.leaseOwner !== owner) return;
    const result = await kv
      .atomic()
      .check(entry)
      .set(key, {
        ...entry.value,
        dueAt:
          retryAt === undefined
            ? entry.value.dueAt
            : Math.max(entry.value.dueAt, retryAt),
        leaseOwner: null,
        leaseUntil: 0,
      } satisfies HorseResultOutbox)
      .commit();
    if (result.ok) return;
  }
};

const publishResult = async (
  bot: Bot,
  key: KvKey,
  canonicalChatId: number,
  raceId: string,
) => {
  const entry = await kv.get<HorseResultOutbox>(key);
  const now = DateTime.now().toMillis();
  if (!entry.value || entry.value.dueAt > now || entry.value.leaseUntil > now)
    return;
  const owner = crypto.randomUUID();
  const acquired = await kv
    .atomic()
    .check(entry)
    .set(key, {
      ...entry.value,
      leaseOwner: owner,
      leaseUntil: now + leaseDuration,
    } satisfies HorseResultOutbox)
    .commit();
  if (!acquired.ok) return;

  try {
    const parts = await resultParts(canonicalChatId, raceId, entry.value);
    for (;;) {
      const current = await kv.get<HorseResultOutbox>(key);
      if (!current.value || current.value.leaseOwner !== owner) return;
      if (current.value.dueAt > DateTime.now().toMillis()) {
        await releaseLease(key, owner);
        return;
      }
      if (current.value.nextPart >= parts.length) {
        if ((await kv.atomic().check(current).delete(key).commit()).ok) return;
        continue;
      }

      const physicalChatId = await getCurrentTelegramChatId(canonicalChatId);
      const renewed = await kv
        .atomic()
        .check(current)
        .set(key, {
          ...current.value,
          leaseUntil: DateTime.now().toMillis() + leaseDuration,
        } satisfies HorseResultOutbox)
        .commit();
      if (!renewed.ok) continue;

      const sentPart = current.value.nextPart;
      // grammY declares its signal through the older abort-controller shim.
      // Native signals expose the same abort events consumed by its client.
      const signal = AbortSignal.timeout(20_000) as unknown as NonNullable<
        Parameters<Bot["api"]["sendMessage"]>[3]
      >;
      await bot.api.sendMessage(
        physicalChatId,
        parts[sentPart],
        { parse_mode: "HTML" },
        signal,
      );

      let recorded = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        const afterSend = await kv.get<HorseResultOutbox>(key);
        if (!afterSend.value || afterSend.value.leaseOwner !== owner) return;
        const result = await kv
          .atomic()
          .check(afterSend)
          .set(key, {
            ...afterSend.value,
            nextPart: sentPart + 1,
            leaseUntil: DateTime.now().toMillis() + leaseDuration,
          } satisfies HorseResultOutbox)
          .commit();
        if (result.ok) {
          recorded = true;
          break;
        }
      }
      if (!recorded)
        throw new Error("Не удалось сохранить отправку результата скачек.");
    }
  } catch (error) {
    const retrySeconds = (error as { parameters?: { retry_after?: number } })
      ?.parameters?.retry_after;
    const delay =
      typeof retrySeconds === "number" && Number.isFinite(retrySeconds)
        ? Math.max(retryDelay, retrySeconds * 1000)
        : retryDelay;
    await releaseLease(key, owner, DateTime.now().toMillis() + delay);
    console.error("Could not publish horse race result", error);
  }
};

export const publishPendingHorseResults = async (bot: Bot): Promise<void> => {
  for await (const entry of kv.list<HorseResultOutbox>({
    prefix: resultPrefix,
  })) {
    const canonicalChatId = Number(entry.key[1]);
    const raceId = String(entry.key[2]);
    if (!Number.isSafeInteger(canonicalChatId) || canonicalChatId >= 0)
      continue;
    await publishResult(bot, entry.key, canonicalChatId, raceId);
  }
};

export const startHorseResultPublisher = (bot: Bot): void => {
  if (publishers.has(bot)) return;
  publishers.add(bot);
  let publishing = false;
  const tick = async () => {
    if (publishing) return;
    publishing = true;
    try {
      await publishPendingHorseResults(bot);
    } catch (error) {
      console.error("Could not check pending horse race results", error);
    } finally {
      publishing = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), pollingInterval);
  timer.unref();
};
