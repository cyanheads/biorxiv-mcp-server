/**
 * @fileoverview An api.biorxiv.org answer without its `collection` array, end
 * to end on every tool that reads one: biorxiv_list_recent (`/details` and
 * `/funder`), biorxiv_get_preprint, biorxiv_list_published_versions (`/pubs`
 * and `/publisher`), biorxiv_get_published_version (both crosswalk keys),
 * biorxiv_get_fulltext version resolution, and biorxiv_search_preprints
 * enrichment. The live API sends the array on every answer, empty included, so
 * a body without one is an incomplete response: each tool fails it as its
 * retryable upstream failure, a degrading step degrades on it, and a status the
 * body carries beside no array (`funder value not found`, `publisher string not
 * recognized`) is never read. The real `BiorxivApiService`, `fetchWithTimeout`,
 * `withRetry`, tool handlers, `format()`, and error envelopes all run; only
 * `globalThis.fetch` is faked.
 * @module tests/tools/incomplete-answer.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { biorxivGetFulltextTool } from '@/mcp-server/tools/definitions/biorxiv-get-fulltext.tool.js';
import { biorxivGetPreprintTool } from '@/mcp-server/tools/definitions/biorxiv-get-preprint.tool.js';
import { biorxivGetPublishedVersionTool } from '@/mcp-server/tools/definitions/biorxiv-get-published-version.tool.js';
import { biorxivListPublishedVersionsTool } from '@/mcp-server/tools/definitions/biorxiv-list-published-versions.tool.js';
import { biorxivListRecentTool } from '@/mcp-server/tools/definitions/biorxiv-list-recent.tool.js';
import { biorxivSearchPreprintsTool } from '@/mcp-server/tools/definitions/biorxiv-search-preprints.tool.js';
import { initBiorxivApiService } from '@/services/biorxiv/biorxiv-service.js';
import { initEuropePmcService } from '@/services/europe-pmc/europe-pmc-service.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    apiBaseUrl: 'https://api.biorxiv.org',
    europePmcBaseUrl: 'https://www.ebi.ac.uk/europepmc/webservices/rest',
    biorxivWebBaseUrl: 'https://www.biorxiv.org',
    clampLimits: true,
  }),
}));

const PREPRINT = '10.1101/2024.01.15.575123';
const JOURNAL = '10.1038/s41586-024-00001-1';

/** HTTP 200 with a status and no `collection` — the incomplete answer every failing leg here serves. */
const INCOMPLETE = { messages: [{ status: 'service temporarily unavailable' }] };

/** The service's message for it, which every tool error below quotes. */
const INCOMPLETE_MESSAGE = 'sent a response without its collection array';

/** A one-row `/details` page, as the server that did answer serves it. */
const DETAILS_PAGE = {
  messages: [{ status: 'ok', cursor: 0, count: 1, total: '1' }],
  collection: [
    {
      doi: '10.1101/2024.01.02.000001',
      title: 'A row the medRxiv leg served',
      date: '2024-01-02',
      version: '1',
      server: 'medRxiv',
    },
  ],
};

/** A one-row `/pubs` interval page, as the server that did answer serves it. */
const PUBS_PAGE = {
  messages: [{ status: 'ok', cursor: 0, count: 1, total: '1' }],
  collection: [
    {
      preprint_doi: '10.1101/2023.06.01.000002',
      published_doi: '10.1016/j.cell.2024.01.001',
      published_journal: 'Cell',
      published_date: '2024-01-02',
    },
  ],
};

const http = createFetchMock();

/**
 * Answer api.biorxiv.org from `route`, keyed by request path, and EuropePMC
 * with one ranked hit for {@link PREPRINT}.
 */
function answer(route: (path: string) => unknown): void {
  http.route({
    match: (request) => new URL(request.url).hostname === 'api.biorxiv.org',
    respond: (request) => {
      const path = new URL(request.url).pathname;
      const body = route(path);
      if (body === undefined) throw new Error(`unexpected request: ${path}`);
      return Response.json(body);
    },
  });
  http.route({
    match: (request) => new URL(request.url).hostname === 'www.ebi.ac.uk',
    respond: () =>
      Response.json({
        version: '6.9',
        hitCount: 1,
        resultList: {
          result: [{ doi: PREPRINT, title: 'A EuropePMC title', authorString: 'Roe R' }],
        },
      }),
  });
}

const paths = () => http.calls.map(({ request }) => new URL(request.url).pathname);

async function run<T extends Parameters<typeof runToolContract>[0]>(
  definition: T,
  input: Record<string, unknown>,
) {
  const pending = runToolContract(definition, input as never, {
    context: { errors: definition.errors },
  });
  await vi.runAllTimersAsync();
  const result = await pending;
  const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  const structured = result.structuredContent as Record<string, unknown> & {
    error?: { code: number; message: string; data: Record<string, unknown> };
  };
  return { result, text, structured };
}

