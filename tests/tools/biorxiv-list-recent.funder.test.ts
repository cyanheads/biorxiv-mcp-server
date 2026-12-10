/**
 * @fileoverview biorxiv_list_recent funder filtering end to end — the ROR ID
 * forms the tool accepts, the /funder listing it reads with the ID as a path
 * segment, its bioRxiv-only scope, paging a funder's rows, and the API's
 * "funder value not found" answer. The real `BiorxivApiService`,
 * `fetchWithTimeout`, `withRetry`, tool handler, `format()`, and error envelope
 * all run; only `globalThis.fetch` is faked, answering with the listing
 * envelopes the live API returns for these queries.
 * @module tests/tools/biorxiv-list-recent.funder.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { biorxivListRecentTool } from '@/mcp-server/tools/definitions/biorxiv-list-recent.tool.js';
import { initBiorxivApiService } from '@/services/biorxiv/biorxiv-service.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    apiBaseUrl: 'https://api.biorxiv.org',
    europePmcBaseUrl: 'https://www.ebi.ac.uk/europepmc/webservices/rest',
    clampLimits: true,
  }),
}));

type Server = 'biorxiv' | 'medrxiv';

const NSF = '021nxhr62';
/** The live `messages[0].funder` echo for an NSF-filtered page. */
const NSF_ECHO = 'National Science Foundation : https://ror.org/021nxhr62';

/** Historical details fixture. Its funder name was misattributed, but its award is NSF's. */
const HISTORICAL_DETAILS_RECORD = {
  doi: '10.1101/2026.08.04.000001',
  title: 'Root hair growth under phosphate limitation',
  date: '2026-08-04',
  version: '1',
  category: 'plant biology',
  server: 'bioRxiv',
  published: 'NA',
  funder: [
    {
      name: 'Mitsubishi Kyoto Hospital',
      id: 'https://ror.org/053658081',
      'id-type': 'ROR',
      award: 'IOS2402645',
    },
  ],
};

const NSF_RECORD = {
  ...HISTORICAL_DETAILS_RECORD,
  funder: [
    {
      name: 'U.S. National Science Foundation',
      id: 'https://ror.org/021nxhr62',
      'id-type': 'ROR',
      award: 'IOS2402645',
    },
  ],
};

/**
 * What one server answers. `messages` is `messages[0]` as the live API sends it;
 * `records` is the collection size (default: one NSF record when the status is
 * ok, none otherwise).
 */
type Leg = { messages: Record<string, unknown>; records?: number };

/** The /funder listing path of an NSF page for this file's default interval. */
const NSF_PATH = '/funder/biorxiv/2026-08-01/2026-08-31/021nxhr62/0/json';

// Live /funder envelopes for NSF, 2026-08-01..31 (2026-11-29).
const LIVE = {
  nsf: {
    status: 'ok',
    category: 'all',
    interval: '2026-08-01:2026-08-31',
    funder: NSF_ECHO,
    cursor: 0,
    count: 30,
    count_new_papers: '194',
    total: '282',
  },
  nsfNeuro: {
    status: 'ok',
    category: 'neuroscience',
    interval: '2026-08-01:2026-08-31',
    funder: NSF_ECHO,
    cursor: 0,
    count: 30,
    count_new_papers: '20',
    total: '32',
  },
  // The funder applied, the category did not: the funder's unfiltered-by-category page.
  nsfIgnoredCategory: {
    status: 'ok',
    category: 'all',
    interval: '2026-08-01:2026-08-31',
    funder: NSF_ECHO,
    cursor: 0,
    count: 30,
    count_new_papers: '194',
    total: '282',
  },
  notFound: { status: 'funder value not found' },
  noPosts: { status: 'no posts found' },
  unfiltered: { status: 'ok', category: 'all', funder: 'all', cursor: 0, count: 2, total: '5906' },
} as const;

const http = createFetchMock();

