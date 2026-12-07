process.env.DENO_KV_ACCESS_TOKEN = Bun.env.DENOKV_ACCESS_TOKEN;

export const IS_PRODUCTION = Bun.env.IS_PRODUCTION === "true";

export const BOT_TOKEN = (() => {
  const token = Bun.env.BOT_TOKEN;
  if (!token || token.length === 0) {
    console.error("No bot token found");
    process.exit(1);
  }
  return token;
})();

export const DENOKV_HOST = process.env.DENOKV_HOST ?? "http://localhost:4512";

export const CURRENT_KEY = Bun.env.CURRENT_KEY ?? "busino-dev";

export const CASINO_DICE = "🎰";

export const FREECODE_PROB = Number(Bun.env.FREECODE_PROB ?? 0.08);

const configuredAdmins = [...new Set((Bun.env.ADMINS ?? "").split(",").map((id) => id.trim()).filter(Boolean))];
export const BOT_OWNER_ID = Bun.env.BOT_OWNER_ID?.trim() ||
  (configuredAdmins.length === 1 ? configuredAdmins[0] : undefined);
export const ADMINS = BOT_OWNER_ID && !configuredAdmins.includes(BOT_OWNER_ID)
  ? [...configuredAdmins, BOT_OWNER_ID]
  : configuredAdmins;

export const CAPTCHA_ITEMS = Number(Bun.env.CAPTCHA_ITEMS ?? "5");

export const DAYS_OF_INACTIVITY_TO_HIDE_IN_TOP = Number(
  Bun.env.DAYS_OF_INACTIVITY_TO_HIDE_IN_TOP ?? "3",
);
