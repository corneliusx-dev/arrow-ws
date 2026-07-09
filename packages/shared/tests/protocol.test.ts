import { test, expect, describe } from "bun:test";
import {
  MESSAGE_TYPES,
  type MessageType,
  type WireMessage,
  encode,
  decode,
  isMessageType,
  isWireMessage,
  createMessage,
  ArrowProtocolError,
} from "../src/index.ts";

/** One representative, structurally-valid frame per message type. */
const SAMPLES: Record<MessageType, WireMessage> = {
  event: createMessage.event("chat", "message:new", { text: "hi" }),
  request: createMessage.request("chat", "ask", { q: 1 }, "req-1"),
  response: createMessage.response("chat", "req-1", { a: 2 }),
  join: createMessage.join("chat", "room-1"),
  leave: createMessage.leave("chat", "room-1"),
  ack: createMessage.ack("chat", "room-1", "req-1"),
  error: createMessage.error("chat", "boom"),
};

describe("encode", () => {
  test("produces valid JSON with no undefined fields in the output", () => {
    // A join without a requestId leaves several optional fields undefined.
    const frame = createMessage.join("chat", "room-1");
    const json = encode(frame);

    // Parses cleanly and contains only defined fields.
    const parsed = JSON.parse(json) as Record<string, unknown>;
    expect(parsed).toEqual({ type: "join", channel: "chat", roomId: "room-1" });

    // No `undefined` leaked into the serialized text or the object keys.
    expect(json).not.toContain("undefined");
    expect(json).not.toContain("requestId");
    expect(Object.values(parsed).every((v) => v !== undefined)).toBe(true);
  });
});

describe("decode", () => {
  test("round-trips every MESSAGE_TYPE back to a valid WireMessage", () => {
    for (const type of MESSAGE_TYPES) {
      const original = SAMPLES[type];
      const result = decode(encode(original));
      expect(isWireMessage(result)).toBe(true);
      expect(result.type).toBe(type);
      expect(result.channel).toBe(original.channel);
      expect(result).toEqual(original);
    }
  });

  test("throws ArrowProtocolError on bad JSON", () => {
    expect(() => decode("this is not json{")).toThrow(ArrowProtocolError);
    expect(() => decode("")).toThrow(ArrowProtocolError);
  });

  test("throws ArrowProtocolError on missing type or channel", () => {
    expect(() => decode(JSON.stringify({ channel: "chat" }))).toThrow(ArrowProtocolError);
    expect(() => decode(JSON.stringify({ type: "event" }))).toThrow(ArrowProtocolError);
    expect(() => decode(JSON.stringify({}))).toThrow(ArrowProtocolError);
  });

  test("throws ArrowProtocolError on unknown message type", () => {
    expect(() => decode(JSON.stringify({ type: "teleport", channel: "chat" }))).toThrow(
      ArrowProtocolError,
    );
  });

  test("throws ArrowProtocolError when a present optional field has the wrong type", () => {
    expect(() => decode(JSON.stringify({ type: "event", channel: "c", event: 5 }))).toThrow(
      ArrowProtocolError,
    );
  });

  test("handles ArrayBuffer and Uint8Array inputs, not just strings", () => {
    const frame = createMessage.event("chat", "message:new", { text: "bytes" });
    const json = encode(frame);
    const bytes = new TextEncoder().encode(json);

    const fromUint8 = decode(bytes);
    const fromArrayBuffer = decode(bytes.buffer as ArrayBuffer);
    const fromString = decode(json);

    expect(fromUint8).toEqual(frame);
    expect(fromArrayBuffer).toEqual(frame);
    expect(fromString).toEqual(frame);
  });
});

describe("isMessageType", () => {
  test("returns true for all valid types", () => {
    for (const type of MESSAGE_TYPES) {
      expect(isMessageType(type)).toBe(true);
    }
  });

  test("returns false for garbage", () => {
    for (const junk of ["teleport", "", "EVENT", 123, null, undefined, {}, []]) {
      expect(isMessageType(junk)).toBe(false);
    }
  });
});

describe("isWireMessage", () => {
  test("accepts valid frames for every type", () => {
    for (const type of MESSAGE_TYPES) {
      expect(isWireMessage(SAMPLES[type])).toBe(true);
    }
  });

  test("rejects missing required fields and bad types", () => {
    expect(isWireMessage({ channel: "chat" })).toBe(false); // no type
    expect(isWireMessage({ type: "event" })).toBe(false); // no channel
    expect(isWireMessage({ type: "nope", channel: "chat" })).toBe(false); // bad type
    expect(isWireMessage({ type: "event", channel: 42 })).toBe(false); // channel not string
    expect(isWireMessage({ type: "event", channel: "c", event: 5 })).toBe(false); // event not string
    expect(isWireMessage({ type: "event", channel: "c", requestId: 7 })).toBe(false);
    expect(isWireMessage(null)).toBe(false);
    expect(isWireMessage("event")).toBe(false);
    expect(isWireMessage(undefined)).toBe(false);
  });
});

describe("createMessage builders", () => {
  test("produce correct type discriminants and field sets", () => {
    expect(createMessage.event("c", "e", { a: 1 })).toEqual({
      type: "event",
      channel: "c",
      event: "e",
      data: { a: 1 },
      roomId: undefined,
    });
    expect(createMessage.event("c", "e", { a: 1 }, "r1").roomId).toBe("r1");

    expect(createMessage.request("c", "e", { a: 1 }, "req-1")).toMatchObject({
      type: "request",
      channel: "c",
      event: "e",
      data: { a: 1 },
      requestId: "req-1",
    });

    expect(createMessage.response("c", "req-1", { ok: true })).toMatchObject({
      type: "response",
      channel: "c",
      requestId: "req-1",
      data: { ok: true },
    });
    expect(createMessage.response("c", "req-1", undefined, "bad").error).toBe("bad");

    expect(createMessage.join("c", "room-1", "req-1")).toEqual({
      type: "join",
      channel: "c",
      roomId: "room-1",
      requestId: "req-1",
    });

    expect(createMessage.leave("c", "room-1")).toMatchObject({ type: "leave", roomId: "room-1" });
    expect(createMessage.ack("c", "room-1", "req-1")).toMatchObject({
      type: "ack",
      roomId: "room-1",
      requestId: "req-1",
    });
    expect(createMessage.error("c", "boom")).toEqual({ type: "error", channel: "c", error: "boom" });
  });

  test("join/leave with no requestId omit the field entirely (don't send undefined)", () => {
    const joinJson = JSON.parse(encode(createMessage.join("c", "room-1"))) as Record<string, unknown>;
    const leaveJson = JSON.parse(encode(createMessage.leave("c", "room-1"))) as Record<string, unknown>;

    expect("requestId" in joinJson).toBe(false);
    expect("requestId" in leaveJson).toBe(false);
    expect(joinJson).toEqual({ type: "join", channel: "c", roomId: "room-1" });
    expect(leaveJson).toEqual({ type: "leave", channel: "c", roomId: "room-1" });
  });
});
