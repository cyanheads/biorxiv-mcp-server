/**
 * @fileoverview biorxiv_search_preprints tool — keyword search for preprints
 * using EuropePMC for relevance ranking, then enriching matching DOIs with
 * full bioRxiv/medRxiv metadata from the details endpoint. When server is
 * explicit ("biorxiv" or "medrxiv"), enrichment routes to that server directly.
 * When server="both", the 10.1101/ and 10.64898/ prefixes are used as a routing
 * hint but are not treated as definitive — bioRxiv and medRxiv share them: such
 * a DOI is looked up on bioRxiv, then on medRxiv when bioRxiv answers empty. A
 * DOI with neither prefix is looked up on both in parallel, settling on the
 * server that holds it.
 *
 * Enrichment carries every latest-revision field biorxiv_get_preprint exposes,
 * so the same DOI does not describe less through search than through lookup.
 * Every enrichment failure degrades to EuropePMC-only metadata rather than
 * failing the search, including an origin rate limit (HTTP 429) — which gets
 * its own enrichment_error value so a caller can tell a wait-and-retry from a
 * generic upstream error without parsing prose.
 *
 * The two paths are separate: enrichment degrades because EuropePMC metadata
 * is still there to fall back on, while the EuropePMC search itself is this
 * tool's primary call and has nothing to degrade to, so a 429 there raises a
 * retryable `rate_limited` error carrying the origin's Retry-After wait.
 *
 * EuropePMC sometimes answers HTTP 200 with no result list. The service retries
 * that body; one that persists fails the call rather than reading as zero
 * matches, as `search_unavailable`. A cursor page that every attempt fails with
 * that body or with HTTP 503 — EuropePMC's answer to a token it does not
 * recognize, and to an outage alike — is `invalid_cursor_mark` instead when one
 * extra request, the same query's first page, answers. `search_unavailable` is
 * retryable except after an HTTP 4xx other than 408 or 429: EuropePMC refused
 * the search itself, so the hint says to change it (for a 414, to shorten it).
 *
 * A EuropePMC row without a DOI cannot be enriched or looked up, so it is left
 * out and the notice counts it; continuation and the truncation fields still
 * read the raw page, as `nextCursorMark` does.
 *
 * `include_abstract` (default true) drops only the abstract, from enriched and
 * fallback records alike. The ranked search's `lite` records carry no abstract,
 * so when abstracts are requested, fallback records get theirs from DOI-keyed
 * `core` lookups: one for the records past the enrichment bound, started
 * beside enrichment because they wait on none of it, and one after enrichment
 * for the records whose enrichment failed. A page of 100 or fewer that fully
 * enriches makes neither. Each lookup degrades like enrichment does — a failure
 * leaves the records it covered without an abstract, and the notice counts
 * them. A cancelled call is neither: once the caller's signal fires, the
 * cancellation is rethrown instead of a degraded record or notice.
 *
 * One call reads at most 400 ranked results, which also bounds the abstract
 * lookups; a `limit` above 400 serves 400, with a notice and the truncation
 * fields (`limit-clamp.ts`; `BIORXIV_CLAMP_LIMITS=false` rejects it instead).
 * `nextCursorMark` continues the list. Only the first 100 are enriched, so a
 * page of any size sends no more `/details` lookups than a 100-row page does:
 * each record past them keeps its EuropePMC metadata and abstract, marked
 * `enrichment_error: "not_attempted"`, and the notice names both ways to enrich
 * them — paging with a `limit` of 100 or less, or biorxiv_get_preprint for a few.
 *
 * `author` reaches the `AUTH:` phrase through `normalizeAuthor`, which strips
 * double quotes, so an author of nothing else names no one: beside a query it
 * is ignored and the notice names it, and on its own it fails validation, as no
 * author does.
 * @module mcp-server/tools/definitions/biorxiv-search-preprints.tool
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { clampLimit, limitSchema } from '@/mcp-server/tools/utils/limit-clamp.js';
import { getBiorxivApiService } from '@/services/biorxiv/biorxiv-service.js';
import type { BiorxivServer, PreprintRevision } from '@/services/biorxiv/types.js';
import {
  type EuropePmcService,
  getEuropePmcService,
} from '@/services/europe-pmc/europe-pmc-service.js';
import { normalizeAuthor } from '@/services/europe-pmc/normalize-author.js';
import { querySyntaxHint } from '@/services/europe-pmc/query-syntax-hint.js';
import {
  DEFAULT_SEARCH_LIMIT,
  type EuropePmcResult,
  type EuropePmcSearchResult,
  MAX_ENRICHED_RESULTS,
  MAX_SEARCH_LIMIT,
} from '@/services/europe-pmc/types.js';
import {
  BIORXIV_DOI_PREFIXES,
  type CallDeadline,
  describeWait,
  escapeMarkdown,
  findRateLimit,
  firstHit,
  isValidCalendarDate,
  startCallDeadline,
} from '@/services/shared.js';

/** A blank from a form client is "unset", never a value to validate. */
const blankAsUnset = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema);

