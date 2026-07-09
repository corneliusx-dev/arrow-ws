/**
 * @arrow-ws/server — the Arrow WebSocket server.
 *
 * Built directly on `Bun.serve` with zero runtime dependencies. Start a server
 * in two lines, define typed channels, add async middleware, and target rooms
 * with `ctx.to(room).emit(...)`.
 *
 * @example
 * ```ts
 * import { createServer } from "@arrow-ws/server";
 *
 * const app = createServer({ port: 3000 });
 *
 * app.use(async (ctx, next) => {
 *   const token = ctx.headers.get("authorization");
 *   if (!token) return ctx.reject(401, "Unauthorized");
 *   ctx.state.userId = await verifyToken(token);
 *   await next();
 * });
 *
 * const chat = app.channel<ChatEvents>("chat");
 *
 * chat.on("message:send", (ctx, data) => {
 *   ctx.to(data.roomId).emit("message:new", {
 *     text: data.text,
 *     from: ctx.state.userId,
 *     at: new Date(),
 *   });
 * });
 *
 * app.listen(() => console.log("⚡ Arrow running on :3000"));
 * ```
 *
 * @packageDocumentation
 */

import type { ServerWebSocket } from "bun";
import {
  createMessage,
  decode,
  encode,
  type WireMessage,
} from "@arrow-ws/shared";
import { createMemoryAdapter } from "./adapters/memory.ts";
import type { Adapter, ServerFanout } from "./adapters/types.ts";

export { createMemoryAdapter } from "./adapters/memory.ts";
export { createRedisAdapter } from "./adapters/redis.ts";
export type {
  RedisAdapterOptions,
  RedisPubSub,
} from "./adapters/redis.ts";
export type { Adapter, ServerFanout, FanoutDelivery } from "./adapters/types.ts";

/**
 * A map from event name to its payload type. Defined once in a shared file and
 * passed as the generic to {@link ArrowServer.channel} on the server and to the
 * matching client channel, giving end-to-end type safety with no casting.
 *
 * @example
 * ```ts
 * type ChatEvents = {
 *   "message:send": { text: string; roomId: string };
 *   "message:new": { text: string; from: string; at: Date };
 * };
 * ```
 */
export type EventMap = Record<string, unknown>;

/**
 * The per-connection state bag. Middleware populates it (e.g. `ctx.state.userId`)
 * and every message handler on that connection sees the same object.
 *
 * Defaults to an open record; pass your own shape as the {@link createServer}
 * generic for a typed `ctx.state`.
 */
export type ConnectionState = Record<string, unknown>;

/**
 * Emits a typed event to a set of sockets (a room, a broadcast, or a single
 * socket). Returned by {@link MessageContext.to}.
 *
 * @typeParam TEvents - The channel's {@link EventMap}.
 */
export interface Emitter<TEvents extends EventMap> {
  /**
   * Send `event` with `data` to every socket in this target set.
   *
   * @param event - An event name from `TEvents`.
   * @param data - The payload, typed as `TEvents[event]`.
   */
  emit<K extends keyof TEvents & string>(event: K, data: TEvents[K]): void;
}

/**
 * The context passed to connection middleware, one per incoming upgrade request.
 *
 * Middleware runs before the socket is accepted, so this is where you
 * authenticate the request and seed {@link ConnectionState}. Call
 * {@link ConnectionContext.reject} to refuse the connection.
 *
 * @typeParam State - The shape of {@link ConnectionContext.state}.
 */
export interface ConnectionContext<State extends ConnectionState> {
  /** Headers of the HTTP upgrade request (read-only view). */
  readonly headers: Headers;
  /** Parsed URL of the upgrade request, including query string. */
  readonly url: URL;
  /** Mutable per-connection state, shared with every later message handler. */
  state: State;
  /**
   * Refuse the connection with an HTTP status and message. Aborts the middleware
   * chain immediately — no further middleware runs and the socket is never
   * opened.
   *
   * @param code - HTTP status code, e.g. `401`.
   * @param message - Optional reason returned in the response body.
   * @returns Never returns normally; throws internally to unwind the chain.
   */
  reject(code: number, message?: string): never;
}

