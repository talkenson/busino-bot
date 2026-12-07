import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scenario = `
import assert from "node:assert/strict";
import { Bot } from "grammy";
import { Settings } from "luxon";
import { kv } from "./src/kv.ts";
import { getHorseKey } from "./src/kvKeyParts.ts";
import { getHorseNicknameKey, readHorseNames, horseLabel, escapeHorseLabel } from "./src/horseNames.ts";
import { startHorseRace, startScheduledHorseRace, settleHorseRace, getHorsePool } from "./src/horseSettlement.ts";
import { getHorseResultOutboxKey, setHorseResultPublishDelay, publishPendingHorseResults } from "./src/horseResultOutbox.ts";
import registerMigration from "./src/chatMigration.ts";

let now = Date.parse("2026-12-05T13:00:00+07:00");
Settings.now = () => now;
Date.now = () => now;
const fixtureFile = Bun.env.DENOKV_HOST + ".fixture.json";
const names = ["Пельмень <&>", "Тепловоз", "Бузя", "Котлета"];
const sent = [];
const bot = new Bot("123:test", {
  botInfo: { id: 123, username: "test_bot", is_bot: true, first_name: "Bot" },
  client: { fetch: async () => { throw new Error("Unexpected Telegram call"); } },
});
bot.api.config.use(async (_next, method, payload) => {
  assert.equal(method, "sendMessage");
  sent.push(payload);
  return { ok: true, result: { chat: { id: payload.chat_id }, message_id: sent.length, text: payload.text, date: 1 } };
});

if (Bun.argv.at(-1) === "prepare") {
  assert.equal((await readHorseNames(-701)).horseNames, undefined);
  assert.equal(horseLabel(1), "лошадь 2");
  await kv.set(getHorseNicknameKey(-702, 0), { name: "Expired", expiresAt: now });
  assert.equal((await readHorseNames(-702)).horseNames, undefined);
  for (let horseId = 0; horseId < names.length; horseId++) {
    await kv.set(getHorseNicknameKey(-701, horseId), { name: names[horseId], expiresAt: now + 1000 });
  }
  const manual = await startHorseRace(-701, 123, 1);
  assert.deepEqual(manual.horseNames, names);
  await kv.set(getHorseNicknameKey(-701, manual.winner), { name: "Changed", expiresAt: now + 10000 });
  now += 1000;
  const resumed = await startHorseRace(-701, 123, 1);
  assert.deepEqual(resumed.horseNames, names);
  assert.deepEqual((await getHorsePool(-701)).horseNames, names);
  const result = await settleHorseRace(-701, manual.id, new Uint8Array([1]));
  assert.deepEqual(result.result.horseNames, names);
  assert.deepEqual((await kv.get(getHorseResultOutboxKey(-701, manual.id))).value.horseNames, names);
  await setHorseResultPublishDelay(-701, manual.id, 0);

  await kv.set([...getHorseKey(-703, "bet"), 1], { user: 1, horseId: 0, amount: 10 });
  await kv.set(getHorseNicknameKey(-703, 0), { name: "Scheduled", expiresAt: now + 1000 });
  const scheduled = await startScheduledHorseRace(-703, "2026-12-05");
  assert.deepEqual(scheduled.horseNames, ["Scheduled", "", "", ""]);

  await kv.set(getHorseNicknameKey(-704, 0), { name: "Before CAS", expiresAt: now + 1000 });
  const originalAtomic = kv.atomic.bind(kv);
  let injected = false;
  kv.atomic = () => {
    const operation = originalAtomic();
    const set = operation.set.bind(operation);
    let launches = false;
    operation.set = (key, value, ...rest) => {
      if (JSON.stringify(key) === JSON.stringify(getHorseKey(-704, "race"))) launches = true;
      return set(key, value, ...rest);
    };
    const commit = operation.commit.bind(operation);
    operation.commit = async () => {
      if (launches && !injected) {
        injected = true;
        await kv.set(getHorseNicknameKey(-704, 0), { name: "After CAS", expiresAt: now + 1000 });
      }
      return commit();
    };
    return operation;
  };
  const changedAtLaunch = await startHorseRace(-704, 123, 2);
  kv.atomic = originalAtomic;
  assert.equal(changedAtLaunch.horseNames[0], "After CAS");
  await Bun.write(fixtureFile, JSON.stringify({ id: manual.id, winner: manual.winner, now }));
} else {
  const fixture = await Bun.file(fixtureFile).json();
  now = fixture.now + 2000;
  registerMigration(bot);
  await bot.handleUpdate({ update_id: 3, message: {
    message_id: 3, date: 1,
    chat: { id: -701, type: "group", title: "Before" },
    from: { id: 1, is_bot: false, first_name: "Player" },
    migrate_to_chat_id: -100701,
  } });
  assert.deepEqual((await kv.get(getHorseKey(-701, "latest-result"))).value.horseNames, names);
  await publishPendingHorseResults(bot);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat_id, -100701);
  assert.ok(sent[0].text.startsWith("Выиграла " + escapeHorseLabel(horseLabel(fixture.winner, names)) + "."));
  assert.equal(escapeHorseLabel(horseLabel(0, names)), "лошадь 1 «Пельмень &lt;&amp;&gt;»");
}
kv.close();
`;

test("horse names expire at the boundary and remain frozen through settlement, restart and delivery", () => {
  const directory = mkdtempSync(join(tmpdir(), "busino-horse-names-"));
  try {
    for (const phase of ["prepare", "resume"]) {
      const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", scenario, phase], {
        cwd: join(import.meta.dir, ".."),
        env: {
          ...process.env,
          BOT_TOKEN: "123:test",
          DENOKV_HOST: join(directory, "season.sqlite"),
          CURRENT_KEY: "horse-names-test",
          IS_PRODUCTION: "false",
        },
      });
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 10_000);