/** Every page carries `collection`, empty when it holds no rows, as the live API sends it. */
function answer(legs: Partial<Record<Server, Leg>>): void {
  http.route({
    match: (request) => new URL(request.url).hostname === 'api.biorxiv.org',
    respond: (request) => {
      const [, endpoint, serverName] = new URL(request.url).pathname.split('/');
      const server = serverName as Server;
      const leg = legs[server];
      if (!leg) throw new Error(`unexpected request to ${server}: ${request.url}`);
      const records = leg.records ?? (leg.messages.status === 'ok' ? 1 : 0);
      return Response.json({
        messages: [leg.messages],
        collection: Array.from({ length: records }, (_, i) => ({
          ...(endpoint === 'funder' ? NSF_RECORD : HISTORICAL_DETAILS_RECORD),
          doi: `10.1101/2026.08.04.${String(i + 1).padStart(6, '0')}`,
        })),
      });
    },
  });
}

/** Query parameters each server received, keyed by server. */
function sent(): Partial<Record<Server, Record<string, string>>> {
  const out: Partial<Record<Server, Record<string, string>>> = {};
  for (const { request } of http.calls) {
    const url = new URL(request.url);
    out[url.pathname.split('/')[2] as Server] = Object.fromEntries(url.searchParams);
  }
  return out;
}

/** The path of every request, in order. */
function paths(): string[] {
  return http.calls.map(({ request }) => new URL(request.url).pathname);
}

async function run(input: Record<string, unknown>) {
  const pending = runToolContract(
    biorxivListRecentTool,
    { start_date: '2026-08-01', end_date: '2026-08-31', ...input } as never,
    { context: { errors: biorxivListRecentTool.errors } },
  );
  await vi.runAllTimersAsync();
  return pending;
}

function text(result: Awaited<ReturnType<typeof run>>): string {
  return result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
}

function structured(result: Awaited<ReturnType<typeof run>>) {
  return result.structuredContent as {
    preprints: { doi: string; awards?: string[]; funders?: unknown }[];
    pagination: Partial<
      Record<Server, { cursor: number; total: number; newPreprints?: number; exhausted?: boolean }>
    >;
    failed: { server: Server }[];
    notice?: string;
    categoryNote?: string;
    error?: { code: number; message: string; data: Record<string, unknown> };
  };
}

function hint(result: Awaited<ReturnType<typeof run>>): string {
  return (structured(result).error?.data.recovery as { hint?: string } | undefined)?.hint ?? '';
}

