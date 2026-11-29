/**
 * @fileoverview Tests for `serverFailure` at its own seam — the failed[] entry
 * both date listings record for a server leg that rejected under
 * server="both": every rejection shape a leg can end on mapped to its reason,
 * retryable flag, and wait. The fields come from the rejection's own `data`,
 * never its message. The incomplete-answer case is the rejection the real
 * `BiorxivApiService` throws, not a copy of its shape. The tools' own suites
 * prove only their wiring.
 * @module tests/tools/utils/server-failure
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createFetchMock, createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serverFailure } from '@/mcp-server/tools/utils/server-failure.js';
import { BiorxivApiService } from '@/services/biorxiv/biorxiv-service.js';
import { startCallDeadline } from '@/services/shared.js';
import { rateLimitError } from '../../helpers/rate-limit.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    apiBaseUrl: 'https://api.biorxiv.org',
    europePmcBaseUrl: 'https://www.ebi.ac.uk/europepmc/webservices/rest',
    clampLimits: true,
  }),
}));

/** The rejection the real service throws for an HTTP 200 body without its `collection` array. */
async function incompleteAnswer(): Promise<unknown> {
  const http = createFetchMock([
    {
      match: (request) => new URL(request.url).hostname === 'api.biorxiv.org',
      respond: Response.json({ messages: [{ status: 'service temporarily unavailable' }] }),
    },
  ]);
  http.install();
  vi.useFakeTimers();
  try {
    const service = new BiorxivApiService({} as AppConfig, {} as StorageService);
    const pending = service
      .getListing(
        'medrxiv',
        '2024-04-01',
        '2024-04-01',
        0,
        30,
        {},
        startCallDeadline(),
        createMockContext(),
      )
      .then(
        () => {
          throw new Error('expected the incomplete answer to reject');
        },
        (err: unknown) => err,
      );
    await vi.runAllTimersAsync();
    return await pending;
  } finally {
    vi.useRealTimers();
    http.restore();
  }
}

describe('serverFailure', () => {
  afterEach(() => vi.useRealTimers());

  it('maps a classified HTTP 429 with a usable Retry-After to rate_limited with the wait', () => {
    const err = rateLimitError(90);
    expect(serverFailure('medrxiv', err)).toEqual({
      server: 'medrxiv',
      error: err.message,
      reason: 'rate_limited',
      retryable: true,
      retryAfter: 90,
    });
  });

  it('maps a classified HTTP 429 without a usable wait to rate_limited with no retryAfter', () => {
    const err = rateLimitError();
    expect(serverFailure('biorxiv', err)).toEqual({
      server: 'biorxiv',
      error: err.message,
      reason: 'rate_limited',
      retryable: true,
    });
  });

  it('leaves out a retryAfter the rejection carries as anything but a number of seconds', () => {
    const err = new McpError(JsonRpcErrorCode.RateLimited, 'rate-limited', {
      reason: 'rate_limited',
      retryAfter: '90',
    });
    expect(serverFailure('medrxiv', err)).toEqual({
      server: 'medrxiv',
      error: 'rate-limited',
      reason: 'rate_limited',
      retryable: true,
    });
  });

  it('maps the incomplete answer the real service throws to upstream_unavailable, retryable', async () => {
    const err = await incompleteAnswer();
    expect(err).toBeInstanceOf(McpError);
    expect(serverFailure('medrxiv', err)).toEqual({
      server: 'medrxiv',
      error: expect.stringContaining('sent a response without its collection array'),
      reason: 'upstream_unavailable',
      retryable: true,
    });
  });

  it.each([
    [
      'an upstream HTTP 500',
      new McpError(
        JsonRpcErrorCode.ServiceUnavailable,
        'Fetch failed for https://api.biorxiv.org/…. Status: 500',
        { status: 500 },
      ),
    ],
    [
      'a ladder that ran out of the call budget',
      new McpError(
        JsonRpcErrorCode.Timeout,
        'BiorxivApiService.getListing exceeded its 50000ms retry deadline after 3 attempts.',
        { reason: 'retry_deadline_exceeded', deadlineMs: 50_000, retryAttempts: 3 },
      ),
    ],
    // The message names a 429 and a wait; only the error's data is read.
    [
      'a plain Error whose message names a 429 and a wait',
      new Error(
        'api.biorxiv.org is rate-limiting this host (HTTP 429) and asked for a 90-second wait before the next request.',
      ),
    ],
  ])('maps %s to upstream_unavailable, retryable, with no retryAfter', (_label, err) => {
    expect(serverFailure('biorxiv', err)).toEqual({
      server: 'biorxiv',
      error: err.message,
      reason: 'upstream_unavailable',
      retryable: true,
    });
  });

  it('reports a rejection that is not an Error by its string form', () => {
    expect(serverFailure('medrxiv', 'socket hang up')).toEqual({
      server: 'medrxiv',
      error: 'socket hang up',
      reason: 'upstream_unavailable',
      retryable: true,
    });
  });
});
