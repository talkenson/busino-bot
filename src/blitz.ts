import { randomInt } from "node:crypto";
import type { KvEntryMaybe, KvKey } from "@deno/kv";
import { CURRENT_KEY } from "../constants.ts";
import { getGameChatScope } from "./chatMigration.ts";
import { settleInactivity } from "./bankTax.ts";
import { getDateFromMillis } from "./dayMath.ts";
import { initUserState } from "./helpers.ts";
import { kv } from "./kv.ts";
import { getUserKey } from "./kvKeyParts.ts";
import type { UserState } from "./types.ts";

export const BLITZ_DURATION_MS = 40_000;
export const BLITZ_MAX_OPTIONS = 100;
const draftLifetime = 5 * 60_000;
const fallbackLeaseMs = 60_000;

export type BlitzQuestion = {
  question: string;
  options: string[];
  correctIndex: number;
  prize: number;
};

export type BlitzResult = BlitzQuestion & {
  id: string;
  chatId: number;
  messageChatId: number;
  messageId: number;
  correctCount: number;
  winner?: { id: number; displayName: string };
};

type BlitzBase = BlitzQuestion & {
  id: string;
  chatId: number;
  creatorId: number;
  createdAt: number;
  queueQuestionId?: string;
};
type PublishedBlitz = BlitzBase & {
  messageChatId: number;
  messageId: number;
  closesAt: number;
};
type Blitz =
  | (BlitzBase & { status: "draft" })
  | (BlitzBase & { status: "cancelled" })
  | (PublishedBlitz & { status: "open" | "frozen" })
  | (PublishedBlitz & { status: "result"; result: BlitzResult });
type BlitzAnswer = {
  userId: number;
  displayName: string;
  optionIndex: number;
  receivedAt: number;
};

const questionKey = (id: string) => [`${CURRENT_KEY}-blitz`, id] as const;
const activeKey = (chatId: number) =>
  [`${CURRENT_KEY}-blitz-chat`, chatId.toString(), "active"] as const;
const publicationKey = (queueQuestionId: string, chatId: number) =>
  [`${CURRENT_KEY}-blitz-publication`, queueQuestionId, chatId.toString()] as const;
const pendingPrefix = [`${CURRENT_KEY}-blitz-pending`] as const;
const pendingKey = (id: string) => [...pendingPrefix, id] as const;
const fallbackKey = (id: string) => [`${CURRENT_KEY}-blitz-fallback`, id] as const;
const answerPrefix = (id: string) => [`${CURRENT_KEY}-blitz-answer`, id] as const;
const answerKey = (id: string, userId: number) =>
  [...answerPrefix(id), userId.toString()] as const;

const validateQuestion = (question: BlitzQuestion) => {
  if (
    !question.question.trim() ||
    question.options.length < 2 ||
    question.options.length > BLITZ_MAX_OPTIONS ||
    question.options.some((option) => !option.trim()) ||
    !Number.isInteger(question.correctIndex) ||
    question.correctIndex < 0 ||
    question.correctIndex >= question.options.length ||
    !Number.isSafeInteger(question.prize) ||
    question.prize < 1
  ) {
    throw new Error("Некорректный вопрос или приз блица");
  }
};

export const reserveBlitz = async (
  physicalChatId: number,
  creatorId: number,
  question: BlitzQuestion,
  receiptKey: KvKey,
  now: number,
  queueQuestionId?: string,
): Promise<
  | { status: "reserved"; id: string; chatId: number }
  | { status: "busy" }
  | { status: "duplicate" }
  | { status: "already_posted" }
