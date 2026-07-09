/**
 * The default single-server adapter.
 *
 * @packageDocumentation
 */

import type { Adapter } from "./types.ts";

/**
 * Create the in-memory adapter — Arrow's default when no adapter is passed to
 * {@link createServer}.
 *
 * A single server has no peers to talk to, so this adapter does nothing: it never
 * publishes and never receives. All fan-out happens directly against the local
 * socket sets, exactly as it did before the adapter layer existed. Reach for
 * {@link createRedisAdapter} only when you run more than one server.
 *
 * @returns A no-op {@link Adapter}.
 */
export function createMemoryAdapter(): Adapter {
  return {
    bind() {
      /* no peers — nothing to subscribe to */
    },
    publish() {
      /* no peers — nothing to propagate */
    },
    close() {
      /* nothing to release */
    },
  };
}
