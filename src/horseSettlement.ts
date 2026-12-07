import type { AtomicCheck, KvEntry, KvKey } from "@deno/kv";
import { DateTime } from "luxon";
import { CURRENT_KEY } from "../constants.ts";
import { kv } from "./kv.ts";
import {
  getHorseKey,
  getCasinoHorseRevenueKey,
  getUserKey,
} from "./kvKeyParts.ts";
import { getCurrentDay, initUserState } from "./helpers.ts";
import { settleInactivity } from "./bankTax.ts";
import { getGameChatScope } from "./chatMigration.ts";
import { getUpdateReceiptKey } from "./updateReceipt.ts";
import { genPlaces, getKs, type Koefs } from "./generators/horse_sequence.ts";
import type { UserState } from "./types.ts";
import { HORSE_COUNT, readHorseNames } from "./horseNames.ts";
import { settleDueHorseAuction } from "./horseAuction.ts";
import {
  createHorseResultOutbox,
  getHorseResultOutboxKey,
} from "./horseResultOutbox.ts";

export { HORSE_COUNT } from "./horseNames.ts";

export type HorseBet = { amount: number; horseId: number; user: number };
export type HorseResult = {
  winner: number;
  image: Uint8Array;
  bank?: number;
  paid?: number;
  horseNames?: string[];
};

type Settlement = {
  bank: number;
  paid: number;
  ks: Koefs;
  stakeCount: number;
  image: Uint8Array;
};
export type RunningRace = {
  status: "running";
  id: string;
  winner: number;
  scheduledDay?: string;
  settlement?: Settlement;
  horseNames?: string[];
};
export type HorseRace = { status: "open" } | RunningRace;
type RunReceipt = { kind: "horse_run"; raceId: string };
export type HorsePayout = { to: number; amount: number };

const getPayoutPrefix = (chatId: number, raceId: string) =>
  [...getHorseKey(chatId, "payout"), raceId] as const;

const activeHorsePoolPrefix = [`${CURRENT_KEY}-horse-active`] as const;
const activePoolBackfillKey = [
  `${CURRENT_KEY}-settings`,
  "horse-active-backfill",
] as const;

export const getActiveHorsePoolKey = (canonicalChatId: number) =>
  [...activeHorsePoolPrefix, canonicalChatId.toString()] as const;

export const listActiveHorseChats = async (): Promise<number[]> => {
  const chats: number[] = [];
  for await (const entry of kv.list<boolean>({
    prefix: activeHorsePoolPrefix,
  })) {
    const chatId = Number(entry.key[1]);
    if (entry.value && Number.isSafeInteger(chatId) && chatId < 0) {
      chats.push(chatId);
    }
  }
  return chats;
};

export const backfillActiveHorsePools = async (): Promise<void> => {
  const completed = await kv.get<boolean>(activePoolBackfillKey);
  if (completed.value) return;

  const indexedChats = new Set<number>();
  for await (const entry of kv.list<HorseBet>({
    prefix: [`${CURRENT_KEY}-intent-horse`],
  })) {
    if (entry.key[2] !== "bet") continue;
    const physicalChatId = Number(entry.key[1]);
    if (!Number.isSafeInteger(physicalChatId) || physicalChatId >= 0) continue;

    const scope = await getGameChatScope(physicalChatId);
    if (indexedChats.has(scope.chatId)) continue;
    for (let attempt = 0; attempt < 5; attempt++) {
      const currentScope = await getGameChatScope(physicalChatId);
      const indexKey = getActiveHorsePoolKey(currentScope.chatId);
      const [index, race, bet] = await kv.getMany<
        [boolean, HorseRace, HorseBet]
      >([indexKey, getHorseKey(currentScope.chatId, "race"), entry.key]);
      if (index.value) {
        indexedChats.add(currentScope.chatId);
        break;
      }
      if (!bet.value) break;

      // Reject a bet that was paid or a pool that finished while its active
      // marker was being rebuilt.
      const result = await kv
        .atomic()
        .check(index, race, bet, ...currentScope.checks)
        .set(indexKey, true)
        .commit();
      if (result.ok) {
        indexedChats.add(currentScope.chatId);
        break;
      }
      if (attempt === 4) {
        throw new Error("Не удалось обновить список групп со ставками.");
      }
    }
  }
  await kv.atomic().check(completed).set(activePoolBackfillKey, true).commit();
};

