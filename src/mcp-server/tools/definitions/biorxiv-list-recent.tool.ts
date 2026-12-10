/**
 * @fileoverview biorxiv_list_recent tool — lists preprints posted or revised
 * within a date interval. Fans out to both bioRxiv and medRxiv when
 * server="both". Category filtering is applied server-side via the ?category=
 * query param, in the API's lowercase spelling. The API answers a category it
 * does not filter on with its unfiltered listing (echoing category "all"), so
 * such a leg is dropped with a notice, and a call left with no filtered page
 * raises invalid_category. Locally rejected categories may suggest close
 * matches in the effective taxonomy. A funder filter (a ROR ID, normalized and
 * checksum-validated before any call) reads the API's funder listing, with the
 * ID as a path segment, and combines with category; only bioRxiv records carry
 * funder data, so it narrows server="both" to bioRxiv with a notice and is
 * rejected with server="medrxiv". An ID the API holds no funder record for
 * raises invalid_funder rather than reading as an empty page. Funder listing
 * rows include the named funding entries bioRxiv reports.
 * The API serves 30 rows a page from any row offset and takes no size
 * parameter, so each server returns the first `limit` rows (default 30) of its
 * page from `cursor`, sliced in the service before rows are normalized, and
 * nextCursor advances by the rows served; a limit above 30 serves the whole
 * page and says so, and while a server has rows past the page the enrichment
 * discloses it as truncated. Abstracts are about three quarters of a page and
 * a listing is read for its titles and metadata, so they are omitted unless
 * include_abstract is true; nothing else in a record changes.
 * When server="both", per-server pagination state is surfaced independently,
 * including per-server cursor exhaustion: the two servers hold different result
 * counts, so one cursor can be valid for one and past the end for the other.
 * The API reports total 0 for an out-of-range cursor, so an exhausted entry is
 * flagged rather than left to read as "this server has nothing in the interval".
 * A server that never answered is a separate condition: it has no pagination
 * state at all, so it is named in failed[] — with a reason, a retryable flag,
 * and any rate-limit wait — and in the notice rather than dropped, which would
 * leave a partial result reading as a complete one.
 * When NO server answered there is nothing to qualify — an empty page is a
 * claim about what the servers reported, and none of them reported — so the
 * call raises a retryable error instead of returning an empty success, which a
 * caller branching on success-vs-error cannot tell from an empty interval.
 * @module mcp-server/tools/definitions/biorxiv-list-recent.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { clampLimit, limitSchema } from '@/mcp-server/tools/utils/limit-clamp.js';
import { type ServerFailure, serverFailure } from '@/mcp-server/tools/utils/server-failure.js';
import { getBiorxivApiService } from '@/services/biorxiv/biorxiv-service.js';
import type {
  BiorxivServer,
  ListingPreprint,
  ListingResult,
  ServerPaginationState,
  ServerParam,
} from '@/services/biorxiv/types.js';
import {
  describeWait,
  escapeMarkdown,
  findRateLimit,
  isValidCalendarDate,
  normalizeRorId,
  startCallDeadline,
} from '@/services/shared.js';

const SERVERS = ['biorxiv', 'medrxiv'] as const;
const SERVER_LABEL = { biorxiv: 'bioRxiv', medrxiv: 'medRxiv' } as const;

/** Rows api.biorxiv.org serves per listing page, /details and /funder alike: the most `limit` can hold. */
const UPSTREAM_PAGE_ROWS = 30;

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/** Human-facing server names for a notice sentence: "bioRxiv and medRxiv". */
function serverLabels(servers: readonly BiorxivServer[]): string {
  return servers.map((s) => SERVER_LABEL[s]).join(' and ');
}

