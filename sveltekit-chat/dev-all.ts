/**
 * Convenience runner: starts BOTH the Arrow WebSocket server (Bun) and the
 * SvelteKit dev server (Vite) in one command, streaming both logs here.
 *
 *     bun run dev:all
 *
 * Prefer two terminals if you want the logs separated:
 *     bun run server   # Arrow WS server on :3001
 *     bun run dev      # SvelteKit on :5173
 */
import { fileURLToPath } from 'node:url';

// Run Vite's bin directly (not via `bunx`) so each spawned process is the real
// child — killing it actually stops Vite, with no orphaned wrapper left behind.
const viteBin = fileURLToPath(
	new URL('./node_modules/vite/bin/vite.js', import.meta.url)
);

const procs = [
	Bun.spawn(['bun', 'run', 'arrow-server.ts'], {
		stdio: ['inherit', 'inherit', 'inherit']
	}),
	Bun.spawn(['bun', viteBin, 'dev'], {
		stdio: ['inherit', 'inherit', 'inherit']
	})
];

function shutdown() {
	for (const p of procs) p.kill();
	process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await Promise.race(procs.map((p) => p.exited));
shutdown();
