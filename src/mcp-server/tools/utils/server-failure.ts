/**
 * @fileoverview The failed[] entry biorxiv_list_recent and
 * biorxiv_list_published_versions record for a server leg that rejected under
 * server="both", with the field names biorxiv_get_preprint's failed[] uses.
 * The reason and wait come from the rejection's own `data`, never its message.
 * @module mcp-server/tools/utils/server-failure
 */

import type { BiorxivServer } from '@/services/biorxiv/types.js';
import { findRateLimit } from '@/services/shared.js';

/** A server that did not answer a listing call. */
export interface ServerFailure {
  error: string;
  reason: 'upstream_unavailable' | 'rate_limited';
  retryAfter?: number;
  retryable: boolean;
  server: BiorxivServer;
}

/**
 * The failed[] entry for a listing leg that rejected with `err`. Only an
 * upstream failure rejects a leg — the listings raise every input and filter
 * error from the handler instead, before or after the fan-out — so every
 * entry is retryable. A rate limit is told apart by the `rate_limited` reason
 * the service attaches to an HTTP 429, and carries the wait when the origin
 * named a usable one.
 */
export function serverFailure(server: BiorxivServer, err: unknown): ServerFailure {
  const rateLimit = findRateLimit([err]);
  return {
    server,
    error: err instanceof Error ? err.message : String(err),
    reason: rateLimit ? 'rate_limited' : 'upstream_unavailable',
    retryable: true,
    ...(rateLimit?.retryAfter !== undefined && { retryAfter: rateLimit.retryAfter }),
  };
}
