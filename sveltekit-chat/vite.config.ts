import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

// The Arrow packages export raw TypeScript (`./src/index.ts`). We alias the two
// packages the browser client needs directly to their source so Vite compiles
// them as first-party code — no prebundling, no published build required.
const arrowClient = fileURLToPath(
	new URL('../packages/client/src/index.ts', import.meta.url)
);
const arrowShared = fileURLToPath(
	new URL('../packages/shared/src/index.ts', import.meta.url)
);
// Repo root, so Vite is allowed to read the package sources above the app dir.
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

export default defineConfig({
	plugins: [sveltekit()],
	resolve: {
		alias: {
			'@arrow-ws/client': arrowClient,
			'@arrow-ws/shared': arrowShared
		}
	},
	server: {
		fs: {
			// allow importing the Arrow package sources that live above this app
			allow: [repoRoot]
		}
	}
});