/** The retryable upstream failure every failing tool raises, on both surfaces. */
function expectUpstreamUnavailable({ result, text, structured }: Awaited<ReturnType<typeof run>>) {
  expect(result.isError).toBe(true);
  expect(structured.error).toMatchObject({
    code: JsonRpcErrorCode.ServiceUnavailable,
    data: { reason: 'upstream_unavailable', retryable: true },
  });
  expect(structured.error?.message).toContain(INCOMPLETE_MESSAGE);
  expect(text).toContain(INCOMPLETE_MESSAGE);
  expect(text).toContain('(reason upstream_unavailable · retryable');
}

beforeEach(() => {
  vi.useFakeTimers();
  http.reset();
  http.install();
  initBiorxivApiService({} as AppConfig, {} as StorageService);
  initEuropePmcService({} as AppConfig, {} as StorageService);
});

afterEach(() => {
  http.restore();
  vi.useRealTimers();
});

describe('biorxiv_list_recent', () => {
  it('a lone server answering incompletely raises upstream_unavailable, never an empty page', async () => {
    answer(() => INCOMPLETE);
    const outcome = await run(biorxivListRecentTool, {
      start_date: '2024-01-01',
      end_date: '2024-01-02',
      server: 'biorxiv',
    });

    expectUpstreamUnavailable(outcome);
    expect(outcome.structured.error?.data).toMatchObject({ servers: ['biorxiv'] });
    expect(outcome.text).not.toContain('No preprints found');
    // The whole retry ladder ran before the call gave up.
    expect(paths()).toEqual(Array(4).fill('/details/biorxiv/2024-01-01/2024-01-02/0/json'));
  });

  it('under server="both", the incomplete server lands in failed[] and the other page is kept', async () => {
    answer((path) => (path.startsWith('/details/biorxiv/') ? INCOMPLETE : DETAILS_PAGE));
    const { result, text, structured } = await run(biorxivListRecentTool, {
      start_date: '2024-01-01',
      end_date: '2024-01-02',
    });

    expect(result.isError).toBeFalsy();
    expect(structured.failed).toEqual([
      {
        server: 'biorxiv',
        error: expect.stringContaining(INCOMPLETE_MESSAGE),
        reason: 'upstream_unavailable',
        retryable: true,
      },
    ]);
    expect(structured.preprints).toEqual([
      expect.objectContaining({ doi: '10.1101/2024.01.02.000001', server: 'medrxiv' }),
    ]);
    expect(structured.pagination).toEqual({ medrxiv: { cursor: 0, total: 1 } });
    expect(text).toContain('10.1101/2024.01.02.000001');
    expect(text).toContain(INCOMPLETE_MESSAGE);
    expect(text).toContain('; upstream_unavailable, retryable: true)');
    expect(text).toContain('bioRxiv did not answer, so this result set is partial');
  });

  it('an incomplete /funder answer is upstream_unavailable, never invalid_funder', async () => {
    answer(() => ({ messages: [{ status: 'funder value not found' }] }));
    const outcome = await run(biorxivListRecentTool, {
      start_date: '2026-08-01',
      end_date: '2026-08-31',
      funder: '021nxhr62',
    });

    expectUpstreamUnavailable(outcome);
    expect(outcome.text).not.toContain('invalid_funder');
    expect(paths()[0]).toBe('/funder/biorxiv/2026-08-01/2026-08-31/021nxhr62/0/json');
  });
});

describe('biorxiv_get_preprint', () => {
  it('raises upstream_unavailable, never doi_not_found', async () => {
    answer(() => INCOMPLETE);
    const outcome = await run(biorxivGetPreprintTool, { dois: [PREPRINT], server: 'biorxiv' });

    expectUpstreamUnavailable(outcome);
    expect(outcome.text).not.toContain('doi_not_found');
  });
});

