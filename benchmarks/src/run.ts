/**
 * Benchmark runner CLI.
 *
 * Runs the selected scenarios against the selected targets, each server in its own
 * subprocess, and prints comparison tables.
 *
 * @example
 * ```bash
 * bun run src/run.ts                                  # everything, defaults
 * bun run src/run.ts --scenario broadcast --subscribers 1000 --rounds 100
 * bun run src/run.ts --target arrow --scenario connect --connections 20000
 * ```
 *
 * Flags:
 *   --target       arrow | socketio | soketi | both | all | a,b   (default both)
 *                  `both` = arrow+socketio; `all` also runs soketi (install it
 *                  separately — see README); or pass a comma-separated list.
 *   --scenario     connect | broadcast | all       (default all)
 *   --connections  N   connect-storm connections   (default 5000)
 *   --subscribers  N   broadcast subscribers        (default 500)
 *   --rounds       N   broadcast fan-out rounds     (default 50)
 *   --messages     N   total fan-out messages; overrides --rounds (= N / subscribers)
 *   --port-base    N   first port to use            (default 4100)
 *
 * @packageDocumentation
 */
import { fmt, table } from "./metrics.ts";
import type { Target } from "./targets.ts";
import { arrowTarget } from "./targets/arrow.ts";
import { socketioTarget } from "./targets/socketio.ts";
import { soketiTarget } from "./targets/soketi.ts";
import { connectStorm, type ConnectStormResult } from "./scenarios/connect-storm.ts";
import { broadcastLatency, type BroadcastLatencyResult } from "./scenarios/broadcast-latency.ts";

interface Args {
  /** Comma-separated names, or `both` (arrow+socketio) / `all` (adds soketi). */
  target: string;
  scenario: "connect" | "broadcast" | "all";
  connections: number;
  subscribers: number;
  rounds: number;
  /** Total fan-out messages; when set, overrides `rounds` (= messages / subscribers). */
  messages: number | undefined;
  portBase: number;
}

function parseArgs(argv: string[]): Args {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg?.startsWith("--")) {
      const key = arg.slice(2);
      const value = argv[i + 1];
      if (value !== undefined && !value.startsWith("--")) {
        map.set(key, value);
        i++;
      } else {
        map.set(key, "true");
      }
    }
  }
  const num = (key: string, dflt: number): number => {
    const raw = map.get(key);
    const n = raw === undefined ? dflt : Number(raw);
    return Number.isFinite(n) ? n : dflt;
  };
  return {
    target: map.get("target") ?? "both",
    scenario: (map.get("scenario") as Args["scenario"]) ?? "all",
    connections: num("connections", 5000),
    subscribers: num("subscribers", 500),
    rounds: num("rounds", 50),
    messages: map.has("messages") ? num("messages", NaN) : undefined,
    portBase: num("port-base", 4100),
  };
}

const TARGETS_BY_NAME: Record<string, Target> = {
  arrow: arrowTarget,
  socketio: socketioTarget,
  soketi: soketiTarget,
};

/**
 * Resolve the `--target` flag to a target list. Accepts the aliases `both`
 * (arrow + socketio) and `all` (adds soketi), or a comma-separated list of names.
 */
function selectedTargets(which: string): Target[] {
  if (which === "both") return [arrowTarget, socketioTarget];
  if (which === "all") return [arrowTarget, socketioTarget, soketiTarget];
  const targets: Target[] = [];
  for (const name of which.split(",").map((s) => s.trim()).filter(Boolean)) {
    const target = TARGETS_BY_NAME[name];
    if (!target) {
      console.error(
        `Unknown target "${name}". Valid: ${Object.keys(TARGETS_BY_NAME).join(", ")}, both, all.`,
      );
      process.exit(1);
    }
    targets.push(target);
  }
  return targets;
}

function printConnectStorm(results: ConnectStormResult[]): void {
  console.log("\n▶ Connection storm\n");
  console.log(
    table(
      [
        ["target", 10],
        ["connected", 12],
        ["failed", 8],
        ["ramp (ms)", 12],
        ["RSS (MiB)", 11],
        ["KiB/conn", 10],
      ],
      results.map((r) => ({
        target: r.target,
        connected: `${r.connected}/${r.attempted}`,
        failed: String(r.failed),
        "ramp (ms)": fmt(r.rampMs, 0),
        "RSS (MiB)": fmt(r.rssMb, 1),
        "KiB/conn": fmt(r.rssPerConnKb, 1),
      })),
    ),
  );
}

function printBroadcast(results: BroadcastLatencyResult[]): void {
  console.log("\n▶ Broadcast fan-out latency\n");
  console.log(
    table(
      [
        ["target", 10],
        ["delivered", 14],
        ["p50 (ms)", 10],
        ["p95 (ms)", 10],
        ["p99 (ms)", 10],
        ["max (ms)", 10],
        ["msg/s", 12],
      ],
      results.map((r) => ({
        target: r.target,
        delivered: `${r.delivered}/${r.expected}`,
        "p50 (ms)": fmt(r.latencyMs.p50),
        "p95 (ms)": fmt(r.latencyMs.p95),
        "p99 (ms)": fmt(r.latencyMs.p99),
        "max (ms)": fmt(r.latencyMs.max),
        "msg/s": fmt(r.msgsPerSec, 0),
      })),
    ),
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const targets = selectedTargets(args.target);
  let port = args.portBase;

  console.log(
    `Arrow benchmarks — targets: ${targets.map((t) => t.name).join(", ")}; ` +
      `scenario: ${args.scenario}`,
  );
  console.log(
    `(Pusher is a hosted service and cannot run locally — benchmark it separately; see README.)`,
  );

  if (args.scenario === "connect" || args.scenario === "all") {
    const results: ConnectStormResult[] = [];
    for (const target of targets) {
      process.stdout.write(`  running connect-storm × ${target.name} …\n`);
      try {
        results.push(await connectStorm(target, { connections: args.connections, port: port++ }));
      } catch (err) {
        console.error(`  ⚠ ${target.name} skipped: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (results.length > 0) printConnectStorm(results);
  }

  if (args.scenario === "broadcast" || args.scenario === "all") {
    // If --messages is given, derive rounds so total ≈ messages; else use --rounds.
    const rounds =
      args.messages !== undefined
        ? Math.max(1, Math.round(args.messages / args.subscribers))
        : args.rounds;
    if (args.messages !== undefined) {
      console.log(
        `  broadcast: ${args.messages} messages requested → ${rounds} rounds × ` +
          `${args.subscribers} subscribers = ${rounds * args.subscribers} delivered`,
      );
    }
    const results: BroadcastLatencyResult[] = [];
    for (const target of targets) {
      process.stdout.write(`  running broadcast-latency × ${target.name} …\n`);
      try {
        results.push(
          await broadcastLatency(target, {
            subscribers: args.subscribers,
            rounds,
            port: port++,
          }),
        );
      } catch (err) {
        console.error(`  ⚠ ${target.name} skipped: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (results.length > 0) printBroadcast(results);
  }

  console.log("");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