type EnrichmentError = 'service_error' | 'not_found' | 'rate_limited' | 'not_attempted';

type EnrichedPreprint = {
  doi: string;
  title?: string | undefined;
  authors?: string | undefined;
  authorCorresponding?: string | undefined;
  authorCorrespondingInstitution?: string | undefined;
  date?: string | undefined;
  version?: string | undefined;
  type?: string | undefined;
  license?: string | undefined;
  category?: string | undefined;
  server?: BiorxivServer | undefined;
  jatsxmlUrl?: string | undefined;
  awards?: string[] | undefined;
  publishedJournalDoi?: string | undefined;
  abstract?: string | undefined;
  enriched: boolean;
  enrichment_error?: EnrichmentError | undefined;
  revisionCount?: number | undefined;
};

const ENRICHMENT_ERROR_NOTES: Record<EnrichmentError, string> = {
  service_error: 'bioRxiv enrichment failed (service error — retry may help).',
  rate_limited:
    'bioRxiv enrichment was rate-limited by api.biorxiv.org (HTTP 429) — wait and retry to enrich this record.',
  not_found: 'DOI not indexed on target server — EuropePMC metadata shown.',
  not_attempted: `Not enriched — one call enriches only its first ${MAX_ENRICHED_RESULTS} ranked results; EuropePMC metadata shown. biorxiv_get_preprint returns the full record.`,
};

/** A record shown with EuropePMC metadata alone; its abstract, when requested, is attached from one core lookup. */
function fallbackRecord(epResult: EuropePmcResult, error: EnrichmentError): EnrichedPreprint {
  return {
    doi: epResult.doi,
    ...(epResult.title && { title: epResult.title }),
    ...(epResult.authors && { authors: epResult.authors }),
    ...(epResult.publishedDate && { date: epResult.publishedDate }),
    enriched: false,
    enrichment_error: error,
  };
}

/** A core abstract lookup that failed, with the number of records it left without an abstract. */
type AbstractLookupFailure = { records: number; error: unknown };

/**
 * Attaches to `records` the abstracts one DOI-keyed core lookup finds. A
 * failure is returned rather than thrown, so a lookup started before another
 * await never rejects unobserved; the caller reads it once every lookup has
 * settled, after checking for cancellation.
 */
async function attachAbstracts(
  epmc: Pick<EuropePmcService, 'getAbstracts'>,
  records: EnrichedPreprint[],
  deadline: CallDeadline,
  ctx: Context,
): Promise<AbstractLookupFailure | undefined> {
  if (records.length === 0) return undefined;
  let abstracts: Map<string, string>;
  try {
    abstracts = await epmc.getAbstracts(
      records.map((p) => p.doi),
      deadline,
      ctx,
    );
  } catch (error) {
    return { records: records.length, error };
  }
  for (const p of records) {
    const abstract = abstracts.get(p.doi.toLowerCase());
    if (abstract) p.abstract = abstract;
  }
  return undefined;
}

// Upstream free text — bioRxiv's and EuropePMC's alike — is escaped as it is
// interpolated so it renders literally; DOIs and URLs stay raw because agents
// copy them back into calls.
function formatResult(p: EnrichedPreprint): string {
  const lines: string[] = [];

  lines.push(`### ${p.title ? escapeMarkdown(p.title) : p.doi}`);
  lines.push(`**DOI:** ${p.doi}`);

  if (p.enriched) {
    if (p.server) lines.push(`**Server:** ${p.server}`);
    if (p.type) lines.push(`**Type:** ${escapeMarkdown(p.type)}`);
    if (p.category) lines.push(`**Category:** ${escapeMarkdown(p.category)}`);
    if (p.license) lines.push(`**License:** ${escapeMarkdown(p.license)}`);
    if (p.date) lines.push(`**Date:** ${p.date}`);
    if (p.version) lines.push(`**Version:** ${p.version}`);
    if (p.revisionCount !== undefined) {
      lines.push(
        `**Revisions:** ${p.revisionCount}${p.revisionCount > 1 ? ' — latest shown' : ''}`,
      );
    }
    if (p.authors) lines.push(`**Authors:** ${escapeMarkdown(p.authors)}`);
    if (p.authorCorresponding)
      lines.push(`**Corresponding:** ${escapeMarkdown(p.authorCorresponding)}`);
    if (p.authorCorrespondingInstitution)
      lines.push(`**Institution:** ${escapeMarkdown(p.authorCorrespondingInstitution)}`);
    if (p.awards) lines.push(`**Awards:** ${escapeMarkdown(p.awards.join('; '))}`);
    if (p.publishedJournalDoi) lines.push(`**Published DOI:** ${p.publishedJournalDoi}`);
    if (p.jatsxmlUrl) lines.push(`**JATS XML:** ${p.jatsxmlUrl}`);
    if (p.abstract) lines.push(`\n**Abstract:** ${escapeMarkdown(p.abstract)}`);
  } else {
    // EuropePMC-only fallback when bioRxiv enrichment failed
    if (p.authors) lines.push(`**Authors:** ${escapeMarkdown(p.authors)}`);
    if (p.date) lines.push(`**Date:** ${p.date}`);
    if (p.abstract) lines.push(`\n**Abstract:** ${escapeMarkdown(p.abstract)}`);
    lines.push(`\n*${ENRICHMENT_ERROR_NOTES[p.enrichment_error ?? 'not_found']}*`);
  }

  return lines.join('\n');
}

