import { CURRENT_KEY, DICE_COST } from "../constants.ts";
import { getGasTax } from "./gasTax.ts";
import { kv } from "./kv.ts";

const priceKey = [`${CURRENT_KEY}-settings`, "slot-price"] as const;

export const parseSlotPrice = (input: string): number | undefined => {
  const price = Number(input);
  if (/^\d+$/.test(input) && Number.isSafeInteger(price) && price > 0) {
    return price;
  }
};

const configuredPrice = Bun.env.SLOT_SPIN_PRICE?.trim();
const defaultPrice = configuredPrice
  ? parseSlotPrice(configuredPrice)
  : DICE_COST + getGasTax(DICE_COST);

if (defaultPrice === undefined) {
  throw new Error("SLOT_SPIN_PRICE must be a positive whole number of coins");
}

export const getSlotPrice = async () => {
  const { value } = await kv.get<number>(priceKey);
  return value === null
    ? { price: defaultPrice, source: configuredPrice ? ".env" : "по умолчанию" }
    : { price: value, source: "из /run price" };
};

export const setSlotPrice = async (price: number | null) => {
  if (price === null) {
    await kv.delete(priceKey);
  } else {
    await kv.set(priceKey, price);
  }
};
