/**
 * @fileoverview Resolves a publisher's date-based article URL to a DOI and revision
 * without fetching the article body or deriving its version from API dates.
 * @module services/resolve-early-doi
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError, rateLimited, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import type { BiorxivApiService } from './biorxiv/biorxiv-service.js';
import type { BiorxivServer, PreprintRevision } from './biorxiv/types.js';
import {
  BIORXIV_DOI_PREFIXES,
  type CallDeadline,
  type EarlyArticleDoi,
  findRateLimit,
  normalizeDoi,
  parseRetryAfterSeconds,
  retryWithinBudget,
  SERVER_VERSION,
} from './shared.js';

export const EARLY_DOI_RECOVERY =
  'Paste the publisher article URL that includes the DOI and revision, or find the DOI by title with biorxiv_search_preprints.';

type EarlyDoiResolution =
  | { kind: 'unresolved' }
  | { kind: 'not_found'; hint: string }
  | { kind: 'resolved'; doi: string; version: string; revisions?: PreprintRevision[] };

const REDIRECTS = [301, 302, 303, 307, 308];
const HEAD_STATUSES = [...REDIRECTS, 403, 404, 405, 429];

/** A HEAD probe reads only a canonical redirect or PDF presence from the configured publisher. */
async function head(url: string, deadline: CallDeadline, ctx: Context, userAgent: string) {
  ctx.signal.throwIfAborted();
  const response = await retryWithinBudget(
    async ({ signal, remainingMs }) => {
      try {
        return await fetchWithTimeout(url, Math.min(10_000, remainingMs), ctx, {
          method: 'HEAD',
          redirect: 'manual',
          signal,
          headers: { 'User-Agent': userAgent },
          expectedStatuses: HEAD_STATUSES,
          errorHeaders: ['location', 'retry-after'],
        });
      } catch (err) {
        ctx.signal.throwIfAborted();
        // Even expected statuses throw. Read manual redirects locally and surface 429 without retrying.
        const data = err instanceof McpError ? err.data : undefined;
        if (typeof data?.status !== 'number' || !HEAD_STATUSES.includes(data.status)) throw err;
        const headers = new Headers(data.headers as Record<string, string> | undefined);
        return { status: data.status, ok: false, headers };
      }
    },
    {
      operation: 'Early article lookup',
      context: ctx,
      baseDelayMs: 500,
      signal: ctx.signal,
      deadline,
    },
  );
  ctx.signal.throwIfAborted();
  if (response.status === 429) {
    const retryAfter = parseRetryAfterSeconds(response.headers.get('retry-after'));
    throw rateLimited('The publisher rate-limited the early article lookup (HTTP 429).', {
      reason: 'rate_limited',
      ...(retryAfter === undefined ? {} : { retryAfter }),
    });
  }
  return response;
}

/** Resolve the exact publisher URL within the selected server scope and the existing call deadline. */
export async function resolveEarlyDoi(
  early: EarlyArticleDoi,
  scope: BiorxivServer | 'both',
  service: Pick<BiorxivApiService, 'getDetails'>,
  deadline: CallDeadline,
  ctx: Context,
): Promise<EarlyDoiResolution> {
  ctx.signal.throwIfAborted();
  if (scope !== 'both' && scope !== early.server) {
    return {
      kind: 'not_found',
      hint: `This URL names ${early.server}. Set server="${early.server}" or server="both".`,
    };
  }
  const config = getServerConfig();
  const base = early.server === 'biorxiv' ? config.biorxivWebBaseUrl : config.medrxivWebBaseUrl;
  const userAgent = config.mailto
    ? `biorxiv-mcp-server/${SERVER_VERSION} (mailto:${config.mailto})`
    : `biorxiv-mcp-server/${SERVER_VERSION}`;
  const url = `${base.replace(/\/$/, '')}${early.path}`;
  const article = await head(url, deadline, ctx, userAgent);
  const candidates = BIORXIV_DOI_PREFIXES.map((prefix) => `${prefix}${early.manuscriptId}`);
  const miss = { kind: 'not_found', hint: EARLY_DOI_RECOVERY } as const;
  const unresolved = () =>
    serviceUnavailable(
      'The publisher did not establish a canonical DOI and revision for this early article URL.',
    );
  const compatible = (version: string) => early.version === undefined || early.version === version;

  if (REDIRECTS.includes(article.status)) {
    const location = article.headers.get('location');
    if (location) {
      const target = URL.parse(location, url);
      if (!target || target.username || target.password) throw unresolved();
      const baseUrl = new URL(base);
      const sameOrigin = target.origin === baseUrl.origin;
      const publisherHost = `${early.server}.org`;
      if (
        !sameOrigin &&
        (target.protocol !== 'https:' ||
          target.port ||
          (target.hostname !== publisherHost && target.hostname !== `www.${publisherHost}`))
      ) {
        throw unresolved();
      }
      const basePath = sameOrigin ? baseUrl.pathname.replace(/\/$/, '') : '';
      const contentPath = `${basePath}/content/`;
      if (!target.pathname.startsWith(contentPath)) throw unresolved();
      const pathDoi = target.pathname.slice(contentPath.length).replace(/\/$/, '');
      const canonical = normalizeDoi(pathDoi);
      if (
        !canonical?.version ||
        !/^[1-9]\d*$/.test(canonical.version) ||
        !candidates.includes(canonical.doi) ||
        pathDoi.toLowerCase() !== `${canonical.doi}v${canonical.version}`
      ) {
        throw unresolved();
      }
      return compatible(canonical.version)
        ? { kind: 'resolved', doi: canonical.doi, version: canonical.version }
        : miss;
    }
  }

  const pdf = await head(`${url}.full.pdf`, deadline, ctx, userAgent);
  if (article.status === 404 && pdf.status === 404) return miss;
  if (
    !pdf.ok ||
    pdf.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/pdf'
  ) {
    return { kind: 'unresolved' };
  }

  // Positive PDF presence establishes the exact dated path. Only a single
  // authoritative DOI and revision can identify that PDF without a redirect.
  const answers = await Promise.allSettled(
    candidates.map(async (doi) => ({
      doi,
      revisions: await service.getDetails(doi, early.server, deadline, ctx),
    })),
  );
  ctx.signal.throwIfAborted();
  const rejected = answers.flatMap((answer) =>
    answer.status === 'rejected' ? [answer.reason as unknown] : [],
  );
  if (rejected.length > 0) {
    const limit = findRateLimit(rejected);
    if (limit) {
      throw rateLimited('The DOI verification lookup was rate-limited.', {
        reason: 'rate_limited',
        ...limit,
      });
    }
    throw unresolved();
  }
  const matches = answers.flatMap((answer) =>
    answer.status === 'fulfilled' && answer.value.revisions.length > 0 ? [answer.value] : [],
  );
  const [match, anotherMatch] = matches;
  if (!match || anotherMatch) return { kind: 'unresolved' };
  const version = match.revisions[0]?.version;
  if (
    !version ||
    !/^[1-9]\d*$/.test(version) ||
    match.revisions.some((row) => row.doi !== match.doi || row.version !== version)
  )
    return { kind: 'unresolved' };
  return compatible(version)
    ? { kind: 'resolved', doi: match.doi, version, revisions: match.revisions }
    : miss;
}
