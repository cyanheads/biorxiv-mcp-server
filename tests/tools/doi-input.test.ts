/**
 * @fileoverview DOI input handling shared by the three DOI-keyed tools —
 * biorxiv_get_preprint, biorxiv_get_published_version, and biorxiv_get_fulltext.
 * Every bare DOI these tools already accepted must reach the service unchanged;
 * the pasted forms around it (doi.org and article URLs, `doi:`, version and
 * `.full` suffixes) must reach it as the same bare DOI; and anything still
 * unparseable after that is rejected before any API call.
 * @module tests/tools/doi-input.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { biorxivGetFulltextTool } from '@/mcp-server/tools/definitions/biorxiv-get-fulltext.tool.js';
import { biorxivGetPreprintTool } from '@/mcp-server/tools/definitions/biorxiv-get-preprint.tool.js';
import { biorxivGetPublishedVersionTool } from '@/mcp-server/tools/definitions/biorxiv-get-published-version.tool.js';
import { envelopeHint, rejection } from '../helpers/rejection.js';

const mockGetDetails = vi.fn();
const mockGetPublishedVersion = vi.fn();
const mockFetchFullText = vi.fn();

vi.mock('@/services/biorxiv/biorxiv-service.js', () => ({
  getBiorxivApiService: () => ({
    getDetails: mockGetDetails,
    getPublishedVersion: mockGetPublishedVersion,
  }),
}));

vi.mock('@/services/biorxiv-fulltext/biorxiv-fulltext-service.js', () => ({
  getBiorxivFullTextService: () => ({ fetchFullText: mockFetchFullText }),
}));

/** Bare DOIs every tool accepted before normalization existed — each must pass through unchanged. */
const ACCEPTED_BARE_DOIS = [
  '10.1101/2024.01.15.575123',
  '10.64898/2026.05.07.723463',
  '10.1101/2020.03.26.20044651',
  // Pre-2019 numeric bioRxiv identifier — no date segments, ends in digits
  '10.1101/339853',
];

describe('DOI input — bare DOIs already accepted reach the service unchanged', () => {
  beforeEach(() => {
    mockGetDetails.mockReset();
    mockGetPublishedVersion.mockReset();
    mockFetchFullText.mockReset();
  });

  it.each(ACCEPTED_BARE_DOIS)('biorxiv_get_preprint passes %s through', async (doi) => {
    mockGetDetails.mockResolvedValue([{ doi, version: '1', server: 'biorxiv' }]);
    const ctx = createMockContext({ errors: biorxivGetPreprintTool.errors });
    const input = biorxivGetPreprintTool.input.parse({ dois: [doi], server: 'biorxiv' });
    const result = await biorxivGetPreprintTool.handler(input, ctx);
    expect(mockGetDetails).toHaveBeenCalledWith(
      doi,
      'biorxiv',
      expect.any(Number),
      expect.anything(),
      expect.any(AbortSignal),
    );
    expect(result.preprints[0]?.doi).toBe(doi);
  });

  it.each(ACCEPTED_BARE_DOIS)('biorxiv_get_published_version passes %s through', async (doi) => {
    mockGetPublishedVersion.mockResolvedValue({ preprintDoi: doi, publishedDoi: '10.1000/x' });
    const ctx = createMockContext({ errors: biorxivGetPublishedVersionTool.errors });
    const input = biorxivGetPublishedVersionTool.input.parse({ doi, server: 'biorxiv' });
    const result = await biorxivGetPublishedVersionTool.handler(input, ctx);
    expect(mockGetPublishedVersion).toHaveBeenCalledWith(
      doi,
      'biorxiv',
      expect.any(Number),
      expect.anything(),
      expect.any(AbortSignal),
    );
    expect(result.preprintDoi).toBe(doi);
  });

  it.each(ACCEPTED_BARE_DOIS)(
    'biorxiv_get_fulltext passes %s through at the latest version',
    async (doi) => {
      mockGetDetails.mockResolvedValue([
        { doi, version: '1', server: 'biorxiv' },
        { doi, version: '2', server: 'biorxiv' },
      ]);
      mockFetchFullText.mockResolvedValue({
        kind: 'article',
        contentFormat: 'html-markdown',
        markdown: 'Body text.',
        sourceUrl: `https://www.biorxiv.org/content/${doi}v2.full`,
      });
      const ctx = createMockContext({ errors: biorxivGetFulltextTool.errors });
      const input = biorxivGetFulltextTool.input.parse({ doi, server: 'biorxiv' });
      const result = await biorxivGetFulltextTool.handler(input, ctx);
      expect(mockGetDetails).toHaveBeenCalledWith(
        doi,
        'biorxiv',
        expect.any(Number),
        expect.anything(),
        expect.any(AbortSignal),
      );
      expect(mockFetchFullText).toHaveBeenCalledWith(
        'biorxiv',
        doi,
        '2',
        expect.any(Number),
        expect.anything(),
        undefined,
        true,
      );
      expect(result.doi).toBe(doi);
      expect(result.version).toBe('2');
    },
  );
});