// Upstream free text is escaped as it is interpolated so it renders literally —
// the abstract opens its own line, where `1. ` would start a list. DOIs and
// URLs stay raw because agents copy them back into calls.
function formatPreprint(p: ListingPreprint): string {
  const lines: string[] = [];
  lines.push(`### ${p.title ? escapeMarkdown(p.title) : p.doi}`);
  lines.push(`**DOI:** ${p.doi}`);
  if (p.date) lines.push(`**Date:** ${p.date}`);
  if (p.version) lines.push(`**Version:** ${p.version}`);
  if (p.type) lines.push(`**Type:** ${escapeMarkdown(p.type)}`);
  lines.push(`**Server:** ${p.server}`);
  if (p.category) lines.push(`**Category:** ${escapeMarkdown(p.category)}`);
  if (p.license) lines.push(`**License:** ${escapeMarkdown(p.license)}`);
  if (p.authors) lines.push(`**Authors:** ${escapeMarkdown(p.authors)}`);
  if (p.authorCorresponding)
    lines.push(`**Corresponding:** ${escapeMarkdown(p.authorCorresponding)}`);
  if (p.authorCorrespondingInstitution)
    lines.push(`**Institution:** ${escapeMarkdown(p.authorCorrespondingInstitution)}`);
  if (p.awards) lines.push(`**Awards:** ${escapeMarkdown(p.awards.join('; '))}`);
  if (p.funders) {
    lines.push('**Funders:**');
    for (const { name, rorId, award } of p.funders) {
      const link = rorId ? ` ([${rorId}](https://ror.org/${rorId}))` : '';
      const awardText = award ? ` — ${escapeMarkdownInline(award)}` : '';
      lines.push(`- ${escapeMarkdownInline(name)}${link}${awardText}`);
    }
  }
  if (p.jatsxmlUrl) lines.push(`**JATS XML:** ${p.jatsxmlUrl}`);
  if (p.publishedJournalDoi) lines.push(`**Published DOI:** ${p.publishedJournalDoi}`);
  if (p.abstract) lines.push(`\n${escapeMarkdown(p.abstract)}`);
  return lines.join('\n');
}

