# Arrow ⚡

### Real-time WebSocket infrastructure — built for developers, priced for humans.

> _"You shoot a message. It lands instantly."_

---

## What is Arrow?

Arrow is an open-source WebSocket library and (optionally) a hosted real-time infrastructure service. It is built on top of Bun's native WebSocket engine, designed to be the fastest and most developer-friendly alternative to Socket.io and Pusher.

Arrow is two things at once:

1. **A library** — `npm install @arrow-ws/server` + `@arrow-ws/client`. Self-host for free, forever.
2. **A cloud service** — point your client at Arrow's servers instead of your own. Pay a fair price. No per-message nonsense.

---

## The Problem

### With Socket.io

- Too much boilerplate to get started
- Confusing broadcast API (`io.to()` vs `socket.to()` vs `socket.broadcast.to()`)
- TypeScript support is bolted on, not built in
- Scaling requires a Redis adapter that is painful to set up
- Feels like a 2013 library maintained in 2026

### With Pusher

- Extremely expensive per connection and per message
- You do not own your infrastructure
- Locked into their protocol and SDK
- $499/month for 10,000 connections — on hardware that costs $30

---

## The Solution: Arrow

Arrow fixes both. It has the DX of a modern TypeScript-first library, the speed of Bun, and the pricing of a company that actually respects its users.

---

## Name & Brand

|                 |                                                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Name**        | Arrow                                                                                                                                                              |
| **Tagline**     | _Real-time, without the nonsense._                                                                                                                                 |
| **Domain**      | `arrow.ws`                                                                                                                                                         |
| **npm scope**   | `@arrow-ws/server`, `@arrow-ws/client`                                                                                                                             |
| **GitHub**      | `github.com/corneliusx-dev/arrow-ws`                                                                                                                               |
| **Why "Arrow"** | Arrows are fast, directed, and land exactly where you aim them — just like WebSocket messages. The quiver (server) holds connections. You nock and release (emit). |

---

## Unique Selling Points

### 1. TypeScript-first, end to end

Define your event schema **once** in a shared file. Import it on both the server and client. Get full autocomplete, type errors, and zero `any` — no manual casting, no syncing two separate type definitions.

```ts
// shared/events.ts — define once, use everywhere
export type ChatEvents = {
  "message:send": { text: string; roomId: string };
  "message:new": { text: string; from: string; at: Date };
};
```

No other WebSocket library does this as cleanly as Arrow.

### 2. Built on Bun — genuinely fast

Bun's WebSocket implementation is built on top of uWebSockets, one of the fastest WebSocket engines in existence. Arrow adds zero overhead on top. One €50 server handles ~75,000 concurrent connections — 7x more than what Pusher charges $499/month for.

### 3. The simplest API in the category

Two lines to start a server. Two lines to connect a client. No namespaces, no adapters to configure, no `io` vs `socket` confusion.

### 4. Rooms built in, not bolted on

`ctx.to("room-id").emit(...)` — that's it. No manual room tracking, no `socket.join()` race conditions.

### 5. RPC out of the box

Most WebSocket libraries only give you fire-and-forget. Arrow adds `channel.request()` — send an event, await a typed response, with automatic timeout. Like `fetch()` but over WebSocket.

### 6. Self-host or use the cloud — same API

Whether you run Arrow on your own Bun server or use Arrow Cloud, your application code is identical. Switching is one config line.

### 7. Priced like we respect developers

Arrow Cloud is 50–60% cheaper than Pusher with more connections per tier. The open-source version is free forever.

---

## Core Features

### Library (open source)

| Feature           | Description                                                        |
| ----------------- | ------------------------------------------------------------------ |
| Typed channels    | Define events with a TypeScript type, get safety on both sides     |
| Rooms             | Join/leave rooms within a channel with `ctx.to(roomId)`            |
| Middleware        | Async middleware chain for auth, logging, rate limiting            |
| RPC               | `request()` / `response()` for awaitable server calls              |
| Auto-reconnect    | Exponential or linear backoff, configurable retries                |
| Lifecycle hooks   | `onJoin`, `onLeave`, `onConnect`, `onDisconnect`                   |
| Presence          | Know who is online in a channel/room                               |
| Binary messages   | Support for `ArrayBuffer` alongside JSON                           |
| Bun-native        | Uses `Bun.serve` — no Node.js required, but Node compat mode works |
| Redis adapter     | Optional plug-in for horizontal scaling across multiple servers    |
| Zero dependencies | The core library has no runtime npm dependencies                   |

### Cloud service (Arrow Cloud)

