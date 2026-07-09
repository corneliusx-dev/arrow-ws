# @arrow-ws/benchmarks

Load testing and benchmarks for Arrow vs Socket.io — and notes on how Pusher fits
in. This is the **local harness** (phase 1): a reproducible rig for relative
comparison and regression tracking during development. Publishable capacity
numbers come from the **server phase** (below), not from a laptop.

## What it measures

Two scenarios today, each mapping to one of Arrow's headline claims:

| Scenario | Question | Metrics |
| --- | --- | --- |
| **connect-storm** | How many concurrent connections can one server hold? | connections opened, ramp time, server RSS, KiB/connection |
| **broadcast-latency** | How fast does one message reach everyone? | delivery p50/p95/p99/max, delivered messages/sec |

Each system under test runs its **server in a dedicated subprocess**; the load
generator runs in the main process. So server CPU/memory is measured for the
server alone — and it mirrors the real deployment shape (server on one box,
generators on others).

The arrow and socketio targets use each system's **real client**
(`@arrow-ws/client`, `socket.io-client`), WebSocket transport only, reconnection
disabled — so the comparison reflects the actual protocol overhead a user ships
with. The **soketi** target speaks the Pusher protocol over Bun's native
WebSocket (see [Soketi](#soketi-head-to-head) below).

## Running

```bash
bun install                 # from the repo root

cd benchmarks
bun run src/run.ts                                   # arrow + socketio, all scenarios
bun run src/run.ts --scenario broadcast --subscribers 1000 --rounds 100
bun run src/run.ts --scenario broadcast --messages 100000   # total msgs, derives rounds
bun run src/run.ts --target arrow --scenario connect --connections 20000
bun run src/run.ts --target all                      # add soketi (see below)
```

Flags: `--target arrow|socketio|soketi|both|all|a,b` · `--scenario
connect|broadcast|all` · `--connections N` · `--subscribers N` · `--rounds N` ·
`--messages N` (total broadcast messages; overrides `--rounds`) · `--port-base N`.

`both` = arrow + socketio (default). `all` also runs soketi. Or pass a
comma-separated list, e.g. `--target arrow,soketi`. A target that fails to start
(e.g. soketi not installed) is skipped with a warning rather than aborting the run.

Smoke-test the rig itself (tiny runs, not a benchmark):

```bash
bun test
```

## ⚠️ Run under WSL2 / Linux, not native Windows

Two reasons:

1. **Memory sampling** reads `/proc/<pid>/statm`, which exists on Linux and WSL2.
   On native Windows the `RSS` / `KiB/conn` columns show `—`.
2. **File-descriptor limits.** Native Windows caps concurrent sockets far below
   what Arrow can hold, so a connect-storm hits the OS wall, not the server's.
   Under Linux, raise the limit before large runs:

   ```bash
   ulimit -n 1000000
   ```

Even under WSL2, treat local numbers as **relative** (Arrow vs Socket.io on the
same box, same run) — not as capacity claims. The generator and server share one
machine's CPU, and localhost has no real network stack.

## Phase 2 — the publishable (server) run

To substantiate claims like "~75,000 connections on one €50 server" and "N× vs
Pusher", run on real hardware:

- **Server under test:** one Hetzner/Netcup-class box (matches Arrow's stack and
  the marketing claim). Tune `ulimit -n`, `net.core.somaxconn`,
  `net.ipv4.ip_local_port_range`, `fs.file-max`.
- **Load generators:** one or more *separate* machines in the same
  region/datacenter, so the generator never competes with the server for CPU.
  This harness is already split for that — point the generators at the server's
  public host instead of `localhost` (a small addition to the target connect
  URLs).
- Capture the same metrics plus server CPU; run each scenario 3× and report the
  median.

## Soketi (head-to-head)

[Soketi](https://soketi.app) is the open-source, Pusher-compatible WebSocket
server (built on uWebSockets.js) — Arrow's closest self-hostable competitor. The
`soketi` target runs it as its own process and drives it head-to-head in the same
scenarios.

Because Soketi speaks the **Pusher protocol**, not Arrow's, this target does not
use `@arrow-ws/client`. It hand-rolls the small slice of the Pusher protocol the
scenarios need, over Bun's native `WebSocket` (no `pusher-js` dependency):

- **Subscribers** connect to `ws://host:port/app/<key>`, wait for
  `pusher:connection_established`, and `pusher:subscribe` to a public channel.
- **Fan-out** is triggered via Soketi's HTTP API — an HMAC-signed
  `POST /apps/<id>/events`, exactly what a Pusher server SDK sends. This is the
  **one asymmetry** vs the arrow/socketio targets, which trigger over the
  publisher's WebSocket. It is the canonical Pusher/Soketi broadcast path (public
  channels have no client→client broadcast), so it is the fair representation —
  but the publish hop is HTTP, not WS. Keep it in mind when reading `broadcast`
  p50s.

### Installing / running Soketi

Soketi is **not** a workspace dependency (it pulls in native uWebSockets.js +
aws-sdk and is Linux/Node-oriented). Install it separately, then:

```bash
bun run src/run.ts --target all            # default launch: npx -y @soketi/soketi start
# or point at your own install / command:
SOKETI_CMD="soketi start" bun run src/run.ts --target soketi
```

The target configures Soketi's built-in default app via env vars
(`SOKETI_DEFAULT_APP_ID=app-id`, `…_KEY=app-key`, `…_SECRET=app-secret`) and
probes `GET /` for readiness.

> **⚠️ Node version:** Soketi's `uWebSockets.js` ships prebuilt binaries for
> **Node 14 / 16 / 18 only**. On Node 20+ it fails to boot with
> `Cannot find module './uws_*.node'`. Run Soketi under Node 18 (e.g. `nvm use
> 18`) or via its Docker image. The harness's own load generator still runs under
> Bun — only the Soketi *server* process needs Node 18.
>
> **RSS accuracy:** the `connect-storm` RSS column reads `/proc/<pid>/statm` of
> the launched process. Run Soketi as a **native** Node process (not Docker) for
> that column to reflect the server; via Docker the pid is the CLI, not Soketi.

## Pusher

Pusher is a **hosted SaaS** — it cannot run locally, so it is deliberately absent
from this harness. Benchmark it separately and honestly:

- Hit the real service via its SDK, **within a plan's connection limit**, and
  measure latency/throughput. Label results clearly as a hosted-service
  comparison — their network and rate limits are part of the measurement.
- **Respect Pusher's Terms of Service on load testing.** Do not flood their
  infrastructure with tens of thousands of connections.
- The connection-count comparison in Arrow's marketing should come from *Arrow's
  measured capacity on one server* vs *Pusher's published per-tier connection
  limits* — not from a synthetic flood of Pusher.

## Layout

```
benchmarks/
├── src/
│   ├── metrics.ts             Histogram (p50/p95/p99), RSS sampler, table formatting
│   ├── targets.ts             Target/BenchClient interfaces + subprocess spawner
│   ├── targets/
│   │   ├── arrow.ts           Arrow target (real @arrow-ws/client)
│   │   ├── socketio.ts        Socket.io target (real socket.io-client)
│   │   └── soketi.ts          Soketi target (hand-rolled Pusher protocol, no deps)
│   ├── servers/
│   │   ├── arrow.server.ts    Standalone Arrow server (spawned)
│   │   └── socketio.server.ts Standalone Socket.io server (spawned)
│   ├── scenarios/
│   │   ├── connect-storm.ts
│   │   └── broadcast-latency.ts
│   └── run.ts                 CLI orchestrator + result tables
└── tests/
    └── smoke.test.ts          Proves the harness works (tiny runs)
```
