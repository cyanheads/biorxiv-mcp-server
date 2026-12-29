/**
 * @fileoverview Bounded publisher PDF retrieval for article extraction and local saves.
 * @module services/download-pdf
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { defaultIsTransient, fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import type { BiorxivServer, PreprintRevision } from './biorxiv/types.js';
import { readBoundedResponse } from './read-bounded-response.js';
import {
  type CallDeadline,
  parseRetryAfterSeconds,
  remainingBudgetMs,
  retryWithinBudget,
  SERVER_VERSION,
} from './shared.js';

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECTS = [301, 302, 303, 307, 308];

/** Only a complete publisher response can be parsed or written. */
export type PdfDownload =
  | { kind: 'pdf'; bytes: Uint8Array; sourceUrl: string }
  | {
      kind: 'unavailable';
      reason:
        | 'refused'
        | 'missing'
        | 'redirect'
        | 'too_large'
        | 'invalid'
        | 'rate_limited'
        | 'upstream_unavailable';
      detail: string;
      sourceUrl: string;
      retryAfter?: number;
    };

/** A default HTML version without a numbered metadata row cannot identify a PDF. */
export function isNumberedRevision(
  revision: PreprintRevision | undefined,
): revision is PreprintRevision & { version: string } {
  return revision?.version !== undefined && /^[1-9]\d*$/.test(revision.version);
}

/** Build the publisher link from the confirmed DOI and numbered revision. */
export function pdfUrl(server: BiorxivServer, doi: string, version: string): string {
  const config = getServerConfig();
  const base = new URL(server === 'biorxiv' ? config.biorxivWebBaseUrl : config.medrxivWebBaseUrl);
  const slash = doi.indexOf('/');
  const id = `${encodeURIComponent(doi.slice(0, slash))}/${encodeURIComponent(doi.slice(slash + 1))}`;
  return `${base.origin}${base.pathname.replace(/\/$/, '')}/content/${id}v${encodeURIComponent(version)}.full.pdf`;
}

async function readPdf(response: Response, sourceUrl: string): Promise<PdfDownload> {
  const kind = 'unavailable';
  const oversized = {
    kind,
    sourceUrl,
    reason: 'too_large',
    detail: 'The PDF exceeds the 64 MiB download limit.',
  } as const;
  const bytes = await readBoundedResponse(response, MAX_BYTES);
  if (!bytes) return oversized;
  if (
    response.status !== 200 ||
    !bytes.subarray(0, 5).equals(Buffer.from('%PDF-')) ||
    !bytes.subarray(-1024).includes('%%EOF')
  ) {
    return {
      kind,
      sourceUrl,
      reason: 'invalid',
      detail: 'The publisher did not return a complete PDF.',
    };
  }
  return { kind: 'pdf', bytes, sourceUrl };
}

/** Retry transport failures within the shared budget. Never chase a different revision or retry a 429. */
export async function downloadPdf(
  server: BiorxivServer,
  doi: string,
  version: string,
  deadline: CallDeadline,
  ctx: Context,
): Promise<PdfDownload> {
  ctx.signal.throwIfAborted();
  const sourceUrl = pdfUrl(server, doi, version);
  const source = new URL(sourceUrl);
  const { mailto } = getServerConfig();
  const userAgent = `biorxiv-mcp-server/${SERVER_VERSION}${mailto ? ` (mailto:${mailto})` : ''}`;
  const kind = 'unavailable';
  try {
    const result = await retryWithinBudget<PdfDownload>(
      async ({ signal }) => {
        let current = source;
        for (let hop = 0; ; hop++) {
          try {
            const response = await fetchWithTimeout(
              current,
              Math.min(30_000, remainingBudgetMs(deadline)),
              ctx,
              {
                signal,
                redirect: 'manual',
                headers: { 'User-Agent': userAgent, Accept: 'application/pdf' },
                expectedStatuses: [...REDIRECTS, 401, 403, 404, 410, 429, 451],
                errorHeaders: ['location'],
                errorBodyLimit: 0,
              },
            );
            return await readPdf(response, sourceUrl);
          } catch (error) {
            ctx.signal.throwIfAborted();
            if (!(error instanceof McpError)) throw error;
            const { status, headers, retryAfter } = error.data ?? {};
            if (typeof status !== 'number') throw error;
            if (REDIRECTS.includes(status)) {
              const location =
                headers && typeof headers === 'object' && 'location' in headers && headers.location;
              const target = typeof location === 'string' && URL.parse(location, current);
              if (
                !target ||
                target.username ||
                target.password ||
                target.origin !== source.origin ||
                target.pathname !== source.pathname ||
                hop >= MAX_REDIRECTS
              ) {
                return {
                  kind,
                  sourceUrl,
                  reason: 'redirect',
                  detail: 'The PDF redirect did not resolve safely to this publisher revision.',
                };
              }
              current = target;
              continue;
            }
            if (status === 429) {
              const wait = parseRetryAfterSeconds(retryAfter);
              return {
                kind,
                sourceUrl,
                reason: 'rate_limited',
                detail: 'The publisher rate-limited the PDF download (HTTP 429).',
                ...(wait !== undefined && { retryAfter: wait }),
              };
            }
            if (status === 404 || status === 410)
              return {
                kind,
                sourceUrl,
                reason: 'missing',
                detail: `The publisher has no PDF at this URL (HTTP ${status}).`,
              };
            if (status >= 400 && status < 500 && status !== 408)
              return {
                kind,
                sourceUrl,
                reason: 'refused',
                detail: `The publisher refused the PDF download (HTTP ${status}).`,
              };
            throw error;
          }
        }
      },
      {
        operation: 'Publisher PDF download',
        signal: ctx.signal,
        context: ctx,
        deadline,
        baseDelayMs: 500,
      },
    );
    ctx.signal.throwIfAborted();
    return result;
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (!(error instanceof McpError) || (!defaultIsTransient(error) && !error.data?.status))
      throw error;
    return {
      kind,
      sourceUrl,
      reason: 'upstream_unavailable',
      detail: 'The publisher could not complete the PDF download.',
    };
  }
}
