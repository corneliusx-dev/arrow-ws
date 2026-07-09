/**
 * Broadcast fan-out scenario — the "how fast does one message reach everyone"
 * question behind Arrow's fan-out claims.
 *
 * `subscribers` clients connect and listen. A separate publisher fires `rounds`
 * trigger events; the server fans each out to all subscribers (excluding the
 * publisher). Every subscriber stamps its receive time against the publish time
 * carried in the payload, giving end-to-end delivery latency. Because the whole
 * harness runs on one machine, the publish and receive timestamps come from the
 * same `performance.now()` clock, so the delta is meaningful without clock sync.
 *
 * Reported: latency percentiles (p50/p95/p99) and delivered messages per second.
 *
 * @packageDocumentation
 */
import { Histogram, type Stats } from "../metrics.ts";
import {
  FANOUT_EVENT,
  TRIGGER_EVENT,
  type BenchClient,
  type FanoutPayload,
  type Target,
} from "../targets.ts";

export interface BroadcastLatencyOptions {
  /** Number of subscriber connections. */
  subscribers: number;
  /** Number of fan-out rounds (each delivers one message to every subscriber). */
  rounds: number;
  /** Port for the server subprocess. */
  port: number;
  /** Max wait for a single round to fully deliver before counting drops. */
  roundTimeoutMs?: number;
}

export interface BroadcastLatencyResult {
  target: string;
  subscribers: number;
  rounds: number;
  /** Total messages that should have been delivered (`subscribers * rounds`). */
  expected: number;
  /** Total messages actually delivered. */
  delivered: number;
  /** End-to-end delivery latency stats, in milliseconds. */
  latencyMs: Stats;
  /** Delivered messages per second across the whole run. */
  msgsPerSec: number;
}

export async function broadcastLatency(
  target: Target,
  options: BroadcastLatencyOptions,
): Promise<BroadcastLatencyResult> {
  const { subscribers, rounds, port, roundTimeoutMs = 5_000 } = options;
  const server = await target.spawnServer(port);
  const subs: BenchClient[] = [];
  const histogram = new Histogram();
  let delivered = 0;

  // Tracks completion of the round currently in flight.
  let awaiting = 0;
  let finishRound: (() => void) | null = null;

  try {
    // Connect all subscribers and wire their receive handlers.
    for (let i = 0; i < subscribers; i++) {
      const client = target.connect(port);
      subs.push(client);
      client.onMessage(FANOUT_EVENT, (data) => {
        const payload = data as FanoutPayload;
        histogram.record(performance.now() - payload.t0);
        delivered++;
        awaiting--;
        if (awaiting <= 0 && finishRound) finishRound();
      });
    }
    await Promise.all(subs.map((c) => c.connected));

    // A dedicated publisher; its broadcasts reach every subscriber but not itself.
    const publisher = target.connect(port);
    await publisher.connected;

    // Small settle so every subscription is registered server-side.
    await new Promise((r) => setTimeout(r, 200));

    const runStart = performance.now();
    for (let seq = 0; seq < rounds; seq++) {
      await new Promise<void>((resolve) => {
        awaiting = subscribers;
        let done = false;
        const complete = () => {
          if (done) return;
          done = true;
          finishRound = null;
          resolve();
        };
        finishRound = complete;
        publisher.emit(TRIGGER_EVENT, { seq, t0: performance.now() } satisfies FanoutPayload);
        // Don't hang forever if some deliveries are dropped under load.
        setTimeout(complete, roundTimeoutMs);
      });
    }
    const runMs = performance.now() - runStart;

    publisher.close();

    return {
      target: target.name,
      subscribers,
      rounds,
      expected: subscribers * rounds,
      delivered,
      latencyMs: histogram.stats(),
      msgsPerSec: runMs > 0 ? delivered / (runMs / 1000) : 0,
    };
  } finally {
    for (const client of subs) {
      try {
        client.close();
      } catch {
        /* ignore */
      }
    }
    await server.close();
  }
}
