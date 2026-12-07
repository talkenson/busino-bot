import type { KvKey } from "@deno/kv";
import { CURRENT_KEY } from "../constants.ts";
import { settleInactivity } from "./bankTax.ts";
import { getGameChatScope } from "./chatMigration.ts";
import { getDateFromMillis } from "./dayMath.ts";
import { initUserState } from "./helpers.ts";
import { getHorseNicknameKey, HORSE_COUNT, type HorseNickname } from "./horseNames.ts";
import { kv } from "./kv.ts";
import { getHorseKey, getUserKey } from "./kvKeyParts.ts";
import type { UserState } from "./types.ts";

export const HORSE_AUCTION_DURATION_MS = 10 * 60 * 1000;
export const HORSE_NICKNAME_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

export type HorseAuction = {
  id: string;
  horseId: number;
  closesAt: number;
  status: "open" | "closed";
  leader: { userId: number; displayName: string; amount: number; name: string } | null;
  revision: number;
  threadId?: number;
};

const pendingPrefix = [`${CURRENT_KEY}-horse-auction-pending`] as const;
const pendingKey = (canonicalChatId: number, id: string) => [...pendingPrefix, canonicalChatId.toString(), id] as const;
const activeKey = (canonicalChatId: number) => getHorseKey(canonicalChatId, "auction");
const eventKey = (canonicalChatId: number, id: string) => [...getHorseKey(canonicalChatId, "auction-event"), id] as const;

const checkChat = (chatId: number) => {
  if (!Number.isSafeInteger(chatId) || chatId >= 0) throw new RangeError("Аукцион доступен в игровой группе.");
};

const currentTime = (now?: number) => {
  const timestamp = now ?? Date.now();
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp > 8_640_000_000_000_000 - HORSE_NICKNAME_DURATION_MS) {
    throw new RangeError("Некорректное время аукциона.");
  }
  return timestamp;
};

export const normalizeHorseAuctionName = (input: string): string | undefined => {
  const name = input.trim();
  if (!name || [...name].length > 24 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) return;
  return name;
};

export const getHorseAuction = async (physicalChatId: number): Promise<HorseAuction | null> => {
  checkChat(physicalChatId);
  const { chatId } = await getGameChatScope(physicalChatId);
  const { value: id } = await kv.get<string>(activeKey(chatId));
  return id === null ? null : (await kv.get<HorseAuction>(eventKey(chatId, id))).value;
};

export const startHorseAuction = async (
  physicalChatId: number,
  horseId: number,
  receiptKey: KvKey,
  now?: number,
  threadId?: number,
): Promise<{ status: "started"; auction: HorseAuction } | { status: "duplicate" | "busy" | "named" | "retry" }> => {
  checkChat(physicalChatId);
  if (!Number.isInteger(horseId) || horseId < 0 || horseId >= HORSE_COUNT) throw new RangeError("Нужен номер лошади от 1 до 4.");
  if (threadId !== undefined && (!Number.isSafeInteger(threadId) || threadId <= 0)) throw new RangeError("Некорректная тема аукциона.");
  const id = crypto.randomUUID();
  for (let attempt = 0; attempt < 10; attempt++) {
    const scope = await getGameChatScope(physicalChatId);
    const [active, nickname, receipt] = await kv.getMany<[string, HorseNickname, boolean]>([
      activeKey(scope.chatId), getHorseNicknameKey(scope.chatId, horseId), receiptKey,
    ]);
    if (receipt.value) return { status: "duplicate" };
    const timestamp = currentTime(now);
    const previous = active.value === null ? null : await kv.get<HorseAuction>(eventKey(scope.chatId, active.value));
    if (previous?.value?.status === "open") {
      if (timestamp < previous.value.closesAt) return { status: "busy" };
      await closeHorseAuction(physicalChatId, previous.value.id, now);
      continue;
    }
    if (nickname.value && nickname.value.expiresAt > timestamp) return { status: "named" };
    const auction: HorseAuction = {
      id, horseId, closesAt: timestamp + HORSE_AUCTION_DURATION_MS,
      status: "open", leader: null, revision: 0,
      ...(threadId === undefined ? {} : { threadId }),
    };
    const operation = kv.atomic().check(active, nickname, receipt, ...scope.checks);
    if (previous) operation.check(previous);
    const result = await operation
      .set(active.key, id)
      .set(eventKey(scope.chatId, id), auction)
      .set(pendingKey(scope.chatId, id), id)
      .set(receipt.key, true)
      .commit();
    if (result.ok) return { status: "started", auction };
  }
  return { status: "retry" };
};

