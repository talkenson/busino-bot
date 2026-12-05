import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const publisherScenario = `
import assert from "node:assert/strict";
import { Bot } from "grammy";
import { DateTime, Settings } from "luxon";
import { kv } from "./src/kv.ts";
import { getHorseKey } from "./src/kvKeyParts.ts";
import { startHorseRace, settleHorseRace } from "./src/horseSettlement.ts";
import {
  getHorseResultOutboxKey,
  publishPendingHorseResults,
  setHorseResultPublishDelay,
} from "./src/horseResultOutbox.ts";
import registerMigration from "./src/chatMigration.ts";

const canonicalChatId = -701;
const currentChatId = -100701;
const stateFile = Bun.env.DENOKV_HOST + ".fixture.json";
let now = DateTime.fromISO("2026-12-05T12:00:00+07:00").toMillis();
Settings.now = () => now;
const sent = [];
let attempts = 0;
const preparing = Bun.argv.at(-1) === "prepare";
const bot = new Bot("123:test", {
  botInfo: { id: 123, is_bot: true, first_name: "Test", username: "test_bot" },
  client: { fetch: async (_url, init) => {
    const payload = JSON.parse(String(init.body));
    attempts++;
    if (preparing && attempts === 2) {
      return Response.json({ ok: false, error_code: 500, description: "Injected result sender failure" });
    }
    sent.push({ chatId: payload.chat_id, text: payload.text });
    return Response.json({ ok: true, result: {
      message_id: attempts, date: 1,
      chat: { id: payload.chat_id, type: "supergroup", title: "Test" }, text: payload.text,
    } });
  } },
});

if (preparing) {
  const race = await startHorseRace(canonicalChatId, 123, 1);
  for (let user = 1; user <= 120; user++) {
    await kv.set([...getHorseKey(canonicalChatId, "bet"), user], {
      user, horseId: race.winner, amount: 10,
    });
  }
  await settleHorseRace(canonicalChatId, race.id, new Uint8Array([1]));
  const key = getHorseResultOutboxKey(canonicalChatId, race.id);
  const pending = (await kv.get(key)).value;
  assert.equal(pending.paid, 1200);
  assert.equal(pending.bank, 1200);
  assert.equal(pending.dueAt, now + 60000);
  assert.equal("image" in pending, false);
  assert.equal("payouts" in pending, false);
  await publishPendingHorseResults(bot);
  assert.equal(attempts, 0, "Fallback waits for the animation deadline");
  await setHorseResultPublishDelay(canonicalChatId, race.id, 12300);
  now += 12299;
  await publishPendingHorseResults(bot);
  assert.equal(attempts, 0);
  await setHorseResultPublishDelay(canonicalChatId, race.id, 0);
  await publishPendingHorseResults(bot);
  assert.equal(attempts, 2);
  assert.equal(sent.length, 1);
  const afterFailure = (await kv.get(key)).value;
  assert.equal(afterFailure.nextPart, 1);
  assert.equal(afterFailure.leaseOwner, null);
  assert.ok(afterFailure.dueAt > now);
  await Bun.write(stateFile, JSON.stringify({ raceId: race.id, now, sent }));
} else {
  const fixture = await Bun.file(stateFile).json();
  now = fixture.now + 60001;
  registerMigration(bot);
  await bot.handleUpdate({ update_id: 2, message: {
    message_id: 2, date: 1,
    chat: { id: canonicalChatId, type: "group", title: "Before" },
    from: { id: 1, is_bot: false, first_name: "Player" },
    migrate_to_chat_id: currentChatId,
  } });
  const key = getHorseResultOutboxKey(canonicalChatId, fixture.raceId);
  assert.equal((await kv.get(key)).value.nextPart, 1);
  await Promise.all([publishPendingHorseResults(bot), publishPendingHorseResults(bot)]);
  assert.equal((await kv.get(key)).value, null);
  assert.ok(sent.length >= 1);
  assert.ok(sent.every(part => part.chatId === currentChatId));
  const allParts = [...fixture.sent, ...sent];
  assert.ok(allParts.every(part => part.text.length <= 4096));
  const ids = [...allParts.map(part => part.text).join("\\n").matchAll(/tg:\\/\\/user\\?id=(\\d+)/g)].map(match => Number(match[1]));
  assert.equal(ids.length, 120);
  assert.equal(new Set(ids).size, 120);
  const sentBeforeRetry = sent.length;
  await publishPendingHorseResults(bot);
  assert.equal(sent.length, sentBeforeRetry);
}
kv.close();
`;