> => {
  validateQuestion(question);
  const id = crypto.randomUUID();
  for (let attempt = 0; attempt < 5; attempt++) {
    const scope = await getGameChatScope(physicalChatId);
    const [active, receipt] = await kv.getMany<[string, boolean]>([
      activeKey(scope.chatId),
      receiptKey,
    ]);
    const publication = queueQuestionId
      ? await kv.get<boolean>(publicationKey(queueQuestionId, scope.chatId))
      : undefined;
    if (publication?.value) return { status: "already_posted" };
    if (receipt.value) return { status: "duplicate" };
    if (active.value !== null) return { status: "busy" };

    const blitz: Blitz = {
      ...question,
      options: [...question.options],
      id,
      chatId: scope.chatId,
      creatorId,
      createdAt: now,
      queueQuestionId,
      status: "draft",
    };
    const operation = kv.atomic()
      .check(active, receipt, ...scope.checks)
      .set(active.key, id)
      .set(receipt.key, true)
      .set(questionKey(id), blitz)
      .set(pendingKey(id), true);
    if (publication) operation.check(publication);
    const result = await operation.commit();
    if (result.ok) return { status: "reserved", id, chatId: scope.chatId };
  }
  throw new Error("Не удалось зарезервировать блиц. Повторите команду.");
};

export const openBlitz = async (
  id: string,
  messageChatId: number,
  messageId: number,
  visibleAt: number,
): Promise<boolean> => {
  if (!Number.isSafeInteger(messageId) || messageId < 1 || !Number.isFinite(visibleAt)) {
    return false;
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const scope = await getGameChatScope(messageChatId);
    const entry = await kv.get<Blitz>(questionKey(id));
    const blitz = entry.value;
    if (!blitz || blitz.chatId !== scope.chatId || blitz.status === "cancelled") return false;
    if (blitz.status !== "draft") {
      return blitz.messageId === messageId && blitz.messageChatId === messageChatId;
    }
    if (visibleAt < blitz.createdAt - 1000 || visibleAt > blitz.createdAt + draftLifetime) {
      return false;
    }
    const operation = kv.atomic()
      .check(entry, ...scope.checks)
      .set(entry.key, {
        ...blitz,
        status: "open",
        messageChatId,
        messageId,
        closesAt: visibleAt + BLITZ_DURATION_MS,
      } satisfies Blitz);
    if (blitz.queueQuestionId) {
      operation.set(publicationKey(blitz.queueQuestionId, blitz.chatId), true);
    }
    const result = await operation.commit();
    if (result.ok) return true;
  }
  return false;
};

export const cancelBlitzDraft = async (id: string): Promise<void> => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const entry = await kv.get<Blitz>(questionKey(id));
    if (entry.value?.status !== "draft") return;
    const active = await kv.get<string>(activeKey(entry.value.chatId));
    const operation = kv.atomic()
      .check(entry, active)
      .set(entry.key, { ...entry.value, status: "cancelled" } satisfies Blitz)
      .delete(pendingKey(id));
    if (active.value === id) operation.delete(active.key);
    if ((await operation.commit()).ok) return;
  }
  throw new Error("Не удалось отменить неопубликованный блиц.");
};

export const recordBlitzAnswer = async (
  id: string,
  physicalChatId: number,
  userId: number,
  displayName: string,
  optionIndex: number,
  now: number,
  message?: { id: number; publishedAt: number },
): Promise<"accepted" | "already" | "closed" | "invalid" | "author" | "retry"> => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const scope = await getGameChatScope(physicalChatId);
    const [entry, answer] = await kv.getMany<[Blitz, BlitzAnswer]>([
      questionKey(id),
      answerKey(id, userId),
    ]);
    const blitz = entry.value;
    if (
      !blitz ||
      blitz.chatId !== scope.chatId ||
      !Number.isInteger(optionIndex) ||
      optionIndex < 0 ||
      optionIndex >= blitz.options.length
    ) return "invalid";
    if (blitz.creatorId === userId) return "author";
    if (blitz.status === "draft" && message) {
      if (!(await openBlitz(id, physicalChatId, message.id, message.publishedAt))) {
        return "closed";
      }
      continue;
    }
    if (
      blitz.status !== "open" ||
      now >= blitz.closesAt ||
      (message !== undefined && message.id !== blitz.messageId)
    ) return "closed";
    if (answer.value !== null) return "already";

    const result = await kv.atomic()
      .check(entry, answer, ...scope.checks)
      .set(answer.key, { userId, displayName, optionIndex, receivedAt: now } satisfies BlitzAnswer)
      .commit();
    if (result.ok) return "accepted";
  }
  return "retry";
};

