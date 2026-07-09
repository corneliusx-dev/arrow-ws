/**
 * The Redis adapter — horizontal scaling for Arrow.
 *
 * @packageDocumentation
 */

import { RedisClient } from "bun";
import type { Adapter, FanoutDelivery, ServerFanout } from "./types.ts";

/**
 * The slice of a Redis client the adapter actually uses: publish/subscribe and
 * teardown. Bun's native {@link RedisClient} satisfies this structurally, and so
 * can a test double — so you can inject your own clients without depending on any
 * concrete type.
 */
export interface RedisPubSub {
  /** Publish `message` to `channel`. */
  publish(channel: string, message: string): Promise<number> | number;
  /**
   * Subscribe to `channel`, invoking `listener(message, channel)` on each
   * message. A subscribed Redis connection cannot run ordinary commands, which is
   * why the adapter keeps publishing and subscribing on separate clients.
   */
  subscribe(
    channel: string,
    listener: (message: string, channel: string) => void,
  ): Promise<number> | Promise<void> | number | void;
  /** Stop receiving messages on `channel`. */
  unsubscribe(channel: string): Promise<void> | void;
  /** Close the underlying connection. */
  close(): void;
}

/**
 * Options for {@link createRedisAdapter}.
 */
export interface RedisAdapterOptions {
  /**
   * Redis/Valkey connection URL, e.g. `"redis://localhost:6379"`. Ignored when
   * {@link pub} and {@link sub} are both supplied. Defaults to Bun's own default
   * (`$REDIS_URL` / `$VALKEY_URL`, else `valkey://localhost:6379`).
   */
  url?: string;
  /**
   * Pub/sub channel every Arrow server in the fleet shares. Servers only reach
   * each other if they use the same name. Defaults to `"arrow:fanout"`.
   */
  channel?: string;
  /**
   * Client used to publish fan-outs. Provide your own (e.g. a shared, pooled
   * client) to reuse a connection; otherwise one is created from {@link url}.
   */
  pub?: RedisPubSub;
  /**
   * Client used to receive fan-outs. Must be **separate** from {@link pub}: a
   * subscribed Redis connection can no longer publish. Created from {@link url}
   * when omitted.
   */
  sub?: RedisPubSub;
  /**
   * Called when a publish fails or an inbound frame cannot be parsed. Defaults to
   * logging with `console.error`.
   */
  onError?: (error: unknown) => void;
}

/**
 * The envelope put on the Redis channel. `origin` lets a server recognise and
 * drop the echo of its own publishes (pub/sub fans a message out to every
 * subscriber, including the publisher's own subscription).
 */
interface FanoutEnvelope {
  /** Id of the server that published this fan-out. */
  readonly origin: string;
  /** The delivery instruction to apply on receiving servers. */
  readonly fanout: ServerFanout;
}

/**
 * Create a Redis-backed {@link Adapter} for running Arrow across multiple servers.
 *
 * Every `ctx.to(room).emit(...)` and `ctx.broadcast(...)` is delivered to local
 * sockets *and* published to a shared Redis pub/sub channel; each peer server
 * receives it and delivers to its own matching sockets. The result: room and
 * broadcast emits behave identically whether your clients landed on one server or
 * spread across fifty behind a load balancer.
 *
 * Built on Bun's native Redis client, so the core library keeps its zero-runtime-
 * dependency promise — there is no `npm install` beyond Bun itself. Point every
 * server at the same Redis instance and the same {@link RedisAdapterOptions.channel}:
 *
 * @example
 * ```ts
 * import { createServer, createRedisAdapter } from "@arrow-ws/server";
 *
 * const app = createServer({
 *   port: 3000,
 *   adapter: createRedisAdapter({ url: "redis://localhost:6379" }),
 * });
 * // ...channels, middleware...
 * app.listen();
 * ```
 *
 * @remarks
 * The adapter propagates *messages*, not room membership or presence: `onJoin` /
 * `onLeave` hooks and presence still fire per server, for the sockets on that
 * server. Cross-fleet presence is a separate concern from message fan-out.
 *
 * @param options - Connection URL, channel name, injected clients, error hook.
 * @returns An {@link Adapter} ready to pass as `createServer({ adapter })`.
 */
export function createRedisAdapter(options: RedisAdapterOptions = {}): Adapter {
  const channel = options.channel ?? "arrow:fanout";
  const onError = options.onError ?? ((err: unknown) => console.error("[arrow] redis adapter:", err));

  // A subscribed connection can't publish, so publishing and subscribing each get
  // their own client. Only clients we create are ours to close.
  const pub = options.pub ?? new RedisClient(options.url);
  const sub = options.sub ?? new RedisClient(options.url);
  const ownsPub = options.pub === undefined;
  const ownsSub = options.sub === undefined;

  // Distinguishes our own publishes (which pub/sub echoes back to us) from a
  // genuine peer's, so we never re-deliver a message this server originated.
  const origin = crypto.randomUUID();

  let deliver: FanoutDelivery | undefined;

  return {
    bind(fanoutDelivery: FanoutDelivery): Promise<void> {
      deliver = fanoutDelivery;
      return Promise.resolve(
        sub.subscribe(channel, (raw) => {
          let envelope: FanoutEnvelope;
          try {
            envelope = JSON.parse(raw) as FanoutEnvelope;
          } catch (err) {
            onError(err);
            return;
          }
          // Ignore the echo of our own publish; peers only.
          if (envelope.origin === origin) return;
          deliver?.(envelope.fanout);
        }),
      ).then(() => undefined);
    },

    publish(fanout: ServerFanout): void {
      const envelope: FanoutEnvelope = { origin, fanout };
      let payload: string;
      try {
        payload = JSON.stringify(envelope);
      } catch (err) {
        // A non-serializable emit payload (e.g. a BigInt) — surface it, don't crash.
        onError(err);
        return;
      }
      // Fire-and-forget: an emit shouldn't block on the round-trip to Redis.
      Promise.resolve(pub.publish(channel, payload)).catch(onError);
    },

    async close(): Promise<void> {
      try {
        await sub.unsubscribe(channel);
      } catch (err) {
        onError(err);
      }
      if (ownsSub) sub.close();
      if (ownsPub) pub.close();
    },
  };
}
