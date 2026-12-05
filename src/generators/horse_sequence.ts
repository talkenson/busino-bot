import { random, round } from "./utils.ts";

export type Stakes = Record<number, number>;
export type Koefs = Record<number, number>;

export const getKs = (stakes: Stakes) => {
  const sum = Object.values(stakes).reduce<number>(
    (acc, stake) => acc + stake,
    0,
  );

  const ks = Object.fromEntries(
    Object.entries(stakes).map(([key, value]) => {
      return [
        key,
        Math.floor(((sum - value) / (1.1 * value)) * 1000) / 1000 + 1,
      ];
    }),
  );
  return ks;
};

// places generator
export const genPlaces = (horseCount: number) => {
  const array = new Uint8Array(1);
  crypto.getRandomValues(array);
  return array[0] % horseCount;
};

// median time / distance / vel
const baseVelocity = 0.3;
const maxDeviation = 0.3 * baseVelocity;
const distance = 100;

const createDataSeries = (
  distance: number,
  velocity: number,
  deviation: number,
  getRandom: () => number,
) => {
  let prevSpeed = velocity;
  let sum = velocity;
  const series: number[] = [velocity];
  while (sum < distance) {
    const newSpeed = Math.min(
      velocity + deviation,
      Math.max(
        velocity - deviation,
        round(prevSpeed + (getRandom() - 0.5) * 2 * deviation, 3),
      ),
    );
    sum += newSpeed;
    series.push(newSpeed);
    prevSpeed = newSpeed;
  }

  return series;
};

/** Fractional simulation step at which the horse crosses the finish line. */
export const getFinishTime = (series: number[]): number => {
  let position = 0;
  for (let step = 0; step < series.length; step++) {
    const speed = series[step];
    if (position + speed >= distance) {
      return step + (distance - position) / speed;
    }
    position += speed;
  }
  return Infinity;
};

export const createSpeeds = (
  horsesCount: number,
  winnerPosition: number,
  getRandom = random,
) => {
  const serieses = Array.from({ length: horsesCount }, () =>
    createDataSeries(distance, baseVelocity, maxDeviation, getRandom),
  );
  const actualWinnerId = serieses
    .map((series, id) => ({ finish: getFinishTime(series), id }))
    .toSorted((first, second) => first.finish - second.finish)[0].id;

  const tempSeries = serieses[actualWinnerId];
  serieses[actualWinnerId] = serieses[winnerPosition];
  serieses[winnerPosition] = tempSeries;

  // Give the winner a visible finish even when two trajectories cross within one frame.
  const firstLosingStep = Math.ceil(getFinishTime(tempSeries)) + 8;
  for (let id = 0; id < serieses.length; id++) {
    if (id === winnerPosition) continue;
    const finishStep = Math.floor(getFinishTime(serieses[id]));
    const delay = Math.max(0, firstLosingStep - finishStep);
    if (delay > 0) serieses[id] = [...Array<number>(delay).fill(0), ...serieses[id]];
  }
  return serieses;
};

// drawing frame-by-frame
// gif building

if (import.meta.main) {
  console.log("Horses");
  const winner = genPlaces(4);
  console.log(winner);
  const stakes = {
    0: 1,
    1: 10000,
    2: 1,
    3: 1,
  };
  const ks = getKs(stakes);
  console.log(stakes, ks);
  console.log(createSpeeds(4, winner).map((s) => s.length));
}
