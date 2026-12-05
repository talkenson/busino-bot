import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A fresh Bun process isolates the native SQLite database from other test files.
const settlementScenario = `
import assert from "node:assert/strict";
import { kv } from "./src/kv.ts";
import { getHorseKey, getUserKey } from "./src/kvKeyParts.ts";
import {
  startHorseRace,
  settleHorseRace,
  getActiveHorsePoolKey,
  listActiveHorseChats,
  backfillActiveHorsePools,
  getPendingScheduledHorseRace,
  startScheduledHorseRace,
} from "./src/horseSettlement.ts";
import { initUserState } from "./src/helpers.ts";

const image = new Uint8Array([1]);
const seed = async (group, users, perHorse) => {
  for (let user = 1; user <= users; user++) {
    await kv.set(getUserKey(group, user), { ...initUserState("Player"), coins: 60 });
    for (let horseId = 0; horseId < 4; horseId++) {
      for (let bet = 0; bet < perHorse; bet++) {
        await kv.set([...getHorseKey(group, "bet"), user, horseId, bet], {
          user, horseId, amount: 10,
        });
      }
    }
  }
};

await seed(-101, 20, 15);
const first = await startHorseRace(-101, 123, 1);
assert.ok(first);
const completed = await settleHorseRace(-101, first.id, image);
assert.equal(completed.result.bank, 12000);
assert.equal(completed.result.paid, 11100);
assert.equal(completed.payouts.length, 20);
for (let user = 1; user <= 20; user++) {
  assert.equal((await kv.get(getUserKey(-101, user))).value.coins, 615);
}
assert.equal(await startHorseRace(-101, 123, 1), null);

await seed(-102, 12, 1);
const second = await startHorseRace(-102, 123, 2);
const originalAtomic = kv.atomic.bind(kv);
let count = 0;
kv.atomic = () => {
  const atom = originalAtomic();
  const commit = atom.commit.bind(atom);
  atom.commit = async () => {
    if (++count === 6) throw Error("interrupted settlement");
    return commit();
  };
  return atom;
};
await assert.rejects(() => settleHorseRace(-102, second.id, image), /interrupted/);
kv.atomic = originalAtomic;
const resumed = await startHorseRace(-102, 123, 2);
assert.equal(resumed.id, second.id);
assert.equal(resumed.winner, second.winner);
const recovered = await settleHorseRace(-102, second.id, image);
assert.equal(recovered.result.bank, 480);
assert.equal(recovered.result.paid, 444);
for (let user = 1; user <= 12; user++) {
  assert.equal((await kv.get(getUserKey(-102, user))).value.coins, 97);
}

await seed(-103, 12, 1);
const third = await startHorseRace(-103, 123, 3);
const concurrent = await Promise.all([
  settleHorseRace(-103, third.id, image),
  settleHorseRace(-103, third.id, image),
]);
assert.equal(concurrent.filter(Boolean).length, 1);
for (let user = 1; user <= 12; user++) {
  assert.equal((await kv.get(getUserKey(-103, user))).value.coins, 97);
}

// Backfill recognises pending date-based keys and preserves existing markers.
await seed(-201, 1, 1);
await seed(-203, 1, 1);
await seed(-205, 1, 1);
await seed(-206, 1, 1);
await kv.set(getActiveHorsePoolKey(-206), true);
const priorMarker = await kv.get(getActiveHorsePoolKey(-206));
const finishing = await startHorseRace(-205, 123, 205);
const nativeAtomic = kv.atomic.bind(kv);
let finishedDuringBackfill = false;
const patchedAtomic = () => {
  const operation = nativeAtomic();
  const set = operation.set.bind(operation);
  let setsMarker = false;
  operation.set = (key, ...args) => {
    if (JSON.stringify(key) === JSON.stringify(getActiveHorsePoolKey(-205))) setsMarker = true;
    return set(key, ...args);
  };
  const commit = operation.commit.bind(operation);
  operation.commit = async () => {
    if (setsMarker && !finishedDuringBackfill) {
      finishedDuringBackfill = true;
      kv.atomic = nativeAtomic;
      await settleHorseRace(-205, finishing.id, image);
      kv.atomic = patchedAtomic;
    }
    return commit();
  };
  return operation;
};
kv.atomic = patchedAtomic;
await backfillActiveHorsePools();
kv.atomic = nativeAtomic;
assert.equal(finishedDuringBackfill, true);
assert.equal((await kv.get(getActiveHorsePoolKey(-205))).value, null);
assert.equal((await kv.get(getActiveHorsePoolKey(-206))).versionstamp, priorMarker.versionstamp);
assert.deepEqual((await listActiveHorseChats()).sort(), [-201, -203, -206].sort());

// A scheduled day has a durable launch receipt, including concurrent callers.
assert.equal(await startScheduledHorseRace(-202, "2026-12-05"), null);
assert.equal((await kv.get(getHorseKey(-202, "race"))).value, null);
const [scheduled, parallel] = await Promise.all([
  startScheduledHorseRace(-201, "2026-12-05"),
  startScheduledHorseRace(-201, "2026-12-05"),
]);
assert.ok(scheduled);
assert.equal(parallel.id, scheduled.id);
assert.equal(scheduled.scheduledDay, "2026-12-05");
assert.equal((await getPendingScheduledHorseRace(-201)).id, scheduled.id);
assert.equal(await startScheduledHorseRace(-201, "2026-12-06"), null);
await settleHorseRace(-201, scheduled.id, image);
assert.equal((await kv.get(getActiveHorsePoolKey(-201))).value, null);
assert.equal(await getPendingScheduledHorseRace(-201), null);
await seed(-201, 1, 1);
assert.equal(await startScheduledHorseRace(-201, "2026-12-05"), null);
const tomorrow = await startScheduledHorseRace(-201, "2026-12-06");
assert.ok(tomorrow);
assert.notEqual(tomorrow.id, scheduled.id);

const manual = await startHorseRace(-203, 123, 203);
assert.equal(await startScheduledHorseRace(-203, "2026-12-05"), null);
assert.equal(await getPendingScheduledHorseRace(-203), null);
await settleHorseRace(-203, manual.id, image);
assert.equal((await kv.get(getActiveHorsePoolKey(-203))).value, null);

// A schedule edit invalidates a launch discovered with an older time setting.
await seed(-207, 1, 1);
await kv.set(["test-schedule"], "18:00");
const oldSchedule = await kv.get(["test-schedule"]);
await kv.set(["test-schedule"], "19:00");
assert.equal(await startScheduledHorseRace(-207, "2026-12-05", oldSchedule), null);
assert.equal((await kv.get(getHorseKey(-207, "race"))).value, null);
const currentSchedule = await kv.get(["test-schedule"]);
assert.ok(await startScheduledHorseRace(-207, "2026-12-05", currentSchedule));
kv.close();
`;

test("horse settlement recovers large payouts and keeps scheduled launches idempotent", () => {
  const directory = mkdtempSync(join(tmpdir(), "busino-horse-settlement-"));
  try {
    const result = Bun.spawnSync(
      [process.execPath, "--eval", settlementScenario],
      {
        cwd: join(import.meta.dir, ".."),
        env: {
          ...process.env,
          BOT_TOKEN: "123:test",
          DENOKV_HOST: join(directory, "season.sqlite"),
          CURRENT_KEY: "horse-settlement-test",
          IS_PRODUCTION: "false",
        },
      },
    );
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 20_000);
