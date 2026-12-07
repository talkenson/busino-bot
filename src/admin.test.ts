import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const setup = `
import assert from "node:assert/strict";
import { Bot } from "grammy";
import registerAdmin from "./src/intents/admin.ts";
import registerMigration from "./src/chatMigration.ts";
import registerRunnables from "./src/intents/runnables.ts";
import { getFreespinCode } from "./src/helpers.ts";
import { getRedeemChance, getSlotPrice, getSlotQuotaPolicy } from "./src/slotSettings.ts";
import { listSlotResetGifts } from "./src/slotResetBank.ts";
import { getSlotResetMassGiftStatus, runPendingSlotResetMassGifts } from "./src/slotResetMassGift.ts";
import { CURRENT_KEY } from "./constants.ts";
import { getUserKey } from "./src/kvKeyParts.ts";
import { getChatSettingsKey } from "./src/keys.ts";
import { kv } from "./src/kv.ts";
const sent = [];
const edited = [];
const answered = [];
const passed = [];
const bot = new Bot("123:test", {
  botInfo: { id: 123, is_bot: true, first_name: "Test", username: "test_bot" },
  client: { fetch: async () => { throw new Error("Unexpected network request"); } },
});
bot.api.config.use(async (_next, method, payload) => {
  if (method === "sendMessage") {
    sent.push(payload);
    return { ok: true, result: { message_id: sent.length, date: 1, chat: { id: payload.chat_id }, text: payload.text } };
  }
  if (method === "editMessageText") {
    edited.push(payload);
    return { ok: true, result: true };
  }
  if (method === "answerCallbackQuery") {
    answered.push(payload);
    return { ok: true, result: true };
  }
  throw new Error("Unexpected API method " + method);
});
registerMigration(bot);
registerAdmin(bot);
bot.command("admin", async (ctx, next) => { passed.push(ctx.match); await next(); });
registerRunnables(bot);
let sequence = 0;
const chat = (id) => ({ id, type: id > 0 ? "private" : "supergroup", title: "Group" });
const person = (id) => ({ id, is_bot: false, first_name: "Admin" });
const command = async (id, text = "/admin", fromId = 11, extra = {}) => {
  const updateId = ++sequence;
  await bot.handleUpdate({ update_id: updateId, message: {
    message_id: updateId, date: 1, chat: chat(id), from: person(fromId), text,
    entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }],
    ...extra,
  } });
  return updateId;
};
const callback = async (chatId, action, fromId = 11, ownerId = 11, updateId = ++sequence) => {
  await bot.handleUpdate({ update_id: updateId, callback_query: {
    id: String(updateId), from: person(fromId), chat_instance: "fixture",
    data: "admin:" + ownerId + ":" + action,
    message: { message_id: 1, date: 1, chat: chat(chatId), from: { id: 123, is_bot: true, first_name: "Bot" } },
  } });
  return updateId;
};
const confirmReset = async (data, chatId = -101, fromId = 11) => {
  const updateId = ++sequence;
  await bot.handleUpdate({ update_id: updateId, callback_query: {
    id: String(updateId), from: person(fromId), chat_instance: "fixture", data,
    message: { message_id: 1, date: 1, chat: chat(chatId), from: { id: 123, is_bot: true, first_name: "Bot" } },
  } });
};
`;

const runScenario = (scenario: string, database = "") => {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", setup + scenario + "\nkv.close();"], {
    cwd: join(import.meta.dir, ".."),
    env: {
      ...process.env,
      BOT_TOKEN: "123:test",
      DENOKV_HOST: database,
      CURRENT_KEY: "admin-panel-test",
      ADMINS: "11,22",
      BOT_OWNER_ID: "11",
      FREECODE_PROB: "0.08",
      SLOT_SPIN_PRICE: "9",
      SLOT_WINDOW_LIMIT: "6",
      SLOT_WEEK_LIMIT: "32",
    },
  });
  expect(result.stdout.toString() + result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
};

