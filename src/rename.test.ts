import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const setup = `
import assert from "node:assert/strict";
import { Bot } from "grammy";
import { CURRENT_KEY } from "./constants.ts";
import runnables from "./src/intents/runnables.ts";
import { getCurrentDay, initUserState } from "./src/helpers.ts";
import { kv } from "./src/kv.ts";
import { getUserKey } from "./src/kvKeyParts.ts";

const start = Date.parse("2026-12-07T10:00:00+03:00");
const dayMs = 24 * 60 * 60 * 1000;
let now = start;
Date.now = () => now;
const sent = [];
let lastParseMode;
const bot = new Bot("123:test", {
  botInfo: { id: 123, is_bot: true, first_name: "Bot", username: "test_bot" },
  client: { fetch: async () => { throw new Error("Unexpected network request"); } },
});
bot.api.config.use(async (_next, method, payload) => {
  if (method !== "sendMessage") throw new Error("Unexpected API method " + method);
  sent.push(payload.text);
  lastParseMode = payload.parse_mode;
  return { ok: true, result: { message_id: sent.length, date: 1, chat: { id: payload.chat_id }, text: payload.text } };
});
runnables(bot);
let sequence = 0;
const command = async (group, player, text, updateId = ++sequence) => {
  await bot.handleUpdate({ update_id: updateId, message: {
    message_id: updateId, date: Math.floor(now / 1000),
    chat: { id: group, type: group > 0 ? "private" : "supergroup", title: "Test" },
    from: { id: player, is_bot: false, first_name: "Player" },
    text,
    entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }],
  } });
  return updateId;
};
const seed = async (group, player, coins, name = "Player") => {
  const day = getCurrentDay();
  await kv.set(getUserKey(group, player), { ...initUserState(name, day), coins, lastSpinDayUtc: day.toMillis() });
};
const balance = async (group, player) => (await kv.get(getUserKey(group, player))).value?.coins;
const purchases = async () => {
  const events = [];
  for await (const { value } of kv.list({ prefix: [CURRENT_KEY + "-events", "rename_purchase"] })) events.push(value);
  return events;
};
`;

const runScenario = (scenario: string, database = "") => {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", setup + scenario + "\nkv.close();"], {
    cwd: join(import.meta.dir, ".."),
    env: {
      ...process.env,
      BOT_TOKEN: "123:test",
      DENOKV_HOST: database,
      CURRENT_KEY: "rename-test",
      ADMINS: "11",
      BOT_OWNER_ID: "11",
    },
  });
  expect(result.stdout.toString() + result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
};

describe("paid rename", () => {
  it("charges a quoted price once across groups and persists a global 24-hour cooldown", () => {
    const directory = mkdtempSync(join(tmpdir(), "busino-rename-"));
    try {
      const database = join(directory, "test.sqlite");
      runScenario(`
await seed(-101, 22, 400);
await seed(-101, 33, 400);
await seed(-102, 22, 200);
await seed(-101, 44, 100);
await seed(44, 44, 400);
await command(-101, 22, "/rename");
assert.match(sent.at(-1), /150/);
assert.match(sent.at(-1), /После каждой покупки цена.*25 монет/);
await command(-101, 22, "/rename me Недоступное имя");
assert.match(sent.at(-1), /Сначала купи/);
await command(44, 44, "/rename buy 150");
assert.match(sent.at(-1), /в игровой группе/);
assert.equal(await balance(44, 44), 400);
await command(-101, 44, "/rename buy 150");
assert.match(sent.at(-1), /нужно 150/);
assert.equal(await balance(-101, 44), 100);
assert.deepEqual(await purchases(), []);
const payment = await command(-101, 22, "/rename buy 150");
await command(-101, 22, "/rename buy 150", payment);
await command(-102, 22, "/rename buy 175");
assert.match(sent.at(-1), /Право уже куплено/);
assert.equal(await balance(-101, 22), 250);
assert.equal(await balance(-102, 22), 200);
assert.deepEqual(await purchases(), [{ userId: 22, chatId: -101, amount: 150, purchasedAt: start }]);
await command(-101, 33, "/rename buy 150");
assert.ok(sent.at(-1).includes("/rename buy 175"));
assert.equal(await balance(-101, 33), 400);
await command(-101, 11, "/rename Player Legacy");
await command(-101, 22, "/rename me " + "X".repeat(33));
assert.match(sent.at(-1), /до 32 символов/);
await command(-101, 22, "/rename me Капитан Игры");
assert.match(sent.at(-1), /Капитан Игры/);
await command(-101, 22, "/top");
assert.equal(sent.at(-1).match(/Капитан Игры/g)?.length, 1);
assert.match(sent.at(-1), /Legacy/);
await command(-102, 22, "/top");
assert.match(sent.at(-1), /Капитан Игры/);
await command(22, 22, "/topall");
assert.equal(sent.at(-1).match(/Капитан Игры/g)?.length, 1);
await command(-101, 11, "/rename Player *");
await command(-101, 22, "/top");
assert.match(sent.at(-1), /Player/);
assert.doesNotMatch(sent.at(-1), /Legacy/);
      `, database);
      runScenario(`
sequence = 100;
now = start + dayMs - 1;
await command(-102, 22, "/rename me Раньше срока");
assert.match(sent.at(-1), /Следующая смена/);
assert.ok(sent.at(-1).includes('<tg-time unix="' + ((start + dayMs) / 1000) + '" format="r">'));
assert.ok(sent.at(-1).includes('<tg-time unix="' + ((start + dayMs) / 1000) + '" format="t">'));
assert.equal(lastParseMode, "HTML");
now = start + dayMs;
await command(22, 22, "/rename me Новое Имя");
assert.match(sent.at(-1), /Новое Имя/);
await command(-102, 22, "/topall");
assert.match(sent.at(-1), /Новое Имя/);
assert.equal(await balance(-101, 22), 250);
assert.deepEqual(await purchases(), [{ userId: 22, chatId: -101, amount: 150, purchasedAt: start }]);
await command(-101, 33, "/rename");
assert.match(sent.at(-1), /175/);
      `, database);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps the first confirmed price when players buy concurrently", () => {
    runScenario(`
await seed(-101, 22, 400);
await seed(-102, 33, 400);
await Promise.all([
  command(-101, 22, "/rename buy 150"),
  command(-102, 33, "/rename buy 150"),
]);
const firstBalance = await balance(-101, 22);
const secondBalance = await balance(-102, 33);
assert.deepEqual([firstBalance, secondBalance].sort((a, b) => a - b), [250, 400]);
assert.equal(sent.filter(text => text.includes("Право куплено за 150")).length, 1);
assert.equal(sent.filter(text => text.includes("/rename buy 175")).length, 1);
const group = firstBalance === 400 ? -101 : -102;
const player = firstBalance === 400 ? 22 : 33;
await command(group, player, "/rename buy 175");
assert.equal(await balance(group, player), 225);
assert.deepEqual((await purchases()).map(event => event.amount), [150, 175]);
await command(group, 44, "/rename");
assert.match(sent.at(-1), /200/);
    `);
  });
});
