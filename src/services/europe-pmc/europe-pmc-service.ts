/**
 * @fileoverview EuropePmcService — wraps the EuropePMC REST search endpoint
 * for preprint keyword search and exact DOI lookup for JATS full text. Returns ranked DOI lists used by
 * biorxiv_search_preprints for bioRxiv/medRxiv enrichment, and looks up
 * abstracts for records that fall back to EuropePMC metadata: the ranked search
 * uses the `lite` result type, which never carries `abstractText`, so abstracts
 * come from one DOI-keyed `core` query instead, posted to `searchPOST`. All requests
 * include a polite User-Agent and are retried with exponential backoff inside
 * the calling tool's deadline, which bounds every attempt and backoff.
 * Detects HTML error pages, retries an HTTP 200 body that carries no result
 * list, and classifies an origin rate limit (HTTP 429) as its own retryable
 * `rate_limited` condition carrying the parsed `Retry-After` wait — never the
 * upstream response body. A cursor page that fails every attempt the way a
 * malformed `cursorMark` does is told apart from an outage by one request for
 * the same query's first page.
 * @module services/europe-pmc/europe-pmc-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  McpError,
  rateLimited,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { fetchWithTimeout, type RetryAttempt } from '@cyanheads/mcp-ts-core/utils';
import { z } from 'zod';
import { getServerConfig } from '@/config/server-config.js';
import { readArticleXml } from '@/services/article-xml.js';
import {
  type CallDeadline,
  describeWait,
  detectHtmlError,
  normalizeUpstreamText,
  parseRetryAfterSeconds,
  remainingBudgetMs,
  retryWithinBudget,
  SERVER_VERSION,
} from '@/services/shared.js';
import { normalizeAuthor } from './normalize-author.js';
import {
  DEFAULT_SEARCH_LIMIT,
  type EuropePmcResult,
  type EuropePmcSearchResult,
  MAX_SEARCH_LIMIT,
} from './types.js';

/**
 * The one status this service classifies itself rather than treating as a bug.
 * Passing it to `fetchWithTimeout` only lowers the log severity from `error` to
 * `debug`; the thrown error and its classification are unchanged.
 */
const EXPECTED_STATUSES = [429];

/**
 * `data.reason` on the error thrown for an HTTP 200 body with no `resultList`.
 * EuropePMC answers some requests with only `{"version":"6.9"}`, intermittently
 * for a valid first page or cursor page. Read as data, the body becomes a
 * zero-result page, so it is thrown as a transient `ServiceUnavailable` inside
 * `withRetry` instead.
 */
const EMPTY_BODY_REASON = 'empty_response_body';

/**
 * How one failed attempt reads if a malformed `cursorMark` caused it — HTTP 503
 * or the empty body — or `undefined` for a failure no malformed token produces.
 */
function tokenFailure(err: unknown): string | undefined {
  if (!(err instanceof McpError)) return;
  const data = err.data as { reason?: unknown; status?: unknown } | undefined;
  if (data?.reason === EMPTY_BODY_REASON) return 'came back with no result list';
  if (data?.status === 503) return 'failed with HTTP 503';
  return;
}

/**
 * The `invalid_cursor_mark` error a cursor page's failure becomes if the token
 * is to blame, or `undefined` when the failure is not one a malformed token
 * produces. EuropePMC answers a `cursorMark` it does not recognize on every
 * attempt — with its generic outage answer, HTTP 503, and earlier with the
 * empty body — so only a ladder that ran every attempt and failed each one of
 * those two ways qualifies; `answers` holds how they failed, and is `undefined`
 * once any attempt failed some other way. Only the same query's first page
 * answering (see `EuropePmcService.firstPageAnswers`) then settles that the
 * token was at fault. A ladder the budget cut short ends on
 * `retry_deadline_exceeded` and no `status`, so it never qualifies: the
 * attempts that did not run might have answered.
 *
 * The message is written here rather than kept from the exhausted error, whose
 * `(failed after N attempts)` suffix would reach the caller inside the tool's
 * message; the count is in `data.retryAttempts`.
 */
function asInvalidCursorMark(
  err: unknown,
  cursorMark: string,
  answers: ReadonlySet<string> | undefined,
): McpError | undefined {
  if (!answers || !tokenFailure(err)) return;
  const { retryAttempts } = (err as McpError).data as { retryAttempts?: unknown };
  if (typeof retryAttempts !== 'number') return;
  return validationError(
    `EuropePMC did not recognize the supplied cursor_mark — ${retryAttempts} consecutive attempts ${[...answers].join(' or ')}, while the first page of the same query answered.`,
    { reason: 'invalid_cursor_mark', cursor_mark: cursorMark, retryAttempts },
    { cause: err },
  );
}

