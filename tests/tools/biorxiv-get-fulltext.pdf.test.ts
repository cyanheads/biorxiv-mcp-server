/**
 * @fileoverview Exercise the entire fallback chain through the real parser and MCP contract.
 * @module tests/tools/biorxiv-get-fulltext.pdf.test
 */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { biorxivGetFulltextTool as tool } from '@/mcp-server/tools/definitions/biorxiv-get-fulltext.tool.js';
import {
  getCachedPdf,
  initBiorxivFullTextService,
} from '@/services/biorxiv-fulltext/biorxiv-fulltext-service.js';
import { readPdfArticle } from '@/services/biorxiv-fulltext/pdf-worker.js';
import { initEuropePmcService } from '@/services/europe-pmc/europe-pmc-service.js';
import { startCallDeadline } from '@/services/shared.js';
import { makePdf } from '../helpers/pdf-fixture.js';

const doi = '10.64898/2026.05.12.724527';
const html = `https://www.biorxiv.org/content/${doi}v1.full`;
const xml = `${html}.xml`;
const pdf = `${html}.pdf`;
const http = createFetchMock();
let numbered = true;
vi.mock('@/services/biorxiv/biorxiv-service.js', () => ({
  getBiorxivApiService: () => ({
    getDetails: async () => [
      { doi, server: 'biorxiv', ...(numbered && { version: '1', jatsxmlUrl: xml }) },
    ],
  }),
}));

function paper(pages: number, text = true) {
  const stream = text
    ? `BT /F 12 Tf 50 700 Td ${Array.from({ length: 10 }, (_, i) => `(District ${i} held several oak and maple trees.) Tj 0 -18 Td`).join(' ')} ET`
    : '';
  const kids = Array.from({ length: pages }, (_, i) => `${5 + i} 0 R`);
  return new Uint8Array(
    makePdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      `<< /Type /Pages /Count ${pages} /Kids [${kids.join(' ')}] >>`,
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      ...kids.map(
        (_, i) =>
          `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 620 800] /Resources << /Font << /F 3 0 R >> >> ${i === 0 ? '/Contents 4 0 R' : ''} >>`,
      ),
    ]),
  );
}

function setup() {
  numbered = true;
  http.reset();
  http.install();
  const storage = createInMemoryStorage();
  initBiorxivFullTextService({} as AppConfig, storage);
  initEuropePmcService({} as AppConfig, storage);
  http.route({
    match: html,
    respond: () =>
      new Response('<html><body><div class="abstract">Abstract only.</div></body></html>'),
  });
  http.route({ match: xml, respond: () => new Response(null, { status: 404 }) });
  http.route({
    match: (request) => request.url.includes('/search?'),
    respond: () => Response.json({ resultList: { result: [] } }),
  });
}

