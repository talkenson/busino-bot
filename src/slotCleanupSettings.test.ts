import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const setup = `
import assert from "node:assert/strict";
import { Bot } from "grammy";
import { kv } from "./src/kv.ts";
import { getChatSettingsKey } from "./src/keys.ts";
import registerMigration from "./src/chatMigration.ts";
import registerChat from "./src/intents/chat.ts";
import registerDice from "./src/intents/dice.ts";
const bot = new Bot("123:test", {
  botInfo: { id: 123, is_bot: true, first_name: "Test", username: "test_bot" },
  client: { fetch: async () => { throw new Error("Unexpected network access"); } },
});
const replies = [];
const deleted = [];
let adminChecks = 0;
bot.api.config.use(async (_previous, method, payload) => {
  if (method === "getChatAdministrators") {
    adminChecks++;
    return { ok: true, result: [
      { status: "creator", user: { id: 11, is_bot: false, first_name: "Owner" } },
      { status: "administrator", user: { id: 22, is_bot: false, first_name: "Admin" } },
    ] };
  }
  if (method === "sendMessage") {
    replies.push(payload.text);
    return { ok: true, result: { message_id: replies.length, chat: { id: payload.chat_id }, text: payload.text } };
  }
  if (method === "deleteMessage") {
    deleted.push(payload.message_id);
    return { ok: true, result: true };
  }
  throw new Error("Unexpected API method " + method);
});
registerMigration(bot);
registerChat(bot);
registerDice(bot);
let sequence = 0;
const command = async (chatId, text, fromId = 22, extra = {}, updateId = ++sequence) => {
  await bot.handleUpdate({ update_id: updateId, message: {
    message_id: updateId, date: 1,
    chat: { id: chatId, type: chatId > 0 ? "private" : "supergroup", title: "Test group" },
    from: { id: fromId, is_bot: false, first_name: "Player" }, text,
    entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }],
    ...extra,
  } });
};
`;

const runScenario = (scenario: string, database = "") => {
  const result = Bun.spawnSync(
    [process.execPath, "--no-env-file", "-e", setup + scenario + "\nkv.close();"],
    {
      cwd: join(import.meta.dir, ".."),
      env: {
        ...process.env,
        BOT_TOKEN: "123:test",
        DENOKV_HOST: database,
        CURRENT_KEY: "slot-cleanup-settings-test",
        IS_PRODUCTION: "false",
        FREECODE_PROB: "0",
        SLOT_WINDOW_LIMIT: "6",
        SLOT_WEEK_LIMIT: "32",
        SLOT_SPIN_PRICE: "9",
      },
    },
  );
  expect(result.stdout.toString() + result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
};

describe("slot cleanup settings", () => {
  it("keeps all four triples and cleans up a mixed result instead", () => {
    runScenario(`
await command(-101, "/slotcleanup on");
for (const value of [1, 22, 43, 64, 2, 43, 64]) {
  await command(-101, "", 33, { text: undefined, entities: undefined, dice: { emoji: "🎰", value } });
}
await Bun.sleep(25);
assert.deepEqual(deleted, [6]);
assert.equal(replies.filter(text => text.includes("777!")).length, 1);
assert.ok(replies.at(-2).includes("Следующая крутка <tg-time"));
assert.ok(replies.at(-1).includes("Следующая крутка <tg-time"));
`);
  });

  it("defaults to disabled and requires a named group administrator for changes", () => {
    runScenario(`
await command(-101, "/slotcleanup", 33);
assert.match(replies.at(-1), /отключена/);
assert.equal(adminChecks, 0);
assert.equal((await kv.get(getChatSettingsKey(-101))).value, null);
await command(-101, "/slotcleanup on", 33);
assert.match(replies.at(-1), /администратору/);
await command(-101, "/slotcleanup on", 22, { sender_chat: { id: -101, type: "supergroup" } });
assert.match(replies.at(-1), /от своего имени/);
await command(22, "/slotcleanup on");
assert.match(replies.at(-1), /доступна в группе/);
await command(-101, "/slotcleanup on extra");
assert.match(replies.at(-1), /slotcleanup off/);
assert.equal((await kv.get(getChatSettingsKey(-101))).value, null);
await command(-101, "/slotcleanup on");
assert.equal((await kv.get(getChatSettingsKey(-101))).value.slotCleanup, true);
assert.match(replies.at(-1), /Удаление сообщений/);
`);
  });

  it("preserves existing settings, follows chat migration and ignores repeated updates", () => {
    runScenario(`
await kv.set(getChatSettingsKey(-201), { existing: { keep: true } });
await command(-201, "/slotcleanup on", 11, {}, 100);
assert.deepEqual((await kv.get(getChatSettingsKey(-201))).value, { existing: { keep: true }, slotCleanup: true });
await command(-100201, "", 11, {
  migrate_from_chat_id: -201, text: undefined, entities: undefined,
}, 101);
await command(-100201, "/slotcleanup", 33, {}, 102);
assert.match(replies.at(-1), /включена/);
await command(-100201, "/slotcleanup off", 22, {}, 103);
assert.deepEqual((await kv.get(getChatSettingsKey(-201))).value, { existing: { keep: true }, slotCleanup: false });
assert.equal((await kv.get(getChatSettingsKey(-100201))).value, null);
const beforeDuplicate = replies.length;
await command(-201, "/slotcleanup on", 11, {}, 100);
assert.equal(replies.length, beforeDuplicate);
assert.equal((await kv.get(getChatSettingsKey(-201))).value.slotCleanup, false);
`);
  });

  it("retains the setting after reopening SQLite", () => {
    const directory = mkdtempSync(join(tmpdir(), "busino-slot-cleanup-settings-"));
    const database = join(directory, "season.sqlite");
    try {
      runScenario('await command(-301, "/slotcleanup on");', database);
      runScenario(`
await command(-301, "/slotcleanup", 33);
assert.match(replies.at(-1), /включена/);
assert.equal((await kv.get(getChatSettingsKey(-301))).value.slotCleanup, true);
`, database);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
