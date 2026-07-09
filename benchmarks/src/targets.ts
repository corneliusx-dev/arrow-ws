/**
 * The pluggable "target" abstraction: each real-time system under test (Arrow,
 * Socket.io) exposes the same shape so scenarios stay system-agnostic.
 *
 * Every target runs its **server in a dedicated subprocess**, so memory and CPU
 * are measured for the server alone — the load generator lives in this process
 * and can't skew them. That split is also exactly how the publishable run works:
 * server on one box, generators on others.
 *
 * @packageDocumentation
 */

/** A running server subprocess under test. */
export interface BenchServer {
  /** OS process id — used to sample the server's memory. */
  readonly pid: number;
  /** Kill the server and wait for it to exit. */
  close(): Promise<void>;
}

/** One load-generator connection, in each system's own native client. */
export interface BenchClient {
  /** Resolves when the socket is open, rejects if it never connects. */
  readonly connected: Promise<void>;
  /** Subscribe to a server-sent event on the benchmark channel. */
  onMessage(event: string, handler: (data: unknown) => void): void;
  /** Fire an event to the server. */
  emit(event: string, data: unknown): void;
  /** Close this connection. */
  close(): void;
}

/** A real-time system under test. */
export interface Target {
  /** Display name, e.g. `"arrow"` or `"socketio"`. */
  readonly name: string;
  /** Start the server on `port` in a subprocess; resolves once it is accepting. */
  spawnServer(port: number): Promise<BenchServer>;
  /** Open one client connection to a server on `port`. */
  connect(port: number): BenchClient;
}

/** The benchmark channel/namespace name every target uses. */
export const BENCH_CHANNEL = "bench";
/** Event a publisher fires to trigger a fan-out. */
export const TRIGGER_EVENT = "broadcast:trigger";
/** Event the server fans out to subscribers. */
export const FANOUT_EVENT = "broadcast:msg";

/** Payload carried through a fan-out round; `t0` is the publish time (perf clock). */
export interface FanoutPayload {
  seq: number;
  t0: number;
}

/**
 * Spawn a Bun server entry script and wait until it prints `ready`.
 *
 * @param scriptPath - Absolute path to the server entry `.ts`.
 * @param port - Port to pass as argv and `$PORT`.
 * @param readyTimeoutMs - How long to wait for the ready line.
 */
export async function spawnBunServer(
  scriptPath: string,
  port: number,
  readyTimeoutMs = 15_000,
): Promise<BenchServer> {
  const proc = Bun.spawn(["bun", scriptPath, String(port)], {
    stdout: "pipe",
    stderr: "inherit",
    env: { ...process.env, PORT: String(port) },
  });

  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  const deadline = Date.now() + readyTimeoutMs;

  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const read = reader.read();
    const timed = new Promise<{ value?: Uint8Array; done: boolean }>((resolve) =>
      setTimeout(() => resolve({ done: false }), remaining),
    );
    const { value, done } = await Promise.race([read, timed]);
    if (done) break;
    if (value) {
      buffered += decoder.decode(value);
      if (buffered.includes("ready")) {
        reader.releaseLock();
        return {
          pid: proc.pid,
          async close() {
            proc.kill();
            await proc.exited;
          },
        };
      }
    }
  }

  reader.releaseLock();
  proc.kill();
  throw new Error(`server did not become ready within ${readyTimeoutMs}ms`);
}
