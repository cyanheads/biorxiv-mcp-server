/**
 * @fileoverview Tests for biorxiv_search_preprints tool.
 * @module tests/tools/biorxiv-search-preprints.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { biorxivSearchPreprintsTool } from '@/mcp-server/tools/definitions/biorxiv-search-preprints.tool.js';
import type { PreprintRevision } from '@/services/biorxiv/types.js';
import type { EuropePmcResult, EuropePmcSearchResult } from '@/services/europe-pmc/types.js';
import { CALL_BUDGET_MS } from '@/services/shared.js';
import {
  answerAfter,
  budgetStep,
  neverAnswers,
  routeLegs,
  settle,
} from '../helpers/call-budget.js';
import { ESCAPED, IDENTIFIERS, UPSTREAM } from '../helpers/markdown-fixtures.js';
import {
  declaredRateLimitRecovery,
  europePmcRateLimitError,
  RATE_LIMIT_RECOVERY_OPENING,
  rateLimitError,
} from '../helpers/rate-limit.js';
import { envelopeHint, recoveryHint, rejection } from '../helpers/rejection.js';

const mockEpmcSearch = vi.fn();
const mockGetAbstracts = vi.fn();
const mockGetDetails = vi.fn();

vi.mock('@/services/europe-pmc/europe-pmc-service.js', () => ({
  getEuropePmcService: () => ({ search: mockEpmcSearch, getAbstracts: mockGetAbstracts }),
}));

vi.mock('@/services/biorxiv/biorxiv-service.js', () => ({
  getBiorxivApiService: () => ({ getDetails: mockGetDetails }),
}));

const EPMC_RESULT: EuropePmcResult = {
  doi: '10.1101/2024.01.15.575123',
  title: 'CRISPR gene editing in neural circuits',
  authors: 'Smith J, Jones A',
  publishedDate: '2024-01-15',
};

/** Build an EuropePmcSearchResult with a given hitCount, result set, and optional next-page cursor */
function epmcSearchResult(
  hitCount: number,
  results: EuropePmcResult[],
  nextCursorMark?: string,
): EuropePmcSearchResult {
  return { hitCount, results, rowCount: results.length, ...(nextCursorMark && { nextCursorMark }) };
}

const REVISION: PreprintRevision = {
  doi: '10.1101/2024.01.15.575123',
  title: 'CRISPR gene editing in neural circuits',
  authors: 'Smith J, Jones A',
  date: '2024-01-15',
  version: '1',
  category: 'Neuroscience',
  server: 'biorxiv',
  abstract: 'A study on CRISPR applications.',
};

/**
 * A revision carrying every latest-revision metadata field the details endpoint
 * exposes. Field values mirror the live v2 record for 10.64898/2026.01.24.701325,
 * whose upstream payload populates every field search used to drop (`awards`
 * arrives inside the upstream funder array and is extracted by the service).
 */
const RICH_REVISION: PreprintRevision = {
  ...REVISION,
  type: 'new results',
  license: 'cc_no',
  authorCorresponding: 'Qun Lu',
  authorCorrespondingInstitution: 'University of South Carolina',
  awards: ['R01GM146257'],
  jatsxmlUrl: 'https://www.biorxiv.org/content/early/2026/07/01/2026.01.24.701325.source.xml',
  publishedJournalDoi: '10.1038/s41586-026-00001-0',
};

