/**
 * @fileoverview biorxiv_search_preprints end to end when the EuropePMC search
 * itself fails: whether the `search_unavailable` it raises is retryable. Only
 * `globalThis.fetch` is faked — the real `fetchWithTimeout`, `withRetry`,
 * `EuropePmcService` classification, tool handler, and error envelope all run,
 * so the HTTP status reaches the tool exactly as the service passes it on and
 * both client surfaces are asserted as a caller receives them. An outage or a
 * spent call budget is retryable; an HTTP 4xx other than 429 is EuropePMC
 * refusing the request itself, which a retry repeats, so it is not.
 * @module tests/tools/biorxiv-search-preprints.upstream-failure.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { biorxivSearchPreprintsTool } from '@/mcp-server/tools/definitions/biorxiv-search-preprints.tool.js';
import { initEuropePmcService } from '@/services/europe-pmc/europe-pmc-service.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    apiBaseUrl: 'https://api.biorxiv.org',
    europePmcBaseUrl: 'https://www.ebi.ac.uk/europepmc/webservices/rest',
    clampLimits: true,
  }),
}));

/** Enrichment never runs — the search fails first. */
vi.mock('@/services/biorxiv/biorxiv-service.js', () => ({
  getBiorxivApiService: () => ({ getDetails: () => Promise.reject(new Error('not reached')) }),
}));

const http = createFetchMock();

/** Answer every EuropePMC request with `respond`. */
function answer(respond: (request: Request) => Response | Promise<Response>): void {
  http.route({
    match: (request) => new URL(request.url).hostname === 'www.ebi.ac.uk',
    respond,
  });
}

/** Run the tool through its contract boundary while fake timers skip backoff and timeouts. */
async function run(input: Record<string, unknown>) {
  const pending = runToolContract(biorxivSearchPreprintsTool, input as never, {
    context: { errors: biorxivSearchPreprintsTool.errors },
  });
  await vi.runAllTimersAsync();
  const result = await pending;
  const { error } = result.structuredContent as {
    error: { code: number; message: string; data: Record<string, unknown> };
  };
  const text = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
  const hint = (error.data.recovery as { hint?: string } | undefined)?.hint ?? '';
  return { result, error, text, hint };
}

const OUTAGE_HINT =
  'EuropePMC may be temporarily unavailable. Retry after a short delay or use biorxiv_list_recent with a date range instead.';

describe('biorxiv_search_preprints — retryability of a failed EuropePMC search', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    http.reset();
    http.install();
    initEuropePmcService({} as AppConfig, {} as StorageService);
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  it('marks an HTTP 500 outage retryable on both surfaces', async () => {
    answer(() => new Response('upstream error', { status: 500 }));
    const { result, error, text, hint } = await run({ query: 'forest' });

    expect(result.isError).toBe(true);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'search_unavailable', retryable: true });
    expect(error.message).toContain('Status: 500');
    expect(hint).toBe(OUTAGE_HINT);
    expect(text).toContain('(reason search_unavailable · retryable)');
    expect(text).toContain(OUTAGE_HINT);
    // An outage is transient, so the whole ladder ran.
    expect(http.calls).toHaveLength(4);
  });

  it('keeps an HTTP 408 retryable with the outage hint, never the refused-request one', async () => {
    answer(() => new Response('request timeout', { status: 408 }));
    const { error, text, hint } = await run({ query: 'forest' });

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'search_unavailable', retryable: true });
    expect(error.message).toContain('Status: 408');
    expect(hint).toBe(OUTAGE_HINT);
    expect(text).toContain('(reason search_unavailable · retryable)');
    expect(text).not.toContain('refused this search');
  });

  it('marks a search that exhausts the 50-second call budget retryable', async () => {
    answer(
      (request) =>
        new Promise((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason));
        }),
    );
    const { error, text } = await run({ query: 'forest' });

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'search_unavailable', retryable: true });
    expect(error.message).toContain('retry deadline');
    expect(text).toContain('(reason search_unavailable · retryable)');
  });

  it('marks an HTTP 414 not retryable and says the query is too long', async () => {
    answer(
      () =>
        new Response('<html><head><title>414 Request-URI Too Large</title></head></html>', {
          status: 414,
          headers: { 'Content-Type': 'text/html' },
        }),
    );
    const { result, error, text, hint } = await run({ query: 'forest' });

    expect(result.isError).toBe(true);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'search_unavailable', retryable: false });
    expect(error.message).toContain('Status: 414');
    expect(hint).toBe(
      'The query is too long for EuropePMC (HTTP 414). Shorten it, or split its terms across several biorxiv_search_preprints calls.',
    );
    expect(text).toContain(hint);
    expect(text).toContain('(reason search_unavailable · not retryable)');
    expect(text).not.toContain('temporarily unavailable');
    // A 4xx is not transient: one request, never retried.
    expect(http.calls).toHaveLength(1);
  });

  it('marks another HTTP 4xx not retryable with a hint to change the request', async () => {
    answer(() => new Response('bad request', { status: 400 }));
    const { error, text, hint } = await run({ query: 'forest' });

    expect(error.data).toMatchObject({ reason: 'search_unavailable', retryable: false });
    expect(hint).toBe(
      'EuropePMC refused this search with HTTP 400, so sending it again unchanged fails the same way. Check the query against EuropePMC search syntax, or simplify it.',
    );
    expect(text).toContain(hint);
    expect(text).toContain('(reason search_unavailable · not retryable)');
    expect(http.calls).toHaveLength(1);
  });
});
