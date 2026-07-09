/**
 * @arrow-ws/client — the Arrow WebSocket client.
 *
 * Connects to any Arrow server by URL — self-hosted or Arrow Cloud, the client
 * neither knows nor cares — and gives you typed channels, RPC, rooms, and
 * automatic reconnection. Built on the standard `WebSocket` global with zero
 * runtime dependencies; every frame is built with the shared `createMessage`
 * helpers and (de)serialized with `encode`/`decode`.
 *
 * @example
 * ```ts
 * import { createClient } from "@arrow-ws/client";
 * import type { ChatEvents } from "../shared/events";
 *
 * const client = createClient("wss://localhost:3000", {
 *   reconnect: true,
 *   backoff: "exponential",
 *   headers: { authorization: "Bearer <token>" },
 * });
 *
 * const chat = client.channel<ChatEvents>("chat");
 *
 * chat.on("message:new", (data) => console.log(`${data.from}: ${data.text}`));
 * await chat.join("room-1");
 * chat.emit("message:send", { text: "hello", roomId: "room-1" });
 *
 * client.on("reconnecting", ({ attempt }) => console.log(`retry #${attempt}`));
 * ```
 *
 * @packageDocumentation
 */

import {
  createMessage,
  decode,
  encode,
  type WireMessage,
} from "@arrow-ws/shared";

/**
 * A map from event name to its payload type, shared with the server so a channel
 * is typed identically on both ends.
 *
 * @see The `EventMap` generic passed to {@link ArrowClient.channel}.
 */
export type EventMap = Record<string, unknown>;

/**
 * The client's view of the connection, returned by {@link ArrowClient.state}.
 *
 * - `connecting` — the initial socket is opening.
 * - `connected` — the socket is open and ready.
 * - `reconnecting` — the socket dropped and a retry is scheduled or in flight.
 * - `disconnected` — the socket is down and no retry is pending (retries
 *   exhausted, or `reconnect: false`).
 * - `closed` — {@link ArrowClient.disconnect} was called; terminal.
 */
export type ConnectionState =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "closed";

/**
 * The backoff curve used between reconnection attempts.
 *
 * - `exponential` — delay doubles each attempt (`base · 2^(n-1)`).
 * - `linear` — delay grows by a fixed step each attempt (`base · n`).
 *
 * Both are capped so the wait never runs away.
 */
export type BackoffStrategy = "exponential" | "linear";

/**
 * Options for {@link createClient}. All are optional.
 */
export interface ClientOptions {
  /** Reconnect automatically when the socket drops. Defaults to `true`. */
  reconnect?: boolean;
  /** Backoff curve between attempts. Defaults to `"exponential"`. */
  backoff?: BackoffStrategy;
  /** Maximum reconnection attempts before giving up. Defaults to `10`. */
  maxRetries?: number;
  /**
   * Headers sent on the upgrade request, e.g. `{ authorization: "Bearer …" }`.
   *
   * Honored by the Bun/Node `WebSocket` client. Browsers cannot set arbitrary
   * WebSocket headers, so in the browser prefer a token in the URL or a cookie.
   */
  headers?: Record<string, string>;
}

/**
 * The lifecycle events emitted by {@link ArrowClient.on}, mapped to their
 * payloads.
 */
export interface ClientEvents {
  /** Fired every time the socket becomes open (initial connect and each reconnect). */
  connected: void;
  /** Fired when the socket drops. */
  disconnected: void;
  /** Fired before each retry, carrying the 1-based attempt number. */
  reconnecting: { attempt: number };
  /** Fired for an uncorrelated server `error` frame or an undecodable message. */
  error: { message: string };
}

/**
 * A typed channel on the client. Obtain one via {@link ArrowClient.channel}; the
 * same instance is returned for the same name.
 *
 * @typeParam TEvents - The channel's {@link EventMap}, shared with the server.
 */
export interface Channel<TEvents extends EventMap> {
  /**
   * Subscribe to an event on this channel.
   *
   * @param event - An event name from `TEvents`.
   * @param handler - Called with the typed payload for each incoming event.
   * @returns An unsubscribe function that removes this handler.
   */
  on<K extends keyof TEvents & string>(
    event: K,
    handler: (data: TEvents[K]) => void,
  ): () => void;