| Feature          | Description                                                            |
| ---------------- | ---------------------------------------------------------------------- |
| Managed servers  | We run the Bun servers, you ship the code                              |
| Global edge      | Servers in EU, US, and Asia — connections routed to the nearest region |
| Dashboard        | Live connection count, message throughput, error rates                 |
| Usage alerts     | Get notified before you hit plan limits                                |
| REST API         | Publish events from your backend without a WebSocket connection        |
| Webhooks         | Arrow calls your server when events happen                             |
| Log retention    | 7-day message log for debugging                                        |
| DDoS protection  | Built-in                                                               |
| 99.9% uptime SLA | On paid plans                                                          |

---

## Architecture

```
Client (browser / mobile / server)
    │
    │  WebSocket (wss://)
    ▼
Arrow Server (Bun.serve)
    │
    ├── Middleware chain (auth, rate limit, logging)
    │
    ├── Channel registry
    │       ├── "chat"    → Room registry → Set<SocketId>
    │       ├── "notifications" → ...
    │       └── "presence" → ...
    │
    ├── Message router
    │       ├── event    → dispatch to room/channel
    │       ├── request  → dispatch + reply with requestId
    │       ├── join     → add socket to room
    │       └── leave    → remove socket from room
    │
    └── Adapter layer
            ├── MemoryAdapter   (default, single server)
            └── RedisAdapter    (multi-server, plug-in)
```

### Wire Protocol

All messages are JSON with a fixed envelope:

```ts
{
  type:      "event" | "request" | "response" | "join" | "leave" | "error"
  channel:   string        // e.g. "chat"
  event?:    string        // e.g. "message:send"
  data?:     unknown       // payload
  requestId?: string       // for RPC matching
  roomId?:   string        // for join/leave
  error?:    string        // for error frames
}
```

---

## API Design

### Server

```ts
import { createServer } from "@arrow-ws/server";

const app = createServer({ port: 3000 });

// Middleware
app.use(async (ctx, next) => {
  const token = ctx.headers.get("authorization");
  if (!token) return ctx.reject(401, "Unauthorized");
  ctx.state.userId = await verifyToken(token);
  await next();
});

// Typed channel
const chat = app.channel<ChatEvents>("chat");

chat.on("message:send", (ctx, data) => {
  ctx.to(data.roomId).emit("message:new", {
    text: data.text,
    from: ctx.state.userId,
    at: new Date(),
  });
});

chat.onJoin((ctx) => console.log(`${ctx.state.userId} joined`));
chat.onLeave((ctx) => console.log(`${ctx.state.userId} left`));

app.listen(() => console.log("⚡ Arrow running on :3000"));
```

### Client

