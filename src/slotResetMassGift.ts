import type { KvKey } from "@deno/kv";
import { CURRENT_KEY } from "../constants.ts";
import { getLastSpinDayUtc } from "./bankTax.ts";
import { kv } from "./kv.ts";
import { parseUserStateKey } from "./scopeUtils.ts";
import { grantSlotReset, SLOT_RESET_LIFETIME_MS } from "./slotResetBank.ts";
import type { UserState } from "./types.ts";

type MassGiftStatus = {
  status: "pending" | "done" | "expired";
  issuedAt: number;
  granted: number;
};

type MassGiftJob = MassGiftStatus & {
  botId: number;
  requestId: number;
  issuerId: number;
  cursor: KvKey | null;
};

const prefix = [`${CURRENT_KEY}-slot-reset-mass-gift`] as const;
const pendingPrefix = [...prefix, "pending"] as const;
const jobKey = (botId: number, requestId: number) => [...prefix, "job", botId, requestId] as const;
const pendingKey = (botId: number, requestId: number) => [...pendingPrefix, botId, requestId] as const;
const latestKey = (botId: number, issuerId: number) => [...prefix, "latest", botId, issuerId] as const;
const recipientKey = (job: MassGiftJob, userId: number, purpose: "grant" | "counted") =>
  [...prefix, purpose, job.botId, job.requestId, userId] as const;
const batchSize = 100;
let started = false;

const equalKey = (left: KvKey | null, right: KvKey | null) =>
  left === right || (left !== null && right !== null && left.length === right.length &&
    left.every((part, index) => part === right[index]));

const checkId = (id: number, allowZero = false) => {
  if (!Number.isSafeInteger(id) || id < (allowZero ? 0 : 1)) {
    throw new RangeError("Некорректный ID массовой выдачи сбросов.");
  }
};

const countGrants = async (job: MassGiftJob) => {
  let count = 0;
  for await (const { value } of kv.list<boolean>({
    prefix: [...prefix, "grant", job.botId, job.requestId],
  })) {
    if (value) count++;
  }
  return count;
};

export const queueSlotResetMassGift = async (
  botId: number,
  requestId: number,
  issuerId: number,
): Promise<"queued" | "duplicate"> => {
  checkId(botId);
  checkId(requestId, true);
  checkId(issuerId);
  for (let attempt = 0; attempt < 10; attempt++) {
    const [existing, latest] = await kv.getMany<[MassGiftJob, number]>([
      jobKey(botId, requestId),
      latestKey(botId, issuerId),
    ]);
    if (existing.value) return "duplicate";
    const job: MassGiftJob = {
      botId, requestId, issuerId,
      status: "pending",
      issuedAt: Date.now(),
      granted: 0,
      cursor: null,
    };
    const result = await kv.atomic().check(existing, latest)
      .set(existing.key, job)
      .set(pendingKey(botId, requestId), true)
      .set(latest.key, requestId)
      .commit();
    if (result.ok) return "queued";
  }
  throw new Error("Не удалось сохранить массовую выдачу. Повтори подтверждение.");
};

export const getSlotResetMassGiftStatus = async (
  botId: number,
  issuerId: number,
): Promise<MassGiftStatus | null> => {
  checkId(botId);
  checkId(issuerId);
  const { value: requestId } = await kv.get<number>(latestKey(botId, issuerId));
  if (requestId === null) return null;
  const { value: job } = await kv.get<MassGiftJob>(jobKey(botId, requestId));
  if (!job) return null;
  const granted = job.status === "expired" ? await countGrants(job) : job.granted;
  return { status: job.status, issuedAt: job.issuedAt, granted };
};

const eligibleUser = (key: KvKey, user: UserState): number | undefined => {
  const parts = parseUserStateKey(key, CURRENT_KEY);
  if (!parts || !/^-[1-9]\d*$/.test(parts.chatId) || !/^[1-9]\d*$/.test(parts.userId)) return;
  const chatId = Number(parts.chatId);
  const userId = Number(parts.userId);
  if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(userId)) return;
  if (typeof user !== "object" || user === null) return;
  const lastSpin = getLastSpinDayUtc(user);
  if (lastSpin === null || !Number.isFinite(lastSpin)) return;
  return userId;
};

const runJob = async (botId: number, requestId: number) => {
  const key = jobKey(botId, requestId);
  const initial = await kv.get<MassGiftJob>(key);
  if (!initial.value || initial.value.status !== "pending") return;
  let cursor = initial.value.cursor;
  const sourcePrefix = [CURRENT_KEY] as const;
  const entries = kv.list<UserState>({ prefix: sourcePrefix, start: cursor ?? sourcePrefix }, {
    // A resumed listing includes its saved cursor, then needs one further row
    // to distinguish a complete batch from the end of the player namespace.
    limit: batchSize + 2,
  });
  let processed = 0;
  for await (const source of entries) {
    if (equalKey(source.key, cursor)) continue;
    if (processed === batchSize) return;
    const current = await kv.get<MassGiftJob>(key);
    const job = current.value;
    if (!job || job.status !== "pending" || !equalKey(job.cursor, cursor)) return;
    if (Date.now() >= job.issuedAt + SLOT_RESET_LIFETIME_MS) {
      const granted = await countGrants(job);
      await kv.atomic().check(current)
        .set(key, { ...job, status: "expired", granted } satisfies MassGiftJob)
        .delete(pendingKey(botId, requestId)).commit();
      return;
    }

    const userId = eligibleUser(source.key, source.value);
    const counted = userId === undefined ? undefined : await kv.get<boolean>(recipientKey(job, userId, "counted"));
    if (userId !== undefined && !counted?.value) {
      const outcome = await grantSlotReset(userId, job.issuerId, recipientKey(job, userId, "grant"), job.issuedAt);
      if (outcome === "retry") return;
    }
    const operation = kv.atomic().check(current);
    const firstGrant = counted !== undefined && !counted.value;
    if (counted) operation.check(counted).set(counted.key, true);
    const result = await operation.set(key, {
      ...job,
      cursor: source.key,
      granted: job.granted + (firstGrant ? 1 : 0),
    } satisfies MassGiftJob).commit();
    if (!result.ok) return;
    cursor = source.key;
    processed++;
  }

  const current = await kv.get<MassGiftJob>(key);
  if (current.value?.status !== "pending" || !equalKey(current.value.cursor, cursor)) return;
  const status = Date.now() >= current.value.issuedAt + SLOT_RESET_LIFETIME_MS ? "expired" : "done";
  const granted = status === "expired" ? await countGrants(current.value) : current.value.granted;
  await kv.atomic().check(current)
    .set(key, { ...current.value, status, granted } satisfies MassGiftJob)
    .delete(pendingKey(botId, requestId)).commit();
};

export const runPendingSlotResetMassGifts = async (): Promise<void> => {
  for await (const { key } of kv.list({ prefix: pendingPrefix })) {
    await runJob(Number(key[2]), Number(key[3]));
  }
};

export const startSlotResetMassGifts = (): void => {
  if (started) return;
  started = true;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runPendingSlotResetMassGifts();
    } catch (error) {
      console.error("Could not finish mass slot reset gifts", error);
    } finally {
      running = false;
    }
  };
  void tick();
  setInterval(() => void tick(), 5000).unref();
};
