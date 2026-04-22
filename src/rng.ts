/**
 * Mulberry32 — simple PRNG
 */
export const createSeededRandom = (seed: number) => {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

export function shuffleArray<T>(_array: T[], getRandom: () => number): T[] {
  let currentIndex = _array.length;
  const array = [..._array];
  while (currentIndex != 0) {
    const randomIndex = Math.floor(getRandom() * currentIndex);
    currentIndex--;
    [array[currentIndex], array[randomIndex]] = [
      array[randomIndex],
      array[currentIndex],
    ];
  }
  return array;
}

export const getRandomFromArray = <Type extends unknown>(
  arr: Type[],
  getRandom = Math.random,
) => arr[Math.floor(getRandom() * arr.length)];

export const getSomeRandomFromArray = <Type extends unknown>(
  arr: Type[],
  count: number,
  getRandom: () => number,
) => {
  const shuffled = shuffleArray([...arr], getRandom);
  const start = Math.floor(getRandom() * (arr.length - count - 1));
  const end = start + count;
  return shuffled.slice(start, end);
};
