import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A fresh Bun process isolates the native SQLite database from other test files.
const settlementScenario = `
import assert from "node:assert/strict";
import { kv } from "./src/kv.ts";
import { getHorseKey, getUserKey } from "./src/kvKeyParts.ts";
import { startHorseRace, settleHorseRace } from "./src/horseSettlement.ts";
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
kv.close();
`;

test("horse settlement handles a large bank, partial failure and concurrent retries", () => {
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
