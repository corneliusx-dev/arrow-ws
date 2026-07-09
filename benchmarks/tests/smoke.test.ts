import { test, expect, describe } from "bun:test";
import { arrowTarget } from "../src/targets/arrow.ts";
import { socketioTarget } from "../src/targets/socketio.ts";
import { connectStorm } from "../src/scenarios/connect-storm.ts";
import { broadcastLatency } from "../src/scenarios/broadcast-latency.ts";

// Tiny runs — just enough to prove the harness spawns a server, connects real
// clients, and measures delivery. Not a benchmark; correctness of the rig itself.

describe("harness smoke — arrow", () => {
  test("connect-storm opens every connection", async () => {
    const result = await connectStorm(arrowTarget, { connections: 10, port: 4510 });
    expect(result.connected).toBe(10);
    expect(result.failed).toBe(0);
  }, 20_000);

  test("broadcast-latency delivers to every subscriber each round", async () => {
    const result = await broadcastLatency(arrowTarget, {
      subscribers: 5,
      rounds: 3,
      port: 4511,
    });
    expect(result.delivered).toBe(15);
    expect(result.latencyMs.count).toBe(15);
    expect(result.latencyMs.p50).toBeGreaterThanOrEqual(0);
  }, 20_000);
});

describe("harness smoke — socketio", () => {
  test("broadcast-latency delivers to every subscriber each round", async () => {
    const result = await broadcastLatency(socketioTarget, {
      subscribers: 5,
      rounds: 3,
      port: 4512,
    });
    expect(result.delivered).toBe(15);
    expect(result.latencyMs.count).toBe(15);
  }, 20_000);
});