export const biorxivListRecentTool = tool('biorxiv_list_recent', {
  title: 'List Recent Preprints',
  description:
    'List preprints posted or revised within a date interval, optionally scoped to one server or a subject category. Returns `limit` preprints per server (default 30, up to 30 — the page api.biorxiv.org serves); continue at the `nextCursor` a page returns rather than stepping `cursor` by a fixed amount. Abstracts are omitted by default to keep the page small — pass include_abstract: true for the whole page (each row carries the latest-revision abstract of its preprint, whichever revision the row is), or call biorxiv_get_preprint (up to 10 DOIs per call) for a few. When server="both" (default), per-server pagination state is returned separately, since one cursor can be past the end of one server and inside the other — to continue a single server, pass its `nextCursor` with `server` set to that server. One server failing under server="both" does not abort the call: the other server\'s page is still returned and the failed one is named in `failed[]`, marking the result set as partial rather than complete; each entry carries a reason (upstream_unavailable or rate_limited), a retryable flag, and, for a rate limit, the wait in seconds the origin asked for. Every attempted server failing is a different case and does abort the call, with a retryable upstream_unavailable (or rate_limited) error — an empty page would otherwise be indistinguishable from an interval that genuinely holds nothing. Call biorxiv_list_categories for valid category strings; a server that answers a category filter with its unfiltered listing is left out with a notice, and invalid_category is raised when no server applied it. `funder` limits the listing to bioRxiv preprints funded by that organization, given its ROR ID; an ID api.biorxiv.org has no funder record for raises invalid_funder rather than returning an empty page.',
  annotations: { readOnlyHint: true, openWorldHint: true },

  // biorxiv_search_preprints spells its date bounds date_from / date_to.
  inputAliases: { date_from: 'start_date', date_to: 'end_date' },

  input: z.object({
    start_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD, e.g. 2025-03-04')
      .describe('Start of the date interval (YYYY-MM-DD).'),
    end_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD, e.g. 2025-03-04')
      .describe('End of the date interval (YYYY-MM-DD).'),
    server: z
      .enum(['biorxiv', 'medrxiv', 'both'])
      .default('both')
      .describe('Server to query. "both" fans out to bioRxiv and medRxiv in parallel.'),
    category: z
      .string()
      .optional()
      .describe(
        'Subject category filter, matched case-insensitively with "_" and "-" read as a space — "Cell Biology", "cell biology", "cell_biology", and "cell-biology" are the same filter. Use biorxiv_list_categories for valid values.',
      ),
    funder: z
      .string()
      .optional()
      .describe(
        'Funder filter: the funder\'s ROR ID, bare ("021nxhr62" for the US National Science Foundation) or as a URL ("https://ror.org/021nxhr62"). bioRxiv only — medRxiv records carry no funder data, so server="both" queries bioRxiv alone and server="medrxiv" is rejected. Combines with category. Look the ID up by name at ror.org.',
      ),
    cursor: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        "Row offset each queried server's page starts at. Defaults to 0, the first row. Pass a server's nextCursor to continue.",
      ),
    limit: limitSchema({
      cap: UPSTREAM_PAGE_ROWS,
      defaultLimit: UPSTREAM_PAGE_ROWS,
      capRules: {
        clamping: `One call returns at most ${UPSTREAM_PAGE_ROWS} per server, the page api.biorxiv.org serves; a larger value is served as ${UPSTREAM_PAGE_ROWS}, and the notice says so.`,
        strict: `At most ${UPSTREAM_PAGE_ROWS} per server, the page api.biorxiv.org serves.`,
      },
      describe: (capRule) =>
        `Rows to return per queried server, starting at cursor. Defaults to ${UPSTREAM_PAGE_ROWS}, a whole page. ${capRule}`,
    }),
    include_abstract: z
      .boolean()
      .default(false)
      .describe(
        "Include each preprint's abstract. Defaults to false: abstracts make up about three quarters of a page, and every other field is returned either way.",
      ),
  }),

  output: z.object({
    preprints: z
      .array(
        z
          .object({
            doi: z.string().describe('Preprint DOI.'),
            title: z.string().optional().describe('Title of the preprint.'),
            authors: z.string().optional().describe('Author list.'),
            authorCorresponding: z.string().optional().describe('Corresponding author name.'),
            authorCorrespondingInstitution: z
              .string()
              .optional()
              .describe('Corresponding author institution.'),
            date: z.string().optional().describe('Posting or revision date (YYYY-MM-DD).'),
            version: z.string().optional().describe('Revision version number.'),
            type: z.string().optional().describe('Preprint type.'),
            license: z.string().optional().describe('License identifier.'),
            category: z.string().optional().describe('Subject category.'),
            jatsxmlUrl: z.string().optional().describe('URL to the JATS XML full-text.'),
            abstract: z
              .string()
              .optional()
              .describe(
                "The preprint's latest-revision abstract, which differs from this row's own revision when a later one exists — api.biorxiv.org keeps one abstract per preprint. Present only when include_abstract is true.",
              ),
            awards: z
              .array(z.string().describe('One award value as upstream records it.'))
              .optional()
              .describe(
                'Grant award numbers from the funding statement, verbatim and deduplicated — one value can hold several grants run together without a separator. The funder listing returns these for rows with awards.',
              ),
            funders: z
              .array(
                z
                  .object({
                    name: z.string().describe('Funder name as reported by bioRxiv.'),
                    rorId: z
                      .string()
                      .optional()
                      .describe('Bare ROR ID when bioRxiv supplies a valid identifier.'),
                    award: z
                      .string()
                      .optional()
                      .describe('Award value associated with this entry, kept as one string.'),
                  })
                  .describe('One named funder entry reported by bioRxiv.'),
              )
              .optional()
              .describe(
                'Named funding associations in upstream order. Present on rows from the bioRxiv funder listing when it identifies a funder.',
              ),
            publishedJournalDoi: z
              .string()
              .optional()
              .describe('Published journal DOI when this preprint has been accepted.'),
            server: z
              .enum(['biorxiv', 'medrxiv'])
              .describe(
                'Server the preprint was listed on — accepted as the server input of every tool.',
              ),
          })
          .describe('A single preprint entry.'),
      )
      .describe('Preprints in the requested date interval.'),
    pagination: z
      .object({
        biorxiv: z
          .object({
            cursor: z.number().describe('Current cursor (offset used for this page).'),
            total: z
              .number()
              .describe(
                'Rows bioRxiv lists in the interval for these filters — one per revision posted in it, so a preprint revised in the interval counts once per version. For the number of new preprints, read newPreprints.',
              ),
            newPreprints: z
              .number()
              .int()
              .optional()
              .describe(
                'Preprints whose first version posted on bioRxiv in the interval, for these filters — the rows with version "1" across every page of the listing, as bioRxiv counts them. Absent when bioRxiv reports no count, as on an exhausted entry; never a 0 standing in for an unknown count.',
              ),
            nextCursor: z
              .number()
              .optional()
              .describe(
                "Cursor for the next page, when rows remain on bioRxiv past this one: this page's cursor plus the rows it served. Pass it as cursor to continue, at any limit.",
              ),
            exhausted: z
              .boolean()
              .optional()
              .describe(
                'True when this cursor is past bioRxiv\'s last page: no records came back at a non-zero cursor. The API reports total 0 for an out-of-range cursor, so "total" is not the interval total here — step back to a lower cursor to read it.',
              ),
          })
          .optional()
          .describe('bioRxiv pagination state. Present when server is "biorxiv" or "both".'),
        medrxiv: z
          .object({
            cursor: z.number().describe('Current cursor (offset used for this page).'),
            total: z
              .number()
              .describe(
                'Rows medRxiv lists in the interval for these filters — one per revision posted in it, so a preprint revised in the interval counts once per version. For the number of new preprints, read newPreprints.',
              ),
            newPreprints: z
              .number()
              .int()
              .optional()
              .describe(
                'Preprints whose first version posted on medRxiv in the interval, for these filters — the rows with version "1" across every page of the listing, as medRxiv counts them. Absent when medRxiv reports no count, as on an exhausted entry; never a 0 standing in for an unknown count.',
              ),
            nextCursor: z
              .number()
              .optional()
              .describe(
                "Cursor for the next page, when rows remain on medRxiv past this one: this page's cursor plus the rows it served. Pass it as cursor to continue, at any limit.",
              ),
            exhausted: z
              .boolean()
              .optional()
              .describe(
                'True when this cursor is past medRxiv\'s last page: no records came back at a non-zero cursor. The API reports total 0 for an out-of-range cursor, so "total" is not the interval total here — step back to a lower cursor to read it.',
              ),
          })
          .optional()
          .describe(
            'medRxiv pagination state. Present when server is "medrxiv" or "both", except under a funder filter, which queries bioRxiv only.',
          ),
      })
      .describe('Per-server pagination state. Advance each server independently.'),
    failed: z
      .array(
        z
          .object({
            server: z.enum(['biorxiv', 'medrxiv']).describe('Server whose listing request failed.'),
            error: z.string().describe('What went wrong on that server.'),
            reason: z
              .enum(['upstream_unavailable', 'rate_limited'])
              .describe(
                'Why this server failed: upstream_unavailable (the server never answered, so its records could not be listed), or rate_limited (api.biorxiv.org returned HTTP 429 — the same as upstream_unavailable except that the origin named a wait).',
              ),
            retryable: z
              .boolean()
              .describe(
                'True when retrying may include this server — set for upstream_unavailable and rate_limited alike.',
              ),
            retryAfter: z
              .number()
              .optional()
              .describe(
                'Seconds api.biorxiv.org asked the caller to wait before the next request. Present only on a rate_limited entry whose response carried a usable Retry-After header.',
              ),
          })
          .describe('A server that did not answer.'),
      )
      .describe(
        'Servers that did not answer, so their records are missing from "preprints" and they have no "pagination" entry. Non-empty means this result set is partial — retry to include them, after any retryAfter wait. Only populated when server="both", and never holding every attempted server: when none answered, the call fails with upstream_unavailable or rate_limited instead of returning a page. A single-server failure likewise surfaces as a tool error. Distinct from an exhausted pagination entry, where the server answered.',
      ),
  }),

  // Agent-facing context on the success path — recovery guidance for empty results and
  // per-server taxonomy routing notes. Populated via ctx.enrich so it reaches both
  // structuredContent and content[]; never rides in the domain return.
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance on how to read this result set: which servers did not answer, which ignored the category filter (their unfiltered records are left out), that a funder filter limited server="both" to bioRxiv, which cursors are past the end, a limit above the 30-row page, which servers have rows past this page, and — when nothing came back — the applied filters and how to broaden them. All applicable qualifications are composed into one string.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        "True when at least one server has rows past this page — continue at that server's nextCursor. Absent when every server queried is on its last page.",
      ),
    shown: z
      .number()
      .optional()
      .describe('Preprints on this page, across every server queried. Set with truncated.'),
    cap: z
      .number()
      .optional()
      .describe(
        'Most preprints this page can hold: rows per server (limit, or 30 when limit asked for more) times the servers queried. Set with truncated.',
      ),
    categoryNote: z
      .string()
      .optional()
      .describe(
        'Present when server="both" and the category exists in only one server\'s taxonomy. Explains which server was queried and why the other was excluded.',
      ),
  },

  errors: [
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'end_date is before start_date, or either date names no calendar day (2024-02-30, 2024-13-01).',
      recovery: 'Provide valid YYYY-MM-DD dates where start_date is on or before end_date.',
    },
    {
      reason: 'invalid_category',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The category is outside the effective server taxonomy, which may yield spelling suggestions, or api.biorxiv.org ignored it and returned the unfiltered listing on every server that answered.',
      recovery: 'Call biorxiv_list_categories to get valid category strings and retry.',
    },
    {
      reason: 'invalid_funder',
      code: JsonRpcErrorCode.ValidationError,
      when: 'funder is not a well-formed ROR ID (pattern or checksum), is combined with server="medrxiv", or is a ROR ID api.biorxiv.org has no funder record for.',
      recovery:
        'Look up the funder by name at ror.org and pass its ROR ID, bare (021nxhr62) or as https://ror.org/021nxhr62, with server "biorxiv" or "both".',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      retryable: true,
      when: 'Every attempted server failed against api.biorxiv.org, so no page was retrieved and an empty interval could not be established.',
      recovery:
        'Retry the request after a short delay — the interval may well hold preprints; api.biorxiv.org did not answer.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      retryable: true,
      when: 'Every attempted server failed and at least one was rejected with HTTP 429 by api.biorxiv.org.',
      recovery:
        'Wait the retryAfter seconds when present, otherwise a minute or two, before retrying — every preprint metadata tool queries the same origin, so none of them will answer sooner.',
    },
  ],

  async handler(input, ctx) {
    ctx.log.info('Executing biorxiv_list_recent', {
      start_date: input.start_date,
      end_date: input.end_date,
      server: input.server,
      cursor: input.cursor,
      limit: input.limit,
      category: input.category,
      funder: input.funder,
    });

    // The schema has checked the shape; reject overflow days like 2024-02-30
    // that the shape accepts but no calendar holds, then an inverted range.
    if (!isValidCalendarDate(input.start_date) || !isValidCalendarDate(input.end_date)) {
      throw ctx.fail('invalid_date_range', 'Date must be a real calendar date (YYYY-MM-DD).');
    }
    if (input.start_date > input.end_date) {
      throw ctx.fail(
        'invalid_date_range',
        `start_date (${input.start_date}) must be on or before end_date (${input.end_date}).`,
      );
    }

    // Validate funder before any call. The API takes only the bare 9-character ROR
    // ID, and a mistyped one fails its checksum here rather than upstream.
    const funderInput = input.funder?.trim();
    const funder = funderInput ? normalizeRorId(funderInput) : undefined;
    if (funderInput && !funder) {
      throw ctx.fail(
        'invalid_funder',
        `"${funderInput}" is not a valid ROR ID — expected 9 characters: 0, six letters or digits, and two checksum digits (e.g. 021nxhr62), bare or after https://ror.org/.`,
        { funder: funderInput },
      );
    }
    if (funder && input.server === 'medrxiv') {
      throw ctx.fail(
        'invalid_funder',
        'The funder filter applies to bioRxiv only — medRxiv records carry no funder data, so a medRxiv funder listing is always empty.',
        {
          funder,
          recovery: {
            hint: 'Set server to "biorxiv" or "both" (which queries bioRxiv alone under a funder filter), or omit funder to list medRxiv.',
          },
        },
      );
    }
    // Only bioRxiv carries funder data, so a funder filter narrows "both" to bioRxiv.
    const target: ServerParam = funder && input.server === 'both' ? 'biorxiv' : input.server;

    // Validate category — trim before checking, and validate against the target server(s)
    const service = getBiorxivApiService();
    const category = input.category?.trim() || undefined;
    if (category && !service.isValidCategory(category, target)) {
      const serverLabel = target === 'both' ? 'bioRxiv or medRxiv' : target;
      const scope = target === input.server ? '' : ' (a funder filter queries bioRxiv only)';
      const names = service.suggestCategories(category, target);
      const suggestion = names.length ? ` Did you mean ${names.join(', ')}?` : '';
      throw ctx.fail(
        'invalid_category',
        `Category "${category}" is not valid for ${serverLabel}${scope}.${suggestion}`,
      );
    }
    const filters = { category, funder };
    const { applied: limit, clamped } = clampLimit(
      input.limit,
      { cap: UPSTREAM_PAGE_ROWS, tool: 'biorxiv_list_recent' },
      ctx,
    );
    const deadline = startCallDeadline();

    type PaginationEntry = ServerPaginationState & {
      nextCursor?: number;
      exhausted?: boolean;
    };

    const pagination: {
      biorxiv?: PaginationEntry;
      medrxiv?: PaginationEntry;
    } = {};

    const failed: ServerFailure[] = [];
    // Raw rejection values alongside failed[], so the all-failed branch can tell
    // a rate limit from a generic outage and preserve the original as `cause`.
    const rejections: unknown[] = [];

    // No server returned a usable page. A rate limit outranks a generic outage:
    // both say "retry", but only one says when, and retrying sooner would land
    // inside the same limit.
    const unanswered = (message: string, servers: BiorxivServer[]) => {
      const rateLimit = findRateLimit(rejections);
      if (rateLimit) {
        const wait = describeWait(rateLimit.retryAfter);
        return ctx.fail(
          'rate_limited',
          message,
          {
            servers,
            ...(rateLimit.retryAfter !== undefined && { retryAfter: rateLimit.retryAfter }),
            recovery: {
              hint: `Wait ${wait} before retrying — api.biorxiv.org is rate-limiting this host, and every preprint metadata tool queries the same origin.`,
            },
          },
          { cause: rejections[0] },
        );
      }
      return ctx.fail('upstream_unavailable', message, { servers }, { cause: rejections[0] });
    };

    // ctx.enrich.notice is last-wins, so every qualification that applies to this
    // result set is collected here and flushed as one string before returning.
    const notices: string[] = [];

    // The absent medRxiv entry needs the same explanation a server-exclusive
    // category gets, or it reads as medRxiv having been skipped by accident.
    if (target !== input.server) {
      notices.push(
        'The funder filter applies to bioRxiv only — medRxiv records carry no funder data — so only bioRxiv was queried and there is no medRxiv pagination entry.',
      );
    }

    function toPaginationEntry(r: ListingResult): PaginationEntry {
      // The service drops no row after its slice, so the rows returned are the
      // rows served; a page that served none has nowhere to continue from.
      const next = r.pagination.cursor + r.preprints.length;
      const nextCursor = r.preprints.length > 0 && next < r.pagination.total ? next : undefined;
      // Zero records at a non-zero cursor means the cursor overshot this server's
      // last page; the API's total 0 for that request is an artifact, not a count.
      const exhausted = r.preprints.length === 0 && r.pagination.cursor > 0;
      return {
        ...r.pagination,
        ...(nextCursor !== undefined && { nextCursor }),
        ...(exhausted && { exhausted }),
      };
    }

    let allPreprints: ListingPreprint[] = [];

    // The API answers a category it does not filter on with its unfiltered
    // listing, echoing category "all". That page is never returned as filtered:
    // a leg that did so is dropped, and a call left with no filtered page fails.
    const ignoredCategory = (servers: BiorxivServer[]) =>
      ctx.fail(
        'invalid_category',
        `api.biorxiv.org ignored category "${category}" on ${serverLabels(servers)} and returned its unfiltered listing, so no filtered page is available.`,
        {
          category,
          servers,
          recovery: {
            hint: `Omit category to page the unfiltered listing, or pick a different category from biorxiv_list_categories — api.biorxiv.org is not filtering on "${category}".`,
          },
        },
      );

    // When server="both" and a category is given, check membership per-server once.
    // A category that exists in only one taxonomy (inBx !== inMx) collapses the
    // request onto that server alone — querying the other would return an
    // unfiltered page mixed in with the filtered one under a filtered-looking
    // request. Shared categories (Pathology) and no-category requests still fan
    // out to both servers.
    const inBx = target === 'both' && !!category && service.isValidCategory(category, 'biorxiv');
    const inMx = target === 'both' && !!category && service.isValidCategory(category, 'medrxiv');
    const exclusiveServer: BiorxivServer | undefined =
      inBx === inMx ? undefined : inBx ? 'biorxiv' : 'medrxiv';

    if (target === 'both' && category && exclusiveServer) {
      ctx.enrich({
        categoryNote:
          exclusiveServer === 'biorxiv'
            ? `Category "${category}" is specific to bioRxiv — only bioRxiv was queried. medRxiv was not included because its taxonomy has no such category.`
            : `Category "${category}" is specific to medRxiv — only medRxiv was queried. bioRxiv was not included because its taxonomy has no such category.`,
      });
    }

    // One leg: an explicit server, or a "both" request collapsed onto bioRxiv by a
    // funder filter or onto the server owning a server-exclusive category.
    const singleServer = exclusiveServer ?? (target === 'both' ? undefined : target);
    const legs: readonly BiorxivServer[] = singleServer ? [singleServer] : SERVERS;

    if (singleServer) {
      const r = await service
        .getListing(
          singleServer,
          input.start_date,
          input.end_date,
          input.cursor,
          limit,
          filters,
          deadline,
          ctx,
        )
        .catch((err: unknown) => {
          // A listing the caller's cancellation stopped is that cancellation.
          ctx.signal.throwIfAborted();
          rejections.push(err);
          throw unanswered(`${SERVER_LABEL[singleServer]} did not answer — ${errorMessage(err)}`, [
            singleServer,
          ]);
        });
      // No funder record means no filter was applied at all — the empty page
      // says nothing about what the funder posted.
      if (r.funderNotFound) {
        throw ctx.fail(
          'invalid_funder',
          `api.biorxiv.org has no funder record for ROR ID ${funder}, so it cannot filter on it — this is not an empty result.`,
          {
            funder,
            recovery: {
              hint: `Confirm the ROR ID at ror.org and that it names the funding body itself. For a parent organization, try the ROR ID of the member institute that made the award, which api.biorxiv.org may hold on record instead.`,
            },
          },
        );
      }
      if (r.categoryIgnored) throw ignoredCategory([singleServer]);
      pagination[singleServer] = toPaginationEntry(r);
      allPreprints = r.preprints;
    } else {
      // Fan out to both servers. Any category here is shared by both taxonomies,
      // so it applies to each; with no category both return unfiltered pages.
      // A funder filter never reaches this branch — it narrows the call to bioRxiv.
      const settled = await Promise.allSettled(
        SERVERS.map((server) =>
          service.getListing(
            server,
            input.start_date,
            input.end_date,
            input.cursor,
            limit,
            filters,
            deadline,
            ctx,
          ),
        ),
      );
      // A cancelled call is not a partial result, whichever leg the abort reached first.
      ctx.signal.throwIfAborted();

      // Servers that answered but ignored the category filter — their pages are
      // unfiltered, so they are left out rather than mixed in with filtered ones.
      const ignored: BiorxivServer[] = [];
      for (const [i, result] of settled.entries()) {
        const server = SERVERS[i] as BiorxivServer;
        if (result.status === 'rejected') {
          ctx.log.warning(`${SERVER_LABEL[server]} listing failed`, {
            error: String(result.reason),
          });
          failed.push(serverFailure(server, result.reason));
          rejections.push(result.reason);
        } else if (result.value.categoryIgnored) {
          ctx.log.warning(`${SERVER_LABEL[server]} ignored the category filter`, { category });
          ignored.push(server);
        } else {
          pagination[server] = toPaginationEntry(result.value);
          allPreprints.push(...result.value.preprints);
        }
      }

      // Every server that answered ignored the filter: there is no filtered page
      // to return, and retrying will not produce one.
      if (ignored.length === SERVERS.length) throw ignoredCategory(ignored);

      // Nothing usable came back and at least one server never answered. An
      // empty page here is not a result — it is the absence of one — and a
      // caller branching on success-vs-error cannot tell the two apart from a
      // notice string. Raise the same retryable error the other DOI-resolving
      // tools raise for their own nothing-answered case: the server that failed
      // may still return a filtered page on retry.
      if (failed.length + ignored.length === SERVERS.length) {
        const detail = [
          ...failed.map((f) => `${SERVER_LABEL[f.server]}: ${f.error}`),
          ...ignored.map((s) => `${SERVER_LABEL[s]} ignored the category filter "${category}"`),
        ].join('; ');
        throw unanswered(
          ignored.length === 0
            ? `Neither bioRxiv nor medRxiv answered — ${detail}`
            : `No server returned a usable page — ${detail}`,
          failed.map((f) => f.server),
        );
      }

      // A server that never answered contributes no pagination entry, so nothing
      // else in the response distinguishes "that server had no preprints" from
      // "that server was never heard from". This is the qualification that changes
      // how every other number here reads, so it leads the notice.
      if (failed.length > 0) {
        const labels = serverLabels(failed.map((f) => f.server));
        notices.push(
          `${labels} did not answer, so this result set is partial — it holds no ${labels} records. See failed[] for the error and retry to include them.`,
        );
      }

      // An ignored filter answered, so it is not in failed[] and a retry will not
      // change it — but its absent pagination entry needs the same explanation.
      // Only a sent category can be ignored, so `category` is set whenever ignored[] is not empty.
      if (ignored.length > 0 && category) {
        const labels = serverLabels(ignored);
        notices.push(
          `${labels} ignored the category filter "${escapeMarkdownInline(category)}" and returned its unfiltered listing, so its records were left out — only the filtered results are shown.`,
        );
      }

      // One server's cursor overshot while the other still returned records. The
      // fully-empty branch below does not fire, so without this nothing qualifies
      // the exhausted server's total 0 — it reads as "no preprints in the interval".
      const exhaustedServers = SERVERS.filter((s) => pagination[s]?.exhausted);
      if (exhaustedServers.length > 0 && allPreprints.length > 0) {
        notices.push(
          `Cursor ${input.cursor} is past the last available page on ${serverLabels(exhaustedServers)} — that entry is marked exhausted and its total of 0 is an out-of-range artifact, not the interval total. Lower the cursor to page that server.`,
        );
      }
    }

    if (clamped) {
      notices.push(
        `A limit of ${input.limit} is above the ${UPSTREAM_PAGE_ROWS}-row page api.biorxiv.org serves, so this page holds up to ${UPSTREAM_PAGE_ROWS} rows per server.`,
      );
    }

    // "Nothing here" is a claim about what the servers reported, and by this point
    // one has: every branch above either records a pagination entry or throws.
    if (allPreprints.length === 0) {
      // Detect cursor-overshoot: cursor > 0 but zero results — filters are fine, cursor is past the end
      if (input.cursor > 0) {
        notices.push(
          `Cursor ${input.cursor} is past the last available page for this date/filter combination. Set cursor to a lower offset.`,
        );
      } else {
        const filterDesc = [
          `dates ${input.start_date}–${input.end_date}`,
          category ? `category "${escapeMarkdownInline(category)}"` : null,
          funder ? `funder ${funder}` : null,
          target !== 'both' ? `server "${target}"` : null,
        ]
          .filter(Boolean)
          .join(', ');
        const removable = [category && 'category', funder && 'funder'].filter(Boolean).join(' or ');
        notices.push(
          `No preprints found for ${filterDesc}. Try widening the date range${removable ? ` or removing the ${removable} filter` : ''}.`,
        );
      }
    }

    const continuing = SERVERS.filter((s) => pagination[s]?.nextCursor !== undefined);
    if (continuing.length > 0) {
      const where = continuing
        .map((s) => `${SERVER_LABEL[s]} (next cursor ${pagination[s]?.nextCursor})`)
        .join(' and ');
      // Kept at "both", a server already on its last page is re-requested on every
      // later page, and a failed one would start at the other's cursor, past rows
      // it never served — so one continuing server is always named. Retrying at
      // this page's cursor is what includes a failed server.
      const [only] = continuing;
      const how =
        legs.length > 1 && continuing.length === 1
          ? `pass that nextCursor as cursor with server set to "${only}" to continue it`
          : "pass a server's nextCursor as cursor to continue it";
      notices.push(`More rows remain past this page on ${where} — ${how}.`);
      // truncated() writes the notice too, so it carries the composed string.
      ctx.enrich.truncated({
        shown: allPreprints.length,
        cap: limit * legs.length,
        guidance: notices.join(' '),
      });
    } else if (notices.length > 0) {
      ctx.enrich.notice(notices.join(' '));
    }

    const preprints = input.include_abstract
      ? allPreprints
      : allPreprints.map(({ abstract: _abstract, ...rest }) => rest);
    return { preprints, pagination, failed };
  },

  format: (result) => {
    const lines: string[] = [];

    // Pagination summary
    for (const server of SERVERS) {
      const p = result.pagination[server];
      if (!p) continue;
      let line = `**${SERVER_LABEL[server]}:** page offset ${p.cursor}, total ${p.total}`;
      if (p.newPreprints !== undefined)
        line += `, ${p.newPreprints} new preprint${p.newPreprints === 1 ? '' : 's'}`;
      if (p.nextCursor !== undefined) line += ` — next cursor: ${p.nextCursor}`;
      else if (!p.exhausted) line += ' (last page)';
      if (p.exhausted)
        line +=
          ' — cursor exhausted: past the last available page, no records at this offset (the total shown is an out-of-range artifact, not the interval total)';
      lines.push(line);
    }

    // A failed server has no pagination line of its own, so it is listed here to
    // keep the per-server summary complete — its silent absence is what makes a
    // partial result look complete.
    for (const f of result.failed) {
      lines.push(
        `**${SERVER_LABEL[f.server]}:** server did not answer — no records from it are included (${f.error}; ${f.reason}, retryable: ${f.retryable}${f.retryAfter === undefined ? '' : `, retry after: ${f.retryAfter}s`})`,
      );
    }

    if (result.preprints.length === 0) {
      return [{ type: 'text', text: lines.join('\n') }];
    }

    lines.push(`\n## Preprints (${result.preprints.length} shown)`);
    for (const p of result.preprints) {
      lines.push('');
      lines.push(formatPreprint(p as ListingPreprint));
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
