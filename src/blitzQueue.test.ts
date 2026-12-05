import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const setup = `
import assert from "node:assert/strict";
import {kv} from "./src/kv.ts";
import {
  validateBlitzQueueQuestion, enqueueBlitzQuestions, enqueueFromBlitzForm,
  peekBlitzQueue, claimBlitzQuestion, finishBlitzQueueClaim,
} from "./src/blitzQueue.ts";
const question = (number) => ({question:"Вопрос " + number,options:["Первый","Второй"],correctIndex:1});
const now = 1_800_000_000_000;
`;

const check = (scenario: string, database = "") => {
  const result = Bun.spawnSync([process.execPath, "-e", setup + scenario + "\nkv.close();"], {
    cwd: import.meta.dir + "/..",
    env: {
      ...process.env,
      BOT_TOKEN: "123:test",
      DENOKV_HOST: database,
      CURRENT_KEY: "blitz-queue-test",
      IS_PRODUCTION: "false",
    },
  });
  expect(result.stdout.toString() + result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
};

describe("blitz queue", () => {
  it("normalizes imported questions and rejects unsafe text and indexes", () => {
    check(`
assert.deepEqual(validateBlitzQueueQuestion({
 question:"  Вопрос  ",options:[" Первый ","Второй "],correctIndex:1,
}),{question:"Вопрос",options:["Первый","Второй"],correctIndex:1});
for(const input of [
 null,[],{}, {question:"Q",options:["A","A"],correctIndex:0},
 {question:"Q",options:["A","B"],correctIndex:2},
 {question:"Q",options:["A","B"],correctIndex:0.5},
 {question:"Q",options:["A",4],correctIndex:0},
 {question:"Q",options:["A"," "],correctIndex:0},
 {question:"X".repeat(3800),options:["A","B"],correctIndex:0},
 {question:"Q",options:Array.from({length:20},(_,i)=>"Я".repeat(1000)+i),correctIndex:0},
]) assert.throws(()=>validateBlitzQueueQuestion(input));
`);
  });

  it("keeps FIFO order and deduplicates a large native SQLite import", () => {
    const directory = mkdtempSync(join(tmpdir(), "busino-blitz-queue-"));
    try {
      const database = join(directory, "queue.sqlite");
      check(`
const questions=Array.from({length:350},(_,index)=>question(index));
const input = questions.flatMap((item,index)=>index % 8===0?[item,item]:[item]);
assert.deepEqual(await enqueueBlitzQuestions(input),{added:350,duplicates:44});
assert.deepEqual(await enqueueBlitzQuestions(questions),{added:0,duplicates:350});
for(let index=0;index<350;index++){
 assert.deepEqual(await peekBlitzQueue(),question(index));
 const claim=await claimBlitzQuestion(["updates",index],now);
 assert.equal(claim.status,"claimed");
 assert.deepEqual(claim.question,question(index));
 await finishBlitzQueueClaim(claim.id,claim.token,true);
}
assert.equal(await peekBlitzQueue(),null);
assert.deepEqual(await enqueueBlitzQuestions(questions),{added:0,duplicates:350});
`, database);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("consumes a form atomically and allows one concurrent claim", () => {
    check(`
const formKey=["form",999];
await kv.set(formKey,{id:"draft",status:"answer"});
const form=await kv.get(formKey);
const results=await Promise.all([
 enqueueFromBlitzForm(question(1),form),
 enqueueFromBlitzForm({...question(1),correctIndex:0},form),
]);
assert.deepEqual(results.sort(),["queued","stale"]);
assert.equal((await kv.get(formKey)).value,null);
const claims=await Promise.all([
 claimBlitzQuestion(["updates",1],now),
 claimBlitzQuestion(["updates",2],now),
]);
assert.deepEqual(claims.map(result=>result.status).sort(),["busy","claimed"]);
const selected=claims.find(result=>result.status==="claimed");
await finishBlitzQueueClaim(selected.id,selected.token,false);
assert.notEqual(await peekBlitzQueue(),null);
const next=await claimBlitzQuestion(["updates",3],now);
assert.equal(next.status,"claimed");
await finishBlitzQueueClaim(next.id,next.token,true);
await kv.set(formKey,{id:"duplicate"});
const duplicateForm=await kv.get(formKey);
assert.equal(await enqueueFromBlitzForm(next.question,duplicateForm),"duplicate");
assert.equal((await kv.get(formKey)).value,null);
assert.equal(await peekBlitzQueue(),null);
`);
  });

  it("retries overlapping batch imports without losing or repeating questions", () => {
    check(`
const results=await Promise.all([
 enqueueBlitzQuestions(Array.from({length:25},(_,index)=>question(index))),
 enqueueBlitzQuestions(Array.from({length:25},(_,index)=>question(index+10))),
]);
assert.equal(results.reduce((sum,result)=>sum+result.added,0),35);
assert.equal(results.reduce((sum,result)=>sum+result.duplicates,0),15);
const received=new Set();
for(let index=0;index<35;index++){
 const claim=await claimBlitzQuestion(["updates",index],now);
 assert.equal(claim.status,"claimed");
 assert.ok(!received.has(claim.question.question));
 received.add(claim.question.question);
 await finishBlitzQueueClaim(claim.id,claim.token,true);
}
assert.equal(received.size,35);
assert.equal(await peekBlitzQueue(),null);
`);
  });

  it("recovers an expired lease across processes and rejects an old finisher", () => {
    const directory = mkdtempSync(join(tmpdir(), "busino-blitz-claim-"));
    try {
      const database = join(directory, "queue.sqlite");
      check(`
await enqueueBlitzQuestions([question(1),question(2)]);
const claim=await claimBlitzQuestion(["updates",1],now);
assert.equal(claim.status,"claimed");
await kv.set(["previous-claim"],claim);
`, database);
      check(`
const original=(await kv.get(["previous-claim"])).value;
assert.equal((await claimBlitzQuestion(["updates",1],now)).status,"duplicate");
assert.equal((await claimBlitzQuestion(["updates",2],now+1)).status,"busy");
const recovered=await claimBlitzQuestion(["updates",3],now+300_000);
assert.equal(recovered.status,"claimed");
assert.equal(recovered.id,original.id);
assert.notEqual(recovered.token,original.token);
await finishBlitzQueueClaim(original.id,original.token,true);
assert.deepEqual(await peekBlitzQueue(),question(1));
assert.equal((await claimBlitzQuestion(["updates",4],now+300_001)).status,"busy");
await finishBlitzQueueClaim(recovered.id,recovered.token,true);
assert.deepEqual(await peekBlitzQueue(),question(2));
`, database);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
