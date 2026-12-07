import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const setup = `
import assert from "node:assert/strict";
import { Bot } from "grammy";
import {
  startHorseAuction, placeHorseAuctionBid, closeHorseAuction,
  settleDueHorseAuction, getHorseAuction, listPendingHorseAuctions,
  acknowledgeClosedHorseAuction, normalizeHorseAuctionName,
  HORSE_AUCTION_DURATION_MS, HORSE_NICKNAME_DURATION_MS,
} from "./src/horseAuction.ts";
import { getHorseNicknameKey } from "./src/horseNames.ts";
import { getHorseKey, getUserKey } from "./src/kvKeyParts.ts";
import { initUserState } from "./src/helpers.ts";
import { settleInactivity } from "./src/bankTax.ts";
import { getDateFromMillis } from "./src/dayMath.ts";
import { kv } from "./src/kv.ts";
import registerMigration from "./src/chatMigration.ts";
let now = Date.parse("2026-12-05T13:00:00+07:00");
Date.now = () => now;
const receipt = (...parts) => ["fixture", ...parts];
const balance = async (group, user) => (await kv.get(getUserKey(group, user))).value;
const quota = { windowStartedAt: now, windowUsed: 2, weekStartedAt: now, weekUsed: 15, bonusExpiresAt: [now + 999999] };
const seed = async (group, user, coins = 100) => kv.set(getUserKey(group, user), {
  ...initUserState("Player", getDateFromMillis(now).startOf("day")), coins, slotQuota: quota,
});
`;

const runScenario = (scenario: string, database = "", phase?: string) => {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", setup + scenario, ...(phase ? [phase] : [])], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, BOT_TOKEN: "123:test", DENOKV_HOST: database, CURRENT_KEY: "horse-auction-test" },
  });
  expect(result.stdout.toString() + result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
};

