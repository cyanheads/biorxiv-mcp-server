/**
 * @fileoverview Figure paging through the framework, from Highwire markup to image blocks.
 * @module tests/tools/biorxiv-get-fulltext.figures.test
 */
// Load the extractor's optional peer during module setup, outside the first test.
import 'defuddle/node';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  getContentBlocks,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { biorxivGetFulltextTool as tool } from '@/mcp-server/tools/definitions/biorxiv-get-fulltext.tool.js';
import { initBiorxivFullTextService } from '@/services/biorxiv-fulltext/biorxiv-fulltext-service.js';
import { pageFigures } from '@/services/biorxiv-fulltext/page-figures.js';
import { startCallDeadline } from '@/services/shared.js';
import { MEDRXIV_26361261 as page } from '../helpers/highwire-fixtures.js';
import { makePdf } from '../helpers/pdf-fixture.js';

vi.mock('@/services/biorxiv/biorxiv-service.js', () => ({
  getBiorxivApiService: () => ({
    getDetails: async () => [{ doi: page.doi, version: page.version, server: page.server }],
  }),
}));

const http = createFetchMock();
const input = { doi: page.doi, server: page.server };
const revision = { ...input, version: page.version, numbered: true };
const thumb =
  'https://www.medrxiv.org/content/medrxiv/early/2026/09/01/2026.08.27.26361261/F20/graphic-23.medium.gif';
const link = `![Fig. S16 (1 of 2)](${thumb})`;
const gif = 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
const large = thumb.replace('.medium.gif', '.large.jpg?width=800&height=600&carousel=1');
const second = large.replace('graphic-23', 'graphic-24');
const urls = () => http.calls.map(({ request }) => request.url);
const gifResponse = () => new Response(Buffer.from(gif, 'base64'));

beforeEach(() => {
  http.reset();
  http.install();
  initBiorxivFullTextService({} as AppConfig, createInMemoryStorage());
  http.route({ match: page.sourceUrl, respond: () => new Response(page.html) });
});

afterEach(() => http.restore());

it('keeps both thumbnails and the single caption in the Markdown text', async () => {
  http.route({ match: () => true, respond: gifResponse });
  const result = await runToolContract(tool, input);
  const article = tool.output.parse(result.structuredContent);
  expect(article.content).toContain(link);
  expect(article.content).toContain('![Fig. S16 (2 of 2)](');
  expect(article.content.match(/Cytokine concentrations in CSF are shown/g)).toHaveLength(1);
  expect(article.totalChars).toBe(article.content.length);
  expect(article.wordCount).toBe(article.content.split(/\s+/).length);
  expect(result.content).toContainEqual({
    type: 'text',
    text: expect.stringContaining(article.content),
  });
});

it('sends labels and their pictures before the text and reuses only this tenant’s revision', async () => {
  http.route({ match: () => true, respond: gifResponse });
  const context = { tenantId: 'two-images' };
  const result = await runToolContract(tool, input, { context });
  const article = tool.output.parse(result.structuredContent);
  expect(article.figures).toEqual([
    { label: 'Fig. S16 (1 of 2)', url: large, status: 'attached' },
    { label: 'Fig. S16 (2 of 2)', url: second, status: 'attached' },
  ]);
  expect(JSON.stringify(result.structuredContent)).not.toContain(gif);
  const image = { type: 'image', data: gif, mimeType: 'image/gif' };
  expect(result.content).toEqual([
    { type: 'text', text: 'Fig. S16 (1 of 2)' },
    image,
    { type: 'text', text: 'Fig. S16 (2 of 2)' },
    image,
    { type: 'text', text: expect.stringContaining(article.content) },
  ]);
  for (const url of [large, second]) expect(JSON.stringify(result.content.at(-1))).toContain(url);
  expect(JSON.stringify(result.content.at(-1))).toContain('attached');
  expect(urls()).toEqual([page.sourceUrl, large, second]);
  const again = await runToolContract(tool, input, { context });
  expect(again.content).toEqual(result.content);
  expect(urls().filter((url) => url !== page.sourceUrl)).toEqual([large, second]);
  await runToolContract(tool, input, { context: { tenantId: 'different' } });
  expect(urls().slice(-2)).toEqual([large, second]);
});