describe('biorxiv_list_recent — funder filter against the live listing envelope', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    http.reset();
    http.install();
    initBiorxivApiService({} as AppConfig, {} as StorageService);
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  // ── Accepted forms ──────────────────────────────────────────────────────────

  it.each([
    NSF,
    'https://ror.org/021nxhr62',
    'https://ror.org/021nxhr62/',
    'ror.org/021nxhr62',
    '021NXHR62',
    '  021nxhr62 ',
  ])('sends %j as the /funder path segment 021nxhr62', async (funder) => {
    answer({ biorxiv: { messages: LIVE.nsf } });
    const result = await run({ server: 'biorxiv', funder });

    expect(result.isError).toBeFalsy();
    expect(paths()).toEqual([NSF_PATH]);
    expect(sent()).toEqual({ biorxiv: {} });
  });

  it('returns the filtered page on both surfaces, with awards', async () => {
    answer({ biorxiv: { messages: LIVE.nsf, records: 30 } });
    const result = await run({ server: 'biorxiv', funder: NSF });

    const out = structured(result);
    expect(out.pagination.biorxiv).toEqual({
      cursor: 0,
      total: 282,
      newPreprints: 194,
      nextCursor: 30,
    });
    expect(out.preprints[0]?.awards).toEqual(['IOS2402645']);
    expect(out.preprints[0]).not.toHaveProperty('funder');
    expect(out.notice).toBe(
      "More rows remain past this page on bioRxiv (next cursor 30) — pass a server's nextCursor as cursor to continue it.",
    );
    const rendered = text(result);
    expect(rendered.split('\n')).toContain(
      '**bioRxiv:** page offset 0, total 282, 194 new preprints — next cursor: 30',
    );
    expect(rendered).toMatch(/^\*\*Awards:\*\* IOS2402645$/m);
  });

  // ── Local validation ────────────────────────────────────────────────────────

  it.each([
    ['021nxhr6', 'too short'],
    ['021nxhr63', 'bad checksum'],
    ['0zzzzzz99', 'bad checksum'],
    ['https://ror.org/021nxhr63', 'URL form, bad checksum'],
    ['National Science Foundation', 'a name, not an ID'],
  ])('rejects %j (%s) as invalid_funder before any request', async (funder) => {
    const result = await run({ server: 'biorxiv', funder });

    expect(result.isError).toBe(true);
    const error = structured(result).error;
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_funder', funder },
    });
    expect(error?.message).toMatch(/not a valid ROR ID/);
    expect(hint(result)).toMatch(/ror\.org/);
    const rendered = text(result);
    expect(rendered).toContain('Recovery:');
    expect(rendered).toContain('(reason invalid_funder)');
    expect(http.calls).toHaveLength(0);
  });

  it('rejects server="medrxiv" with a funder before any request', async () => {
    const result = await run({ server: 'medrxiv', funder: NSF });

    expect(result.isError).toBe(true);
    const error = structured(result).error;
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_funder', funder: NSF },
    });
    expect(error?.message).toMatch(/bioRxiv only/);
    expect(hint(result)).toMatch(/server to "biorxiv" or "both"/);
    expect(text(result)).toContain('(reason invalid_funder)');
    expect(http.calls).toHaveLength(0);
  });

  it('treats a blank funder as absent', async () => {
    answer({ biorxiv: { messages: LIVE.unfiltered }, medrxiv: { messages: LIVE.unfiltered } });
    const result = await run({ server: 'both', funder: '  ' });

    expect(result.isError).toBeFalsy();
    expect(sent()).toEqual({ biorxiv: {}, medrxiv: {} });
    expect(paths()).toEqual([
      '/details/biorxiv/2026-08-01/2026-08-31/0/json',
      '/details/medrxiv/2026-08-01/2026-08-31/0/json',
    ]);
    expect(structured(result).preprints[0]).toMatchObject({ awards: ['IOS2402645'] });
    expect(structured(result).preprints[0]).not.toHaveProperty('funders');
    expect(text(result)).not.toContain('Mitsubishi');
    // No funder note: only the rows left past the page qualify it.
    expect(structured(result).notice).toBe(
      "More rows remain past this page on bioRxiv (next cursor 1) and medRxiv (next cursor 1) — pass a server's nextCursor as cursor to continue it.",
    );
  });

  // ── server="both" ───────────────────────────────────────────────────────────

  it('queries bioRxiv alone under server="both", with no medRxiv entry and a notice saying why', async () => {
    answer({ biorxiv: { messages: LIVE.nsf } });
    const result = await run({ server: 'both', funder: NSF });

    expect(result.isError).toBeFalsy();
    expect(paths()).toEqual([NSF_PATH]);
    const out = structured(result);
    expect(out.pagination.biorxiv?.total).toBe(282);
    expect(out.pagination).not.toHaveProperty('medrxiv');
    expect(out.failed).toEqual([]);
    expect(out.notice).toMatch(/funder filter applies to bioRxiv only/);
    expect(out.notice).toMatch(/no medRxiv pagination entry/);
    const rendered = text(result);
    expect(rendered).toMatch(/funder filter applies to bioRxiv only/);
    expect(rendered).not.toContain('**medRxiv:**');
  });

  it('rejects a medRxiv-only category under server="both" + funder, naming the bioRxiv scope', async () => {
    const result = await run({ server: 'both', funder: NSF, category: 'Epidemiology' });

    expect(result.isError).toBe(true);
    const error = structured(result).error;
    expect(error?.data).toMatchObject({ reason: 'invalid_category' });
    expect(error?.message).toContain(
      'not valid for biorxiv (a funder filter queries bioRxiv only)',
    );
    expect(http.calls).toHaveLength(0);
  });

  // ── With category ───────────────────────────────────────────────────────────

  it('sends the category to the funder listing and returns the doubly filtered page', async () => {
    answer({ biorxiv: { messages: LIVE.nsfNeuro, records: 30 } });
    const result = await run({ server: 'biorxiv', funder: NSF, category: 'Neuroscience' });

    expect(result.isError).toBeFalsy();
    expect(paths()).toEqual([NSF_PATH]);
    expect(sent()).toEqual({ biorxiv: { category: 'neuroscience' } });
    expect(structured(result).pagination.biorxiv).toEqual({
      cursor: 0,
      total: 32,
      newPreprints: 20,
      nextCursor: 30,
    });
    expect(structured(result).preprints).toHaveLength(30);
  });

  it('shares a "both" call\'s bioRxiv category with the funder, without a category note', async () => {
    answer({ biorxiv: { messages: LIVE.nsfNeuro, records: 30 } });
    const result = await run({ server: 'both', funder: NSF, category: 'Neuroscience' });

    expect(result.isError).toBeFalsy();
    expect(paths()).toEqual([NSF_PATH]);
    expect(sent()).toEqual({ biorxiv: { category: 'neuroscience' } });
    const out = structured(result);
    expect(out.categoryNote).toBeUndefined();
    expect(out.notice).toMatch(/bioRxiv only/);
  });

  it('keeps the ignored-category guard: a funder page echoing category "all" raises invalid_category', async () => {
    answer({ biorxiv: { messages: LIVE.nsfIgnoredCategory, records: 30 } });
    const result = await run({ server: 'biorxiv', funder: NSF, category: 'Neuroscience' });

    expect(result.isError).toBe(true);
    expect(structured(result).error?.data).toMatchObject({
      reason: 'invalid_category',
      servers: ['biorxiv'],
    });
    expect(text(result)).not.toContain('IOS2402645');
  });

  // ── Upstream answers ────────────────────────────────────────────────────────

  // 0aaaaaa42 passes the ROR checksum and is held by no funder record.
  it('raises invalid_funder on "funder value not found", never an empty page', async () => {
    answer({ biorxiv: { messages: LIVE.notFound } });
    const result = await run({ server: 'biorxiv', funder: '0aaaaaa42' });

    expect(result.isError).toBe(true);
    expect(paths()).toEqual(['/funder/biorxiv/2026-08-01/2026-08-31/0aaaaaa42/0/json']);
    const error = structured(result).error;
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_funder', funder: '0aaaaaa42' },
    });
    expect(error?.message).toContain('no funder record for ROR ID 0aaaaaa42');
    expect(hint(result)).toMatch(/ror\.org/);
    expect(hint(result)).toMatch(/member institute/);
    const rendered = text(result);
    expect(rendered).toContain('(reason invalid_funder)');
    expect(rendered).not.toMatch(/No preprints found/);
    expect(result.structuredContent).not.toHaveProperty('preprints');
  });

  it('raises invalid_funder on "funder value not found" under server="both" too', async () => {
    answer({ biorxiv: { messages: LIVE.notFound } });
    const result = await run({ server: 'both', funder: '0aaaaaa42', category: 'Neuroscience' });

    expect(result.isError).toBe(true);
    expect(structured(result).error?.data).toMatchObject({ reason: 'invalid_funder' });
    expect(paths()).toEqual(['/funder/biorxiv/2026-08-01/2026-08-31/0aaaaaa42/0/json']);
    expect(sent()).toEqual({ biorxiv: { category: 'neuroscience' } });
  });

  it('names the funder among the applied filters when a known funder has no posts', async () => {
    answer({ biorxiv: { messages: LIVE.noPosts } });
    const result = await run({ server: 'biorxiv', funder: NSF, category: 'Paleontology' });

    expect(result.isError).toBeFalsy();
    const out = structured(result);
    expect(out.preprints).toEqual([]);
    expect(out.notice).toBe(
      'No preprints found for dates 2026-08-01–2026-08-31, category "Paleontology", funder 021nxhr62, server "biorxiv". Try widening the date range or removing the category or funder filter.',
    );
    expect(text(result)).toContain('funder 021nxhr62');
  });

  it('composes the bioRxiv-only notice with the zero-result notice under server="both"', async () => {
    answer({ biorxiv: { messages: LIVE.noPosts } });
    const result = await run({ server: 'both', funder: NSF });

    const notice = structured(result).notice ?? '';
    expect(notice).toMatch(/^The funder filter applies to bioRxiv only/);
    expect(notice).toMatch(/No preprints found for .*funder 021nxhr62, server "biorxiv"\./);
    expect(notice).toMatch(/removing the funder filter\.$/);
  });

  it('marks a cursor past the funder page as exhausted, not as a missing funder', async () => {
    answer({ biorxiv: { messages: LIVE.noPosts } });
    const result = await run({ server: 'biorxiv', funder: NSF, cursor: 300 });

    expect(result.isError).toBeFalsy();
    expect(paths()).toEqual(['/funder/biorxiv/2026-08-01/2026-08-31/021nxhr62/300/json']);
    const out = structured(result);
    // Upstream sends neither total nor count past the last page, so no count is shown.
    expect(out.pagination.biorxiv).toEqual({ cursor: 300, total: 0, exhausted: true });
    expect(out.notice).toMatch(/Cursor 300 is past the last available page/);
  });
});

