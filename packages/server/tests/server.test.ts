import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { createServer, type ArrowServer } from "../src/index.ts";
import { encode, decode, createMessage, type WireMessage } from "@arrow-ws/shared";

// Fresh port range for this file; bumped per test so no two tests share a socket.
let portSeq = 3100;
let port = portSeq;
let server: ArrowServer<{ userId: string }> | undefined;
const openSockets: WebSocket[] = [];

beforeEach(() => {
  port = ++portSeq;
  server = undefined;
});

afterEach(() => {
  for (const ws of openSockets.splice(0)) {
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }
  server?.close(true);
  server = undefined;
});

/** A test WebSocket that records every decoded frame it receives. */
interface TestClient {
  ws: WebSocket;
  messages: WireMessage[];
}

/** Connect a raw client and resolve once open; reject if the upgrade fails first. */
function connect(headers?: Record<string, string>): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `ws://localhost:${port}`,
      (headers ? { headers } : undefined) as unknown as string[],
    );
    openSockets.push(ws);
    const messages: WireMessage[] = [];
    ws.addEventListener("message", (ev: MessageEvent) => {
      messages.push(decode(ev.data as string));
    });
    ws.addEventListener("open", () => resolve({ ws, messages }));
    ws.addEventListener("error", () => reject(new Error("connection failed")));
    ws.addEventListener("close", () => reject(new Error("connection closed before open")));
    setTimeout(() => reject(new Error("connect timeout")), 2000);
  });
}

/** Wait for the first recorded/incoming frame matching `pred`. */
function waitFor(
  tc: TestClient,
  pred: (m: WireMessage) => boolean,
  ms = 2000,
): Promise<WireMessage> {
  const existing = tc.messages.find(pred);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const handler = (ev: MessageEvent) => {
      const m = decode(ev.data as string);
      if (pred(m)) {
        tc.ws.removeEventListener("message", handler);
        resolve(m);
      }
    };
    tc.ws.addEventListener("message", handler);
    setTimeout(() => {
      tc.ws.removeEventListener("message", handler);
      reject(new Error("waitFor timeout"));
    }, ms);
  });
}

