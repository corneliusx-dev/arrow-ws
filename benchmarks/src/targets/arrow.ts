/**
 * The Arrow target: spawns the Arrow server and connects with the real
 * `@arrow-ws/client`, so the benchmark measures the actual client + wire protocol
 * a user would run — not a stripped-down socket.
 *
 * @packageDocumentation
 */
import { createClient } from "@arrow-ws/client";
import {
  BENCH_CHANNEL,
  spawnBunServer,
  type BenchClient,
  type Target,
} from "../targets.ts";

const SERVER_SCRIPT = `${import.meta.dir}/../servers/arrow.server.ts`;
const CONNECT_TIMEOUT_MS = 15_000;

export const arrowTarget: Target = {
  name: "arrow",

  spawnServer(port) {
    return spawnBunServer(SERVER_SCRIPT, port);
  },

  connect(port): BenchClient {
    // reconnect: false — a benchmark wants a failed connection to surface as a
    // failure, not silently retry and skew connect timings.
    const client = createClient(`ws://localhost:${port}`, { reconnect: false });
    const channel = client.channel(BENCH_CHANNEL);

    const connected = new Promise<void>((resolve, reject) => {
      const offConnected = client.on("connected", () => {
        offConnected();
        resolve();
      });
      const timer = setTimeout(() => reject(new Error("arrow connect timeout")), CONNECT_TIMEOUT_MS);
      void timer;
    });

    return {
      connected,
      onMessage: (event, handler) => {
        channel.on(event, handler);
      },
      emit: (event, data) => {
        channel.emit(event, data);
      },
      close: () => client.disconnect(),
    };
  },
};
