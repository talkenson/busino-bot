import { CURRENT_KEY } from "../constants.ts";
import { kv } from "./kv.ts";
import {
  SLOT_WEEK_LIMIT,
  SLOT_WINDOW_LIMIT,
  type SlotQuotaPolicy,
} from "./slotQuota.ts";

const priceKey = [`${CURRENT_KEY}-settings`, "slot-price"] as const;
const quotaPolicyKey = [`${CURRENT_KEY}-settings`, "slot-quota-policy"] as const;
const weekResetKey = [`${CURRENT_KEY}-settings`, "slot-week-reset"] as const;
type QuotaSettings = Pick<SlotQuotaPolicy, "windowLimit" | "weekLimit">;

export const parsePositiveInteger = (input: string): number | undefined => {
  const value = Number(input);
  if (/^\d+$/.test(input) && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
};

const readDefault = (name: string, fallback: number): number => {
  const input = Bun.env[name]?.trim();
  if (!input) return fallback;

  const value = parsePositiveInteger(input);
  if (value === undefined) {
    throw new Error(`${name} must be a positive whole number`);
  }
  return value;
};

const defaultPrice = readDefault("SLOT_SPIN_PRICE", 9);
const priceFromEnv = Boolean(Bun.env.SLOT_SPIN_PRICE?.trim());
const defaultPolicy: QuotaSettings = {
  windowLimit: readDefault("SLOT_WINDOW_LIMIT", SLOT_WINDOW_LIMIT),
  weekLimit: readDefault("SLOT_WEEK_LIMIT", SLOT_WEEK_LIMIT),
};

export const getSlotPrice = async () => {
  const { value } = await kv.get<number>(priceKey);
  return value === null
    ? { price: defaultPrice, source: priceFromEnv ? ".env" : "по умолчанию" }
    : { price: value, source: "из /run price" };
};

export const getSlotQuotaPolicy = async () => {
  const [settings, reset] = await kv.getMany<[QuotaSettings, boolean]>([
    quotaPolicyKey,
    weekResetKey,
  ]);
  const policy: SlotQuotaPolicy = {
    ...(settings.value ?? defaultPolicy),
    weekResetVersion: reset.versionstamp,
  };
  return { policy, hasOverride: settings.value !== null, checks: [settings, reset] };
};

export const resetAllSlotWeeks = async () => {
  await kv.set(weekResetKey, true);
};

export const setSlotQuotaPolicy = async (policy: QuotaSettings | null) => {
  if (policy === null) {
    await kv.delete(quotaPolicyKey);
  } else {
    await kv.set(quotaPolicyKey, policy);
  }
};

export const setSlotPrice = async (price: number | null) => {
  if (price === null) {
    await kv.delete(priceKey);
  } else {
    await kv.set(priceKey, price);
  }
};
