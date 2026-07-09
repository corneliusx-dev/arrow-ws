/**
 * The adapter layer — Arrow's seam for horizontal scaling.
 *
 * A single Arrow server keeps all room membership and fan-out in process. To run
 * several servers behind a load balancer and still have `ctx.to(room).emit(...)`
 * and `ctx.broadcast(...)` reach sockets connected to *other* servers, the emit
 * must be propagated across the fleet. That propagation is the adapter's only
 * job.
 *
 * Two implementations ship with Arrow:
 *
 * - {@link createMemoryAdapter} — the default. A no-op: a single server talks to
 *   nobody, so nothing is published and nothing is received.
 * - {@link createRedisAdapter} — publishes every locally-originated fan-out to a
 *   Redis pub/sub channel and delivers fan-outs from peer servers to local
 *   sockets, giving multi-server deployments the same emit semantics as one box.
 *
 * Room membership itself stays local to each server (a socket is only ever
 * connected to one). The adapter carries *messages*, not membership: server A
 * publishes "deliver this frame to room `r1`", and each peer applies it to
 * whichever of its own sockets are in `r1`.
 *
 * @packageDocumentation
 */

import type { WireMessage } from "@arrow-ws/shared";

/**
 * A single cross-server delivery instruction: an already-built {@link WireMessage}
 * plus the set of local sockets a receiving server should hand it to.
 *
 * - `scope: "room"` — deliver to members of `roomId` on `channel`.
 * - `scope: "channel"` — deliver to every socket (a channel broadcast). The
 *   originating server has already excluded the sender from its *local* delivery;
 *   peer servers hold no sender, so they deliver to all of their sockets.
 */
export type ServerFanout =
  | {
      readonly scope: "room";
      /** Channel the emit targeted. */
      readonly channel: string;
      /** Room whose members should receive the frame. */
      readonly roomId: string;
      /** The frame to deliver, exactly as it goes on the wire. */
      readonly frame: WireMessage;
    }
  | {
      readonly scope: "channel";
      /** Channel being broadcast to. */
      readonly channel: string;
      /** The frame to deliver, exactly as it goes on the wire. */
      readonly frame: WireMessage;
    };

/**
 * Applies a {@link ServerFanout} that arrived from a peer server to *this*
 * server's local sockets. Handed to the adapter by {@link Adapter.bind}.
 *
 * Implementations must deliver locally only — they must **not** re-publish, or a
 * message would loop around the fleet forever.
 */
export type FanoutDelivery = (fanout: ServerFanout) => void;

/**
 * The pluggable transport that spreads room/broadcast emits across a fleet of
 * Arrow servers. Pass one as {@link ServerOptions.adapter}; when omitted the
 * server uses {@link createMemoryAdapter}.
 *
 * Lifecycle: {@link bind} is called once as the server starts, {@link publish}
 * on every locally-originated room or channel emit, and {@link close} when the
 * server shuts down.
 */
export interface Adapter {
  /**
   * Wire the adapter to the server. Called once during `listen()`.
   *
   * @param deliver - Applies a peer's fan-out to local sockets. The adapter
   *   calls this for every message it receives from another server.
   * @returns Optionally a promise; the server does not block startup on it, so a
   *   slow connection (e.g. Redis) will not delay accepting sockets.
   */
  bind(deliver: FanoutDelivery): void | Promise<void>;

  /**
   * Propagate a locally-originated fan-out to every peer server. Called after the
   * originating server has already delivered the frame to its own sockets, so an
   * implementation should never deliver back to the local server.
   *
   * @param fanout - The room or channel emit to broadcast across the fleet.
   */
  publish(fanout: ServerFanout): void;

  /** Release any resources (connections, subscriptions). Called on server close. */
  close(): void | Promise<void>;
}
