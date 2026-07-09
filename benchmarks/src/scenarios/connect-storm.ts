/**
 * Connection-storm scenario — the "how many concurrent connections can one server
 * hold" question behind Arrow's headline capacity claim.
 *
 * Ramps up to `connections` simultaneous clients in batches, records how many
 * open successfully and how long the ramp takes, then samples the server's
 * resident memory while every connection is still held open.
 *
 * @packageDocumentation
 */
import { sampleRssMb } from "../metrics.ts";
import type { BenchClient, Target } from "../targets.ts";

export interface ConnectStormOptions {
  /** Total concurrent connections to open. */
  connections: number;
  /** Port for the server subprocess. */
  port: number;
  /** How many connections to open per batch (limits open-file churn). */
  batchSize?: number;
}

export interface ConnectStormResult {
  target: string;
  attempted: number;
  connected: number;
  failed: number;
  /** Wall-clock time to open every connection, in milliseconds. */
  rampMs: number;
  /** Server resident memory while all connections are held (MiB), or null. */
  rssMb: number | null;
  /** Server memory per open connection (KiB), or null. */
  rssPerConnKb: number | null;
}

export async function connectStorm(
  target: Target,
  options: ConnectStormOptions,
): Promise<ConnectStormResult> {
  const { connections, port, batchSize = 250 } = options;
  const server = await target.spawnServer(port);
  const clients: BenchClient[] = [];
  let connected = 0;
  let failed = 0;

  const start = performance.now();
  try {
    for (let i = 0; i < connections; i += batchSize) {
      const upto = Math.min(i + batchSize, connections);
      const pending: Promise<void>[] = [];
      for (let j = i; j < upto; j++) {
        const client = target.connect(port);
        clients.push(client);
        pending.push(
          client.connected.then(
            () => {
              connected++;
            },
            () => {
              failed++;
            },
          ),
        );
      }
      await Promise.all(pending);
    }
    const rampMs = performance.now() - start;

    // Let the server settle, then sample memory with every socket still open.
    await new Promise((r) => setTimeout(r, 250));
    const rssMb = await sampleRssMb(server.pid);

    return {
      target: target.name,
      attempted: connections,
      connected,
      failed,
      rampMs,
      rssMb,
      rssPerConnKb: rssMb !== null && connected > 0 ? (rssMb * 1024) / connected : null,
    };
  } finally {
    for (const client of clients) {
      try {
        client.close();
      } catch {
        /* ignore */
      }
    }
    await server.close();
  }
}