describe('DOI input — unparseable input is still rejected before any API call', () => {
  const INVALID = ['bad-doi', '10notadoi', 'not-a-doi; DROP TABLE preprints;--'];

  beforeEach(() => {
    mockGetDetails.mockReset();
    mockGetPublishedVersion.mockReset();
  });

  it.each(INVALID)('biorxiv_get_published_version rejects %s', async (doi) => {
    const ctx = createMockContext({ errors: biorxivGetPublishedVersionTool.errors });
    const input = biorxivGetPublishedVersionTool.input.parse({ doi });
    const err = await rejection(biorxivGetPublishedVersionTool.handler(input, ctx));
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_doi_format' },
    });
    expect(mockGetPublishedVersion).not.toHaveBeenCalled();
  });

  it.each(INVALID)('biorxiv_get_fulltext rejects %s', async (doi) => {
    const ctx = createMockContext({ errors: biorxivGetFulltextTool.errors });
    const input = biorxivGetFulltextTool.input.parse({ doi });
    const err = await rejection(biorxivGetFulltextTool.handler(input, ctx));
    expect(err).toMatchObject({ data: { reason: 'invalid_doi_format' } });
    expect(mockGetDetails).not.toHaveBeenCalled();
  });

  it.each(INVALID)('biorxiv_get_preprint routes %s to failed[]', async (doi) => {
    mockGetDetails.mockResolvedValue([{ doi: '10.1101/2024.01.15.575123', version: '1' }]);
    const ctx = createMockContext({ errors: biorxivGetPreprintTool.errors });
    const input = biorxivGetPreprintTool.input.parse({
      dois: ['10.1101/2024.01.15.575123', doi],
      server: 'biorxiv',
    });
    const result = await biorxivGetPreprintTool.handler(input, ctx);
    expect(result.failed).toEqual([expect.objectContaining({ doi, reason: 'invalid_doi_format' })]);
    expect(mockGetDetails).toHaveBeenCalledTimes(1);
  });
});

const BARE = '10.64898/2026.03.11.711201';

/** Pasted forms of one preprint, each of which must reach the service as {@link BARE}. */
const PASTED_FORMS = [
  `${BARE}v2`,
  `https://doi.org/${BARE}`,
  `http://dx.doi.org/${BARE}`,
  `https://dx.doi.org/${BARE}`,
  `doi:${BARE}`,
  `DOI: ${BARE}`,
  `https://www.biorxiv.org/content/${BARE}v2`,
  `https://www.biorxiv.org/content/${BARE}v2.full`,
  `https://www.biorxiv.org/content/${BARE}v2.full.pdf`,
  `https://www.medrxiv.org/content/${BARE}v1.full?versioned=true`,
  `biorxiv.org/content/${BARE}.full`,
  `  ${BARE}  `,
];

describe('DOI input — pasted forms normalize to the bare DOI', () => {
  beforeEach(() => {
    mockGetDetails.mockReset();
    mockGetPublishedVersion.mockReset();
    mockFetchFullText.mockReset();
  });

  it('biorxiv_get_preprint reads every pasted form as the bare DOI, looked up once', async () => {
    mockGetDetails.mockResolvedValue([{ doi: BARE, version: '2', server: 'biorxiv' }]);
    const ctx = createMockContext({ errors: biorxivGetPreprintTool.errors });
    const input = biorxivGetPreprintTool.input.parse({ dois: PASTED_FORMS, server: 'biorxiv' });
    const result = await biorxivGetPreprintTool.handler(input, ctx);
    expect(result.failed).toEqual([]);
    expect(result.unprocessed).toEqual([]);
    expect(result.preprints.map((p) => p.doi)).toEqual([BARE]);
    expect(mockGetDetails).toHaveBeenCalledTimes(1);
    expect(mockGetDetails.mock.calls[0]?.[0]).toBe(BARE);
  });

  it.each(PASTED_FORMS)('biorxiv_get_published_version resolves %s', async (doi) => {
    mockGetPublishedVersion.mockResolvedValue({ preprintDoi: BARE, publishedDoi: '10.1000/x' });
    const ctx = createMockContext({ errors: biorxivGetPublishedVersionTool.errors });
    const input = biorxivGetPublishedVersionTool.input.parse({ doi, server: 'biorxiv' });
    const result = await biorxivGetPublishedVersionTool.handler(input, ctx);
    expect(mockGetPublishedVersion).toHaveBeenCalledWith(
      BARE,
      'biorxiv',
      expect.any(Number),
      expect.anything(),
      expect.any(AbortSignal),
    );
    expect(result.preprintDoi).toBe(BARE);
  });

  it('keeps an invalid DOI in failed[] under the text the caller sent', async () => {
    const ctx = createMockContext({ errors: biorxivGetPreprintTool.errors });
    const input = biorxivGetPreprintTool.input.parse({ dois: ['https://doi.org/'] });
    const err = await rejection(biorxivGetPreprintTool.handler(input, ctx));
    expect(err).toMatchObject({ data: { reason: 'invalid_doi_format' } });
    expect(err.message).toContain('https://doi.org/');
    expect(mockGetDetails).not.toHaveBeenCalled();
  });
});

