import type { Bot } from "grammy";
import { CURRENT_KEY } from "../constants.ts";
import { getCurrentTelegramChatId, getGameChatScope } from "./chatMigration.ts";
import { kv } from "./kv.ts";
import { parseUserStateKey } from "./scopeUtils.ts";

type BlitzGroup = {
  active: boolean;
  physicalChatId: number;
  membershipDate: number | null;
  updateId: number;
};

const groupPrefix = [`${CURRENT_KEY}-blitz-groups`] as const;
const groupKey = (canonicalChatId: number) =>
  [...groupPrefix, canonicalChatId.toString()] as const;

const isGroupId = (id: number) => Number.isSafeInteger(id) && id < 0;

export const listBlitzGroupIds = async (): Promise<number[]> => {
  const knownIds = new Set<number>();
  const records = new Map<number, BlitzGroup>();
  for await (const { key, value } of kv.list<BlitzGroup>({ prefix: groupPrefix })) {
    const id = Number(key[1]);
    if (!isGroupId(id)) continue;
    knownIds.add(id);
    records.set(id, value);
  }
  for await (const { key } of kv.list({ prefix: [`${CURRENT_KEY}-chats`, "data"] })) {
    const id = Number(key[2]);
    if (isGroupId(id)) knownIds.add(id);
  }
  for await (const { key } of kv.list({ prefix: [CURRENT_KEY] })) {
    const parts = parseUserStateKey(key, CURRENT_KEY);
    const id = Number(parts?.chatId);
    if (isGroupId(id)) knownIds.add(id);
  }

  const groups = new Map<number, { physicalChatId: number; inactive: boolean }>();
  for (const knownId of knownIds) {
    try {
      const { chatId } = await getGameChatScope(knownId);
      const physicalChatId = await getCurrentTelegramChatId(chatId);
      const record = records.get(knownId);
      const inactive = record?.active === false && record.physicalChatId === physicalChatId;
      const previous = groups.get(chatId);
      groups.set(chatId, {
        physicalChatId,
        inactive: inactive || previous?.inactive === true,
      });
    } catch (error) {
      console.error("Could not resolve blitz group", knownId, error);
    }
  }
  return [...groups.values()]
    .filter((group) => !group.inactive)
    .map((group) => group.physicalChatId);
};

export default (bot: Bot) => {
  bot.use(async (ctx, next) => {
    const chat = ctx.chat;
    if (!chat || (chat.type !== "group" && chat.type !== "supergroup")) {
      return await next();
    }

    const membership = ctx.myChatMember;
    const status = membership?.new_chat_member;
    const active = status === undefined ||
      status.status === "member" ||
      status.status === "administrator" ||
      status.status === "creator" ||
      (status.status === "restricted" && status.is_member);

    for (let attempt = 0; attempt < 5; attempt++) {
      const scope = await getGameChatScope(chat.id);
      if (membership && await getCurrentTelegramChatId(scope.chatId) !== chat.id) break;

      const entry = await kv.get<BlitzGroup>(groupKey(scope.chatId));
      if (!membership && entry.value) break;
      if (
        membership &&
        entry.value?.membershipDate !== null &&
        entry.value?.membershipDate !== undefined &&
        (
          entry.value.membershipDate > membership.date ||
          (entry.value.membershipDate === membership.date && entry.value.updateId >= ctx.update.update_id)
        )
      ) break;

      const value: BlitzGroup = {
        active,
        physicalChatId: chat.id,
        membershipDate: membership?.date ?? null,
        updateId: ctx.update.update_id,
      };
      const result = await kv.atomic()
        .check(entry, ...scope.checks)
        .set(entry.key, value)
        .commit();
      if (result.ok) break;
      if (attempt === 4) throw new Error("Не удалось обновить список групп блица");
    }

    await next();
  });
};
