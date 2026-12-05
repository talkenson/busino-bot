import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const setup = `
import assert from "node:assert/strict";
import { kv } from "./src/kv.ts";
import {
  BLITZ_DURATION_MS, reserveBlitz, openBlitz, cancelBlitzDraft,
  recordBlitzAnswer, listPendingBlitzIds, finishBlitz, markBlitzPublished, claimBlitzFallback,
} from "./src/blitz.ts";
import {getUserKey} from "./src/kvKeyParts.ts";
const now = 1_800_000_000_000;
const question = {question:"Сколько будет два плюс два?", options:["3","4","5"], correctIndex:1, prize:15};
const reserve = async (group, receipt) => {
  const reserved = await reserveBlitz(group, 999, question, ["test-receipts", receipt], now);
  assert.equal(reserved.status, "reserved");
  return reserved;
};
`;

const check = (scenario: string, database = "") => {
  const result = Bun.spawnSync([process.execPath, "-e", setup + scenario + "\nkv.close();"], {
    cwd: import.meta.dir + "/..",
    env: {
      ...process.env,
      BOT_TOKEN: "123:test",
      DENOKV_HOST: database,
      CURRENT_KEY: "blitz-test",
      IS_PRODUCTION: "false",
    },
  });
  expect(result.stdout.toString() + result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
};

describe("blitz", () => {
  it("remembers a published queue question per group across broadcast retries", () => {
    check(`
const queuedId = "queued-question";
const first = await reserveBlitz(-201,999,question,["test-receipts",1],now,queuedId);
assert.equal(first.status,"reserved");
await openBlitz(first.id,-201,1,now);
await recordBlitzAnswer(first.id,-201,11,"Player",1,now+1);
await finishBlitz(first.id,now+BLITZ_DURATION_MS);
await markBlitzPublished(first.id);
const retry = await reserveBlitz(-201,999,question,["test-receipts",2],now+600000,queuedId);
assert.equal(retry.status,"already_posted");
assert.equal((await kv.get(getUserKey(-201,11))).value.coins,115);
const another = await reserveBlitz(-202,999,question,["test-receipts",3],now+600000,queuedId);
assert.equal(another.status,"reserved");
await cancelBlitzDraft(another.id);
const afterFailure = await reserveBlitz(-202,999,question,["test-receipts",4],now+600001,queuedId);
assert.equal(afterFailure.status,"reserved");
`);
  });

  it("accepts only a first answer and awards once after forty seconds", () => {
    check(`
const reserved = await reserve(-101, 1);
assert.equal(await openBlitz(reserved.id, -101, 10, now), true);
assert.equal((await reserveBlitz(-101,999,question,["test-receipts",1],now)).status,"duplicate");
assert.equal((await reserveBlitz(-101,999,question,["test-receipts",2],now)).status,"busy");
assert.equal(await recordBlitzAnswer(reserved.id,-101,999,"Author",1,now+1), "author");
assert.equal(await recordBlitzAnswer(reserved.id,-102,11,"Player",1,now+1), "invalid");
const answers = await Promise.all([
  recordBlitzAnswer(reserved.id,-101,11,"Player",1,now+1),
  recordBlitzAnswer(reserved.id,-101,11,"Player",1,now+1),
]);
assert.deepEqual(answers.sort(), ["accepted","already"]);
assert.equal(await recordBlitzAnswer(reserved.id,-101,11,"Player",0,now+2), "already");
assert.equal(await recordBlitzAnswer(reserved.id,-101,12,"Late",1,now+BLITZ_DURATION_MS), "closed");
assert.equal(await finishBlitz(reserved.id, now+BLITZ_DURATION_MS-1),null);
assert.equal((await kv.get(getUserKey(-101,11))).value,null);
const results = await Promise.all([
  finishBlitz(reserved.id,now+BLITZ_DURATION_MS),
  finishBlitz(reserved.id,now+BLITZ_DURATION_MS),
]);
assert.deepEqual(results[0],results[1]);
assert.equal(results[0].winner.id,11);
assert.equal(results[0].correctCount,1);
assert.equal((await kv.get(getUserKey(-101,11))).value.coins,115);
assert.deepEqual(await listPendingBlitzIds(),[reserved.id]);
await markBlitzPublished(reserved.id);
assert.deepEqual(await listPendingBlitzIds(),[]);
await finishBlitz(reserved.id,now+BLITZ_DURATION_MS+1);
assert.equal((await kv.get(getUserKey(-101,11))).value.coins,115);
await reserve(-101,3);
`);
  });

  it("releases the group when a prize would overflow the stored balance", () => {
    check(`
const reserved=await reserve(-110,1);
await openBlitz(reserved.id,-110,10,now);
await kv.set(getUserKey(-110,11),{displayName:"Player",coins:Number.MAX_SAFE_INTEGER,lastSpinDayUtc:null});
await recordBlitzAnswer(reserved.id,-110,11,"Player",1,now+1);
const result=await finishBlitz(reserved.id,now+BLITZ_DURATION_MS);
assert.equal(result.correctCount,1);
assert.equal(result.winner,undefined);
assert.equal((await kv.get(getUserKey(-110,11))).value.coins,Number.MAX_SAFE_INTEGER);
await reserve(-110,2);
`);
  });

  it("allows only one worker to send a standalone result at a time", () => {
    check(`
const reserved=await reserve(-111,1);
await openBlitz(reserved.id,-111,10,now);
const deadline=now+BLITZ_DURATION_MS;
await finishBlitz(reserved.id,deadline);
assert.deepEqual((await Promise.all([
  claimBlitzFallback(reserved.id,deadline),
  claimBlitzFallback(reserved.id,deadline),
])).sort(), [false,true]);
assert.equal(await claimBlitzFallback(reserved.id,deadline+60_000),true);
await markBlitzPublished(reserved.id);
assert.equal(await claimBlitzFallback(reserved.id,deadline+120_000),false);
`);
  });

  it("preserves player quotas and migrates a question with its group", () => {
    check(`
import {Bot} from "grammy";
import registerMigration from "./src/chatMigration.ts";
const reserved = await reserve(-201, 1);
assert.equal(await openBlitz(reserved.id,-201,10,now),true);
const quota={windowStartedAt:now,windowUsed:4,weekStartedAt:now,weekUsed:12,bonusExpiresAt:[now+100000]};
await kv.set(getUserKey(-201,11),{
  displayName:"Player",coins:50,lastSpinDayUtc:now,lastTaxDayUtc:now,slotQuota:quota,
});
const bot=new Bot("123:test",{botInfo:{id:123,is_bot:true,first_name:"Test",username:"test_bot"},
  client:{fetch:async()=>{throw Error("Unexpected network access")}}});
registerMigration(bot);
await bot.handleUpdate({update_id:1,message:{message_id:1,date:1,
  chat:{id:-100201,type:"supergroup",title:"Test"},from:{id:11,is_bot:false,first_name:"Player"},
  migrate_from_chat_id:-201}});
assert.equal(await recordBlitzAnswer(reserved.id,-100201,11,"Player",1,now+1), "accepted");
const result=await finishBlitz(reserved.id,now+BLITZ_DURATION_MS);
assert.equal(result.chatId,-201);
const saved=(await kv.get(getUserKey(-201,11))).value;
assert.equal(saved.coins,65);
assert.equal(saved.lastSpinDayUtc,now);
assert.deepEqual(saved.slotQuota,quota);
assert.equal((await kv.get(getUserKey(-100201,11))).value,null);
`);
  });

  it("recovers an early callback and cleans an unpublished draft", () => {
    check(`
const reserved = await reserve(-301, 1);
assert.equal(await recordBlitzAnswer(reserved.id,-301,11,"Wrong",0,now+1,{id:20,publishedAt:now}),"accepted");
assert.equal(await openBlitz(reserved.id,-301,20,now),true);
assert.equal(await openBlitz(reserved.id,-301,21,now),false);
const result=await finishBlitz(reserved.id,now+BLITZ_DURATION_MS);
assert.equal(result.correctCount,0);
assert.equal(result.winner,undefined);
assert.equal((await kv.get(getUserKey(-301,11))).value,null);
const draft=await reserve(-302,2);
assert.equal(await finishBlitz(draft.id,now+6*60000),null);
assert.ok(!(await listPendingBlitzIds()).includes(draft.id));
await reserve(-302,3);
const cancelled=await reserve(-303,4);
await cancelBlitzDraft(cancelled.id);
assert.equal(await openBlitz(cancelled.id,-303,10,now),false);
await reserve(-303,5);
`);
  });

  it("resumes a frozen question from native SQLite without duplicating its prize", () => {
    const directory = mkdtempSync(join(tmpdir(), "busino-blitz-"));
    const database = join(directory, "state.sqlite");
    try {
      check(`
const reserved=await reserve(-401,1);
await openBlitz(reserved.id,-401,10,now);
await recordBlitzAnswer(reserved.id,-401,11,"Player",1,now+1);
const atomic=kv.atomic.bind(kv);
let writes=0;
kv.atomic=()=>{
  const operation=atomic();
  const commit=operation.commit.bind(operation);
  operation.commit=async()=>{
    if (++writes===2) throw Error("Injected interruption before award");
    return commit();
  };
  return operation;
};
await assert.rejects(()=>finishBlitz(reserved.id,now+BLITZ_DURATION_MS),/Injected interruption/);
assert.equal((await kv.get(getUserKey(-401,11))).value,null);
`, database);
      check(`
const [id]=await listPendingBlitzIds();
assert.ok(id);
const result=await finishBlitz(id,now+BLITZ_DURATION_MS+10000);
assert.equal(result.winner.id,11);
assert.equal((await kv.get(getUserKey(-401,11))).value.coins,115);
await finishBlitz(id,now+BLITZ_DURATION_MS+20000);
assert.equal((await kv.get(getUserKey(-401,11))).value.coins,115);
`, database);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