```ts
import { createClient } from "@arrow-ws/client";
import type { ChatEvents } from "../shared/events";

const client = createClient("wss://localhost:3000", {
  reconnect: true,
  backoff: "exponential",
  headers: { authorization: "Bearer <token>" },
});

const chat = client.channel<ChatEvents>("chat");

// Typed emit — TS error if shape is wrong
chat.emit("message:send", { text: "hello", roomId: "room-1" });

// Typed listener — data is fully typed
chat.on("message:new", (data) => console.log(`${data.from}: ${data.text}`));

// RPC
const result = await chat.request("message:send", {
  text: "ping",
  roomId: "r1",
});

// Rooms
await chat.join("room-1");
await chat.leave("room-1");

// Lifecycle
client.on("connected", () => console.log("🟢 online"));
client.on("disconnected", () => console.log("🔴 offline"));
client.on("reconnecting", ({ attempt }) => console.log(`retry #${attempt}`));
```

---

## Tech Stack

| Layer                  | Technology                               |
| ---------------------- | ---------------------------------------- |
| Runtime                | Bun                                      |
| Language               | TypeScript (strict mode)                 |
| WebSocket engine       | Bun native (`Bun.serve`)                 |
| Pub/Sub (multi-server) | Redis (optional adapter)                 |
| Package manager        | Bun workspaces (monorepo)                |
| Testing                | Bun test                                 |
| CI                     | GitHub Actions                           |
| Cloud infra            | Hetzner / Netcup (EU-first, cheap, fast) |
| Cloud orchestration    | Docker + custom Bun process manager      |

---

## Monorepo Structure

```
arrow-ws/
├── packages/
│   ├── server/          @arrow-ws/server
│   │   ├── src/
│   │   │   ├── index.ts         createServer()
│   │   │   ├── channel.ts       ServerChannel class
│   │   │   ├── context.ts       ctx object (emit, to, reply, state…)
│   │   │   ├── middleware.ts    Middleware chain
│   │   │   ├── room.ts          Room registry
│   │   │   └── adapters/
│   │   │       ├── types.ts     Adapter interface + ServerFanout
│   │   │       ├── memory.ts    Default single-server adapter
│   │   │       └── redis.ts     Horizontal scaling adapter
│   │   └── package.json
│   │
│   ├── client/          @arrow-ws/client
│   │   ├── src/
│   │   │   ├── index.ts         createClient()
│   │   │   ├── channel.ts       ClientChannel class
│   │   │   └── socket.ts        VoltSocket reconnect wrapper
│   │   └── package.json
│   │
│   └── shared/          @arrow-ws/shared
│       ├── src/
│       │   └── protocol.ts      WireMessage type + encode/decode
│       └── package.json
│
├── examples/
│   ├── chat-room/       Full chat app demo
│   ├── live-cursors/    Multiplayer cursor tracking
│   └── notifications/   Server → client push notifications
│
├── benchmarks/          Load tests vs Socket.io (connect-storm, fan-out latency)
├── docs/                Documentation site
└── package.json         Bun workspace root
```

---

## Roadmap

### Phase 1 — Core library (Weeks 1–4)

- [ ] `createServer` with channel + room support
- [ ] `createClient` with typed channels + auto-reconnect
- [ ] Shared wire protocol
- [ ] Middleware chain
- [ ] RPC (`request` / `response`)
- [x] Memory adapter (single server)
- [ ] Basic test suite

### Phase 2 — DX polish (Weeks 5–6)

- [ ] Shared types end-to-end (server + client same generic)
- [ ] Presence API (who is online)
- [ ] Binary message support
- [ ] `ctx.broadcast()` shorthand
- [ ] Error handling + typed server errors
- [ ] JSDoc on every public API

### Phase 3 — Scale (Weeks 7–9)

- [x] Redis adapter for multi-server deployments
- [ ] Horizontal scaling guide
- [ ] Load testing + benchmarks vs Socket.io and Pusher
- [ ] Publish benchmarks publicly

### Phase 4 — Open Source Launch (Week 10)

- [ ] GitHub repo (MIT license)
- [ ] README with 30-second quickstart
- [ ] Chat room + live cursor example apps
- [ ] Comparison page vs Socket.io / Pusher
- [ ] Post on Hacker News / Reddit / X

### Phase 5 — Arrow Cloud (Months 4–6)

- [ ] Account + dashboard
- [ ] Usage metering
- [ ] Managed Bun servers (EU region first)
- [ ] REST API for server-side event publishing
- [ ] Webhook support
- [ ] Billing integration (Stripe)
- [ ] Free tier launch

---

## Pricing (Arrow Cloud)

Pricing is per concurrent connection — not per message. Messages are free.

| Plan     | Price   | Connections | vs Pusher equivalent              |
| -------- | ------- | ----------- | --------------------------------- |
| Free     | €0      | 200         | Pusher Free (200 conn)            |
| Starter  | €19/mo  | 1,000       | Pusher Startup $49 (500 conn)     |
| Pro      | €49/mo  | 5,000       | Pusher Pro $99 (2,000 conn)       |
| Business | €149/mo | 15,000      | Pusher Business $299 (5,000 conn) |
| Scale    | €349/mo | 50,000      | Pusher Premium $499 (10,000 conn) |

Arrow gives **3–5x more connections** at roughly **half the price** on every tier.

**Why no per-message pricing?**
Because it is hostile to developers. You should not have to stress about how many messages your app sends. Arrow charges for connections — the resource that actually costs money to hold open.

---

## Competitive Positioning

|                        | Arrow        | Socket.io        | Pusher   |
| ---------------------- | ------------ | ---------------- | -------- |
| Self-host              | ✅           | ✅               | ❌       |
| Hosted option          | ✅ (planned) | ❌               | ✅       |
| TypeScript-first       | ✅           | Partial          | Partial  |
| Shared event types     | ✅           | ❌               | ❌       |
| Built on Bun           | ✅           | ❌               | ❌       |
| RPC pattern            | ✅           | ❌               | ❌       |
| Per-message pricing    | ❌ (never)   | N/A              | ✅ (bad) |
| Open source            | ✅ (MIT)     | ✅ (MIT)         | ❌       |
| Price / 5k connections | €49/mo       | Free (self-host) | $99/mo   |

---

## Open Source Strategy

- MIT license — use it anywhere, including commercial projects
- Library is free forever, cloud is the business model
- Contributions welcome, governed by a simple CLA
- Maintain a public roadmap on GitHub
- First-class community: Discord server, GitHub Discussions

---

## Why This Will Work

1. The pain is real — Pusher is genuinely too expensive for what it offers
2. Socket.io is showing its age — the TypeScript DX is noticeably worse than modern alternatives
3. Bun gives a real technical edge — fewer servers needed means real cost savings to pass on
4. The library builds trust — developers adopt the OSS version, then pay for the cloud when they scale
5. EU hosting is underserved — most real-time SaaS is US-first; Arrow can be EU-first (GDPR-friendly, low latency for European users)

---

_Arrow — shoot your messages._