it('loads only where the closing parenthesis falls, even with a one-character page', async () => {
  http.route({ match: large, respond: gifResponse });
  const context = { tenantId: 'split' };
  const full = await runToolContract(tool, { ...input, includeImages: false }, { context });
  const article = tool.output.parse(full.structuredContent);
  expect(article.figures?.map((f) => f.status)).toEqual(['skipped', 'skipped']);
  expect(JSON.stringify(full.content)).toContain('skipped');
  const offset = article.content.indexOf(link) + link.length - 1;
  const first = await runToolContract(tool, { ...input, limit: offset }, { context });
  expect(first.structuredContent).not.toHaveProperty('figures');
  expect(urls().every((url) => url === page.sourceUrl)).toBe(true);
  const closing = await runToolContract(tool, { ...input, offset, limit: 1 }, { context });
  expect(closing.structuredContent).toMatchObject({
    content: ')',
    length: 1,
    offset,
    totalChars: article.totalChars,
    wordCount: article.wordCount,
    figures: [{ label: 'Fig. S16 (1 of 2)', url: large, status: 'attached' }],
  });
  expect(closing.content[1]).toEqual({ type: 'image', mimeType: 'image/gif', data: gif });
  const past = await runToolContract(tool, { ...input, offset: article.totalChars }, { context });
  expect(past.isError).toBe(true);
  expect(urls().filter((url) => url !== page.sourceUrl)).toEqual([large]);
  expect(tool.input.safeParse({ ...input, includeImages: 'nope' }).success).toBe(false);
});

it('follows publisher redirects only and keeps the text when a file is invalid', async () => {
  http.route({
    match: large,
    respond: new Response(null, { status: 302, headers: { location: '/moved' } }),
  });
  http.route({
    match: 'https://www.medrxiv.org/moved',
    respond: new Response(null, { status: 307, headers: { location: '//example.org/image.gif' } }),
  });
  http.route({
    match: second,
    respond: new Response('challenge', { headers: { 'content-type': 'image/jpeg' } }),
  });
  const result = await runToolContract(tool, input, { context: { tenantId: 'redirect' } });
  expect(urls()).toEqual([page.sourceUrl, large, 'https://www.medrxiv.org/moved', second]);
  expect(result.structuredContent).toMatchObject({
    content: expect.stringContaining(link),
    figures: [{ status: 'unavailable' }, { status: 'unavailable' }],
  });
  expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining('unavailable') }]);
});

it('starts no more requests after a rate limit', async () => {
  http.route({
    match: large,
    respond: new Response(null, { status: 429, headers: { 'Retry-After': '42' } }),
  });
  const result = await runToolContract(tool, input, { context: { tenantId: 'limited' } });
  expect(urls()).toEqual([page.sourceUrl, large]);
  expect(result.structuredContent).toMatchObject({
    figures: [{ status: 'rate_limited' }, { status: 'rate_limited' }],
  });
  expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining('rate_limited') }]);
});

it('propagates cancellation in the image phase', async () => {
  const controller = new AbortController();
  http.route({
    match: large,
    respond: () => {
      controller.abort();
      return new Response(null, { status: 404 });
    },
  });
  const result = await runToolContract(tool, input, {
    context: { tenantId: 'cancelled', signal: controller.signal },
  });
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.RequestCancelled },
  });
  expect(urls()).toEqual([page.sourceUrl, large]);
});

it('distinguishes an unlabelled figure from inline and display formulas', async () => {
  http.reset();
  http.route({
    match: page.sourceUrl,
    respond: new Response(`<html><body><div class="article fulltext-view">
  <p>Measurements included <span class="inline-formula"><img src="/math.gif"></span> or <span class="disp-formula"><img src="/sum.gif"></span> elsewhere.</p>
  <div class="fig"><div class="fig-inline-img"><img src="${thumb}"></div><div class="fig-caption">Caption without a label.</div></div>
  </div></body></html>`),
  });
  http.route({ match: thumb, respond: gifResponse() });
  const result = await runToolContract(tool, input, { context: { tenantId: 'unlabelled' } });
  expect(result.structuredContent).toMatchObject({
    figures: [{ label: 'Figure', url: thumb, status: 'attached' }],
  });
  expect(result.content[0]).toEqual({ type: 'text', text: 'Figure' });
  for (const text of ['math.gif', 'sum.gif', 'Caption without a label.']) {
    expect(tool.output.parse(result.structuredContent).content).toContain(text);
    expect(JSON.stringify(result.content)).toContain(text);
  }
  expect(urls()).toEqual([page.sourceUrl, thumb]);
});

