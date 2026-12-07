import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scenario = `
import assert from "node:assert/strict";
import { Bot } from "grammy";
import auction, { publishPendingHorseAuctions } from "./src/intents/horseAuction.ts";
import horses from "./src/intents/horses.ts";
import { getHorseAuction } from "./src/horseAuction.ts";
import { startHorseRace } from "./src/horseSettlement.ts";
import { getUserKey } from "./src/kvKeyParts.ts";
import { kv } from "./src/kv.ts";

const groupId = -96;
const otherGroup = -97;
const owner = 11;
const botId = 123;
let now = Date.parse("2026-12-05T13:15:00+07:00");
Date.now = () => now;
const calls = [];
const identity = (id) => ({ id, is_bot: id === botId, first_name: "Player " + id });
const chat = (id) => ({ id, type: id < 0 ? "supergroup" : "private", title: "Test" });
const bot = new Bot("123:test", {
  botInfo: { ...identity(botId), is_bot: true, username: "test_bot" },
  client: { fetch: async () => { throw new Error("Unexpected network request"); } },
});
bot.api.config.use(async (_next, method, payload) => {
  calls.push({ method, payload });
  if (method === "sendMessage") {
    return { ok: true, result: { message_id: calls.length, date: 1, chat: chat(payload.chat_id), text: payload.text } };
  }
  if (method === "editMessageText") return { ok: true, result: true };
  throw new Error("Unexpected API method " + method);
});
auction(bot);
horses(bot);
let sequence = 0;
const command = async (chatId, fromId, text) => bot.handleUpdate({
  update_id: ++sequence,
  message: { message_id: sequence, chat: chat(chatId), from: identity(fromId), date: Math.floor(now / 1000), text,
    entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }],
  },
});
const coins = async (chatId, userId) => (await kv.get(getUserKey(chatId, userId))).value?.coins;

await command(groupId, 22, "/auction start 2");
assert.equal(await getHorseAuction(groupId), null);
await command(groupId, owner, "/auction start 2");
const open = await getHorseAuction(groupId);
assert.equal(open.horseId, 1);
assert.equal(open.closesAt, now + 600000);
assert.equal(await getHorseAuction(otherGroup), null);
await publishPendingHorseAuctions(bot);
const post = calls.findLast(call => call.method === "sendMessage");
const postId = calls.indexOf(post) + 1;
assert.match(post.payload.text, /Имя для лошади №2/);

await command(groupId, 22, "/auction bid 35 Пельмень");
assert.equal(await coins(groupId, 22), 65);
await publishPendingHorseAuctions(bot);
const edit = calls.findLast(call => call.method === "editMessageText");
assert.equal(edit.payload.message_id, postId);
assert.match(edit.payload.text, /Пельмень/);
await command(groupId, 33, "/auction bid 40 Тепловоз");
assert.equal(await coins(groupId, 22), 100);
assert.equal(await coins(groupId, 33), 60);
await command(groupId, 33, "/auction bid 45 Тепловоз");
assert.equal(await coins(groupId, 33), 55);

now = open.closesAt;
await command(groupId, 22, "/auction bid 50 Опоздал");
assert.equal(await coins(groupId, 22), 100);
const race = await startHorseRace(groupId, botId, ++sequence);
assert.equal(race.horseNames[1], "Тепловоз");
assert.equal((await getHorseAuction(groupId)).status, "closed");
await publishPendingHorseAuctions(bot);
const final = calls.findLast(call => call.method === "editMessageText");
assert.equal(final.payload.message_id, postId);
assert.match(final.payload.text, /Тепловоз/);
assert.equal(await coins(groupId, 33), 55);

await command(groupId, 44, "/horse info");
assert.match(calls.at(-1).payload.text, /Тепловоз/);
await command(otherGroup, 44, "/horse info");
assert.doesNotMatch(calls.at(-1).payload.text, /Тепловоз/);
kv.close();
`;

test("auction posts one lot, refunds bids and names the horse for the next race", () => {
  const directory = mkdtempSync(join(tmpdir(), "busino-auction-integration-"));
  try {
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", scenario], {
      cwd: join(import.meta.dir, ".."),
      env: {
        ...process.env,
        BOT_TOKEN: "123:test",
        BOT_OWNER_ID: "11",
        ADMINS: "11",
        DENOKV_HOST: join(directory, "test.sqlite"),
        CURRENT_KEY: "horse-auction-integration",
      },
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 10_000);