export const listPendingBlitzIds = async (): Promise<string[]> => {
  const ids: string[] = [];
  for await (const entry of kv.list<boolean>({ prefix: pendingPrefix })) {
    if (entry.value) ids.push(String(entry.key[1]));
  }
  return ids;
};

export const finishBlitz = async (id: string, now: number): Promise<BlitzResult | null> => {
  for (let attempt = 0; attempt < 8; attempt++) {
    const entry = await kv.get<Blitz>(questionKey(id));
    const blitz = entry.value;
    if (!blitz || blitz.status === "cancelled") return null;
    if (blitz.status === "result") return blitz.result;
    if (blitz.status === "draft") {
      if (now >= blitz.createdAt + draftLifetime) await cancelBlitzDraft(id);
      return null;
    }
    if (now < blitz.closesAt) return null;
    if (blitz.status === "open") {
      const frozen = await kv.atomic().check(entry)
        .set(entry.key, { ...blitz, status: "frozen" } satisfies Blitz)
        .commit();
      if (!frozen.ok) continue;
      // Changing the question version closes every in-flight answer transaction.
      continue;
    }

    const correct: BlitzAnswer[] = [];
    for await (const { value } of kv.list<BlitzAnswer>({ prefix: answerPrefix(id) })) {
      if (value.optionIndex === blitz.correctIndex) correct.push(value);
    }
    const correctCount = correct.length;
    const scope = await getGameChatScope(blitz.chatId);
    let payout: {
      user: KvEntryMaybe<UserState>;
      state: UserState;
      winner: NonNullable<BlitzResult["winner"]>;
    } | undefined;
    while (correct.length > 0) {
      const [selected] = correct.splice(randomInt(correct.length), 1);
      const winner = { id: selected.userId, displayName: selected.displayName };
      const user = await kv.get<UserState>(getUserKey(scope.chatId, winner.id));
      const today = getDateFromMillis(now).startOf("day");
      const initial = user.value ?? initUserState(winner.displayName, today);
      const { state } = settleInactivity(initial, today);
      const coins = state.coins + blitz.prize;
      if (Number.isSafeInteger(coins)) {
        payout = { user, state: { ...state, coins }, winner };
        break;
      }
    }

    const result: BlitzResult = {
      id,
      chatId: blitz.chatId,
      messageChatId: blitz.messageChatId,
      messageId: blitz.messageId,
      question: blitz.question,
      options: blitz.options,
      correctIndex: blitz.correctIndex,
      prize: blitz.prize,
      correctCount,
      ...(payout ? { winner: payout.winner } : {}),
    };
    const active = await kv.get<string>(activeKey(scope.chatId));
    const operation = kv.atomic()
      .check(entry, active, ...scope.checks)
      .set(entry.key, { ...blitz, status: "result", result } satisfies Blitz);

    if (payout) operation.check(payout.user).set(payout.user.key, payout.state);
    if (active.value === id) operation.delete(active.key);
    if ((await operation.commit()).ok) return result;
  }
  throw new Error("Не удалось завершить блиц. Расчёт будет повторён.");
};

export const markBlitzPublished = async (id: string): Promise<void> => {
  const entry = await kv.get<Blitz>(questionKey(id));
  if (entry.value?.status !== "result") return;
  await kv.atomic().check(entry).delete(pendingKey(id)).delete(fallbackKey(id)).commit();
};

export const claimBlitzFallback = async (id: string, now: number): Promise<boolean> => {
  const [pending, lease] = await kv.getMany<[boolean, number]>([
    pendingKey(id),
    fallbackKey(id),
  ]);
  if (!pending.value || (lease.value !== null && lease.value > now)) return false;
  return (await kv.atomic()
    .check(pending, lease)
    .set(lease.key, now + fallbackLeaseMs)
    .commit()).ok;
};
