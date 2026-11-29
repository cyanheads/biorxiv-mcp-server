/**
 * @fileoverview biorxiv_search_preprints abstracts on EuropePMC-fallback
 * records, end to end. The ranked search uses EuropePMC's `lite` result type,
 * which never carries `abstractText`, so a record that falls back to EuropePMC
 * metadata gets its abstract from one DOI-keyed `resultType=core` query. The
 * real `EuropePmcService` and `BiorxivApiService`, `fetchWithTimeout`,
 * `withRetry`, the tool handler, `format()`, enrichment, and output validation
 * all run; only `globalThis.fetch` is faked, with lite fixtures shaped like the
 * live responses (no `abstractText`).
 * @module tests/tools/biorxiv-search-preprints.fallback-abstract.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { biorxivSearchPreprintsTool } from '@/mcp-server/tools/definitions/biorxiv-search-preprints.tool.js';
import { initBiorxivApiService } from '@/services/biorxiv/biorxiv-service.js';
import { initEuropePmcService } from '@/services/europe-pmc/europe-pmc-service.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    apiBaseUrl: 'https://api.biorxiv.org',
    europePmcBaseUrl: 'https://www.ebi.ac.uk/europepmc/webservices/rest',
    clampLimits: true,
  }),
}));

/** Held by api.biorxiv.org — enriched. */
const ENRICHED = '10.1101/2026.09.01.700001';
/** Not held by api.biorxiv.org — falls back with enrichment_error "not_found". */
const NOT_HELD = '10.1101/2026.09.01.700002';
/** api.biorxiv.org answers HTTP 500 — falls back with enrichment_error "service_error". */
const BROKEN = '10.1101/2026.09.01.700003';

const ENRICHED_ABSTRACT = 'Abstract from api.biorxiv.org.';

/** Core `abstractText` as EuropePMC sends it: structured-abstract headings as `<h4>`. */
const RAW_NOT_HELD_ABSTRACT =
  '<h4>Background</h4>  Filaments form. <h4>Results</h4>  A ∼10 nm pitch.';
const NOT_HELD_ABSTRACT = 'Background: Filaments form. Results: A ∼10 nm pitch.';
/** Markdown metacharacters that must reach content[] escaped and structuredContent raw. */
const BROKEN_ABSTRACT = 'Adenine base editors convert A*T to G*C (p<0.05).';
const BROKEN_ABSTRACT_ESCAPED = 'Adenine base editors convert A\\*T to G\\*C (p<0.05).';

const CORE_ABSTRACTS: Record<string, string> = {
  [NOT_HELD]: RAW_NOT_HELD_ABSTRACT,
  [BROKEN]: BROKEN_ABSTRACT,
};

function liteRecord(doi: string, title: string) {
  // The live lite shape: no abstractText, whatever `fields` asks for.
  return {
    id: `PPR${doi.slice(-6)}`,
    source: 'PPR',
    doi,
    title,
    authorString: 'Doe J, Roe R',
    firstPublicationDate: '2026-09-01',
    pubType: 'preprint',
  };
}

function liteBody(dois: string[]) {
  return {
    version: '6.9',
    hitCount: dois.length,
    resultList: { result: dois.map((doi, i) => liteRecord(doi, `Preprint ${i + 1}`)) },
  };
}

/** A request's search parameters: its form body when it carries one, else its URL query. */
async function paramsOf(request: Request): Promise<URLSearchParams> {
  const body = await request.clone().text();
  return body ? new URLSearchParams(body) : new URL(request.url).searchParams;
}

/** The DOIs a `DOI:"…" OR DOI:"…"` core query asks for. */
function requestedDois(params: URLSearchParams): string[] {
  return [...(params.get('query') ?? '').matchAll(/DOI:"([^"]+)"/g)].map((m) => m[1] ?? '');
}

/** The core abstract lookup, as opposed to the ranked lite search. */
function isCore(request: Request): boolean {
  const url = new URL(request.url);
  return url.pathname.endsWith('/searchPOST') || url.searchParams.get('resultType') === 'core';
}

/**
 * EuropePMC's nginx answers a request line past its buffer with HTTP 414 — a
 * GET keyed by 400 DOIs draws it. The fake refuses a URL past 8 KB, nginx's
 * default buffer.
 */
