import { DateTime } from "luxon";
import type { Bot } from "grammy";
import type { KvKey } from "@deno/kv";
import { kv } from "./kv.ts";
import { getHorseKey } from "./kvKeyParts.ts";
import {
  getCurrentTelegramChatId,
  getGameChatScope,
} from "./chatMigration.ts";
import { getDateFromMillis } from "./dayMath.ts";
import {
  backfillActiveHorsePools,
  getHorsePool,
  getPendingScheduledHorseRace,
  listActiveHorseChats,
  startScheduledHorseRace,
  type RunningRace,
} from "./horseSettlement.ts";

const scheduleKey = (chatId: number) => getHorseKey(chatId, "schedule");

const defaultMinutes = (chatId: number) => {
  let hash = 2166136261;
  for (const character of chatId.toString()) {
    hash = Math.imul(hash ^ character.charCodeAt(0), 16777619) >>> 0;
  }
  return 16 * 60 + hash % 30;
};

export const parseHorseTime = (input: string): number | undefined => {
  if (!/^\d{2}:\d{2}$/.test(input)) return;
  const [hours, minutes] = input.split(":").map(Number);
  if (hours < 24 && minutes < 60) return hours * 60 + minutes;
};

export const formatHorseSchedule = (minutes: number): string => {
  const hours = Math.floor(minutes / 60);
  const minute = minutes % 60;
  const moscowHour = (hours + 20) % 24;
  const clock = (hour: number) =>
    `${hour.toString().padStart(2, "0")}:${minute.toString().padStart(2, "0")}`;
  return `${clock(hours)} UTC+7 · ${clock(moscowHour)} МСК`;
};

export const getHorseSchedule = async (canonicalChatId: number) => {
  const { value } = await kv.get<number>(scheduleKey(canonicalChatId));
  return {
    minutes: value ?? defaultMinutes(canonicalChatId),
    custom: value !== null,
  };
};

export const setHorseSchedule = async (
  physicalChatId: number,
  minutes: number | null,
  receiptKey: KvKey,
): Promise<boolean> => {
  if (
    minutes !== null &&
    (!Number.isInteger(minutes) || minutes < 0 || minutes >= 1440)
  ) {
    throw new RangeError("Время скачек должно быть в пределах суток");
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const scope = await getGameChatScope(physicalChatId);
    const receipt = await kv.get<boolean>(receiptKey);
    if (receipt.value) return false;
    const operation = kv.atomic()
      .check(receipt, ...scope.checks)
      .set(receipt.key, true);
    if (minutes === null) operation.delete(scheduleKey(scope.chatId));
    else operation.set(scheduleKey(scope.chatId), minutes);
    if ((await operation.commit()).ok) return true;
  }
  throw new Error("Не удалось изменить время скачек. Повторите команду.");
};

export const createHorseScheduler = (
  bot: Bot,
  runRace: (physicalChatId: number, race: RunningRace) => Promise<void>,
) => {
  const queued = new Set<string>();
  let queue = Promise.resolve();
  let checking = false;

  const enqueue = (canonicalChatId: number, race: RunningRace) => {
    const key = `${canonicalChatId}:${race.id}`;
    if (queued.has(key)) return;
    queued.add(key);
    queue = queue.then(async () => {
      try {
        const physicalChatId = await getCurrentTelegramChatId(canonicalChatId);
        await runRace(physicalChatId, race);
      } catch (error) {
        console.error("Could not finish scheduled horse race", error);
      } finally {
        queued.delete(key);
      }
    });
  };

  const remind = async (canonicalChatId: number, date: string, minutes: number) => {
    const physicalChatId = await getCurrentTelegramChatId(canonicalChatId);
    const scope = await getGameChatScope(physicalChatId);
    const key = [...getHorseKey(scope.chatId, "schedule-reminder"), date] as const;
    const [receipt, schedule] = await kv.getMany<[boolean, number]>([
      key,
      scheduleKey(scope.chatId),
    ]);
    if (receipt.value !== null) return;
    if ((schedule.value ?? defaultMinutes(scope.chatId)) !== minutes) return;
    const result = await kv.atomic()
      .check(receipt, schedule, ...scope.checks)
      .set(key, true)
      .commit();
    if (!result.ok) return;

    await bot.api.sendMessage(
      physicalChatId,
      `До скачек 10 минут. Старт в ${formatHorseSchedule(minutes)}. Ставки принимаются через /horse bet.`,
    );
  };

  const tick = async (now = DateTime.now().toMillis()) => {
    if (checking) return;
    checking = true;
    try {
      const current = getDateFromMillis(now);
      const date = current.toISODate()!;
      const currentMinutes = current.hour * 60 + current.minute;
      const reminderTarget = current.plus({ minutes: 10 });
      const reminderMinutes = reminderTarget.hour * 60 + reminderTarget.minute;
      const ready: { chatId: number; race: RunningRace }[] = [];
      for (const canonicalChatId of await listActiveHorseChats()) {
        try {
          const pending = await getPendingScheduledHorseRace(canonicalChatId);
          if (pending) {
            ready.push({ chatId: canonicalChatId, race: pending });
            continue;
          }
          const schedule = await kv.get<number>(scheduleKey(canonicalChatId));
          const minutes = schedule.value ?? defaultMinutes(canonicalChatId);
          if (minutes === currentMinutes) {
            const physicalChatId = await getCurrentTelegramChatId(canonicalChatId);
            const race = await startScheduledHorseRace(
              physicalChatId,
              date,
              schedule,
            );
            if (race) ready.push({ chatId: canonicalChatId, race });
          } else if (minutes === reminderMinutes) {
            const pool = await getHorsePool(canonicalChatId);
            if (pool.bank > 0 && !pool.running) {
              await remind(canonicalChatId, reminderTarget.toISODate()!, minutes);
            }
          }
        } catch (error) {
          console.error(`Could not check horse schedule for ${canonicalChatId}`, error);
        }
      }
      for (const { chatId, race } of ready) enqueue(chatId, race);
    } finally {
      checking = false;
    }
  };

  return { tick, idle: () => queue };
};

export const startHorseScheduler = (
  bot: Bot,
  runRace: (physicalChatId: number, race: RunningRace) => Promise<void>,
): void => {
  const scheduler = createHorseScheduler(bot, runRace);
  let initialized = false;
  let checking = false;
  const checkSchedule = async () => {
    if (checking) return;
    checking = true;
    try {
      if (!initialized) {
        await backfillActiveHorsePools();
        initialized = true;
      }
      await scheduler.tick();
    } finally {
      checking = false;
    }
  };
  const check = () => {
    void checkSchedule().catch((error) =>
      console.error("Horse scheduler tick failed", error)
    );
  };
  check();
  setInterval(check, 15_000).unref();
};
