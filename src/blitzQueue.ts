import { createHash } from "node:crypto";
import { serialize } from "node:v8";
import type { KvEntry, KvEntryMaybe, KvKey } from "@deno/kv";
import { CURRENT_KEY } from "../constants.ts";
import { BLITZ_MAX_OPTIONS } from "./blitz.ts";
import { kv } from "./kv.ts";

export type BlitzQueueQuestion = {
  question: string;
  options: string[];
  correctIndex: number;
};

type QueueItem = {
  id: string;
  question: BlitzQueueQuestion;
  authorId?: number;
};

type QueueClaim = {
  id: string;
  sequence: number;
  token: string;
  expiresAt: number;
};

const prefix = [`${CURRENT_KEY}-blitz-queue`] as const;
const readyPrefix = [...prefix, "ready"] as const;
const tailKey = [...prefix, "tail"] as const;
const claimKey = [...prefix, "claim"] as const;
const readyKey = (sequence: number) => [...readyPrefix, sequence] as const;
const seenKey = (id: string) => [...prefix, "seen", id] as const;
const claimLifetime = 5 * 60_000;
const questionByteLimit = 24 * 1024;
const textLimit = 3800;
const enqueueBatchSize = 9;

export const validateBlitzQueueQuestion = (input: unknown): BlitzQueueQuestion => {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Вопрос должен быть объектом JSON");
  }
  const record = input as Record<string, unknown>;
  if (
    typeof record.question !== "string" ||
    !Array.isArray(record.options) ||
    record.options.some((option) => typeof option !== "string") ||
    !Number.isSafeInteger(record.correctIndex)
  ) {
    throw new Error("Нужны question, options и целый correctIndex");
  }

  const question = record.question.trim();
  const options = (record.options as string[]).map((option) => option.trim());
  const correctIndex = record.correctIndex as number;
  if (
    !question ||
    options.length < 2 ||
    options.length > BLITZ_MAX_OPTIONS ||
    options.some((option) => !option || question.length + option.length > textLimit) ||
    new Set(options).size !== options.length ||
    correctIndex < 0 ||
    correctIndex >= options.length
  ) {
    throw new Error("Проверь текст, уникальные варианты и индекс правильного ответа");
  }

  const normalized = { question, options, correctIndex };
  if (
    Buffer.byteLength(JSON.stringify(normalized), "utf8") > questionByteLimit ||
    serialize(normalized).byteLength > questionByteLimit
  ) {
    throw new Error("Вопрос с вариантами должен занимать не больше 24 КиБ");
  }
  return normalized;
};

const questionId = (question: BlitzQueueQuestion) =>
  createHash("sha256").update(JSON.stringify(question)).digest("hex");

const enqueueQuestion = async (
  question: BlitzQueueQuestion,
  form?: KvEntry<unknown>,
  authorId?: number,
): Promise<"queued" | "duplicate" | "stale"> => {
  const id = questionId(question);
  for (let attempt = 0; attempt < 20; attempt++) {
    const [tail, seen] = await kv.getMany<[number, boolean]>([tailKey, seenKey(id)]);
    const operation = kv.atomic().check(seen);
    if (form) operation.check(form).delete(form.key);
    if (seen.value !== null) {
      if (!form) return "duplicate";
      if ((await operation.commit()).ok) return "duplicate";
    } else {
      const sequence = (tail.value ?? 0) + 1;
      if (!Number.isSafeInteger(sequence)) throw new Error("Очередь вопросов переполнена");
      const result = await operation
        .check(tail)
        .set(tail.key, sequence)
        .set(seen.key, true)
        .set(readyKey(sequence), { id, question, authorId } satisfies QueueItem)
        .commit();
      if (result.ok) return "queued";
    }

    if (form) {
      const current = await kv.get(form.key);
      if (current.versionstamp !== form.versionstamp) return "stale";
    }
  }
  throw new Error("Очередь вопросов меняется. Повтори загрузку.");
};

