# sveltekit-chat — Arrow live-chat demo

A minimal SvelteKit app that uses **Arrow** (`@arrow-ws`) for a real-time,
room-based live chat over WebSocket.

> This whole folder is self-contained. **To remove the demo, just delete
> `sveltekit-chat/`** — nothing outside it is modified.

## How it fits together

Arrow's server is built on `Bun.serve`, so it runs as its **own Bun process**,
separate from SvelteKit's Vite/Node dev server:

```
┌────────────────────┐   ws://localhost:3001   ┌──────────────────────┐
│  Browser            │ ─────────────────────▶  │  arrow-server.ts     │
│  (@arrow-ws/client) │ ◀─────────────────────  │  (@arrow-ws/server)  │
└────────────────────┘   message:new / notice   └──────────────────────┘
        ▲
        │ served by
┌────────────────────┐
│  SvelteKit / Vite   │  http://localhost:5173
└────────────────────┘
```

- `arrow-server.ts` — the Arrow WebSocket server (channel `chat`, room `lobby`).
- `src/lib/chat-events.ts` — the event map, imported by **both** sides for
  end-to-end type safety.
- `src/routes/+page.svelte` — the chat UI; creates the Arrow client in the
  browser, joins the room, and emits/receives typed events.

The Arrow packages aren't published, so they're consumed straight from the
monorepo: `vite.config.ts` aliases `@arrow-ws/client` / `@arrow-ws/shared` to
their source, and Bun resolves `@arrow-ws/server` via the workspace symlinks in
the repo's `node_modules`.

## Run it

From this folder:

```bash
bun install        # installs SvelteKit + Vite (Arrow comes from the workspace)

# one command (starts both servers):
bun run dev:all

# ...or two terminals if you prefer separate logs:
bun run server     # Arrow WS server  → ws://localhost:3001
bun run dev        # SvelteKit app     → http://localhost:5173
```

Open <http://localhost:5173> in **two windows**, pick a name in each, and watch
messages land instantly.

## Scripts

| Script            | What it does                                  |
| ----------------- | --------------------------------------------- |
| `bun run dev:all` | Arrow server + SvelteKit together             |
| `bun run server`  | Just the Arrow WebSocket server (Bun)         |
| `bun run dev`     | Just the SvelteKit dev server (Vite)          |
| `bun run build`   | Production build of the SvelteKit app         |
| `bun run check`   | Type-check the app                            |
