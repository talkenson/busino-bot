import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const setup = `
import assert from "node:assert/strict";
import { CURRENT_KEY } from "./constants.ts";
import { kv } from "./src/kv.ts";
import { getUserKey } from "./src/kvKeyParts.ts";
import { listSlotResetGifts, SLOT_RESET_LIFETIME_MS } from "./src/slotResetBank.ts";
import {
  queueSlotResetMassGift, getSlotResetMassGiftStatus, runPendingSlotResetMassGifts,
} from "./src/slotResetMassGift.ts";
const fixed = 1900000000000;
let now = fixed;
Date.now = () => now;
const seed = async (group, userId, extra = {}) => {
  const state = { displayName: "Player", coins: 157, lastSpinDayUtc: fixed - 86400000, ...extra };
  await kv.set(getUserKey(group, userId), state);
};
const status = () => getSlotResetMassGiftStatus(123, 99);
`;

const runScenario = (scenario: string, database = "") => {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", setup + scenario + "\nkv.close();"], {
    cwd: join(import.meta.dir, ".."),
    env: {
      ...process.env,
      BOT_TOKEN: "123:test",
      DENOKV_HOST: database,
      CURRENT_KEY: "slot-reset-mass-gift-test",
      SLOT_WINDOW_LIMIT: "6",
      SLOT_WEEK_LIMIT: "32",
    },
  });
  expect(result.stdout.toString() + result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
};