it('avoids untrusted origins, skips formula files and stops following redirect loops', async () => {
  const sourceUrl = 'https://www.medrxiv.org/paper.xml';
  const markdown = `![formula](${sourceUrl}/math.png) ![Figure A](https://www.biorxiv.org/a.jpg) ![Figure B](https://www.medrxiv.org:8443/b.jpg) ![Figure C](${large})`;
  http.route({
    match: large,
    respond: new Response(null, { status: 301, headers: { location: large } }),
  });
  const ctx = createMockContext({ tenantId: 'origin' });
  const figures = await pageFigures(
    { kind: 'article', markdown, sourceUrl, contentFormat: 'jats-markdown' },
    revision,
    { includeImages: true },
    startCallDeadline(),
    ctx,
  );
  expect(figures.map((f) => f.label)).toEqual(['Figure A', 'Figure B', 'Figure C']);
  expect(figures.map((f) => f.status)).toEqual(['unavailable', 'unavailable', 'unavailable']);
  expect(getContentBlocks(ctx)).toEqual([]);
  expect(urls()).toEqual(Array(6).fill(large));
});

it('retains the text after a failed body read or an oversized download', async () => {
  http.route({
    match: large,
    respond: () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.error(new TypeError('stream interrupted'));
          },
        }),
      ),
  });
  http.route({
    match: second,
    respond: new Response(Buffer.from(gif, 'base64'), {
      headers: { 'content-length': String(32 * 1024 * 1024 + 1) },
    }),
  });
  const result = await runToolContract(tool, input, { context: { tenantId: 'truncated' } });
  expect(result.structuredContent).toMatchObject({
    content: expect.stringContaining(link),
    figures: [{ status: 'unavailable' }, { status: 'unavailable' }],
  });
  expect(urls()).toEqual([page.sourceUrl, large, second]);
});

it('does not cache or attach a cut-off image whose header survived', async () => {
  http.route({
    match: large,
    once: true,
    respond: new Response(Buffer.from(gif, 'base64').subarray(0, -1)),
  });
  http.route({
    match: second,
    once: true,
    respond: new Response(new Uint8Array([255, 216, 255, 224])),
  });
  http.route({ match: () => true, respond: gifResponse });
  const context = { tenantId: 'cut-off' };
  const broken = await runToolContract(tool, input, { context });
  expect(broken.structuredContent).toMatchObject({
    figures: [{ status: 'unavailable' }, { status: 'unavailable' }],
  });
  expect(broken.content).toEqual([{ type: 'text', text: expect.stringContaining(link) }]);
  const retry = await runToolContract(tool, input, { context });
  expect(retry.structuredContent).toMatchObject({
    figures: [{ status: 'attached' }, { status: 'attached' }],
  });
  expect(urls().filter((url) => url !== page.sourceUrl)).toEqual([large, second, large, second]);
});

it('recognizes complete PNG and WebP files by their bytes', async () => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const webp = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
  http.route({ match: large, respond: new Response(Buffer.from(png, 'base64')) });
  http.route({ match: second, respond: new Response(Buffer.from(webp, 'base64')) });
  const result = await runToolContract(tool, input, { context: { tenantId: 'other-formats' } });
  expect(result.content[1]).toEqual({ type: 'image', mimeType: 'image/png', data: png });
  expect(result.content[3]).toEqual({ type: 'image', mimeType: 'image/webp', data: webp });
});