  /**
   * Fire-and-forget an event to the server. The payload type is checked against
   * `TEvents` — a wrong shape is a compile error.
   *
   * @param event - An event name from `TEvents`.
   * @param data - The payload, typed as `TEvents[event]`.
   */
  emit<K extends keyof TEvents & string>(event: K, data: TEvents[K]): void;

  /**
   * Send an RPC request and await the server's response — like `fetch()` over
   * the socket.
   *
   * @typeParam R - The expected response payload type (defaults to `unknown`).
   * @param event - An event name from `TEvents`.
   * @param data - The request payload, typed as `TEvents[event]`.
   * @param timeout - Milliseconds to wait before rejecting. Defaults to 10000.
   * @returns A promise resolving with the response, rejecting on a server error,
   * a timeout, or a dropped connection.
   */
  request<K extends keyof TEvents & string, R = unknown>(
    event: K,
    data: TEvents[K],
    timeout?: number,
  ): Promise<R>;

  /**
   * Join a room within this channel. Registers a durable intent to be in the
   * room: the membership is remembered and automatically re-established after a
   * reconnect, until you {@link Channel.leave} or {@link Channel.destroy}.
   *
   * @param roomId - The room to join.
   * @param timeout - Milliseconds to wait for the server ack before rejecting.
   * Defaults to 10000.
   * @returns A promise that resolves when the server acknowledges the join, and
   * rejects on timeout or if the connection drops before the ack. Note the
   * rejection only reports *this attempt* — the room stays tracked and will be
   * re-joined on the next reconnect, so a transient drop won't silently un-join
   * you. Catch-and-ignore if you only care about eventual membership.
   */
  join(roomId: string, timeout?: number): Promise<void>;

  /**
   * Leave a room within this channel.
   *
   * @param roomId - The room to leave.
   * @param timeout - Milliseconds to wait for the server ack before rejecting.
   * Defaults to 10000.
   * @returns A promise that resolves when the server acknowledges the leave.
   */
  leave(roomId: string, timeout?: number): Promise<void>;

  /**
   * Tear down this channel: drop all listeners and remembered rooms, tell the
   * server (best effort) to leave those rooms, and remove it from the client's
   * cache. A later `client.channel(name)` returns a fresh instance.
   */
  destroy(): void;
}

/**
 * The Arrow client handle returned by {@link createClient}.
 */
export interface ArrowClient {
  /**
   * Get (or lazily create and cache) a typed channel by name.
   *
   * @typeParam TEvents - The channel's {@link EventMap}, shared with the server.
   * @param name - The channel name, e.g. `"chat"`.
   * @returns The {@link Channel} for `name`.
   */
  channel<TEvents extends EventMap>(name: string): Channel<TEvents>;

  /**
   * Subscribe to a connection lifecycle event.
   *
   * @param event - One of {@link ClientEvents}.
   * @param handler - Called with the event's payload.
   * @returns An unsubscribe function that removes this handler.
   */
  on<K extends keyof ClientEvents>(
    event: K,
    handler: (payload: ClientEvents[K]) => void,
  ): () => void;

  /**
   * Cleanly shut down: stop reconnecting, destroy every channel, reject all
   * in-flight requests, and close the socket. Terminal — the client will not
   * reconnect afterwards.
   */
  disconnect(): void;

  /** The current {@link ConnectionState}. */
  readonly state: ConnectionState;
}

/** Thrown when an RPC {@link Channel.request} (or a join/leave ack) exceeds its timeout. */
export class ArrowTimeoutError extends Error {
  public override readonly name = "ArrowTimeoutError";
  constructor(message: string) {
    super(message);
  }
}

/** Thrown when the server answers an RPC {@link Channel.request} with an error. */
export class ArrowRequestError extends Error {
  public override readonly name = "ArrowRequestError";
  constructor(message: string) {
    super(message);
  }
}

/** Thrown into pending requests/acks when the connection drops or the client shuts down. */
export class ArrowConnectionError extends Error {
  public override readonly name = "ArrowConnectionError";
  constructor(message: string) {
    super(message);
  }
}