describe('publisher PDF fallback', () => {
  beforeEach(setup);
  afterEach(() => http.restore());

  describe.each([1, 301])('a %i-page PDF', (pages) => {
    const bytes = paper(pages);
    const context = createMockContext({ tenantId: `reading-${pages}`, errors: tool.errors });
    const call = async (offset: number, limit: number) =>
      tool.handler(tool.input.parse({ doi, version: 1, offset, limit }), context);
    let first: Awaited<ReturnType<typeof call>>;
    beforeAll(async () => {
      setup();
      try {
        http.route({ match: pdf, respond: () => new Response(bytes) });
        first = await call(0, 30);
        expect(http.calls).toHaveLength(4);
      } finally {
        http.restore();
      }
    });

    it('pages without reparsing and discloses clipping independently of pagination', async () => {
      let text = '';
      for (const limit of [30, 35, 20000]) {
        const article = tool.output.parse(limit === 30 ? first : await call(text.length, limit));
        expect(article).toMatchObject({
          sourceUrl: pdf,
          contentFormat: 'pdf-markdown',
          offset: text.length,
          hasMore: limit !== 20000,
        });
        expect(article.pdfNotice).toContain('approximate');
        expect(article.pdfNotice?.includes('truncated-input')).toBe(pages === 301);
        if (pages === 301) expect(article.pdfNotice).toContain('300 of 301 pages');
        const rendered = tool.format!(article)
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join('');
        for (const value of [pdf, 'pdf-markdown', article.pdfNotice, article.content])
          expect(rendered).toContain(value);
        text += article.content;
        expect(article.remainingChars).toBe(article.totalChars - text.length);
        if (!article.hasMore) expect(article.wordCount).toBe(text.split(/\s+/).length);
      }
      expect(text).toContain('District 9 held several oak and maple trees.');
      await expect(call(text.length, 1)).rejects.toMatchObject({
        data: { reason: 'offset_out_of_range' },
      });
      expect(http.calls).toHaveLength(0);
    });

    it('shares the downloaded bytes only within the resolved tenant and revision', async () => {
      http.route({ match: pdf, respond: () => new Response(bytes) });
      const cached = await getCachedPdf('biorxiv', doi, '1', context, startCallDeadline());
      expect(cached instanceof Uint8Array && Buffer.from(cached).equals(bytes)).toBe(true);
      expect(http.calls).toHaveLength(0);
      const other = createMockContext({ tenantId: `other-${pages}` });
      await getCachedPdf('biorxiv', doi, '1', other, startCallDeadline());
      expect(http.calls).toHaveLength(1);
    });
  });

  describe('failed sources', () => {
    it.each([403, 429, 503, 200])(
      'keeps the publisher evidence on a failed PDF (HTTP %i)',
      async (status) => {
        http.route({
          match: pdf,
          respond: () =>
            new Response(status === 200 ? paper(1, false) : null, {
              status,
              headers: { 'retry-after': '91' },
            }),
        });
        const reason =
          status === 429
            ? 'rate_limited'
            : status === 503
              ? 'upstream_unavailable'
              : 'fulltext_unavailable';
        const reply = await runToolContract(tool, { doi });
        expect(reply.structuredContent).toMatchObject({
          error: {
            data: { reason, pdfUrl: pdf, jatsSourceUrl: xml, jatsStatus: 404, sourceUrl: html },
          },
        });
        const text = JSON.stringify(reply.content);
        for (const value of [reason, pdf, 'no readable article body', xml])
          expect(text).toContain(value);
        expect(text).not.toContain('HTML page is not accessible');
        if (status === 429) {
          expect(reply.structuredContent).toHaveProperty('error.data.retryAfter', 91);
          expect(text).toContain('PDF source');
          expect(http.calls).toHaveLength(4);
        }
      },
    );

    it('does not infer a PDF from the HTML default for unnumbered revisions', async () => {
      numbered = false;
      const reply = await runToolContract(tool, { doi });
      expect(reply.structuredContent).toHaveProperty('error.data.reason', 'fulltext_unavailable');
      expect(JSON.stringify(reply)).not.toContain('.pdf');
      expect(http.calls).toHaveLength(2);
    });
  });
});

it('terminates an in-flight reader on caller cancellation', async () => {
  const controller = new AbortController();
  const pending = readPdfArticle(
    paper(301),
    pdf,
    startCallDeadline(),
    createMockContext({ signal: controller.signal }),
  );
  controller.abort();
  await expect(pending).rejects.toBe(controller.signal.reason);
});

it('gives the worker only the unspent call budget', async () => {
  vi.useFakeTimers();
  try {
    const deadline = startCallDeadline();
    vi.setSystemTime(deadline - 1);
    const pending = readPdfArticle(paper(301), pdf, deadline, createMockContext());
    vi.advanceTimersByTime(1);
    await expect(pending).rejects.toMatchObject({ code: JsonRpcErrorCode.Timeout });
  } finally {
    vi.useRealTimers();
  }
});
