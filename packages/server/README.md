# @arrow-ws/server

The Arrow WebSocket server — typed channels, rooms, middleware, and RPC on top of
`Bun.serve`, with zero runtime dependencies.

```bash
bun install
```

```ts
import { createServer } from "@arrow-ws/server";

const app = createServer({ port: 3000 });

const chat = app.channel<ChatEvents>("chat");
chat.on("message:send", (ctx, data) => {
  ctx.to(data.roomId).emit("message:new", { text: data.text, from: ctx.state.userId });
});

app.listen(() => console.log("⚡ Arrow running on :3000"));
```

## Scaling across multiple servers (Redis adapter)

A single Arrow server keeps every room and connection in memory, so
`ctx.to(room).emit(...)` and `ctx.broadcast(...)` only reach sockets on that one
process. To run several servers behind a load balancer and still have emits reach
everyone, plug in the **Redis adapter**. It publishes every room/broadcast emit to
a shared Redis pub/sub channel; each peer server receives it and delivers to its
own matching sockets.

```ts
import { createServer, createRedisAdapter } from "@arrow-ws/server";

const app = createServer({
  port: 3000,
  adapter: createRedisAdapter({ url: "redis://localhost:6379" }),
});
```

Point **every** server at the same Redis instance and the same channel name and
they behave as one. Your application code and the client API are unchanged —
scaling is a single config line.

Built on Bun's native Redis client, so the adapter adds **no npm dependency**.

```ts
createRedisAdapter({
  url: "redis://localhost:6379", // defaults to $REDIS_URL / $VALKEY_URL
  channel: "arrow:fanout",       // must match across the fleet
  // pub / sub: inject your own clients to reuse pooled connections
  // onError: (err) => log(err),
});
```

**Defaults & scope.** With no `adapter`, the server uses `createMemoryAdapter()`
— a single-server no-op. The Redis adapter propagates *messages*, not room
membership: `onJoin` / `onLeave` and presence still fire per server, for the
sockets on that server. Cross-fleet presence is a separate concern from message
fan-out.

To run:

```bash
bun run index.ts
bun test
```
