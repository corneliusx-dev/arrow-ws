/**
 * The Arrow WebSocket server for the chat demo.
 *
 * Arrow's server is built on `Bun.serve`, so this runs as its own Bun process —
 * NOT inside SvelteKit's Vite/Node dev server. Start it with:
 *
 *     bun run server        # (from this folder)
 *
 * It resolves `@arrow-ws/server` via the workspace symlink in the repo's
 * node_modules, so no separate install of the Arrow packages is needed.
 */
import { createServer } from '@arrow-ws/server';
import type { ChatEvents } from './src/lib/chat-events';

const PORT = 3001;

const app = createServer({ port: PORT });
const chat = app.channel<ChatEvents>('chat');

// Relay a message to everyone in the room (the sender is a room member too, so
// they receive their own `message:new` and render it — no optimistic dupes).
chat.on('message:send', (ctx, data) => {
	const text = data.text.trim();
	if (!text) return;
	ctx.to(data.roomId).emit('message:new', {
		id: crypto.randomUUID(),
		user: data.user,
		text: text.slice(0, 2000),
		at: Date.now()
	});
});

// Presence: broadcast a system notice to the room on join / leave.
chat.on('presence:hello', (ctx, data) => {
	ctx.to(data.roomId).emit('system:notice', {
		text: `${data.user} joined #${data.roomId}`,
		at: Date.now()
	});
});

chat.on('presence:bye', (ctx, data) => {
	ctx.to(data.roomId).emit('system:notice', {
		text: `${data.user} left #${data.roomId}`,
		at: Date.now()
	});
});

chat.onJoin((ctx) => console.log(`[arrow] ${ctx.socketId} joined #${ctx.roomId}`));
chat.onLeave((ctx) => console.log(`[arrow] ${ctx.socketId} left #${ctx.roomId}`));

app.listen(() => console.log(`⚡ Arrow chat server on ws://localhost:${PORT}`));