export const biorxivSearchPreprintsTool = tool('biorxiv_search_preprints', {
  title: 'Search Preprints by Keyword',
  description: `Search preprints by keyword and/or author using EuropePMC for relevance ranking, then enrich matching DOIs with full bioRxiv/medRxiv metadata. Provide a keyword query, an author name, or both — author maps to an EuropePMC AUTH: field query and is ANDed with the keyword query. Covers both servers by default. EuropePMC indexes new preprints within 1–2 days of posting; for preprints posted within the last day, prefer biorxiv_list_recent. The default page requests ${DEFAULT_SEARCH_LIMIT} results with abstracts. One call returns up to ${MAX_SEARCH_LIMIT} results and enriches the first ${MAX_ENRICHED_RESULTS}; results past those keep their EuropePMC metadata and abstract, marked enrichment_error: "not_attempted" — page with a limit of ${MAX_ENRICHED_RESULTS} or less and nextCursorMark to have every result enriched, or pass a few of their DOIs to biorxiv_get_preprint for the full records. Set include_abstract: false to omit abstracts, or use biorxiv_get_preprint for abstracts for up to 10 DOIs per call. A EuropePMC rate limit (HTTP 429) fails the call with a retryable rate_limited error carrying the wait in seconds — a rate-limited metadata enrichment does not, and instead marks the affected record enrichment_error: "rate_limited".`,
  annotations: { readOnlyHint: true, openWorldHint: true },

  // biorxiv_list_recent spells its date bounds start_date / end_date.
  inputAliases: { start_date: 'date_from', end_date: 'date_to' },

  input: z
    .object({
      query: z
        .string()
        .optional()
        .describe(
          'Keyword search query in EuropePMC syntax. Optional when author is provided — supply at least one of query or author. A zero-hit response may include a hint for a syntax defect.',
        ),
      author: z
        .string()
        .optional()
        .describe(
          'Author name to filter by, mapped to a EuropePMC AUTH:"…" field query and ANDed with the keyword query. Citation forms such as "Doudna, J. A.", "Doudna J A", "De Paepe, AL", and "Doudna, Jennifer" are normalized. "Doudna, Jennifer A" keeps the middle initial as "Doudna Jennifer A.". Plain forms such as "Jennifer Doudna" and "Doudna JA" are accepted. Double quotes are stripped. Optional when query is provided.',
        ),
      server: z
        .enum(['biorxiv', 'medrxiv', 'both'])
        .default('both')
        .describe(
          'Server scope for the search and its enrichment: "biorxiv" or "medrxiv" returns only that server\'s preprints; "both" searches both and checks each matching DOI on both servers.',
        ),
      date_from: blankAsUnset(
        z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD, e.g. 2025-03-04')
          .optional(),
      ).describe('Earliest first-publication date filter (YYYY-MM-DD).'),
      date_to: blankAsUnset(
        z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD, e.g. 2025-03-04')
          .optional(),
      ).describe('Latest first-publication date filter (YYYY-MM-DD).'),
      limit: limitSchema({
        cap: MAX_SEARCH_LIMIT,
        defaultLimit: DEFAULT_SEARCH_LIMIT,
        describe: (capRule) =>
          `Maximum results to return. Defaults to ${DEFAULT_SEARCH_LIMIT}. ${capRule} nextCursorMark continues the ranked list. Only the first ${MAX_ENRICHED_RESULTS} results of a call are enriched from bioRxiv/medRxiv; the rest carry enrichment_error: "not_attempted", so a limit of ${MAX_ENRICHED_RESULTS} or less, paged with nextCursorMark, enriches every result.`,
      }),
      include_abstract: z
        .boolean()
        .default(true)
        .describe(
          "Include each result's abstract. Defaults to true. false omits the abstract from every result, enriched and EuropePMC-fallback alike, and keeps every other field.",
        ),
      cursor_mark: z
        .string()
        .optional()
        .describe(
          'Opaque page token for ranked EuropePMC results. Omit for the first page; pass the nextCursorMark returned by a prior call to fetch the next page. Pages through the same ranked list rather than raising limit. A token EuropePMC does not recognize fails with invalid_cursor_mark.',
        ),
    })
    .check((payload) => {
      const { query, author } = payload.value;
      if (query?.trim()) return;
      if (!author?.trim()) {
        payload.issues.push({
          code: 'custom',
          input: payload.value,
          message: 'Provide at least one of query or author (with non-whitespace content).',
        });
      } else if (!normalizeAuthor(author)) {
        payload.issues.push({
          code: 'custom',
          input: payload.value,
          message:
            'author holds nothing besides double quotes, which are stripped from the AUTH: phrase, so it names no author. Provide an author name, or a query to search without one.',
        });
      }
    }),

  output: z.object({
    preprints: z
      .array(
        z
          .object({
            doi: z.string().describe('Preprint DOI.'),
            title: z.string().optional().describe('Preprint title.'),
            authors: z.string().optional().describe('Author list.'),
            authorCorresponding: z.string().optional().describe('Corresponding author.'),
            authorCorrespondingInstitution: z
              .string()
              .optional()
              .describe('Corresponding author institution.'),
            date: z.string().optional().describe('Posting or revision date.'),
            version: z.string().optional().describe('Latest revision version.'),
            type: z.string().optional().describe('Preprint type.'),
            license: z.string().optional().describe('License identifier.'),
            category: z.string().optional().describe('Subject category.'),
            server: z
              .enum(['biorxiv', 'medrxiv'])
              .optional()
              .describe(
                'Server the preprint was found on — accepted as the server input of every tool. Present on enriched records only.',
              ),
            jatsxmlUrl: z.string().optional().describe('URL to the JATS XML full-text.'),
            awards: z
              .array(z.string().describe('One award value as upstream records it.'))
              .optional()
              .describe(
                'Grant award numbers from the funding statement, verbatim and deduplicated — one value can hold several grants run together without a separator. api.biorxiv.org sends funding data only on its funder listing, so enriched records carry none, and EuropePMC-only fallback records have no funder data: biorxiv_list_recent with a funder filter returns awards on its rows. Funder names are not included.',
              ),
            publishedJournalDoi: z
              .string()
              .optional()
              .describe('Published journal DOI when accepted.'),
            abstract: z
              .string()
              .optional()
              .describe(
                'Abstract text. Omitted when include_abstract is false. On a EuropePMC-fallback record, absent when EuropePMC holds none or the abstract lookup failed — the notice says when it failed.',
              ),
            enriched: z
              .boolean()
              .describe(
                'True when full bioRxiv metadata was available; false for EuropePMC-only fallback.',
              ),
            enrichment_error: z
              .enum(['service_error', 'not_found', 'rate_limited', 'not_attempted'])
              .optional()
              .describe(
                `Reason enrichment was unavailable: "service_error" (transient — retry may help), "rate_limited" (api.biorxiv.org returned HTTP 429 — wait before retrying, and expect the other preprint metadata tools to be limited too), "not_found" (DOI not indexed on target server — EuropePMC fallback is authoritative), or "not_attempted" (past the first ${MAX_ENRICHED_RESULTS} ranked results of the call, so never looked up — page with a limit of ${MAX_ENRICHED_RESULTS} or less to have every result enriched, or pass the DOI to biorxiv_get_preprint for the full record). Only present when enriched is false.`,
              ),
            revisionCount: z
              .number()
              .optional()
              .describe('Total revision count when enriched from bioRxiv.'),
          })
          .describe('A single search result.'),
      )
      .describe('Search results, ranked by EuropePMC relevance.'),
    partial_results: z
      .boolean()
      .describe(
        `True when one or more results show EuropePMC metadata only — their bioRxiv enrichment failed, or, past the first ${MAX_ENRICHED_RESULTS} ranked results, was not attempted. enrichment_error on each says which.`,
      ),
  }),

  // Agent-facing context on the success path — the upstream grand total, the echo
  // of the query parameters as sent, and recovery guidance for zero results.
  // Populated via ctx.enrich so it reaches both structuredContent and content[];
  // never rides in the domain return.
  enrichment: {
    totalCount: z
      .number()
      .describe(
        'Total preprints matching the query in EuropePMC (hitCount) — the true upstream grand total, not the number of results returned.',
      ),
    nextCursorMark: z
      .string()
      .optional()
      .describe(
        'Opaque token to continue the ranked list. Omitted on a short upstream page. A full page may carry a token even at the end; pass it back as cursor_mark.',
      ),
    queryEcho: z
      .object({
        query: z.string().optional().describe('The keyword query sent to EuropePMC, if any.'),
        author: z
          .string()
          .optional()
          .describe('The author filter applied as an AUTH: clause, if any.'),
        server: z.string().describe('Server scope used for enrichment.'),
        date_from: z.string().optional().describe('date_from filter applied, if any.'),
        date_to: z.string().optional().describe('date_to filter applied, if any.'),
        cursor_mark: z.string().optional().describe('cursor_mark page token applied, if any.'),
        limit: z
          .number()
          .describe(
            `Maximum results requested from EuropePMC: the limit input, capped at ${MAX_SEARCH_LIMIT} per call.`,
          ),
      })
      .describe(
        'Echo of the parameters used to produce this result set — lets callers verify what was sent.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        `Explains an empty page, including exhausted cursors, query syntax hints, or suggestions to broaden a search. Counts the rows EuropePMC returned without a DOI on any page, which are left out of preprints. Also covers limits above the per-call cap, results past the first ${MAX_ENRICHED_RESULTS} left unenriched, and abstracts unavailable for results shown with EuropePMC metadata only.`,
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        `True when limit asked for more than the ${MAX_SEARCH_LIMIT} results one call returns and EuropePMC returned a full page of ${MAX_SEARCH_LIMIT} rows — continue with nextCursorMark. Rows without a DOI are not shown, so shown can sit below cap.`,
      ),
    shown: z.number().optional().describe('Results on this page. Set with truncated.'),
    cap: z
      .number()
      .optional()
      .describe(`Results one call returns at most (${MAX_SEARCH_LIMIT}). Set with truncated.`),
  },

  // Keep query strings literal in structuredContent and escape at the Markdown boundary.
  enrichmentTrailer: {
    notice: {
      render: (notice) => {
        if (notice === undefined) return '';
        return escapeMarkdownInline(notice)
          .split('\n')
          .map((line) => (line === '' ? '>' : `> ${line}`))
          .join('\n');
      },
    },
    queryEcho: {
      render: (echo: {
        query?: string;
        author?: string;
        server: string;
        date_from?: string;
        limit: number;
        date_to?: string;
        cursor_mark?: string;
      }) => {
        const parts = [
          ...(echo.query ? [`Query: ${escapeMarkdownInline(echo.query)}`] : []),
          ...(echo.author ? [`author=${escapeMarkdownInline(echo.author)}`] : []),
          `server=${echo.server}`,
          ...(echo.date_from ? [`from=${echo.date_from}`] : []),
          ...(echo.date_to ? [`to=${echo.date_to}`] : []),
          ...(echo.cursor_mark ? [`cursor=${escapeMarkdownInline(echo.cursor_mark)}`] : []),
          `limit=${echo.limit}`,
        ];
        return parts.join(' · ');
      },
    },
  },

  errors: [
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'date_from or date_to is not a real calendar date (2024-02-30, 2024-13-01), or date_from is after date_to.',
      recovery: 'Provide valid YYYY-MM-DD dates where date_from is on or before date_to.',
    },
    {
      reason: 'search_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      retryable: true,
      when: 'EuropePMC search endpoint is unreachable, returns a server error, or answers without a result list on every retry; or it refuses the search with an HTTP 4xx other than 408 or 429, which is not retryable — the search has to change. On a cursor_mark page, HTTP 503 or a missing result list on every retry is this reason only when the first page of the same query fails too, or no time is left to check it.',
      recovery:
        'EuropePMC may be temporarily unavailable. Retry after a short delay or use biorxiv_list_recent with a date range instead.',
    },
    {
      reason: 'invalid_cursor_mark',
      code: JsonRpcErrorCode.ValidationError,
      retryable: false,
      when: 'EuropePMC answers a cursor_mark page with HTTP 503 or without a result list on every retry while the first page of the same query answers — the token is malformed or not one EuropePMC issued.',
      recovery:
        'Pass the nextCursorMark from the previous page exactly as returned, or omit cursor_mark (or pass "*") to restart from the first page.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      retryable: true,
      when: 'The EuropePMC search endpoint rejected the keyword search with HTTP 429. Distinct from a rate-limited enrichment call, which degrades to EuropePMC-only metadata instead of failing.',
      recovery:
        'Wait the retryAfter seconds when present, otherwise a minute or two, before searching again. biorxiv_list_recent queries api.biorxiv.org, which this limit does not cover, so try a date-range listing meanwhile.',
    },
  ],

  async handler(input, ctx) {
    ctx.log.info('Executing biorxiv_search_preprints', {
      query: input.query,
      author: input.author,
      server: input.server,
      limit: input.limit,
    });

    // The schema already holds both bounds to YYYY-MM-DD; what it cannot see is
    // a real calendar date (2024-02-30 has the shape and no calendar holds it)
    // or the order of the two.
    if (input.date_from && !isValidCalendarDate(input.date_from)) {
      throw ctx.fail('invalid_date_range', 'date_from is not a real calendar date (YYYY-MM-DD).', {
        date_from: input.date_from,
      });
    }
    if (input.date_to && !isValidCalendarDate(input.date_to)) {
      throw ctx.fail('invalid_date_range', 'date_to is not a real calendar date (YYYY-MM-DD).', {
        date_to: input.date_to,
      });
    }
    if (input.date_from && input.date_to && input.date_from > input.date_to) {
      throw ctx.fail(
        'invalid_date_range',
        `date_from (${input.date_from}) must be on or before date_to (${input.date_to}).`,
        {
          date_from: input.date_from,
          date_to: input.date_to,
        },
      );
    }

    const epmc = getEuropePmcService();
    const biorxiv = getBiorxivApiService();
    // One budget for the search, enrichment, and both abstract lookups.
    const deadline = startCallDeadline();
    const { applied: limit, clamped } = clampLimit(
      input.limit,
      { cap: MAX_SEARCH_LIMIT, tool: 'biorxiv_search_preprints' },
      ctx,
    );

    // Step 1: EuropePMC relevance search
    let epmcSearchResult: EuropePmcSearchResult;
    try {
      epmcSearchResult = await epmc.search(
        {
          query: input.query,
          author: input.author,
          dateFrom: input.date_from,
          dateTo: input.date_to,
          limit,
          server: input.server,
          cursorMark: input.cursor_mark,
        },
        deadline,
        ctx,
      );
    } catch (err) {
      const cause = err instanceof Error ? err : new Error(String(err));
      // The service already decided this is the caller's cursor, not an outage:
      // the cursor page failed every attempt while the query's first page answered.
      if (err instanceof McpError && err.data?.reason === 'invalid_cursor_mark') {
        throw ctx.fail(
          'invalid_cursor_mark',
          cause.message,
          { cursor_mark: input.cursor_mark },
          { cause },
        );
      }
      // A 429 here is not "unreachable or a server error": the origin answered,
      // named a wait, and will answer again after it. Only the parsed wait
      // crosses over — the service already kept the upstream body out of `data`.
      const rateLimit = findRateLimit([err]);
      if (rateLimit) {
        const wait = describeWait(rateLimit.retryAfter);
        throw ctx.fail(
          'rate_limited',
          `EuropePMC search failed: ${cause.message}`,
          {
            ...(rateLimit.retryAfter !== undefined && { retryAfter: rateLimit.retryAfter }),
            recovery: {
              hint: `Wait ${wait} before searching again — EuropePMC is rate-limiting this host. biorxiv_list_recent reads api.biorxiv.org, which this limit does not cover, so try a date-range listing meanwhile.`,
            },
          },
          { cause },
        );
      }
      // Any other 4xx but a 408 timeout (a 429 left above) is EuropePMC refusing
      // this search itself: sent again unchanged, it fails the same way.
      const status = err instanceof McpError ? err.data?.status : undefined;
      if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408) {
        throw ctx.fail(
          'search_unavailable',
          `EuropePMC search failed: ${cause.message}`,
          {
            retryable: false,
            recovery: {
              hint:
                status === 414
                  ? 'The query is too long for EuropePMC (HTTP 414). Shorten it, or split its terms across several biorxiv_search_preprints calls.'
                  : `EuropePMC refused this search with HTTP ${status}, so sending it again unchanged fails the same way. Check the query against EuropePMC search syntax, or simplify it.`,
            },
          },
          { cause },
        );
      }
      throw ctx.fail('search_unavailable', `EuropePMC search failed: ${cause.message}`, undefined, {
        cause,
      });
    }

    const {
      author,
      hitCount: upstreamHitCount,
      results: epmcResults,
      nextCursorMark,
      rowCount,
    } = epmcSearchResult;
    const hitCount = upstreamHitCount ?? epmcResults.length;
    // The page token as the service sent it — blank reads as the first page.
    const cursor = input.cursor_mark?.trim();

    const queryEcho = {
      ...(input.query && { query: input.query }),
      ...(author && { author }),
      server: input.server,
      ...(input.date_from && { date_from: input.date_from }),
      ...(input.date_to && { date_to: input.date_to }),
      ...(cursor && { cursor_mark: cursor }),
      limit,
    };

    // ctx.enrich.notice is last-wins, so every qualification is collected here
    // and flushed as one string.
    const notices: string[] = [];
    // An author that is not blank yet normalizes to nothing held only double
    // quotes, so the query ran alone; the refinement guarantees there is one.
    const suppliedAuthor = input.author?.trim();
    if (suppliedAuthor && !normalizeAuthor(suppliedAuthor)) {
      notices.push(
        `Ignored author ${suppliedAuthor}: it holds nothing besides double quotes, which are stripped from the AUTH: phrase, so these results match the query alone.`,
      );
    }

    if (rowCount === 0) {
      ctx.enrich.total(hitCount);
      ctx.enrich({ queryEcho, ...(nextCursorMark && { nextCursorMark }) });
      const pastEnd = !!cursor && cursor !== '*' && hitCount > 0;
      const syntaxHint =
        upstreamHitCount === 0 && input.query ? querySyntaxHint(input.query) : undefined;
      const guidance =
        syntaxHint ??
        `Try broader search terms${author ? ', a different author spelling,' : ''} or a wider date range.`;
      const criteria =
        [
          ...(input.query ? [`"${input.query}"`] : []),
          ...(author ? [`author "${author}"`] : []),
        ].join(' and ') || 'the given criteria';
      notices.push(
        pastEnd
          ? `No results past this cursor_mark — all ${hitCount} matches were on earlier pages. Omit cursor_mark to start again from the first page.`
          : `No preprints matched ${criteria}${input.date_from || input.date_to ? ' in the specified date range' : ''}. ${guidance}`,
      );
      ctx.enrich.notice(notices.join(' '));
      return {
        preprints: [],
        partial_results: false,
      };
    }

    // Rows without a DOI are left out, so the page can hold fewer results than
    // EuropePMC returned, or none; the count keeps that from reading as fewer
    // matches. A page with none left needs the continuation said here, unless
    // the limit-cap sentence below already says it.
    const omitted = rowCount - epmcResults.length;
    if (omitted > 0) {
      const continuation =
        epmcResults.length === 0 && nextCursorMark && !clamped
          ? ' Pass nextCursorMark as cursor_mark to continue the ranked list.'
          : '';
      notices.push(
        `EuropePMC returned ${omitted} ${omitted === 1 ? 'row' : 'rows'} on this page without a DOI; ${omitted === 1 ? 'it is' : 'they are'} not shown.${continuation}`,
      );
    }

    // Step 2: Enrich the first MAX_ENRICHED_RESULTS DOIs via the bioRxiv API in
    // parallel; the rest keep their EuropePMC metadata, never looked up. Their
    // abstracts wait on no enrichment, so their lookup starts now, beside it:
    // started after, it would find the budget gone whenever one /details lookup
    // stalls, and every one of them would lose its abstract.
    const notAttempted = epmcResults
      .slice(MAX_ENRICHED_RESULTS)
      .map((epResult) => fallbackRecord(epResult, 'not_attempted'));
    const notAttemptedLookup = input.include_abstract
      ? attachAbstracts(epmc, notAttempted, deadline, ctx)
      : undefined;
    const attempted = await Promise.all(
      epmcResults
        .slice(0, MAX_ENRICHED_RESULTS)
        .map(async (epResult): Promise<EnrichedPreprint> => {
          const doi = epResult.doi;
          const isBiorxivDoi = BIORXIV_DOI_PREFIXES.some((p) => doi.startsWith(p));

          // Determine which server(s) to enrich against
          let revisions: PreprintRevision[] = [];
          // Every rejection from whichever enrichment path ran. A DOI that came back
          // empty from one server while the other never answered is not "not indexed"
          // — that is an absence neither server established.
          const rejections: unknown[] = [];

          try {
            if (input.server === 'biorxiv') {
              revisions = await biorxiv.getDetails(doi, 'biorxiv', deadline, ctx);
            } else if (input.server === 'medrxiv') {
              // DOI prefix is not a reliable discriminator — both servers share 10.1101/.
              revisions = await biorxiv.getDetails(doi, 'medrxiv', deadline, ctx);
            } else {
              // server='both': use DOI prefix as a hint to avoid a redundant call,
              // but fall back to trying both when the prefix is ambiguous.
              if (isBiorxivDoi) {
                revisions = await biorxiv.getDetails(doi, 'biorxiv', deadline, ctx);
                // If bioRxiv returned nothing, this DOI may actually live on medRxiv.
                if (revisions.length === 0) {
                  revisions = await biorxiv.getDetails(doi, 'medrxiv', deadline, ctx);
                }
              } else {
                // Both in parallel, settling on the server that holds the DOI; only
                // the lookups that had answered by then are read for a failure.
                const { hit, outcomes } = await firstHit(
                  (['biorxiv', 'medrxiv'] as const).map(
                    (server) => (signal: AbortSignal) =>
                      biorxiv.getDetails(doi, server, deadline, ctx, signal),
                  ),
                  (found) => found.length > 0,
                  ctx.signal,
                );
                if (hit) revisions = hit.value;
                for (const r of outcomes) if (r?.status === 'rejected') rejections.push(r.reason);
              }
            }
          } catch (err) {
            rejections.push(err);
          }

          const latest = revisions.at(-1);
          if (!latest) {
            // A rate limit still degrades to EuropePMC metadata like every other
            // enrichment failure — it is only labelled apart, so the caller knows a
            // wait (not a different query) is what makes the retry succeed.
            const enrichmentError: EnrichmentError =
              rejections.length === 0
                ? 'not_found'
                : findRateLimit(rejections)
                  ? 'rate_limited'
                  : 'service_error';
            return fallbackRecord(epResult, enrichmentError);
          }
          return {
            doi,
            ...(latest.title && { title: latest.title }),
            ...(latest.authors && { authors: latest.authors }),
            ...(latest.authorCorresponding && { authorCorresponding: latest.authorCorresponding }),
            ...(latest.authorCorrespondingInstitution && {
              authorCorrespondingInstitution: latest.authorCorrespondingInstitution,
            }),
            ...(latest.date && { date: latest.date }),
            ...(latest.version && { version: latest.version }),
            ...(latest.type && { type: latest.type }),
            ...(latest.license && { license: latest.license }),
            ...(latest.category && { category: latest.category }),
            server: latest.server,
            ...(latest.jatsxmlUrl && { jatsxmlUrl: latest.jatsxmlUrl }),
            ...(latest.awards && { awards: latest.awards }),
            ...(latest.publishedJournalDoi && { publishedJournalDoi: latest.publishedJournalDoi }),
            ...(input.include_abstract && latest.abstract && { abstract: latest.abstract }),
            enriched: true,
            revisionCount: revisions.length,
          };
        }),
    );

    // Step 3: abstracts for the records whose enrichment failed, from a second
    // core lookup. Both lookups degrade like enrichment does: the records they
    // cover stand without an abstract, and the notice counts them.
    const failedEnrichment = attempted.filter((p) => !p.enriched);
    const abstractFailures = (
      await Promise.all([
        notAttemptedLookup,
        input.include_abstract ? attachAbstracts(epmc, failedEnrichment, deadline, ctx) : undefined,
      ])
    ).filter((failure) => failure !== undefined);
    // A cancelled call is not a degraded result, whichever lookup the abort reached.
    ctx.signal.throwIfAborted();

    const enriched = [...attempted, ...notAttempted];
    if (clamped) {
      notices.push(
        `A limit of ${input.limit} is above the ${MAX_SEARCH_LIMIT}-result cap per call, so this page holds up to ${MAX_SEARCH_LIMIT} results${nextCursorMark ? ' — pass nextCursorMark as cursor_mark to continue the ranked list' : ''}.`,
      );
    }
    if (notAttempted.length > 0) {
      const first = MAX_ENRICHED_RESULTS + 1;
      notices.push(
        notAttempted.length === 1
          ? `Result ${first} was not enriched from bioRxiv/medRxiv — one call enriches only its first ${MAX_ENRICHED_RESULTS} ranked results — so it shows EuropePMC metadata with enrichment_error "not_attempted". Pass its DOI to biorxiv_get_preprint for the full record, or repeat this search with limit ${MAX_ENRICHED_RESULTS} or less and follow each page's nextCursorMark to have every result enriched.`
          : `Results ${first}–${enriched.length} were not enriched from bioRxiv/medRxiv — one call enriches only its first ${MAX_ENRICHED_RESULTS} ranked results — so they show EuropePMC metadata with enrichment_error "not_attempted". To have every result enriched, repeat this search with limit ${MAX_ENRICHED_RESULTS} or less and follow each page's nextCursorMark; for a few of them, pass their DOIs to biorxiv_get_preprint (up to 10 per call).`,
      );
    }

    if (abstractFailures.length > 0) {
      for (const { error } of abstractFailures) {
        ctx.log.warning('EuropePMC abstract lookup failed', { error: String(error) });
      }
      const n = abstractFailures.reduce((sum, failure) => sum + failure.records, 0);
      const rateLimit = findRateLimit(abstractFailures.map((failure) => failure.error));
      const why = rateLimit
        ? `EuropePMC is rate-limiting this host, so wait ${describeWait(rateLimit.retryAfter)} and retry the search to include them`
        : 'the EuropePMC abstract lookup failed, so retry the search to include them';
      notices.push(
        `Abstracts could not be retrieved for the ${n} ${n === 1 ? 'result' : 'results'} shown with EuropePMC metadata only — ${why}.`,
      );
    }

    ctx.enrich.total(hitCount);
    ctx.enrich({ queryEcho, ...(nextCursorMark && { nextCursorMark }) });
    // Keyed on raw rows, as nextCursorMark is: a full raw page has more past it
    // even when rows without a DOI leave fewer than the cap shown.
    if (clamped && rowCount >= MAX_SEARCH_LIMIT) {
      // truncated() writes the notice too, so it carries the composed string.
      ctx.enrich.truncated({
        shown: enriched.length,
        cap: MAX_SEARCH_LIMIT,
        guidance: notices.join(' '),
      });
    } else if (notices.length > 0) {
      ctx.enrich.notice(notices.join(' '));
    }

    return {
      preprints: enriched,
      partial_results: failedEnrichment.length + notAttempted.length > 0,
    };
  },

  format: (result) => {
    const lines: string[] = [];

    lines.push(`**${result.preprints.length} results**`);
    if (result.partial_results) {
      lines.push(
        '> Some results show EuropePMC metadata only — see enrichment_error per result for details.',
      );
    }

    for (const p of result.preprints) {
      lines.push('');
      lines.push(formatResult(p));
      lines.push(
        `*Enriched: ${p.enriched ? 'yes' : 'no (EuropePMC fallback)'}${p.enrichment_error ? ` · enrichment_error: ${p.enrichment_error}` : ''}*`,
      );
    }

    return [{ type: 'text', text: lines.join('\n') || 'No results.' }];
  },
});