export const getPendingScheduledHorseRace = async (
  canonicalChatId: number,
): Promise<RunningRace | null> => {
  const { chatId } = await getGameChatScope(canonicalChatId);
  const { value } = await kv.get<HorseRace>(getHorseKey(chatId, "race"));
  return value?.status === "running" && value.scheduledDay ? value : null;
};

export const startScheduledHorseRace = async (
  physicalChatId: number,
  date: string,
  scheduleCheck?: AtomicCheck,
): Promise<RunningRace | null> => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !DateTime.fromISO(date).isValid) {
    throw new Error("Invalid scheduled horse race date");
  }
  await settleDueHorseAuction(physicalChatId);

  let firstRaceVersion: string | null | undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    const scope = await getGameChatScope(physicalChatId);
    const key = getHorseKey(scope.chatId, "race");
    const receiptKey = [
      ...getHorseKey(scope.chatId, "scheduled"),
      date,
    ] as const;
    const [entry, receipt] = await kv.getMany<[HorseRace, RunReceipt]>([
      key,
      receiptKey,
    ]);
    const running = entry.value?.status === "running" ? entry.value : null;
    if (receipt.value) {
      return running?.id === receipt.value.raceId &&
        running.scheduledDay === date
        ? running
        : null;
    }
    if (running) return null;
    if (
      firstRaceVersion !== undefined &&
      firstRaceVersion !== entry.versionstamp
    )
      return null;
    firstRaceVersion = entry.versionstamp;

    let firstBet: KvEntry<HorseBet> | undefined;
    for await (const bet of kv.list<HorseBet>(
      { prefix: getHorseKey(scope.chatId, "bet") },
      { limit: 1 },
    )) {
      firstBet = bet;
      break;
    }
    // An empty pool does not consume that day's scheduled launch.
    if (!firstBet) return null;

    const names = await readHorseNames(scope.chatId);
    const race: RunningRace = {
      status: "running",
      id: crypto.randomUUID(),
      winner: genPlaces(HORSE_COUNT),
      scheduledDay: date,
      ...(names.horseNames ? { horseNames: names.horseNames } : {}),
    };
    const transaction = kv
      .atomic()
      .check(entry, receipt, firstBet, ...scope.checks, ...names.checks);
    if (scheduleCheck) transaction.check(scheduleCheck);
    const result = await transaction
      .set(key, race)
      .set(receiptKey, {
        kind: "horse_run",
        raceId: race.id,
      } satisfies RunReceipt)
      .set(getActiveHorsePoolKey(scope.chatId), true)
      .commit();
    if (result.ok) return race;
  }
  return null;
};

export const getHorsePool = async (physicalChatId: number) => {
  const { chatId } = await getGameChatScope(physicalChatId);
  const race = await kv.get<HorseRace>(getHorseKey(chatId, "race"));
  const stakes = Object.fromEntries(
    Array.from({ length: HORSE_COUNT }, (_, index) => [index, 0]),
  );
  let bank = 0;
  let stakeCount = 0;
  for await (const { value } of kv.list<HorseBet>({
    prefix: getHorseKey(chatId, "bet"),
  })) {
    stakes[value.horseId] += value.amount;
    bank += value.amount;
    stakeCount++;
  }
  const frozen =
    race.value?.status === "running" ? race.value.settlement : undefined;
  const horseNames = race.value?.status === "running"
    ? race.value.horseNames
    : (await readHorseNames(chatId)).horseNames;
  return {
    bank: frozen?.bank ?? bank,
    stakeCount: frozen?.stakeCount ?? stakeCount,
    ks: frozen?.ks ?? getKs(stakes),
    running: race.value?.status === "running",
    horseNames,
  };
};

