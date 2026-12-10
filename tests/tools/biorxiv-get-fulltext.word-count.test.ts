/**
 * @fileoverview biorxiv_get_fulltext `wordCount` against the Markdown the tool
 * pages over. The real `BiorxivFullTextService`, `fetchWithTimeout`,
 * `withRetry`, and `htmlExtractor` (defuddle + linkedom) run; only
 * `globalThis.fetch` for the article host is faked, serving Highwire-shaped
 * article pages, and version resolution on api.biorxiv.org is stubbed. The
 * extractor's own word count is measured on its intermediate HTML, not on the
 * Markdown the tool serves, so `wordCount` must be derived from the served text.
 * @module tests/tools/biorxiv-get-fulltext.word-count.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  createFetchMock,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { htmlExtractor } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { biorxivGetFulltextTool } from '@/mcp-server/tools/definitions/biorxiv-get-fulltext.tool.js';
import {
  getBiorxivFullTextService,
  initBiorxivFullTextService,
} from '@/services/biorxiv-fulltext/biorxiv-fulltext-service.js';
import { startCallDeadline } from '@/services/shared.js';

const WEB_BASE = 'https://www.medrxiv.org';
const DOI = '10.64898/2026.05.05.26351600';
const JATS_PATH = `/content/early/2026/05/06/${DOI.split('/')[1]}.source.xml`;
const JATS_URL = `${WEB_BASE}${JATS_PATH}`;
const JATS_MOVED = JATS_PATH.replace('/content/', '/content/medrxiv/');
const JATS_V2 = JATS_URL.replace('/05/06/', '/05/20/');
const HTML_URL = `${WEB_BASE}/content/${DOI}v1.full`;
let medrxivWebBaseUrl = WEB_BASE;
const numberedRevisions = [
  { doi: DOI, version: '1', server: 'medrxiv', jatsxmlUrl: JATS_URL },
  { doi: DOI, version: '2', server: 'medrxiv', jatsxmlUrl: JATS_V2 },
];
let medrxivRevisions: (Omit<(typeof numberedRevisions)[number], 'version'> & {
  version?: string;
})[] = numberedRevisions;
const JATS_ARTICLE = `<article xmlns:xlink="http://www.w3.org/1999/xlink">
  <front><article-meta><title-group><article-title>Urban tree inventories</article-title></title-group></article-meta></front>
  <body><sec><title>Survey findings</title><p>Tree counts varied by park.</p>
    <sec><title>Neighborhood parks</title><p>Several parks had mature oaks.</p>
      <table-wrap><label>Table 1</label><caption><p>Oak counts</p></caption><graphic xlink:href="trees.tif"/></table-wrap>
      <table-wrap><label>Table 2</label><caption><p>Park count</p></caption><table><tr><td>14</td></tr></table></table-wrap>
    </sec>
  </sec></body>
</article>`;

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    apiBaseUrl: 'https://api.biorxiv.org',
    europePmcBaseUrl: 'https://www.ebi.ac.uk/europepmc/webservices/rest',
    biorxivWebBaseUrl: 'https://www.biorxiv.org',
    medrxivWebBaseUrl,
  }),
}));

vi.mock('@/services/biorxiv/biorxiv-service.js', () => ({
  getBiorxivApiService: () => ({
    getDetails: (_doi: string, server: string) =>
      Promise.resolve(server === 'medrxiv' ? medrxivRevisions : []),
  }),
}));

/** Wrap an article body in the Highwire page chrome the service extracts from. */
function highwirePage(title: string, body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><title>${title} | medRxiv</title></head><body>
<header><nav><a href="/">Home</a> <a href="/about">About</a> <a href="/submit">Submit a manuscript</a></nav></header>
<div class="article fulltext-view">${body}</div>
<footer><p>medRxiv is operated by openRxiv.</p></footer></body></html>`;
}

/**
 * A long research article: headings, bulleted findings, a results table, and a
 * linked reference list — the Markdown constructs whose syntax and URLs the
 * extractor's HTML-text word count never sees.
 */
function largeArticle(): string {
  const sentence =
    'Long-read nanopore sequencing resolved the allelic configuration of co-occurring variants in tumor suppressor genes across the cohort.';
  const sections: string[] = [
    '<h1>Long-Read Haplotype Phasing Resolves Allelic Configuration</h1>',
    `<div class="section abstract"><h2>Abstract</h2><p>${sentence.repeat(6)}</p></div>`,
  ];
  for (let s = 1; s <= 28; s++) {
    const paragraphs = Array.from(
      { length: 5 },
      (_, p) => `<p>Section ${s} paragraph ${p + 1}. ${`${sentence} `.repeat(5)}</p>`,
    ).join('');
    const findings = Array.from(
      { length: 3 },
      (_, i) =>
        `<li>Finding ${s}.${i + 1}: trans configuration confirmed in patient ${s * 10 + i}.</li>`,
    ).join('');
    sections.push(
      `<div class="section"><h2>Section ${s}</h2>${paragraphs}<ul>${findings}</ul></div>`,
    );
  }
  sections.push(
    '<table><thead><tr><th>Gene</th><th>Cases</th><th>Configuration</th></tr></thead><tbody>' +
      Array.from(
        { length: 12 },
        (_, i) => `<tr><td>GENE${i}</td><td>${i + 3}</td><td>trans</td></tr>`,
      ).join('') +
      '</tbody></table>',
  );
  const refs = Array.from(
    { length: 80 },
    (_, i) =>
      `<li>Author ${i} et al. A study of haplotype phasing number ${i}. <a href="https://doi.org/10.1000/example.${i}">https://doi.org/10.1000/example.${i}</a></li>`,
  ).join('');
  sections.push(`<div class="section ref-list"><h2>References</h2><ol>${refs}</ol></div>`);
  return highwirePage('Long-Read Haplotype Phasing', sections.join('\n'));
}

