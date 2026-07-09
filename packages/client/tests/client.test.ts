import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { createServer, type ArrowServer } from "@arrow-ws/server";
import {
  createClient,
  type ArrowClient,
  type Channel,
  ArrowRequestError,
  ArrowTimeoutError,
  ArrowConnectionError,
} from "../src/index.ts";

type ChatEvents = {
  say: { text: string; roomId: string };
  "message:new": { text: string; from: string };
  ping: { n: number };
  fail: null;
  silent: null;
  echo: { text: string };
  self: { text: string };
};

// Fresh port range for this file; bumped per test to avoid bind races.
let portSeq = 3200;
let port = portSeq;
let server: ArrowServer<{ userId: string }> | undefined;
let client: ArrowClient | undefined;

/** Start a fully-featured Arrow server on the current `port`. */
function startServer(): ArrowServer<{ userId: string }> {
  const app = createServer<{ userId: string }>({ port });
  app.use(async (ctx, next) => {
    ctx.state.userId = ctx.headers.get("authorization")?.replace("Bearer ", "") ?? "anon";
    await next();
  });
  const chat = app.channel<ChatEvents>("chat");
  chat.on("say", (ctx, data) =>
    ctx.to(data.roomId).emit("message:new", { text: data.text, from: ctx.state.userId }),
  );
  chat.on("ping", (_ctx, data) => ({ n: data.n + 1 }));
  // Note: "fail" is intentionally left unregistered — a request to it exercises
  // the server's "no handler" path, which replies with a correlated error
  // response (→ ArrowRequestError on the client) without throwing.
  chat.on("silent", () => {
    /* deliberately never replies → forces a request timeout */
  });
  chat.on("echo", (ctx, data) => ctx.emit("self", { text: data.text }));
  app.listen();
  return app;
}