function uriTooLong(request: Request): Response | undefined {
  if (request.url.length <= 8_192) return;
  return new Response('<html><head><title>414 Request-URI Too Large</title></head></html>', {
    status: 414,
  });
}

const http = createFetchMock();

function routeBiorxiv(): void {
  http.route({
    match: (request) => new URL(request.url).hostname === 'api.biorxiv.org',
    respond: (request) => {
      const path = new URL(request.url).pathname;
      if (path.includes(BROKEN)) return new Response('upstream error', { status: 500 });
      const collection = path.includes(ENRICHED)
        ? [
            {
              doi: ENRICHED,
              title: 'Enriched preprint',
              authors: 'Doe, J.',
              date: '2026-09-01',
              version: '1',
              category: 'cell biology',
              server: 'bioRxiv',
              published: 'NA',
              abstract: ENRICHED_ABSTRACT,
              funder: [{ name: 'X', id: 'https://ror.org/016jc2h42', award: 'R01GM000001' }],
            },
          ]
        : [];
      return Response.json({ messages: [{ status: 'ok' }], collection });
    },
  });
}

/** A core answer holding `abstractOf(doi)` for each DOI requested that has one. */
function coreAnswer(abstractOf: (doi: string) => string | undefined) {
  return async (request: Request): Promise<Response> => {
    const result = requestedDois(await paramsOf(request)).flatMap((doi) => {
      const abstractText = abstractOf(doi);
      return abstractText ? [{ ...liteRecord(doi, 'core'), abstractText }] : [];
    });
    return Response.json({ version: '6.9', hitCount: result.length, resultList: { result } });
  };
}

/** Lite search answers `liteDois`; the core lookup answers with `core`. */
function routeEuropePmc(
  liteDois: string[],
  core: (request: Request) => Response | Promise<Response> = coreAnswer(
    (doi) => CORE_ABSTRACTS[doi],
  ),
): void {
  http.route({
    match: (request) => new URL(request.url).hostname === 'www.ebi.ac.uk' && isCore(request),
    respond: (request) => uriTooLong(request) ?? core(request),
  });
  http.route({
    match: (request) => new URL(request.url).hostname === 'www.ebi.ac.uk',
    respond: (request) => uriTooLong(request) ?? Response.json(liteBody(liteDois)),
  });
}

async function run(input: Record<string, unknown>) {
  const pending = runToolContract(biorxivSearchPreprintsTool, input as never, {
    context: { errors: biorxivSearchPreprintsTool.errors },
  });
  await vi.runAllTimersAsync();
  const result = await pending;
  const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  const structured = result.structuredContent as {
    preprints: Record<string, unknown>[];
    partial_results: boolean;
    notice?: string;
  };
  const byDoi = (doi: string) => structured.preprints.find((p) => p.doi === doi) ?? {};
  return { result, text, structured, byDoi };
}

/** The search parameters of every core lookup sent, in order. */
function coreCalls(): Promise<URLSearchParams[]> {
  return Promise.all(http.calls.filter((c) => isCore(c.request)).map((c) => paramsOf(c.request)));
}

