import { describe, expect, it } from "bun:test";

const setup = `
import assert from "node:assert/strict";
import {Bot} from "grammy";
import {CURRENT_KEY} from "./constants.ts";
import {kv} from "./src/kv.ts";
import registerMigration from "./src/chatMigration.ts";
import registerGroups, {listBlitzGroupIds} from "./src/blitzGroups.ts";
import {getUserKey} from "./src/kvKeyParts.ts";
import {getChatDataKey,getChatNotificationKey} from "./src/keys.ts";
const botInfo={id:123,is_bot:true,first_name:"Test",username:"test_bot"};
const bot=new Bot("123:test",{botInfo,client:{fetch:async()=>{throw Error("Unexpected network access")}}});
registerMigration(bot);
registerGroups(bot);
let sequence=0;
const chat=(id,type=id<0?"group":"private")=>({id,type,title:"Test",first_name:"Test"});
const message=async(id,type,data={})=>{
  const updateId=++sequence;
  await bot.handleUpdate({update_id:updateId,message:{message_id:updateId,date:100,
    chat:chat(id,type),from:{id:11,is_bot:false,first_name:"Player"},text:"hello",...data}});
};
const member=async(id,status,date=100)=>{
  const updateId=++sequence;
  await bot.handleUpdate({update_id:updateId,my_chat_member:{chat:chat(id),date,
    from:{id:11,is_bot:false,first_name:"Player"},
    old_chat_member:{status:"member",user:botInfo},
    new_chat_member:{status,user:botInfo}}});
};
const recordKey=(id)=>[CURRENT_KEY+"-blitz-groups",String(id)];
`;

const check = (scenario: string) => {
  const result = Bun.spawnSync([process.execPath, "-e", setup + scenario + "\nkv.close();"], {
    cwd: import.meta.dir + "/..",
    env: {
      ...process.env,
      BOT_TOKEN: "123:test",
      DENOKV_HOST: "",
      CURRENT_KEY: "blitz-group-test",
      IS_PRODUCTION: "false",
    },
  });
  expect(result.stdout.toString() + result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
};

describe("blitz groups", () => {
  it("registers group traffic once and excludes private chats and channels", () => {
    check(`
await message(-101,"group");
const before=await kv.get(recordKey(-101));
await message(-101,"group");
assert.deepEqual(await kv.get(recordKey(-101)),before);
await message(-102,"supergroup");
await message(11,"private");
await message(-999,"channel");
assert.deepEqual((await listBlitzGroupIds()).sort((a,b)=>a-b),[-102,-101]);
`);
  });

  it("discovers legacy groups while an explicit removal overrides old player data", () => {
    check(`
await kv.set(getChatDataKey(-201),{name:"Registered group"});
await kv.set(getChatNotificationKey(-201),false);
await kv.set(getUserKey(-202,11),{coins:100});
await kv.set(getUserKey(11,11),{coins:100});
await kv.set([CURRENT_KEY,"old-global-user"],{coins:100});
assert.deepEqual((await listBlitzGroupIds()).sort((a,b)=>a-b),[-202,-201]);
await member(-202,"left");
await message(-202,"group");
assert.deepEqual(await listBlitzGroupIds(),[-201]);
await member(-202,"member",101);
assert.deepEqual((await listBlitzGroupIds()).sort((a,b)=>a-b),[-202,-201]);
await member(-202,"left",100);
assert.deepEqual((await listBlitzGroupIds()).sort((a,b)=>a-b),[-202,-201]);
`);
  });

  it("deduplicates migrated groups and ignores removal from their former address", () => {
    check(`
const oldId=-301,newId=-100301;
await message(oldId,"group");
await kv.set(getChatDataKey(oldId),{name:"Registered group"});
await kv.set(getUserKey(oldId,11),{coins:460});
await message(newId,"supergroup",{migrate_from_chat_id:oldId,text:undefined});
await message(newId,"supergroup");
await member(oldId,"left",101);
assert.deepEqual(await listBlitzGroupIds(),[newId]);
await member(newId,"kicked",102);
assert.deepEqual(await listBlitzGroupIds(),[]);
await member(oldId,"member",103);
assert.deepEqual(await listBlitzGroupIds(),[]);
await member(newId,"member",104);
assert.deepEqual(await listBlitzGroupIds(),[newId]);
`);
  });

  it("does not apply the former group's removal to a later migrated address", () => {
    check(`
await member(-401,"left");
await kv.set(getUserKey(-401,11),{coins:460});
assert.deepEqual(await listBlitzGroupIds(),[]);
await message(-100401,"supergroup",{migrate_from_chat_id:-401,text:undefined});
assert.deepEqual(await listBlitzGroupIds(),[-100401]);
`);
  });
});
