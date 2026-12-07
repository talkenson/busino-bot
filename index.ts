import { webhookCallback } from "grammy";
import { IS_PRODUCTION } from "./constants.ts";
import { logStart } from "./src/general.ts";
import { bot } from "./src/bot.ts";
import dice from "./src/intents/dice.ts";
import redeemCode from "./src/intents/redeemCode.ts";
import horses, { runHorseRace } from "./src/intents/horses.ts";
import channel from "./src/intents/channel.ts";
import chat from "./src/intents/chat.ts";
import runnables from "./src/intents/runnables.ts";
import admin from "./src/intents/admin.ts";
import registerChatMigration from "./src/chatMigration.ts";
import { startHorseScheduler } from "./src/horseSchedule.ts";
import { startHorseResultPublisher } from "./src/horseResultOutbox.ts";
import blitz, { startBlitzScheduler } from "./src/intents/blitz.ts";
import registerBlitzGroups from "./src/blitzGroups.ts";
import { kv } from "./src/kv.ts";
import { createHealthCheck } from "./src/health.ts";
import { startSlotResetMassGifts } from "./src/slotResetMassGift.ts";
import horseAuction, { startHorseAuctionPublisher } from "./src/intents/horseAuction.ts";

// init
registerChatMigration(bot);
registerBlitzGroups(bot);
admin(bot);
runnables(bot);
chat(bot);
channel(bot);
dice(bot);
blitz(bot);
redeemCode(bot);
horses(bot);
horseAuction(bot);
// init end

bot.errorHandler = (error) => {
  console.error("Error happened: ", error);
};

logStart();

let ready = false;
const startSchedule = () => {
  startHorseScheduler(bot, async (chatId, race) => {
    await runHorseRace(bot, chatId, race);
  });
  startHorseResultPublisher(bot);
  startBlitzScheduler(bot);
  startSlotResetMassGifts();
  startHorseAuctionPublisher(bot);
  ready = true;
};

const healthPort = Bun.env.HEALTH_PORT === undefined
  ? undefined
  : Number(Bun.env.HEALTH_PORT);
if (healthPort !== undefined &&
    (!Number.isInteger(healthPort) || healthPort < 1 || healthPort > 65535)
) {
  throw new Error("HEALTH_PORT must be a valid TCP port");
}
const handleUpdate = IS_PRODUCTION ? webhookCallback(bot, "bun") : undefined;
if (IS_PRODUCTION || healthPort !== undefined) {
  const checkHealth = createHealthCheck(() => ready, () => kv.get(["health-probe"]));
  Bun.serve({
    port: healthPort,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (req.method === "GET" && pathname === "/healthz") {
        return await checkHealth();
      }
      if (handleUpdate && req.method === "POST" && pathname.slice(1) === bot.token) {
        try {
          return await handleUpdate(req);
        } catch (err) {
          console.error(err);
          return new Response(null, { status: 500 });
        }
      }
      return new Response();
    },
  });
}

const start = IS_PRODUCTION
  ? bot.init().then(startSchedule)
  : bot.start({ onStart: startSchedule });
void start.catch((error) => {
  ready = false;
  console.error("Could not start bot", error);
  process.exit(1);
});