describe("horse auction", () => {
  it("holds the leader's stake, refunds outbid players and consumes a final payment once", () => {
    runScenario(`
assert.equal(normalizeHorseAuctionName("  Пельмень  "), "Пельмень");
assert.equal(normalizeHorseAuctionName("два\\nимени"), undefined);
assert.equal(normalizeHorseAuctionName("a".repeat(25)), undefined);
assert.equal(normalizeHorseAuctionName("a\\u202eb"), undefined);
await assert.rejects(() => startHorseAuction(10, 0, receipt(1)), /группе/);
await assert.rejects(() => startHorseAuction(-101, 4, receipt(1)), /лошади/);
const started = await startHorseAuction(-101, 1, receipt(1), undefined, 77);
assert.equal(started.status, "started");
const auction = started.auction;
assert.equal(auction.threadId, 77);
assert.equal(auction.closesAt, now + HORSE_AUCTION_DURATION_MS);
assert.equal((await startHorseAuction(-101, 2, receipt(2))).status, "busy");
assert.equal((await startHorseAuction(-101, 1, receipt(1))).status, "duplicate");
assert.equal((await placeHorseAuctionBid(-101, 1, "First", 20, "Пельмень", receipt(3))).status, "accepted");
assert.equal((await balance(-101, 1)).coins, 80);
assert.equal((await balance(-101, 1)).lastSpinDayUtc, null);
assert.equal((await placeHorseAuctionBid(-101, 1, "First", 30, "Тепловоз", receipt(4))).status, "accepted");
assert.equal((await balance(-101, 1)).coins, 70);
assert.equal((await placeHorseAuctionBid(-101, 1, "First", 30, "Дубль", receipt(4))).status, "duplicate");
assert.equal((await placeHorseAuctionBid(-101, 2, "Second", 30, "Имя", receipt(5))).status, "low");
assert.equal((await placeHorseAuctionBid(-101, 2, "Second", 200, "Имя", receipt(6))).status, "funds");
assert.equal(await balance(-101, 2), null);
await seed(-101, 2);
assert.equal((await placeHorseAuctionBid(-101, 2, "Second", 35, "Крендель", receipt(7))).status, "accepted");
assert.equal((await balance(-101, 1)).coins, 100);
assert.equal((await balance(-101, 2)).coins, 65);
assert.deepEqual((await balance(-101, 2)).slotQuota, quota);
assert.equal((await getHorseAuction(-101)).leader.name, "Крендель");
assert.equal(await closeHorseAuction(-101, auction.id, auction.closesAt - 1), null);
now = auction.closesAt;
assert.equal((await placeHorseAuctionBid(-101, 1, "First", 40, "Поздно", receipt(8))).status, "closed");
const [closedA, closedB] = await Promise.all([
  closeHorseAuction(-101, auction.id), closeHorseAuction(-101, auction.id),
]);
assert.equal(closedA.status, "closed");
assert.deepEqual(closedA, closedB);
assert.deepEqual((await kv.get(getHorseNicknameKey(-101, 1))).value, {
  name: "Крендель", expiresAt: auction.closesAt + HORSE_NICKNAME_DURATION_MS,
});
assert.equal((await balance(-101, 2)).coins, 65);
assert.equal((await startHorseAuction(-101, 1, receipt(9))).status, "named");
const next = await startHorseAuction(-101, 2, receipt(10));
assert.equal(next.status, "started");
assert.equal((await listPendingHorseAuctions()).length, 2);
await acknowledgeClosedHorseAuction(-101, next.auction.id);
assert.equal((await listPendingHorseAuctions()).length, 2);
await acknowledgeClosedHorseAuction(-101, auction.id);
assert.equal((await listPendingHorseAuctions()).length, 1);
assert.equal((await getHorseAuction(-101)).id, next.auction.id);
now = next.auction.closesAt;
assert.equal((await settleDueHorseAuction(-101)).leader, null);
assert.equal((await balance(-101, 2)).coins, 65);
kv.close();
`);
  });

  it("keeps balances consistent across competing bids, failures and refund overflow", () => {
    runScenario(`
const started = await startHorseAuction(-201, 0, receipt(1));
await seed(-201, 1);
await seed(-201, 2);
const results = await Promise.all([
  placeHorseAuctionBid(-201, 1, "First", 20, "Первый", receipt(2)),
  placeHorseAuctionBid(-201, 2, "Second", 30, "Второй", receipt(3)),
]);
assert.equal((await getHorseAuction(-201)).leader.amount, 30);
assert.equal((await balance(-201, 1)).coins + (await balance(-201, 2)).coins, 170);
const originalAtomic = kv.atomic.bind(kv);
let interrupted = false;
kv.atomic = () => {
  const operation = originalAtomic();
  const commit = operation.commit.bind(operation);
  operation.commit = async () => {
    const result = await commit();
    if (!interrupted && result.ok) { interrupted = true; throw new Error("lost commit response"); }
    return result;
  };
  return operation;
};
await assert.rejects(() => placeHorseAuctionBid(-201, 1, "First", 35, "Третий", receipt(4)), /lost commit response/);
kv.atomic = originalAtomic;
assert.equal((await placeHorseAuctionBid(-201, 1, "First", 35, "Третий", receipt(4))).status, "duplicate");
assert.equal((await balance(-201, 1)).coins, 65);
assert.equal((await balance(-201, 2)).coins, 100);
assert.equal((await getHorseAuction(-201)).leader.amount, 35);
await kv.set(getUserKey(-201, 1), { ...await balance(-201, 1), coins: Number.MAX_SAFE_INTEGER });
assert.equal((await placeHorseAuctionBid(-201, 2, "Second", 40, "Четвёртый", receipt(5))).status, "invalid");
assert.equal((await balance(-201, 2)).coins, 100);
assert.equal((await getHorseAuction(-201)).leader.userId, 1);
assert.equal((await placeHorseAuctionBid(-201, 2, "Second", NaN, "Имя", receipt(6))).status, "invalid");
assert.equal((await placeHorseAuctionBid(-201, 2, "Second", 40, "a".repeat(25), receipt(7))).status, "invalid");
kv.close();
`);
  });

  it("does not redirect a retried bid into the next lot and enforces a deadline after reads", () => {
    runScenario(`
const started = await startHorseAuction(-301, 0, receipt(1));
await seed(-301, 1);
const originalAtomic = kv.atomic.bind(kv);
let switched = false;
kv.atomic = () => {
  const operation = originalAtomic();
  const commit = operation.commit.bind(operation);
  operation.commit = async () => {
    if (!switched) {
      switched = true;
      kv.atomic = originalAtomic;
      now = started.auction.closesAt;
      assert.equal((await startHorseAuction(-301, 1, receipt(10))).status, "started");
    }
    return commit();
  };
  return operation;
};
assert.equal((await placeHorseAuctionBid(-301, 1, "Player", 20, "Старый лот", receipt(2))).status, "closed");
assert.equal((await balance(-301, 1)).coins, 100);
assert.equal((await getHorseAuction(-301)).horseId, 1);
assert.equal((await getHorseAuction(-301)).leader, null);
const next = await getHorseAuction(-301);
await placeHorseAuctionBid(-301, 1, "Player", 10, "Первый", receipt(3));
const originalGet = kv.get.bind(kv);
kv.get = async (key, options) => {
  const result = await originalGet(key, options);
  if (key[0] === getUserKey(-301, 1)[0] && key[1] === "-301" && key[2] === "1") now = next.closesAt;
  return result;
};
assert.equal((await placeHorseAuctionBid(-301, 2, "Second", 20, "Поздний", receipt(4))).status, "closed");
kv.get = originalGet;
assert.equal((await balance(-301, 1)).coins, 90);
assert.equal(await balance(-301, 2), null);
kv.close();
`);
  });

  it("settles idle balances before a debit and refund and releases expired names", () => {
    runScenario(`
const today = getDateFromMillis(now).startOf("day");
const earlier = today.minus({ days: 3 }).toMillis();
const state = { ...initUserState("Idle", today), coins: 200,
  lastSpinDayUtc: earlier, lastTaxDayUtc: earlier, slotQuota: quota };
await kv.set(getUserKey(-501, 1), state);
await startHorseAuction(-501, 0, receipt(1));
const expected = settleInactivity(state, today).state;
assert.ok(expected.coins < 200);
assert.equal((await placeHorseAuctionBid(-501, 1, "Idle", 20, "Морковка", receipt(2))).status, "accepted");
assert.deepEqual(await balance(-501, 1), { ...expected, coins: expected.coins - 20 });
assert.equal((await placeHorseAuctionBid(-501, 2, "New", 30, "Рыжий", receipt(3))).status, "accepted");
assert.deepEqual(await balance(-501, 1), expected);
const auction = await getHorseAuction(-501);
await closeHorseAuction(-501, auction.id, auction.closesAt);
assert.equal((await startHorseAuction(-501, 0, receipt(4), auction.closesAt + HORSE_NICKNAME_DURATION_MS - 1)).status, "named");
assert.equal((await startHorseAuction(-501, 0, receipt(5), auction.closesAt + HORSE_NICKNAME_DURATION_MS)).status, "started");
kv.close();
`);
  });

  it("preserves escrow and publication state through SQLite reopen and group migration", () => {
    const directory = mkdtempSync(join(tmpdir(), "busino-horse-auction-"));
    try {
      const database = join(directory, "auction.sqlite");
      runScenario(`
const auction = await startHorseAuction(-401, 3, receipt(1), undefined, 99);
await placeHorseAuctionBid(-401, 1, "First", 25, "Копыто", receipt(2));
assert.equal((await balance(-401, 1)).coins, 75);
kv.close();
`, database);
      runScenario(`
const previous = await getHorseAuction(-401);
assert.equal(previous.leader.name, "Копыто");
assert.equal(previous.threadId, 99);
const bot = new Bot("123:test", { botInfo: { id: 123, is_bot: true, first_name: "Bot", username: "test_bot" } });
registerMigration(bot);
await bot.handleUpdate({ update_id: 55, message: {
  message_id: 1, date: 1, chat: { id: -401, type: "group", title: "Old" },
  from: { id: 1, is_bot: false, first_name: "User" }, migrate_to_chat_id: -100401,
} });
assert.equal((await getHorseAuction(-100401)).id, previous.id);
assert.equal((await placeHorseAuctionBid(-100401, 2, "Second", 30, "Миграция", receipt(3))).status, "accepted");
assert.equal((await balance(-401, 1)).coins, 100);
assert.equal((await balance(-401, 2)).coins, 70);
assert.equal(await balance(-100401, 2), null);
now = previous.closesAt;
assert.equal((await settleDueHorseAuction(-100401)).status, "closed");
assert.equal((await kv.get(getHorseNicknameKey(-401, 3))).value.name, "Миграция");
assert.equal((await listPendingHorseAuctions())[0].canonicalChatId, -401);
kv.close();
`, database);
      runScenario(`
const pending = await listPendingHorseAuctions();
assert.equal(pending.length, 1);
assert.equal(pending[0].auction.status, "closed");
assert.equal(pending[0].auction.leader.name, "Миграция");
await acknowledgeClosedHorseAuction(-401, pending[0].auction.id);
assert.equal((await listPendingHorseAuctions()).length, 0);
assert.equal((await balance(-401, 2)).coins, 70);
kv.close();
`, database);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
