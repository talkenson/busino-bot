import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const setup = `
import assert from "node:assert/strict";
import { Bot } from "grammy";
import { kv } from "./src/kv.ts";
import { getUserKey } from "./src/kvKeyParts.ts";
import { claimSlotAttempt, getSlotLimits } from "./src/slotQuota.ts";
import { getSlotQuotaPolicy } from "./src/slotSettings.ts";
import registerMigration from "./src/chatMigration.ts";
import {
  SLOT_RESET_LIFETIME_MS, listSlotResetGifts, grantSlotReset, applySlotReset,
} from "./src/slotResetBank.ts";
const now = 1800000000000;
const hour = 3600000;
const seed = async (chatId = -101, userId = 11) => {
  const { policy } = await getSlotQuotaPolicy();
  const state = {
    displayName: "Player", coins: 157, lastSpinDayUtc: now - 86400000,
    lastTaxDayUtc: now - 86400000,
    slotQuota: {
      windowStartedAt: now - hour, windowUsed: 6,
      weekStartedAt: now - 86400000, weekUsed: 29,
      weekResetVersion: policy.weekResetVersion,
      allResetVersion: policy.allResetVersion,
      bonusExpiresAt: [now + hour],
    },
  };
  await kv.set(getUserKey(chatId, userId), state);
  return state;
};
const gift = async (userId = 11, receipt = ["grant", crypto.randomUUID()], at = now) => {
  assert.equal(await grantSlotReset(userId, 99, receipt, at), "granted");
  return (await listSlotResetGifts(userId, at)).at(-1);
};
`;

