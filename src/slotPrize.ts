import { match, P } from "ts-pattern";

export const STICKERS = ["bar", "cherry", "lemon", "seven"] as const;
export const STAKE_PRICE = [1, 1, 2, 3];

export const getMaxFrequency = (arr: number[]) => {
  const map = new Map<number, number>();
  const rolls: number[] = [];
  for (const item of arr) {
    const count = map.get(item) ?? 0;
    map.set(item, count + 1);
    rolls.push(item);
  }
  const maxVal = Math.max(...map.values());
  const maxKey =
    [...map.entries()].find(([, val]) => val === maxVal)?.[0] ?? arr[0];
  return [maxKey, maxVal, rolls] as const;
};

export const getRollsSum = (rolls: number[]) =>
  rolls.reduce((acc, v) => (acc += STAKE_PRICE[v] ?? 0), 0);

export const getPrize = (
  maxFrequent: number,
  maxFrequency: number,
  rolls: number[],
  isRedeem: boolean = false,
) =>
  isRedeem
    ? match([STICKERS[maxFrequent], maxFrequency])
        .with(["seven", 3], () => 150)
        .with(["lemon", 3], () => 70)
        .with(["cherry", 3], () => 50)
        .with(["bar", 3], () => 45)
        .with(["seven", 2], () => 30 + getRollsSum(rolls) * 4)
        .with(["lemon", 2], () => 20 + getRollsSum(rolls) * 4)
        .with([P._, 2], () => 15 + getRollsSum(rolls) * 4)
        .otherwise(() => getRollsSum(rolls))
    : match([STICKERS[maxFrequent], maxFrequency])
        .with(["seven", 3], () => 77)
        .with(["lemon", 3], () => 30)
        .with(["cherry", 3], () => 23)
        .with(["bar", 3], () => 21)
        .with(["seven", 2], () => 10 + getRollsSum(rolls))
        .with(["lemon", 2], () => 6 + getRollsSum(rolls))
        .with([P._, 2], () => 4 + getRollsSum(rolls))
        .otherwise(() => getRollsSum(rolls) - 3);