/**
 * Re-throws a failed EuropePMC call with the two conditions this service
 * classifies itself:
 *
 * - an empty body that outlasted every retry, as an upstream failure;
 * - HTTP 429, as its own retryable `rate_limited` condition.
 *
 * Everything else — 5xx, timeout, network error, the HTML-error guard below —
 * re-throws untouched for the framework's auto-classifier.
 *
 * The empty-body error is built fresh rather than re-thrown: `withRetry`
 * suffixes an exhausted error's message with `(failed after N attempts)`, and
 * that wording would otherwise reach the caller inside the tool's message. The
 * attempt count moves to `data.retryAttempts`.
 *
 * `fetchWithTimeout` attaches the upstream response body to `err.data`
 * (`body`/`responseBody`), so the replacement payload is built from scratch
 * rather than spread: only the parsed `Retry-After` crosses into it. Retry is
 * not this function's concern — `withRetry` already honors `data.retryAfter`
 * and fails fast when the requested wait exceeds its cap, so by the time a 429
 * reaches here the waiting is over and only classification is left.
 */
function rethrowClassified(err: unknown): never {
  const data =
    err instanceof McpError
      ? (err.data as
          | { reason?: unknown; retryAttempts?: unknown; status?: unknown; retryAfter?: unknown }
          | undefined)
      : undefined;

  if (data?.reason === EMPTY_BODY_REASON) {
    // Always set: the empty body is transient, so it only escapes `withRetry`
    // exhausted, and exhaustion is what attaches the count.
    const retryAttempts = data.retryAttempts as number;
    throw serviceUnavailable(
      `EuropePMC answered ${retryAttempts} consecutive attempts with HTTP 200 and no result list.`,
      { reason: EMPTY_BODY_REASON, retryAttempts },
      { cause: err },
    );
  }

  // A 429 the budget ran out after arrives here in place of the expiry.
  if (data?.status !== 429) throw err;

  const retryAfter = parseRetryAfterSeconds(data.retryAfter);
  const wait = describeWait(retryAfter);
  throw rateLimited(
    retryAfter === undefined
      ? 'EuropePMC is rate-limiting this host (HTTP 429).'
      : `EuropePMC is rate-limiting this host (HTTP 429) and asked for a ${retryAfter}-second wait before the next request.`,
    {
      reason: 'rate_limited',
      retryable: true,
      ...(retryAfter !== undefined && { retryAfter }),
      recovery: {
        hint: `Wait ${wait} before querying EuropePMC again — keyword search and full-text fallback use this origin. Preprint metadata lookups on api.biorxiv.org are outside this limit.`,
      },
    },
    { cause: err },
  );
}

export interface SearchOptions {
  /** Optional author filter, normalized from citation form before building the AUTH clause. */
  author?: string | undefined;
  /** Opaque EuropePMC cursor for the page to fetch. Defaults to '*' (first page). */
  cursorMark?: string | undefined;
  /** Optional date filter — format YYYY-MM-DD */
  dateFrom?: string | undefined;
  /** Optional date filter — format YYYY-MM-DD */
  dateTo?: string | undefined;
  /** Maximum number of results to return (capped at `MAX_SEARCH_LIMIT`, 400) */
  limit?: number | undefined;
  /**
   * EuropePMC query syntax, trimmed and parenthesized before the author, date,
   * and server clauses are joined to it with `AND`. Optional when `author` is
   * supplied.
   */
  query?: string | undefined;
  /** Server filter: 'biorxiv' | 'medrxiv' | 'both' */
  server?: string | undefined;
}

const preprintHit = z.object({
  source: z.string().trim().min(1),
  doi: z.string().trim().min(1),
  inEPMC: z.enum(['Y', 'N']).nullable(),
  id: z.string().trim().min(1),
});
const searchPage = z.object({
  hitCount: z.int().nonnegative().optional(),
  nextCursorMark: z.string().nullish(),
  resultList: z.object({ result: z.array(z.unknown()) }).nullish(),
});
const searchRows = z.array(
  z.object({
    abstractText: z.string().nullish(),
    authorString: z.string().nullish(),
    doi: z.string().nullish(),
    firstPublicationDate: z.string().nullish(),
    title: z.string().nullish(),
  }),
);