describe('biorxiv_search_preprints — abstracts on EuropePMC-fallback records', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    http.reset();
    http.install();
    routeBiorxiv();
    initBiorxivApiService({} as AppConfig, {} as StorageService);
    initEuropePmcService({} as AppConfig, {} as StorageService);
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  it('attaches normalized abstracts to fallback records from one core query keyed by their DOIs', async () => {
    routeEuropePmc([ENRICHED, NOT_HELD, BROKEN]);
    const { result, text, structured, byDoi } = await run({
      query: 'filaments',
      server: 'biorxiv',
    });

    expect(result.isError).toBeFalsy();
    expect(byDoi(ENRICHED)).toMatchObject({ enriched: true, abstract: ENRICHED_ABSTRACT });
    expect(byDoi(NOT_HELD)).toMatchObject({
      enriched: false,
      enrichment_error: 'not_found',
      abstract: NOT_HELD_ABSTRACT,
    });
    expect(byDoi(BROKEN)).toMatchObject({
      enriched: false,
      enrichment_error: 'service_error',
      abstract: BROKEN_ABSTRACT,
    });
    expect(structured.notice).toBeUndefined();

    expect(text).toContain(`**Abstract:** ${ENRICHED_ABSTRACT}`);
    expect(text).toContain(`**Abstract:** ${NOT_HELD_ABSTRACT}`);
    expect(text).toContain(`**Abstract:** ${BROKEN_ABSTRACT_ESCAPED}`);

    // One core request, bounded to the two fallback DOIs — never the enriched one.
    const core = await coreCalls();
    expect(core).toHaveLength(1);
    const [params] = core as [URLSearchParams];
    expect(requestedDois(params).sort()).toEqual([NOT_HELD, BROKEN]);
    expect(params.get('pageSize')).toBe('2');
    expect(params.get('query')).toContain('SRC:PPR');
    expect(params.get('resultType')).toBe('core');
    // The ranked search itself stays lite.
    const lite = http.calls.filter(
      (c) => new URL(c.request.url).hostname === 'www.ebi.ac.uk' && !isCore(c.request),
    );
    expect(lite).toHaveLength(1);
    expect(new URL(lite[0]?.request.url ?? '').searchParams.get('resulttype')).toBe('lite');
  });

  it('makes no core request when every record is enriched', async () => {
    routeEuropePmc([ENRICHED]);
    const { byDoi } = await run({ query: 'filaments', server: 'biorxiv' });
    expect(byDoi(ENRICHED)).toMatchObject({ enriched: true, abstract: ENRICHED_ABSTRACT });
    expect(await coreCalls()).toHaveLength(0);
  });

  it('makes no core request when include_abstract is false, and drops every abstract', async () => {
    routeEuropePmc([ENRICHED, NOT_HELD]);
    const { result, text, structured, byDoi } = await run({
      query: 'filaments',
      server: 'biorxiv',
      include_abstract: false,
    });

    expect(result.isError).toBeFalsy();
    expect(await coreCalls()).toHaveLength(0);
    for (const p of structured.preprints) expect(p).not.toHaveProperty('abstract');
    expect(text).not.toContain('**Abstract:**');
    // Every other field stays, on both surfaces.
    expect(byDoi(ENRICHED)).toMatchObject({
      enriched: true,
      title: 'Enriched preprint',
      awards: ['R01GM000001'],
      category: 'cell biology',
    });
    expect(byDoi(NOT_HELD)).toMatchObject({
      enriched: false,
      enrichment_error: 'not_found',
      title: 'Preprint 2',
      authors: 'Doe J, Roe R',
      date: '2026-09-01',
    });
    expect(text).toContain('**Awards:** R01GM000001');
    expect(text).toContain('**Authors:** Doe J, Roe R');
    expect(text).toContain('enrichment_error: not_found');
    expect(structured.notice).toBeUndefined();
  });

  it('leaves a fallback record without an abstract, and says nothing, when EuropePMC holds none', async () => {
    const unknown = '10.1101/2026.09.01.700004';
    routeEuropePmc([NOT_HELD, unknown]);
    const { structured, byDoi } = await run({ query: 'filaments', server: 'biorxiv' });

    expect(byDoi(NOT_HELD)).toMatchObject({ abstract: NOT_HELD_ABSTRACT });
    expect(byDoi(unknown)).toMatchObject({ enriched: false });
    expect(byDoi(unknown)).not.toHaveProperty('abstract');
    expect(structured.notice).toBeUndefined();
    expect(await coreCalls()).toHaveLength(1);
  });

  it('returns fallback records without abstracts and a notice on both surfaces when the core request fails', async () => {
    routeEuropePmc([ENRICHED, NOT_HELD, BROKEN], () => new Response('down', { status: 503 }));
    const { result, text, structured, byDoi } = await run({
      query: 'filaments',
      server: 'biorxiv',
    });

    expect(result.isError).toBeFalsy();
    expect(byDoi(ENRICHED)).toMatchObject({ enriched: true, abstract: ENRICHED_ABSTRACT });
    expect(byDoi(NOT_HELD)).toMatchObject({ enriched: false, title: 'Preprint 2' });
    expect(byDoi(NOT_HELD)).not.toHaveProperty('abstract');
    expect(byDoi(BROKEN)).not.toHaveProperty('abstract');
    expect(structured.partial_results).toBe(true);

    expect(structured.notice).toContain('2 results shown with EuropePMC metadata only');
    expect(structured.notice).toContain('retry the search');
    expect(text).toContain('2 results shown with EuropePMC metadata only');
    expect(text).toContain(`**Abstract:** ${ENRICHED_ABSTRACT}`);
    expect(text.match(/\*\*Abstract:\*\*/g)).toHaveLength(1);
    // Retried like every other EuropePMC call before giving up.
    expect((await coreCalls()).length).toBeGreaterThan(1);
  });

  it('names the wait in the notice when EuropePMC rate-limits the core request', async () => {
    routeEuropePmc(
      [NOT_HELD],
      () => new Response('slow down', { status: 429, headers: { 'Retry-After': '600' } }),
    );
    const { result, text, structured, byDoi } = await run({
      query: 'filaments',
      server: 'biorxiv',
    });

    expect(result.isError).toBeFalsy();
    expect(byDoi(NOT_HELD)).not.toHaveProperty('abstract');
    expect(structured.notice).toContain('rate-limiting');
    expect(structured.notice).toContain('600 seconds');
    expect(text).toContain('600 seconds');
    expect(text).not.toContain('slow down');
  });
});