describe("admin panel", () => {
  it("shows the same command guide in the panel, /admin help and /run", () => {
    runScenario(`
await command(-101, "/admin");
assert.ok(sent.at(-1).reply_markup.inline_keyboard.flat().some(button => button.text === "Все команды"));
await callback(-101, "commands");
const guide = edited.at(-1).text;
assert.ok(guide.length <= 4096);
for (const command of [
  "/admin resetall", "/admin resetweek", "/admin resetlimits", "/admin getUser",
  "/admin analytics", "/admin pay", "/admin userinfo", "/admin limits reset",
  "/admin price reset", "/admin redeemchance", "/admin giftreset all",
  "/codegen", "/regchat", "/slotcleanup off", "/notification deny",
  "/horse time reset", "/horserun", "/rename", "/renames", "/blitz_queue", "/blitz_run",
]) assert.ok(guide.includes(command), command);
await command(-101, "/admin help");
assert.equal(sent.at(-1).text, guide);
await command(-101, "/run");
assert.equal(sent.at(-1).text, guide);
await command(-101, "/run", 22);
assert.doesNotMatch(sent.at(-1).text, /price|redeemchance|giftreset/);
await command(-101, "/admin help", 22);
assert.doesNotMatch(sent.at(-1).text, /price|redeemchance|giftreset/);
`);
  });

  it("opens from private chats and groups, rejects anonymous senders and preserves text aliases", () => {
    runScenario(`
await command(11);
assert.match(sent.at(-1).text, /Крутка — 9/);
assert.ok(sent.at(-1).reply_markup.inline_keyboard.flat().every(button => button.callback_data.startsWith("admin:11:")));
assert.ok(sent.at(-1).reply_markup.inline_keyboard.flat().every(button => !button.callback_data.endsWith(":group")));
await command(-101, "/admin", 11, { is_topic_message: true, message_thread_id: 77 });
assert.equal(sent.at(-1).message_thread_id, 77);
assert.ok(sent.at(-1).reply_markup.inline_keyboard.flat().some(button => button.callback_data.endsWith(":group")));
await command(-101, "/admin", 33);
assert.match(sent.at(-1).text, /доступна администратору/);
assert.equal(sent.at(-1).reply_markup, undefined);
await command(-101, "/admin", 11, { sender_chat: chat(-101) });
assert.match(sent.at(-1).text, /от своего имени/);
await command(-101, "/admin price 10");
assert.deepEqual(passed, ["price 10"]);
`);
  });

  it("authorizes every callback and applies a price-changing update only once", () => {
    runScenario(`
await callback(-101, "price-8", 33);
assert.equal((await getSlotPrice()).price, 9);
await callback(-101, "price-8", 22);
assert.equal((await getSlotPrice()).price, 9);
assert.equal(edited.length, 0);
const firstUpdate = await callback(-101, "price-8");
assert.equal((await getSlotPrice()).price, 8);
assert.match(edited.at(-1).text, /Цена крутки — 8/);
await callback(22, "price-11", 22, 22);
assert.equal((await getSlotPrice()).price, 8);
assert.match(answered.at(-1).text, /владельцу бота/);
await callback(11, "price-11");
assert.equal((await getSlotPrice()).price, 11);
await callback(-101, "price-8", 11, 11, firstUpdate);
assert.equal((await getSlotPrice()).price, 11);
assert.match(answered.at(-1).text, /уже сохранено/);
`);
  });

  it("allows only the owner to configure redeem chance and price via commands", () => {
    runScenario(`
assert.equal(await getRedeemChance(), 0.08);
await command(-101, "/admin redeemchance 100", 22);
await command(-101, "/admin redeemchance 100", 33);
await command(-101, "/admin price 12", 22);
await command(-101, "/run price 12", 22);
assert.equal(await getRedeemChance(), 0.08);
assert.equal((await getSlotPrice()).price, 9);
await callback(-101, "redeemchance", 22, 22);
assert.match(answered.at(-1).text, /владельцу бота/);
await callback(-101, "redeemchance");
assert.match(edited.at(-1).text, /8\\s*%/);
await command(-101, "/admin redeemchance 101");
assert.equal(await getRedeemChance(), 0.08);
await command(-101, "/admin redeemchance 7,5");
assert.equal(await getRedeemChance(), 0.075);
Math.random = () => 0.076;
assert.equal(await getFreespinCode(11, -101), undefined);
await command(-101, "/admin redeemchance 8");
assert.ok(await getFreespinCode(11, -101));
await command(-101, "/admin redeemchance 0");
assert.equal(await getRedeemChance(), 0);
await command(-101, "/run price 12");
assert.equal((await getSlotPrice()).price, 12);
`);
  });

  it("keeps group cleanup scoped through migration and rejects a private-chat cleanup callback", () => {
    runScenario(`
await kv.set(getChatSettingsKey(-201), { existing: { keep: true } });
await callback(-201, "cleanup-on");
assert.deepEqual((await kv.get(getChatSettingsKey(-201))).value, { existing: { keep: true }, slotCleanup: true });
const migrationId = ++sequence;
await bot.handleUpdate({ update_id: migrationId, message: {
  message_id: migrationId, date: 1, chat: chat(-201), from: person(11), migrate_to_chat_id: -100201,
} });
await callback(-100201, "cleanup-off");
assert.deepEqual((await kv.get(getChatSettingsKey(-201))).value, { existing: { keep: true }, slotCleanup: false });
assert.equal((await kv.get(getChatSettingsKey(-100201))).value, null);
await callback(11, "cleanup-on");
assert.equal((await kv.get(getChatSettingsKey(11))).value, null);
assert.match(answered.at(-1).text, /доступна в группе/);
await callback(-100201, "commands");
assert.ok(edited.at(-1).text.includes("/blitz_run — разослать следующий вопрос из лички"));
assert.doesNotMatch(edited.at(-1).text, /Правильный ответ/);
`);
  });

  it("grants a two-week gift by ID or reply and rejects unauthorized and anonymous targets", () => {
    runScenario(`
await command(-101, "/admin giftreset 44", 33);
assert.equal((await listSlotResetGifts(44)).length, 0);
await command(-101, "/admin giftreset 44", 22);
assert.match(sent.at(-1).text, /только владелец/);
assert.equal((await listSlotResetGifts(44)).length, 0);
await command(-101, "/admin giftreset 44", 11, { sender_chat: chat(-101) });
assert.equal((await listSlotResetGifts(44)).length, 0);
await command(-101, "/admin giftreset 44 extra");
assert.equal((await listSlotResetGifts(44)).length, 0);
const before = Date.now();
const issued = await command(-101, "/admin giftreset 44");
const gifts = await listSlotResetGifts(44);
assert.equal(gifts.length, 1);
assert.ok(gifts[0].expiresAt >= before + 14 * 24 * 60 * 60 * 1000);
assert.ok(gifts[0].expiresAt <= Date.now() + 14 * 24 * 60 * 60 * 1000);
assert.match(sent.at(-1).text, /14 дней/);
sequence = issued - 1;
await command(-101, "/admin giftreset 44");
assert.equal((await listSlotResetGifts(44)).length, 1);
await command(-101, "/admin giftreset", 11, { reply_to_message: {
  message_id: 900, date: 1, chat: chat(-101), from: person(55), text: "Hi",
} });
assert.equal((await listSlotResetGifts(55)).length, 1);
await command(-101, "/admin giftreset", 11, { reply_to_message: {
  message_id: 901, date: 1, chat: chat(-101), from: person(66), sender_chat: chat(-101), text: "Anonymous",
} });
assert.equal((await listSlotResetGifts(66)).length, 0);
assert.deepEqual(passed, []);
`);
  });

  it("requires owner confirmation and applies a full reset only once across callback updates", () => {
    runScenario(`
const initialVersion = (await getSlotQuotaPolicy()).policy.allResetVersion;
await command(-101, "/admin resetall", 33);
assert.equal((await getSlotQuotaPolicy()).policy.allResetVersion, initialVersion);
await command(-101, "/admin resetall");
const data = sent.at(-1).reply_markup.inline_keyboard[0][0].callback_data;
assert.match(data, /^admin-reset:11:/);
assert.equal((await getSlotQuotaPolicy()).policy.allResetVersion, initialVersion);
await confirmReset(data, -101, 22);
await confirmReset(data, -102, 11);
assert.equal((await getSlotQuotaPolicy()).policy.allResetVersion, initialVersion);
await confirmReset(data);
const firstVersion = (await getSlotQuotaPolicy()).policy.allResetVersion;
assert.notEqual(firstVersion, initialVersion);
await confirmReset(data);
assert.equal((await getSlotQuotaPolicy()).policy.allResetVersion, firstVersion);
assert.match(answered.at(-1).text, /уже применён/);
await callback(-101, "resetall");
const nextData = edited.at(-1).reply_markup.inline_keyboard[0][0].callback_data;
assert.notEqual(nextData, data);
assert.equal((await getSlotQuotaPolicy()).policy.allResetVersion, firstVersion);
await confirmReset(nextData);
assert.notEqual((await getSlotQuotaPolicy()).policy.allResetVersion, firstVersion);
`);
  });

  it("keeps a pending full-reset confirmation across reopening SQLite", () => {
    const directory = mkdtempSync(join(tmpdir(), "busino-admin-reset-"));
    const database = join(directory, "season.sqlite");
    try {
      runScenario(`
await command(-101, "/admin resetall");
assert.equal(sent.at(-1).reply_markup.inline_keyboard[0][0].callback_data, "admin-reset:11:1");
assert.equal((await getSlotQuotaPolicy()).policy.allResetVersion, null);
`, database);
      runScenario(`
sequence = 10;
await confirmReset("admin-reset:11:1");
const version = (await getSlotQuotaPolicy()).policy.allResetVersion;
assert.ok(version);
await confirmReset("admin-reset:11:1");
assert.equal((await getSlotQuotaPolicy()).policy.allResetVersion, version);
`, database);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("only lets the configured owner prepare gifts for every player", () => {
    runScenario(`
await callback(-101, "limits", 22, 22);
assert.doesNotMatch(edited.at(-1).text, /giftreset/);
assert.ok(edited.at(-1).reply_markup.inline_keyboard.flat().every(button => !/gift/.test(button.callback_data)));
await command(-101, "/admin giftreset all", 22);
assert.match(sent.at(-1).text, /только владелец/);
await command(-101, "/admin giftreset status", 22);
assert.match(sent.at(-1).text, /только владелец/);
await callback(-101, "giftall", 22, 22);
assert.match(answered.at(-1).text, /только владелец/);
assert.equal(await getSlotResetMassGiftStatus(123, 11), null);
await command(-101, "/admin giftreset status");
assert.match(sent.at(-1).text, /пока не было/);
await command(-101, "/admin giftreset all");
assert.match(sent.at(-1).text, /уже крутил в игровых группах/);
assert.match(sent.at(-1).text, /один подарок на 14 дней/);
const data = sent.at(-1).reply_markup.inline_keyboard[0][0].callback_data;
assert.match(data, /^admin-gift:11:/);
await confirmReset(data, -101, 22);
await confirmReset(data, -102, 11);
assert.equal(await getSlotResetMassGiftStatus(123, 11), null);
// The immediate-reset confirmation cannot be reused as a bank-gift confirmation.
await command(-101, "/admin resetall");
const resetData = sent.at(-1).reply_markup.inline_keyboard[0][0].callback_data;
await confirmReset(resetData.replace("admin-reset:", "admin-gift:"));
assert.equal(await getSlotResetMassGiftStatus(123, 11), null);
`);
  });

  it("confirms one mass gift job and keeps player quotas intact across repeated callbacks", () => {
    runScenario(`
const now = Date.now();
const user = {
  displayName: "Player", coins: 74, lastSpinDayUtc: now - 1,
  slotQuota: { windowStartedAt: now - 1, windowUsed: 6, weekStartedAt: now - 1, weekUsed: 32, bonusExpiresAt: [] },
};
await kv.set(getUserKey(-101, 44), user);
await kv.set(getUserKey(-102, 44), user);
await kv.set(getUserKey(-101, 55), user);
await kv.set(getUserKey(-101, 66), { ...user, lastSpinDayUtc: null });
await kv.set(getUserKey(77, 77), user);
const version = (await getSlotQuotaPolicy()).policy.allResetVersion;
await command(-101, "/admin giftreset all");
const data = sent.at(-1).reply_markup.inline_keyboard[0][0].callback_data;
await confirmReset(data);
assert.match(answered.at(-1).text, /запущена/);
await runPendingSlotResetMassGifts();
assert.equal((await listSlotResetGifts(44)).length, 1);
assert.equal((await listSlotResetGifts(55)).length, 1);
assert.equal((await listSlotResetGifts(66)).length, 0);
assert.equal((await listSlotResetGifts(77)).length, 0);
assert.deepEqual((await kv.get(getUserKey(-101, 44))).value, user);
assert.equal((await getSlotQuotaPolicy()).policy.allResetVersion, version);
await confirmReset(data);
assert.match(answered.at(-1).text, /уже запущена/);
await runPendingSlotResetMassGifts();
assert.equal((await listSlotResetGifts(44)).length, 1);
await command(-101, "/admin giftreset status");
assert.match(sent.at(-1).text, /завершена/);
assert.match(sent.at(-1).text, /Подарков выдано — 2/);
assert.deepEqual(passed, []);
`);
  });

  it("keeps mass gift confirmation and its job across SQLite reopen", () => {
    const directory = mkdtempSync(join(tmpdir(), "busino-admin-mass-gift-"));
    const database = join(directory, "season.sqlite");
    try {
      runScenario(`
await kv.set(getUserKey(-101, 44), { displayName: "Player", coins: 100, lastSpinDayUtc: Date.now() });
await command(-101, "/admin giftreset all");
assert.equal(sent.at(-1).reply_markup.inline_keyboard[0][0].callback_data, "admin-gift:11:1");
assert.equal(await getSlotResetMassGiftStatus(123, 11), null);
`, database);
      runScenario(`
sequence = 10;
await confirmReset("admin-gift:11:1");
await runPendingSlotResetMassGifts();
assert.equal((await listSlotResetGifts(44)).length, 1);
`, database);
      runScenario(`
sequence = 20;
await confirmReset("admin-gift:11:1");
await runPendingSlotResetMassGifts();
assert.equal((await listSlotResetGifts(44)).length, 1);
assert.equal((await getSlotResetMassGiftStatus(123, 11)).status, "done");
`, database);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