/** Only a continuation can exhaust a positive total without returning rows. */
function parseSearchPage(text: string, cursorMark = '*') {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw serviceUnavailable('EuropePMC returned invalid search data.', {}, { cause: error });
  }
  const page = searchPage.safeParse(json);
  if (!page.success) throw serviceUnavailable('EuropePMC returned an incomplete search page.');
  const { resultList, hitCount, nextCursorMark } = page.data;
  if (!resultList) {
    throw serviceUnavailable('EuropePMC answered HTTP 200 with no result list.', {
      reason: EMPTY_BODY_REASON,
    });
  }
  const rows = resultList.result;
  if (
    hitCount === 0 ? rows.length > 0 : hitCount !== undefined && cursorMark === '*' && !rows.length
  ) {
    throw serviceUnavailable('EuropePMC returned a result list inconsistent with its hit count.');
  }
  return { rows, hitCount, nextCursorMark };
}

function parseRankedPage(text: string, cursorMark = '*') {
  const page = parseSearchPage(text, cursorMark);
  const rows = searchRows.safeParse(page.rows);
  if (!rows.success) throw serviceUnavailable('EuropePMC returned malformed search records.');
  return { ...page, rows: rows.data };
}

export class EuropePmcService {
  private readonly baseUrl: string;
  private readonly userAgent: string;

  constructor(_config: AppConfig, _storage: StorageService) {
    const serverCfg = getServerConfig();
    this.baseUrl = serverCfg.europePmcBaseUrl;
    this.userAgent = serverCfg.mailto
      ? `biorxiv-mcp-server/${SERVER_VERSION} (mailto:${serverCfg.mailto})`
      : `biorxiv-mcp-server/${SERVER_VERSION}`;
  }

  /** Find a hosted preprint copy. A DOI hit alone cannot confirm a revision. */
  async fullText(doi: string, deadline: CallDeadline, ctx: Context) {
    const request = async <T>(
      url: string,
      read: (response: Response) => Promise<T>,
      timeoutMs: number,
    ) => {
      try {
        return await retryWithinBudget(
          async ({ signal, remainingMs }) => {
            const response = await fetchWithTimeout(url, Math.min(timeoutMs, remainingMs), ctx, {
              signal,
              redirect: 'manual',
              headers: { 'User-Agent': this.userAgent },
              errorBodyLimit: 0,
              expectedStatuses: [404, 429],
            });
            return await read(response);
          },
          {
            operation: 'EuropePmcService.fullText',
            context: ctx,
            baseDelayMs: 300,
            signal: ctx.signal,
            deadline,
          },
        );
      } catch (error) {
        ctx.signal.throwIfAborted();
        const status =
          error instanceof McpError
            ? (error.data as { status?: number } | undefined)?.status
            : undefined;
        if (
          status !== undefined &&
          status >= 300 &&
          status < 500 &&
          status !== 429 &&
          status !== 408
        ) {
          return { status };
        }
        rethrowClassified(error);
      }
    };
    const params = new URLSearchParams({
      query: `DOI:"${doi.replaceAll('"', '')}" AND SRC:PPR`,
      format: 'json',
    });
    const id = await request(
      `${this.baseUrl}/search?${params}`,
      async (response) => {
        const { rows } = parseSearchPage(await response.text());
        let incomplete = false;
        for (const row of rows) {
          const hit = preprintHit.safeParse(row);
          if (!hit.success) {
            incomplete = true;
            continue;
          }
          const record = hit.data;
          if (
            record.source === 'PPR' &&
            record.inEPMC === 'Y' &&
            /^PPR[0-9]+$/.test(record.id) &&
            record.doi.toLowerCase() === doi.toLowerCase()
          )
            return record.id;
        }
        if (incomplete) throw serviceUnavailable('EuropePMC returned incomplete preprint records.');
        return;
      },
      20_000,
    );
    if (!id) return;
    if (typeof id !== 'string') return { searchStatus: id.status };
    const sourceUrl = `${this.baseUrl}/${id}/fullTextXML?format=xml`;
    // Generating a full-text document can outlast the search timeout.
    const data = await request(sourceUrl, readArticleXml, remainingBudgetMs(deadline));
    if (data instanceof Uint8Array) return { sourceUrl, data };
    return;
  }

