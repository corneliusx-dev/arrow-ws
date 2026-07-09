/**
 * The chat channel's event map — defined once, imported by BOTH the Arrow server
 * (`arrow-server.ts`) and the browser client (`+page.svelte`). This single
 * definition is what gives end-to-end type safety: `emit` / `on` payloads are
 * checked against these shapes on each side.
 */
export type ChatEvents = {
	/** client → server: a user sends a chat message to a room. */
	'message:send': { text: string; user: string; roomId: string };
	/** server → clients in room: a new chat message to render. */
	'message:new': { id: string; user: string; text: string; at: number };
	/** client → server: announce arrival after joining a room. */
	'presence:hello': { user: string; roomId: string };
	/** client → server: announce departure before leaving a room. */
	'presence:bye': { user: string; roomId: string };
	/** server → clients in room: a system notice (joins / leaves). */
	'system:notice': { text: string; at: number };
};

/** The default room this demo drops everyone into. */
export const DEFAULT_ROOM = 'lobby';

/** Where the standalone Arrow WebSocket server listens. */
export const ARROW_URL = 'ws://localhost:3001';
