<script lang="ts">
	import { onDestroy } from 'svelte';
	import { browser } from '$app/environment';
	import { createClient, type ArrowClient, type Channel } from '@arrow-ws/client';
	import { ARROW_URL, DEFAULT_ROOM, type ChatEvents } from '$lib/chat-events';

	type Line =
		| { kind: 'msg'; id: string; user: string; text: string; at: number }
		| { kind: 'sys'; id: string; text: string; at: number };

	let user = $state('');
	let joined = $state(false);
	let status = $state<'connecting' | 'connected' | 'reconnecting' | 'offline'>(
		'connecting'
	);
	let draft = $state('');
	let lines = $state<Line[]>([]);
	let listEl = $state<HTMLDivElement | null>(null);

	// Non-reactive connection handles (created in the browser on join).
	let client: ArrowClient | undefined;
	let chat: Channel<ChatEvents> | undefined;

	// Keep the transcript pinned to the newest message.
	$effect(() => {
		lines.length; // track
		if (listEl) listEl.scrollTop = listEl.scrollHeight;
	});

	function join(event: SubmitEvent) {
		event.preventDefault();
		const name = user.trim();
		if (!name || !browser) return;
		user = name;
		joined = true;

		client = createClient(ARROW_URL, { reconnect: true });
		client.on('connected', () => (status = 'connected'));
		client.on('disconnected', () => (status = 'reconnecting'));
		client.on('reconnecting', () => (status = 'reconnecting'));

		chat = client.channel<ChatEvents>('chat');

		chat.on('message:new', (m) =>
			lines.push({ kind: 'msg', id: m.id, user: m.user, text: m.text, at: m.at })
		);
		chat.on('system:notice', (n) =>
			lines.push({ kind: 'sys', id: crypto.randomUUID(), text: n.text, at: n.at })
		);

		chat
			.join(DEFAULT_ROOM)
			.then(() => chat?.emit('presence:hello', { user, roomId: DEFAULT_ROOM }))
			.catch(() => {
				/* transient — the room is re-joined automatically on reconnect */
			});
	}

	function send(event: SubmitEvent) {
		event.preventDefault();
		const text = draft.trim();
		if (!text || !chat) return;
		chat.emit('message:send', { text, user, roomId: DEFAULT_ROOM });
		draft = '';
	}

	function time(at: number) {
		return new Date(at).toLocaleTimeString([], {
			hour: '2-digit',
			minute: '2-digit'
		});
	}

	onDestroy(() => {
		if (!browser) return;
		chat?.emit('presence:bye', { user, roomId: DEFAULT_ROOM });
		client?.disconnect();
	});
</script>