it('leaves the text available when the figure budget has expired', async () => {
  vi.useFakeTimers();
  try {
    const deadline = startCallDeadline();
    vi.setSystemTime(deadline + 1);
    const figures = await pageFigures(
      {
        kind: 'article',
        markdown: link,
        sourceUrl: page.sourceUrl,
        contentFormat: 'html-markdown',
      },
      revision,
      { includeImages: true },
      deadline,
      createMockContext(),
    );
    expect(figures).toEqual([{ label: 'Fig. S16 (1 of 2)', url: thumb, status: 'unavailable' }]);
    expect(urls()).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the opt-out in both continuation recipes on a page with no images', async () => {
  const result = await runToolContract(tool, { ...input, limit: 1, includeImages: false });
  expect(result.structuredContent).toMatchObject({
    notice: expect.stringContaining('includeImages=false'),
  });
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining('includeImages=false') });
  expect(urls()).toEqual([page.sourceUrl]);
});

it('never follows or repeats credentials in publisher figure URLs', async () => {
  const sourceUrl = page.sourceUrl;
  const markdown = `![Fig A](${thumb}) ![Fig B](${second})`;
  const largeImages = {
    [thumb]: large.replace('https://', 'https://someone:private@'),
    [second]: `${second} &access_token=private`,
  };
  const figures = await pageFigures(
    { kind: 'article', contentFormat: 'html-markdown', markdown, sourceUrl, largeImages },
    revision,
    { includeImages: true },
    startCallDeadline(),
    createMockContext({ tenantId: 'credentials' }),
  );
  expect(urls()).toEqual([]);
  expect(JSON.stringify(figures)).not.toContain('private');
  expect(figures.map((f) => f.status)).toEqual(['unavailable', 'unavailable']);
});

const pdfUrl = `${page.sourceUrl}.pdf`;
const pdfArticle = {
  kind: 'article',
  contentFormat: 'pdf-markdown',
  sourceUrl: pdfUrl,
  markdown: `![Figure 1](${pdfUrl}#page=1&image=1)\n\n![Figure 2](${pdfUrl}#page=1&image=2)\n\nFigure 3. Vector caption.`,
} as const;

it('extracts the picture from the selected PDF once and keeps unresolvable links', async () => {
  const stream = 'q 120 0 0 120 50 50 cm /Im1 Do Q';
  const bytes = makePdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 4 >>\nstream\nABCD\nendstream',
  ]);
  http.route({ match: pdfUrl, respond: () => new Response(new Uint8Array(bytes)) });
  const ctx = createMockContext({ tenantId: 'pdf' });
  const skipped = await pageFigures(
    pdfArticle,
    revision,
    { includeImages: false },
    startCallDeadline(),
    ctx,
  );
  expect(skipped.map((f) => f.status)).toEqual(['skipped', 'skipped']);
  expect(urls()).toEqual([]);
  const figures = await pageFigures(
    pdfArticle,
    revision,
    { includeImages: true },
    startCallDeadline(),
    ctx,
  );
  expect(figures.map((f) => f.status)).toEqual(['attached', 'unavailable']);
  expect(getContentBlocks(ctx)).toEqual([
    { type: 'text', text: 'Figure 1' },
    { type: 'image', mimeType: 'image/png', data: expect.stringMatching(/^iVBOR/) },
  ]);
  const again = await pageFigures(
    pdfArticle,
    revision,
    { includeImages: true, limit: pdfArticle.markdown.indexOf('\n') },
    startCallDeadline(),
    ctx,
  );
  expect(again).toEqual([
    { label: 'Figure 1', url: `${pdfUrl}#page=1&image=1`, status: 'attached' },
  ]);
  expect(urls()).toEqual([pdfUrl]);
});

it('reports a PDF image cache miss followed by one 429 without losing any captions', async () => {
  http.route({ match: pdfUrl, respond: new Response(null, { status: 429 }) });
  const ctx = createMockContext({ tenantId: 'pdf-limited' });
  const figures = await pageFigures(
    pdfArticle,
    revision,
    { includeImages: true },
    startCallDeadline(),
    ctx,
  );
  expect(figures.map((f) => f.status)).toEqual(['rate_limited', 'rate_limited']);
  expect(getContentBlocks(ctx)).toEqual([]);
  expect(urls()).toEqual([pdfUrl]);
});