const runScenario = (scenario: string, database = "") => {
  const result = Bun.spawnSync([process.execPath, "-e", setup + scenario + "\nkv.close();"], {
    cwd: join(import.meta.dir, ".."),
    env: {
      ...process.env,
      BOT_TOKEN: "123:test",
      DENOKV_HOST: database,
      CURRENT_KEY: "slot-reset-bank-test",
      SLOT_WINDOW_LIMIT: "6",
      SLOT_WEEK_LIMIT: "32",
    },
  });
  expect(result.stdout.toString() + result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
};

describe("slot reset bank", () => {
  it("keeps independent fourteen-day gifts ordered by expiry and ID", () => {
    runScenario(`
const first = await gift(11, ["grant", 1]);
const second = await gift(11, ["grant", 2], now + hour);
assert.equal(first.expiresAt, now + 14 * 24 * hour);
assert.equal(second.expiresAt, now + 14 * 24 * hour + hour);
assert.deepEqual(await listSlotResetGifts(11, now + hour), [first, second]);
assert.deepEqual(await listSlotResetGifts(11, first.expiresAt - 1), [first, second]);
assert.deepEqual(await listSlotResetGifts(11, first.expiresAt), [second]);
assert.deepEqual(await listSlotResetGifts(11, second.expiresAt), []);
assert.deepEqual(await listSlotResetGifts(12, now), []);
const outcomes = await Promise.all([
  grantSlotReset(12, 99, ["same-grant"], now),
  grantSlotReset(12, 99, ["same-grant"], now),
]);
assert.deepEqual(outcomes.sort(), ["duplicate", "granted"]);
assert.equal((await listSlotResetGifts(12, now)).length, 1);
for (let index = 0; index < 70; index++) await gift(13);
const many = await listSlotResetGifts(13, now);
assert.equal(many.length, 70);
assert.deepEqual(many.map(item => item.id), many.map(item => item.id).sort());
`);
  });

  it("spends the displayed earliest gift and resets both windows while preserving money and bonuses", () => {
    runScenario(`
const original = await seed();
const first = await gift(11, ["grant", 1]);
const second = await gift(11, ["grant", 2], now + 1);
assert.equal(await applySlotReset(-101, 11, second.id, ["apply", 1], now + 1), "changed");
assert.equal(await applySlotReset(-101, 12, first.id, ["apply", 2], now + 1), "changed");
assert.equal(await applySlotReset(-101, 11, first.id, ["apply", 3], now + 1), "applied");
const updated = (await kv.get(getUserKey(-101, 11))).value;
assert.equal(updated.coins, original.coins);
assert.equal(updated.lastSpinDayUtc, original.lastSpinDayUtc);
assert.equal(updated.lastTaxDayUtc, original.lastTaxDayUtc);
assert.deepEqual(updated.slotQuota.bonusExpiresAt, original.slotQuota.bonusExpiresAt);
assert.equal(updated.slotQuota.windowStartedAt, null);
assert.equal(updated.slotQuota.weekStartedAt, null);
assert.equal(updated.slotQuota.windowUsed, 0);
assert.equal(updated.slotQuota.weekUsed, 0);
assert.deepEqual(await listSlotResetGifts(11, now + 1), [second]);
assert.equal(await applySlotReset(-101, 11, first.id, ["apply", 3], now + 2), "duplicate");
assert.equal(await applySlotReset(-101, 11, second.id, ["apply", 4], now + 2), "full");
const { policy } = await getSlotQuotaPolicy();
const next = claimSlotAttempt(updated, now + 100, policy);
assert.equal(next.ok, true);
assert.equal(next.quota.windowStartedAt, now + 100);
assert.equal(next.quota.weekStartedAt, now + 100);
assert.equal(next.quota.windowUsed, 1);
assert.equal(next.quota.weekUsed, 1);
`);
  });

  it("preserves gifts for missing accounts, full quotas, private chats, and expired buttons", () => {
    runScenario(`
const first = await gift(11, ["grant", 1]);
const second = await gift(11, ["grant", 2], now + hour);
assert.equal(await applySlotReset(11, 11, first.id, ["apply", 1], now), "unsupported");
assert.equal(await applySlotReset(-101, 11, first.id, ["apply", 2], now), "full");
await seed();
assert.equal(await applySlotReset(-101, 11, first.id, ["apply", 3], first.expiresAt), "changed");
assert.deepEqual(await listSlotResetGifts(11, first.expiresAt), [second]);
assert.equal((await kv.get(getUserKey(-101, 11))).value.slotQuota.windowUsed, 6);
assert.equal((await kv.get(["apply", 3])).value, null);
`);
  });

  it("allows one group to spend a global gift and retries a concurrent balance change", () => {
    runScenario(`
await seed(-101);
await seed(-102);
const reset = await gift();
const outcomes = await Promise.all([
  applySlotReset(-101, 11, reset.id, ["apply", 1], now),
  applySlotReset(-102, 11, reset.id, ["apply", 2], now),
]);
assert.deepEqual(outcomes.sort(), ["applied", "changed"]);
const states = await Promise.all([-101, -102].map(async id => (await kv.get(getUserKey(id, 11))).value));
assert.deepEqual(states.map(state => state.slotQuota.windowUsed).sort(), [0, 6]);
assert.deepEqual(await listSlotResetGifts(11, now), []);

await seed(-103);
const next = await gift(11, ["grant", "concurrent"], now + 1);
const originalAtomic = kv.atomic.bind(kv);
let injected = false;
kv.atomic = () => {
  const transaction = originalAtomic();
  const commit = transaction.commit.bind(transaction);
  transaction.commit = async () => {
    if (!injected) {
      injected = true;
      const current = (await kv.get(getUserKey(-103, 11))).value;
      await kv.set(getUserKey(-103, 11), { ...current, coins: 909 });
    }
    return commit();
  };
  return transaction;
};
assert.equal(await applySlotReset(-103, 11, next.id, ["apply", "concurrent"], now + 1), "applied");
assert.equal((await kv.get(getUserKey(-103, 11))).value.coins, 909);
kv.atomic = originalAtomic;
`);
  });

  it("revalidates gift ordering, current time, and global resets after a failed transaction", () => {
    runScenario(`
const { resetAllSlotQuotas } = await import("./src/slotSettings.ts");
const originalAtomic = kv.atomic.bind(kv);
const onNextCommit = (inject) => {
  let pending = true;
  kv.atomic = () => {
    const transaction = originalAtomic();
    const commit = transaction.commit.bind(transaction);
    transaction.commit = async () => {
      if (pending) {
        pending = false;
        await inject();
      }
      return commit();
    };
    return transaction;
  };
};

await seed();
const later = await gift(11, ["grant", "later"], now + 1);
onNextCommit(async () => {
  assert.equal(await grantSlotReset(11, 99, ["grant", "earlier"], now), "granted");
});
assert.equal(await applySlotReset(-101, 11, later.id, ["apply", "earlier-race"], now + 1), "changed");
assert.equal((await listSlotResetGifts(11, now + 1)).length, 2);
assert.equal((await kv.get(getUserKey(-101, 11))).value.slotQuota.windowUsed, 6);
kv.atomic = originalAtomic;

await seed(-102, 12);
const expiring = await gift(12, ["grant", "expiring"]);
let clock = now;
const nativeNow = Date.now;
Date.now = () => clock;
try {
  onNextCommit(async () => {
    const entry = await kv.get(getUserKey(-102, 12));
    await kv.set(entry.key, { ...entry.value, coins: 200 });
    clock = expiring.expiresAt;
  });
  assert.equal(await applySlotReset(-102, 12, expiring.id, ["apply", "expiry-race"]), "changed");
  assert.deepEqual(await listSlotResetGifts(12), []);
  assert.equal((await kv.get(getUserKey(-102, 12))).value.coins, 200);
} finally {
  Date.now = nativeNow;
  kv.atomic = originalAtomic;
}

await seed(-103, 13);
const preserved = await gift(13, ["grant", "global"]);
onNextCommit(async () => {
  assert.equal(await resetAllSlotQuotas(["global-reset"]), true);
});
assert.equal(await applySlotReset(-103, 13, preserved.id, ["apply", "global-race"], now), "full");
assert.deepEqual(await listSlotResetGifts(13, now), [preserved]);
assert.equal((await kv.get(["apply", "global-race"])).value, null);
kv.atomic = originalAtomic;
`);
  });

  it("keeps bank gifts across a real SQLite reopen and follows chat migration", () => {
    const directory = mkdtempSync(join(tmpdir(), "busino-reset-bank-"));
    const database = join(directory, "season.sqlite");
    try {
      runScenario(`
await seed();
await gift(11, ["grant", 1]);
`, database);
      runScenario(`
const reset = (await listSlotResetGifts(11, now))[0];
assert.ok(reset);
const bot = new Bot("123:test", { botInfo: { id: 123, is_bot: true, first_name: "Fixture", username: "fixture_bot" } });
registerMigration(bot);
await bot.handleUpdate({ update_id: 1, message: {
  message_id: 1, date: 1, chat: { id: -101, type: "group", title: "Before" },
  from: { id: 11, is_bot: false, first_name: "Player" }, migrate_to_chat_id: -100101,
} });
assert.equal(await applySlotReset(-100101, 11, reset.id, ["apply", 1], now), "applied");
assert.equal((await kv.get(getUserKey(-101, 11))).value.slotQuota.weekUsed, 0);
assert.equal((await kv.get(getUserKey(-100101, 11))).value, null);
`, database);
      runScenario(`
assert.deepEqual(await listSlotResetGifts(11, now), []);
assert.equal((await kv.get(getUserKey(-101, 11))).value.coins, 157);
assert.equal((await kv.get(getUserKey(-101, 11))).value.slotQuota.weekUsed, 0);
`, database);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
