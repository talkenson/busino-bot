import type { KvEntry, KvKey } from "@deno/kv";
import { CURRENT_KEY } from "../constants.ts";
import { getGameChatScope } from "./chatMigration.ts";
import { getUserKey } from "./kvKeyParts.ts";
import { kv } from "./kv.ts";
import { getSlotLimits, resetSlotQuota } from "./slotQuota.ts";
import { getSlotQuotaPolicy } from "./slotSettings.ts";
import type { UserState } from "./types.ts";

export const SLOT_RESET_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;

export type SlotResetGift = {
  id: string;
  expiresAt: number;
};

type StoredSlotResetGift = SlotResetGift & {
  issuedAt: number;
  issuerId: number;
};

const giftPrefix = (userId: number) =>
  [`${CURRENT_KEY}-slot-reset-bank`, userId.toString()] as const;
const bankRevisionKey = (userId: number) =>
  [`${CURRENT_KEY}-slot-reset-bank-revision`, userId.toString()] as const;

const checkUserId = (userId: number) => {
  if (!Number.isSafeInteger(userId) || userId < 1) {
    throw new RangeError("Нужен корректный Telegram ID игрока.");
  }
};

const currentTime = (now?: number) => {
  const timestamp = now ?? Date.now();
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp > Number.MAX_SAFE_INTEGER - SLOT_RESET_LIFETIME_MS) {
    throw new RangeError("Некорректное время выдачи или применения сброса.");
  }
  return timestamp;
};

const giftEntries = async (userId: number, now: number) => {
  const prefix = giftPrefix(userId);
  const entries: KvEntry<StoredSlotResetGift>[] = [];
  for await (const entry of kv.list<StoredSlotResetGift>({ prefix, start: [...prefix, now] })) {
    if (entry.value.expiresAt > now) entries.push(entry);
  }
  return entries;
};

export const listSlotResetGifts = async (
  userId: number,
  now?: number,
): Promise<SlotResetGift[]> => {
  checkUserId(userId);
  const entries = await giftEntries(userId, currentTime(now));
  const checkedAt = currentTime(now);
  return entries
    .filter(({ value }) => value.expiresAt > checkedAt)
    .map(({ value: { id, expiresAt } }) => ({ id, expiresAt }));
};

export const grantSlotReset = async (
  userId: number,
  issuerId: number,
  receiptKey: KvKey,
  now?: number,
): Promise<"granted" | "duplicate" | "retry"> => {
  checkUserId(userId);
  checkUserId(issuerId);
  const id = crypto.randomUUID();
  for (let attempt = 0; attempt < 10; attempt++) {
    const [receipt, revision] = await kv.getMany<[boolean, string]>([
      receiptKey,
      bankRevisionKey(userId),
    ]);
    if (receipt.value) return "duplicate";

    const issuedAt = currentTime(now);
    const expiresAt = issuedAt + SLOT_RESET_LIFETIME_MS;
    const result = await kv.atomic()
      .check(receipt, revision)
      .set([...giftPrefix(userId), expiresAt, id], {
        id,
        issuedAt,
        expiresAt,
        issuerId,
      } satisfies StoredSlotResetGift, { expireIn: SLOT_RESET_LIFETIME_MS })
      .set(revision.key, id)
      .set(receipt.key, true)
      .commit();
    if (result.ok) return "granted";
  }
  return "retry";
};

export const applySlotReset = async (
  physicalChatId: number,
  userId: number,
  expectedGiftId: string,
  receiptKey: KvKey,
  now?: number,
): Promise<"applied" | "duplicate" | "changed" | "full" | "retry" | "unsupported"> => {
  checkUserId(userId);
  if (!Number.isSafeInteger(physicalChatId) || physicalChatId >= 0) return "unsupported";
  for (let attempt = 0; attempt < 10; attempt++) {
    const scope = await getGameChatScope(physicalChatId);
    const [receipt, revision, user] = await kv.getMany<[boolean, string, UserState]>([
      receiptKey,
      bankRevisionKey(userId),
      getUserKey(scope.chatId, userId),
    ]);
    if (receipt.value) return "duplicate";

    // The revision fences concurrent grants and use from another group. Read it
    // before listing so the atomic write also validates the chosen ordering.
    const gifts = await giftEntries(userId, currentTime(now));
    const { policy, checks } = await getSlotQuotaPolicy();
    const checkedAt = currentTime(now);
    const first = gifts.find(({ value }) => value.expiresAt > checkedAt);
    if (!first || first.value.id !== expectedGiftId) return "changed";
    if (!user.value) return "full";
    const limits = getSlotLimits(user.value, checkedAt, policy);
    if (limits.windowRemaining >= limits.windowLimit && limits.weekRemaining >= limits.weekLimit) {
      return "full";
    }

    const slotQuota = resetSlotQuota(user.value, checkedAt, "all", policy);
    const result = await kv.atomic()
      .check(receipt, revision, user, first, ...scope.checks, ...checks)
      .set(user.key, { ...user.value, slotQuota } satisfies UserState)
      .delete(first.key)
      .set(revision.key, crypto.randomUUID())
      .set(receipt.key, true)
      .commit();
    if (result.ok) return "applied";
  }
  return "retry";
};