<main>
	<header>
		<div class="brand">
			<span class="logo">⚡</span>
			<div>
				<h1>Arrow Live Chat</h1>
				<p class="sub">#{DEFAULT_ROOM} · powered by <code>@arrow-ws</code> over WebSocket</p>
			</div>
		</div>
		{#if joined}
			<span class="status" data-state={status}>
				<span class="dot"></span>{status}
			</span>
		{/if}
	</header>

	{#if !joined}
		<form class="gate" onsubmit={join}>
			<label for="name">Pick a display name to join the chat</label>
			<div class="gate-row">
				<input
					id="name"
					bind:value={user}
					placeholder="e.g. ada"
					autocomplete="off"
					maxlength="24"
				/>
				<button type="submit">Join</button>
			</div>
			<p class="hint">
				Open this page in two windows to watch messages land instantly.
			</p>
		</form>
	{:else}
		<div class="transcript" bind:this={listEl}>
			{#each lines as line (line.id)}
				{#if line.kind === 'sys'}
					<div class="sys">{line.text}</div>
				{:else}
					<div class="row" class:mine={line.user === user}>
						<div class="bubble">
							{#if line.user !== user}
								<div class="who">{line.user}</div>
							{/if}
							<div class="text">{line.text}</div>
							<div class="at">{time(line.at)}</div>
						</div>
					</div>
				{/if}
			{/each}
			{#if lines.length === 0}
				<div class="empty">No messages yet — say hello 👋</div>
			{/if}
		</div>

		<form class="composer" onsubmit={send}>
			<input
				bind:value={draft}
				placeholder={`Message #${DEFAULT_ROOM}`}
				autocomplete="off"
			/>
			<button type="submit" disabled={!draft.trim()}>Send</button>
		</form>
	{/if}
</main>

<style>
	main {
		max-width: 720px;
		margin: 0 auto;
		height: 100dvh;
		display: flex;
		flex-direction: column;
		padding: 20px 16px;
		gap: 14px;
	}

	header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
	}

	.brand {
		display: flex;
		align-items: center;
		gap: 12px;
	}

	.logo {
		font-size: 26px;
		line-height: 1;
		filter: drop-shadow(0 2px 8px rgba(91, 91, 214, 0.5));
	}

	h1 {
		font-size: 18px;
		margin: 0;
		letter-spacing: -0.01em;
	}

	.sub {
		margin: 2px 0 0;
		font-size: 12.5px;
		color: var(--muted);
	}

	code {
		font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
		color: #b8b8f0;
	}

	.status {
		display: inline-flex;
		align-items: center;
		gap: 7px;
		font-size: 12px;
		color: var(--muted);
		background: var(--panel);
		border: 1px solid var(--border);
		padding: 5px 10px;
		border-radius: 999px;
		text-transform: capitalize;
	}

	.dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: #6b7280;
	}
	.status[data-state='connected'] .dot {
		background: #34d399;
		box-shadow: 0 0 0 3px rgba(52, 211, 153, 0.18);
	}
	.status[data-state='reconnecting'] .dot {
		background: #fbbf24;
		animation: pulse 1s ease-in-out infinite;
	}
	@keyframes pulse {
		50% {
			opacity: 0.35;
		}
	}

	.gate {
		margin: auto 0;
		background: var(--panel);
		border: 1px solid var(--border);
		border-radius: 16px;
		padding: 28px;
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.gate label {
		font-size: 14px;
		color: var(--text);
	}
	.gate-row {
		display: flex;
		gap: 10px;
	}
	.hint {
		margin: 4px 0 0;
		font-size: 12.5px;
		color: var(--muted);
	}

	.transcript {
		flex: 1;
		overflow-y: auto;
		background: var(--panel);
		border: 1px solid var(--border);
		border-radius: 16px;
		padding: 16px;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}

	.empty {
		margin: auto;
		color: var(--muted);
		font-size: 14px;
	}

	.sys {
		align-self: center;
		font-size: 12px;
		color: var(--muted);
		background: var(--panel-2);
		border: 1px solid var(--border);
		padding: 3px 12px;
		border-radius: 999px;
	}

	.row {
		display: flex;
		justify-content: flex-start;
	}
	.row.mine {
		justify-content: flex-end;
	}

	.bubble {
		max-width: 78%;
		background: var(--panel-2);
		border: 1px solid var(--border);
		padding: 8px 12px;
		border-radius: 14px;
		border-bottom-left-radius: 4px;
	}
	.row.mine .bubble {
		background: var(--accent-soft);
		border-color: #3a3a80;
		border-bottom-left-radius: 14px;
		border-bottom-right-radius: 4px;
	}

	.who {
		font-size: 12px;
		font-weight: 600;
		color: #b8b8f0;
		margin-bottom: 2px;
	}
	.text {
		font-size: 14.5px;
		line-height: 1.4;
		white-space: pre-wrap;
		word-break: break-word;
	}
	.at {
		margin-top: 3px;
		font-size: 10.5px;
		color: var(--muted);
		text-align: right;
	}

	.composer {
		display: flex;
		gap: 10px;
	}

	input {
		flex: 1;
		background: var(--panel);
		border: 1px solid var(--border);
		border-radius: 12px;
		padding: 12px 14px;
		color: var(--text);
		font-size: 14.5px;
		outline: none;
	}
	input:focus {
		border-color: var(--accent);
		box-shadow: 0 0 0 3px rgba(91, 91, 214, 0.25);
	}

	button {
		background: var(--accent);
		color: #fff;
		border: none;
		border-radius: 12px;
		padding: 12px 20px;
		font-size: 14.5px;
		font-weight: 600;
		cursor: pointer;
	}
	button:hover {
		background: #6a6ae0;
	}
	button:disabled {
		opacity: 0.45;
		cursor: not-allowed;
	}
</style>
