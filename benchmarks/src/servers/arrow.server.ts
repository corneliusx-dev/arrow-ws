/**
 * Standalone Arrow server for benchmarking, run in its own subprocess by the
 * harness. Exposes one benchmark channel whose only handler fans a trigger out to
 * every other connection — the minimal surface the scenarios exercise.
 *
 * Prints `ready` on stdout once listening; the harness waits for that line.
 *
 * Usage: `bun arrow.server.ts <port>`
 */
import { createServer } from "@arrow-ws/server";
import { BENCH_CHANNEL, TRIGGER_EVENT, FANOUT_EVENT, type FanoutPayload } from "../targets.ts";

const port = Number(process.argv[2] ?? process.env.PORT ?? 3000);

const app = createServer({ port });

app
  .channel<{ [TRIGGER_EVENT]: FanoutPayload; [FANOUT_EVENT]: FanoutPayload }>(BENCH_CHANNEL)
  .on(TRIGGER_EVENT, (ctx, data) => ctx.broadcast(FANOUT_EVENT, data));

app.listen(() => console.log(`ready ${port}`));
