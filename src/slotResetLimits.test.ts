import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scenario = `
import assert from "node:assert/strict";
import { Bot } from "grammy";
import admin from "./src/intents/admin.ts";
import dice from "./src/intents/dice.ts";
import runnables from "./src/intents/runnables.ts";
import { getUserKey, initUserState } from "./src/helpers.ts";
import { kv } from "./src/kv.ts";
import { listSlotResetGifts, SLOT_RESET_LIFETIME_MS } from "./src/slotResetBank.ts";

const adminId = 111;
const player = 222;
const groupA = -301;
const groupB = -302;
const botId = 123;
const issued = Date.parse("2026-12-05T13:15:00+07:00");
let now = issued;
Date.now = () => now;
const calls = [];
let failDelivery = false;
const identity = (id) => ({ id, is_bot: id === botId, first_name: "Player" });
const chat = (id) => ({ id, type: id < 0 ? "supergroup" : "private", title: "Test" });
const bot = new Bot("123:test", {
  botInfo: { ...identity(botId), is_bot: true, username: "test_bot" },
  client: { fetch: async () => { throw new Error("Unexpected network request"); } },
});
bot.api.config.use(async (_next, method, payload) => {
  calls.push({ method, payload });
  if (method === "sendMessage") {
    if (failDelivery) return { ok: false, error_code: 429, description: "Test delivery failure" };
    if (payload.chat_id === groupB && payload.ephemeral_message_parameters?.receiver_user_id) {
      return { ok: false, error_code: 400, description: "Ephemeral reply requires a callback" };
    }
    return { ok: true, result: { message_id: calls.length, date: 1, chat: chat(payload.chat_id), text: payload.text } };
  }
  if (method === "deleteMessage") {
    return payload.chat_id === groupB
      ? { ok: false, error_code: 400, description: "Message cannot be deleted" }
      : { ok: true, result: true };
  }
  if (method === "answerCallbackQuery" || method === "editMessageText" || method === "editEphemeralMessageText") return { ok: true, result: true };
  throw new Error("Unexpected API method " + method);
});
admin(bot);
runnables(bot);
dice(bot);

let sequence = 0;
const message = (chatId, fromId) => ({
  message_id: sequence, chat: chat(chatId), from: identity(fromId), date: Math.floor(now / 1000),
});
const command = async (chatId, fromId, text, extra = {}) => bot.handleUpdate({
  update_id: ++sequence,
  message: { ...message(chatId, fromId), ...extra, text,
    entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }],
  },
});
const callback = async (chatId, fromId, data, updateId = ++sequence) => {
  await bot.handleUpdate({ update_id: updateId, callback_query: {
    id: String(updateId), from: identity(fromId), data, chat_instance: "fixture",
    message: { ...message(chatId, botId), ...(chatId === groupA
      ? { message_id: 0, ephemeral_message_id: 12345 } : {}) },
  } });
  return updateId;
};
const last = (method) => calls.findLast(call => call.method === method)?.payload;
const button = (method, prefix) => last(method).reply_markup.inline_keyboard
  .flat().find(button => button.callback_data.startsWith(prefix))?.callback_data;
const seed = async (chatId) => {
  await kv.set(getUserKey(chatId, player), {
    ...initUserState("Player"),
    coins: 74,
    slotQuota: { windowStartedAt: now - 1, windowUsed: 6,
      weekStartedAt: now - 1, weekUsed: 31, bonusExpiresAt: [now + 600000] },
  });
};
const read = async (chatId) => (await kv.get(getUserKey(chatId, player))).value;

await command(groupA, adminId, "/admin giftreset 222");
now += 60000;
await command(adminId, adminId, "/admin giftreset 222");
await seed(groupA);
await seed(groupB);
failDelivery = true;
await assert.rejects(command(groupA, player, "/limits"), /Test delivery failure/);
assert.equal(last("deleteMessage"), undefined);
failDelivery = false;
await command(groupA, player, "/limits");
assert.deepEqual(calls.slice(-2).map(call => call.method), ["sendMessage", "deleteMessage"]);
assert.deepEqual(last("deleteMessage"), { chat_id: groupA, message_id: sequence });
const limits = last("sendMessage");
assert.deepEqual(limits.ephemeral_message_parameters, { receiver_user_id: player });
assert.equal(limits.parse_mode, "HTML");
assert.match(limits.text, /Использовано — 6 за 5 часов, 31 за неделю/);
assert.match(limits.text, /Сбросов в банке — 2/);
const timeTag = (ms, format = "dt") => '<tg-time unix="' + Math.ceil(ms / 1000) + '" format="' + format + '">';
assert.ok(limits.text.includes("1. Сгорит " + timeTag(issued + SLOT_RESET_LIFETIME_MS)));
assert.ok(limits.text.includes("2. Сгорит " + timeTag(issued + SLOT_RESET_LIFETIME_MS + 60000)));
assert.ok(limits.text.includes("сгорит первым — " + timeTag(issued + SLOT_RESET_LIFETIME_MS)));
assert.ok(limits.text.includes("сброс " + timeTag(now - 1 + 5 * 60 * 60 * 1000, "r")));
assert.ok(limits.text.includes(timeTag(now - 1 + 5 * 60 * 60 * 1000, "t")));
assert.ok(limits.text.includes("сброс " + timeTag(now - 1 + 7 * 24 * 60 * 60 * 1000)));
const firstButton = button("sendMessage", "sr:222:u:");
assert.ok(firstButton && Buffer.byteLength(firstButton) <= 64);
await command(groupA, player, "/limits", { message_id: 0, ephemeral_message_id: 12344 });
assert.deepEqual(last("sendMessage").reply_parameters, { ephemeral_message_id: 12344 });
assert.equal(calls.at(-1).method, "sendMessage");

await command(groupB, player, "/limits");
const open = button("sendMessage", "sr:222:open");
assert.ok(open);
assert.equal(last("sendMessage").text, "Лимиты откроются только тебе.");
assert.equal(last("sendMessage").ephemeral_message_parameters, undefined);
assert.deepEqual(last("deleteMessage"), { chat_id: groupB, message_id: sequence });
const openedUpdate = await callback(groupB, player, open);
assert.deepEqual(last("sendMessage").ephemeral_message_parameters, { callback_query_id: String(openedUpdate) });
assert.match(last("sendMessage").text, /Сбросов в банке — 2/);

await command(player, player, "/limit");
assert.deepEqual(last("deleteMessage"), { chat_id: player, message_id: sequence });
assert.match(last("sendMessage").text, /Сбросов в банке — 2/);
assert.match(last("sendMessage").text, /в нужной группе/);
assert.deepEqual(last("sendMessage").reply_markup.inline_keyboard, []);
assert.equal(last("sendMessage").ephemeral_message_parameters, undefined);
await callback(player, player, firstButton.replace(":u:", ":c:"));
assert.match(last("answerCallbackQuery").text, /только в игровой группе/);
assert.equal((await listSlotResetGifts(player)).length, 2);

await callback(groupA, 333, firstButton);
assert.match(last("answerCallbackQuery").text, /другого игрока/);
await callback(groupA, player, firstButton);
const edited = last("editEphemeralMessageText");
assert.match(edited.text, /После сброса — 6 круток за 5 часов и 32 за неделю/);
assert.equal(edited.receiver_user_id, player);
assert.equal(edited.ephemeral_message_id, 12345);
assert.equal(edited.parse_mode, "HTML");
const staleConfirm = button("editEphemeralMessageText", "sr:222:c:");
assert.ok(staleConfirm);

now = issued + SLOT_RESET_LIFETIME_MS;
await seed(groupA);
await seed(groupB);
await callback(groupA, player, staleConfirm);
assert.match(last("answerCallbackQuery").text, /Банк изменился/);
assert.match(last("editEphemeralMessageText").text, /Сбросов в банке — 1/);
assert.ok(last("editEphemeralMessageText").text.includes("сгорит первым — " + timeTag(issued + SLOT_RESET_LIFETIME_MS + 60000, "r")));
assert.equal((await read(groupA)).slotQuota.weekUsed, 31);

const nextButton = button("editEphemeralMessageText", "sr:222:u:");
await callback(groupA, player, nextButton);
const nextConfirm = button("editEphemeralMessageText", "sr:222:c:");
const usedUpdate = await callback(groupA, player, nextConfirm);
assert.match(last("answerCallbackQuery").text, /Оба лимита сброшены/);
await callback(groupA, player, nextConfirm, usedUpdate);
assert.match(last("answerCallbackQuery").text, /уже применён/);
const after = await read(groupA);
assert.equal(after.coins, 74);
assert.equal(after.slotQuota.windowStartedAt, null);
assert.equal(after.slotQuota.weekStartedAt, null);
assert.deepEqual(after.slotQuota.bonusExpiresAt, [now + 600000]);
assert.equal((await read(groupB)).slotQuota.weekUsed, 31);
assert.equal((await listSlotResetGifts(player)).length, 0);

now += 1000;
await bot.handleUpdate({ update_id: ++sequence, message: {
  ...message(groupA, player), dice: { emoji: "🎰", value: 64 },
} });
const spun = (await read(groupA)).slotQuota;
assert.equal(spun.windowStartedAt, now);
assert.equal(spun.weekStartedAt, now);
assert.equal(spun.windowUsed, 1);
assert.equal(spun.weekUsed, 1);
kv.close();
`;

test("limits shows every gift and only applies the confirmed active gift in a group", () => {
  const directory = mkdtempSync(join(tmpdir(), "busino-slot-reset-limits-"));
  try {
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", scenario], {
      cwd: join(import.meta.dir, ".."),
      env: {
        ...process.env,
        BOT_TOKEN: "123:test",
        DENOKV_HOST: join(directory, "test.sqlite"),
        CURRENT_KEY: "slot-reset-limits",
        ADMINS: "111",
        BOT_OWNER_ID: "111",
        FREECODE_PROB: "0",
        SLOT_SPIN_PRICE: "9",
        SLOT_WINDOW_LIMIT: "6",
        SLOT_WEEK_LIMIT: "32",
      },
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 10_000);
