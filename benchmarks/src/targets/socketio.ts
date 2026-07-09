/**
 * The Socket.io target: spawns the Socket.io server and connects with the real
 * `socket.io-client`, WebSocket transport only, reconnection disabled — the same
 * ground rules as the Arrow target so the comparison is fair.
 *
 * @packageDocumentation
 */
import { io } from "socket.io-client";
import { spawnBunServer, type BenchClient, type Target } from "../targets.ts";

const SERVER_SCRIPT = `${import.meta.dir}/../servers/socketio.server.ts`;
const CONNECT_TIMEOUT_MS = 15_000;

export const socketioTarget: Target = {
  name: "socketio",

  spawnServer(port) {
    return spawnBunServer(SERVER_SCRIPT, port);
  },

  connect(port): BenchClient {
    const socket = io(`http://localhost:${port}`, {
      transports: ["websocket"],
      reconnection: false,
      forceNew: true, // each BenchClient is its own connection, not a shared manager
    });

    const connected = new Promise<void>((resolve, reject) => {
      socket.on("connect", () => resolve());
      socket.on("connect_error", (err: Error) => reject(err));
      setTimeout(() => reject(new Error("socketio connect timeout")), CONNECT_TIMEOUT_MS);
    });

    return {
      connected,
      onMessage: (event, handler) => {
        socket.on(event, handler);
      },
      emit: (event, data) => {
        socket.emit(event, data);
      },
      close: () => {
        socket.close();
      },
    };
  },
};