/**
 * The NIH (01cwqze88) bioRxiv listing for 2026-10-01..07 as /funder serves it
 * (2026-11-29): 73 revisions, 50 of them first versions, 71 with an award.
 * Rows are synthetic; their count, versions, and awards match the live ones.
 */
const NIH = '01cwqze88';
const NIH_ECHO = 'National Institutes of Health : https://ror.org/01cwqze88';
const nihRow = (i: number) => ({
  doi: `10.64898/2026.10.01.${String(700_000 + i)}`,
  title: `NIH-linked preprint ${i + 1}`,
  date: '2026-10-01',
  version: i < 50 ? '1' : '2',
  category: i < 12 ? 'neuroscience' : 'microbiology',
  server: 'bioRxiv',
  published: 'NA',
  funder: [
    {
      name: 'National Institutes of Health',
      id: 'https://ror.org/01cwqze88',
      'id-type': 'ROR',
      award: i < 71 ? `R01GM${String(100_000 + i)}` : 'NA',
    },
  ],
});
const NIH_ROWS = Array.from({ length: 73 }, (_, i) => nihRow(i));

/**
 * Serve `rows` as /funder does: 30 rows from any row offset, the interval's
 * counts on every page, the cursor echoed as a number at 0 and a string after
 * it, and "no posts found" past the last row.
 */