export const startHorseRace = async (
  physicalChatId: number,
  botId: number,
  updateId: number,
): Promise<RunningRace | null> => {
  await settleDueHorseAuction(physicalChatId);
  const receiptKey = getUpdateReceiptKey(botId, updateId);
  let firstRaceVersion: string | null | undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    const scope = await getGameChatScope(physicalChatId);
    const key = getHorseKey(scope.chatId, "race");
    const [entry, receipt] = await kv.getMany<[HorseRace, RunReceipt]>([
      key,
      receiptKey,
    ]);
    const running = entry.value?.status === "running" ? entry.value : null;
    if (receipt.value) {
      return running?.id === receipt.value.raceId ? running : null;
    }
    if (
      !running &&
      firstRaceVersion !== undefined &&
      firstRaceVersion !== entry.versionstamp
    )
      return null;
    firstRaceVersion ??= entry.versionstamp;

    // An interrupted start keeps its original winner and frozen bank.
    const names = running?.id ? undefined : await readHorseNames(scope.chatId);
    const race: RunningRace = running?.id
      ? running
      : {
          status: "running",
          id: crypto.randomUUID(),
          winner: running?.winner ?? genPlaces(HORSE_COUNT),
          ...(names?.horseNames ? { horseNames: names.horseNames } : {}),
        };
    const atom = kv.atomic().check(entry, receipt, ...scope.checks);
    if (names) atom.check(...names.checks);
    if (!running?.id) atom.set(key, race);
    const result = await atom
      .set(receiptKey, {
        kind: "horse_run",
        raceId: race.id,
      } satisfies RunReceipt)
      .commit();
    if (result.ok) return race;
  }
  return null;
};

const freezeSettlement = async (
  physicalChatId: number,
  raceId: string,
  image: Uint8Array,
): Promise<RunningRace | null> => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const scope = await getGameChatScope(physicalChatId);
    const key = getHorseKey(scope.chatId, "race");
    const entry = await kv.get<HorseRace>(key);
    if (entry.value?.status !== "running" || entry.value.id !== raceId)
      return null;
    if (entry.value.settlement) return entry.value;

    const bets: HorseBet[] = [];
    const stakes = Object.fromEntries(
      Array.from({ length: HORSE_COUNT }, (_, index) => [index, 0]),
    );
    let bank = 0;
    for await (const { value } of kv.list<HorseBet>({
      prefix: getHorseKey(scope.chatId, "bet"),
    })) {
      bets.push(value);
      stakes[value.horseId] += value.amount;
      bank += value.amount;
    }
    const ks = getKs(stakes);
    const winner = entry.value.winner;
    const paid = bets
      .filter((bet) => bet.horseId === winner)
      .reduce((sum, bet) => sum + Math.floor(bet.amount * ks[bet.horseId]), 0);
    const race: RunningRace = {
      ...entry.value,
      settlement: { bank, paid, ks, stakeCount: bets.length, image },
    };
    const result = await kv
      .atomic()
      .check(entry, ...scope.checks)
      .set(key, race)
      .commit();
    if (result.ok) return race;
  }
  throw new Error(
    "Не удалось зафиксировать расчёт скачек. Повторите /horserun.",
  );
};

const settleBet = async (
  physicalChatId: number,
  raceId: string,
  betKey: KvKey,
) => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const scope = await getGameChatScope(physicalChatId);
    const [race, bet] = await kv.getMany<[HorseRace, HorseBet]>([
      getHorseKey(scope.chatId, "race"),
      betKey,
    ]);
    if (race.value?.status !== "running" || race.value.id !== raceId) return;
    if (!bet.value) return;
    const settlement = race.value.settlement;
    if (!settlement) throw new Error("Расчёт скачек ещё не зафиксирован.");

    const atom = kv
      .atomic()
      .check(race, bet, ...scope.checks)
      .delete(betKey);
    if (bet.value.horseId === race.value.winner) {
      const userKey = getUserKey(scope.chatId, bet.value.user);
      const payoutKey = [
        ...getPayoutPrefix(scope.chatId, raceId),
        bet.value.user,
      ] as const;
      const [user, payout] = await kv.getMany<[UserState, HorsePayout]>([
        userKey,
        payoutKey,
      ]);
      const currentDay = getCurrentDay();
      const initial = user.value ?? {
        ...initUserState(`User ID: ${bet.value.user}`, currentDay),
        coins: 0,
      };
      const { state } = settleInactivity(initial, currentDay);
      const amount = Math.floor(
        bet.value.amount * settlement.ks[bet.value.horseId],
      );
      atom
        .check(user, payout)
        .set(userKey, { ...state, coins: state.coins + amount })
        .set(payoutKey, {
          to: bet.value.user,
          amount: (payout.value?.amount ?? 0) + amount,
        } satisfies HorsePayout);
    }
    if ((await atom.commit()).ok) return;
  }
  throw new Error(
    "Баланс меняется во время расчёта скачек. Повторите /horserun.",
  );
};