describe('biorxivSearchPreprintsTool', () => {
  beforeEach(() => {
    // hitCount > results.length to verify the true total threads through correctly
    mockEpmcSearch.mockResolvedValue(epmcSearchResult(1234, [EPMC_RESULT]));
    mockGetDetails.mockResolvedValue([REVISION]);
    mockGetAbstracts.mockReset();
    mockGetAbstracts.mockResolvedValue(new Map());
  });

  // ── Happy path ──────────────────────────────────────────────────────────────

  it('accepts start_date / end_date, the date-bound spelling biorxiv_list_recent uses', async () => {
    const result = await runToolContract(
      biorxivSearchPreprintsTool,
      { query: 'crispr', start_date: '2024-01-01', end_date: '2024-01-31' } as never,
      { context: { errors: biorxivSearchPreprintsTool.errors } },
    );
    expect(result.isError).toBeFalsy();
    expect(mockEpmcSearch).toHaveBeenCalledWith(
      expect.objectContaining({ dateFrom: '2024-01-01', dateTo: '2024-01-31' }),
      expect.any(Number),
      expect.anything(),
    );
  });

  it('returns enriched results for a keyword query', async () => {
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(result.preprints).toHaveLength(1);
    expect(result.preprints[0]?.doi).toBe('10.1101/2024.01.15.575123');
    expect(result.preprints[0]?.enriched).toBe(true);
    expect(result.partial_results).toBe(false);
    // totalCount must carry the upstream hitCount, not the returned count
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(1234);
  });

  it('surfaces true hitCount and query echo in enrichment', async () => {
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({
      query: 'CRISPR',
      server: 'biorxiv',
      limit: 10,
    });
    await biorxivSearchPreprintsTool.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(1234);
    expect(enrichment.queryEcho).toMatchObject({
      query: 'CRISPR',
      server: 'biorxiv',
      limit: 10,
    });
  });

  it('includes date_from and date_to in queryEcho when provided', async () => {
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({
      query: 'CRISPR',
      date_from: '2024-01-01',
      date_to: '2024-06-30',
    });
    await biorxivSearchPreprintsTool.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.queryEcho).toMatchObject({
      date_from: '2024-01-01',
      date_to: '2024-06-30',
    });
  });

  it('routes to explicit medrxiv server for enrichment', async () => {
    const mxRevision: PreprintRevision = { ...REVISION, server: 'medrxiv' };
    mockGetDetails.mockResolvedValue([mxRevision]);
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({
      query: 'COVID',
      server: 'medrxiv',
    });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(result.preprints[0]?.enriched).toBe(true);
    expect(result.preprints[0]?.server).toBe('medrxiv');
  });

  it('types preprints[].server as the lowercase server enum, absent on a fallback record', () => {
    const output = (record: Record<string, unknown>) => ({
      preprints: [{ doi: EPMC_RESULT.doi, enriched: true, ...record }],
      partial_results: false,
    });
    const parse = (record: Record<string, unknown>) => () =>
      biorxivSearchPreprintsTool.output.parse(output(record));
    expect(parse({ server: 'medrxiv' })).not.toThrow();
    expect(parse({ server: 'bioRxiv' })).toThrow();
    expect(parse({ enriched: false })).not.toThrow();
  });

  it('defaults server to "both" and limit to 10 when omitted', () => {
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'test' });
    expect(input.server).toBe('both');
    expect(input.limit).toBe(10);
  });

  // ── Author filter ─────────────────────────────────────────────────────────────

  it('threads author into the EuropePMC service call', async () => {
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({
      query: 'CRISPR',
      author: 'Doudna J',
    });
    await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(mockEpmcSearch).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'CRISPR', author: 'Doudna J' }),
      expect.any(Number),
      expect.anything(),
    );
  });

  it('accepts an author-only search with no keyword query', async () => {
    mockEpmcSearch.mockResolvedValue({ ...epmcSearchResult(1, [EPMC_RESULT]), author: 'Doudna J' });
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ author: 'Doudna J' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(result.preprints).toHaveLength(1);
    expect(mockEpmcSearch).toHaveBeenCalledWith(
      expect.objectContaining({ author: 'Doudna J' }),
      expect.any(Number),
      expect.anything(),
    );
    const enrichment = getEnrichment(ctx);
    expect(enrichment.queryEcho).toMatchObject({ author: 'Doudna J' });
    expect(enrichment.queryEcho).not.toHaveProperty('query');
  });

  it('echoes both query and author in queryEcho', async () => {
    mockEpmcSearch.mockResolvedValue({ ...epmcSearchResult(1, [EPMC_RESULT]), author: 'Doudna J' });
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR', author: 'Doudna J' });
    await biorxivSearchPreprintsTool.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.queryEcho).toMatchObject({ query: 'CRISPR', author: 'Doudna J' });
  });

  it('rejects a request with neither query nor author at schema parse time', () => {
    expect(() => biorxivSearchPreprintsTool.input.parse({ server: 'biorxiv' })).toThrow();
  });

  it('rejects a whitespace-only author with no query at schema parse time', () => {
    expect(() => biorxivSearchPreprintsTool.input.parse({ author: '   ' })).toThrow();
  });

  it.each([
    ['neither query nor author', {}],
    ['a whitespace-only author', { author: '   ' }],
  ])('refuses %s with the query-or-author message on both surfaces', async (_label, input) => {
    const message = 'Provide at least one of query or author (with non-whitespace content).';
    mockEpmcSearch.mockClear();
    const result = await runToolContract(biorxivSearchPreprintsTool, input as never, {
      context: { errors: biorxivSearchPreprintsTool.errors },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        message: `Input validation error: Invalid arguments for tool biorxiv_search_preprints: ${message}`,
        data: {
          issues: [{ code: 'custom', path: [], message }],
          reason: 'invalid_arguments',
          recovery: { hint: message },
        },
      },
    });
    expect(result.content).toEqual([
      {
        type: 'text',
        text: `Error: Input validation error: Invalid arguments for tool biorxiv_search_preprints: ${message}\n\n(reason invalid_arguments)`,
      },
    ]);
    expect(mockEpmcSearch).not.toHaveBeenCalled();
  });

  it.each(['""', '" "', ' """ '])(
    'refuses the quotes-only author %j with no query, before any request',
    async (author) => {
      const message =
        'author holds nothing besides double quotes, which are stripped from the AUTH: phrase, so it names no author. Provide an author name, or a query to search without one.';
      mockEpmcSearch.mockClear();
      const result = await runToolContract(biorxivSearchPreprintsTool, { author } as never, {
        context: { errors: biorxivSearchPreprintsTool.errors },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: `Input validation error: Invalid arguments for tool biorxiv_search_preprints: ${message}`,
          data: {
            issues: [{ code: 'custom', path: [], message }],
            reason: 'invalid_arguments',
            recovery: { hint: message },
          },
        },
      });
      expect(result.content).toEqual([
        {
          type: 'text',
          text: `Error: Input validation error: Invalid arguments for tool biorxiv_search_preprints: ${message}\n\n(reason invalid_arguments)`,
        },
      ]);
      expect(mockEpmcSearch).not.toHaveBeenCalled();
    },
  );

  describe('a quotes-only author beside a query', () => {
    const ignored =
      'Ignored author "": it holds nothing besides double quotes, which are stripped from the AUTH: phrase, so these results match the query alone.';

    it.each([
      ['results', epmcSearchResult(1, [EPMC_RESULT]), ignored],
      [
        'no match',
        epmcSearchResult(0, []),
        `${ignored} No preprints matched "CRISPR". Try broader search terms or a wider date range.`,
      ],
      [
        'rows without a DOI',
        { hitCount: 3, results: [], rowCount: 3 },
        `${ignored} EuropePMC returned 3 rows on this page without a DOI; they are not shown.`,
      ],
    ])('runs the query and names the ignored author (%s)', async (_label, page, notice) => {
      mockEpmcSearch.mockResolvedValue(page);
      const result = await runToolContract(
        biorxivSearchPreprintsTool,
        { query: 'CRISPR', author: '""' } as never,
        { context: { errors: biorxivSearchPreprintsTool.errors } },
      );
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { notice?: string; queryEcho: object };
      expect(structured.notice).toBe(notice);
      expect(structured.queryEcho).toEqual({ query: 'CRISPR', server: 'both', limit: 10 });
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).toContain(`> ${notice}`);
    });
  });

  describe('rows EuropePMC returned without a DOI', () => {
    async function search(args: Record<string, unknown>) {
      const result = await runToolContract(
        biorxivSearchPreprintsTool,
        { query: 'CRISPR', ...args } as never,
        { context: { errors: biorxivSearchPreprintsTool.errors } },
      );
      const structured = result.structuredContent as Record<string, unknown> & {
        notice?: string;
      };
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      return { result, structured, text };
    }

    it('joins the limit-cap sentence on a page where every row lacked one', async () => {
      mockEpmcSearch.mockResolvedValue({ hitCount: 500, results: [], rowCount: 3 });
      const { structured, text } = await search({ limit: 450 });
      const notice =
        'EuropePMC returned 3 rows on this page without a DOI; they are not shown. A limit of 450 is above the 400-result cap per call, so this page holds up to 400 results.';
      expect(structured).toMatchObject({ preprints: [], totalCount: 500, notice });
      expect(text).toContain(`> ${notice}`);
    });

    it('joins the abstract-lookup failure on a mixed page', async () => {
      mockEpmcSearch.mockResolvedValue({ hitCount: 2, results: [EPMC_RESULT], rowCount: 2 });
      mockGetDetails.mockResolvedValue([]);
      mockGetAbstracts.mockRejectedValue(new Error('abstract lookup down'));
      const { structured, text } = await search({});
      const notice =
        'EuropePMC returned 1 row on this page without a DOI; it is not shown. Abstracts could not be retrieved for the 1 result shown with EuropePMC metadata only — the EuropePMC abstract lookup failed, so retry the search to include them.';
      expect(structured).toMatchObject({ partial_results: true, totalCount: 2, notice });
      expect(text).toContain(`> ${notice}`);
    });

    it('adds no text to a page where every row had one', async () => {
      mockEpmcSearch.mockResolvedValue(epmcSearchResult(2, [EPMC_RESULT]));
      mockGetDetails.mockResolvedValue([REVISION]);
      const { structured, text } = await search({});
      expect(structured).not.toHaveProperty('notice');
      expect(text).not.toContain('without a DOI');
    });
  });

  it('reads a whitespace-only author beside a query as unset, with no notice', async () => {
    mockEpmcSearch.mockClear();
    const result = await runToolContract(
      biorxivSearchPreprintsTool,
      { query: 'CRISPR', author: '   ' } as never,
      { context: { errors: biorxivSearchPreprintsTool.errors } },
    );
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(result.structuredContent).toMatchObject({ queryEcho: { query: 'CRISPR' } });
    expect((result.structuredContent as { queryEcho: object }).queryEcho).not.toHaveProperty(
      'author',
    );
  });

  // ── Input validation ────────────────────────────────────────────────────────

  it('rejects empty query at schema parse time', () => {
    expect(() => biorxivSearchPreprintsTool.input.parse({ query: '' })).toThrow();
  });

  describe.each(['date_from', 'date_to'] as const)('a malformed %s', (bound) => {
    it.each(['2026-9-1', '2026-09-01T00:00:00Z', ' 2026-09-01', '   ', 'not-a-date', '01/15/2024'])(
      'rejects %j at the schema as -32602, before any search',
      async (value) => {
        const result = await runToolContract(
          biorxivSearchPreprintsTool,
          { query: 'drought tolerance', [bound]: value } as never,
          { context: { errors: biorxivSearchPreprintsTool.errors } },
        );
        expect(result.isError).toBe(true);
        const error = (result.structuredContent as { error: { code: number; message: string } })
          .error;
        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.message).toContain(bound);
        expect(mockEpmcSearch).not.toHaveBeenCalled();
      },
    );

    it('carries a hint naming the YYYY-MM-DD form, not the raw pattern', async () => {
      const result = await runToolContract(
        biorxivSearchPreprintsTool,
        { query: 'drought tolerance', [bound]: '2026-9-1' } as never,
        { context: { errors: biorxivSearchPreprintsTool.errors } },
      );
      const hint = envelopeHint(result);
      expect(hint).toContain('YYYY-MM-DD');
      expect(hint).not.toContain('\\d');
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      expect(text).toContain('YYYY-MM-DD');
      expect(text).not.toContain('\\d');
    });
  });

  describe.each<['date_from' | 'date_to', { date_from?: string; date_to?: string }]>([
    ['date_from', { date_to: '2026-09-30' }],
    ['date_to', { date_from: '2026-09-01' }],
  ])('a blank %s', (bound, other) => {
    it('behaves exactly as if the key were omitted — search call and queryEcho alike', async () => {
      const run = (input: Record<string, unknown>) =>
        runToolContract(biorxivSearchPreprintsTool, input as never, {
          context: { errors: biorxivSearchPreprintsTool.errors },
        });
      const base = { query: 'drought tolerance', server: 'biorxiv', limit: 1, ...other };

      const blank = await run({ ...base, [bound]: '' });
      const omitted = await run(base);

      expect(blank.isError).toBeFalsy();
      expect(mockEpmcSearch).toHaveBeenCalledTimes(2);
      const [blankCall, omittedCall] = mockEpmcSearch.mock.calls.map((call) => call[0]);
      expect(blankCall).toEqual(omittedCall);
      expect(blankCall).toMatchObject({ dateFrom: other.date_from, dateTo: other.date_to });
      const echo = (r: typeof blank) => (r.structuredContent as { queryEcho: unknown }).queryEcho;
      expect(echo(blank)).toEqual(echo(omitted));
      expect(echo(blank)).not.toHaveProperty(bound);
      const text = (r: typeof blank) =>
        r.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
      expect(text(blank)).toBe(text(omitted));
    });
  });

  it('advertises the YYYY-MM-DD pattern on both date bounds in tools/list, neither required', () => {
    const schema = z.toJSONSchema(biorxivSearchPreprintsTool.input, { io: 'input' }) as {
      properties: Record<string, { type?: string; pattern?: string }>;
      required?: string[];
    };
    for (const bound of ['date_from', 'date_to']) {
      expect(schema.properties[bound]).toMatchObject({
        type: 'string',
        pattern: '^\\d{4}-\\d{2}-\\d{2}$',
      });
      expect(schema.required ?? []).not.toContain(bound);
    }
  });

  it('throws invalid_date_range when date_from is after date_to', async () => {
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({
      query: 'CRISPR',
      date_from: '2024-06-30',
      date_to: '2024-01-01',
    });
    await expect(biorxivSearchPreprintsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_date_range' },
    });
  });

  it('accepts same-day date_from and date_to', async () => {
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({
      query: 'CRISPR',
      date_from: '2024-01-15',
      date_to: '2024-01-15',
    });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(result.preprints).toHaveLength(1);
  });

  it('throws invalid_date_range for a calendar-impossible month in date_from', async () => {
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({
      query: 'CRISPR',
      date_from: '2024-13-01',
    });
    await expect(biorxivSearchPreprintsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_date_range' },
    });
  });

  it('throws invalid_date_range for a day-of-month overflow in date_from (2024-02-30)', async () => {
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({
      query: 'CRISPR',
      date_from: '2024-02-30',
    });
    await expect(biorxivSearchPreprintsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_date_range' },
    });
  });

  it('throws invalid_date_range for Feb 29 in a non-leap year (date_to)', async () => {
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({
      query: 'CRISPR',
      date_to: '2023-02-29',
    });
    await expect(biorxivSearchPreprintsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_date_range' },
    });
  });

  it('accepts a valid leap day (2024-02-29)', async () => {
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({
      query: 'CRISPR',
      date_from: '2024-02-29',
      date_to: '2024-02-29',
    });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(result.preprints).toHaveLength(1);
  });

  it('rejects limit below 1 at schema parse time', () => {
    expect(() => biorxivSearchPreprintsTool.input.parse({ query: 'test', limit: 0 })).toThrow();
  });

  it('parses a limit above the 400 cap as sent while clamping, for the handler to serve as 400', () => {
    expect(biorxivSearchPreprintsTool.input.parse({ query: 'test', limit: 5000 }).limit).toBe(5000);
  });

  // ── limit: the 400-result cap and the 100-result enrichment bound ──────────

  describe('limit and the per-call bounds', () => {
    const NEXT = 'AoIIP+4XBX0oNTc1MTIz';
    /** `n` ranked EuropePMC hits, each enriched from bioRxiv unless `details` says otherwise. */
    const hits = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        ...EPMC_RESULT,
        doi: `10.1101/2024.01.15.${600000 + i}`,
      }));
    /** The DOIs of hits `from` (inclusive) to `to` (exclusive), in rank order. */
    const dois = (from: number, to: number) =>
      hits(to)
        .slice(from)
        .map((h) => h.doi);
    /** The abstract the EuropePMC core lookup holds for `doi`. */
    const coreAbstract = (doi: string) => `EuropePMC abstract of ${doi}.`;
    const NOT_ATTEMPTED_300 =
      'Results 101–400 were not enriched from bioRxiv/medRxiv — one call enriches only its first 100 ranked results — so they show EuropePMC metadata with enrichment_error "not_attempted". To have every result enriched, repeat this search with limit 100 or less and follow each page\'s nextCursorMark; for a few of them, pass their DOIs to biorxiv_get_preprint (up to 10 per call).';

    /** The `limit` property as tools/list advertises it. */
    function advertisedLimit(): Record<string, unknown> {
      const schema = z.toJSONSchema(biorxivSearchPreprintsTool.input, {
        io: 'input',
      }) as unknown as { properties: { limit: Record<string, unknown> } };
      return schema.properties.limit;
    }

    async function call(args: Record<string, unknown>) {
      const result = await runToolContract(
        biorxivSearchPreprintsTool,
        { query: 'crispr', server: 'biorxiv', ...args } as never,
        { context: { errors: biorxivSearchPreprintsTool.errors } },
      );
      const structured = result.structuredContent as {
        preprints: Record<string, unknown>[];
        queryEcho: { limit: number };
        nextCursorMark?: string;
        notice?: string;
        truncated?: boolean;
        shown?: number;
        cap?: number;
      };
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      return { result, structured, text };
    }

    beforeEach(() => {
      mockEpmcSearch.mockReset();
      mockGetDetails.mockReset();
      mockGetDetails.mockImplementation((doi: string) => Promise.resolve([{ ...REVISION, doi }]));
      mockGetAbstracts.mockImplementation((requested: string[]) =>
        Promise.resolve(new Map(requested.map((doi) => [doi.toLowerCase(), coreAbstract(doi)]))),
      );
    });

    it('limit 101 returns 101 results: 100 enriched, the 101st not_attempted with its EuropePMC metadata and abstract', async () => {
      mockEpmcSearch.mockResolvedValue(epmcSearchResult(714, hits(101), NEXT));
      const { result, structured, text } = await call({ limit: 101 });

      expect(result.isError).toBeFalsy();
      expect(mockEpmcSearch).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 101 }),
        expect.any(Number),
        expect.anything(),
      );
      // No more /details lookups than a 100-result page sends.
      expect(mockGetDetails.mock.calls.map((c) => c[0])).toEqual(dois(0, 100));
      expect(structured.preprints.map((p) => p.doi)).toEqual(dois(0, 101));
      expect(structured.preprints.slice(0, 100).filter((p) => p.enriched !== true)).toEqual([]);
      const last = hits(101)[100] as EuropePmcResult;
      expect(structured.preprints[100]).toEqual({
        doi: last.doi,
        title: last.title,
        authors: last.authors,
        date: last.publishedDate,
        abstract: coreAbstract(last.doi),
        enriched: false,
        enrichment_error: 'not_attempted',
      });
      // Only the record that fell back is looked up for an abstract.
      expect(mockGetAbstracts.mock.calls.map((c) => c[0])).toEqual([[last.doi]]);
      const notice =
        'Result 101 was not enriched from bioRxiv/medRxiv — one call enriches only its first 100 ranked results — so it shows EuropePMC metadata with enrichment_error "not_attempted". Pass its DOI to biorxiv_get_preprint for the full record, or repeat this search with limit 100 or less and follow each page\'s nextCursorMark to have every result enriched.';
      expect(structured).toMatchObject({ notice, partial_results: true, nextCursorMark: NEXT });
      for (const key of ['truncated', 'shown', 'cap']) {
        expect(structured).not.toHaveProperty(key);
      }
      expect(structured.queryEcho.limit).toBe(101);
      expect(text).toContain(`> ${notice}`);
      expect(text).toContain('**101 results**');
      expect(text).toContain(`### ${last.title}\n**DOI:** ${last.doi}\n`);
      expect(text).toContain(
        `**Abstract:** ${coreAbstract(last.doi)}\n\n*Not enriched — one call enriches only its first 100 ranked results; EuropePMC metadata shown. biorxiv_get_preprint returns the full record.*\n*Enriched: no (EuropePMC fallback) · enrichment_error: not_attempted*`,
      );
    });

    it.each([401, 1000])(
      'limit %i is served as 400: 100 enriched, 300 not_attempted, and the cap disclosed on both surfaces',
      async (limit) => {
        mockEpmcSearch.mockResolvedValue(epmcSearchResult(5000, hits(400), NEXT));
        const { result, structured, text } = await call({ limit });

        expect(result.isError).toBeFalsy();
        expect(mockEpmcSearch).toHaveBeenCalledWith(
          expect.objectContaining({ limit: 400 }),
          expect.any(Number),
          expect.anything(),
        );
        expect(mockGetDetails.mock.calls.map((c) => c[0])).toEqual(dois(0, 100));
        expect(structured.preprints.map((p) => p.doi)).toEqual(dois(0, 400));
        expect(structured.preprints.filter((p) => p.enriched).map((p) => p.doi)).toEqual(
          dois(0, 100),
        );
        expect(
          structured.preprints
            .slice(100)
            .filter(
              (p) =>
                p.enrichment_error !== 'not_attempted' ||
                p.abstract !== coreAbstract(p.doi as string),
            ),
        ).toEqual([]);
        // One abstract lookup covering every record past the enrichment bound.
        expect(mockGetAbstracts.mock.calls.map((c) => c[0])).toEqual([dois(100, 400)]);
        const notice = `A limit of ${limit} is above the 400-result cap per call, so this page holds up to 400 results — pass nextCursorMark as cursor_mark to continue the ranked list. ${NOT_ATTEMPTED_300}`;
        expect(structured).toMatchObject({
          truncated: true,
          shown: 400,
          cap: 400,
          notice,
          nextCursorMark: NEXT,
          totalCount: 5000,
        });
        // The echo is what was sent to EuropePMC; the notice carries the request.
        expect(structured.queryEcho.limit).toBe(400);
        expect(text).toContain(notice);
        expect(text).toContain('**400 results**');
        // Whole lines: "limit=4000" and "**cap:** 4000" would still contain "limit=400" and "**cap:** 400".
        expect(text).toContain('\nQuery: crispr · server=biorxiv · limit=400\n');
        expect(text).toContain('**truncated:** true\n**shown:** 400\n**cap:** 400\n');
      },
    );

    it('logs one Clamped limit line for a limit above 400, and none for 400', async () => {
      mockEpmcSearch.mockResolvedValue(epmcSearchResult(5000, hits(400), NEXT));
      const clampLines = async (limit: number) => {
        const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
        const input = biorxivSearchPreprintsTool.input.parse({
          query: 'crispr',
          server: 'biorxiv',
          limit,
        });
        await biorxivSearchPreprintsTool.handler(input, ctx);
        return (ctx.log as MockContextLogger).calls
          .filter((c) => c.msg === 'Clamped limit')
          .map((c) => c.data);
      };
      expect(await clampLines(1000)).toEqual([
        { tool: 'biorxiv_search_preprints', input: 'limit', requested: 1000, applied: 400 },
      ]);
      expect(await clampLines(400)).toEqual([]);
    });

    it('limit 400 serves 400 with the enrichment notice alone: no cap sentence or truncation', async () => {
      mockEpmcSearch.mockResolvedValue(epmcSearchResult(5000, hits(400), NEXT));
      const { structured, text } = await call({ limit: 400 });
      expect(structured.preprints).toHaveLength(400);
      expect(mockGetDetails).toHaveBeenCalledTimes(100);
      expect(structured.notice).toBe(NOT_ATTEMPTED_300);
      expect(structured.queryEcho.limit).toBe(400);
      for (const key of ['truncated', 'shown', 'cap']) {
        expect(structured).not.toHaveProperty(key);
      }
      expect(text).not.toContain('cap per call');
    });

    it.each([100, 25])(
      'limit %i leaves the output unchanged: no cap notice or truncation',
      async (limit) => {
        mockEpmcSearch.mockResolvedValue(epmcSearchResult(5000, hits(limit), NEXT));
        const { structured, text } = await call({ limit });
        expect(mockEpmcSearch).toHaveBeenCalledWith(
          expect.objectContaining({ limit }),
          expect.any(Number),
          expect.anything(),
        );
        expect(structured.preprints).toHaveLength(limit);
        expect(structured.queryEcho.limit).toBe(limit);
        expect(structured.nextCursorMark).toBe(NEXT);
        for (const key of ['notice', 'truncated', 'shown', 'cap']) {
          expect(structured).not.toHaveProperty(key);
        }
        expect(text).not.toContain('cap per call');
      },
    );

    it('names the cap without claiming truncation when the clamped page came back short', async () => {
      mockEpmcSearch.mockResolvedValue(epmcSearchResult(40, hits(40)));
      const { structured } = await call({ limit: 900 });
      expect(structured.preprints).toHaveLength(40);
      expect(structured.notice).toBe(
        'A limit of 900 is above the 400-result cap per call, so this page holds up to 400 results.',
      );
      expect(structured).not.toHaveProperty('truncated');
      expect(structured).not.toHaveProperty('nextCursorMark');
    });

    it('looks up the results past 100 and the failed enrichments separately, on the call deadline, and counts both failures last', async () => {
      mockEpmcSearch.mockResolvedValue(epmcSearchResult(5000, hits(400), NEXT));
      mockGetDetails.mockResolvedValue([]);
      mockGetAbstracts.mockRejectedValue(new Error('Fetch failed for EuropePMC. Status: 503'));
      const { structured, text } = await call({ limit: 1000 });
      expect(mockGetDetails).toHaveBeenCalledTimes(100);
      // The 100 lookups that found nothing and the 300 never attempted, in rank order.
      expect(structured.preprints.map((p) => p.enrichment_error)).toEqual([
        ...Array(100).fill('not_found'),
        ...Array(300).fill('not_attempted'),
      ]);
      // The 300 never enriched first, started beside enrichment; then the 100 it found nothing for.
      expect(mockGetAbstracts.mock.calls.map((c) => c[0])).toEqual([dois(100, 400), dois(0, 100)]);
      // Both on the deadline the search started, never a fresh one.
      const deadline = mockEpmcSearch.mock.calls[0]?.[1];
      expect(typeof deadline).toBe('number');
      expect(mockGetAbstracts.mock.calls.map((c) => c[1])).toEqual([deadline, deadline]);
      const notice = `A limit of 1000 is above the 400-result cap per call, so this page holds up to 400 results — pass nextCursorMark as cursor_mark to continue the ranked list. ${NOT_ATTEMPTED_300} Abstracts could not be retrieved for the 400 results shown with EuropePMC metadata only — the EuropePMC abstract lookup failed, so retry the search to include them.`;
      expect(structured.notice).toBe(notice);
      expect(text).toContain(notice);
      expect(structured).toMatchObject({ truncated: true, shown: 400, cap: 400 });
    });

    describe('one of the two abstract lookups failing', () => {
      /** Ranks 3 and 7, inside the first 100: api.biorxiv.org holds neither. */
      const UNHELD = [3, 7].map((rank) => dois(rank, rank + 1)[0] as string);
      const PAST_100 = dois(100, 101)[0] as string;

      it.each<[string, (requested: string[]) => boolean, string[], string[], string]>([
        [
          'the lookup for failed enrichments',
          (requested) => requested.includes(UNHELD[0] as string),
          [PAST_100],
          UNHELD,
          'Abstracts could not be retrieved for the 2 results shown',
        ],
        [
          'the lookup for the results past 100',
          (requested) => requested.includes(PAST_100),
          UNHELD,
          [PAST_100],
          'Abstracts could not be retrieved for the 1 result shown',
        ],
      ])(
        'when %s fails, the notice counts only the records it covered, on both surfaces',
        async (_label, fails, kept, lost, sentence) => {
          mockEpmcSearch.mockResolvedValue(epmcSearchResult(714, hits(101), NEXT));
          mockGetDetails.mockImplementation((doi: string) =>
            Promise.resolve(UNHELD.includes(doi) ? [] : [{ ...REVISION, doi }]),
          );
          mockGetAbstracts.mockImplementation((requested: string[]) =>
            fails(requested)
              ? Promise.reject(new Error('Fetch failed for EuropePMC. Status: 503'))
              : Promise.resolve(
                  new Map(requested.map((doi) => [doi.toLowerCase(), coreAbstract(doi)])),
                ),
          );
          const { result, structured, text } = await call({ limit: 101 });

          expect(result.isError).toBeFalsy();
          expect(mockGetAbstracts.mock.calls.map((c) => c[0])).toEqual([[PAST_100], UNHELD]);
          const byDoi = (doi: string) => structured.preprints.find((p) => p.doi === doi) ?? {};
          for (const doi of kept) {
            expect(byDoi(doi).abstract).toBe(coreAbstract(doi));
            expect(text).toContain(`**Abstract:** ${coreAbstract(doi)}`);
          }
          for (const doi of lost) {
            expect(byDoi(doi)).not.toHaveProperty('abstract');
            expect(text).not.toContain(`**Abstract:** ${coreAbstract(doi)}`);
          }
          expect(structured.notice).toContain(
            `${sentence} with EuropePMC metadata only — the EuropePMC abstract lookup failed, so retry the search to include them.`,
          );
          expect(text).toContain(sentence);
        },
      );
    });

    it('keeps the empty-result notice on a clamped search that matched nothing', async () => {
      mockEpmcSearch.mockResolvedValue(epmcSearchResult(0, []));
      const { structured } = await call({ limit: 5000 });
      expect(structured.notice).toBe(
        'No preprints matched "crispr". Try broader search terms or a wider date range.',
      );
      expect(structured.queryEcho.limit).toBe(400);
      expect(structured).not.toHaveProperty('truncated');
    });

    it.each([0, -1, 2.5])(
      'rejects limit %j as -32602 naming the field, before any upstream call',
      async (limit) => {
        const { result } = await call({ limit });
        const error = (result.structuredContent as { error: { code: number; message: string } })
          .error;
        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.message).toContain('limit');
        expect(mockEpmcSearch).not.toHaveBeenCalled();
      },
    );

    it('advertises limit with its default and minimum but no maximum while clamping (the default)', () => {
      const limit = advertisedLimit();
      expect(limit).toMatchObject({ type: 'integer', minimum: 1, default: 10 });
      expect(limit).not.toHaveProperty('maximum');
      expect(limit.description).toContain('a larger value is served as 400');
    });

    describe('with BIORXIV_CLAMP_LIMITS=false', () => {
      const saved = process.env.BIORXIV_CLAMP_LIMITS;
      beforeEach(() => {
        process.env.BIORXIV_CLAMP_LIMITS = 'false';
        resetServerConfig();
      });
      afterEach(() => {
        if (saved === undefined) delete process.env.BIORXIV_CLAMP_LIMITS;
        else process.env.BIORXIV_CLAMP_LIMITS = saved;
        resetServerConfig();
      });

      it('advertises maximum 400 and rejects 401 as -32602 naming the field, before any upstream call', async () => {
        expect(advertisedLimit()).toMatchObject({
          type: 'integer',
          minimum: 1,
          maximum: 400,
          default: 10,
        });
        expect(advertisedLimit().description).toContain('At most 400 per call.');
        const { result } = await call({ limit: 401 });
        const error = (result.structuredContent as { error: { code: number; message: string } })
          .error;
        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.message).toContain('limit');
        expect(mockEpmcSearch).not.toHaveBeenCalled();
      });

      it('serves limit 400, the cap, with no cap sentence', async () => {
        mockEpmcSearch.mockResolvedValue(epmcSearchResult(5000, hits(400), NEXT));
        const { result, structured } = await call({ limit: 400 });
        expect(result.isError).toBeFalsy();
        expect(structured.preprints).toHaveLength(400);
        expect(structured.notice).toBe(NOT_ATTEMPTED_300);
        expect(structured).not.toHaveProperty('truncated');
      });
    });
  });

  // ── Cancellation ────────────────────────────────────────────────────────────

  describe('a cancelled call', () => {
    const SECOND: EuropePmcResult = { ...EPMC_RESULT, doi: '10.1101/2024.02.01.000002' };

    function run(controller: AbortController) {
      return {
        direct: () =>
          rejection(
            biorxivSearchPreprintsTool.handler(
              biorxivSearchPreprintsTool.input.parse({ query: 'crispr', server: 'biorxiv' }),
              createMockContext({
                errors: biorxivSearchPreprintsTool.errors,
                signal: controller.signal,
              }),
            ),
          ),
        contract: () =>
          runToolContract(
            biorxivSearchPreprintsTool,
            { query: 'crispr', server: 'biorxiv' } as never,
            {
              context: { errors: biorxivSearchPreprintsTool.errors, signal: controller.signal },
            },
          ),
      };
    }

    beforeEach(() => {
      mockEpmcSearch.mockResolvedValue(epmcSearchResult(2, [EPMC_RESULT, SECOND]));
    });

    /** The first DOI enriches; the second's lookup is where the caller's abort lands. */
    function abortOnSecondLookup(controller: AbortController, reason: Error) {
      mockGetDetails.mockImplementation((doi: string) => {
        if (doi === EPMC_RESULT.doi) return Promise.resolve([REVISION]);
        controller.abort(reason);
        return Promise.reject(new Error('aborted'));
      });
    }

    it('rethrows a cancellation rather than degrading the enrichment leg it reached', async () => {
      const cancelled = new Error('cancelled by caller');
      const controller = new AbortController();
      abortOnSecondLookup(controller, cancelled);
      expect(await run(controller).direct()).toBe(cancelled);

      const again = new AbortController();
      abortOnSecondLookup(again, cancelled);
      const result = await run(again).contract();
      expect(result.isError).toBe(true);
      expect((result.structuredContent as { error: { code: number } }).error.code).toBe(-32011);
    });

    it('rethrows a cancellation from the abstract lookup rather than reporting it in the notice', async () => {
      const cancelled = new Error('cancelled by caller');
      mockGetDetails.mockResolvedValue([]);
      const abortingLookup = (controller: AbortController) => () => {
        controller.abort(cancelled);
        return Promise.reject(new Error('aborted'));
      };

      const controller = new AbortController();
      mockGetAbstracts.mockImplementation(abortingLookup(controller));
      expect(await run(controller).direct()).toBe(cancelled);

      const again = new AbortController();
      mockGetAbstracts.mockImplementation(abortingLookup(again));
      const result = await run(again).contract();
      expect(result.isError).toBe(true);
      expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
        JsonRpcErrorCode.RequestCancelled,
      );
    });

    it('rethrows a cancellation that reaches the abstract lookup for the results past 100', async () => {
      const cancelled = new Error('cancelled by caller');
      const many = Array.from({ length: 101 }, (_, i) => ({
        ...EPMC_RESULT,
        doi: `10.1101/2024.03.01.${700000 + i}`,
      }));
      mockEpmcSearch.mockResolvedValue(epmcSearchResult(101, many));
      mockGetDetails.mockImplementation((doi: string) => Promise.resolve([{ ...REVISION, doi }]));
      const controller = new AbortController();
      mockGetAbstracts.mockImplementation(() => {
        controller.abort(cancelled);
        return Promise.reject(new Error('aborted'));
      });

      const err = await rejection(
        biorxivSearchPreprintsTool.handler(
          biorxivSearchPreprintsTool.input.parse({
            query: 'crispr',
            server: 'biorxiv',
            limit: 101,
          }),
          createMockContext({
            errors: biorxivSearchPreprintsTool.errors,
            signal: controller.signal,
          }),
        ),
      );
      expect(err).toBe(cancelled);
      expect(mockGetAbstracts.mock.calls.map((c) => c[0])).toEqual([[many[100]?.doi]]);
    });

    // The call deadline stops a leg through withRetry's own signal, never ctx.signal.
    it('still degrades a leg that fails, deadline included, while the signal is live', async () => {
      const deadline = new McpError(JsonRpcErrorCode.Timeout, 'timed out on the caller signal', {
        errorSource: 'FetchSignalTimeout',
      });
      mockGetDetails.mockImplementation((doi: string) =>
        doi === EPMC_RESULT.doi ? Promise.resolve([REVISION]) : Promise.reject(deadline),
      );
      mockGetAbstracts.mockRejectedValue(new Error('Fetch failed for EuropePMC. Status: 503'));
      const result = await run(new AbortController()).contract();
      const structured = result.structuredContent as {
        preprints: Record<string, unknown>[];
        partial_results: boolean;
        notice?: string;
      };
      expect(result.isError).toBeFalsy();
      expect(structured.partial_results).toBe(true);
      expect(structured.preprints.map((p) => p.enrichment_error)).toEqual([
        undefined,
        'service_error',
      ]);
      expect(structured.notice).toMatch(/^Abstracts could not be retrieved for the 1 result/);
    });
  });

  // ── Error handling ──────────────────────────────────────────────────────────

  it('returns empty results when EuropePMC finds nothing', async () => {
    mockEpmcSearch.mockResolvedValue(epmcSearchResult(0, []));
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'xyzzy_no_match' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(result.preprints).toHaveLength(0);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(0);
    expect(enrichment.notice).toBeDefined();
  });

  it('throws search_unavailable when EuropePMC call throws', async () => {
    mockEpmcSearch.mockRejectedValue(new Error('Network error'));
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    await expect(biorxivSearchPreprintsTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'search_unavailable', retryable: true },
    });
  });

  it('declares a rate_limited recovery that holds when the origin named no wait', () => {
    expect(declaredRateLimitRecovery(biorxivSearchPreprintsTool.errors)).toBe(
      `${RATE_LIMIT_RECOVERY_OPENING}searching again. biorxiv_list_recent queries api.biorxiv.org, which this limit does not cover, so try a date-range listing meanwhile.`,
    );
  });

  it('throws rate_limited, not search_unavailable, when EuropePMC returns 429', async () => {
    mockEpmcSearch.mockRejectedValue(europePmcRateLimitError(45));
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    const err = await rejection(biorxivSearchPreprintsTool.handler(input, ctx));

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'rate_limited', retryable: true, retryAfter: 45 },
    });
  });

  it('names the wait and a still-answering origin in the rate_limited recovery hint', async () => {
    mockEpmcSearch.mockRejectedValue(europePmcRateLimitError(45));
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    const err = await rejection(biorxivSearchPreprintsTool.handler(input, ctx));

    const hint = recoveryHint(err);
    expect(hint).toContain('45 seconds');
    // The fallback must be a different origin — pointing back at EuropePMC
    // would send the caller straight into the same limit.
    expect(hint).toContain('biorxiv_list_recent');
    expect(hint).toContain('api.biorxiv.org');
  });

  it('renders a generic wait when the 429 carried no usable Retry-After', async () => {
    mockEpmcSearch.mockRejectedValue(europePmcRateLimitError());
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    const err = await rejection(biorxivSearchPreprintsTool.handler(input, ctx));

    expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(err.data?.reason).toBe('rate_limited');
    expect(err.data?.retryAfter).toBeUndefined();
    expect(recoveryHint(err)).toContain('a minute or two');
  });

  it('keeps the upstream 429 response body out of the rate_limited payload', async () => {
    mockEpmcSearch.mockRejectedValue(europePmcRateLimitError(45));
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    const err = await rejection(biorxivSearchPreprintsTool.handler(input, ctx));

    const data = err.data ?? {};
    expect(JSON.stringify(data)).not.toContain('429 Too Many Requests');
    expect(JSON.stringify(data)).not.toContain('<html>');
    expect(data).not.toHaveProperty('body');
    expect(data).not.toHaveProperty('responseBody');
    expect(data).not.toHaveProperty('status');
    expect(data).not.toHaveProperty('statusCode');
  });

  it('still raises search_unavailable for a non-429 EuropePMC failure', async () => {
    mockEpmcSearch.mockRejectedValue(new Error('Fetch failed for EuropePMC. Status: 503'));
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    const err = await rejection(biorxivSearchPreprintsTool.handler(input, ctx));

    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data?.reason).toBe('search_unavailable');
    expect(err.data?.retryAfter).toBeUndefined();
  });

  it('marks partial_results=true when bioRxiv enrichment fails', async () => {
    mockGetDetails.mockResolvedValue([]);
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(result.partial_results).toBe(true);
    expect(result.preprints[0]?.enriched).toBe(false);
    // hitCount still threads through even when enrichment fails
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(1234);
  });

  it('sets enrichment_error to "not_found" when revisions array is empty', async () => {
    mockGetDetails.mockResolvedValue([]);
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(result.preprints[0]?.enrichment_error).toBe('not_found');
  });

  it('marks partial_results=true when enrichment throws', async () => {
    mockGetDetails.mockRejectedValue(new Error('enrichment error'));
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(result.partial_results).toBe(true);
    expect(result.preprints[0]?.enriched).toBe(false);
  });

  it('sets enrichment_error to "service_error" when enrichment throws', async () => {
    mockGetDetails.mockRejectedValue(new Error('enrichment error'));
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(result.preprints[0]?.enrichment_error).toBe('service_error');
  });

  it('sets enrichment_error to "service_error" when both allSettled calls reject (non-biorxiv DOI, server=both)', async () => {
    // Non-biorxiv DOI prefix triggers the Promise.allSettled path — both rejections must not be
    // misclassified as "not_found"
    const nonBiorxivResult: EuropePmcResult = {
      doi: '10.5678/some.other.preprint',
      title: 'Some other preprint',
    };
    mockEpmcSearch.mockResolvedValue(epmcSearchResult(1, [nonBiorxivResult]));
    mockGetDetails.mockRejectedValue(new Error('service error'));
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'test' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(result.preprints[0]?.enrichment_error).toBe('service_error');
  });

  it('search_unavailable error does not expose secrets or credentials', async () => {
    mockEpmcSearch.mockRejectedValue(new Error('connection refused'));
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    const err = await rejection(biorxivSearchPreprintsTool.handler(input, ctx));
    const serialized = JSON.stringify(err);
    // Secrets and credentials should never appear in error output
    expect(serialized).not.toMatch(/password|api_key|secret|Bearer [A-Za-z0-9]/i);
  });

  it('labels a rate-limited enrichment rate_limited while still degrading to EuropePMC metadata', async () => {
    mockGetDetails.mockRejectedValue(rateLimitError(30));
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);

    expect(result.partial_results).toBe(true);
    expect(result.preprints[0]).toMatchObject({
      enriched: false,
      enrichment_error: 'rate_limited',
      // EuropePMC metadata still stands in, exactly as for any other failure
      title: 'CRISPR gene editing in neural circuits',
      authors: 'Smith J, Jones A',
    });

    const text = (biorxivSearchPreprintsTool.format!(result)[0] as { text: string }).text;
    expect(text).toContain('enrichment_error: rate_limited');
    expect(text).toContain('rate-limited by api.biorxiv.org');
  });

  it('labels a rate-limited both-server enrichment rate_limited, not service_error', async () => {
    // Non-biorxiv DOI prefix routes through the Promise.allSettled branch
    mockEpmcSearch.mockResolvedValue(
      epmcSearchResult(1, [{ doi: '10.5678/some.other.preprint', title: 'Some other preprint' }]),
    );
    mockGetDetails.mockRejectedValue(rateLimitError(30));
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'test' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(result.preprints[0]?.enrichment_error).toBe('rate_limited');
  });

  it('does not report not_found when one server came back empty and the other never answered', async () => {
    // "Not indexed on the target server" is a claim about what the servers
    // reported, and only one of them reported.
    mockEpmcSearch.mockResolvedValue(
      epmcSearchResult(1, [{ doi: '10.5678/some.other.preprint', title: 'Some other preprint' }]),
    );
    mockGetDetails.mockImplementation((_doi: string, server: string) =>
      server === 'biorxiv' ? Promise.resolve([]) : Promise.reject(new Error('medrxiv down')),
    );
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'test' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(result.preprints[0]).toMatchObject({
      enriched: false,
      enrichment_error: 'service_error',
    });
  });

  it('labels that same half-answered case rate_limited when the silent server was 429ed', async () => {
    mockEpmcSearch.mockResolvedValue(
      epmcSearchResult(1, [{ doi: '10.5678/some.other.preprint', title: 'Some other preprint' }]),
    );
    mockGetDetails.mockImplementation((_doi: string, server: string) =>
      server === 'biorxiv' ? Promise.resolve([]) : Promise.reject(rateLimitError(30)),
    );
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'test' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(result.preprints[0]?.enrichment_error).toBe('rate_limited');
  });

  describe('two-server enrichment of a DOI with neither preprint prefix', () => {
    const DOI = '10.5678/some.other.preprint';
    const HELD: PreprintRevision = { ...REVISION, doi: DOI, server: 'medrxiv' };
    /** The leg signal each getDetails call was handed, by server. */
    let legSignals: Record<string, AbortSignal | undefined>;

    const search = (ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors })) =>
      settle(
        Promise.resolve(
          biorxivSearchPreprintsTool.handler(
            biorxivSearchPreprintsTool.input.parse({ query: 'test', server: 'both' }),
            ctx,
          ),
        ),
      );

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-17T12:00:00Z'));
      mockEpmcSearch.mockResolvedValue(
        epmcSearchResult(1, [{ doi: DOI, title: 'Some other preprint' }]),
      );
      mockGetDetails.mockReset();
      legSignals = {};
    });
    afterEach(() => vi.useRealTimers());

    it('enriches from the server holding the DOI the moment it answers, cutting the stalled lookup short', async () => {
      routeLegs(
        mockGetDetails,
        {
          biorxiv: (signal) => neverAnswers(signal, CALL_BUDGET_MS),
          medrxiv: () => answerAfter(1_000, [HELD]),
        },
        legSignals,
      );
      const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
      const { value, elapsedMs } = await search(ctx);
      const result = value as Awaited<ReturnType<typeof biorxivSearchPreprintsTool.handler>>;

      expect(elapsedMs).toBe(1_000);
      expect(result.partial_results).toBe(false);
      expect(result.preprints).toEqual([
        expect.objectContaining({ doi: DOI, server: 'medrxiv', enriched: true, revisionCount: 1 }),
      ]);
      expect(legSignals.biorxiv?.aborted).toBe(true);
      expect(legSignals.medrxiv?.aborted).toBe(false);
      expect(ctx.signal.aborted).toBe(false);
    });

    it('still waits for both answers when neither server holds the DOI', async () => {
      routeLegs(
        mockGetDetails,
        { biorxiv: () => answerAfter(1_000, []), medrxiv: () => answerAfter(3_000, []) },
        legSignals,
      );
      const { value, elapsedMs } = await search();
      const result = value as Awaited<ReturnType<typeof biorxivSearchPreprintsTool.handler>>;

      expect(elapsedMs).toBe(3_000);
      expect(result.preprints).toEqual([
        expect.objectContaining({ doi: DOI, enriched: false, enrichment_error: 'not_found' }),
      ]);
      // Both lookups had answered, so neither was cut short.
      expect(legSignals.biorxiv?.aborted).toBe(false);
      expect(legSignals.medrxiv?.aborted).toBe(false);
    });
  });

  it('still reports not_found when every attempted server answered with nothing', async () => {
    mockGetDetails.mockResolvedValue([]);
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(result.preprints[0]).toMatchObject({
      enriched: false,
      enrichment_error: 'not_found',
    });
  });

  // ── Enrichment completeness ─────────────────────────────────────────────────

  it('carries every latest-revision metadata field into structuredContent and content[]', async () => {
    // The same DOI must not describe less through search than through
    // biorxiv_get_preprint — these four were dropped by the enriched projection.
    mockGetDetails.mockResolvedValue([RICH_REVISION]);
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR', server: 'biorxiv' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);

    expect(result.preprints[0]).toMatchObject({
      enriched: true,
      type: 'new results',
      license: 'cc_no',
      authorCorrespondingInstitution: 'University of South Carolina',
      awards: ['R01GM146257'],
    });
    expect(result.preprints[0]).not.toHaveProperty('funder');

    const text = (biorxivSearchPreprintsTool.format!(result)[0] as { text: string }).text;
    expect(text).toContain('**Type:** new results');
    expect(text).toContain('**License:** cc_no');
    expect(text).toContain('**Institution:** University of South Carolina');
    expect(text).toContain('**Awards:** R01GM146257\n');
    expect(text).not.toContain('**Funder:**');
  });

  it('leaves the new metadata fields absent when the revision does not carry them', async () => {
    mockGetDetails.mockResolvedValue([REVISION]);
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR', server: 'biorxiv' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);

    expect(result.preprints[0]?.type).toBeUndefined();
    expect(result.preprints[0]?.license).toBeUndefined();
    expect(result.preprints[0]).not.toHaveProperty('awards');
    expect(result.preprints[0]?.authorCorrespondingInstitution).toBeUndefined();

    const text = (biorxivSearchPreprintsTool.format!(result)[0] as { text: string }).text;
    expect(text).not.toContain('**Type:**');
    expect(text).not.toContain('**Awards:**');
    expect(text).not.toContain('undefined');
  });

  it('validates the enriched result against the declared output schema', async () => {
    // The four added fields have to be in the Zod output too, not just the
    // handler's return type — structuredContent is validated against it.
    mockGetDetails.mockResolvedValue([RICH_REVISION]);
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR', server: 'biorxiv' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);

    const parsed = biorxivSearchPreprintsTool.output.parse(result);
    expect(parsed.preprints[0]).toMatchObject({
      type: 'new results',
      license: 'cc_no',
      authorCorrespondingInstitution: 'University of South Carolina',
    });
    expect(parsed.preprints[0]?.awards).toEqual(['R01GM146257']);
  });

  it('enriches from the highest version when /details lists revisions out of order (#71)', async () => {
    // The real getDetails, so the revision order the tool reads is the service's.
    const { BiorxivApiService } = await vi.importActual<
      typeof import('@/services/biorxiv/biorxiv-service.js')
    >('@/services/biorxiv/biorxiv-service.js');
    const real = new BiorxivApiService({} as never, {} as never);
    mockGetDetails.mockImplementation(real.getDetails.bind(real));
    const http = createFetchMock();
    http.route({
      match: (request) => new URL(request.url).hostname === 'api.biorxiv.org',
      respond: () =>
        Response.json({
          collection: ['2', '10', '9'].map((version) => ({
            doi: EPMC_RESULT.doi,
            version,
            title: `Title of revision ${version}`,
            date: `2024-${version.padStart(2, '0')}-01`,
            abstract: 'Abstract of revision 10.',
          })),
        }),
    });
    http.install();
    try {
      const result = await runToolContract(
        biorxivSearchPreprintsTool,
        { query: 'CRISPR', server: 'biorxiv' } as never,
        { context: { errors: biorxivSearchPreprintsTool.errors } },
      );
      const preprint = (result.structuredContent as { preprints: Record<string, unknown>[] })
        .preprints[0];
      expect(preprint).toMatchObject({
        version: '10',
        title: 'Title of revision 10',
        date: '2024-10-01',
        abstract: 'Abstract of revision 10.',
        revisionCount: 3,
      });
      const text = (result.content[0] as { text: string }).text;
      expect(text).toContain('Title of revision 10');
      expect(text).toContain('Abstract of revision 10.');
      expect(text).not.toContain('Title of revision 9');
    } finally {
      http.restore();
    }
  });

  // ── Edge cases ──────────────────────────────────────────────────────────────

  it('enriches results when multiple EuropePMC results are returned', async () => {
    const second: EuropePmcResult = {
      doi: '10.1101/2024.02.01.000002',
      title: 'Second preprint',
    };
    const secondRevision: PreprintRevision = {
      doi: '10.1101/2024.02.01.000002',
      server: 'biorxiv',
    };
    mockEpmcSearch.mockResolvedValue(epmcSearchResult(500, [EPMC_RESULT, second]));
    mockGetDetails.mockImplementation((doi: string) =>
      doi === '10.1101/2024.01.15.575123'
        ? Promise.resolve([REVISION])
        : Promise.resolve([secondRevision]),
    );
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(result.preprints).toHaveLength(2);
    expect(result.partial_results).toBe(false);
  });

  it('uses EuropePMC-only fallback fields when enrichment unavailable', async () => {
    mockGetDetails.mockResolvedValue([]);
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    const result = await biorxivSearchPreprintsTool.handler(input, ctx);
    // EuropePMC fields survive
    expect(result.preprints[0]?.title).toBe('CRISPR gene editing in neural circuits');
    expect(result.preprints[0]?.authors).toBe('Smith J, Jones A');
    expect(result.preprints[0]?.enriched).toBe(false);
  });

  // ── Cursor pagination ─────────────────────────────────────────────────────────

  it('threads cursor_mark input into the EuropePMC service call', async () => {
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({
      query: 'CRISPR',
      cursor_mark: 'AoJpage2',
    });
    await biorxivSearchPreprintsTool.handler(input, ctx);
    expect(mockEpmcSearch).toHaveBeenCalledWith(
      expect.objectContaining({ cursorMark: 'AoJpage2' }),
      expect.any(Number),
      expect.anything(),
    );
  });

  it('surfaces nextCursorMark and echoes cursor_mark when more pages exist', async () => {
    mockEpmcSearch.mockResolvedValue(epmcSearchResult(500, [EPMC_RESULT], 'AoJnextpage'));
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({
      query: 'CRISPR',
      cursor_mark: 'AoJpage1',
    });
    await biorxivSearchPreprintsTool.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.nextCursorMark).toBe('AoJnextpage');
    expect(enrichment.queryEcho).toMatchObject({ cursor_mark: 'AoJpage1' });
  });

  it('omits nextCursorMark and cursor_mark echo on the last page', async () => {
    // Default beforeEach mock returns no nextCursorMark → last page
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR' });
    await biorxivSearchPreprintsTool.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.nextCursorMark).toBeUndefined();
    expect(enrichment.queryEcho).not.toHaveProperty('cursor_mark');
  });

  // ── Security ────────────────────────────────────────────────────────────────

  it('does not expose internal paths in error for search_unavailable', async () => {
    mockEpmcSearch.mockRejectedValue(new Error('ECONNREFUSED /var/run/internal.sock'));
    const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
    const input = biorxivSearchPreprintsTool.input.parse({ query: 'test' });
    const err = await rejection(biorxivSearchPreprintsTool.handler(input, ctx));
    // The thrown error is a classified McpError with a generic message — internal socket
    // path may appear in message but no secret/credential/key should be present
    const serialized = JSON.stringify(err);
    expect(serialized).not.toMatch(/password|api_key|secret|BIORXIV_MAILTO/i);
  });

  // ── format ──────────────────────────────────────────────────────────────────

  it('formats output with result count and preprint list', () => {
    const output = {
      preprints: [
        {
          doi: '10.1101/2024.01.15.575123',
          title: 'CRISPR gene editing in neural circuits',
          enriched: true,
          revisionCount: 1,
        },
      ],
      partial_results: false,
    };
    const blocks = biorxivSearchPreprintsTool.format!(output);
    expect(blocks[0]?.type).toBe('text');
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('10.1101/2024.01.15.575123');
    expect(text).toContain('1 results');
  });

  it('format includes partial_results warning when true', () => {
    const output = {
      preprints: [{ doi: '10.1101/2024.01.15.575123', enriched: false }],
      partial_results: true,
    };
    const blocks = biorxivSearchPreprintsTool.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toMatch(/EuropePMC|enrichment unavailable/i);
  });

  it('format shows "no (EuropePMC fallback)" indicator for unenriched results', () => {
    const output = {
      preprints: [{ doi: '10.1101/2024.01.15.575123', enriched: false }],
      partial_results: true,
    };
    const blocks = biorxivSearchPreprintsTool.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('no (EuropePMC fallback)');
  });

  it('format renders "not_found" reason for unenriched result with enrichment_error not_found', () => {
    const output = {
      preprints: [
        {
          doi: '10.1101/2024.01.15.575123',
          enriched: false,
          enrichment_error: 'not_found' as const,
        },
      ],
      partial_results: true,
    };
    const blocks = biorxivSearchPreprintsTool.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('DOI not indexed on target server');
  });

  it('format renders "service_error" reason for unenriched result with enrichment_error service_error', () => {
    const output = {
      preprints: [
        {
          doi: '10.1101/2024.01.15.575123',
          enriched: false,
          enrichment_error: 'service_error' as const,
        },
      ],
      partial_results: true,
    };
    const blocks = biorxivSearchPreprintsTool.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('service error — retry may help');
  });

  it('format renders "not_attempted" reason pointing to biorxiv_get_preprint', () => {
    const output = {
      preprints: [
        {
          doi: '10.1101/2024.01.15.575123',
          enriched: false,
          enrichment_error: 'not_attempted' as const,
        },
      ],
      partial_results: true,
    };
    const blocks = biorxivSearchPreprintsTool.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain(
      '*Not enriched — one call enriches only its first 100 ranked results; EuropePMC metadata shown. biorxiv_get_preprint returns the full record.*',
    );
    expect(text).toContain('enrichment_error: not_attempted');
  });

  it('format renders no revision count for a EuropePMC-fallback record, which carries none', () => {
    const blocks = biorxivSearchPreprintsTool.format!({
      preprints: [
        { doi: '10.1101/2024.01.15.575123', enriched: false, enrichment_error: 'not_found' },
      ],
      partial_results: true,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).not.toMatch(/revision/i);
  });

  it.each([
    [1, '**Revisions:** 1\n'],
    [2, '**Revisions:** 2 — latest shown\n'],
    [3, '**Revisions:** 3 — latest shown\n'],
  ])('format shows the revision count of an enriched record with %i', (count, line) => {
    const output = {
      preprints: [
        {
          doi: '10.1101/2024.01.15.575123',
          title: 'Test',
          version: String(count),
          enriched: true,
          revisionCount: count,
        },
      ],
      partial_results: false,
    };
    const blocks = biorxivSearchPreprintsTool.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain(`**Version:** ${count}\n${line}`);
    expect(text.match(/latest shown/g) ?? []).toHaveLength(count > 1 ? 1 : 0);
  });

  it('a multi-revision hit carries its count in structuredContent and the latest-shown caveat in content[]', async () => {
    mockGetDetails.mockResolvedValue([REVISION, { ...REVISION, version: '2', date: '2024-03-01' }]);
    const result = await runToolContract(
      biorxivSearchPreprintsTool,
      { query: 'CRISPR', server: 'biorxiv' } as never,
      { context: { errors: biorxivSearchPreprintsTool.errors } },
    );
    const [hit] = (result.structuredContent as { preprints: Record<string, unknown>[] }).preprints;
    expect(hit?.revisionCount).toBe(2);
    expect(hit?.version).toBe('2');
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain('**Version:** 2\n**Revisions:** 2 — latest shown\n');
  });

  // ── include_abstract ────────────────────────────────────────────────────────

  describe('include_abstract', () => {
    const FALLBACK_DOI = '10.1101/2024.02.01.000002';
    const FALLBACK_EPMC: EuropePmcResult = {
      doi: FALLBACK_DOI,
      title: 'Fallback preprint',
      authors: 'Roe R',
      publishedDate: '2024-02-01',
    };
    const RICH_WITH_ABSTRACT: PreprintRevision = {
      ...RICH_REVISION,
      abstract: 'Enriched abstract text.',
    };

    /** One enriched and one fallback result through the tool's contract boundary. */
    async function call(args: Record<string, unknown>) {
      mockEpmcSearch.mockResolvedValue(epmcSearchResult(2, [EPMC_RESULT, FALLBACK_EPMC]));
      mockGetDetails.mockImplementation((doi: string) =>
        Promise.resolve(doi === EPMC_RESULT.doi ? [RICH_WITH_ABSTRACT] : []),
      );
      const result = await runToolContract(
        biorxivSearchPreprintsTool,
        { query: 'CRISPR', server: 'biorxiv', ...args } as never,
        { context: { errors: biorxivSearchPreprintsTool.errors } },
      );
      const structured = result.structuredContent as {
        preprints: Record<string, unknown>[];
        partial_results: boolean;
        notice?: string;
      };
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      return { result, structured, text };
    }

    it('defaults to true — the current output, abstracts on both surfaces', async () => {
      expect(biorxivSearchPreprintsTool.input.parse({ query: 'x' }).include_abstract).toBe(true);
      mockGetAbstracts.mockResolvedValue(new Map([[FALLBACK_DOI, 'Fallback abstract text.']]));
      const { structured, text } = await call({});

      expect(structured.preprints[0]).toMatchObject({
        enriched: true,
        abstract: 'Enriched abstract text.',
      });
      expect(structured.preprints[1]).toMatchObject({
        enriched: false,
        abstract: 'Fallback abstract text.',
      });
      expect(text).toContain('**Abstract:** Enriched abstract text.');
      expect(text).toContain('**Abstract:** Fallback abstract text.');
      // Only the fallback DOI is looked up; the enriched one already has its abstract.
      expect(mockGetAbstracts).toHaveBeenCalledTimes(1);
      expect(mockGetAbstracts).toHaveBeenCalledWith(
        [FALLBACK_DOI],
        expect.any(Number),
        expect.anything(),
      );
    });

    it('false drops abstract from enriched and fallback results on both surfaces, and every other field stays', async () => {
      const { result, structured, text } = await call({ include_abstract: false });

      expect(result.isError).toBeFalsy();
      for (const p of structured.preprints) expect(p).not.toHaveProperty('abstract');
      expect(text).not.toContain('**Abstract:**');
      expect(text).not.toContain('Enriched abstract text.');
      expect(mockGetAbstracts).not.toHaveBeenCalled();

      expect(structured.preprints[0]).toMatchObject({
        enriched: true,
        title: RICH_REVISION.title,
        authors: RICH_REVISION.authors,
        authorCorresponding: 'Qun Lu',
        authorCorrespondingInstitution: 'University of South Carolina',
        date: '2024-01-15',
        version: '1',
        type: 'new results',
        license: 'cc_no',
        category: 'Neuroscience',
        server: 'biorxiv',
        jatsxmlUrl: RICH_REVISION.jatsxmlUrl,
        awards: ['R01GM146257'],
        publishedJournalDoi: '10.1038/s41586-026-00001-0',
        revisionCount: 1,
      });
      expect(structured.preprints[1]).toEqual({
        doi: FALLBACK_DOI,
        title: 'Fallback preprint',
        authors: 'Roe R',
        date: '2024-02-01',
        enriched: false,
        enrichment_error: 'not_found',
      });
      for (const line of [
        '**Type:** new results',
        '**License:** cc_no',
        '**Corresponding:** Qun Lu',
        '**Institution:** University of South Carolina',
        '**Awards:** R01GM146257',
        '**Published DOI:** 10.1038/s41586-026-00001-0',
        `**JATS XML:** ${RICH_REVISION.jatsxmlUrl}`,
        '**Revisions:** 1',
        '**Authors:** Roe R',
        '**Date:** 2024-02-01',
      ]) {
        expect(text).toContain(line);
      }
      // The fallback record carries no revisionCount, so only the enriched one renders a count.
      expect(text.match(/\*\*Revisions:\*\*/g)).toHaveLength(1);
    });

    it.each([true, false])(
      'keeps partial_results and each enrichment_error unchanged (include_abstract %s)',
      async (include_abstract) => {
        mockGetDetails.mockImplementation((doi: string) =>
          doi === EPMC_RESULT.doi ? Promise.reject(rateLimitError(30)) : Promise.resolve([]),
        );
        mockEpmcSearch.mockResolvedValue(epmcSearchResult(2, [EPMC_RESULT, FALLBACK_EPMC]));
        const result = await runToolContract(
          biorxivSearchPreprintsTool,
          { query: 'CRISPR', server: 'biorxiv', include_abstract } as never,
          { context: { errors: biorxivSearchPreprintsTool.errors } },
        );
        const structured = result.structuredContent as {
          preprints: Record<string, unknown>[];
          partial_results: boolean;
        };
        const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');

        expect(result.isError).toBeFalsy();
        expect(structured.partial_results).toBe(true);
        expect(structured.preprints.map((p) => p.enrichment_error)).toEqual([
          'rate_limited',
          'not_found',
        ]);
        expect(text).toContain('Some results show EuropePMC metadata only');
        expect(text).toContain('enrichment_error: rate_limited');
        expect(text).toContain('enrichment_error: not_found');
      },
    );

    it.each([true, false])(
      'returns the same empty-result notice (include_abstract %s)',
      async (include_abstract) => {
        mockEpmcSearch.mockResolvedValue(epmcSearchResult(0, []));
        const result = await runToolContract(
          biorxivSearchPreprintsTool,
          { query: 'xyzzy', include_abstract } as never,
          { context: { errors: biorxivSearchPreprintsTool.errors } },
        );
        const structured = result.structuredContent as { preprints: unknown[]; notice?: string };
        expect(structured.preprints).toEqual([]);
        expect(structured.notice).toContain('No preprints matched "xyzzy"');
        expect(mockGetAbstracts).not.toHaveBeenCalled();
      },
    );

    it('a failed abstract lookup leaves fallback results without one and says so, on both surfaces', async () => {
      mockGetAbstracts.mockRejectedValue(new Error('Fetch failed for EuropePMC. Status: 503'));
      const { result, structured, text } = await call({});

      expect(result.isError).toBeFalsy();
      expect(structured.preprints[0]).toMatchObject({ abstract: 'Enriched abstract text.' });
      expect(structured.preprints[1]).not.toHaveProperty('abstract');
      expect(structured.notice).toBe(
        'Abstracts could not be retrieved for the 1 result shown with EuropePMC metadata only — the EuropePMC abstract lookup failed, so retry the search to include them.',
      );
      expect(text).toContain('Abstracts could not be retrieved for the 1 result');
      // The raw upstream message stays out of the notice.
      expect(structured.notice).not.toContain('503');
    });

    it('a rate-limited abstract lookup names the wait in the notice', async () => {
      mockGetAbstracts.mockRejectedValue(europePmcRateLimitError(45));
      const { structured } = await call({});
      expect(structured.notice).toContain('EuropePMC is rate-limiting this host');
      expect(structured.notice).toContain('wait 45 seconds');
    });
  });

  // ── Upstream Markdown ───────────────────────────────────────────────────────

  describe('upstream text with Markdown metacharacters', () => {
    const MARKDOWN_EPMC: EuropePmcResult = {
      doi: IDENTIFIERS.doi,
      title: UPSTREAM.title,
      authors: UPSTREAM.authors,
      publishedDate: '2026-07-03',
    };

    const MARKDOWN_REVISION: PreprintRevision = {
      doi: IDENTIFIERS.doi,
      version: '1',
      date: '2026-07-03',
      server: 'biorxiv',
      title: UPSTREAM.title,
      abstract: UPSTREAM.abstract,
      authors: UPSTREAM.authors,
      authorCorresponding: UPSTREAM.authorCorresponding,
      authorCorrespondingInstitution: UPSTREAM.authorCorrespondingInstitution,
      awards: UPSTREAM.awards,
      category: UPSTREAM.category,
      license: UPSTREAM.license,
      type: UPSTREAM.type,
      jatsxmlUrl: IDENTIFIERS.jatsxmlUrl,
      publishedJournalDoi: IDENTIFIERS.publishedDoi,
    };

    async function call() {
      mockEpmcSearch.mockResolvedValue(epmcSearchResult(1, [MARKDOWN_EPMC]));
      const result = await runToolContract(
        biorxivSearchPreprintsTool,
        { query: 'base editor', server: 'biorxiv' },
        { context: { errors: biorxivSearchPreprintsTool.errors } },
      );
      const preprint = (result.structuredContent as { preprints: Record<string, unknown>[] })
        .preprints[0];
      return { preprint, text: (result.content[0] as { text: string }).text };
    }

    it('enriched branch: raw in structuredContent, escaped in content[], identifiers untouched', async () => {
      mockGetDetails.mockResolvedValue([MARKDOWN_REVISION]);
      const { preprint, text } = await call();

      expect(preprint).toMatchObject({
        enriched: true,
        title: UPSTREAM.title,
        abstract: UPSTREAM.abstract,
        license: UPSTREAM.license,
        awards: UPSTREAM.awards,
        jatsxmlUrl: IDENTIFIERS.jatsxmlUrl,
      });

      expect(text).toContain(`### ${ESCAPED.title}\n`);
      expect(text).toContain(`**Type:** ${ESCAPED.type}\n`);
      expect(text).toContain(`**Category:** ${ESCAPED.category}\n`);
      expect(text).toContain(`**License:** ${ESCAPED.license}\n`);
      expect(text).toContain(`**Authors:** ${ESCAPED.authors}\n`);
      expect(text).toContain(`**Corresponding:** ${ESCAPED.authorCorresponding}\n`);
      expect(text).toContain(`**Institution:** ${ESCAPED.authorCorrespondingInstitution}\n`);
      expect(text).toContain(`**Awards:** ${ESCAPED.awards}\n`);
      expect(text).toContain(`**Abstract:** ${ESCAPED.abstract}`);
      expect(text).toContain(`**DOI:** ${IDENTIFIERS.doi}\n`);
      expect(text).toContain(`**JATS XML:** ${IDENTIFIERS.jatsxmlUrl}\n`);
      expect(text).toContain(`**Published DOI:** ${IDENTIFIERS.publishedDoi}\n`);
    });

    it('EuropePMC fallback branch: raw in structuredContent, escaped in content[]', async () => {
      mockGetDetails.mockResolvedValue([]);
      mockGetAbstracts.mockResolvedValue(new Map([[IDENTIFIERS.doi, UPSTREAM.abstract]]));
      const { preprint, text } = await call();

      expect(preprint).toMatchObject({
        enriched: false,
        title: UPSTREAM.title,
        authors: UPSTREAM.authors,
        abstract: UPSTREAM.abstract,
      });

      expect(text).toContain(`### ${ESCAPED.title}\n`);
      expect(text).toContain(`**Authors:** ${ESCAPED.authors}\n`);
      expect(text).toContain(`**Abstract:** ${ESCAPED.abstract}`);
      expect(text).toContain(`**DOI:** ${IDENTIFIERS.doi}\n`);
      // The formatter's own emphasis markup still renders.
      expect(text).toContain('\n*DOI not indexed on target server — EuropePMC metadata shown.*');
    });
  });

  // ── Caller text in the trailer ──────────────────────────────────────────────

  describe('caller text echoed into the trailer and the empty-result notice', () => {
    /** Caller values that parse as Markdown: emphasis, a link, a line-leading list marker. */
    const MARKDOWN = { query: '*x* [a](b)', author: '- O*Neil', cursor_mark: 'AoE*x[y]' };
    /** Plain caller values, a live cursor shape among them. */
    const PLAIN = { query: 'crispr cas9', author: 'Smith J', cursor_mark: 'AoIIP+4XBX0oNTc1MTIz' };

    async function call(args: Record<string, unknown>) {
      const result = await runToolContract(
        biorxivSearchPreprintsTool,
        { server: 'biorxiv', limit: 10, ...args } as never,
        { context: { errors: biorxivSearchPreprintsTool.errors } },
      );
      const lines = result.content
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('\n')
        .split('\n');
      return { structured: result.structuredContent as Record<string, unknown>, lines };
    }

    it.each([
      [
        'escapes the query, author, and cursor_mark in the queryEcho line',
        MARKDOWN,
        'Query: \\*x\\* \\[a\\](b) · author=\\- O\\*Neil · server=biorxiv · cursor=AoE\\*x\\[y\\] · limit=10',
      ],
      [
        'renders plain query, author, and cursor_mark values unchanged',
        PLAIN,
        'Query: crispr cas9 · author=Smith J · server=biorxiv · cursor=AoIIP+4XBX0oNTc1MTIz · limit=10',
      ],
    ])('%s, while queryEcho keeps them raw', async (_label, args, line) => {
      mockEpmcSearch.mockResolvedValue({
        ...epmcSearchResult(1, [EPMC_RESULT]),
        author: args.author,
      });
      const { structured, lines } = await call(args);

      expect(lines).toContain(line);
      expect(structured.queryEcho).toMatchObject(args);
    });

    it.each([
      [
        'escapes the query and author in the notice for a search that matched nothing',
        MARKDOWN.query,
        MARKDOWN.author,
        '> No preprints matched "\\*x\\* \\[a\\](b)" and author "- O\\*Neil". Try broader search terms, a different author spelling, or a wider date range.',
      ],
      [
        'renders a plain query and author in that notice unchanged',
        PLAIN.query,
        PLAIN.author,
        '> No preprints matched "crispr cas9" and author "Smith J". Try broader search terms, a different author spelling, or a wider date range.',
      ],
    ])('%s', async (_label, query, author, line) => {
      mockEpmcSearch.mockResolvedValue({ ...epmcSearchResult(0, []), author });
      const { structured, lines } = await call({ query, author });

      expect(structured.notice).toBe(
        `No preprints matched "${query}" and author "${author}". Try broader search terms, a different author spelling, or a wider date range.`,
      );
      expect(lines).toContain(line);
    });
  });

  // ── One budget across the chain ─────────────────────────────────────────────

  describe('call budget', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-17T12:00:00Z'));
    });
    afterEach(() => vi.useRealTimers());

    it('hands the search, both enrichment lookups, and the abstract lookup one 50 s budget', async () => {
      const remaining: number[] = [];
      mockEpmcSearch.mockImplementation(
        budgetStep(remaining, 20_000, epmcSearchResult(1, [EPMC_RESULT])),
      );
      // A 10.1101/ DOI under server="both": bioRxiv first, then medRxiv when it comes back empty.
      mockGetDetails.mockClear();
      mockGetDetails
        .mockImplementationOnce(budgetStep(remaining, 10_000, []))
        .mockImplementationOnce(budgetStep(remaining, 5_000, []));
      mockGetAbstracts.mockImplementation(
        budgetStep(remaining, 0, new Map([[EPMC_RESULT.doi, 'Fallback abstract text.']])),
      );
      const ctx = createMockContext({ errors: biorxivSearchPreprintsTool.errors });
      const input = biorxivSearchPreprintsTool.input.parse({ query: 'CRISPR', server: 'both' });
      const result = await biorxivSearchPreprintsTool.handler(input, ctx);

      expect(mockGetDetails.mock.calls.map((call) => call[1])).toEqual(['biorxiv', 'medrxiv']);
      // Each step gets what the steps before it left, never a fresh budget.
      expect(remaining).toEqual([CALL_BUDGET_MS, 30_000, 20_000, 15_000]);
      expect(result.preprints[0]).toMatchObject({
        enriched: false,
        abstract: 'Fallback abstract text.',
      });
      expect(biorxivSearchPreprintsTool.format?.(result)[0]).toMatchObject({
        text: expect.stringContaining('**Abstract:** Fallback abstract text.'),
      });
    });
  });
});