const enqueueBatch = async (questions: readonly BlitzQueueQuestion[]) => {
  const distinct = new Map<string, BlitzQueueQuestion>();
  for (const input of questions) {
    const question = validateBlitzQueueQuestion(input);
    distinct.set(questionId(question), question);
  }
  const items = [...distinct].map(([id, question]) => ({ id, question }));

  for (let attempt = 0; attempt < 20; attempt++) {
    // One tail and up to nine deduplication checks fit native SQLite's limit.
    const [tail, ...seen] = await kv.getMany<[number, ...boolean[]]>([
      tailKey,
      ...items.map((item) => seenKey(item.id)),
    ]);
    const fresh = items.filter((_item, index) => seen[index].value === null);
    if (fresh.length === 0) return { added: 0, duplicates: questions.length };

    const lastSequence = (tail.value ?? 0) + fresh.length;
    if (!Number.isSafeInteger(lastSequence)) throw new Error("Очередь вопросов переполнена");
    const operation = kv.atomic().check(tail, ...seen).set(tail.key, lastSequence);
    for (let index = 0; index < fresh.length; index++) {
      const item = fresh[index];
      operation
        .set(seenKey(item.id), true)
        .set(readyKey((tail.value ?? 0) + index + 1), item satisfies QueueItem);
    }
    if ((await operation.commit()).ok) {
      return { added: fresh.length, duplicates: questions.length - fresh.length };
    }
  }
  throw new Error("Очередь вопросов меняется. Повтори загрузку.");
};

export const enqueueBlitzQuestions = async (
  questions: readonly BlitzQueueQuestion[],
): Promise<{ added: number; duplicates: number }> => {
  let added = 0;
  let duplicates = 0;
  for (let offset = 0; offset < questions.length; offset += enqueueBatchSize) {
    const result = await enqueueBatch(questions.slice(offset, offset + enqueueBatchSize));
    added += result.added;
    duplicates += result.duplicates;
  }
  return { added, duplicates };
};

export const enqueueFromBlitzForm = (
  question: BlitzQueueQuestion,
  form: KvEntryMaybe<unknown>,
  authorId?: number,
): Promise<"queued" | "duplicate" | "stale"> => {
  if (form.versionstamp === null) return Promise.resolve("stale");
  return enqueueQuestion(validateBlitzQueueQuestion(question), form, authorId);
};

const firstQueueItem = async (): Promise<KvEntry<QueueItem> | null> => {
  for await (const item of kv.list<QueueItem>({ prefix: readyPrefix }, { limit: 1 })) {
    return item;
  }
  return null;
};

export const peekBlitzQueue = async (): Promise<BlitzQueueQuestion | null> =>
  (await firstQueueItem())?.value.question ?? null;

export const claimBlitzQuestion = async (
  receiptKey: KvKey,
  now: number,
): Promise<
  | { status: "claimed"; id: string; token: string; question: BlitzQueueQuestion; authorId?: number }
  | { status: "empty" }
  | { status: "busy" }
  | { status: "duplicate" }
> => {
  if (!Number.isFinite(now)) throw new Error("Некорректное время выдачи вопроса");
  for (let attempt = 0; attempt < 20; attempt++) {
    const [claim, receipt] = await kv.getMany<[QueueClaim, boolean]>([claimKey, receiptKey]);
    if (receipt.value !== null) return { status: "duplicate" };
    if (claim.value && claim.value.expiresAt > now) return { status: "busy" };
    const item = await firstQueueItem();
    if (!item) return { status: "empty" };

    const token = crypto.randomUUID();
    const lease: QueueClaim = {
      id: item.value.id,
      sequence: item.key[2] as number,
      token,
      expiresAt: now + claimLifetime,
    };
    const result = await kv.atomic()
      .check(claim, receipt, item)
      .set(claim.key, lease)
      .set(receipt.key, true)
      .commit();
    if (result.ok) {
      return {
        status: "claimed",
        id: item.value.id,
        token,
        question: item.value.question,
        ...(item.value.authorId !== undefined ? { authorId: item.value.authorId } : {}),
      };
    }
  }
  throw new Error("Не удалось получить вопрос. Повтори команду.");
};

export const finishBlitzQueueClaim = async (
  id: string,
  token: string,
  consumed: boolean,
): Promise<void> => {
  for (let attempt = 0; attempt < 10; attempt++) {
    const claim = await kv.get<QueueClaim>(claimKey);
    if (!claim.value || claim.value.id !== id || claim.value.token !== token) return;
    const item = await kv.get<QueueItem>(readyKey(claim.value.sequence));
    const operation = kv.atomic().check(claim, item).delete(claim.key);
    if (consumed && item.value?.id === id) operation.delete(item.key);
    if ((await operation.commit()).ok) return;
  }
  throw new Error("Не удалось завершить отправку вопроса. Состояние очереди сохранено.");
};
