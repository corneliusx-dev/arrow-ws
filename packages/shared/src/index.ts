/**
 * @arrow-ws/shared — the Arrow wire protocol.
 *
 * This module is the single source of truth for how Arrow servers and clients
 * talk to each other. Both `@arrow-ws/server` and `@arrow-ws/client` import the
 * {@link WireMessage} envelope and the {@link encode}/{@link decode} pair from
 * here so the two sides can never drift out of sync.
 *
 * Every frame that crosses the socket is a single {@link WireMessage} serialized
 * as JSON. The envelope is intentionally flat and small — one object, no nesting.
 *
 * @packageDocumentation
 */

/**
 * The set of every valid message type, in a single frozen tuple.
 *
 * Used both as the runtime allow-list for {@link decode} validation and as the
 * source of the {@link MessageType} union, so the two can never disagree.
 */
export const MESSAGE_TYPES = [
  "event",
  "request",
  "response",
  "join",
  "leave",
  "ack",
  "error",
] as const;

/**
 * Discriminant for a {@link WireMessage}. Determines how the router on each side
 * interprets the rest of the envelope.
 *
 * - `event` — fire-and-forget: dispatch to a channel/room, no reply expected.
 * - `request` — like `event`, but the sender awaits a matching `response`
 *   (correlated via {@link WireMessage.requestId}). Arrow's RPC pattern.
 * - `response` — the reply to a `request`, carrying the same `requestId`.
 * - `join` — subscribe the sending socket to `roomId` within `channel`.
 * - `leave` — unsubscribe the sending socket from `roomId` within `channel`.
 * - `ack` — server confirmation that a `join`/`leave` succeeded, echoing the
 *   `channel`/`roomId` (and `requestId` when the operation supplied one) so the
 *   client can await membership before emitting.
 * - `error` — an uncorrelated error frame; `error` holds a human-readable
 *   message. (RPC failures instead ride back on a `response` with its `error`
 *   field set, so they stay correlated to the awaiting `request`.)
 */
export type MessageType = (typeof MESSAGE_TYPES)[number];

/**
 * The fixed envelope for every message on the wire.
 *
 * Only {@link type} and {@link channel} are always present. The remaining fields
 * are optional and meaningful only for certain {@link MessageType}s:
 *
 * | field       | present for                                  |
 * | ----------- | -------------------------------------------- |
 * | `event`     | `event`, `request`, `response`               |
 * | `data`      | `event`, `request`, `response`               |
 * | `requestId` | `request`, `response`, `ack` (correlation)   |
 * | `roomId`    | `join`, `leave`, `ack` (and room `event`)    |
 * | `error`     | `error`, and `response` for RPC failures     |
 */
export interface WireMessage {
  /** Discriminant that tells the router how to handle this frame. */
  type: MessageType;
  /** Logical channel the frame belongs to, e.g. `"chat"`. */
  channel: string;
  /** Application event name, e.g. `"message:send"`. Present on data frames. */
  event?: string;
  /** Arbitrary JSON payload. Its shape is validated by the typed channel, not here. */
  data?: unknown;
  /** Correlation id linking a `request` to its `response`. */
  requestId?: string;
  /** Target room for `join`/`leave` (and room-scoped emits). */
  roomId?: string;
  /** Human-readable message for `error` frames and failed RPC `response`s. */
  error?: string;
}

/**
 * Raised when {@link decode} receives bytes that are not a well-formed
 * {@link WireMessage} (bad JSON, wrong shape, or an unknown message type).
 *
 * Callers should treat this as a protocol violation from the peer and typically
 * respond with an `error` frame or close the socket.
 */
export class ArrowProtocolError extends Error {
  public override readonly name = "ArrowProtocolError";
  /** The raw, pre-parse input that failed validation (truncated for logs). */
  public readonly raw: string;

  /**
   * @param message - Why the frame was rejected.
   * @param raw - The offending input, retained for debugging.
   */
  constructor(message: string, raw: string) {
    super(message);
    this.raw = raw.length > 512 ? `${raw.slice(0, 512)}…` : raw;
  }
}

/** O(1) membership set backing {@link isMessageType}. */
const MESSAGE_TYPE_SET: ReadonlySet<string> = new Set(MESSAGE_TYPES);

/**
 * Narrowing type guard for {@link MessageType}.
 *
 * @param value - Any value to test.
 * @returns `true` if `value` is one of the known {@link MESSAGE_TYPES}.
 */
export function isMessageType(value: unknown): value is MessageType {
  return typeof value === "string" && MESSAGE_TYPE_SET.has(value);
}

/**
 * Structural type guard for {@link WireMessage}.
 *
 * Validates only the invariants the protocol guarantees for every frame — a
 * valid {@link type} and a string {@link channel}. Payload shapes are the job of
 * the typed channel layer, not the transport.
 *
 * @param value - Any value to test, typically the result of `JSON.parse`.
 * @returns `true` (with narrowing) if `value` is a structurally valid frame.
 */
