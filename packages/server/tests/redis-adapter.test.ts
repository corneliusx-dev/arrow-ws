import { test, expect, describe, afterEach } from "bun:test";
import { createServer, createMemoryAdapter, createRedisAdapter, type ArrowServer } from "../src/index.ts";
import type { RedisPubSub } from "../src/index.ts";
import type { ServerFanout } from "../src/index.ts";
import { encode, decode, createMessage, type WireMessage } from "@arrow-ws/shared";

/**
 * A controllable stand-in for one Bun `RedisClient`, used to drive the adapter's
 * publish/subscribe logic without a Redis server. It records what was published
 * and exposes the registered listener so a test can simulate inbound frames.
 */
function fakeClient() {
  const published: Array<{ channel: string; message: string }> = [];
  let listener: ((message: string, channel: string) => void) | undefined;
  const state = { subscribedTo: undefined as string | undefined, unsubscribed: false, closed: false };
  const client: RedisPubSub = {
    publish(channel, message) {
      published.push({ channel, message });
      return Promise.resolve(1);
    },
    subscribe(channel, l) {
      state.subscribedTo = channel;
      listener = l;
      return Promise.resolve(1);
    },
    unsubscribe() {
      state.unsubscribed = true;
      return Promise.resolve();
    },
    close() {
      state.closed = true;
    },
  };
  return {
    client,
    published,
    state,
    /** Push a raw frame into the subscribe listener, as Redis would on delivery. */
    receive: (message: string, channel = state.subscribedTo ?? "") => listener?.(message, channel),
  };
}

const roomFanout: ServerFanout = {
  scope: "room",
  channel: "chat",
  roomId: "room-1",
  frame: createMessage.event("chat", "message:new", { text: "hi" }, "room-1"),
};

describe("createMemoryAdapter", () => {
  test("is a no-op: never delivers, never throws", () => {
    const adapter = createMemoryAdapter();
    let delivered = 0;
    // bind + publish + close must all be safe and silent for a single server.
    expect(() => {
      adapter.bind(() => {
        delivered++;
      });
      adapter.publish(roomFanout);
      adapter.close();
    }).not.toThrow();
    expect(delivered).toBe(0);
  });
});

describe("createRedisAdapter", () => {
  test("publish serializes an origin-tagged envelope onto the channel", async () => {
    const pub = fakeClient();
    const sub = fakeClient();
    const adapter = createRedisAdapter({ pub: pub.client, sub: sub.client, channel: "arrow:test" });
    await adapter.bind(() => {});

    adapter.publish(roomFanout);

    expect(pub.published).toHaveLength(1);
    expect(pub.published[0]!.channel).toBe("arrow:test");
    const envelope = JSON.parse(pub.published[0]!.message) as { origin: string; fanout: ServerFanout };
    expect(typeof envelope.origin).toBe("string");
    expect(envelope.fanout).toEqual(roomFanout);
    // Subscription is set up on the sub client, not the pub client.
    expect(sub.state.subscribedTo).toBe("arrow:test");
  });

  test("delivers fan-outs from a peer server", async () => {
    const pub = fakeClient();
    const sub = fakeClient();
    const delivered: ServerFanout[] = [];
    const adapter = createRedisAdapter({ pub: pub.client, sub: sub.client, channel: "arrow:test" });
    await adapter.bind((f) => delivered.push(f));

    sub.receive(JSON.stringify({ origin: "another-server", fanout: roomFanout }));

    expect(delivered).toEqual([roomFanout]);
  });

  test("ignores the echo of its own publish (no infinite loop)", async () => {
    const pub = fakeClient();
    const sub = fakeClient();
    const delivered: ServerFanout[] = [];
    const adapter = createRedisAdapter({ pub: pub.client, sub: sub.client, channel: "arrow:test" });
    await adapter.bind((f) => delivered.push(f));

    adapter.publish(roomFanout);
    // Redis fans a publish out to every subscriber — including our own. Feeding our
    // exact published payload back must not re-deliver it locally.
    sub.receive(pub.published[0]!.message);

    expect(delivered).toHaveLength(0);
  });

  test("reports malformed inbound frames via onError instead of throwing", async () => {
    const pub = fakeClient();
    const sub = fakeClient();
    let captured: unknown;
    const adapter = createRedisAdapter({
      pub: pub.client,
      sub: sub.client,
      channel: "arrow:test",
      onError: (err) => {
        captured = err;
      },
    });
    await adapter.bind(() => {
      throw new Error("must not deliver a malformed frame");
    });

    expect(() => sub.receive("not json{")).not.toThrow();
    expect(captured).toBeInstanceOf(Error);
  });

  test("close unsubscribes but leaves injected clients for the caller to manage", async () => {
    const pub = fakeClient();
    const sub = fakeClient();
    const adapter = createRedisAdapter({ pub: pub.client, sub: sub.client });
    await adapter.bind(() => {});
    await adapter.close();

    // Always releases its subscription...
    expect(sub.state.unsubscribed).toBe(true);
    // ...but never closes connections it did not create — the caller owns those.
    expect(sub.state.closed).toBe(false);
    expect(pub.state.closed).toBe(false);
  });
});

