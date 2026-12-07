import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scenario = `
import assert from "node:assert/strict";
import { kv } from "./src/kv.ts";
import { claimSlotAttempt, getSlotLimits } from "./src/slotQuota.ts";
import { getSlotQuotaPolicy, resetAllSlotQuotas, resetAllSlotWeeks } from "./src/slotSettings.ts";

const hour = 3600000;
const now = 1807000000000;
const userKey = ["full-reset-fixture", "user"];
if (Bun.argv.at(-1) === "prepare") {
  const initial = await getSlotQuotaPolicy();
  assert.equal(initial.policy.allResetVersion, null);
  assert.equal(await resetAllSlotWeeks(["weekly-reset", 1]), true);
  const before = await getSlotQuotaPolicy();
  const user = {
    displayName: "Player",
    coins: 157,
    lastSpinDayUtc: now,
    lastTaxDayUtc: now,
    slotQuota: {
      windowStartedAt: now,
      windowUsed: 6,
      weekStartedAt: now,
      weekUsed: 32,
      weekResetVersion: before.policy.weekResetVersion,
      bonusExpiresAt: [now + hour],
    },
  };
  await kv.set(userKey, user);
  const receipt = ["full-reset-event", 1];
  assert.equal(await resetAllSlotQuotas(receipt), true);
  assert.equal((await kv.atomic().check(...before.checks).set(["stale-spin"], true).commit()).ok, false);
  const reset = await getSlotQuotaPolicy();
  assert.notEqual(reset.policy.allResetVersion, null);
  assert.equal(reset.policy.weekResetVersion, before.policy.weekResetVersion);
  const available = getSlotLimits(user, now, reset.policy);
  assert.equal(available.windowRemaining, 6);
  assert.equal(available.weekRemaining, 32);
  assert.equal(available.windowResetsAt, null);
  assert.equal(available.weekResetsAt, null);
  assert.equal(available.bonusRemaining, 1);
  assert.deepEqual((await kv.get(userKey)).value, user);
  assert.equal(await resetAllSlotQuotas(receipt), false);
  assert.equal((await getSlotQuotaPolicy()).policy.allResetVersion, reset.policy.allResetVersion);

  const spin = claimSlotAttempt(user, now + 60000, reset.policy);
  assert.equal(spin.ok, true);
  const afterSpin = { ...user, slotQuota: spin.quota };
  await kv.set(userKey, afterSpin);
  assert.equal(spin.quota.windowStartedAt, now + 60000);
  assert.equal(spin.quota.weekStartedAt, now + 60000);
  assert.deepEqual(spin.quota.bonusExpiresAt, user.slotQuota.bonusExpiresAt);
  assert.equal(getSlotLimits(afterSpin, now + 60000, reset.policy).windowRemaining, 5);
  assert.equal(getSlotLimits(afterSpin, now + 60000, reset.policy).weekRemaining, 31);

  assert.equal(await resetAllSlotWeeks(["weekly-reset", 2]), true);
  const weekReset = await getSlotQuotaPolicy();
  assert.equal(weekReset.policy.allResetVersion, reset.policy.allResetVersion);
  assert.equal(getSlotLimits(afterSpin, now + 60000, weekReset.policy).windowRemaining, 5);
  assert.equal(getSlotLimits(afterSpin, now + 60000, weekReset.policy).weekRemaining, 32);
  assert.equal(await resetAllSlotQuotas(["full-reset-event", 2]), true);
} else {
  const saved = (await kv.get(userKey)).value;
  const reset = await getSlotQuotaPolicy();
  assert.equal(saved.coins, 157);
  assert.equal(saved.lastSpinDayUtc, now);
  const available = getSlotLimits(saved, now + 120000, reset.policy);
  assert.equal(available.windowRemaining, 6);
  assert.equal(available.weekRemaining, 32);
  assert.equal(available.windowResetsAt, null);
  assert.equal(available.weekResetsAt, null);
  const spin = claimSlotAttempt(saved, now + 120000, reset.policy);
  assert.equal(spin.ok, true);
  assert.equal(spin.quota.windowStartedAt, now + 120000);
  assert.equal(spin.quota.weekStartedAt, now + 120000);
  assert.equal(spin.quota.windowUsed, 1);
  assert.equal(spin.quota.weekUsed, 1);
  assert.deepEqual(spin.quota.bonusExpiresAt, [now + hour]);
  assert.equal(await resetAllSlotQuotas(["full-reset-event", 1]), false);
  assert.equal((await getSlotQuotaPolicy()).policy.allResetVersion, reset.policy.allResetVersion);
}
kv.close();
`;

test("full resets survive SQLite reopen, preserve weekly resets and reject stale spins", () => {
  const directory = mkdtempSync(join(tmpdir(), "busino-full-slot-reset-"));
  try {
    for (const phase of ["prepare", "resume"]) {
      const result = Bun.spawnSync([process.execPath, "--no-env-file", "--eval", scenario, phase], {
        cwd: join(import.meta.dir, ".."),
        env: {
          ...process.env,
          BOT_TOKEN: "123:test",
          DENOKV_HOST: join(directory, "season.sqlite"),
          CURRENT_KEY: "full-slot-reset-test",
          SLOT_WINDOW_LIMIT: "6",
          SLOT_WEEK_LIMIT: "32",
        },
      });
      expect(result.stdout.toString() + result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 20_000);