/** Base reconnect delay in milliseconds. */
const BASE_DELAY_MS = 500;
/** Upper bound on any single reconnect delay. */
const MAX_DELAY_MS = 30_000;
/** Default timeout for {@link Channel.request} and join/leave acks. */
const DEFAULT_TIMEOUT_MS = 10_000;

/** A correlated RPC awaiting its `response`. */
interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** A join/leave awaiting its `ack`. */
interface PendingAck {
  resolve: () => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * The surface a {@link ChannelImpl} uses to talk to the shared socket. Keeps all
 * correlation state (request/ack maps, id generation) in one place — the client
 * core — while channels stay thin.
 */
interface ChannelHost {
  /** Send a frame now if the socket is open, otherwise buffer it until it is. */
  send(frame: WireMessage): void;
  /** Generate a globally unique correlation id. */
  nextRequestId(): string;
  /** Register a pending RPC and return the promise the caller awaits. */
  trackRequest(requestId: string, timeoutMs: number): Promise<unknown>;
  /** Register a pending join/leave ack and return the promise the caller awaits. */
  trackAck(requestId: string, timeoutMs: number): Promise<void>;
  /** Remove a channel from the client's cache (called by {@link Channel.destroy}). */
  detach(name: string): void;
}

/**
 * Concrete {@link Channel}. Generic-erased to {@link EventMap} internally; the
 * client casts to the caller's `TEvents` on return, which is sound because the
 * wire is untyped and the generic only guards call sites.
 */
class ChannelImpl implements Channel<EventMap> {
  /** event name → set of listeners. */
  private readonly listeners = new Map<string, Set<(data: unknown) => void>>();
  /** Rooms this channel intends to be in; the source of truth for reconnect restore. */
  private readonly rooms = new Set<string>();

  constructor(
    private readonly name: string,
    private readonly host: ChannelHost,
  ) {}

  on<K extends keyof EventMap & string>(
    event: K,
    handler: (data: EventMap[K]) => void,
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const fn = handler as (data: unknown) => void;
    set.add(fn);
    return () => {
      const current = this.listeners.get(event);
      if (!current) return;
      current.delete(fn);
      if (current.size === 0) this.listeners.delete(event);
    };
  }

  emit<K extends keyof EventMap & string>(event: K, data: EventMap[K]): void {
    this.host.send(createMessage.event(this.name, event, data));
  }

  request<K extends keyof EventMap & string, R = unknown>(
    event: K,
    data: EventMap[K],
    timeout: number = DEFAULT_TIMEOUT_MS,
  ): Promise<R> {
    const requestId = this.host.nextRequestId();
    const promise = this.host.trackRequest(requestId, timeout);
    this.host.send(createMessage.request(this.name, event, data, requestId));
    return promise as Promise<R>;
  }

  join(roomId: string, timeout: number = DEFAULT_TIMEOUT_MS): Promise<void> {
    // Joining a room registers a durable *intent* to be in it. We track it the
    // moment it's requested and keep it tracked even if this attempt's ack never
    // lands — so a mid-flight disconnect still restores the room on reconnect.
    // The returned promise, however, still rejects so the caller learns that
    // this particular attempt didn't complete (see sendRoomOp).
    this.rooms.add(roomId);
    return this.sendRoomOp("join", roomId, timeout);
  }

  leave(roomId: string, timeout: number = DEFAULT_TIMEOUT_MS): Promise<void> {
    this.rooms.delete(roomId);
    return this.sendRoomOp("leave", roomId, timeout);
  }

  destroy(): void {
    // Best-effort: tell the server we're leaving every room we tracked.
    for (const roomId of this.rooms) {
      this.host.send(createMessage.leave(this.name, roomId));
    }
    this.listeners.clear();
    this.rooms.clear();
    this.host.detach(this.name);
  }

  /** Deliver an incoming event to this channel's listeners. Called by the client core. */
  handleEvent(event: string, data: unknown): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(data);
      } catch (err) {
        console.error(
          `[arrow] listener error for "${this.name}/${event}":`,
          err,
        );
      }
    }
  }

  /** Re-send `join` frames for every tracked room after a reconnect (fire-and-forget). */
  restoreRooms(): void {
    for (const roomId of this.rooms) {
      this.host.send(createMessage.join(this.name, roomId));
    }
  }

  /** Send a join/leave with a fresh correlation id and await its ack. */
  private sendRoomOp(kind: "join" | "leave", roomId: string, timeoutMs: number): Promise<void> {
    const requestId = this.host.nextRequestId();
    const frame =
      kind === "join"
        ? createMessage.join(this.name, roomId, requestId)
        : createMessage.leave(this.name, roomId, requestId);
    const promise = this.host.trackAck(requestId, timeoutMs);
    this.host.send(frame);
    return promise;
  }
}