/**
 * An in-process pub/sub bus that hands out {@link RedisPubSub} client handles all
 * wired to the same channels — a faithful stand-in for a shared Redis server, so
 * two real Arrow servers can be tested talking to each other.
 */
class FakeRedisHub {
  private readonly channels = new Map<string, Set<(message: string, channel: string) => void>>();

  client(): RedisPubSub {
    const mine: Array<[string, (message: string, channel: string) => void]> = [];
    return {
      publish: (channel, message) => {
        const listeners = this.channels.get(channel);
        if (listeners) for (const l of [...listeners]) l(message, channel);
        return Promise.resolve(listeners?.size ?? 0);
      },
      subscribe: (channel, listener) => {
        let listeners = this.channels.get(channel);
        if (!listeners) {
          listeners = new Set();
          this.channels.set(channel, listeners);
        }
        listeners.add(listener);
        mine.push([channel, listener]);
        return Promise.resolve(1);
      },
      unsubscribe: (channel) => {
        for (const [c, l] of mine) if (c === channel) this.channels.get(c)?.delete(l);
        return Promise.resolve();
      },
      close: () => {
        for (const [c, l] of mine) this.channels.get(c)?.delete(l);
      },
    };
  }
}

type ChatEvents = {
  say: { text: string; roomId: string };
  "message:new": { text: string };
};

describe("horizontal scaling across two servers", () => {
  let portSeq = 3300;
  const servers: ArrowServer<Record<string, unknown>>[] = [];
  const openSockets: WebSocket[] = [];

  afterEach(() => {
    for (const ws of openSockets.splice(0)) {
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    }
    for (const s of servers.splice(0)) s.close(true);
  });

  /** Stand up an Arrow server whose `chat` channel echoes `say` into a room. */
  function makeServer(port: number, hub: FakeRedisHub): ArrowServer<Record<string, unknown>> {
    const app = createServer({
      port,
      adapter: createRedisAdapter({ pub: hub.client(), sub: hub.client(), channel: "arrow:scale-test" }),
    });
    app
      .channel<ChatEvents>("chat")
      .on("say", (ctx, data) => ctx.to(data.roomId).emit("message:new", { text: data.text }));
    app.listen();
    servers.push(app);
    return app;
  }

  interface TestClient {
    ws: WebSocket;
    messages: WireMessage[];
  }

  function connect(port: number): Promise<TestClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${port}`);
      openSockets.push(ws);
      const messages: WireMessage[] = [];
      ws.addEventListener("message", (ev: MessageEvent) => messages.push(decode(ev.data as string)));
      ws.addEventListener("open", () => resolve({ ws, messages }));
      ws.addEventListener("error", () => reject(new Error("connection failed")));
      setTimeout(() => reject(new Error("connect timeout")), 2000);
    });
  }

  function waitFor(tc: TestClient, pred: (m: WireMessage) => boolean, ms = 2000): Promise<WireMessage> {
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

  test("a room emit on one server reaches a client on another server", async () => {
    const hub = new FakeRedisHub();
    const portA = ++portSeq;
    const portB = ++portSeq;
    makeServer(portA, hub);
    makeServer(portB, hub);

    const onA = await connect(portA); // will join room-1 via server A
    const onB = await connect(portB); // will join room-1 via server B
    const bystander = await connect(portB); // joins room-2, must stay silent

    send(onA, createMessage.join("chat", "room-1"));
    send(onB, createMessage.join("chat", "room-1"));
    send(bystander, createMessage.join("chat", "room-2"));
    await waitFor(onA, (m) => m.type === "ack");
    await waitFor(onB, (m) => m.type === "ack");
    await waitFor(bystander, (m) => m.type === "ack");

    // Emit happens on server A; onB is connected to server B entirely.
    send(onA, createMessage.event("chat", "say", { text: "cross-server", roomId: "room-1" }));

    const localHit = await waitFor(onA, (m) => m.event === "message:new");
    expect((localHit.data as { text: string }).text).toBe("cross-server");

    const remoteHit = await waitFor(onB, (m) => m.event === "message:new");
    expect((remoteHit.data as { text: string }).text).toBe("cross-server");

    // The room-2 client on server B must not receive a room-1 emit.
    await sleep(150);
    expect(bystander.messages.filter((m) => m.event === "message:new")).toHaveLength(0);
  });

  test("a channel broadcast on one server reaches clients on another server", async () => {
    const hub = new FakeRedisHub();
    const portA = ++portSeq;
    const portB = ++portSeq;
    const appA = makeServer(portA, hub);
    // Add a broadcast handler to A's channel.
    appA
      .channel<ChatEvents & { announce: { text: string }; announced: { text: string } }>("chat")
      .on("announce", (ctx, data) => ctx.broadcast("announced", { text: data.text }));
    makeServer(portB, hub);

    const onA = await connect(portA);
    const onB = await connect(portB);

    send(onA, createMessage.event("chat", "announce", { text: "to everyone" }));

    // Sender's own server excludes the sender, but the client on server B receives it.
    const remoteHit = await waitFor(onB, (m) => m.event === "announced");
    expect((remoteHit.data as { text: string }).text).toBe("to everyone");

    await sleep(150);
    expect(onA.messages.filter((m) => m.event === "announced")).toHaveLength(0);
  });
});
