<script>
	let { children } = $props();
</script>

<svelte:head>
	<meta name="color-scheme" content="dark light" />
</svelte:head>

{@render children()}

<style>
	:global(:root) {
		--bg: #0e0f13;
		--panel: #16181f;
		--panel-2: #1d2029;
		--border: #272a35;
		--text: #e7e9ee;
		--muted: #8b90a0;
		--accent: #5b5bd6;
		--accent-soft: #2a2a63;
		color-scheme: dark;
	}

	:global(*) {
		box-sizing: border-box;
	}

	:global(html, body) {
		margin: 0;
		height: 100%;
		background: var(--bg);
		color: var(--text);
		font-family:
			ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica,
			Arial, sans-serif;
	}
</style>