/**
 * The context passed to every channel message handler.
 *
 * Provides the sender's {@link ConnectionState} plus the four ways to send
 * messages back out: {@link to} (a room), {@link broadcast} (the whole channel),
 * {@link emit} (just the sender), and {@link reply} (an RPC response).
 *
 * @typeParam TEvents - The channel's {@link EventMap}.
 * @typeParam State - The connection state shape.
 */
export interface MessageContext<TEvents extends EventMap, State extends ConnectionState> {
  /** The state seeded by middleware for the connection this message came from. */
  readonly state: State;
  /** Stable id of the socket that sent this message. */
  readonly socketId: string;
  /** Name of the channel this handler belongs to. */
  readonly channel: string;
  /** Room the message was scoped to, if any (from the frame's `roomId`). */
  readonly roomId: string | undefined;

  /**
   * Target a room within this channel. Chain `.emit(...)` to send.
   *
   * @param roomId - The room to target.
   * @returns An {@link Emitter} scoped to every socket currently in that room.
   * @example `ctx.to("room-1").emit("message:new", payload)`
   */
  to(roomId: string): Emitter<TEvents>;

  /**
   * Send an event to every socket on this channel **except the sender**.
   *
   * @param event - An event name from `TEvents`.
   * @param data - The payload, typed as `TEvents[event]`.
   */
  broadcast<K extends keyof TEvents & string>(event: K, data: TEvents[K]): void;

  /**
   * Send an event back to **only the sender** of the current message.
   *
   * @param event - An event name from `TEvents`.
   * @param data - The payload, typed as `TEvents[event]`.
   */
  emit<K extends keyof TEvents & string>(event: K, data: TEvents[K]): void;

  /**
   * Reply to an RPC {@link WireMessage} of type `request`. The response is
   * correlated back to the caller's awaited `request()` via the frame's
   * `requestId`. No-op if the current message was not a request.
   *
   * A handler may instead simply `return` a value — the server auto-replies with
   * it — but `reply` lets you respond before the handler finishes.
   *
   * @param data - The response payload delivered to the caller.
   */
  reply(data: unknown): void;
}

/**
 * A channel message handler. Receives the {@link MessageContext} and the typed
 * payload. May return a value (or a promise of one) to auto-reply when invoked
 * over RPC.
 *
 * @typeParam TEvents - The channel's {@link EventMap}.
 * @typeParam State - The connection state shape.
 * @typeParam K - The specific event key this handler is bound to.
 */
export type MessageHandler<
  TEvents extends EventMap,
  State extends ConnectionState,
  K extends keyof TEvents & string,
> = (ctx: MessageContext<TEvents, State>, data: TEvents[K]) => unknown | Promise<unknown>;

/**
 * Context passed to {@link ServerChannel.onJoin} / {@link ServerChannel.onLeave}
 * hooks when a socket joins or leaves a room.
 *
 * @typeParam State - The connection state shape.
 */
export interface RoomLifecycleContext<State extends ConnectionState> {
  /** State of the connection that joined or left. */
  readonly state: State;
  /** Id of the socket that joined or left. */
  readonly socketId: string;
  /** The channel the room belongs to. */
  readonly channel: string;
  /** The room that was joined or left. */
  readonly roomId: string;
}

/** A room lifecycle hook. @see {@link ServerChannel.onJoin} */
export type RoomLifecycleHook<State extends ConnectionState> = (
  ctx: RoomLifecycleContext<State>,
) => void | Promise<void>;

/**
 * A middleware function in the connection chain. Call `next()` to continue, or
 * `ctx.reject(...)` to refuse the connection.
 *
 * @typeParam State - The connection state shape.
 */
export type Middleware<State extends ConnectionState> = (
  ctx: ConnectionContext<State>,
  next: () => Promise<void>,
) => void | Promise<void>;

/**
 * A typed channel registered on the server. Register message handlers with
 * {@link on} and observe room membership with {@link onJoin}/{@link onLeave}.
 *
 * @typeParam TEvents - The channel's {@link EventMap}.
 * @typeParam State - The connection state shape.
 */