export function isWireMessage(value: unknown): value is WireMessage {
  if (typeof value !== "object" || value === null) return false;
  const msg = value as Record<string, unknown>;
  if (!isMessageType(msg.type)) return false;
  if (typeof msg.channel !== "string") return false;
  if (msg.event !== undefined && typeof msg.event !== "string") return false;
  if (msg.requestId !== undefined && typeof msg.requestId !== "string") return false;
  if (msg.roomId !== undefined && typeof msg.roomId !== "string") return false;
  if (msg.error !== undefined && typeof msg.error !== "string") return false;
  return true;
}

/**
 * Serialize a {@link WireMessage} into the string form sent over the socket.
 *
 * Undefined optional fields are dropped by `JSON.stringify`, keeping frames
 * compact. This is the only sanctioned way to put a message on the wire.
 *
 * @param message - The frame to serialize.
 * @returns A JSON string ready to pass to `ws.send`.
 */
export function encode(message: WireMessage): string {
  return JSON.stringify(message);
}

/**
 * Parse and validate a frame received from the socket.
 *
 * Accepts the shapes Bun's WebSocket delivers — a `string`, an `ArrayBuffer`, or
 * a `Uint8Array` — decoding binary payloads as UTF-8 JSON. The result is
 * guaranteed to be a structurally valid {@link WireMessage}.
 *
 * @param raw - The incoming frame as text or bytes.
 * @returns The decoded, validated message.
 * @throws {@link ArrowProtocolError} if the input is not valid JSON or not a
 * well-formed frame.
 */
export function decode(raw: string | ArrayBuffer | Uint8Array): WireMessage {
  const text =
    typeof raw === "string"
      ? raw
      : new TextDecoder().decode(raw instanceof Uint8Array ? raw : new Uint8Array(raw));

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ArrowProtocolError("Frame is not valid JSON", text);
  }

  if (!isWireMessage(parsed)) {
    throw new ArrowProtocolError("Frame is not a valid Arrow message", text);
  }

  return parsed;
}

/**
 * Typed constructors for every kind of {@link WireMessage}.
 *
 * These exist so the server and client never hand-build envelope literals — one
 * place gets the field names and `type` discriminants right, and both sides
 * import it. Undefined optional fields are dropped by {@link encode}, so the
 * frames stay compact.
 *
 * @example
 * ```ts
 * ws.send(encode(createMessage.event("chat", "message:new", payload, "room-1")));
 * ```
 */
export const createMessage = {
  /**
   * Build a fire-and-forget `event` frame.
   *
   * @param channel - Target channel.
   * @param event - Application event name.
   * @param data - Payload.
   * @param roomId - Optional room scope for a room-targeted emit.
   */
  event: (channel: string, event: string, data: unknown, roomId?: string): WireMessage => ({
    type: "event",
    channel,
    event,
    data,
    roomId,
  }),

  /**
   * Build an RPC `request` frame — an event whose sender awaits a matching
   * `response`.
   *
   * @param channel - Target channel.
   * @param event - Application event name.
   * @param data - Payload.
   * @param requestId - Correlation id the reply will echo.
   */
  request: (channel: string, event: string, data: unknown, requestId: string): WireMessage => ({
    type: "request",
    channel,
    event,
    data,
    requestId,
  }),

  /**
   * Build a `response` frame replying to a {@link createMessage.request}. Set
   * `error` (leaving `data` undefined) to signal an RPC failure that stays
   * correlated to the awaiting request.
   *
   * @param channel - Channel the request arrived on.
   * @param requestId - Correlation id copied from the request.
   * @param data - Success payload, if any.
   * @param error - Failure message, if the request could not be fulfilled.
   */
  response: (
    channel: string,
    requestId: string,
    data?: unknown,
    error?: string,
  ): WireMessage => ({
    type: "response",
    channel,
    requestId,
    data,
    error,
  }),

  /**
   * Build a `join` frame subscribing the sender to a room.
   *
   * @param channel - Target channel.
   * @param roomId - Room to join.
   * @param requestId - Optional correlation id echoed back on the {@link createMessage.ack}.
   */
  join: (channel: string, roomId: string, requestId?: string): WireMessage => ({
    type: "join",
    channel,
    roomId,
    requestId,
  }),

  /**
   * Build a `leave` frame unsubscribing the sender from a room.
   *
   * @param channel - Target channel.
   * @param roomId - Room to leave.
   * @param requestId - Optional correlation id echoed back on the {@link createMessage.ack}.
   */
  leave: (channel: string, roomId: string, requestId?: string): WireMessage => ({
    type: "leave",
    channel,
    roomId,
    requestId,
  }),

  /**
   * Build an `ack` frame confirming a `join`/`leave` succeeded. Sent by the
   * server so a client can await membership before emitting to the room.
   *
   * @param channel - Channel the operation targeted.
   * @param roomId - Room that was joined or left.
   * @param requestId - Correlation id copied from the originating frame, if it had one.
   */
  ack: (channel: string, roomId: string, requestId?: string): WireMessage => ({
    type: "ack",
    channel,
    roomId,
    requestId,
  }),

  /**
   * Build an uncorrelated `error` frame (e.g. a malformed inbound frame). RPC
   * failures should use {@link createMessage.response} with its `error` field
   * instead, so they remain tied to the awaiting request.
   *
   * @param channel - Channel the error relates to (empty string if unknown).
   * @param error - Human-readable message.
   */
  error: (channel: string, error: string): WireMessage => ({
    type: "error",
    channel,
    error,
  }),
} as const;