describe("mass slot reset gifts", () => {
  it("gives one gift per group player across groups, filters nonplayers and preserves existing states", () => {
    runScenario(`
assert.equal(await status(), null);
await seed(-1, 11);
await seed(-2, 11);
await seed(-1, 12, {lastSpinDayUtc: undefined, lastDayUtc: fixed - 86400000, attemptCount: 1});
await seed(-1, 13, {lastSpinDayUtc: null});
await seed(14, 14);
await seed(-1, -1);
await seed(-1, 15, {lastSpinDayUtc: NaN});
await kv.set([CURRENT_KEY, "-1", "11", "extra"], {lastSpinDayUtc: fixed});
const original = (await kv.get(getUserKey(-1, 11))).value;
assert.equal(await queueSlotResetMassGift(123, 1, 99), "queued");
assert.equal(await queueSlotResetMassGift(123, 1, 99), "duplicate");
await Promise.all([runPendingSlotResetMassGifts(), runPendingSlotResetMassGifts()]);
await runPendingSlotResetMassGifts();
assert.deepEqual(await status(), {status: "done", issuedAt: fixed, granted: 2});
for (const id of [11,12]) {
  const gifts = await listSlotResetGifts(id, fixed);
  assert.equal(gifts.length, 1);
  assert.equal(gifts[0].expiresAt, fixed + SLOT_RESET_LIFETIME_MS);
}
for (const id of [13,14,15]) assert.equal((await listSlotResetGifts(id, fixed)).length, 0);
assert.deepEqual((await kv.get(getUserKey(-1, 11))).value, original);
assert.equal(await queueSlotResetMassGift(123, 2, 99), "queued");
await runPendingSlotResetMassGifts();
assert.equal((await listSlotResetGifts(11, fixed)).length, 2);
assert.equal(await queueSlotResetMassGift(123, 1, 99), "duplicate");
assert.equal((await status()).granted, 2);
`);
  });

  it("resumes after a grant succeeded but job progress failed, including SQLite reopen", () => {
    const directory = mkdtempSync(join(tmpdir(), "busino-mass-slot-reset-"));
    const database = join(directory, "season.sqlite");
    try {
      runScenario(`
await seed(-1, 11);
await seed(-1, 12);
assert.equal(await queueSlotResetMassGift(123, 1, 99), "queued");
const originalAtomic = kv.atomic.bind(kv);
let interrupted = false;
kv.atomic = () => {
  const transaction = originalAtomic();
  const set = transaction.set.bind(transaction);
  const commit = transaction.commit.bind(transaction);
  let progresses = false;
  transaction.set = (key, value, options) => {
    if (key[0] === CURRENT_KEY + "-slot-reset-mass-gift" && key[1] === "job" && value.cursor !== null) progresses = true;
    return set(key, value, options);
  };
  transaction.commit = async () => {
    if (progresses && !interrupted) {
      interrupted = true;
      throw new Error("Injected process interruption");
    }
    return commit();
  };
  return transaction;
};
await assert.rejects(runPendingSlotResetMassGifts(), /Injected process interruption/);
kv.atomic = originalAtomic;
assert.equal((await status()).granted, 0);
assert.equal((await listSlotResetGifts(11, fixed)).length, 1);
`, database);
      runScenario(`
now += 60000;
await Promise.all([runPendingSlotResetMassGifts(), runPendingSlotResetMassGifts()]);
await runPendingSlotResetMassGifts();
assert.deepEqual(await status(), {status: "done", issuedAt: fixed, granted: 2});
for (const id of [11,12]) {
  const gifts = await listSlotResetGifts(id, now);
  assert.equal(gifts.length, 1);
  assert.equal(gifts[0].expiresAt, fixed + SLOT_RESET_LIFETIME_MS);
}
assert.equal(await queueSlotResetMassGift(123, 1, 99), "duplicate");
await runPendingSlotResetMassGifts();
assert.equal((await listSlotResetGifts(11, now)).length, 1);
`, database);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("processes bounded batches and continues after SQLite reopen without extending gift expiry", () => {
    const directory = mkdtempSync(join(tmpdir(), "busino-mass-slot-batch-"));
    const database = join(directory, "season.sqlite");
    try {
      runScenario(`
for (let id = 1; id <= 250; id++) await seed(-1, id);
await queueSlotResetMassGift(123, 1, 99);
await runPendingSlotResetMassGifts();
assert.deepEqual(await status(), {status: "pending", issuedAt: fixed, granted: 100});
`, database);
      runScenario(`
now += 60000;
await runPendingSlotResetMassGifts();
assert.deepEqual(await status(), {status: "pending", issuedAt: fixed, granted: 200});
await runPendingSlotResetMassGifts();
assert.deepEqual(await status(), {status: "done", issuedAt: fixed, granted: 250});
for (let id = 1; id <= 250; id++) {
  const gifts = await listSlotResetGifts(id, now);
  assert.equal(gifts.length, 1);
  assert.equal(gifts[0].expiresAt, fixed + SLOT_RESET_LIFETIME_MS);
}
`, database);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("expires an interrupted campaign at its original deadline and does not issue late gifts", () => {
    runScenario(`
for (let id = 1; id <= 105; id++) await seed(-1, id);
await queueSlotResetMassGift(123, 1, 99);
await runPendingSlotResetMassGifts();
assert.equal((await status()).granted, 100);
now = fixed + SLOT_RESET_LIFETIME_MS;
await runPendingSlotResetMassGifts();
assert.deepEqual(await status(), {status: "expired", issuedAt: fixed, granted: 100});
for (let id = 1; id <= 105; id++) assert.deepEqual(await listSlotResetGifts(id, now), []);
assert.equal(await queueSlotResetMassGift(123, 1, 99), "duplicate");
await runPendingSlotResetMassGifts();
assert.equal((await status()).granted, 100);
await queueSlotResetMassGift(123, 2, 99);
await runPendingSlotResetMassGifts();
await runPendingSlotResetMassGifts();
assert.deepEqual(await status(), {status: "done", issuedAt: now, granted: 105});
`);
  });

  it("includes a committed gift in the expired total after a crash before saving progress", () => {
    runScenario(`
import { grantSlotReset } from "./src/slotResetBank.ts";
await seed(-1, 11);
await queueSlotResetMassGift(123, 1, 99);
// Recreate the durable state between the gift commit and progress commit.
assert.equal(await grantSlotReset(11, 99,
  [CURRENT_KEY + "-slot-reset-mass-gift", "grant", 123, 1, 11], fixed), "granted");
assert.equal((await status()).granted, 0);
now = fixed + SLOT_RESET_LIFETIME_MS;
await runPendingSlotResetMassGifts();
assert.deepEqual(await status(), {status: "expired", issuedAt: fixed, granted: 1});
assert.deepEqual(await listSlotResetGifts(11, now), []);
`);
  });
});