test("horse result outbox resumes sent parts after restart and follows chat migration", () => {
  const directory = mkdtempSync(join(tmpdir(), "busino-horse-outbox-"));
  try {
    const env = {
      ...process.env,
      BOT_TOKEN: "123:test",
      DENOKV_HOST: join(directory, "season.sqlite"),
      CURRENT_KEY: "horse-result-outbox-test",
      IS_PRODUCTION: "false",
    };
    const prepare = Bun.spawnSync(
      [process.execPath, "--eval", publisherScenario, "prepare"],
      {
        cwd: join(import.meta.dir, ".."),
        env,
      },
    );
    expect(prepare.stderr.toString()).toContain(
      "Injected result sender failure",
    );
    expect(prepare.exitCode).toBe(0);
    const resumed = Bun.spawnSync(
      [process.execPath, "--eval", publisherScenario, "resume"],
      {
        cwd: join(import.meta.dir, ".."),
        env,
      },
    );
    expect(resumed.stderr.toString()).toBe("");
    expect(resumed.exitCode).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 20_000);

const animationScenario = `
import assert from "node:assert/strict";
import { Bot } from "grammy";
import { DateTime, Settings } from "luxon";
import { kv } from "./src/kv.ts";
import { getHorseKey } from "./src/kvKeyParts.ts";
import { startHorseRace } from "./src/horseSettlement.ts";
import {
  getHorseResultOutboxKey,
  createHorseResultOutbox,
  publishPendingHorseResults,
} from "./src/horseResultOutbox.ts";

const now = DateTime.fromISO("2026-12-05T12:00:00+07:00").toMillis();
Settings.now = () => now;
globalThis.failHorseEncoding = false;
Bun.plugin({ name: "result-animation-fixtures", setup(builder) {
  builder.onLoad({filter: /\\/src\\/generators\\/draw\\.ts$/}, () => ({
    contents: 'export const drawHorses = () => ({buffers:[Buffer.from([1]),Buffer.from([2])],width:1,height:1});', loader: "ts",
  }));
  builder.onLoad({filter: /\\/src\\/generators\\/renderFramesToGIF\\.ts$/}, () => ({
    contents: 'export const getRaceAnimationDuration = () => 12300; export const renderFramesToGIF = async () => {if(globalThis.failHorseEncoding)throw Error("Injected GIF encoding failure");return Buffer.from([1]);};', loader: "ts",
  }));
} });
const { runHorseRace } = await import("./src/intents/horses.ts");
const bot = new Bot("123:test", { botInfo: {id:123,is_bot:true,first_name:"Test",username:"test_bot"} });
const originalAtomic = kv.atomic.bind(kv);
bot.api.config.use(async (_prev, method, data) => {
  assert.equal(method, "sendAnimation");
  if (data.chat_id === -803) throw Error("Injected animation API failure");
  if (data.chat_id === -804) {
    kv.atomic = () => {
      const op = originalAtomic();
      op.commit = async () => { throw Error("Injected deadline storage failure"); };
      return op;
    };
  }
  return {ok:true,result:{message_id:1,date:1,chat:{id:data.chat_id,type:"group",title:"Test"},animation:{duration:12}}};
});
for (const group of [-801,-802,-803,-804]) {
  const race = await startHorseRace(group,123,-group);
  await kv.set([...getHorseKey(group,"bet"),"fixture"],{user:11,horseId:race.winner,amount:10});
  globalThis.failHorseEncoding = group === -802;
  assert.equal(await runHorseRace(bot,group,race),true);
  kv.atomic = originalAtomic;
  const key=getHorseResultOutboxKey(group,race.id);
  const pending=(await kv.get(key)).value;
  assert.equal(pending.paid,10);
  assert.equal(pending.nextPart,0);
  assert.equal(pending.dueAt,now+(group===-801?12300:group===-804?60000:0));
  await kv.delete(key);
}

// The native timeout reaches grammY's older signal adapter and cancels fetch.
const timeoutKey=getHorseResultOutboxKey(-900,"timeout");
await kv.set(timeoutKey,{...createHorseResultOutbox(0,20,0),dueAt:now});
const realTimeout=AbortSignal.timeout;
AbortSignal.timeout=(duration)=>{assert.equal(duration,20000);return realTimeout(10);};
let requestSignal;
const slowBot = new Bot("123:test", {
  botInfo:{id:123,is_bot:true,first_name:"Test",username:"test_bot"},
  client:{fetch:async (_url, init)=>{
    requestSignal=init.signal;
    return new Promise((_resolve,reject)=>{
      init.signal.addEventListener("abort",()=>reject(Error("Injected fetch aborted")),{once:true});
    });
  }},
});
await publishPendingHorseResults(slowBot);
AbortSignal.timeout=realTimeout;
assert.equal(requestSignal.aborted,true);
const afterTimeout=(await kv.get(timeoutKey)).value;
assert.equal(afterTimeout.nextPart,0);
assert.equal(afterTimeout.leaseOwner,null);
assert.ok(afterTimeout.dueAt>now);
kv.close();
`;

test("result publication uses the GIF deadline, keeps its fallback and aborts stalled sends", () => {
  const directory = mkdtempSync(join(tmpdir(), "busino-horse-outbox-timing-"));
  try {
    const result = Bun.spawnSync(
      [process.execPath, "--eval", animationScenario],
      {
        cwd: join(import.meta.dir, ".."),
        env: {
          ...process.env,
          BOT_TOKEN: "123:test",
          DENOKV_HOST: join(directory, "season.sqlite"),
          CURRENT_KEY: "horse-result-timing-test",
          IS_PRODUCTION: "false",
        },
      },
    );
    expect(result.stderr.toString()).toContain("Injected GIF encoding failure");
    expect(result.stderr.toString()).toContain(
      "Injected animation API failure",
    );
    expect(result.stderr.toString()).toContain(
      "Injected deadline storage failure",
    );
    expect(result.stderr.toString()).toContain("Injected fetch aborted");
    expect(result.exitCode).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 20_000);
