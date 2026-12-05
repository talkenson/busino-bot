export const STICKERS = ["bar", "cherry", "lemon", "seven"] as const;
export const STAKE_PRICE = [1, 1, 2, 3];
export const TRIPLE_PAYOUTS = [15, 21, 33, 77] as const;
export const PAIR_BONUSES = [3, 3, 5, 8] as const;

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
) => {
  const sum = getRollsSum(rolls);
  if (maxFrequency === 3) return TRIPLE_PAYOUTS[maxFrequent] ?? sum;
  if (maxFrequency === 2) return (PAIR_BONUSES[maxFrequent] ?? PAIR_BONUSES[0]) + sum;
  return sum;
};