  /**
   * Search EuropePMC for preprints matching the query. Returns ranked results
   * with DOIs plus the upstream hitCount grand total, used to drive bioRxiv API
   * enrichment. Uses the `lite` result type (doi, title, authorString,
   * firstPublicationDate), which carries no abstract — see `getAbstracts`.
   * Throws a retryable `rate_limited` error when the origin returns HTTP 429.
   * A body with no result list is retried; if every attempt returns one, throws
   * `ServiceUnavailable` (`empty_response_body`).
   *
   * On a cursor page other than `*`, a ladder that every attempt failed with
   * HTTP 503 or the empty body sends one more request, unretried: the same
   * query's first page. When that answers, throws `ValidationError`
   * (`invalid_cursor_mark`) — four requests plus one; otherwise the ladder's
   * own failure. A deadline that runs out first is a `Timeout` expiry either
   * way: fewer attempts than the full ladder do not establish that the cursor
   * is at fault.
   */
  async search(
    options: SearchOptions,
    deadline: CallDeadline,
    ctx: Context,
  ): Promise<EuropePmcSearchResult> {
    const limit = Math.min(options.limit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);

    /**
     * Base terms: the free-text keyword query and/or an AUTH: author clause.
     * At least one is guaranteed non-empty by the tool's input refinement.
     * The query is grouped because EuropePMC makes bare `OR` operands optional
     * once required `AND` clauses sit beside them: `a OR b AND PUBLISHER:bioRxiv`
     * matches the `b` set alone. It is wrapped as given, never parsed or checked.
     */
    const terms: string[] = [];
    const keyword = options.query?.trim();
    if (keyword) terms.push(`(${keyword})`);
    const author = options.author && normalizeAuthor(options.author);
    if (author) terms.push(`AUTH:"${author}"`);
    let q = terms.join(' AND ');

    // A blank bound is absent, never an open `[X TO ]` clause.
    if (options.dateFrom || options.dateTo) {
      const from = options.dateFrom || '1900-01-01';
      const to = options.dateTo || '9999-12-31';
      q += ` AND FIRST_PDATE:[${from} TO ${to}]`;
    }

    // Scope to preprints; narrow to the specific server publisher when requested.
    // 'both' requires an explicit OR constraint — source:PPR alone includes journals.
    if (options.server === 'biorxiv') {
      q += ' AND PUBLISHER:bioRxiv';
    } else if (options.server === 'medrxiv') {
      q += ' AND PUBLISHER:medRxiv';
    } else {
      q += ' AND (PUBLISHER:bioRxiv OR PUBLISHER:medRxiv)';
    }
    const filterParam = 'source:PPR';

    // A blank cursor (a form client's empty field) is a first page, as it is
    // upstream. Tokens are base64, so surrounding whitespace is never part of one.
    const cursorMark = options.cursorMark?.trim() || '*';
    const params = new URLSearchParams({
      query: q,
      resulttype: 'lite',
      synonym: 'FALSE',
      cursorMark,
      pageSize: String(limit),
      format: 'json',
    });

    const url = `${this.baseUrl}/search?${params.toString()}&filter=${filterParam}`;

    // How each attempt failed, while every one failed the way a malformed token
    // does; cleared for good by any other failure, so a ladder that merely ended
    // on an HTTP 503 or the empty body is never checked against the first page.
    let tokenAnswers: Set<string> | undefined = new Set();
    const observed =
      (attempt: (a: RetryAttempt) => Promise<EuropePmcSearchResult>) => (a: RetryAttempt) =>
        attempt(a).catch((err: unknown) => {
          const answer = tokenFailure(err);
          if (answer) tokenAnswers?.add(answer);
          else tokenAnswers = undefined;
          throw err;
        });

    try {
      return await retryWithinBudget(
        observed(async ({ signal, remainingMs }) => {
          const response = await fetchWithTimeout(url, Math.min(20_000, remainingMs), ctx, {
            signal,
            headers: { 'User-Agent': this.userAgent },
            expectedStatuses: EXPECTED_STATUSES,
          });
          const text = await response.text();
          if (detectHtmlError(text)) {
            throw serviceUnavailable(
              'EuropePMC returned HTML instead of JSON — service may be degraded.',
              { url },
            );
          }
          const data = parseRankedPage(text, cursorMark);
          const rows = data.rows;
          const results = rows
            .filter((raw): raw is typeof raw & { doi: string } => raw.doi != null)
            .map((raw): EuropePmcResult => {
              const title = normalizeUpstreamText(raw.title ?? undefined);
              return {
                doi: raw.doi,
                ...(title && { title }),
                ...(raw.authorString && { authors: raw.authorString }),
                ...(raw.firstPublicationDate && { publishedDate: raw.firstPublicationDate }),
              };
            });
          return {
            ...(author && { author }),
            ...(data.hitCount !== undefined && { hitCount: data.hitCount }),
            rowCount: rows.length,
            results,
            // EuropePMC can return a cursor even after the last match on a short page.
            ...(rows.length >= limit &&
              data.nextCursorMark && { nextCursorMark: data.nextCursorMark }),
          };
        }),
        {
          operation: 'EuropePmcService.search',
          context: ctx,
          baseDelayMs: 300,
          signal: ctx.signal,
          deadline,
        },
      );
    } catch (err) {
      const invalidCursor =
        cursorMark === '*' ? undefined : asInvalidCursorMark(err, cursorMark, tokenAnswers);
      if (invalidCursor) {
        params.set('cursorMark', '*');
        params.set('pageSize', '1');
        const firstPageUrl = `${this.baseUrl}/search?${params.toString()}&filter=${filterParam}`;
        if (await this.firstPageAnswers(firstPageUrl, deadline, ctx)) throw invalidCursor;
      }
      rethrowClassified(err);
    }
  }

