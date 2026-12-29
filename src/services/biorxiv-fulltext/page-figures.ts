/**
 * @fileoverview Attach only pictures whose Markdown links finish on this page.
 * @module services/biorxiv-fulltext/page-figures
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache, fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { inlineImages, type MarkdownImage, type MarkdownWindow } from 'scholarly-parse';
import { getServerConfig } from '@/config/server-config.js';
import type { BiorxivServer } from '../biorxiv/types.js';
import { readBoundedResponse } from '../read-bounded-response.js';
import { type CallDeadline, escapeMarkdown, remainingBudgetMs, SERVER_VERSION } from '../shared.js';
import { type FullTextFetchResult, getCachedPdf } from './biorxiv-fulltext-service.js';
import { loadPdfImages } from './pdf-worker.js';

type Article = Extract<FullTextFetchResult, { kind: 'article' }>;
interface Figure {
  label: string;
  status: 'attached' | 'rate_limited' | 'unavailable' | 'skipped';
  url: string;
}

// Match the XML input budget for the whole page, including cached pictures.
const PAGE_BYTES = 32 * 1024 * 1024;
const pictures = new BoundedCache<Uint8Array>({
  name: 'fulltext-figures',
  maxBytes: 2 * PAGE_BYTES,
  ttlMs: 3_600_000,
  sizeOf: (bytes) => bytes.byteLength,
});
const redirects = [301, 302, 303, 307, 308];

function hasCredentials(url: URL): boolean {
  if (url.username || url.password) return true;
  for (const key of url.searchParams.keys()) {
    if (/token|auth|key|pass(word)?|signature|secret|credential|^sig$/i.test(key)) return true;
  }
  return false;
}

/**
 * inlineImages checks opening bytes. Reject obvious truncation as well without
 * decoding publisher files. A trailer can precede padding or appended metadata.
 */
function hasImageEnd(bytes: Buffer): boolean {
  switch (bytes[0]) {
    case 0xff:
      return bytes.includes(Buffer.from([0xff, 0xd9]), 3); // JPEG EOI
    case 0x47:
      return bytes.includes(0x3b, 13); // GIF trailer
    case 0x89:
      return bytes.includes(Buffer.from('49454e44ae426082', 'hex'), 33); // PNG IEND + CRC
    case 0x52:
      return bytes.length >= 20 && bytes.readUInt32LE(4) + 8 <= bytes.length; // WebP RIFF
    default:
      return false;
  }
}