describe('biorxiv_get_fulltext — requested version', () => {
  const REVISIONS = [
    { doi: BARE, version: '1', server: 'biorxiv' },
    { doi: BARE, version: '2', server: 'biorxiv' },
    { doi: BARE, version: '3', server: 'biorxiv' },
  ];

  beforeEach(() => {
    mockGetDetails.mockReset();
    mockFetchFullText.mockReset();
    mockGetDetails.mockImplementation((_doi: string, server: string) =>
      Promise.resolve(server === 'biorxiv' ? REVISIONS : []),
    );
    mockFetchFullText.mockImplementation((server: string, doi: string, version: string) =>
      Promise.resolve({
        kind: 'article',
        contentFormat: 'html-markdown',
        markdown: 'Body text of the article.',
        sourceUrl: `https://www.${server}.org/content/${doi}v${version}.full`,
      }),
    );
  });

  async function run(args: Record<string, unknown>) {
    const ctx = createMockContext({ errors: biorxivGetFulltextTool.errors });
    return biorxivGetFulltextTool.handler(biorxivGetFulltextTool.input.parse(args), ctx);
  }

  it('reads the latest revision for a bare DOI', async () => {
    const result = await run({ doi: BARE });
    expect(result.version).toBe('3');
    expect(mockFetchFullText).toHaveBeenCalledWith(
      'biorxiv',
      BARE,
      '3',
      expect.any(Number),
      expect.anything(),
      undefined,
      true,
    );
  });

  it('honors a vN suffix as the requested version, resolving the bare DOI', async () => {
    const result = await run({ doi: `${BARE}v2` });
    expect(mockGetDetails).toHaveBeenCalledWith(
      BARE,
      'biorxiv',
      expect.any(Number),
      expect.anything(),
      expect.any(AbortSignal),
    );
    expect(mockFetchFullText).toHaveBeenCalledWith(
      'biorxiv',
      BARE,
      '2',
      expect.any(Number),
      expect.anything(),
      undefined,
      true,
    );
    expect(result).toMatchObject({ doi: BARE, version: '2' });
    expect(result.sourceUrl).toContain(`${BARE}v2.full`);
  });

  it('honors the version in a pasted article URL', async () => {
    const result = await run({ doi: `https://www.biorxiv.org/content/${BARE}v1.full.pdf` });
    expect(result.version).toBe('1');
  });

  it('honors an explicit version input', async () => {
    const result = await run({ doi: BARE, version: 2 });
    expect(result.version).toBe('2');
    expect(mockFetchFullText).toHaveBeenCalledWith(
      'biorxiv',
      BARE,
      '2',
      expect.any(Number),
      expect.anything(),
      undefined,
      true,
    );
  });

  it('accepts a vN suffix and version input that agree', async () => {
    const result = await run({ doi: `${BARE}v2`, version: 2 });
    expect(result.version).toBe('2');
  });

  it('rejects a vN suffix that disagrees with the version input, before any API call', async () => {
    const err = await rejection(run({ doi: `${BARE}v2`, version: 3 }));
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'version_conflict', doiVersion: '2', version: 3 },
    });
    expect(err.message).toContain('v2');
    expect(err.message).toContain('3');
    expect(mockGetDetails).not.toHaveBeenCalled();
  });

  it('raises version_not_found for a version the preprint does not have, listing the ones it does', async () => {
    const err = await rejection(run({ doi: `${BARE}v7` }));
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'version_not_found', version: '7', availableVersions: ['1', '2', '3'] },
    });
    expect(err.message).toContain('1, 2, 3');
    expect(mockFetchFullText).not.toHaveBeenCalled();
  });

  it('keeps the requested version in the next-chunk prompt so paging stays on it', async () => {
    mockFetchFullText.mockResolvedValue({
      kind: 'article',
      contentFormat: 'html-markdown',
      markdown: 'x'.repeat(120),
      sourceUrl: `https://www.biorxiv.org/content/${BARE}v1.full`,
    });
    const ctx = createMockContext({ errors: biorxivGetFulltextTool.errors });
    const input = biorxivGetFulltextTool.input.parse({ doi: BARE, version: 1, limit: 50 });
    const result = await biorxivGetFulltextTool.handler(input, ctx);
    const text = (biorxivGetFulltextTool.format!(result)[0] as { text: string }).text;
    expect(text).toContain(`doi=${BARE}, version=1, offset=50`);
  });

  it('rejects a version below 1 at schema parse time', () => {
    expect(() => biorxivGetFulltextTool.input.parse({ doi: BARE, version: 0 })).toThrow();
  });

  // ── Both client surfaces ────────────────────────────────────────────────────

  const contract = (args: Record<string, unknown>) =>
    runToolContract(biorxivGetFulltextTool, args as never, {
      context: { errors: biorxivGetFulltextTool.errors },
    });
  const textOf = (result: Awaited<ReturnType<typeof contract>>) =>
    result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');

  it('carries a suffix-requested version on structuredContent and content[]', async () => {
    const result = await contract({ doi: `https://www.biorxiv.org/content/${BARE}v2.full` });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ doi: BARE, version: '2' });
    const text = textOf(result);
    expect(text).toContain(`**DOI:** ${BARE} | **Server:** biorxiv | **Version:** v2`);
    expect(text).toContain(`${BARE}v2.full`);
  });

  it.each([`${BARE}.v2`, `${BARE}.full.v2`])(
    'reads the dotted revision in %s as the requested version, never the latest',
    async (doi) => {
      const result = await contract({ doi });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ doi: BARE, version: '2' });
      expect(textOf(result)).toContain(`**DOI:** ${BARE} | **Server:** biorxiv | **Version:** v2`);
      expect(mockFetchFullText).toHaveBeenCalledWith(
        'biorxiv',
        BARE,
        '2',
        expect.any(Number),
        expect.anything(),
        undefined,
        true,
      );
    },
  );

  it('renders version_conflict with its recovery on both surfaces', async () => {
    const result = await contract({ doi: `${BARE}v2`, version: 3 });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'version_conflict' } },
    });
    expect(envelopeHint(result)).toBe(
      'Name the version once — drop the vN suffix from the DOI or the version input — or make the two agree.',
    );
    const text = textOf(result);
    expect(text).toContain(envelopeHint(result));
    expect(text).toContain('Recovery:');
    expect(text).toContain('(reason version_conflict)');
  });

  it('renders version_not_found with the available versions on both surfaces', async () => {
    const result = await contract({ doi: BARE, version: 9 });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'version_not_found', availableVersions: ['1', '2', '3'] },
      },
    });
    expect(envelopeHint(result)).toMatch(/latest/);
    const text = textOf(result);
    expect(text).toContain('available versions: 1, 2, 3');
    expect(text).toContain('(reason version_not_found)');
  });
});

