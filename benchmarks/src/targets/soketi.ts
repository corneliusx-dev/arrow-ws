/**
 * The Soketi target: benchmarks Arrow head-to-head against **Soketi**, the
 * open-source Pusher-compatible WebSocket server (built on uWebSockets.js).
 *
 * Soketi speaks the **Pusher protocol**, not Arrow's native one, so this target
 * cannot reuse `@arrow-ws/client`. Rather than pull in `pusher-js` +
 * `pusher-http` (and their Node/Bun build quirks), it hand-rolls the tiny slice
 * of the Pusher protocol the scenarios exercise, over Bun's native `WebSocket`:
 *
 *   - **Subscribe path** (subscribers): open `ws://host:port/app/<key>`, wait for
 *     `pusher:connection_established`, then `pusher:subscribe` to a public
 *     channel and bind incoming events. Kept on Bun's native socket so the
 *     client-side decode cost is comparable to Arrow's own client, not inflated
 *     by a third-party SDK.
 *   - **Publish path** (the scenario's publisher): Pusher has no client→client
 *     broadcast on public channels, so a fan-out is triggered the idiomatic way —
 *     an HMAC-signed `POST /apps/<id>/events`, exactly what a Pusher server SDK
 *     sends. This is the one asymmetry vs the arrow/socketio targets (which
 *     trigger over the publisher's WebSocket); it is the canonical Soketi/Pusher
 *     broadcast path and is called out in the README.
 *
 * Soketi runs as its own process (Node + native uWebSockets.js), spawned here and
 * probed for readiness on its HTTP health endpoint. It is **not** a workspace
 * dependency — install it separately (see README). Override the launch command
 * with `SOKETI_CMD` (default: `npx -y @soketi/soketi start`).
 *
 * Config matches Soketi's built-in default app (verified against Soketi source):
 * id `app-id`, key `app-key`, secret `app-secret`.
 *
 * @packageDocumentation
 */
import { createHash, createHmac } from "node:crypto";
import {
  BENCH_CHANNEL,
  FANOUT_EVENT,
  TRIGGER_EVENT,
  type BenchClient,
  type BenchServer,
  type Target,
} from "../targets.ts";

/** Soketi's built-in default app credentials (Soketi `src/server.ts` defaults). */
const APP_ID = "app-id";
const APP_KEY = "app-key";
const APP_SECRET = "app-secret";
const HOST = "127.0.0.1";
const CONNECT_TIMEOUT_MS = 15_000;
const READY_TIMEOUT_MS = 60_000;

/** How to launch Soketi. Overridable so a global/local install can skip `npx`. */
const LAUNCH_CMD = (process.env.SOKETI_CMD ?? "npx -y @soketi/soketi start").split(/\s+/);

/** Minimal shape of a Pusher wire frame (server→client). */
interface PusherFrame {
  event: string;
  channel?: string;
  /** Pusher encodes event payloads as a JSON *string*. */
  data?: unknown;
}

/** Poll Soketi's HTTP health endpoint until it answers 200 or the deadline passes. */
async function waitForHealth(port: number, proc: { exited: Promise<number> }): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let exited = false;
  void proc.exited.then(() => {
    exited = true;
  });
  while (Date.now() < deadline) {
    if (exited) throw new Error("soketi process exited before becoming ready");
    try {
      const res = await fetch(`http://${HOST}:${port}/`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`soketi did not become ready on :${port} within ${READY_TIMEOUT_MS}ms`);
}

/**
 * Fire a fan-out through Soketi's HTTP events API with a Pusher-signed request —
 * the same auth scheme (`auth_key`/`auth_timestamp`/`body_md5`/HMAC-SHA256
 * signature) a Pusher server SDK uses.
 */
function triggerEvent(port: number, event: string, data: unknown): void {
  const body = JSON.stringify({
    name: event,
    channel: BENCH_CHANNEL,
    data: JSON.stringify(data), // Pusher event payloads travel as a JSON string
  });
  const bodyMd5 = createHash("md5").update(body).digest("hex");
  const params: Record<string, string> = {
    auth_key: APP_KEY,
    auth_timestamp: Math.floor(Date.now() / 1000).toString(),
    auth_version: "1.0",
    body_md5: bodyMd5,
  };
  const path = `/apps/${APP_ID}/events`;
  // Signature is over the sorted query string; values here are all URL-safe.
  const query = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join("&");
  const signature = createHmac("sha256", APP_SECRET).update(`POST\n${path}\n${query}`).digest("hex");
  const url = `http://${HOST}:${port}${path}?${query}&auth_signature=${signature}`;
  void fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  }).catch(() => {
    /* fire-and-forget; dropped triggers surface as undelivered messages in the scenario */
  });
}

