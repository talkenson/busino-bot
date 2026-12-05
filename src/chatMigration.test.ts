import { describe, expect, it } from "bun:test";

const setup = `
import assert from "node:assert/strict";
import { Bot } from "grammy";
import { CURRENT_KEY } from "./constants.ts";
import { kv } from "./src/kv.ts";
import registerChatMigration, {
  getGameChatScope,
  getCurrentTelegramChatId,
} from "./src/chatMigration.ts";
import { getUserKey, getHorseKey, getCodeKey } from "./src/kvKeyParts.ts";
import { getChatDataKey, getChatSettingsKey, getChatNotificationKey } from "./src/keys.ts";
const bot = new Bot("123:test", {
  botInfo: { id: 123, is_bot: true, first_name: "Test", username: "test_bot" },
  client: { fetch: async () => { throw new Error("Unexpected network access"); } },
});
registerChatMigration(bot);
let updateId = 0;
const message = async (chatId, data) => {
  const id = ++updateId;
  await bot.handleUpdate({
    update_id: id,
    message: {
      message_id: id,
      date: 1,
      chat: { id: chatId, type: "supergroup", title: "Test group" },
      from: { id: 11, first_name: "Player", is_bot: false },
      ...data,
    },
  });
};
`;

const check = (scenario: string) => {
  const result = Bun.spawnSync(
    [process.execPath, "-e", setup + scenario + "\nkv.close();"],
    {
      cwd: import.meta.dir + "/..",
      env: {
        ...process.env,
        BOT_TOKEN: "123:test",
        DENOKV_HOST: "",
        CURRENT_KEY: "chat-migration-test",
        IS_PRODUCTION: "false",
      },
    },
  );
  expect(result.stdout.toString() + result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
};

describe("chat migration", () => {
  it("keeps the existing namespace and handles either service message repeatedly", () => {
    check(`
const oldId = -101;
const newId = -100101;
const player = { displayName: "Player", coins: 460, lastSpinDayUtc: null };
const bet = { user: 11, horseId: 2, amount: 20 };
await kv.set(getUserKey(oldId, 11), player);
await kv.set([...getHorseKey(oldId, "bet"), "existing"], bet);
await kv.set(getCodeKey("existing"), { active: true, chatId: oldId });
const before = await getGameChatScope(newId);
await message(newId, { migrate_from_chat_id: oldId });
const scope = await getGameChatScope(newId);
assert.equal(scope.chatId, oldId);
assert.equal(await getCurrentTelegramChatId(oldId), newId);
assert.deepEqual((await kv.get(getUserKey(scope.chatId, 11))).value, player);
assert.deepEqual((await kv.get([...getHorseKey(scope.chatId, "bet"), "existing"])).value, bet);
assert.equal((await kv.get(getUserKey(newId, 11))).value, null);
assert.equal((await kv.atomic().check(...before.checks).set(["stale"], true).commit()).ok, false);
await message(oldId, { migrate_to_chat_id: newId });
await message(newId, { migrate_from_chat_id: oldId });
assert.deepEqual((await getGameChatScope(newId)).checks, scope.checks);
`);
  });

  it("records the old group's service message before the new group's message", () => {
    check(`
await message(-102, { migrate_to_chat_id: -100102 });
assert.equal((await getGameChatScope(-100102)).chatId, -102);
await message(-100102, { migrate_from_chat_id: -102 });
assert.equal((await getGameChatScope(-102)).chatId, -102);
assert.equal(await getCurrentTelegramChatId(-102), -100102);
assert.equal((await getGameChatScope(11)).chatId, 11);
`);
  });

  it("preserves both groups when the new ID already has separate state", () => {
    check(`
const oldId = -103;
const newId = -100103;
await kv.set(getUserKey(oldId, 11), { coins: 460 });
await kv.set(getUserKey(newId, 11), { coins: 100 });
await assert.rejects(() => message(newId, { migrate_from_chat_id: oldId }), /separate state/);
assert.equal((await getGameChatScope(oldId)).chatId, oldId);
assert.equal((await getGameChatScope(newId)).chatId, newId);
assert.equal((await kv.get(getUserKey(oldId, 11))).value.coins, 460);
assert.equal((await kv.get(getUserKey(newId, 11))).value.coins, 100);
assert.equal(await getCurrentTelegramChatId(oldId), oldId);
`);
  });

  it("detects existing horse stakes and active redeem codes under the new ID", () => {
    check(`
await kv.set([...getHorseKey(-100104, "bet"), "existing"], { user: 11, horseId: 1, amount: 10 });
await assert.rejects(() => message(-104, { migrate_to_chat_id: -100104 }), /separate state/);
await kv.set(getCodeKey("new-code"), { active: true, chatId: -100105 });
await assert.rejects(() => message(-105, { migrate_to_chat_id: -100105 }), /separate state/);
assert.equal((await getGameChatScope(-100104)).chatId, -100104);
assert.equal((await getGameChatScope(-100105)).chatId, -100105);
`);
  });

  it("detects exact chat metadata keys even when notifications are disabled", () => {
    check(`
const fixtures = [
  [-108, -100108, getChatDataKey, { name: "Separate group" }],
  [-109, -100109, getChatSettingsKey, {}],
  [-110, -100110, getChatNotificationKey, false],
];
for (const [oldId, newId, key, value] of fixtures) {
  await kv.set(key(newId), value);
  await assert.rejects(() => message(oldId, { migrate_to_chat_id: newId }), /separate state/);
  assert.equal((await getGameChatScope(newId)).chatId, newId);
  assert.deepEqual((await kv.get(key(newId))).value, value);
}
`);
  });

  it("holds the next message and invalidates writes read before the migration fence", () => {
    check(`
const oldId = -106;
const newId = -100106;
const before = await getGameChatScope(newId);
let release;
let entered;
const gate = new Promise((resolve) => { release = resolve; });
const sawFence = new Promise((resolve) => { entered = resolve; });
const originalList = kv.list.bind(kv);
let paused = false;
kv.list = function(selector, options) {
  const source = originalList(selector, options);
  return {
    async *[Symbol.asyncIterator]() {
      if (!paused) {
        paused = true;
        entered();
        await gate;
      }
      yield* source;
    },
  };
};
let handled = false;
bot.on("message:text", async (ctx) => {
  handled = true;
  const scope = await getGameChatScope(ctx.chat.id);
  assert.equal(scope.chatId, oldId);
});
const migration = message(newId, { migrate_from_chat_id: oldId });
await sawFence;
const following = message(newId, { text: "/balance" });
await Promise.resolve();
assert.equal(handled, false);
assert.equal((await kv.atomic().check(...before.checks).set(["stale"], true).commit()).ok, false);
release();
await Promise.all([migration, following]);
kv.list = originalList;
assert.equal(handled, true);
`);
  });

  it("recovers a persisted fence and keeps the newest delivery address", () => {
    check(`
const oldId = -107;
const newId = -100107;
await kv.set([CURRENT_KEY + "-chat-routing", "canonical", String(newId)], -oldId);
await message(newId, { migrate_from_chat_id: oldId });
assert.equal((await getGameChatScope(newId)).chatId, oldId);
await message(newId, { migrate_to_chat_id: -100108 });
assert.equal((await getGameChatScope(-100108)).chatId, oldId);
assert.equal(await getCurrentTelegramChatId(oldId), -100108);
await message(oldId, { migrate_to_chat_id: newId });
assert.equal(await getCurrentTelegramChatId(oldId), -100108);
`);
  });
});
