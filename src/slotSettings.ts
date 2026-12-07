import { CURRENT_KEY, FREECODE_PROB } from "../constants.ts";
import type { KvKey } from "@deno/kv";
import { kv } from "./kv.ts";
import {
  SLOT_WEEK_LIMIT,
  SLOT_WINDOW_LIMIT,
  type SlotQuotaPolicy,
} from "./slotQuota.ts";

const priceKey = [`${CURRENT_KEY}-settings`, "slot-price"] as const;
const redeemChanceKey = [`${CURRENT_KEY}-settings`, "redeem-chance"] as const;
const quotaPolicyKey = [`${CURRENT_KEY}-settings`, "slot-quota-policy"] as const;
const weekResetKey = [`${CURRENT_KEY}-settings`, "slot-week-reset"] as const;
const allResetKey = [`${CURRENT_KEY}-settings`, "slot-all-reset"] as const;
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

export const getRedeemChance = async () => {
  const { value } = await kv.get<number>(redeemChanceKey);
  return value ?? FREECODE_PROB;
};

export const getSlotQuotaPolicy = async () => {
  const [settings, reset, allReset] = await kv.getMany<[QuotaSettings, boolean, boolean]>([
    quotaPolicyKey,
    weekResetKey,
    allResetKey,
  ]);
  const policy: SlotQuotaPolicy = {
    ...(settings.value ?? defaultPolicy),
    weekResetVersion: reset.versionstamp,
    allResetVersion: allReset.versionstamp,
  };
  return { policy, hasOverride: settings.value !== null, checks: [settings, reset, allReset] };
};

const writeSetting = async (key: KvKey, value: unknown, receiptKey?: KvKey) => {
  const operation = kv.atomic();
  if (receiptKey) {
    const receipt = await kv.get<boolean>(receiptKey);
    if (receipt.value) return false;
    operation.check(receipt).set(receiptKey, true);
  }
  if (value === null) operation.delete(key);
  else operation.set(key, value);
  return (await operation.commit()).ok;
};

export const resetAllSlotWeeks = (receiptKey?: KvKey) =>
  writeSetting(weekResetKey, true, receiptKey);

export const resetAllSlotQuotas = (receiptKey?: KvKey): Promise<boolean> =>
  writeSetting(allResetKey, true, receiptKey);

export const setSlotQuotaPolicy = (policy: QuotaSettings | null, receiptKey?: KvKey) =>
  writeSetting(quotaPolicyKey, policy, receiptKey);

export const setSlotPrice = (price: number | null, receiptKey?: KvKey) =>
  writeSetting(priceKey, price, receiptKey);

export const setRedeemChance = (probability: number, receiptKey?: KvKey) =>
  writeSetting(redeemChanceKey, probability, receiptKey);
