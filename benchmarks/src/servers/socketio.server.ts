/**
 * Standalone Socket.io server for benchmarking, run in its own subprocess by the
 * harness. Mirrors the Arrow server: one namespace, one handler that fans a
 * trigger out to every other connection (`socket.broadcast.emit`, which excludes
 * the sender — matching Arrow's `ctx.broadcast`).
 *
 * Prints `ready` on stdout once listening.
 *
 * Usage: `bun socketio.server.ts <port>`
 */
import { Server } from "socket.io";
import { TRIGGER_EVENT, FANOUT_EVENT, type FanoutPayload } from "../targets.ts";

const port = Number(process.argv[2] ?? process.env.PORT ?? 3000);

// Attach to a fresh HTTP server on `port`. WebSocket-only (no long-polling) so the
// comparison is transport-equivalent to Arrow's pure WebSocket.
const io = new Server(port, {
  transports: ["websocket"],
  // Benchmark payloads are tiny; keep the server from throttling.
  perMessageDeflate: false,
});

io.on("connection", (socket) => {
  socket.on(TRIGGER_EVENT, (data: FanoutPayload) => {
    socket.broadcast.emit(FANOUT_EVENT, data);
  });
});

console.log(`ready ${port}`);