  /**
   * Whether EuropePMC answers a first-page search right now: one request, never
   * retried, timed out at 20 s or what is left of the call's budget, and not
   * sent at all once that budget is spent. A miss of any kind — a status, the
   * empty body, a page that is not JSON, a network error, the timeout — is
   * `false`; retrying would only add requests against an origin that may be in
   * outage. A caller cancellation is re-thrown, never read as a miss.
   */
  private async firstPageAnswers(
    url: string,
    deadline: CallDeadline,
    ctx: Context,
  ): Promise<boolean> {
    const budgetMs = remainingBudgetMs(deadline);
    if (budgetMs === 0) return false;
    try {
      const response = await fetchWithTimeout(url, Math.min(20_000, budgetMs), ctx, {
        signal: ctx.signal,
        headers: { 'User-Agent': this.userAgent },
        expectedStatuses: EXPECTED_STATUSES,
      });
      parseRankedPage(await response.text());
      return true;
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      return false;
    }
  }

  /**
   * Fetch the abstracts of preprints by DOI in one `resultType=core` query — the
   * only EuropePMC result type that carries `abstractText`. The query is keyed
   * by the given DOIs (`DOI:"…" OR …`, preprints only) and one page is sized to
   * hold them, so the response is bounded by the input. It is posted as a form
   * body to `searchPOST`, which takes the parameters `search` takes in its URL:
   * a GET keyed by a full 400-row page is refused with HTTP 414. Returns
   * normalized abstracts keyed by lowercase DOI; a DOI EuropePMC holds no
   * abstract for is absent from the map. Throws on failure — classified like
   * `search`, with an HTTP 429 as a retryable `rate_limited` error carrying
   * `Retry-After`.
   */
  async getAbstracts(
    dois: readonly string[],
    deadline: CallDeadline,
    ctx: Context,
  ): Promise<Map<string, string>> {
    const unique = [...new Set(dois.map((doi) => doi.toLowerCase()))];
    // Quotes are stripped so a stray one cannot end the DOI phrase early.
    const clause = unique.map((doi) => `DOI:"${doi.replace(/"/g, '')}"`).join(' OR ');
    const body = new URLSearchParams({
      query: `(${clause}) AND SRC:PPR`,
      resultType: 'core',
      synonym: 'FALSE',
      pageSize: String(unique.length),
      format: 'json',
    }).toString();
    const url = `${this.baseUrl}/searchPOST`;

    try {
      return await retryWithinBudget(
        async ({ signal, remainingMs }) => {
          const response = await fetchWithTimeout(url, Math.min(20_000, remainingMs), ctx, {
            method: 'POST',
            body,
            signal,
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'User-Agent': this.userAgent,
            },
            expectedStatuses: EXPECTED_STATUSES,
          });
          const text = await response.text();
          if (detectHtmlError(text)) {
            throw serviceUnavailable(
              'EuropePMC returned HTML instead of JSON — service may be degraded.',
              { url },
            );
          }
          const { rows } = parseRankedPage(text);
          const abstracts = new Map<string, string>();
          for (const raw of rows) {
            const doi = raw.doi?.toLowerCase();
            const abstract = normalizeUpstreamText(raw.abstractText ?? undefined);
            if (doi && abstract && !abstracts.has(doi)) abstracts.set(doi, abstract);
          }
          return abstracts;
        },
        {
          operation: 'EuropePmcService.getAbstracts',
          context: ctx,
          baseDelayMs: 300,
          signal: ctx.signal,
          deadline,
        },
      );
    } catch (err) {
      rethrowClassified(err);
    }
  }
}

// ─── Init / accessor ─────────────────────────────────────────────────────────

let _service: EuropePmcService | undefined;

export function initEuropePmcService(config: AppConfig, storage: StorageService): void {
  _service = new EuropePmcService(config, storage);
}

export function getEuropePmcService(): EuropePmcService {
  if (!_service)
    throw new Error('EuropePmcService not initialized — call initEuropePmcService() in setup()');
  return _service;
}
