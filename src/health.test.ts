import { describe, expect, it } from "bun:test";
import { createHealthCheck } from "./health.ts";

describe("health check", () => {
  it("requires application readiness and access to storage", async () => {
    let ready = false;
    let calls = 0;
    let available = true;
    const check = createHealthCheck(() => ready, async () => {
      calls++;
      if (!available) throw new Error("storage unavailable");
    });

    expect((await check()).status).toBe(503);
    expect(calls).toBe(0);
    ready = true;
    expect((await check()).status).toBe(200);
    available = false;
    expect((await check()).status).toBe(503);
    available = true;
    expect((await check()).status).toBe(200);
  });

  it("bounds probe time without piling up storage requests", async () => {
    let calls = 0;
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => { finish = resolve; });
    const check = createHealthCheck(() => true, () => {
      calls++;
      return slow;
    }, 5);

    const responses = await Promise.all([check(), check()]);
    expect(responses.map((response) => response.status)).toEqual([503, 503]);
    expect(calls).toBe(1);
    finish();
    expect((await check()).status).toBe(200);
  });
});