export interface ServerChannel<TEvents extends EventMap, State extends ConnectionState> {
  /**
   * Handle an incoming `event` or `request` for the given event name.
   *
   * A channel has one handler per event; registering again replaces the previous
   * handler.
   *
   * @param event - An event name from `TEvents`.
   * @param handler - Invoked with the {@link MessageContext} and typed payload.
   * @returns This channel, for chaining.
   */
  on<K extends keyof TEvents & string>(
    event: K,
    handler: MessageHandler<TEvents, State, K>,
  ): this;

  /**
   * Register a hook fired whenever a socket joins a room on this channel.
   *
   * @param hook - Invoked with a {@link RoomLifecycleContext}.
   * @returns This channel, for chaining.
   */
  onJoin(hook: RoomLifecycleHook<State>): this;

  /**
   * Register a hook fired whenever a socket leaves a room on this channel —
   * explicitly via `leave`, or implicitly when the socket disconnects.
   *
   * @param hook - Invoked with a {@link RoomLifecycleContext}.
   * @returns This channel, for chaining.
   */
  onLeave(hook: RoomLifecycleHook<State>): this;
}

/**
 * Options for {@link createServer}.
 */
export interface ServerOptions {
  /** TCP port to listen on. Defaults to `3000`. */
  port?: number;
  /** Hostname to bind. Defaults to `0.0.0.0` (all interfaces). */
  hostname?: string;
  /**
   * Cross-server fan-out adapter. Defaults to {@link createMemoryAdapter} — a
   * single-server no-op. Pass {@link createRedisAdapter} to make room and
   * broadcast emits reach sockets connected to other servers in a horizontally
   * scaled deployment.
   */
  adapter?: Adapter;
}

/**
 * The Arrow server handle returned by {@link createServer}. Register middleware
 * and channels, then call {@link listen}.
 *
 * @typeParam State - The shape of per-connection {@link ConnectionState}.
 */
export interface ArrowServer<State extends ConnectionState> {
  /**
   * Add a middleware to the connection chain. Middleware runs in registration
   * order for every incoming upgrade, before the socket is accepted.
   *
   * @param middleware - The middleware to append.
   * @returns This server, for chaining.
   */
  use(middleware: Middleware<State>): this;

  /**
   * Register (or fetch) a typed channel by name.
   *
   * @typeParam TEvents - The channel's {@link EventMap}, shared with the client.
   * @param name - The channel name, e.g. `"chat"`.
   * @returns The {@link ServerChannel} for `name`.
   */
  channel<TEvents extends EventMap>(name: string): ServerChannel<TEvents, State>;

  /**
   * Start listening. Idempotent — calling twice returns the same underlying
   * server.
   *
   * @param callback - Invoked once the server is listening.
   * @returns This server, for chaining.
   */
  listen(callback?: () => void): this;

  /**
   * Stop the server, close all connections, and release the fan-out adapter
   * (e.g. its Redis connections).
   *
   * @param closeActiveConnections - When `true`, forcibly close open sockets.
   */
  close(closeActiveConnections?: boolean): void;

  /** The resolved port the server is (or will be) listening on. */
  readonly port: number;
}

/**
 * Per-connection data attached to each `ServerWebSocket`. Tracks identity, the
 * middleware-seeded state, and room membership for cleanup on disconnect.
 */
interface SocketData<State extends ConnectionState> {
  id: string;
  state: State;
  /** channel name → set of room ids this socket has joined on that channel. */
  rooms: Map<string, Set<string>>;
}

/** Internal sentinel thrown by `ctx.reject` to unwind the middleware chain. */
class RejectSignal extends Error {
  constructor(
    public readonly code: number,
    public readonly reason: string,
  ) {
    super(reason);
    this.name = "RejectSignal";
  }
}

/**
 * Internal channel record. Holds the event handlers and lifecycle hooks; the
 * public {@link ServerChannel} surface is a thin façade over this.
 */
