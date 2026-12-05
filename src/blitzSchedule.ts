import type { KvKey } from "@deno/kv";
import { DateTime } from "luxon";
import { CURRENT_KEY } from "../constants.ts";

export const BLITZ_MOSCOW_TIMES = ["10:00", "12:30", "18:00"] as const;
export const BLITZ_SLOT_WINDOW_MS = 5 * 60 * 1000;
const schedulerIntervalMs = 15 * 1000;
const maxRememberedSlots = 12;

export type DueBlitzSlot = {
  date: string;
  time: (typeof BLITZ_MOSCOW_TIMES)[number];
  receiptKey: KvKey;
};

const slotMinutes = BLITZ_MOSCOW_TIMES.map((time) => {
  const [hour, minute] = time.split(":").map(Number);
  return { minuteOfDay: hour * 60 + minute, time } as const;
});

export const getDueBlitzSlot = (now: number): DueBlitzSlot | null => {
  if (!Number.isFinite(now)) return null;

  const moscow = DateTime.fromMillis(now).setZone("Europe/Moscow");
  const currentMinute = moscow.hour * 60 + moscow.minute;
  const currentTime = currentMinute * 60_000 +
    moscow.second * 1000 + moscow.millisecond;
  const due = slotMinutes.find(({ minuteOfDay }) => {
    const offsetInWindow = currentTime - minuteOfDay * 60_000;
    return offsetInWindow >= 0 && offsetInWindow < BLITZ_SLOT_WINDOW_MS;
  });
  if (!due) return null;

  const date = moscow.toISODate();
  if (!date) return null;

  return {
    date,
    time: due.time,
    receiptKey: [`${CURRENT_KEY}-blitz-daily`, date, due.time],
  };
};

export const createBlitzBroadcastScheduler = (
  run: (slot: DueBlitzSlot, now: number) => Promise<void | boolean>,
) => {
  const completed = new Set<string>();
  const inFlight = new Set<string>();

  const tick = async (now = Date.now()) => {
    const slot = getDueBlitzSlot(now);
    if (!slot) return;

    const slotId = `${slot.date}:${slot.time}`;
    if (completed.has(slotId) || inFlight.has(slotId)) return;

    inFlight.add(slotId);
    try {
      const completedSlot = await run(slot, now);
      if (completedSlot !== false) {
        completed.add(slotId);
        while (completed.size > maxRememberedSlots) {
          const oldest = completed.values().next().value;
          if (oldest === undefined) break;
          completed.delete(oldest);
        }
      }
    } finally {
      inFlight.delete(slotId);
    }
  };

  return { tick };
};

export const startBlitzBroadcastScheduler = (
  run: (slot: DueBlitzSlot, now: number) => Promise<void | boolean>,
): void => {
  const scheduler = createBlitzBroadcastScheduler(run);
  const tick = () => {
    void scheduler.tick().catch((error) =>
      console.error("Could not run scheduled blitz", error)
    );
  };

  tick();
  setInterval(tick, schedulerIntervalMs).unref();
};
