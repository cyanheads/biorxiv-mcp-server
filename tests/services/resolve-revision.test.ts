/**
 * @fileoverview Confirm revision-specific metadata through the full-text entry point.
 * @module tests/services/resolve-revision.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { expect, it, vi } from 'vitest';
import { biorxivGetFulltextTool as tool } from '@/mcp-server/tools/definitions/biorxiv-get-fulltext.tool.js';

const doi = '10.64898/2026.05.12.724527';
const fetchFullText = vi.fn();
vi.mock('@/services/biorxiv/biorxiv-service.js', () => ({
  getBiorxivApiService: () => ({
    getDetails: async () =>
      ['1', '2', '3'].map((version) => ({
        doi,
        version,
        jatsxmlUrl: `https://www.biorxiv.org/content/${doi}v${version}.full.xml`,
      })),
  }),
}));
vi.mock('@/services/biorxiv-fulltext/biorxiv-fulltext-service.js', () => ({
  getBiorxivFullTextService: () => ({ fetchFullText }),
}));

it('selects the middle revision’s XML when the PDF link and version agree', async () => {
  fetchFullText.mockResolvedValue({
    kind: 'article',
    markdown: 'Body',
    contentFormat: 'html-markdown',
    sourceUrl: 'https://www.biorxiv.org',
  });
  const args = tool.input.parse({
    doi: `https://www.biorxiv.org/content/${doi}v2.full.pdf`,
    version: 2,
  });
  await tool.handler(args, createMockContext({ errors: tool.errors }));
  expect(fetchFullText.mock.calls[0]).toEqual(
    expect.arrayContaining([doi, '2', `https://www.biorxiv.org/content/${doi}v2.full.xml`]),
  );
});