class ChannelRegistration<TEvents extends EventMap, State extends ConnectionState>
  implements ServerChannel<TEvents, State>
{
  readonly handlers = new Map<string, MessageHandler<TEvents, State, string>>();
  readonly joinHooks: RoomLifecycleHook<State>[] = [];
  readonly leaveHooks: RoomLifecycleHook<State>[] = [];

  constructor(public readonly name: string) {}

  on<K extends keyof TEvents & string>(
    event: K,
    handler: MessageHandler<TEvents, State, K>,
  ): this {
    this.handlers.set(event, handler as MessageHandler<TEvents, State, string>);
    return this;
  }

  onJoin(hook: RoomLifecycleHook<State>): this {
    this.joinHooks.push(hook);
    return this;
  }

  onLeave(hook: RoomLifecycleHook<State>): this {
    this.leaveHooks.push(hook);
    return this;
  }
}

/**
 * Create an Arrow server.
 *
 * Returns a handle you configure with {@link ArrowServer.use} and
 * {@link ArrowServer.channel}, then start with {@link ArrowServer.listen}. The
 * underlying transport is `Bun.serve` — no Node.js `http` and no runtime
 * dependencies.
 *
 * @typeParam State - The shape of per-connection state seeded by middleware.
 * @param options - Server options such as `port`.
 * @returns A configured, not-yet-listening {@link ArrowServer}.
 */