async function fetchPicture(
  url: string,
  origin: string,
  maxBytes: number,
  deadline: CallDeadline,
  ctx: Context,
) {
  const { mailto } = getServerConfig();
  const agent = `biorxiv-mcp-server/${SERVER_VERSION}${mailto ? ` (mailto:${mailto})` : ''}`;
  let current = URL.parse(url);
  for (let hop = 0; hop <= 5; hop++) {
    ctx.signal.throwIfAborted();
    const remaining = remainingBudgetMs(deadline);
    if (
      !remaining ||
      !current ||
      current.origin !== origin ||
      hasCredentials(current) ||
      !['https:', 'http:'].includes(current.protocol)
    )
      return;
    try {
      const response = await fetchWithTimeout(current, Math.min(10_000, remaining), ctx, {
        signal: ctx.signal,
        redirect: 'manual',
        headers: { 'User-Agent': agent, Accept: 'image/png,image/jpeg,image/gif,image/webp' },
        expectedStatuses: [...redirects, 403, 404, 429],
        errorHeaders: ['location'],
        errorBodyLimit: 0,
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        return;
      }
      const bytes = await readBoundedResponse(response, maxBytes);
      return bytes && hasImageEnd(bytes) ? bytes : undefined;
    } catch (error) {
      ctx.signal.throwIfAborted();
      if (!(error instanceof McpError)) throw error;
      const failure = error.data as
        | { status?: number; headers?: Record<string, string> }
        | undefined;
      if (failure?.status === 429) return 'rate_limited';
      const location = failure?.headers?.location;
      if (!location || !failure?.status || !redirects.includes(failure.status)) return;
      current = URL.parse(location, current);
    }
  }
  return;
}

/** Keep the original text and offsets intact, even if the publisher cannot serve the pictures. */
export async function pageFigures(
  article: Article,
  revision: { server: BiorxivServer; doi: string; version: string; numbered: boolean },
  window: MarkdownWindow & { includeImages: boolean },
  deadline: CallDeadline,
  ctx: Context,
): Promise<Figure[]> {
  if (!article.markdown.includes('![')) return [];
  const { server, doi, version } = revision;
  const { largeImages, contentFormat, markdown } = article;
  const rows = new Map<string, Figure>();
  const blocked = new Set<string>();
  /**
   * Discover first: inlineImages would otherwise launch four requests before
   * the first 429. PDF references go to a single worker together.
   */
  await inlineImages(
    markdown,
    ({ alt, url }) => {
      const mapped = largeImages && Object.hasOwn(largeImages, url) ? largeImages[url] : undefined;
      // Highwire formulas have empty alt. Unlabelled figures also do, but were
      // recorded before the extractor removed the Highwire figure controls.
      if (contentFormat === 'html-markdown' ? !mapped && !alt : alt === 'formula') return;
      const target = URL.parse(mapped ?? url);
      if (!target || !['https:', 'http:'].includes(target.protocol)) return;
      if (hasCredentials(target)) {
        blocked.add(url);
        target.username = target.password = target.search = target.hash = '';
      }
      rows.set(url, {
        label: alt || 'Figure',
        url: target.href,
        status: window.includeImages ? 'unavailable' : 'skipped',
      });
    },
    window,
  );
  ctx.signal.throwIfAborted();
  if (!window.includeImages || !rows.size) return [...rows.values()];

  const config = getServerConfig();
  const origin = new URL(server === 'biorxiv' ? config.biorxivWebBaseUrl : config.medrxivWebBaseUrl)
    .origin;
  const key = (url: string) => JSON.stringify([ctx.tenantId, server, doi, version, url]);
  const files = new Map<string, Uint8Array>();
  const missing: MarkdownImage[] = [];
  let remaining = PAGE_BYTES;
  let limited = false;
  for (const [link, figure] of rows) {
    ctx.signal.throwIfAborted();
    if (!remaining || !remainingBudgetMs(deadline)) break;
    if (blocked.has(link)) continue;
    let bytes = ctx.tenantId === undefined ? undefined : pictures.get(key(figure.url));
    if (!bytes) {
      if (contentFormat === 'pdf-markdown') {
        missing.push({ url: link, alt: figure.label });
        continue;
      }
      const result = limited
        ? 'rate_limited'
        : await fetchPicture(figure.url, origin, remaining, deadline, ctx);
      if (result === 'rate_limited') {
        limited = true;
        figure.status = 'rate_limited';
        continue;
      }
      bytes = result;
    }
    if (bytes && bytes.length <= remaining) {
      files.set(link, bytes);
      remaining -= bytes.length;
    }
  }

  if (missing.length && remaining && remainingBudgetMs(deadline) && revision.numbered) {
    const pdf = article.pdfBytes ?? (await getCachedPdf(server, doi, version, ctx, deadline));
    if (pdf === 'rate_limited') {
      for (const { url } of missing) {
        const figure = rows.get(url);
        if (figure) figure.status = 'rate_limited';
      }
    } else if (pdf) {
      try {
        const images = await loadPdfImages(pdf, missing, deadline, ctx);
        for (const [index, image] of missing.entries()) {
          const bytes = images[index];
          if (bytes && bytes.length <= remaining) {
            files.set(image.url, bytes);
            remaining -= bytes.length;
          }
        }
      } catch (error) {
        ctx.signal.throwIfAborted();
        if (!(error instanceof McpError)) throw error;
        ctx.log.debug('PDF figure extraction unavailable', { code: error.code });
      }
    }
  }
  ctx.signal.throwIfAborted();
  if (files.size) {
    // Only files that passed the parser's image signature check enter the cache.
    const parts = await inlineImages(markdown, ({ url }) => files.get(url), window);
    for (const part of parts) {
      if (part.type !== 'image') continue;
      const figure = rows.get(part.url);
      const file = files.get(part.url);
      if (!figure || !file) continue;
      if (ctx.tenantId !== undefined) pictures.set(key(figure.url), file);
      figure.status = 'attached';
      ctx.content({ type: 'text', text: escapeMarkdown(figure.label) });
      ctx.content.image(part.data, part.mimeType);
    }
  }
  ctx.signal.throwIfAborted();
  return [...rows.values()];
}