function serveFunder(rows: typeof NIH_ROWS, category: string): void {
  http.route({
    match: (request) => new URL(request.url).pathname.startsWith('/funder/biorxiv/'),
    respond: (request) => {
      const cursor = Number(new URL(request.url).pathname.split('/')[6]);
      const page = rows.slice(cursor, cursor + 30);
      if (page.length === 0) {
        return Response.json({ messages: [{ status: 'no posts found' }], collection: [] });
      }
      return Response.json({
        messages: [
          {
            status: 'ok',
            category,
            interval: '2026-10-01:2026-10-07',
            funder: NIH_ECHO,
            cursor: cursor === 0 ? 0 : String(cursor),
            count: page.length,
            count_new_papers: String(rows.filter((r) => r.version === '1').length),
            total: String(rows.length),
          },
        ],
        collection: page,
      });
    },
  });
}

describe('biorxiv_list_recent — paging a funder listing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    http.reset();
    http.install();
    initBiorxivApiService({} as AppConfig, {} as StorageService);
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  const week = { server: 'biorxiv', start_date: '2026-10-01', end_date: '2026-10-07', funder: NIH };

  it('attributes awards to named funders from the continued page on both surfaces', async () => {
    const rows = [
      nihRow(0),
      {
        ...nihRow(1),
        funder: [
          {
            name: 'National Institutes of Health',
            id: 'https://ror.org/01cwqze88',
            'id-type': 'ROR',
            award: 'R01GM100001',
          },
          {
            name: 'Alfred P. Sloan Foundation',
            id: 'https://ror.org/052csg198',
            'id-type': 'ROR',
            award: 'NA',
          },
          {
            name: 'Science Foundation',
            id: 'https://ror.org/0',
            'id-type': 'ROR',
            award: 'R01GM100001',
          },
          {
            name: 'Advanced Research Projects Agency for Health',
            id: '',
            'id-type': 'ROR',
            award: '',
          },
          { name: 'Other Fund*', id: 'https://ror.org/01cwqze89', 'id-type': 'ROR', award: 'N/A' },
          { name: '', id: 'https://ror.org/01cwqze88', 'id-type': 'ROR', award: 'R01GM100002' },
        ],
      },
      { ...nihRow(2), funder: [{ name: '', id: '', 'id-type': 'ROR', award: '' }] },
    ];
    serveFunder(rows, 'all');
    const firstPage = await run({ ...week, limit: 1 });
    expect(structured(firstPage).pagination.biorxiv).toMatchObject({ nextCursor: 1 });
    const result = await run({ ...week, cursor: 1, limit: 2 });
    expect(paths()[1]).toMatch(/\/1\/json$/);
    expect(structured(result).preprints[0]?.awards).toEqual(['R01GM100001', 'R01GM100002']);
    expect(structured(result).preprints[0]?.funders).toEqual([
      { name: 'National Institutes of Health', rorId: '01cwqze88', award: 'R01GM100001' },
      { name: 'Alfred P. Sloan Foundation', rorId: '052csg198' },
      { name: 'Science Foundation', award: 'R01GM100001' },
      { name: 'Advanced Research Projects Agency for Health' },
      { name: 'Other Fund*' },
    ]);
    expect(structured(result).preprints[1]).not.toHaveProperty('funders');
    const rendered = text(result);
    expect(rendered).toContain(
      'National Institutes of Health ([01cwqze88](https://ror.org/01cwqze88)) — R01GM100001',
    );
    expect(rendered).toContain(
      'Alfred P. Sloan Foundation ([052csg198](https://ror.org/052csg198))',
    );
    expect(rendered).toContain('Science Foundation — R01GM100001');
    expect(rendered).toContain('Advanced Research Projects Agency for Health');
    expect(rendered).toContain('Other Fund\\*');
    expect(rendered).not.toContain('01cwqze89');
  });

  it('walks every NIH revision of the week at cursors 0, 30, and 60, with awards and the new-preprint count on each page', async () => {
    serveFunder(NIH_ROWS, 'all');
    const seen: { doi: string; version?: string; awards?: string[] }[] = [];
    const lines: string[] = [];
    let cursor: number | undefined = 0;
    while (cursor !== undefined) {
      const result = await run({ ...week, cursor });
      expect(result.isError).toBeFalsy();
      const out = structured(result) as ReturnType<typeof structured> & {
        preprints: { doi: string; version?: string; awards?: string[] }[];
        pagination: { biorxiv?: { nextCursor?: number } };
      };
      expect(out.pagination.biorxiv).toMatchObject({ cursor, total: 73, newPreprints: 50 });
      seen.push(...out.preprints);
      lines.push(...text(result).split('\n'));
      cursor = out.pagination.biorxiv?.nextCursor;
    }

    expect(paths()).toEqual([
      '/funder/biorxiv/2026-10-01/2026-10-07/01cwqze88/0/json',
      '/funder/biorxiv/2026-10-01/2026-10-07/01cwqze88/30/json',
      '/funder/biorxiv/2026-10-01/2026-10-07/01cwqze88/60/json',
    ]);
    expect(new Set(seen.map((p) => `${p.doi}v${p.version}`)).size).toBe(73);
    expect(seen.filter((p) => p.version === '1')).toHaveLength(50);
    expect(seen.filter((p) => p.awards)).toHaveLength(71);
    expect(seen[0]?.awards).toEqual(['R01GM100000']);
    expect(seen[72]).not.toHaveProperty('awards');
    expect(lines).toContain(
      '**bioRxiv:** page offset 0, total 73, 50 new preprints — next cursor: 30',
    );
    expect(lines).toContain('**bioRxiv:** page offset 60, total 73, 50 new preprints (last page)');
    expect(lines).toContain('**Awards:** R01GM100070');
  });

  it('sends the category to the funder listing and returns its 12 rows', async () => {
    serveFunder(
      NIH_ROWS.filter((r) => r.category === 'neuroscience'),
      'neuroscience',
    );
    const result = await run({ ...week, category: 'Neuroscience' });

    expect(result.isError).toBeFalsy();
    expect(paths()).toEqual(['/funder/biorxiv/2026-10-01/2026-10-07/01cwqze88/0/json']);
    expect(sent()).toEqual({ biorxiv: { category: 'neuroscience' } });
    const out = structured(result);
    expect(out.preprints).toHaveLength(12);
    expect(out.pagination.biorxiv).toEqual({ cursor: 0, total: 12, newPreprints: 12 });
  });

  it('limit 5 serves the first 5 rows, continues at 5, and keeps the week’s counts', async () => {
    serveFunder(NIH_ROWS, 'all');
    const result = await run({ ...week, limit: 5 });

    expect(result.isError).toBeFalsy();
    expect(paths()).toEqual(['/funder/biorxiv/2026-10-01/2026-10-07/01cwqze88/0/json']);
    const out = structured(result) as ReturnType<typeof structured> & {
      truncated?: boolean;
      shown?: number;
      cap?: number;
    };
    expect(out.preprints.map((p) => p.doi)).toEqual(NIH_ROWS.slice(0, 5).map((r) => r.doi));
    expect(out.pagination.biorxiv).toEqual({
      cursor: 0,
      total: 73,
      newPreprints: 50,
      nextCursor: 5,
    });
    expect(out).toMatchObject({ truncated: true, shown: 5, cap: 5 });
    expect(text(result).split('\n')).toContain(
      '**bioRxiv:** page offset 0, total 73, 50 new preprints — next cursor: 5',
    );
  });

  it('walks the week at limit 7 from cursor 0, reaching every row once and ending without a nextCursor', async () => {
    serveFunder(NIH_ROWS, 'all');
    const seen: string[] = [];
    const pages: { cursor: number; rows: number; nextCursor?: number; truncated?: boolean }[] = [];
    let cursor: number | undefined = 0;
    while (cursor !== undefined) {
      const out = structured(await run({ ...week, cursor, limit: 7 })) as ReturnType<
        typeof structured
      > & {
        pagination: { biorxiv?: { nextCursor?: number } };
        truncated?: boolean;
      };
      seen.push(...out.preprints.map((p) => p.doi));
      const nextCursor = out.pagination.biorxiv?.nextCursor;
      pages.push({
        cursor,
        rows: out.preprints.length,
        ...(nextCursor !== undefined && { nextCursor }),
        ...(out.truncated && { truncated: true }),
      });
      cursor = nextCursor;
    }

    expect(seen).toEqual(NIH_ROWS.map((r) => r.doi));
    expect(pages).toHaveLength(11);
    expect(pages.slice(0, 10).every((p) => p.rows === 7 && p.truncated)).toBe(true);
    expect(pages.at(-1)).toEqual({ cursor: 70, rows: 3 });
    // One request a page, each from the row the last one ended at.
    expect(paths().map((p) => Number(p.split('/')[6]))).toEqual([
      0, 7, 14, 21, 28, 35, 42, 49, 56, 63, 70,
    ]);
  });

  it('serves a limit above 30 as a whole 30-row page, saying so', async () => {
    serveFunder(NIH_ROWS, 'all');
    const result = await run({ ...week, limit: 100 });
    const out = structured(result);
    expect(out.preprints).toHaveLength(30);
    expect(out.pagination.biorxiv).toMatchObject({ cursor: 0, nextCursor: 30 });
    const clamp =
      'A limit of 100 is above the 30-row page api.biorxiv.org serves, so this page holds up to 30 rows per server.';
    expect(out.notice).toContain(clamp);
    expect(text(result)).toContain(clamp);
  });

  it('still marks a cursor at or past the last row exhausted at any limit', async () => {
    serveFunder(NIH_ROWS, 'all');
    const out = structured(await run({ ...week, cursor: 73, limit: 5 }));
    expect(out.preprints).toEqual([]);
    expect(out.pagination.biorxiv).toEqual({ cursor: 73, total: 0, exhausted: true });
  });

  it('still raises invalid_category when the funder listing echoes the category as "all"', async () => {
    serveFunder(NIH_ROWS, 'all');
    const result = await run({ ...week, category: 'Neuroscience' });

    expect(result.isError).toBe(true);
    expect(structured(result).error?.data).toMatchObject({
      reason: 'invalid_category',
      servers: ['biorxiv'],
    });
    expect(sent()).toEqual({ biorxiv: { category: 'neuroscience' } });
  });
});