export function createServer<State extends ConnectionState = ConnectionState>(
  options: ServerOptions = {},
): ArrowServer<State> {
  const port = options.port ?? 3000;
  const hostname = options.hostname ?? "0.0.0.0";
  const adapter = options.adapter ?? createMemoryAdapter();

  const middleware: Middleware<State>[] = [];
  const channels = new Map<string, ChannelRegistration<EventMap, State>>();

  /** Every open socket, for channel-wide broadcast. */
  const sockets = new Set<ServerWebSocket<SocketData<State>>>();
  /** channel name → (room id → set of member sockets). */
  const rooms = new Map<string, Map<string, Set<ServerWebSocket<SocketData<State>>>>>();

  /** Bun server instance, assigned on `listen`. */
  let bunServer: ReturnType<typeof Bun.serve> | undefined;

  /** Look up (or lazily create) the member set for a channel/room pair. */
  function roomMembers(
    channel: string,
    roomId: string,
  ): Set<ServerWebSocket<SocketData<State>>> {
    let byRoom = rooms.get(channel);
    if (!byRoom) {
      byRoom = new Map();
      rooms.set(channel, byRoom);
    }
    let members = byRoom.get(roomId);
    if (!members) {
      members = new Set();
      byRoom.set(roomId, members);
    }
    return members;
  }

  /** Look up a channel/room member set without creating it (read path). */
  function localRoomMembers(
    channel: string,
    roomId: string,
  ): Set<ServerWebSocket<SocketData<State>>> | undefined {
    return rooms.get(channel)?.get(roomId);
  }

  /** Send an already-built frame to one socket. */
  function sendTo(ws: ServerWebSocket<SocketData<State>>, message: WireMessage): void {
    ws.send(encode(message));
  }

  /** Deliver a frame to this server's members of a channel/room. */
  function deliverToRoom(channel: string, roomId: string, frame: WireMessage): void {
    const members = localRoomMembers(channel, roomId);
    if (!members) return;
    for (const member of members) sendTo(member, frame);
  }

  /** Deliver a frame to every socket on this server, optionally excluding one. */
  function deliverToAll(
    frame: WireMessage,
    except?: ServerWebSocket<SocketData<State>>,
  ): void {
    for (const ws of sockets) {
      if (ws !== except) sendTo(ws, frame);
    }
  }

  /**
   * Apply a fan-out that arrived from a peer server to local sockets only.
   * Handed to the adapter via {@link Adapter.bind}; must never re-publish, or the
   * message would loop around the fleet.
   */
  function deliverFanout(fanout: ServerFanout): void {
    if (fanout.scope === "room") {
      deliverToRoom(fanout.channel, fanout.roomId, fanout.frame);
    } else {
      deliverToAll(fanout.frame);
    }
  }

  /** Run the middleware chain for a connection; throws {@link RejectSignal} on reject. */
  async function runMiddleware(ctx: ConnectionContext<State>): Promise<void> {
    let index = -1;
    const dispatch = async (i: number): Promise<void> => {
      if (i <= index) throw new Error("next() called multiple times in middleware");
      index = i;
      const fn = middleware[i];
      if (!fn) return;
      await fn(ctx, () => dispatch(i + 1));
    };
    await dispatch(0);
  }

  /** Fire a set of room lifecycle hooks, isolating handler errors. */
  function fireRoomHooks(
    hooks: RoomLifecycleHook<State>[],
    ctx: RoomLifecycleContext<State>,
  ): void {
    for (const hook of hooks) {
      try {
        void hook(ctx);
      } catch (err) {
        console.error(`[arrow] error in room lifecycle hook for "${ctx.channel}":`, err);
      }
    }
  }

  /** Add a socket to a room and fire the channel's join hooks. */
  function joinRoom(
    ws: ServerWebSocket<SocketData<State>>,
    channel: string,
    roomId: string,
  ): void {
    roomMembers(channel, roomId).add(ws);
    let joined = ws.data.rooms.get(channel);
    if (!joined) {
      joined = new Set();
      ws.data.rooms.set(channel, joined);
    }
    if (joined.has(roomId)) return; // already a member; don't double-fire hooks
    joined.add(roomId);

    const registration = channels.get(channel);
    if (registration) {
      fireRoomHooks(registration.joinHooks, {
        state: ws.data.state,
        socketId: ws.data.id,
        channel,
        roomId,
      });
    }
  }

  /** Remove a socket from a room and fire the channel's leave hooks. */
  function leaveRoom(
    ws: ServerWebSocket<SocketData<State>>,
    channel: string,
    roomId: string,
  ): void {
    const joined = ws.data.rooms.get(channel);
    if (!joined || !joined.has(roomId)) return; // not a member; nothing to do
    joined.delete(roomId);

    const byRoom = rooms.get(channel);
    const members = byRoom?.get(roomId);
    if (members) {
      members.delete(ws);
      if (members.size === 0) byRoom!.delete(roomId);
    }

    const registration = channels.get(channel);
    if (registration) {
      fireRoomHooks(registration.leaveHooks, {
        state: ws.data.state,
        socketId: ws.data.id,
        channel,
        roomId,
      });
    }
  }

  /** Remove a socket from every room it belongs to (on disconnect). */
  function leaveAllRooms(ws: ServerWebSocket<SocketData<State>>): void {
    for (const [channel, roomIds] of ws.data.rooms) {
      for (const roomId of [...roomIds]) {
        leaveRoom(ws, channel, roomId);
      }
    }
  }

  /** Build the {@link MessageContext} handed to a channel handler. */
  function makeMessageContext(
    ws: ServerWebSocket<SocketData<State>>,
    frame: WireMessage,
  ): MessageContext<EventMap, State> & { replied: boolean } {
    const channel = frame.channel;
    const ctx: MessageContext<EventMap, State> & { replied: boolean } = {
      state: ws.data.state,
      socketId: ws.data.id,
      channel,
      roomId: frame.roomId,
      replied: false,

      to(roomId: string): Emitter<EventMap> {
        return {
          emit(event, data) {
            const out = createMessage.event(channel, event, data, roomId);
            deliverToRoom(channel, roomId, out); // local members
            adapter.publish({ scope: "room", channel, roomId, frame: out }); // peer servers
          },
        };
      },

      broadcast(event, data) {
        const out = createMessage.event(channel, event, data);
        deliverToAll(out, ws); // local sockets, excluding the sender
        adapter.publish({ scope: "channel", channel, frame: out }); // peer servers
      },

      emit(event, data) {
        sendTo(ws, createMessage.event(channel, event, data));
      },

      reply(data: unknown) {
        if (frame.requestId === undefined) return; // not an RPC request
        ctx.replied = true;
        sendTo(ws, createMessage.response(channel, frame.requestId, data));
      },
    };

    return ctx;
  }

  /** Dispatch a decoded frame to the right channel handler / room operation. */
  async function route(
    ws: ServerWebSocket<SocketData<State>>,
    frame: WireMessage,
  ): Promise<void> {
    switch (frame.type) {
      case "join": {
        if (frame.roomId === undefined) return;
        joinRoom(ws, frame.channel, frame.roomId);
        // Confirm membership so the client can await it before emitting.
        sendTo(ws, createMessage.ack(frame.channel, frame.roomId, frame.requestId));
        return;
      }
      case "leave": {
        if (frame.roomId === undefined) return;
        leaveRoom(ws, frame.channel, frame.roomId);
        sendTo(ws, createMessage.ack(frame.channel, frame.roomId, frame.requestId));
        return;
      }
      case "event":
      case "request": {
        const registration = channels.get(frame.channel);
        const handler = frame.event ? registration?.handlers.get(frame.event) : undefined;
        if (!handler) {
          // For RPC, fail the awaiting request via a correlated response.
          if (frame.type === "request" && frame.requestId !== undefined) {
            sendTo(
              ws,
              createMessage.response(
                frame.channel,
                frame.requestId,
                undefined,
                `No handler for "${frame.event}" on channel "${frame.channel}"`,
              ),
            );
          }
          return;
        }

        const ctx = makeMessageContext(ws, frame);
        try {
          const result = await handler(ctx, frame.data);
          // Auto-reply for RPC when the handler returned a value and didn't reply itself.
          if (
            frame.type === "request" &&
            frame.requestId !== undefined &&
            !ctx.replied &&
            result !== undefined
          ) {
            ctx.reply(result);
          }
        } catch (err) {
          console.error(`[arrow] handler error for "${frame.event}":`, err);
          if (frame.type === "request" && frame.requestId !== undefined && !ctx.replied) {
            sendTo(
              ws,
              createMessage.response(
                frame.channel,
                frame.requestId,
                undefined,
                err instanceof Error ? err.message : "Handler error",
              ),
            );
          }
        }
        return;
      }
      // `response`, `ack`, and `error` frames are server→client only; the server
      // ignores any that arrive inbound.
      default:
        return;
    }
  }

  const server: ArrowServer<State> = {
    port,

    use(mw) {
      middleware.push(mw);
      return this;
    },

    channel<TEvents extends EventMap>(name: string): ServerChannel<TEvents, State> {
      let registration = channels.get(name);
      if (!registration) {
        registration = new ChannelRegistration<EventMap, State>(name);
        channels.set(name, registration);
      }
      return registration as unknown as ServerChannel<TEvents, State>;
    },

    listen(callback) {
      if (bunServer) {
        callback?.();
        return this;
      }

      // Connect the fan-out adapter to this server's local delivery. Startup does
      // not block on it — a slow transport (e.g. Redis) must not delay accepting
      // sockets — but any bind failure is surfaced.
      void Promise.resolve(adapter.bind(deliverFanout)).catch((err) =>
        console.error("[arrow] adapter bind failed:", err),
      );

      bunServer = Bun.serve<SocketData<State>>({
        port,
        hostname,

        async fetch(req, srv) {
          const url = new URL(req.url);
          const state = {} as State;
          const ctx: ConnectionContext<State> = {
            headers: req.headers,
            url,
            state,
            reject(code: number, message = "Rejected"): never {
              throw new RejectSignal(code, message);
            },
          };

          try {
            await runMiddleware(ctx);
          } catch (err) {
            if (err instanceof RejectSignal) {
              return new Response(err.reason, { status: err.code });
            }
            console.error("[arrow] middleware error:", err);
            return new Response("Internal Server Error", { status: 500 });
          }

          const data: SocketData<State> = {
            id: crypto.randomUUID(),
            state,
            rooms: new Map(),
          };
          if (srv.upgrade(req, { data })) return undefined;
          return new Response("Expected a WebSocket upgrade", { status: 426 });
        },

        websocket: {
          open(ws) {
            sockets.add(ws);
          },

          async message(ws, raw) {
            let frame: WireMessage;
            try {
              frame = decode(raw);
            } catch (err) {
              sendTo(ws, createMessage.error("", err instanceof Error ? err.message : "Malformed frame"));
              return;
            }
            await route(ws, frame);
          },

          close(ws) {
            leaveAllRooms(ws);
            sockets.delete(ws);
          },
        },
      });

      callback?.();
      return this;
    },

    close(closeActiveConnections = false) {
      bunServer?.stop(closeActiveConnections);
      bunServer = undefined;
      // Release the adapter's resources (Redis connections, subscriptions).
      void Promise.resolve(adapter.close()).catch((err) =>
        console.error("[arrow] adapter close failed:", err),
      );
    },
  };

  return server;
}