describe('biorxiv_get_preprint — pasted forms on both client surfaces', () => {
  beforeEach(() => {
    mockGetDetails.mockReset();
    mockGetDetails.mockImplementation((doi: string, server: string) =>
      Promise.resolve(server === 'biorxiv' ? [{ doi, version: '2', server: 'biorxiv' }] : []),
    );
  });

  it('reports the bare DOI for a pasted URL and the raw text for an unparseable one', async () => {
    const result = await runToolContract(
      biorxivGetPreprintTool,
      { dois: [`https://doi.org/${BARE}`, 'doi:'] } as never,
      { context: { errors: biorxivGetPreprintTool.errors } },
    );
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      preprints: [{ doi: BARE }],
      failed: [{ doi: 'doi:', reason: 'invalid_doi_format' }],
    });
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain(`**DOI:** ${BARE}`);
    expect(text).not.toContain('https://doi.org/');
    expect(text).toContain('**doi:**: Invalid DOI format');
  });
});

describe('biorxiv_get_preprint — an unrecognized suffix is looked up as sent', () => {
  const HELD = '10.1101/2024.04.30.591818';
  const TYPO = `${HELD}.typo`;
  const SUPPLEMENT = `${HELD}.supplement1`;

  beforeEach(() => {
    mockGetDetails.mockReset();
    // Only the bare DOI is on record; api.biorxiv.org answers either suffixed
    // form with "DOI not recognizable" and an empty collection.
    mockGetDetails.mockImplementation((doi: string, server: string) =>
      Promise.resolve(
        doi === HELD && server === 'biorxiv' ? [{ doi, version: '1', server: 'biorxiv' }] : [],
      ),
    );
  });

  const contract = (dois: string[]) =>
    runToolContract(biorxivGetPreprintTool, { dois } as never, {
      context: { errors: biorxivGetPreprintTool.errors },
    });
  const textOf = (result: Awaited<ReturnType<typeof contract>>) =>
    result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');

  it('fails doi_not_found naming both inputs when neither resolves', async () => {
    const result = await contract([TYPO, SUPPLEMENT]);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        message: `None of the requested DOIs were found: ${TYPO}, ${SUPPLEMENT}`,
        data: { reason: 'doi_not_found' },
      },
    });
    const text = textOf(result);
    expect(text).toContain(`${TYPO}, ${SUPPLEMENT}`);
    expect(text).toContain('(reason doi_not_found');
    expect(text).toContain('Kept the unrecognized suffix ".typo"');
    expect(text).toContain('Kept the unrecognized suffix ".supplement1"');
    expect(mockGetDetails.mock.calls.map(([doi]) => doi)).toEqual([
      TYPO,
      TYPO,
      SUPPLEMENT,
      SUPPLEMENT,
    ]);
  });

  it('reports each as its own not_found entry beside a DOI that resolves', async () => {
    const result = await contract([HELD, TYPO, SUPPLEMENT]);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      preprints: [{ doi: HELD }],
      failed: [
        {
          doi: TYPO,
          reason: 'not_found',
          retryable: false,
          error: expect.stringContaining('".typo"'),
        },
        {
          doi: SUPPLEMENT,
          reason: 'not_found',
          retryable: false,
          error: expect.stringContaining('".supplement1"'),
        },
      ],
      unprocessed: [],
    });
    const text = textOf(result);
    expect(text).toContain(`- **${TYPO}**: Not found on bioRxiv or medRxiv.`);
    expect(text).toContain(`- **${SUPPLEMENT}**: Not found on bioRxiv or medRxiv.`);
    expect(text).toContain('Kept the unrecognized suffix ".typo"');
    expect(text).toContain('Kept the unrecognized suffix ".supplement1"');
    expect(text).toContain('(not_found, retryable: false)');
  });

  it('adds the same diagnosis to full-text confirmed misses on both surfaces', async () => {
    const result = await runToolContract(biorxivGetFulltextTool, { doi: TYPO, server: 'biorxiv' });
    const hint = 'Kept the unrecognized suffix ".typo"';
    expect(result.structuredContent).toMatchObject({
      error: {
        data: { reason: 'doi_not_found', recovery: { hint: expect.stringContaining(hint) } },
      },
    });
    expect(textOf(result)).toContain(hint);
    expect(textOf(result)).toContain('Retry with server="both"');
    expect(mockGetDetails).toHaveBeenCalledTimes(1);
  });
});