export const placeHorseAuctionBid = async (
  physicalChatId: number,
  userId: number,
  displayName: string,
  amount: number,
  inputName: string,
  receiptKey: KvKey,
  now?: number,
): Promise<{ status: "accepted"; auction: HorseAuction } | { status: "duplicate" | "missing" | "closed" | "low" | "funds" | "retry" | "invalid" }> => {
  checkChat(physicalChatId);
  const name = normalizeHorseAuctionName(inputName);
  if (!name || !Number.isSafeInteger(userId) || userId <= 0 || !Number.isSafeInteger(amount) || amount <= 0) return { status: "invalid" };
  let firstAuctionId: string | undefined;
  for (let attempt = 0; attempt < 10; attempt++) {
    const scope = await getGameChatScope(physicalChatId);
    const [active, user, receipt] = await kv.getMany<[string, UserState, boolean]>([
      activeKey(scope.chatId), getUserKey(scope.chatId, userId), receiptKey,
    ]);
    if (receipt.value) return { status: "duplicate" };
    if (active.value === null) return { status: "missing" };
    firstAuctionId ??= active.value;
    if (active.value !== firstAuctionId) return { status: "closed" };
    const entry = await kv.get<HorseAuction>(eventKey(scope.chatId, active.value));
    const auction = entry.value;
    if (!auction) return { status: "missing" };
    const timestamp = currentTime(now);
    if (auction.status !== "open" || timestamp >= auction.closesAt) return { status: "closed" };
    if (amount <= (auction.leader?.amount ?? 0)) return { status: "low" };

    const today = getDateFromMillis(timestamp).startOf("day");
    const { state } = settleInactivity(user.value ?? initUserState(displayName, today), today);
    const ownBid = auction.leader?.userId === userId;
    const debit = amount - (ownBid ? auction.leader!.amount : 0);
    if (!Number.isSafeInteger(state.coins) || state.coins < debit) return { status: "funds" };
    const transaction = kv.atomic().check(active, entry, user, receipt, ...scope.checks);
    if (auction.leader && !ownBid) {
      const previous = await kv.get<UserState>(getUserKey(scope.chatId, auction.leader.userId));
      const initial = previous.value ?? { ...initUserState(auction.leader.displayName, today), coins: 0 };
      const { state: previousState } = settleInactivity(initial, today);
      const refund = previousState.coins + auction.leader.amount;
      if (!Number.isSafeInteger(refund)) return { status: "invalid" };
      transaction.check(previous).set(previous.key, { ...previousState, coins: refund });
    }
    // Recheck the deadline after balance reads so slow storage cannot accept a stale bid.
    if (currentTime(now) >= auction.closesAt) return { status: "closed" };
    const updated: HorseAuction = {
      ...auction,
      leader: { userId, displayName, amount, name },
      revision: auction.revision + 1,
    };
    const result = await transaction
      .set(user.key, { ...state, coins: state.coins - debit })
      .set(entry.key, updated)
      .set(receipt.key, true)
      .commit();
    if (result.ok) return { status: "accepted", auction: updated };
  }
  return { status: "retry" };
};

export const closeHorseAuction = async (
  physicalChatId: number,
  auctionId: string,
  now?: number,
): Promise<HorseAuction | null> => {
  checkChat(physicalChatId);
  for (let attempt = 0; attempt < 10; attempt++) {
    const scope = await getGameChatScope(physicalChatId);
    const entry = await kv.get<HorseAuction>(eventKey(scope.chatId, auctionId));
    if (!entry.value) return null;
    if (entry.value.status === "closed") return entry.value;
    if (currentTime(now) < entry.value.closesAt) return null;
    const closed: HorseAuction = { ...entry.value, status: "closed", revision: entry.value.revision + 1 };
    const transaction = kv.atomic().check(entry, ...scope.checks).set(entry.key, closed);
    if (closed.leader) {
      const key = getHorseNicknameKey(scope.chatId, closed.horseId);
      const nickname = await kv.get<HorseNickname>(key);
      transaction.check(nickname).set(key, {
        name: closed.leader.name,
        expiresAt: closed.closesAt + HORSE_NICKNAME_DURATION_MS,
      } satisfies HorseNickname);
    }
    if ((await transaction.commit()).ok) return closed;
  }
  throw new Error("Не удалось завершить аукцион. Результат сохранён для повтора.");
};

export const settleDueHorseAuction = async (physicalChatId: number, now?: number) => {
  const auction = await getHorseAuction(physicalChatId);
  return auction ? await closeHorseAuction(physicalChatId, auction.id, now) : null;
};

export const listPendingHorseAuctions = async (): Promise<{ canonicalChatId: number; auction: HorseAuction }[]> => {
  const pending: { canonicalChatId: number; auction: HorseAuction }[] = [];
  for await (const { key, value: id } of kv.list<string>({ prefix: pendingPrefix })) {
    const canonicalChatId = Number(key[1]);
    if (!Number.isSafeInteger(canonicalChatId) || canonicalChatId >= 0) continue;
    const { value: auction } = await kv.get<HorseAuction>(eventKey(canonicalChatId, id));
    if (auction) pending.push({ canonicalChatId, auction });
  }
  return pending;
};

export const acknowledgeClosedHorseAuction = async (canonicalChatId: number, auctionId: string): Promise<void> => {
  checkChat(canonicalChatId);
  const [pending, auction] = await kv.getMany<[string, HorseAuction]>([
    pendingKey(canonicalChatId, auctionId), eventKey(canonicalChatId, auctionId),
  ]);
  if (pending.value === auctionId && auction.value?.status === "closed") {
    await kv.atomic().check(pending, auction).delete(pending.key).commit();
  }
};