export const soketiTarget: Target = {
  name: "soketi",

  async spawnServer(port): Promise<BenchServer> {
    const proc = Bun.spawn(LAUNCH_CMD, {
      env: {
        ...process.env,
        SOKETI_PORT: String(port),
        SOKETI_HOST: HOST,
        SOKETI_DEFAULT_APP_ID: APP_ID,
        SOKETI_DEFAULT_APP_KEY: APP_KEY,
        SOKETI_DEFAULT_APP_SECRET: APP_SECRET,
      },
      stdout: "ignore",
      stderr: "inherit",
    });
    await waitForHealth(port, proc);
    return {
      pid: proc.pid,
      async close() {
        proc.kill();
        await proc.exited;
      },
    };
  },

  connect(port): BenchClient {
    const ws = new WebSocket(
      `ws://${HOST}:${port}/app/${APP_KEY}?protocol=7&client=arrow-bench&version=1.0&flash=false`,
    );

    let open = false;
    let wantsSubscribe = false;
    let subscribed = false;
    const handlers = new Map<string, (data: unknown) => void>();

    /** Subscribe to the (public) benchmark channel once the socket is established. */
    const subscribeIfReady = (): void => {
      if (!open || !wantsSubscribe || subscribed) return;
      subscribed = true;
      ws.send(JSON.stringify({ event: "pusher:subscribe", data: { channel: BENCH_CHANNEL } }));
    };

    const connected = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("soketi connect timeout")), CONNECT_TIMEOUT_MS);
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("soketi connect error"));
      });
      ws.addEventListener("message", (ev: MessageEvent) => {
        let frame: PusherFrame;
        try {
          frame = JSON.parse(String(ev.data)) as PusherFrame;
        } catch {
          return;
        }
        switch (frame.event) {
          case "pusher:connection_established":
            open = true;
            clearTimeout(timer);
            subscribeIfReady();
            resolve();
            return;
          case "pusher:ping":
            ws.send(JSON.stringify({ event: "pusher:pong" }));
            return;
          case "pusher_internal:subscription_succeeded":
          case "pusher:error":
            return;
          default: {
            // Application event: Pusher delivers `data` as a JSON string.
            const handler = handlers.get(frame.event);
            if (!handler) return;
            const payload =
              typeof frame.data === "string" ? safeParse(frame.data) : frame.data;
            handler(payload);
          }
        }
      });
    });

    return {
      connected,
      onMessage: (event, handler) => {
        handlers.set(event, handler);
        // Registering a listener means this client is a subscriber, not the publisher.
        wantsSubscribe = true;
        subscribeIfReady();
      },
      emit: (event, data) => {
        // Public channels have no client→client broadcast; publish via the HTTP API.
        // The scenario's publisher fires TRIGGER_EVENT; Soketi has no trigger handler,
        // so publish directly under the event subscribers listen for.
        const outEvent = event === TRIGGER_EVENT ? FANOUT_EVENT : event;
        triggerEvent(port, outEvent, data);
      },
      close: () => ws.close(),
    };
  },
};

/** JSON.parse that returns the raw string on failure instead of throwing. */
function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
