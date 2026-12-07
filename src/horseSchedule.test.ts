import { describe, expect, it } from "bun:test";

const setup = `
import assert from "node:assert/strict";
import { DateTime } from "luxon";
import { Bot } from "grammy";
import { kv } from "./src/kv.ts";
import { getHorseKey } from "./src/kvKeyParts.ts";
import { formatTelegramTime } from "./src/telegramTime.ts";
import registerChatMigration from "./src/chatMigration.ts";
const chats = [];
const pools = new Map();
const pending = new Map();
const dates = new Set();
const starts = [];
let backfills = 0;
Object.assign(globalThis, { scheduleFixtures: { chats, pools, pending, dates, starts, backfill: () => backfills++ } });
Bun.plugin({name: "schedule-fixture", setup(builder) {
  builder.onLoad({filter: /\\/src\\/horseSettlement\\.ts$/}, () => ({loader: "ts", contents: \`
    const fixture = globalThis.scheduleFixtures;
    export const backfillActiveHorsePools = async () => fixture.backfill();
    export const listActiveHorseChats = async () => [...fixture.chats];
    export const getPendingScheduledHorseRace = async (id) => fixture.pending.get(id) ?? null;
    export const getHorsePool = async (id) => ({bank: fixture.pools.get(id) ?? 0, running: false});
    export const startScheduledHorseRace = async (id, date) => {
      if (!fixture.pools.get(id) || fixture.dates.has(id + ":" + date)) return null;
      fixture.dates.add(id + ":" + date);
      fixture.starts.push({id,date});
      const race = {status: "running",id: id + ":" + date,winner: 0};
      fixture.pending.set(id, race);
      return race;
    };
  \`}));
}});
const { createHorseScheduler, getHorseSchedule, setHorseSchedule, parseHorseTime, formatHorseSchedule } = await import("./src/horseSchedule.ts");
const bot = new Bot("123:test", {botInfo: {id: 123,is_bot: true,first_name: "Test",username: "test_bot"},
  client: {fetch: async () => {throw Error("Unexpected network access")}}});
registerChatMigration(bot);
const messages = [];
bot.api.config.use(async (_previous, method, data) => {
  assert.equal(method, "sendMessage");
  messages.push(data);
  return {ok:true,result:{message_id:1,date:1,chat:{id:data.chat_id,type:"group",title:"Test"},text:data.text}};
});
const time = (stamp) => DateTime.fromISO(stamp, {zone:"UTC+7"}).toMillis();
const settings = async (id, minutes, receipt) => {
  assert.equal(await setHorseSchedule(id, minutes, ["fixture-receipt", receipt]), true);
};
`;

