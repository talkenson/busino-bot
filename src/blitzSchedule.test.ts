import { describe, expect, it } from "bun:test";
import { DateTime } from "luxon";
import { CURRENT_KEY } from "../constants.ts";
import {
  BLITZ_SLOT_WINDOW_MS,
  createBlitzBroadcastScheduler,
  getDueBlitzSlot,
} from "./blitzSchedule.ts";

const moscowTime = (date: string, time: string) =>
  DateTime.fromISO(`${date}T${time}`, { zone: "Europe/Moscow" }).toMillis();

describe("blitz schedule", () => {
  it("uses Moscow dates across the UTC day boundary and returns a stable receipt key", () => {
    const slot = getDueBlitzSlot(moscowTime("2026-12-05", "10:00"));

    expect(slot).toEqual({
      date: "2026-12-05",
      time: "10:00",
      receiptKey: [`${CURRENT_KEY}-blitz-daily`, "2026-12-05", "10:00"],
    });
    expect(getDueBlitzSlot(moscowTime("2026-12-05", "12:30"))?.time).toBe("12:30");
    expect(getDueBlitzSlot(moscowTime("2026-12-05", "18:00"))?.time).toBe("18:00");
    expect(getDueBlitzSlot(moscowTime("2026-12-05", "23:59"))).toBeNull();
    expect(
      DateTime.fromMillis(moscowTime("2026-12-05", "10:00"))
        .setZone("UTC")
        .toISODate(),
    ).toBe("2026-12-05");
    expect(
      DateTime.fromMillis(moscowTime("2026-12-05", "10:00"))
        .setZone("UTC")
        .toFormat("HH:mm"),
    ).toBe("07:00");
  });

  it("accepts only the first five minutes and skips missed slots", () => {
    const start = moscowTime("2026-12-05", "10:00");

    expect(getDueBlitzSlot(start)?.time).toBe("10:00");
    expect(getDueBlitzSlot(start + BLITZ_SLOT_WINDOW_MS - 1)?.time).toBe("10:00");
    expect(getDueBlitzSlot(start + BLITZ_SLOT_WINDOW_MS)).toBeNull();
    expect(getDueBlitzSlot(start + 60 * 60 * 1000)).toBeNull();
  });

  it("runs a due slot once even if ticks overlap", async () => {
    const start = moscowTime("2026-12-05", "12:30");
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let calls = 0;
    const scheduler = createBlitzBroadcastScheduler(async () => {
      calls++;
      await wait;
    });

    const first = scheduler.tick(start);
    const overlapping = scheduler.tick(start + 1000);
    finish();
    await Promise.all([first, overlapping]);
    await scheduler.tick(start + 2000);

    expect(calls).toBe(1);
  });

  it("retries a slot after a busy queue or a transient error", async () => {
    const start = moscowTime("2026-12-05", "18:00");
    let calls = 0;
    const scheduler = createBlitzBroadcastScheduler(async () => {
      calls++;
      if (calls === 1) return false;
      if (calls === 2) throw new Error("temporary failure");
    });

    await scheduler.tick(start);
    expect(calls).toBe(1);
    await expect(scheduler.tick(start + 1000)).rejects.toThrow("temporary failure");
    expect(calls).toBe(2);
    await scheduler.tick(start + 2000);
    await scheduler.tick(start + 3000);
    expect(calls).toBe(3);
  });
});
