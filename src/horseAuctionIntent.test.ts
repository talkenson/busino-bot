import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const setup = `
import assert from "node:assert/strict";
import { Bot, GrammyError } from "grammy";
import registerAuction, { publishPendingHorseAuctions } from "./src/intents/horseAuction.ts";
import registerMigration from "./src/chatMigration.ts";
import { getHorseAuction, listPendingHorseAuctions } from "./src/horseAuction.ts";
import { getHorseNicknameKey } from "./src/horseNames.ts";
import { getUserKey } from "./src/kvKeyParts.ts";
import { kv } from "./src/kv.ts";

let now = Date.parse("2026-12-05T12:00:00+07:00");
Date.now = () => now;
const sent = [];
const edited = [];
let failure = "";
let pauseEdit;
let sequence = 0;
const bot = new Bot("123:test", {
  botInfo: { id: 123, is_bot: true, username: "test_bot", first_name: "Bot" },
  client: { fetch: async () => { throw new Error("Unexpected network request"); } },
});
bot.api.config.use(async (_next, method, payload) => {
  if (method === "sendMessage") {
    sent.push(payload);
    return { ok: true, result: { message_id: sent.length, date: 1, chat: { id: payload.chat_id }, text: payload.text } };
  }
  if (method === "editMessageText") {
    if (pauseEdit) await pauseEdit;
    if (failure) {
      const description = failure;
      failure = "";
      throw new GrammyError("fixture", { ok: false, error_code: 400, description }, method, payload);
    }
    edited.push(payload);
    return { ok: true, result: true };
  }
  throw new Error("Unexpected API method " + method);
});
registerMigration(bot);
registerAuction(bot);
const chat = (id) => ({ id, type: id < 0 ? "supergroup" : "private", title: "Test" });
const user = (id) => ({ id, is_bot: false, first_name: id === 11 ? "Buzya" : "<Player &>" });
const command = async (chatId, fromId, text, extra = {}, updateId = ++sequence) => {
  await bot.handleUpdate({ update_id: updateId, message: {
    message_id: updateId, date: Math.floor(now / 1000), chat: chat(chatId), from: user(fromId), text,
    entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }],
    ...extra,
  } });
  return updateId;
};
`;

const run = (scenario: string, database = "") => {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", setup + scenario + "\nkv.close();"], {
    cwd: join(import.meta.dir, ".."),
    env: {
      ...process.env,
      BOT_TOKEN: "123:test",
      BOT_OWNER_ID: "11",
      ADMINS: "11,22",
      DENOKV_HOST: database,
      CURRENT_KEY: "horse-auction-intent",
    },
  });
  expect(result.stdout.toString() + result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
};

describe("horse auction intent", () => {
  it("uses the owner and one edited card while preserving escrow on an API error", () => {
    run(`
await command(-101, 22, "/auction start 2");
assert.match(sent.at(-1).text, /владелец/);
assert.equal(await getHorseAuction(-101), null);
await command(11, 11, "/auction start 2");
assert.match(sent.at(-1).text, /игровой группе/);
await command(-101, 11, "/auction start 2", { sender_chat: chat(-101) });
assert.equal(await getHorseAuction(-101), null);
await command(-101, 11, "/auction start 2", { is_topic_message: true, message_thread_id: 77 });
await publishPendingHorseAuctions(bot);
const cardCount = sent.length;
assert.match(sent.at(-1).text, /лошади №2/);
assert.equal(sent.at(-1).message_thread_id, 77);
assert.match(sent.at(-1).text, /Торги до/);
let resumeEdit;
pauseEdit = new Promise(resolve => { resumeEdit = resolve; });
let deadline;
const updateId = await Promise.race([
  command(-101, 31, "/auction bid 35 Пельмень"),
  new Promise((_, reject) => {
    deadline = setTimeout(() => reject(new Error("Bid waited for Telegram")), 1000);
  }),
]);
clearTimeout(deadline);
assert.equal((await kv.get(getUserKey(-101,31))).value.coins, 65);
resumeEdit();
pauseEdit = undefined;
await publishPendingHorseAuctions(bot);
assert.equal(sent.length, cardCount);
assert.match(edited.at(-1).text, /&lt;Player &amp;&gt;/);
assert.match(edited.at(-1).text, /Пельмень/);
assert.equal((await kv.get(getUserKey(-101,31))).value.coins, 65);
await command(-101, 31, "/auction bid 35 Пельмень", {}, updateId);
assert.equal((await kv.get(getUserKey(-101,31))).value.coins, 65);

failure = "message to edit not found";
await command(-101, 32, "/auction bid 40 Тепловоз");
await publishPendingHorseAuctions(bot);
assert.equal(sent.length, cardCount + 1);
assert.match(sent.at(-1).text, /Тепловоз/);
assert.equal(sent.at(-1).message_thread_id, 77);
assert.equal((await kv.get(getUserKey(-101,31))).value.coins, 100);
assert.equal((await kv.get(getUserKey(-101,32))).value.coins, 60);
const failures = [];
console.error = (...args) => failures.push(args);
failure = "temporary fixture API failure";
const previousEdits = edited.length;
await command(-101, 33, "/auction bid 45 Экспресс");
await publishPendingHorseAuctions(bot);
assert.equal(failures.length, 1);
assert.equal(edited.length, previousEdits);
assert.equal((await kv.get(getUserKey(-101,32))).value.coins, 100);
assert.equal((await kv.get(getUserKey(-101,33))).value.coins, 55);
await publishPendingHorseAuctions(bot);
assert.match(edited.at(-1).text, /Экспресс/);
now += 600000;
await publishPendingHorseAuctions(bot);
assert.match(edited.at(-1).text, /Аукцион завершён/);
assert.equal((await kv.get(getHorseNicknameKey(-101,1))).value.name, "Экспресс");
assert.equal((await listPendingHorseAuctions()).length, 0);
const edits = edited.length;
await publishPendingHorseAuctions(bot);
assert.equal(edited.length, edits);
`);
  });

  it("recovers a pending final post from SQLite and sends it to the migrated group", () => {
    const directory = mkdtempSync(join(tmpdir(), "horse-auction-intent-"));
    try {
      const database = join(directory, "test.sqlite");
      run(`
await command(-201, 11, "/auction start 1");
await publishPendingHorseAuctions(bot);
await command(-201, 31, "/auction bid 25 Пельмень");
await publishPendingHorseAuctions(bot);
assert.equal((await listPendingHorseAuctions()).length, 1);
`, database);
      run(`
now += 600001;
await bot.handleUpdate({ update_id: 900, message: {
  message_id: 900, date: 1, chat: chat(-201), from: user(11), migrate_to_chat_id: -100201,
} });
await publishPendingHorseAuctions(bot);
assert.equal(sent.length, 1);
assert.equal(sent[0].chat_id, -100201);
assert.match(sent[0].text, /Аукцион завершён/);
assert.equal((await listPendingHorseAuctions()).length, 0);
assert.equal((await kv.get(getUserKey(-201,31))).value.coins, 75);
sequence = 1000;
await command(-202, 11, "/auction start 3");
await publishPendingHorseAuctions(bot);
now += 600001;
await publishPendingHorseAuctions(bot);
assert.match(edited.at(-1).text, /Ставок не было/);
assert.equal((await kv.get(getHorseNicknameKey(-202,2))).value, null);
`, database);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