const send = (tc: TestClient, frame: WireMessage): void => tc.ws.send(encode(frame));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("createServer", () => {
  test("starts and accepts WebSocket connections", async () => {
    server = createServer<{ userId: string }>({ port }).listen();
    const tc = await connect();
    expect(tc.ws.readyState).toBe(WebSocket.OPEN);
  });

  test("middleware runs before channel handlers; ctx.state flows through", async () => {
    server = createServer<{ userId: string }>({ port });
    server.use(async (ctx, next) => {
      ctx.state.userId = ctx.headers.get("authorization")?.replace("Bearer ", "") ?? "anon";
      await next();
    });
    server
      .channel<{ whoami: null; "whoami:result": { userId: string } }>("chat")
      .on("whoami", (ctx) => ctx.emit("whoami:result", { userId: ctx.state.userId }));
    server.listen();

    const tc = await connect({ authorization: "Bearer bob" });
    send(tc, createMessage.event("chat", "whoami", null));
    const result = await waitFor(tc, (m) => m.event === "whoami:result");
    expect((result.data as { userId: string }).userId).toBe("bob");
  });

  test("middleware can reject a connection (401) and the client gets an error", async () => {
    server = createServer<{ userId: string }>({ port });
    server.use(async (ctx, next) => {
      if (!ctx.headers.get("authorization")) return ctx.reject(401, "Unauthorized");
      await next();
    });
    server.listen();

    // No auth header → the upgrade is refused, so the socket never opens.
    await expect(connect()).rejects.toThrow();
    // With auth it connects fine (proves the rejection was selective).
    const okClient = await connect({ authorization: "Bearer x" });
    expect(okClient.ws.readyState).toBe(WebSocket.OPEN);
  });

  test("channel.on() receives typed events from a connected client", async () => {
    server = createServer({ port });
    server
      .channel<{ echo: { text: string }; echoed: { text: string } }>("chat")
      .on("echo", (ctx, data) => ctx.emit("echoed", { text: data.text.toUpperCase() }));
    server.listen();

    const tc = await connect();
    send(tc, createMessage.event("chat", "echo", { text: "hi" }));
    const got = await waitFor(tc, (m) => m.event === "echoed");
    expect((got.data as { text: string }).text).toBe("HI");
  });

  test("ctx.to(roomId).emit() fans out only to members of that room", async () => {
    server = createServer({ port });
    server
      .channel<{ say: { text: string; roomId: string }; "message:new": { text: string } }>("chat")
      .on("say", (ctx, data) => ctx.to(data.roomId).emit("message:new", { text: data.text }));
    server.listen();

    const a = await connect();
    const b = await connect();
    send(a, createMessage.join("chat", "room-1"));
    send(b, createMessage.join("chat", "room-2"));
    await waitFor(a, (m) => m.type === "ack");
    await waitFor(b, (m) => m.type === "ack");

    send(a, createMessage.event("chat", "say", { text: "in-room-1", roomId: "room-1" }));

    const delivered = await waitFor(a, (m) => m.event === "message:new");
    expect((delivered.data as { text: string }).text).toBe("in-room-1");
    // B is in a different room and must not receive it.
    await sleep(150);
    expect(b.messages.filter((m) => m.event === "message:new")).toHaveLength(0);
  });

  test("ctx.reply() sends back only to the sender", async () => {
    server = createServer({ port });
    server
      .channel<{ ask: { q: string } }>("chat")
      .on("ask", (ctx) => ctx.reply({ pong: true }));
    server.listen();

    const a = await connect();
    const b = await connect();
    send(a, createMessage.request("chat", "ask", { q: "?" }, "req-1"));

    const res = await waitFor(a, (m) => m.type === "response");
    expect(res.requestId).toBe("req-1");
    expect((res.data as { pong: boolean }).pong).toBe(true);
    // The other client must see nothing.
    await sleep(150);
    expect(b.messages).toHaveLength(0);
  });

  test("ctx.broadcast() sends to other connections in the channel (not the sender)", async () => {
    server = createServer({ port });
    server
      .channel<{ announce: { text: string }; announced: { text: string } }>("chat")
      .on("announce", (ctx, data) => ctx.broadcast("announced", { text: data.text }));
    server.listen();

    const a = await connect();
    const b = await connect();
    send(a, createMessage.event("chat", "announce", { text: "hello all" }));

    const got = await waitFor(b, (m) => m.event === "announced");
    expect((got.data as { text: string }).text).toBe("hello all");
    // Broadcast excludes the sender.
    await sleep(150);
    expect(a.messages.filter((m) => m.event === "announced")).toHaveLength(0);
  });

  test("onJoin / onLeave hooks fire at the right times", async () => {
    const events: string[] = [];
    server = createServer<{ userId: string }>({ port });
    server.use(async (ctx, next) => {
      ctx.state.userId = "alice";
      await next();
    });
    server
      .channel("chat")
      .onJoin((ctx) => {
        events.push(`join:${ctx.state.userId}:${ctx.roomId}`);
      })
      .onLeave((ctx) => {
        events.push(`leave:${ctx.state.userId}:${ctx.roomId}`);
      });
    server.listen();

    const tc = await connect();
    // Correlate each ack by requestId; a bare `type === "ack"` match would find
    // the earlier join-ack still buffered and race ahead of the leave hook.
    send(tc, createMessage.join("chat", "room-1", "j1"));
    await waitFor(tc, (m) => m.type === "ack" && m.requestId === "j1");
    expect(events).toEqual(["join:alice:room-1"]);

    send(tc, createMessage.leave("chat", "room-1", "l1"));
    await waitFor(tc, (m) => m.type === "ack" && m.requestId === "l1");
    expect(events).toEqual(["join:alice:room-1", "leave:alice:room-1"]);
  });

  test("onLeave also fires when a socket disconnects while in a room", async () => {
    const events: string[] = [];
    server = createServer<{ userId: string }>({ port });
    server.channel("chat").onLeave((ctx) => {
      events.push(`leave:${ctx.roomId}`);
    });
    server.listen();

    const tc = await connect();
    send(tc, createMessage.join("chat", "room-1"));
    await waitFor(tc, (m) => m.type === "ack");
    tc.ws.close();
    await sleep(150);
    expect(events).toEqual(["leave:room-1"]);
  });

  test("handles malformed frames gracefully (no crash, sends error frame back)", async () => {
    server = createServer({ port });
    server
      .channel<{ echo: { text: string }; echoed: { text: string } }>("chat")
      .on("echo", (ctx, data) => ctx.emit("echoed", data));
    server.listen();

    const tc = await connect();
    tc.ws.send("this is not json{");
    const err = await waitFor(tc, (m) => m.type === "error");
    expect(typeof err.error).toBe("string");
    // The connection survives and still works afterwards.
    expect(tc.ws.readyState).toBe(WebSocket.OPEN);
    send(tc, createMessage.event("chat", "echo", { text: "ok" }));
    const echoed = await waitFor(tc, (m) => m.event === "echoed");
    expect((echoed.data as { text: string }).text).toBe("ok");
  });
});
