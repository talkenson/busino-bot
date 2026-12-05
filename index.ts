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
import registerChatMigration from "./src/chatMigration.ts";
import { startHorseScheduler } from "./src/horseSchedule.ts";
import blitz, { startBlitzScheduler } from "./src/intents/blitz.ts";
import registerBlitzGroups from "./src/blitzGroups.ts";

// init
registerChatMigration(bot);
registerBlitzGroups(bot);
runnables(bot);
chat(bot);
channel(bot);
dice(bot);
blitz(bot);
redeemCode(bot);
horses(bot);
// init end

bot.errorHandler = (error) => {
  console.error("Error happened: ", error);
};

logStart();

const startSchedule = () => {
  startHorseScheduler(bot, async (chatId, race) => {
    await runHorseRace(bot, chatId, race);
  });
  startBlitzScheduler(bot);
};

if (IS_PRODUCTION) {
  console.log("Listening on WebHook...");
  const handleUpdate = webhookCallback(bot, "bun");

  Bun.serve({
    async fetch(req) {
      if (req.method === "POST") {
        const url = new URL(req.url);
        if (url.pathname.slice(1) === bot.token) {
          try {
            return await handleUpdate(req);
          } catch (err) {
            console.error(err);
            return new Response(null, { status: 500 });
          }
        }
      }
      return new Response();
    },
  });
  void bot.init()
    .then(startSchedule)
    .catch((error) => console.error("Could not start game schedulers", error));
} else {
  bot.start({ onStart: startSchedule });
}