const removeLosingBets = async (
  physicalChatId: number,
  raceId: string,
  keys: KvKey[],
) => {
  const scope = await getGameChatScope(physicalChatId);
  const race = await kv.get<HorseRace>(getHorseKey(scope.chatId, "race"));
  if (race.value?.status !== "running" || race.value.id !== raceId) return;
  const atom = kv.atomic().check(race, ...scope.checks);
  for (const key of keys) atom.delete(key);
  if (!(await atom.commit()).ok) {
    throw new Error("Состояние скачек изменилось. Повторите /horserun.");
  }
};

export const settleHorseRace = async (
  physicalChatId: number,
  raceId: string,
  image: Uint8Array,
): Promise<{ result: HorseResult; payouts: HorsePayout[] } | null> => {
  const frozen = await freezeSettlement(physicalChatId, raceId, image);
  if (!frozen) return null;

  const scope = await getGameChatScope(physicalChatId);
  // Payout and removal of one bet form one transaction. A restart can safely
  // continue with the remaining keys using the original coefficients.
  let losingKeys: KvKey[] = [];
  for await (const bet of kv.list<HorseBet>({
    prefix: getHorseKey(scope.chatId, "bet"),
  })) {
    if (bet.value.horseId === frozen.winner) {
      await settleBet(physicalChatId, raceId, bet.key);
    } else {
      losingKeys.push(bet.key);
      if (losingKeys.length === 100) {
        await removeLosingBets(physicalChatId, raceId, losingKeys);
        losingKeys = [];
      }
    }
  }
  if (losingKeys.length > 0)
    await removeLosingBets(physicalChatId, raceId, losingKeys);

  for (let attempt = 0; attempt < 5; attempt++) {
    const currentScope = await getGameChatScope(physicalChatId);
    const key = getHorseKey(currentScope.chatId, "race");
    const entry = await kv.get<HorseRace>(key);
    if (entry.value?.status !== "running" || entry.value.id !== raceId)
      return null;
    const settlement = entry.value.settlement!;
    let remaining = false;
    for await (const _ of kv.list(
      { prefix: getHorseKey(currentScope.chatId, "bet") },
      { limit: 1 },
    )) {
      remaining = true;
    }
    if (remaining)
      throw new Error("Расчёт ставок ещё не завершён. Повторите /horserun.");

    const result: HorseResult = {
      winner: entry.value.winner,
      image: settlement.image,
      bank: settlement.bank,
      paid: settlement.paid,
      ...(entry.value.horseNames ? { horseNames: entry.value.horseNames } : {}),
    };
    const committed = await kv
      .atomic()
      .check(entry, ...currentScope.checks)
      .set(getHorseKey(currentScope.chatId, "latest-result"), result)
      .set(
        getHorseResultOutboxKey(currentScope.chatId, raceId),
        createHorseResultOutbox(
          entry.value.winner,
          settlement.bank,
          settlement.paid,
          entry.value.horseNames,
        ),
      )
      .set(key, { status: "open" } satisfies HorseRace)
      .delete(getActiveHorsePoolKey(currentScope.chatId))
      .sum(
        getCasinoHorseRevenueKey(currentScope.chatId),
        BigInt(settlement.bank - settlement.paid),
      )
      .commit();
    if (!committed.ok) continue;

    const payouts: HorsePayout[] = [];
    for await (const { value } of kv.list<HorsePayout>({
      prefix: getPayoutPrefix(currentScope.chatId, raceId),
    }))
      payouts.push(value);
    return { result, payouts };
  }
  throw new Error("Не удалось завершить скачки. Повторите /horserun.");
};
