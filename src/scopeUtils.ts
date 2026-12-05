import type { KvKey } from "@deno/kv";

/** Chats where UserState / casino logic applies. Channels excluded (use channel.ts for businonews). */
export const isGameChatType = (chatType: string | undefined): boolean =>
  chatType === "private" || chatType === "group" || chatType === "supergroup";

/**
 * User KV key: [CURRENT_KEY, chatId, userId]
 */
export const parseUserStateKey = (
  key: KvKey,
  currentKey: string,
): { chatId: string; userId: string } | null => {
  if (key[0] !== currentKey) return null;
  if (key.length !== 3) return null;
  const chatId = String(key[1] ?? "");
  const userId = String(key[2] ?? "");
  if (!chatId || !userId) return null;
  return { chatId, userId };
};

export type CodegenTarget =
  | { ok: true; targetChatId: number }
  | { ok: false; message: string };

/** Admin /codegen: group/supergroup uses ctx chat; private requires numeric group id as first arg. */
export const resolveCodegenTargetChat = (input: {
  chatType: string;
  ctxChatId: number;
  restAfterCommand: string;
}): CodegenTarget => {
  if (input.chatType === "group" || input.chatType === "supergroup") {
    return { ok: true, targetChatId: input.ctxChatId };
  }
  if (input.chatType === "private") {
    const arg = input.restAfterCommand.trim().split(/\s+/).filter(Boolean)[0];
    if (!arg) {
      return {
        ok: false,
        message: "В личке укажи id группы: /codegen <chat_id>",
      };
    }
    const n = Number(arg);
    if (Number.isNaN(n) || n === 0) {
      return { ok: false, message: "Нужен числовой id группы" };
    }
    return { ok: true, targetChatId: n };
  }
  return {
    ok: false,
    message: "Код для группы: команда в группе или в личке с /codegen <chat_id>",
  };
};

export type RunPayTarget =
  | { ok: true; targetChatId: number; forUserId: number; amount: number }
  | { ok: false; message: string };

/** /run pay: in group: <user_id> <amount>. In private: <group_chat_id> <user_id> <amount> */
export const parseRunPayArgs = (
  chatType: string,
  args: string[],
): RunPayTarget => {
  if (chatType === "group" || chatType === "supergroup") {
    const [a, b] = args;
    if (
      !Number.isSafeInteger(Number(a)) || Number(a) < 1 ||
      b === undefined || !Number.isSafeInteger(Number(b))
    ) {
      return { ok: false, message: "Хинт: /run pay <user_id> <amount> (в группе)" };
    }
    return { ok: true, targetChatId: 0, forUserId: Number(a), amount: Number(b) };
  }
  if (chatType === "private") {
    const [c, a, b] = args;
    if (
      c === undefined ||
      !a ||
      b === undefined ||
      !Number.isSafeInteger(Number(c)) || Number(c) >= 0 ||
      !Number.isSafeInteger(Number(a)) || Number(a) < 1 ||
      !Number.isSafeInteger(Number(b))
    ) {
      return {
        ok: false,
        message: "В личке: /run pay <group_chat_id> <user_id> <amount>",
      };
    }
    return {
      ok: true,
      targetChatId: Number(c),
      forUserId: Number(a),
      amount: Number(b),
    };
  }
  return { ok: false, message: "pay доступен в группе или в личке (с id группы)" };
};

/**
 * Fills target chat for group: must pass ctxChatId after parse (when ok and targetChatId is 0 placeholder).
 */
export const applyRunPayGroupChat = (
  parsed: RunPayTarget,
  ctxChatId: number,
): RunPayTarget => {
  if (parsed.ok && parsed.targetChatId === 0) {
    return { ...parsed, targetChatId: ctxChatId };
  }
  return parsed;
};

export type RunGetUserTarget =
  | { ok: true; targetChatId: number; forUserId: number }
  | { ok: false; message: string };

/** /run getUser: group: <user_id>. In private: <group_chat_id> <user_id> */
export const parseRunGetUserArgs = (
  chatType: string,
  args: string[],
): RunGetUserTarget => {
  if (chatType === "group" || chatType === "supergroup") {
    const a = args[0];
    if (a === undefined || Number.isNaN(Number(a))) {
      return { ok: false, message: "Хинт: /run getUser <user_id> (в группе)" };
    }
    return { ok: true, targetChatId: 0, forUserId: Number(a) };
  }
  if (chatType === "private") {
    const [c, a] = args;
    if (
      c === undefined ||
      a === undefined ||
      Number.isNaN(Number(c)) ||
      Number.isNaN(Number(a))
    ) {
      return {
        ok: false,
        message: "В личке: /run getUser <group_chat_id> <user_id>",
      };
    }
    return { ok: true, targetChatId: Number(c), forUserId: Number(a) };
  }
  return { ok: false, message: "getUser в группе или в личке (с id группы)" };
};

export const applyRunGetUserGroupChat = (
  parsed: RunGetUserTarget,
  ctxChatId: number,
): RunGetUserTarget => {
  if (parsed.ok && parsed.targetChatId === 0) {
    return { ...parsed, targetChatId: ctxChatId };
  }
  return parsed;
};