/** A short body — a heading and a two-item list, a dozen words in all. */
const SPARSE_ARTICLE = highwirePage(
  'Brief communication',
  '<h2>Summary</h2><ul><li>Macrophages drive limb regeneration.</li><li>Depletion blocks it.</li></ul>',
);

const http = createFetchMock();

function serveArticle(html: string): void {
  http.route({
    match: (request) => new URL(request.url).origin === new URL(WEB_BASE).origin,
    respond: () => new Response(html, { headers: { 'content-type': 'text/html' } }),
  });
}

const tokens = (text: string): number => text.split(/\s+/).filter(Boolean).length;

// The real extractor is CPU-bound: this file's slowest test has taken 8.0 s under machine load.
describe('biorxiv_get_fulltext wordCount', { timeout: 30_000 }, () => {
  beforeEach(() => {
    medrxivWebBaseUrl = WEB_BASE;
    medrxivRevisions = numberedRevisions;
    http.reset();
    http.install();
    initBiorxivFullTextService({} as AppConfig, {} as StorageService);
  });

  afterEach(() => {
    http.restore();
  });

  it('counts the words of a sparse article from the served Markdown', async () => {
    serveArticle(SPARSE_ARTICLE);
    const ctx = createMockContext({ errors: biorxivGetFulltextTool.errors });
    const input = biorxivGetFulltextTool.input.parse({ doi: DOI });
    const result = await biorxivGetFulltextTool.handler(input, ctx);

    expect(result.hasMore).toBe(false);
    expect(result.contentFormat).toBe('html-markdown');
    expect(result.wordCount).toBe(tokens(result.content));
    expect(result.content).toContain('Macrophages drive limb regeneration.');
    expect(http.calls).toHaveLength(1);
  });

  it('extracts nested JATS sections and caches the same source across paged chunks', async () => {
    http.route({ match: HTML_URL, respond: () => new Response(null, { status: 403 }) });
    http.route({
      match: JATS_URL,
      respond: () => new Response(null, { status: 301, headers: { location: JATS_MOVED } }),
    });
    http.route({ match: `${WEB_BASE}${JATS_MOVED}`, respond: () => new Response(JATS_ARTICLE) });
    const ctx = createMockContext({ errors: biorxivGetFulltextTool.errors });
    const call = (offset: number, limit: number) =>
      biorxivGetFulltextTool.handler(
        biorxivGetFulltextTool.input.parse({ doi: DOI, version: 1, offset, limit }),
        ctx,
      );
    const first = await call(0, 58);
    const rest = await call(first.length, 20000);
    expect(first).toMatchObject({
      contentFormat: 'jats-markdown',
      sourceUrl: JATS_URL,
      hasMore: true,
      length: 58,
    });
    expect(rest).toMatchObject({
      contentFormat: 'jats-markdown',
      sourceUrl: JATS_URL,
      hasMore: false,
      remainingChars: 0,
    });
    expect(rest).not.toHaveProperty('omittedTables');
    const content = first.content + rest.content;
    expect(content).toContain('Neighborhood parks');
    expect(content).toContain('Several parks had mature oaks.');
    expect(content).toContain('graphic-only');
    expect(content).toContain('14');
    expect(first.totalChars).toBe(content.length);
    expect(rest.wordCount).toBe(tokens(content));
    expect(http.calls).toHaveLength(3);
    await expect(call(first.totalChars, 1)).rejects.toMatchObject({
      data: { reason: 'offset_out_of_range' },
    });
    const text = biorxivGetFulltextTool.format!(rest)
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).toContain('**Format:** jats-markdown');
    expect(text).toContain(JATS_URL);
    expect(text).toContain(rest.content);
    expect(text).not.toContain('rendered HTML');
  });

  it('uses the latest revision’s publisher XML after a successful status carries a challenge', async () => {
    http.route({
      match: `${WEB_BASE}/content/${DOI}v2.full`,
      respond: () => new Response('<title>Just a moment...</title>'),
    });
    http.route({ match: JATS_V2, respond: () => new Response(JATS_ARTICLE) });
    const reply = await runToolContract(biorxivGetFulltextTool, { doi: DOI });
    const structured = biorxivGetFulltextTool.output.parse(reply.structuredContent);
    expect(structured).toMatchObject({
      version: '2',
      contentFormat: 'jats-markdown',
      sourceUrl: JATS_V2,
    });
    const text = reply.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
    expect(text).toContain(structured.content);
    expect(text).toContain('**Format:** jats-markdown');
    expect(text).toContain(JATS_V2);
    expect(http.calls).toHaveLength(2);
  });

  it('uses the numbered revision’s XML ahead of an unversioned details row', async () => {
    medrxivRevisions = [{ doi: DOI, server: 'medrxiv', jatsxmlUrl: JATS_V2 }, ...numberedRevisions];
    http.route({ match: HTML_URL, respond: () => new Response(null, { status: 403 }) });
    http.route({ match: JATS_URL, respond: () => new Response(JATS_ARTICLE) });
    http.route({
      match: JATS_V2,
      respond: () =>
        new Response(
          JATS_ARTICLE.replace(
            'Tree counts varied by park.',
            'A later survey used aerial photographs.',
          ),
        ),
    });
    const reply = await runToolContract(biorxivGetFulltextTool, { doi: DOI, version: 1 });
    const text = reply.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
    expect(reply.structuredContent).toMatchObject({
      sourceUrl: JATS_URL,
      version: '1',
      content: expect.stringContaining('Tree counts varied by park.'),
    });
    expect(text).toContain('Tree counts varied by park.');
    expect(text).not.toContain('A later survey used aerial photographs.');
  });

  it.each([
    ['unreadable', '<html>Publisher gateway page</html>'],
    [
      'front matter only',
      '<article><front><article-meta><abstract><p>Abstract only.</p></abstract></article-meta></front></article>',
    ],
    ['invalid XML', '<article><body><p>Unclosed'],
    [
      'a different DOI',
      '<article><front><article-meta><article-id pub-id-type="doi">10.1000/example</article-id></article-meta></front><body><p>Another article.</p></body></article>',
    ],
  ])('routes %s XML to metadata and retries on the next call', async (_label, xml) => {
    http.route({ match: HTML_URL, respond: () => new Response(null, { status: 403 }) });
    http.route({ match: JATS_URL, respond: () => new Response(xml) });
    for (let attempt = 0; attempt < 2; attempt++) {
      const reply = await runToolContract(biorxivGetFulltextTool, { doi: DOI, version: 1 });
      expect(reply.isError).toBe(true);
      const text = reply.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n');
      expect(text).toContain('fulltext_unavailable');
      expect(text).toContain('biorxiv_get_preprint');
    }
    expect(http.calls).toHaveLength(4);
  });

  it.each([
    'https://www.biorxiv.org/content/unrelated.source.xml',
    'http://127.0.0.1/data',
    '//example.org/source.xml',
    'https://user:password@www.medrxiv.org/article',
  ])('refuses an unapproved redirect target', async (location) => {
    http.route({ match: HTML_URL, respond: () => new Response(null, { status: 403 }) });
    http.route({
      match: JATS_URL,
      respond: () => new Response(null, { status: 302, headers: { location } }),
    });
    const reply = await runToolContract(biorxivGetFulltextTool, { doi: DOI, version: 1 });
    expect(reply.isError).toBe(true);
    expect(http.calls).toHaveLength(2);
  });

  it('does not fetch JATS for another HTML failure status', async () => {
    http.route({ match: HTML_URL, respond: () => new Response(null, { status: 404 }) });
    const reply = await runToolContract(biorxivGetFulltextTool, { doi: DOI, version: 1 });
    expect(reply.isError).toBe(true);
    expect(http.calls).toHaveLength(1);
  });

  it('accepts a configured mirror’s own XML links and same-origin redirects', async () => {
    medrxivWebBaseUrl = 'https://mirror.example.test';
    initBiorxivFullTextService({} as AppConfig, {} as StorageService);
    http.route({
      match: `${medrxivWebBaseUrl}/content/${DOI}v1.full`,
      respond: () => new Response(null, { status: 403 }),
    });
    http.route({
      match: `${medrxivWebBaseUrl}${JATS_PATH}`,
      respond: () => new Response(null, { status: 308, headers: { location: JATS_MOVED } }),
    });
    http.route({
      match: `${medrxivWebBaseUrl}${JATS_MOVED}`,
      respond: () => new Response(JATS_ARTICLE),
    });
    const reply = await getBiorxivFullTextService().fetchFullText(
      'medrxiv',
      DOI,
      '1',
      startCallDeadline(),
      createMockContext(),
      JATS_PATH,
    );
    expect(reply).toMatchObject({
      contentFormat: 'jats-markdown',
      sourceUrl: `${medrxivWebBaseUrl}${JATS_PATH}`,
    });
    expect(http.calls).toHaveLength(3);
  });

  it('rejects a foreign origin supplied directly by the details record', async () => {
    http.route({ match: HTML_URL, respond: () => new Response(null, { status: 403 }) });
    const reply = await getBiorxivFullTextService().fetchFullText(
      'medrxiv',
      DOI,
      '1',
      startCallDeadline(),
      createMockContext(),
      'https://example.org/unrelated.xml',
    );
    expect(reply).toMatchObject({ kind: 'unavailable', reason: 'blocked' });
    expect(http.calls).toHaveLength(1);
  });

  it('rethrows caller cancellation when a JATS exchange is under way', async () => {
    http.route({ match: HTML_URL, respond: () => new Response(null, { status: 403 }) });
    const caller = new AbortController();
    const cancellation = new DOMException('Caller ended the request', 'AbortError');
    let upstreamSawCancellation = false;
    http.route({
      match: JATS_URL,
      respond: (request) => {
        caller.abort(cancellation);
        upstreamSawCancellation = request.signal.aborted;
        request.signal.throwIfAborted();
        throw new Error('The JATS exchange did not receive the caller’s signal');
      },
    });
    const ctx = createMockContext({ signal: caller.signal });
    await expect(
      getBiorxivFullTextService().fetchFullText(
        'medrxiv',
        DOI,
        '1',
        startCallDeadline(),
        ctx,
        JATS_URL,
      ),
    ).rejects.toBe(cancellation);
    expect(upstreamSawCancellation).toBe(true);
    expect(http.calls).toHaveLength(2);
  });

  it('honors a Retry-After from the XML source without retrying past the call deadline', async () => {
    http.route({ match: HTML_URL, respond: () => new Response(null, { status: 403 }) });
    http.route({
      match: JATS_URL,
      respond: () => new Response(null, { status: 429, headers: { 'retry-after': '240' } }),
    });
    const reply = await runToolContract(biorxivGetFulltextTool, { doi: DOI, version: 1 });
    expect(reply.isError).toBe(true);
    const text = reply.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
    expect(text).toContain('rate_limited');
    expect(text).toContain('240 seconds');
    expect(text).toContain('JATS XML source');
    expect(reply.structuredContent).toMatchObject({
      error: {
        data: {
          sourceUrl: JATS_URL,
          recovery: { hint: expect.stringContaining('JATS XML source') },
        },
      },
    });
    expect(http.calls).toHaveLength(2);
  });

  it('attributes a transient XML outage to the XML source on both surfaces', async () => {
    http.route({ match: HTML_URL, respond: () => new Response(null, { status: 403 }) });
    http.route({ match: JATS_URL, respond: () => new Response(null, { status: 502 }) });
    const reply = await runToolContract(biorxivGetFulltextTool, { doi: DOI, version: 1 });
    const text = reply.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
    expect(reply.isError).toBe(true);
    expect(reply.structuredContent).toMatchObject({
      error: {
        message: expect.stringContaining('JATS XML source'),
        data: {
          reason: 'upstream_unavailable',
          sourceUrl: JATS_URL,
          recovery: { hint: expect.stringContaining('JATS XML source') },
        },
      },
    });
    expect(text).toContain('JATS XML source');
    expect(text).toContain('upstream_unavailable');
    expect(text).not.toContain('article page did not answer');
  });

  it('matches the words across every page of a large article, on every page', async () => {
    const html = largeArticle();
    serveArticle(html);
    // The measurement the tool used to pass through, taken on the same page.
    const extractorFigure = (
      await htmlExtractor.extract(html, {
        url: `${WEB_BASE}/content/${DOI}v1.full`,
        format: 'markdown',
        contentSelector: '.fulltext-view',
      })
    ).wordCount;

    const ctx = createMockContext({ errors: biorxivGetFulltextTool.errors });
    const pages: string[] = [];
    const reported = new Set<number>();
    let offset = 0;
    let totalChars = Number.POSITIVE_INFINITY;
    // Bounded walk: the article is ~140k chars, so 2,000-char pages end well inside 200.
    for (let page = 0; page < 200 && offset < totalChars; page++) {
      const input = biorxivGetFulltextTool.input.parse({ doi: DOI, offset, limit: 2000 });
      const result = await biorxivGetFulltextTool.handler(input, ctx);
      pages.push(result.content);
      reported.add(result.wordCount);
      totalChars = result.totalChars;
      offset = result.offset + result.length;
      if (!result.hasMore) break;
    }

    const served = pages.join('');
    expect(served.length).toBe(totalChars);
    expect(pages.length).toBeGreaterThan(40);
    // One article, one count — every chunk reports the same full-article figure.
    expect(reported.size).toBe(1);
    const [wordCount] = [...reported];
    expect(wordCount).toBe(tokens(served));
    expect(wordCount).toBeGreaterThan(13_000);
    // The extractor counts its HTML's text nodes, not the Markdown it serves —
    // passing that figure through left wordCount disagreeing with content.
    expect(extractorFigure).not.toBe(wordCount);
    // One origin fetch for the whole walk — the cache serves every later page.
    expect(http.calls).toHaveLength(1);
  });

  it('carries the same wordCount on structuredContent and content[]', async () => {
    serveArticle(largeArticle());
    const result = await runToolContract(
      biorxivGetFulltextTool,
      { doi: DOI, limit: 5000 },
      { context: { errors: biorxivGetFulltextTool.errors } },
    );
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { wordCount: number; hasMore: boolean };
    expect(structured.hasMore).toBe(true);
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain(`**Full-article word count:** ${structured.wordCount}`);
    expect(biorxivGetFulltextTool.output.parse(structured).wordCount).toBe(structured.wordCount);
  });
});
