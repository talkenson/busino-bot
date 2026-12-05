import { Bot } from "grammy";
import type { KvEntryMaybe, KvKey } from "@deno/kv";
import { CURRENT_KEY } from "../constants.ts";
import { kv } from "./kv.ts";
import {
  getChatDataKey,
  getChatNotificationKey,
  getChatSettingsKey,
} from "./keys.ts";

const aliasKey = (chatId: number) =>
  [`${CURRENT_KEY}-chat-routing`, "canonical", chatId.toString()] as const;
const currentChatKey = (chatId: number) =>
  [`${CURRENT_KEY}-chat-routing`, "current", chatId.toString()] as const;
const migrations = new Map<number, Promise<void>>();

const readScope = async (telegramChatId: number) => {
  const checks: KvEntryMaybe<number>[] = [];
  const visited = new Set<number>();
  let chatId = telegramChatId;

  while (!visited.has(chatId)) {
    visited.add(chatId);
    const entry = await kv.get<number>(aliasKey(chatId));
    checks.push(entry);
    if (entry.value === null || entry.value === chatId) return { chatId, checks };
    if (entry.value > 0) {
      throw new Error(`Chat migration to ${telegramChatId} is still in progress`);
    }
    chatId = entry.value;
  }

  throw new Error(`Cyclic chat alias for ${telegramChatId}`);
};

export const getGameChatScope = async (telegramChatId: number) => {
  await migrations.get(telegramChatId);
  return readScope(telegramChatId);
};

export const getCurrentTelegramChatId = async (canonicalChatId: number) => {
  await migrations.get(canonicalChatId);
  const { value } = await kv.get<number>(currentChatKey(canonicalChatId));
  return value ?? canonicalChatId;
};

const hasScopedData = async (chatId: number) => {
  const id = chatId.toString();
  const metadata = await kv.getMany([
    getChatDataKey(chatId),
    getChatSettingsKey(chatId),
    getChatNotificationKey(chatId),
  ]);
  if (metadata.some((entry) => entry.value !== null)) return true;
  const prefixes: KvKey[] = [
    [CURRENT_KEY, id],
    [`${CURRENT_KEY}-intent-horse`, id],
    [`${CURRENT_KEY}-blitz-chat`, id],
  ];
  for (const prefix of prefixes) {
    for await (const _entry of kv.list({ prefix }, { limit: 1 })) return true;
  }
  for await (const entry of kv.list<{ active?: boolean; chatId?: number }>({
    prefix: [`${CURRENT_KEY}-code-treasure`],
  })) {
    if (entry.value.active && entry.value.chatId === chatId) return true;
  }
  return false;
};

const recordMigration = async (oldChatId: number, newChatId: number) => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const source = await readScope(oldChatId);
    const target = await kv.get<number>(aliasKey(newChatId));
    const canonicalId = source.chatId;
    const current = await kv.get<number>(currentChatKey(canonicalId));
    const pendingValue = -canonicalId;

    if (
      target.value !== null &&
      target.value !== canonicalId &&
      target.value !== newChatId &&
      target.value !== pendingValue
    ) {
      throw new Error(`Chat ${newChatId} is already linked to another group`);
    }
    if (target.value === canonicalId && current.value !== null) return;

    let fence = target;
    if (target.value !== canonicalId && target.value !== pendingValue) {
      // Canonical group IDs are negative. A positive alias blocks new writes
      // while existing data under the new ID is checked.
      const acquired = await kv.atomic()
        .check(...source.checks, target, current)
        .set(target.key, pendingValue)
        .commit();
      if (!acquired.ok) continue;
      fence = { key: target.key, value: pendingValue, versionstamp: acquired.versionstamp };
    }

    if (fence.value === pendingValue && await hasScopedData(newChatId)) {
      await kv.atomic().check(fence).delete(fence.key).commit();
      throw new Error(
        `Chat ${newChatId} already has separate state. Both groups were preserved. Reconcile them before retrying migration from ${oldChatId}.`,
      );
    }

    const latestChatId = current.value === null || current.value === oldChatId
      ? newChatId
      : current.value;
    const aliases = new Set([canonicalId, oldChatId, newChatId]);
    const transaction = kv.atomic().check(...source.checks, fence, current);
    for (const id of aliases) transaction.set(aliasKey(id), canonicalId);
    transaction.set(current.key, latestChatId);
    const result = await transaction.commit();
    if (result.ok) return;
  }

  throw new Error(`Could not record chat migration from ${oldChatId} to ${newChatId}`);
};

export default (bot: Bot) => {
  bot.use(async (ctx, next) => {
    const message = ctx.message;
    const oldChatId = message?.migrate_to_chat_id !== undefined
      ? ctx.chat!.id
      : message?.migrate_from_chat_id;
    const newChatId = message?.migrate_to_chat_id ??
      (message?.migrate_from_chat_id !== undefined ? ctx.chat!.id : undefined);

    if (oldChatId !== undefined && newChatId !== undefined) {
      if (
        !Number.isSafeInteger(oldChatId) || !Number.isSafeInteger(newChatId) ||
        oldChatId >= 0 || newChatId >= 0 || oldChatId === newChatId
      ) {
        throw new Error("Invalid Telegram chat migration identifiers");
      }

      const preceding = [...new Set([migrations.get(oldChatId), migrations.get(newChatId)])];
      const operation = Promise.all(preceding)
        .then(() => recordMigration(oldChatId, newChatId));
      migrations.set(oldChatId, operation);
      migrations.set(newChatId, operation);
      try {
        await operation;
      } finally {
        if (migrations.get(oldChatId) === operation) migrations.delete(oldChatId);
        if (migrations.get(newChatId) === operation) migrations.delete(newChatId);
      }
      return;
    }

    if (ctx.chat) await migrations.get(ctx.chat.id);
    await next();
  });
};