describe('biorxiv_list_published_versions', () => {
  it('a lone server answering incompletely raises upstream_unavailable, never an empty page', async () => {
    answer(() => INCOMPLETE);
    const outcome = await run(biorxivListPublishedVersionsTool, {
      start_date: '2024-01-01',
      end_date: '2024-01-02',
      server: 'biorxiv',
    });

    expectUpstreamUnavailable(outcome);
    expect(outcome.text).not.toContain('No journal publications found');
  });

  it('under server="both", the incomplete server lands in failed[] and the other page is kept', async () => {
    answer((path) => (path.startsWith('/pubs/biorxiv/') ? INCOMPLETE : PUBS_PAGE));
    const { result, text, structured } = await run(biorxivListPublishedVersionsTool, {
      start_date: '2024-01-01',
      end_date: '2024-01-02',
    });

    expect(result.isError).toBeFalsy();
    expect(structured.failed).toEqual([
      {
        server: 'biorxiv',
        error: expect.stringContaining(INCOMPLETE_MESSAGE),
        reason: 'upstream_unavailable',
        retryable: true,
      },
    ]);
    expect(structured.publications).toEqual([
      expect.objectContaining({ preprintDoi: '10.1101/2023.06.01.000002', server: 'medrxiv' }),
    ]);
    expect(text).toContain('10.1101/2023.06.01.000002');
    expect(text).toContain('; upstream_unavailable, retryable: true)');
    expect(text).toContain('bioRxiv did not answer, so this result set is partial');
  });

  it('an incomplete /publisher answer is upstream_unavailable, never invalid_publisher', async () => {
    answer(() => ({ messages: [{ status: 'publisher string not recognized' }] }));
    const outcome = await run(biorxivListPublishedVersionsTool, {
      start_date: '2026-10-01',
      end_date: '2026-10-02',
      publisher: '10.7554',
    });

    expectUpstreamUnavailable(outcome);
    expect(outcome.text).not.toContain('invalid_publisher');
    expect(paths()[0]).toBe('/publisher/10.7554/2026-10-01/2026-10-02/0');
  });
});

describe('biorxiv_get_published_version', () => {
  it('an incomplete crosswalk raises upstream_unavailable, never doi_not_found', async () => {
    answer(() => INCOMPLETE);
    const outcome = await run(biorxivGetPublishedVersionTool, {
      doi: PREPRINT,
      server: 'biorxiv',
    });

    expectUpstreamUnavailable(outcome);
    expect(outcome.text).not.toContain('doi_not_found');
    // The failed crosswalk ends the call; the preprint record is never read.
    expect(paths()).toEqual(Array(4).fill(`/pubs/biorxiv/${PREPRINT}/json`));
  });

  it('an incomplete crosswalk keyed by journal DOI degrades with a notice, never as "no record"', async () => {
    const routes: Record<string, unknown> = {
      // The crosswalk keyed by the preprint DOI answers, empty: no record under it.
      [`/pubs/biorxiv/${PREPRINT}/json`]: {
        messages: [{ status: 'no articles found for published version of ' }],
        collection: [],
      },
      [`/details/biorxiv/${PREPRINT}/0/json`]: {
        messages: [{ status: 'ok' }],
        collection: [
          { doi: PREPRINT, title: 'A published preprint', version: '1', published: JOURNAL },
        ],
      },
      [`/pubs/biorxiv/${JOURNAL}/json`]: INCOMPLETE,
    };
    answer((path) => routes[path]);
    const { result, text, structured } = await run(biorxivGetPublishedVersionTool, {
      doi: PREPRINT,
      server: 'biorxiv',
    });

    expect(result.isError).toBeFalsy();
    expect(structured).toMatchObject({ preprintDoi: PREPRINT, publishedDoi: JOURNAL });
    expect(structured).not.toHaveProperty('publishedJournal');
    expect(structured.notice).toContain(`The crosswalk lookup by journal DOI ${JOURNAL} failed`);
    expect(structured.notice).toContain(INCOMPLETE_MESSAGE);
    expect(structured.notice).not.toContain('holds no record');
    expect(text).toContain(`The crosswalk lookup by journal DOI ${JOURNAL} failed`);
  });
});

describe('biorxiv_get_fulltext', () => {
  it('an incomplete version lookup raises upstream_unavailable, never doi_not_found', async () => {
    answer(() => INCOMPLETE);
    const outcome = await run(biorxivGetFulltextTool, { doi: PREPRINT, server: 'biorxiv' });

    expectUpstreamUnavailable(outcome);
    expect(outcome.text).not.toContain('doi_not_found');
    // Resolution never succeeded, so no article page was requested.
    expect(paths()).toEqual(Array(4).fill(`/details/biorxiv/${PREPRINT}/0/json`));
  });
});

describe('biorxiv_search_preprints', () => {
  it('enrichment marks the record service_error, never not_found', async () => {
    answer(() => INCOMPLETE);
    const { result, text, structured } = await run(biorxivSearchPreprintsTool, {
      query: 'kinetochore',
      server: 'biorxiv',
      include_abstract: false,
    });

    expect(result.isError).toBeFalsy();
    expect(structured.preprints).toEqual([
      expect.objectContaining({
        doi: PREPRINT,
        enriched: false,
        enrichment_error: 'service_error',
      }),
    ]);
    expect(text).toContain('enrichment_error: service_error');
    expect(text).not.toContain('enrichment_error: not_found');
  });
});