/** A bare WS server that upgrades but never answers — forces join/request timeouts. */
function startSilentServer(): { stop: (force?: boolean) => void } {
  return Bun.serve({
    port,
    fetch(req, srv) {
      if (srv.upgrade(req)) return undefined;
      return new Response("expected upgrade", { status: 426 });
    },
    websocket: {
      open() {},
      message() {},
      close() {},
    },
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Resolve the next time `event` fires on the client. */
function once<K extends "connected" | "disconnected" | "reconnecting">(
  c: ArrowClient,
  event: K,
  ms = 5000,
): Promise<K extends "reconnecting" ? { attempt: number } : void> {
  return new Promise((resolve, reject) => {
    const off = c.on(event, (payload) => {
      off();
      resolve(payload as never);
    });
    setTimeout(() => {
      off();
      reject(new Error(`timed out waiting for "${event}"`));
    }, ms);
  });
}

/** Resolve the next message on a channel event. */
function nextEvent<K extends keyof ChatEvents>(
  chat: Channel<ChatEvents>,
  event: K,
  ms = 5000,
): Promise<ChatEvents[K]> {
  return new Promise((resolve, reject) => {
    const off = chat.on(event, (data) => {
      off();
      resolve(data);
    });
    setTimeout(() => {
      off();
      reject(new Error(`timed out waiting for event "${String(event)}"`));
    }, ms);
  });
}

beforeEach(() => {
  port = ++portSeq;
  server = startServer();
  client = undefined;
});

afterEach(() => {
  client?.disconnect();
  client = undefined;
  server?.close(true);
  server = undefined;
});

describe("createClient", () => {
  test("state transitions: connecting → connected", async () => {
    client = createClient(`ws://localhost:${port}`);
    // Synchronously after construction the socket has not opened yet.
    expect(client.state).toBe("connecting");
    await once(client, "connected");
    expect(client.state).toBe("connected");
  });

  test("channel.emit() + channel.on() round-trips a message", async () => {
    client = createClient(`ws://localhost:${port}`);
    await once(client, "connected");
    const chat = client.channel<ChatEvents>("chat");

    const got = nextEvent(chat, "self");
    chat.emit("echo", { text: "ping" });
    expect((await got).text).toBe("ping");
  });

  test("channel.join() resolves when server acks; client is in the room", async () => {
    client = createClient(`ws://localhost:${port}`, { headers: { authorization: "Bearer alice" } });
    await once(client, "connected");
    const chat = client.channel<ChatEvents>("chat");

    await chat.join("room-1"); // resolves only on the server ack

    const got = nextEvent(chat, "message:new");
    chat.emit("say", { text: "hi", roomId: "room-1" });
    const msg = await got;
    expect(msg.text).toBe("hi");
    expect(msg.from).toBe("alice");
  });

  test("channel.join() rejects on timeout but the room stays tracked (restored on reconnect)", async () => {
    // Point the client at a silent server so the join ack never arrives.
    server?.close(true);
    server = undefined;
    const silent = startSilentServer();

    client = createClient(`ws://localhost:${port}`);
    await once(client, "connected");
    const chat = client.channel<ChatEvents>("chat");

    await expect(chat.join("room-1", 150)).rejects.toBeInstanceOf(ArrowTimeoutError);

    // Swap in a real server on the same port; the client reconnects and, because
    // the room was NOT untracked on the timeout, re-joins it automatically.
    silent.stop(true);
    const reconnected = once(client, "connected");
    server = startServer();
    await reconnected;

    const got = nextEvent(chat, "message:new");
    chat.emit("say", { text: "restored", roomId: "room-1" });
    expect((await got).text).toBe("restored");
  });

  test("channel.join() rejects with ArrowConnectionError on a mid-flight drop, room still restored", async () => {
    // Point at a silent server so the join ack never lands and there's no race
    // between the ack and the drop.
    server?.close(true);
    server = undefined;
    const silent = startSilentServer();

    client = createClient(`ws://localhost:${port}`);
    await once(client, "connected");
    const chat = client.channel<ChatEvents>("chat");

    const joining = chat.join("room-1");
    await sleep(30); // let the join frame flush; the silent server never acks

    const reconnected = once(client, "connected");
    silent.stop(true); // drop the connection while the join is still pending
    await expect(joining).rejects.toBeInstanceOf(ArrowConnectionError);

    // Bring a real server back on the same port; the room is restored despite
    // the rejected promise (intent was kept).
    server = startServer();
    await reconnected;

    const got = nextEvent(chat, "message:new");
    chat.emit("say", { text: "back", roomId: "room-1" });
    expect((await got).text).toBe("back");
  });

  test("channel.request() resolves with the server's response payload", async () => {
    client = createClient(`ws://localhost:${port}`);
    await once(client, "connected");
    const chat = client.channel<ChatEvents>("chat");

    const pong = await chat.request<"ping", { n: number }>("ping", { n: 41 });
    expect(pong.n).toBe(42);
  });

  test("channel.request() rejects with ArrowRequestError on a server error response", async () => {
    client = createClient(`ws://localhost:${port}`);
    await once(client, "connected");
    const chat = client.channel<ChatEvents>("chat");

    // Note: a plain await + try/catch is used (rather than `expect().rejects`)
    // because bun:test's async rejection matcher can starve the socket's inbound
    // message callback, so the correlated error response never gets processed.
    let caught: unknown;
    try {
      await chat.request("fail", null);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ArrowRequestError);
    expect((caught as Error).message).toContain("No handler");
  });

  test("channel.request() rejects with ArrowTimeoutError after the timeout", async () => {
    client = createClient(`ws://localhost:${port}`);
    await once(client, "connected");
    const chat = client.channel<ChatEvents>("chat");

    await expect(chat.request("silent", null, 150)).rejects.toBeInstanceOf(ArrowTimeoutError);
  });

  test('on("reconnecting") fires with the correct attempt number after a drop', async () => {
    client = createClient(`ws://localhost:${port}`, { maxRetries: 5 });
    await once(client, "connected");

    const reconnecting = once(client, "reconnecting");
    server?.close(true);
    const payload = await reconnecting;
    expect(payload.attempt).toBe(1);
    expect(client.state).toBe("reconnecting");
  });

  test('on("connected") fires again after a successful reconnect', async () => {
    client = createClient(`ws://localhost:${port}`, { maxRetries: 5 });
    await once(client, "connected");

    const reconnected = once(client, "connected");
    server?.close(true);
    server = startServer();
    await reconnected;
    expect(client.state).toBe("connected");
  });

  test("room membership is restored after reconnect (emit reaches the room)", async () => {
    client = createClient(`ws://localhost:${port}`, {
      maxRetries: 5,
      headers: { authorization: "Bearer alice" },
    });
    await once(client, "connected");
    const chat = client.channel<ChatEvents>("chat");
    await chat.join("room-1");

    const reconnected = once(client, "connected");
    server?.close(true);
    server = startServer();
    await reconnected;

    const got = nextEvent(chat, "message:new");
    chat.emit("say", { text: "still-here", roomId: "room-1" });
    const msg = await got;
    expect(msg.text).toBe("still-here");
    expect(msg.from).toBe("alice");
  });

  test("disconnect() moves state to closed, rejects pending requests, and does not reconnect", async () => {
    client = createClient(`ws://localhost:${port}`, { maxRetries: 5 });
    await once(client, "connected");
    const chat = client.channel<ChatEvents>("chat");

    // A request that will never be answered; disconnect must reject it.
    const pending = chat.request("silent", null, 5000);
    client.disconnect();

    expect(client.state).toBe("closed");
    await expect(pending).rejects.toBeInstanceOf(ArrowConnectionError);

    // The server is still up, but an intentional disconnect must not reconnect.
    await sleep(700); // longer than the first backoff delay (500ms)
    expect(client.state).toBe("closed");
  });

  test("channel.destroy() removes the channel and stops delivering events", async () => {
    client = createClient(`ws://localhost:${port}`);
    await once(client, "connected");

    const chat = client.channel<ChatEvents>("chat");
    const received: string[] = [];
    chat.on("self", (d) => received.push(d.text));

    // Delivery works before destroy.
    const first = nextEvent(chat, "self");
    chat.emit("echo", { text: "one" });
    await first;
    expect(received).toEqual(["one"]);

    chat.destroy();

    // A fresh channel instance is returned after destroy.
    const chat2 = client.channel<ChatEvents>("chat");
    expect(chat2).not.toBe(chat);

    // Drive more traffic through the new channel; the old listener must stay silent.
    const second = nextEvent(chat2, "self");
    chat2.emit("echo", { text: "two" });
    await second;
    await sleep(100);
    expect(received).toEqual(["one"]); // old listener never fired again
  });
});