const check = (scenario: string, imports = setup) => {
  const result = Bun.spawnSync([process.execPath, "-e", imports + scenario + "\nkv.close();"], {
    cwd: import.meta.dir + "/..",
    env: {
      ...process.env,
      BOT_TOKEN: "123:test",
      DENOKV_HOST: "",
      CURRENT_KEY: "horse-schedule-test",
      IS_PRODUCTION: "false",
    },
  });
  expect(result.stdout.toString() + result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
};

describe("horse schedule", () => {
  it("parses strict clock values and spreads stable defaults across half an hour", () => {
    check(`
assert.equal(parseHorseTime("00:00"), 0);
assert.equal(parseHorseTime("23:59"), 1439);
for (const input of ["24:00","12:60","9:00","16:0"," 16:00","16:00x","-1:00"]) assert.equal(parseHorseTime(input), undefined);
for (const [minutes, now, start] of [
  [960, "2026-12-05T15:00:00", "2026-12-05T16:00:00"],
  [960, "2026-12-05T16:00:59", "2026-12-05T16:00:00"],
  [960, "2026-12-05T16:01:00", "2026-12-06T16:00:00"],
  [30, "2026-12-05T23:59:00", "2026-12-06T00:30:00"],
]) {
  assert.equal(formatHorseSchedule(minutes, time(now)), formatTelegramTime(time(start), time(now)));
}
const minutes = [];
for (let id = -1; id >= -30; id--) {
  const first = await getHorseSchedule(id);
  assert.equal(first.custom, false);
  assert.ok(first.minutes >= 960 && first.minutes < 990);
  assert.deepEqual(await getHorseSchedule(id), first);
  minutes.push(first.minutes);
}
assert.ok(new Set(minutes).size > 10);
`);
  });

  it("changes settings once per receipt and follows the original group after migration", () => {
    check(`
const oldId = -101, newId = -100101;
const original = await getHorseSchedule(oldId);
await settings(oldId, 17 * 60, 1);
assert.equal(await setHorseSchedule(oldId, 18 * 60, ["fixture-receipt",1]), false);
assert.equal((await getHorseSchedule(oldId)).minutes, 17 * 60);
await bot.handleUpdate({update_id:1,message:{message_id:1,date:1,chat:{id:newId,type:"supergroup",title:"Test"},from:{id:11,is_bot:false,first_name:"Player"},migrate_from_chat_id:oldId}});
await settings(newId, 19 * 60, 2);
assert.equal((await getHorseSchedule(oldId)).minutes, 19 * 60);
assert.equal((await kv.get(getHorseKey(newId,"schedule"))).value, null);
await settings(newId, null, 3);
assert.deepEqual(await getHorseSchedule(oldId), original);
`);
  });

  it("reminds once with a nonempty bank and starts only during the scheduled minute", () => {
    check(`
chats.push(-101, -102);
pools.set(-101, 40);
await settings(-101, 960, 1);
await settings(-102, 960, 2);
const completed = [];
const scheduler = createHorseScheduler(bot, async (id, race) => {
  completed.push(id);
  pending.delete(id);
  pools.set(id, 0);
});
await scheduler.tick(time("2026-12-05T15:49:59"));
assert.equal(messages.length, 0);
await scheduler.tick(time("2026-12-05T15:50:00"));
await scheduler.tick(time("2026-12-05T15:50:30"));
assert.equal(messages.length, 1);
assert.equal(messages[0].chat_id, -101);
assert.ok(messages[0].text.includes(formatTelegramTime(time("2026-12-05T16:00:00"), time("2026-12-05T15:50:00"))));
assert.equal(messages[0].parse_mode, "HTML");
await scheduler.tick(time("2026-12-05T15:59:59"));
assert.equal(starts.length,0);
await scheduler.tick(time("2026-12-05T16:00:00"));
await scheduler.idle();
await scheduler.tick(time("2026-12-05T16:00:30"));
await scheduler.idle();
assert.deepEqual(completed, [-101]);
assert.equal(starts.length,1);
pools.set(-101, 40);
await scheduler.tick(time("2026-12-06T16:01:00"));
assert.equal(starts.length,1);
`);
  });

  it("uses the next day's reminder key for a start shortly after midnight", () => {
    check(`
chats.push(-101);
pools.set(-101, 10);
await settings(-101, 5, 1);
const scheduler = createHorseScheduler(bot, async () => {});
await scheduler.tick(time("2026-12-05T23:55:00"));
await scheduler.tick(time("2026-12-05T23:55:30"));
assert.equal(messages.length,1);
assert.ok(messages[0].text.includes(formatTelegramTime(time("2026-12-06T00:05:00"), time("2026-12-05T23:55:00"))));
assert.equal((await kv.get([...getHorseKey(-101,"schedule-reminder"),"2026-12-06"])).value, true);
await scheduler.tick(time("2026-12-06T00:05:00"));
await scheduler.idle();
assert.deepEqual(starts,[{id:-101,date:"2026-12-06"}]);
`);
  });

  it("closes all due banks before serial rendering and resumes an interrupted race", () => {
    check(`
chats.push(-101,-102,-103);
for (const id of chats) {pools.set(id,10); await settings(id,960,id);}
const recovered = {status:"running",id:"recovered",winner:1};
pending.set(-103,recovered);
let active = 0;
let resolveFirst;
const release = new Promise((resolve) => resolveFirst = resolve);
const seen=[];
const scheduler=createHorseScheduler(bot,async(id,race)=>{
  assert.equal(active,0);
  active++;
  assert.equal(starts.length,2);
  seen.push(race.id);
  if(id===-101) await release;
  pending.delete(id);
  pools.set(id,0);
  active--;
});
await scheduler.tick(time("2026-12-05T16:00:00"));
assert.equal(starts.length,2);
await scheduler.tick(time("2026-12-05T16:00:15"));
resolveFirst();
await scheduler.idle();
assert.equal(seen.length,3);
assert.ok(seen.includes("recovered"));
assert.equal(new Set(seen).size,3);
`);
  });
  it("runs a real indexed bank once per scheduled day and leaves new bets for tomorrow", () => {
    check(`
const group = -101;
const seed = async (label) => {
  for (let horseId = 0; horseId < 4; horseId++) {
    await kv.set([...getHorseKey(group,"bet"),label,horseId], {user:11,horseId,amount:10});
  }
  await kv.set(getActiveHorsePoolKey(group),true);
};
await setHorseSchedule(group,960,["setting",1]);
await seed("first");
const results = [];
const scheduler = createHorseScheduler(bot, async (id,race) => {
  const settled = await settleHorseRace(id,race.id,new Uint8Array([1]));
  if (settled) results.push(settled);
});
const firstTime = DateTime.fromISO("2026-12-05T16:00:00",{zone:"UTC+7"}).toMillis();
await scheduler.tick(firstTime);
await scheduler.idle();
assert.equal(results.length,1);
assert.equal(results[0].result.bank,40);
await seed("second");
await scheduler.tick(firstTime+30_000);
await scheduler.idle();
assert.equal(results.length,1);
await scheduler.tick(firstTime+86_400_000);
await scheduler.idle();
assert.equal(results.length,2);
assert.equal(results[1].result.bank,40);
`, `
import assert from "node:assert/strict";
import { DateTime } from "luxon";
import { Bot } from "grammy";
import { kv } from "./src/kv.ts";
import { getHorseKey } from "./src/kvKeyParts.ts";
import { createHorseScheduler, setHorseSchedule } from "./src/horseSchedule.ts";
import {getActiveHorsePoolKey,settleHorseRace} from "./src/horseSettlement.ts";
const bot = new Bot("123:test",{botInfo:{id:123,is_bot:true,first_name:"Test",username:"test_bot"},
  client:{fetch:async()=>{throw Error("Unexpected network access")}}});
`);
  });

  it("keeps a claimed reminder after an ambiguous send failure", () => {
    check(`
chats.push(-101);
pools.set(-101,10);
await settings(-101,960,1);
let sends=0;
bot.api.sendMessage=async()=>{sends++;throw Error("transport timeout");};
const previousError=console.error;
console.error=()=>{};
try {
  const scheduler=createHorseScheduler(bot,async()=>{});
  await scheduler.tick(time("2026-12-05T15:50:00"));
  await scheduler.tick(time("2026-12-05T15:50:15"));
  assert.equal(sends,1);
  assert.equal((await kv.get([...getHorseKey(-101,"schedule-reminder"),"2026-12-05"])).value,true);
} finally {console.error=previousError;}
`);
  });

});