/**
 * Create an Arrow client and begin connecting to `url`.
 *
 * The returned {@link ArrowClient} is usable immediately — calls made before the
 * socket opens are buffered and flushed on connect. If the socket drops, the
 * client reconnects per {@link ClientOptions} and restores every room each
 * channel had joined.
 *
 * @param url - The server URL, e.g. `"ws://localhost:3000"` or `"wss://…"`.
 * @param options - Connection and reconnection options.
 * @returns A connected-or-connecting client handle.
 */
export function createClient(
  url: string,
  options: ClientOptions = {},
): ArrowClient {
  const opts = {
    reconnect: options.reconnect ?? true,
    backoff: options.backoff ?? "exponential",
    maxRetries: options.maxRetries ?? 10,
    headers: options.headers,
  } satisfies Required<Omit<ClientOptions, "headers">> &
    Pick<ClientOptions, "headers">;

  let ws: WebSocket | undefined;
  let connectionState: ConnectionState = "connecting";
  let attempt = 0;
  let intentionalClose = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let outbound: WireMessage[] = [];

  const pendingRequests = new Map<string, PendingRequest>();
  const pendingAcks = new Map<string, PendingAck>();
  const channels = new Map<string, ChannelImpl>();
  const clientListeners = new Map<
    keyof ClientEvents,
    Set<(payload: never) => void>
  >();

  /** Update the connection state (lifecycle events are emitted separately). */
  function setState(next: ConnectionState): void {
    connectionState = next;
  }

  /** Notify subscribers of a lifecycle event. */
  function emitLifecycle<K extends keyof ClientEvents>(
    event: K,
    payload: ClientEvents[K],
  ): void {
    const set = clientListeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        (fn as (p: ClientEvents[K]) => void)(payload);
      } catch (err) {
        console.error(`[arrow] error in "${event}" handler:`, err);
      }
    }
  }

  /** Send a frame if the socket is open, else queue it for the next open. */
  function send(frame: WireMessage): void {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(encode(frame));
    } else {
      outbound.push(frame);
    }
  }

  /** Flush the outbound queue to an open socket. */
  function flush(): void {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const queued = outbound;
    outbound = [];
    for (const frame of queued) ws.send(encode(frame));
  }

  /** Fail every in-flight request and ack — callers get a rejection instead of a hang. */
  function rejectAllPending(error: Error): void {
    for (const pending of pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    pendingRequests.clear();
    for (const pending of pendingAcks.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    pendingAcks.clear();
  }

  /** Compute the delay before the given (1-based) reconnect attempt. */
  function computeDelay(nthAttempt: number): number {
    const raw =
      opts.backoff === "linear"
        ? BASE_DELAY_MS * nthAttempt
        : BASE_DELAY_MS * 2 ** (nthAttempt - 1);
    return Math.min(MAX_DELAY_MS, raw);
  }

  /** Route a decoded frame from the server to the right waiter or channel. */
  function route(frame: WireMessage): void {
    switch (frame.type) {
      case "event": {
        const channel = channels.get(frame.channel);
        if (channel && frame.event)
          channel.handleEvent(frame.event, frame.data);
        return;
      }
      case "response": {
        if (frame.requestId === undefined) return;
        const pending = pendingRequests.get(frame.requestId);
        if (!pending) return;
        pendingRequests.delete(frame.requestId);
        clearTimeout(pending.timer);
        if (frame.error !== undefined)
          pending.reject(new ArrowRequestError(frame.error));
        else pending.resolve(frame.data);
        return;
      }
      case "ack": {
        if (frame.requestId === undefined) return;
        const pending = pendingAcks.get(frame.requestId);
        if (!pending) return;
        pendingAcks.delete(frame.requestId);
        clearTimeout(pending.timer);
        pending.resolve();
        return;
      }
      case "error": {
        emitLifecycle("error", {
          message: frame.error ?? "Unknown server error",
        });
        return;
      }
      // `request`, `join`, and `leave` are client→server only; ignore if echoed back.
      default:
        return;
    }
  }

  /** Open a socket and wire up its lifecycle. Each call creates a fresh socket. */
  function connect(): void {
    const socket = opts.headers
      ? new WebSocket(url, { headers: opts.headers })
      : new WebSocket(url);
    ws = socket;

    socket.addEventListener("open", () => {
      if (socket !== ws) return; // stale socket from a superseded attempt
      const reconnected = attempt > 0;
      attempt = 0;
      setState("connected");
      // Restore room memberships before flushing buffered app frames so those
      // frames land against rooms the server already knows about.
      if (reconnected) {
        for (const channel of channels.values()) channel.restoreRooms();
      }
      flush();
      emitLifecycle("connected", undefined);
    });

    socket.addEventListener("message", (event: MessageEvent) => {
      if (socket !== ws) return;
      let frame: WireMessage;
      try {
        frame = decode(event.data as string | ArrayBuffer | Uint8Array);
      } catch (err) {
        emitLifecycle("error", {
          message: err instanceof Error ? err.message : "Undecodable frame",
        });
        return;
      }
      route(frame);
    });

    socket.addEventListener("close", () => {
      if (socket !== ws) return;
      ws = undefined;
      // In-flight correlated ops can never complete on a dead socket.
      rejectAllPending(new ArrowConnectionError("Connection closed"));
      if (intentionalClose) {
        setState("closed");
        return;
      }
      setState("disconnected");
      emitLifecycle("disconnected", undefined);
      if (opts.reconnect && attempt < opts.maxRetries) scheduleReconnect();
    });

    socket.addEventListener("error", () => {
      if (socket !== ws) return;
      // The `close` handler drives reconnection; here we just surface the error.
      emitLifecycle("error", { message: "WebSocket error" });
    });
  }

  /** Schedule the next reconnect attempt with backoff. */
  function scheduleReconnect(): void {
    attempt += 1;
    const delay = computeDelay(attempt);
    setState("reconnecting");
    emitLifecycle("reconnecting", { attempt });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, delay);
  }

  const host: ChannelHost = {
    send,
    nextRequestId: () => crypto.randomUUID(),
    trackRequest(requestId, timeoutMs) {
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRequests.delete(requestId);
          reject(
            new ArrowTimeoutError(`Request timed out after ${timeoutMs}ms`),
          );
        }, timeoutMs);
        pendingRequests.set(requestId, { resolve, reject, timer });
      });
    },
    trackAck(requestId, timeoutMs) {
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingAcks.delete(requestId);
          reject(
            new ArrowTimeoutError(`Room ack timed out after ${timeoutMs}ms`),
          );
        }, timeoutMs);
        pendingAcks.set(requestId, { resolve, reject, timer });
      });
    },
    detach(name) {
      channels.delete(name);
    },
  };

  const client: ArrowClient = {
    channel<TEvents extends EventMap>(name: string): Channel<TEvents> {
      let channel = channels.get(name);
      if (!channel) {
        channel = new ChannelImpl(name, host);
        channels.set(name, channel);
      }
      return channel as unknown as Channel<TEvents>;
    },

    on<K extends keyof ClientEvents>(
      event: K,
      handler: (payload: ClientEvents[K]) => void,
    ): () => void {
      let set = clientListeners.get(event);
      if (!set) {
        set = new Set();
        clientListeners.set(event, set);
      }
      const fn = handler as (payload: never) => void;
      set.add(fn);
      return () => {
        const current = clientListeners.get(event);
        if (!current) return;
        current.delete(fn);
        if (current.size === 0) clientListeners.delete(event);
      };
    },

    disconnect(): void {
      intentionalClose = true;
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      for (const channel of [...channels.values()]) channel.destroy();
      channels.clear();
      outbound = [];
      rejectAllPending(new ArrowConnectionError("Client disconnected"));
      const socket = ws;
      ws = undefined; // detach handlers via the `socket !== ws` guard
      socket?.close();
      setState("closed");
    },

    get state(): ConnectionState {
      return connectionState;
    },
  };

  connect();
  return client;
}