describe('biorxiv_search_preprints — pages past the 100-result enrichment bound', () => {
  /** `n` ranked DOIs, every one held by api.biorxiv.org. */
  const ranked = (n: number) =>
    Array.from({ length: n }, (_, i) => `10.1101/2026.09.02.${800000 + i}`);
  const coreAbstract = (doi: string) => `Core abstract for ${doi}.`;

  /** The DOI each `/details` request sent, in order. */
  const detailsRequests = () =>
    http.calls
      .map((c) => new URL(c.request.url))
      .filter((url) => url.hostname === 'api.biorxiv.org')
      .map(
        (url) => /\/details\/biorxiv\/(.+)\/0\/json$/.exec(decodeURIComponent(url.pathname))?.[1],
      );

  beforeEach(() => {
    vi.useFakeTimers();
    http.reset();
    http.install();
    http.route({
      match: (request) => new URL(request.url).hostname === 'api.biorxiv.org',
      respond: (request) => {
        const doi = /\/details\/biorxiv\/(.+)\/0\/json$/.exec(
          decodeURIComponent(new URL(request.url).pathname),
        )?.[1] as string;
        return Response.json({
          messages: [{ status: 'ok' }],
          collection: [
            {
              doi,
              title: `Enriched ${doi}`,
              authors: 'Doe, J.',
              date: '2026-09-02',
              version: '1',
              category: 'ecology',
              server: 'bioRxiv',
              published: 'NA',
              abstract: `bioRxiv abstract for ${doi}.`,
            },
          ],
        });
      },
    });
    initBiorxivApiService({} as AppConfig, {} as StorageService);
    initEuropePmcService({} as AppConfig, {} as StorageService);
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  it('limit 101 enriches the first 100 and gives the 101st its EuropePMC abstract, on both surfaces', async () => {
    const dois = ranked(101);
    routeEuropePmc(dois, coreAnswer(coreAbstract));
    const { result, text, structured } = await run({
      query: 'phenology',
      server: 'biorxiv',
      limit: 101,
    });

    expect(result.isError).toBeFalsy();
    expect(detailsRequests()).toEqual(dois.slice(0, 100));
    expect(structured.preprints).toHaveLength(101);
    expect(structured.preprints.slice(0, 100).filter((p) => !p.enriched)).toEqual([]);
    const [last] = dois.slice(100) as [string];
    expect(structured.preprints[100]).toEqual({
      doi: last,
      title: 'Preprint 101',
      authors: 'Doe J, Roe R',
      date: '2026-09-01',
      abstract: coreAbstract(last),
      enriched: false,
      enrichment_error: 'not_attempted',
    });
    expect((await coreCalls()).map(requestedDois)).toEqual([[last]]);
    expect(structured.notice).toContain('Result 101 was not enriched');
    expect(text).toContain(`**Abstract:** ${coreAbstract(last)}`);
    expect(text).toContain('enrichment_error: not_attempted');
  });

  it('limit 1000 serves 400 with 100 /details lookups and one core lookup covering the other 300', async () => {
    const dois = ranked(400);
    routeEuropePmc(dois, coreAnswer(coreAbstract));
    const { result, text, structured } = await run({
      query: 'phenology',
      server: 'biorxiv',
      limit: 1000,
    });

    expect(result.isError).toBeFalsy();
    const lite = http.calls.filter(
      (c) => new URL(c.request.url).hostname === 'www.ebi.ac.uk' && !isCore(c.request),
    );
    expect(lite.map((c) => new URL(c.request.url).searchParams.get('pageSize'))).toEqual(['400']);
    expect(detailsRequests()).toEqual(dois.slice(0, 100));
    const core = await coreCalls();
    expect(core.map(requestedDois)).toEqual([dois.slice(100)]);
    expect(core[0]?.get('pageSize')).toBe('300');
    expect(structured.preprints.map((p) => p.doi)).toEqual(dois);
    // Every fallback record carries its abstract, on both surfaces.
    for (const doi of dois.slice(100)) {
      expect(structured.preprints.find((p) => p.doi === doi)).toMatchObject({
        enriched: false,
        enrichment_error: 'not_attempted',
        abstract: coreAbstract(doi),
      });
      expect(text).toContain(`**Abstract:** ${coreAbstract(doi)}`);
    }
    expect(structured).toMatchObject({ truncated: true, shown: 400, cap: 400 });
    expect(structured.notice).toContain('Results 101–400 were not enriched');
    expect(structured.notice).not.toContain('Abstracts could not be retrieved');
  });
});

describe('biorxiv_search_preprints — one stalled enrichment lookup', () => {
  /** `n` ranked DOIs; api.biorxiv.org holds every one but `STALLED`, whose lookup never answers. */
  const ranked = (n: number) =>
    Array.from({ length: n }, (_, i) => `10.1101/2026.09.03.${900000 + i}`);
  /** Rank 5: inside the first 100, the ones a call enriches. */
  const STALLED = '10.1101/2026.09.03.900005';
  const coreAbstract = (doi: string) => `Core abstract for ${doi}.`;
  const biorxivAbstract = (doi: string) => `bioRxiv abstract for ${doi}.`;
  const NOTICE_ONE =
    'Abstracts could not be retrieved for the 1 result shown with EuropePMC metadata only — the EuropePMC abstract lookup failed, so retry the search to include them.';

  /** The rendered block of one record: from its heading to the next. */
  const blockOf = (text: string, doi: string) =>
    text.split('\n### ').find((block) => block.includes(`**DOI:** ${doi}\n`)) ?? '';

  beforeEach(() => {
    vi.useFakeTimers();
    http.reset();
    http.install();
    http.route({
      match: (request) => new URL(request.url).hostname === 'api.biorxiv.org',
      respond: (request) => {
        const doi = /\/details\/biorxiv\/(.+)\/0\/json$/.exec(
          decodeURIComponent(new URL(request.url).pathname),
        )?.[1] as string;
        // An origin that accepts the connection and never answers: only the
        // attempt's own timeout, or the call deadline, ends the request.
        if (doi === STALLED) {
          return new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason), {
              once: true,
            });
          });
        }
        return Response.json({
          messages: [{ status: 'ok' }],
          collection: [
            {
              doi,
              title: `Enriched ${doi}`,
              authors: 'Doe, J.',
              date: '2026-09-03',
              version: '1',
              category: 'ecology',
              server: 'bioRxiv',
              published: 'NA',
              abstract: biorxivAbstract(doi),
            },
          ],
        });
      },
    });
    initBiorxivApiService({} as AppConfig, {} as StorageService);
    initEuropePmcService({} as AppConfig, {} as StorageService);
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  it('on a page of 100 or fewer, costs only the stalled record its abstract', async () => {
    const dois = ranked(10);
    routeEuropePmc(dois, coreAnswer(coreAbstract));
    const { result, text, structured, byDoi } = await run({
      query: 'phenology',
      server: 'biorxiv',
    });

    expect(result.isError).toBeFalsy();
    expect(structured.preprints).toHaveLength(10);
    expect(byDoi(STALLED).enriched).toBe(false);
    expect(byDoi(STALLED).enrichment_error).toBe('service_error');
    expect(byDoi(STALLED)).not.toHaveProperty('abstract');
    const withAbstract = structured.preprints.filter((p) => p.abstract !== undefined);
    expect(withAbstract.map((p) => p.doi)).toEqual(dois.filter((doi) => doi !== STALLED));
    expect(structured.notice).toBe(NOTICE_ONE);
    // The stall spent the call's budget, so the abstract lookup was never sent.
    expect(await coreCalls()).toHaveLength(0);
    expect(text.match(/\*\*Abstract:\*\*/g)).toHaveLength(9);
    expect(blockOf(text, STALLED)).not.toContain('**Abstract:**');
    expect(text).toContain(NOTICE_ONE);
  });

  it('on a 400-result page, costs only the stalled record its abstract: every result past 100 keeps its own', async () => {
    const dois = ranked(400);
    routeEuropePmc(dois, coreAnswer(coreAbstract));
    const { result, text, structured, byDoi } = await run({
      query: 'phenology',
      server: 'biorxiv',
      limit: 400,
    });

    expect(result.isError).toBeFalsy();
    expect(structured.preprints).toHaveLength(400);
    expect(byDoi(STALLED).enrichment_error).toBe('service_error');
    expect(byDoi(STALLED)).not.toHaveProperty('abstract');
    // The stalled record is the only one without an abstract, on both surfaces.
    const without = structured.preprints.filter((p) => p.abstract === undefined);
    expect(without.map((p) => p.doi)).toEqual([STALLED]);
    expect(text.match(/\*\*Abstract:\*\*/g)).toHaveLength(399);
    expect(blockOf(text, STALLED)).not.toContain('**Abstract:**');
    for (const doi of dois.slice(100)) {
      expect(byDoi(doi).enrichment_error).toBe('not_attempted');
      expect(byDoi(doi).abstract).toBe(coreAbstract(doi));
      expect(blockOf(text, doi)).toContain(`**Abstract:** ${coreAbstract(doi)}`);
    }
    expect(byDoi(dois[0] as string).abstract).toBe(biorxivAbstract(dois[0] as string));
    // One abstract lookup, keyed by the 300 results never enriched; the stalled
    // record's own lookup found no budget left and was never sent.
    expect((await coreCalls()).map(requestedDois)).toEqual([dois.slice(100)]);
    expect(structured.notice).toContain(NOTICE_ONE);
    expect(structured.notice).not.toContain('301');
    expect(text).toContain(NOTICE_ONE);
  });

  it('when the lookup for the results past 100 fails and every enrichment succeeds, costs those 300 their abstracts and says so', async () => {
    const dois = ranked(400).map((doi) => (doi === STALLED ? `${doi}1` : doi));
    routeEuropePmc(dois, () => new Response('down', { status: 503 }));
    const { result, text, structured, byDoi } = await run({
      query: 'phenology',
      server: 'biorxiv',
      limit: 400,
    });

    expect(result.isError).toBeFalsy();
    expect(structured.preprints.filter((p) => p.enriched).map((p) => p.doi)).toEqual(
      dois.slice(0, 100),
    );
    for (const doi of dois.slice(0, 100)) expect(byDoi(doi).abstract).toBe(biorxivAbstract(doi));
    for (const doi of dois.slice(100)) expect(byDoi(doi)).not.toHaveProperty('abstract');
    expect(text.match(/\*\*Abstract:\*\*/g)).toHaveLength(100);
    const notice =
      'Abstracts could not be retrieved for the 300 results shown with EuropePMC metadata only — the EuropePMC abstract lookup failed, so retry the search to include them.';
    expect(structured.notice).toContain(notice);
    expect(text).toContain(notice);
    // Every attempt asked for the same 300 DOIs; nothing else was looked up.
    const core = await coreCalls();
    expect(core.length).toBeGreaterThan(1);
    for (const params of core) expect(requestedDois(params)).toEqual(dois.slice(100));
  });
});