describe('canonical early article URLs', () => {
  const MED_ID = '2026.08.12.26360302';
  const MED_DOI = `10.64898/${MED_ID}`;
  const MED_EARLY = `https://www.medrxiv.org/content/medrxiv/early/2026/08/17/${MED_ID}`;
  const BIO_ID = '2024.04.30.591818';
  const BIO_DOI = `10.1101/${BIO_ID}`;
  const BIO_EARLY = `https://www.biorxiv.org/content/biorxiv/early/2024/05/01/${BIO_ID}`;
  const head = vi.fn<typeof fetch>();
  const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('\n');

  beforeEach(() => {
    mockGetDetails.mockReset();
    mockGetPublishedVersion.mockReset();
    mockFetchFullText.mockReset();
    head.mockReset();
    vi.stubGlobal('fetch', head);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetServerConfig();
  });

  it('reads the medRxiv canonical redirect revision despite the details dates', async () => {
    head.mockResolvedValueOnce(
      new Response(null, { status: 301, headers: { location: `/content/${MED_DOI}v2` } }),
    );
    mockGetDetails.mockResolvedValue([
      { doi: MED_DOI, version: '1', date: '2026-08-17', server: 'medrxiv' },
      { doi: MED_DOI, version: '2', date: '2026-08-20', server: 'medrxiv' },
      { doi: MED_DOI, version: '3', date: '2026-08-21', server: 'medrxiv' },
    ]);
    mockFetchFullText.mockResolvedValue({
      kind: 'article',
      contentFormat: 'html-markdown',
      markdown: 'Body text.',
      sourceUrl: `https://www.medrxiv.org/content/${MED_DOI}v2.full`,
    });

    const result = await runToolContract(biorxivGetFulltextTool, {
      doi: `${MED_EARLY}.FULL.PDF/?from=citation#page=2`,
    });
    expect(result.structuredContent).toMatchObject({
      doi: MED_DOI,
      server: 'medrxiv',
      version: '2',
    });
    expect(textOf(result)).toContain('**Version:** v2');
    expect(head).toHaveBeenCalledExactlyOnceWith(
      MED_EARLY,
      expect.objectContaining({ method: 'HEAD', redirect: 'manual' }),
    );
    expect(mockGetDetails.mock.calls.map(([doi, server]) => [doi, server])).toEqual([
      [MED_DOI, 'medrxiv'],
    ]);
  });

  it('resolves a blocked bioRxiv article route from the exact PDF and one revision', async () => {
    head
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(
        new Response(null, { headers: { 'content-type': 'application/pdf' } }),
      );
    mockGetDetails.mockImplementation(async (doi: string) =>
      doi === BIO_DOI ? [{ doi, version: '1', server: 'biorxiv' }] : [],
    );
    const result = await runToolContract(biorxivGetPreprintTool, {
      dois: [`${BIO_EARLY}.full.pdf`, BIO_DOI],
    });

    expect(result.structuredContent).toMatchObject({
      preprints: [{ doi: BIO_DOI, revisions: [{ version: '1' }] }],
      failed: [],
    });
    expect(textOf(result)).toContain(BIO_DOI);
    expect(head.mock.calls.map(([url]) => url)).toEqual([BIO_EARLY, `${BIO_EARLY}.full.pdf`]);
  });

  it('looks up publication by the server and canonical DOI in the redirect', async () => {
    head.mockResolvedValueOnce(
      new Response(null, { status: 301, headers: { location: `/content/${MED_DOI}v2` } }),
    );
    mockGetPublishedVersion.mockResolvedValue({ preprintDoi: MED_DOI, publishedDoi: '10.1000/x' });
    const result = await runToolContract(biorxivGetPublishedVersionTool, { doi: MED_EARLY });

    expect(result.structuredContent).toMatchObject({ preprintDoi: MED_DOI, server: 'medrxiv' });
    expect(textOf(result)).toContain('10.1000/x');
    expect(mockGetPublishedVersion.mock.calls.map(([doi, server]) => [doi, server])).toEqual([
      [MED_DOI, 'medrxiv'],
    ]);
    expect(mockGetDetails).not.toHaveBeenCalled();
  });

  it.each(['crosswalk', 'details'])(
    'reports an inconsistent %s answer without claiming the API never answered',
    async (source) => {
      head.mockResolvedValueOnce(
        new Response(null, { status: 301, headers: { location: `/content/${MED_DOI}v2` } }),
      );
      if (source === 'crosswalk')
        mockGetPublishedVersion.mockResolvedValue({ preprintDoi: BIO_DOI });
      else mockGetDetails.mockResolvedValue([{ doi: BIO_DOI, version: '1' }]);
      const result = await runToolContract(biorxivGetPublishedVersionTool, { doi: MED_EARLY });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'upstream_unavailable', retryable: true } },
      });
      expect(envelopeHint(result)).toMatch(/retry/i);
      expect(envelopeHint(result)).not.toContain('did not answer');
      expect(textOf(result)).not.toContain('did not answer');
    },
  );

  it('validates the configured origin and its path prefix with a legacy numeric DOI', async () => {
    vi.stubEnv('BIORXIV_WEB_BASE_URL', 'https://publisher.example/mirror');
    resetServerConfig();
    const doi = '10.1101/049882';
    head.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: `/mirror/content/${doi}v2` },
      }),
    );
    mockGetDetails.mockResolvedValue([{ doi, version: '2', server: 'biorxiv' }]);
    const result = await runToolContract(biorxivGetPreprintTool, {
      dois: ['biorxiv.org/content/biorxiv/early/2016/08/10/049882.full.V2'],
    });

    expect(result.structuredContent).toMatchObject({ preprints: [{ doi }] });
    expect(head).toHaveBeenCalledExactlyOnceWith(
      'https://publisher.example/mirror/content/biorxiv/early/2016/08/10/049882',
      expect.objectContaining({ redirect: 'manual' }),
    );
  });

  it.each([
    'https://www.biorxiv.org/content/medrxiv/early/2026/08/17/2026.08.12.26360302',
    'https://www.medrxiv.org/content/medrxiv/early/2026/02/30/2026.08.12.26360302',
    `${MED_EARLY}v1.full.v2`,
    `${MED_EARLY}.typo`,
  ])('rejects an invalid early reference without I/O (%s)', async (doi) => {
    const result = await runToolContract(biorxivGetPreprintTool, { dois: [doi] });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_doi_format' } },
    });
    expect(head).not.toHaveBeenCalled();
  });

  it('reports a valid early link outside the selected scope without a network request', async () => {
    const result = await runToolContract(biorxivGetPreprintTool, {
      dois: [MED_EARLY],
      server: 'biorxiv',
    });
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'doi_not_found',
          recovery: { hint: expect.stringContaining('server="medrxiv"') },
        },
      },
    });
    expect(textOf(result)).toContain('server="medrxiv"');
    expect(head).not.toHaveBeenCalled();
  });

  it.each([
    `https://publisher.example/content/${MED_DOI}v2`,
    `/content/${MED_DOI}`,
    '/content/10.64898/2026.08.12.26999999v2',
  ])('leaves untrusted or ambiguous redirects unresolved (%s)', async (location) => {
    head.mockResolvedValueOnce(new Response(null, { status: 301, headers: { location } }));
    const result = await runToolContract(biorxivGetPublishedVersionTool, { doi: MED_EARLY });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_unavailable' } },
    });
    expect(textOf(result)).toContain('includes the DOI and revision');
    expect(head).toHaveBeenCalledTimes(1);
    expect(mockGetPublishedVersion).not.toHaveBeenCalled();
  });

  it('keeps failed prefix verification retryable even when the other prefix matches', async () => {
    head
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(
        new Response(null, { headers: { 'content-type': 'application/pdf' } }),
      );
    mockGetDetails
      .mockResolvedValueOnce([{ doi: BIO_DOI, version: '1' }])
      .mockRejectedValueOnce(new Error('details unavailable'));
    const result = await runToolContract(biorxivGetFulltextTool, { doi: BIO_EARLY });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_unavailable', retryable: true } },
    });
    expect(mockFetchFullText).not.toHaveBeenCalled();
  });

  it('distinguishes a blocked article and missing PDF from confirmed absence', async () => {
    head
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    const result = await runToolContract(biorxivGetFulltextTool, { doi: BIO_EARLY });
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'early_doi_unresolved',
          retryable: false,
          recovery: { hint: expect.stringContaining('includes the DOI and revision') },
        },
      },
    });
    expect(textOf(result)).toContain('includes the DOI and revision');
    expect(mockGetDetails).not.toHaveBeenCalled();
    expect(mockFetchFullText).not.toHaveBeenCalled();
  });

  it('retries both transient HEAD failures without following redirects', async () => {
    head
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(
        new Response(null, { headers: { 'content-type': 'application/pdf' } }),
      );
    mockGetDetails.mockImplementation(async (doi: string) =>
      doi === BIO_DOI ? [{ doi, version: '1', server: 'biorxiv' }] : [],
    );
    vi.useFakeTimers();
    try {
      const pending = runToolContract(biorxivGetPreprintTool, { dois: [BIO_EARLY] });
      await vi.advanceTimersByTimeAsync(5000);
      const result = await pending;
      expect(result.structuredContent).toMatchObject({ preprints: [{ doi: BIO_DOI }] });
      expect(textOf(result)).toContain(BIO_DOI);
      expect(head.mock.calls.map(([url]) => url)).toEqual([
        BIO_EARLY,
        BIO_EARLY,
        `${BIO_EARLY}.full.pdf`,
        `${BIO_EARLY}.full.pdf`,
      ]);
      for (const [, init] of head.mock.calls)
        expect(init).toMatchObject({ method: 'HEAD', redirect: 'manual' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks for a DOI when both prefixes match a dated publication lookup', async () => {
    head
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(
        new Response(null, { headers: { 'content-type': 'application/pdf' } }),
      );
    mockGetDetails.mockImplementation(async (doi: string) => [{ doi, version: '1' }]);
    const result = await runToolContract(biorxivGetPublishedVersionTool, { doi: MED_EARLY });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'early_doi_unresolved', retryable: false } },
    });
    expect(textOf(result)).toContain('includes the DOI and revision');
    expect(mockGetPublishedVersion).not.toHaveBeenCalled();
  });

  it('preserves unresolved dated URLs beside successful DOIs', async () => {
    head
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    mockGetDetails.mockResolvedValue([{ doi: BIO_DOI, version: '1', server: 'biorxiv' }]);
    const result = await runToolContract(biorxivGetPreprintTool, { dois: [MED_EARLY, BIO_DOI] });
    expect(result.structuredContent).toMatchObject({
      preprints: [{ doi: BIO_DOI }],
      failed: [
        {
          doi: MED_EARLY,
          reason: 'early_doi_unresolved',
          retryable: false,
          error: expect.stringContaining('includes the DOI and revision'),
        },
      ],
    });
    expect(textOf(result)).toContain('includes the DOI and revision');
    expect(textOf(result)).toContain('early_doi_unresolved, retryable: false');
  });

  it.each([429, 503])(
    'names unresolved links separately from retryable failures (%i)',
    async (status) => {
      head.mockImplementation(async (url) => {
        if (String(url) === MED_EARLY)
          return new Response(null, { status, headers: { 'retry-after': '90' } });
        return new Response(null, { status: String(url) === BIO_EARLY ? 403 : 404 });
      });
      const result = await runToolContract(biorxivGetPreprintTool, {
        dois: [MED_EARLY, BIO_EARLY],
      });
      expect(result.structuredContent).toMatchObject({
        error: {
          message: expect.stringContaining(BIO_EARLY),
          data: {
            reason: status === 429 ? 'rate_limited' : 'upstream_unavailable',
            retryable: true,
          },
        },
      });
      expect(textOf(result)).toContain(BIO_EARLY);
      expect(textOf(result)).toContain('includes the DOI and revision');
      if (status === 429) expect(textOf(result)).toContain('90 seconds');
    },
  );

  it('does not infer a version from the PDF date when two revisions are on record', async () => {
    head
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(
        new Response(null, { headers: { 'content-type': 'application/pdf' } }),
      );
    mockGetDetails.mockImplementation(async (doi: string) =>
      doi === BIO_DOI
        ? [
            { doi, version: '1', date: '2024-05-01' },
            { doi, version: '2', date: '2024-06-10' },
          ]
        : [],
    );
    const result = await runToolContract(biorxivGetPreprintTool, { dois: [BIO_EARLY] });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'early_doi_unresolved', retryable: false } },
    });
    expect(textOf(result)).toContain('includes the DOI and revision');
    expect(mockGetDetails).toHaveBeenCalledTimes(2);
  });

  it('honors a PDF retry delay and stops immediately on its subsequent rate limit', async () => {
    head
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'retry-after': '3' } }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '9' } }));
    vi.useFakeTimers();
    try {
      const pending = runToolContract(biorxivGetPublishedVersionTool, { doi: MED_EARLY });
      await vi.advanceTimersByTimeAsync(2999);
      expect(head).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'rate_limited', retryAfter: 9 } },
      });
      expect(textOf(result)).toContain('9 seconds');
      expect(head).toHaveBeenCalledTimes(3);
      expect(mockGetDetails).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps exhausted article retries distinct from inconclusive evidence', async () => {
    head.mockImplementation(async () => new Response(null, { status: 503 }));
    vi.useFakeTimers();
    try {
      const pending = runToolContract(biorxivGetPreprintTool, { dois: [BIO_EARLY] });
      await vi.advanceTimersByTimeAsync(10000);
      const result = await pending;
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'upstream_unavailable', retryable: true } },
      });
      expect(textOf(result)).toContain('retryable');
      expect(envelopeHint(result)).toMatch(/retry/i);
      expect(envelopeHint(result)).not.toContain('api.biorxiv.org');
      expect(textOf(result)).not.toContain('api.biorxiv.org');
      expect(mockGetDetails).not.toHaveBeenCalled();
      expect(head.mock.calls.map(([url]) => url)).toEqual(Array(4).fill(BIO_EARLY));
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports 429 with its wait, without probing the PDF or details', async () => {
    head.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { 'retry-after': '30' } }),
    );
    const result = await runToolContract(biorxivGetPreprintTool, { dois: [MED_EARLY] });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'rate_limited', retryAfter: 30 } },
    });
    expect(textOf(result)).toContain('30 seconds');
    expect(head).toHaveBeenCalledTimes(1);
    expect(mockGetDetails).not.toHaveBeenCalled();
  });

  it('classifies two publisher 404s as a confirmed miss', async () => {
    head.mockResolvedValue(new Response(null, { status: 404 }));
    const result = await runToolContract(biorxivGetPreprintTool, { dois: [MED_EARLY] });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'doi_not_found' } },
    });
    expect(textOf(result)).toContain('includes the DOI and revision');
    expect(head).toHaveBeenCalledTimes(2);
    expect(mockGetDetails).not.toHaveBeenCalled();
  });

  it('rejects a version option that conflicts with the linked revision', async () => {
    head.mockResolvedValueOnce(
      new Response(null, { status: 301, headers: { location: `/content/${MED_DOI}v2` } }),
    );
    const result = await runToolContract(biorxivGetFulltextTool, { doi: MED_EARLY, version: 1 });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'version_conflict', doiVersion: '2', version: 1 } },
    });
    expect(textOf(result)).toContain('version v2');
    expect(mockGetDetails).not.toHaveBeenCalled();
  });

  it('stops the publisher request on caller cancellation', async () => {
    const controller = new AbortController();
    const cancelled = new Error('cancelled by caller');
    head.mockImplementationOnce(async (_url, init) => {
      controller.abort(cancelled);
      init?.signal?.throwIfAborted();
      throw new Error('Expected an aborted publisher request');
    });
    const result = await runToolContract(
      biorxivGetPreprintTool,
      { dois: [MED_EARLY] },
      {
        context: { signal: controller.signal },
      },
    );
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled, message: cancelled.message },
    });
    expect(head).toHaveBeenCalledTimes(1);
    expect(mockGetDetails).not.toHaveBeenCalled();
  });

  it('checks only the first ten references at the 200-input boundary and preserves the remainder', async () => {
    head.mockResolvedValue(new Response(null, { status: 404 }));
    const dois = Array.from(
      { length: 200 },
      (_, offset) =>
        `https://www.medrxiv.org/content/medrxiv/early/2026/08/17/${100000 + offset}.full.pdf?citation=1`,
    );
    const result = await runToolContract(biorxivGetPreprintTool, { dois });
    expect(result.structuredContent).toMatchObject({ preprints: [], unprocessed: dois.slice(10) });
    expect(textOf(result)).toContain(dois[199]);
    expect(head).toHaveBeenCalledTimes(20);
  });
});
