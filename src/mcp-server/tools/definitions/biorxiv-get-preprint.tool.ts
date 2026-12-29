/**
 * @fileoverview biorxiv_get_preprint tool — fetches full metadata, abstract,
 * all revision history, and published-journal DOI for one or more preprints
 * by DOI. Parse bare DOIs, pasted forms, and dated early article URLs.
 * Each resolved preprint returns all revisions in a single response. Every entry is
 * classified before any request: an unparseable one goes to failed[], a repeat
 * of a reference already seen is dropped, and only the first 10 distinct references are
 * looked up — the rest are returned in unprocessed[], never fetched, so a call
 * stays bounded under the call's single deadline. When
 * server="both", each DOI fans out across bioRxiv and medRxiv in parallel and
 * settles the moment the server holding it answers, cutting the other lookup
 * short; per-DOI failures are reported in failed[] rather than aborting the batch.
 * All three lists follow input order, whichever lookup answers first.
 * A DOI is only reported as not found when every attempted server answered
 * with an empty collection — if a server never answered, the DOI is reported
 * as upstream-unavailable and retryable, on both the per-DOI and batch surfaces.
 * A lookup the origin rate-limited (HTTP 429) is separated from a generic
 * upstream failure and carries the origin's Retry-After wait, because that wait
 * is the one thing that tells a caller when a retry can succeed.
 * @module mcp-server/tools/definitions/biorxiv-get-preprint.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getBiorxivApiService } from '@/services/biorxiv/biorxiv-service.js';
import type { BiorxivServer, PreprintRevision } from '@/services/biorxiv/types.js';
import { isNumberedRevision, pdfUrl } from '@/services/download-pdf.js';
import { EARLY_DOI_RECOVERY, resolveEarlyDoi } from '@/services/resolve-early-doi.js';
import {
  describeWait,
  detailsNotFoundHint,
  escapeMarkdown,
  findRateLimit,
  firstHit,
  parseDoiReference,
  startCallDeadline,
} from '@/services/shared.js';

// Upstream free text is escaped as it is interpolated so it renders literally;
// DOIs and URLs stay raw because agents copy them back into calls.
function formatRevision(r: z.infer<typeof RevisionSchema>): string {
  const lines: string[] = [];
  lines.push(`#### v${r.version ?? '?'} — ${r.date ?? 'unknown date'}`);
  if (r.title) lines.push(`**Title:** ${escapeMarkdown(r.title)}`);
  lines.push(`**DOI:** ${r.doi}`);
  lines.push(`**Server:** ${r.server}`);
  if (r.type) lines.push(`**Type:** ${escapeMarkdown(r.type)}`);
  if (r.category) lines.push(`**Category:** ${escapeMarkdown(r.category)}`);
  if (r.license) lines.push(`**License:** ${escapeMarkdown(r.license)}`);
  if (r.authors) lines.push(`**Authors:** ${escapeMarkdown(r.authors)}`);
  if (r.authorCorresponding)
    lines.push(`**Corresponding:** ${escapeMarkdown(r.authorCorresponding)}`);
  if (r.authorCorrespondingInstitution)
    lines.push(`**Institution:** ${escapeMarkdown(r.authorCorrespondingInstitution)}`);
  if (r.awards) lines.push(`**Awards:** ${escapeMarkdown(r.awards.join('; '))}`);
  if (r.jatsxmlUrl) lines.push(`**JATS XML:** ${r.jatsxmlUrl}`);
  if (r.pdfUrl) lines.push(`**PDF:** ${r.pdfUrl}`);
  if (r.publishedJournalDoi) lines.push(`**Published Journal DOI:** ${r.publishedJournalDoi}`);
  if (r.abstract) lines.push(`\n**Abstract:** ${escapeMarkdown(r.abstract)}`);
  return lines.join('\n');
}

function formatPreprint(doi: string, revisions: z.infer<typeof RevisionSchema>[]): string {
  if (revisions.length === 0) return '';
  const latest = revisions[revisions.length - 1];
  const lines: string[] = [];
  // Header carries only the preprint-level identity; every metadata field —
  // including revision-specific titles and authors — is rendered per-revision
  // by formatRevision() so content[] matches structuredContent for all revisions.
  lines.push(`### ${latest?.title ? escapeMarkdown(latest.title) : doi}`);
  lines.push(`**DOI:** ${doi}`);
  lines.push(`\n#### Revisions (${revisions.length} total)`);
  for (const rev of revisions) {
    lines.push('');
    lines.push(formatRevision(rev));
  }
  return lines.join('\n');
}

const RevisionSchema = z.object({
  doi: z.string().describe('Preprint DOI.'),
  title: z.string().optional().describe('Title.'),
  authors: z.string().optional().describe('Author list.'),
  authorCorresponding: z.string().optional().describe('Corresponding author name.'),
  authorCorrespondingInstitution: z
    .string()
    .optional()
    .describe('Corresponding author institution.'),
  date: z.string().optional().describe('Revision date (YYYY-MM-DD).'),
  version: z.string().optional().describe('Revision version number.'),
  type: z.string().optional().describe('Preprint type.'),
  license: z.string().optional().describe('License identifier.'),
  category: z.string().optional().describe('Subject category.'),
  jatsxmlUrl: z.string().optional().describe('URL to the JATS XML full-text.'),
  pdfUrl: z
    .string()
    .optional()
    .describe('Publisher PDF link for this numbered revision. Availability is not checked.'),
  abstract: z
    .string()
    .optional()
    .describe(
      "The preprint's current abstract, present on the latest revision only: api.biorxiv.org keeps one abstract per preprint and repeats it on every revision. For an earlier revision's own abstract, use biorxiv_get_fulltext with its version input. If HTML is refused, the tool can also read the revision's publisher JATS XML.",
    ),
  awards: z
    .array(z.string().describe('One award value as upstream records it.'))
    .optional()
    .describe(
      'Grant award numbers from the funding statement, verbatim and deduplicated — one value can hold several grants run together without a separator. api.biorxiv.org sends funding data only on its funder listing, so a DOI lookup carries none: biorxiv_list_recent with a funder filter returns awards on its rows. Funder names are not included.',
    ),
  publishedJournalDoi: z.string().optional().describe('Published journal DOI when accepted.'),
  server: z
    .enum(['biorxiv', 'medrxiv'])
    .describe('Server the revision was found on — accepted as the server input of every tool.'),
});

/** Distinct references one call looks up; the rest are returned in `unprocessed`. */
const MAX_LOOKUPS = 10;

/** Entries a batch-level error message names before counting the rest. */
const MAX_ECHOED = 10;

/** The first MAX_ECHOED entries, then a count of the rest — a 200-entry batch stays one short line. */
function echoEntries(entries: readonly string[]): string {
  const rest = entries.length - MAX_ECHOED;
  const named = entries.slice(0, MAX_ECHOED).join(', ');
  return rest > 0 ? `${named}, and ${rest} more` : named;
}

export const biorxivGetPreprintTool = tool('biorxiv_get_preprint', {
  title: 'Get Preprint by DOI',
  inputAliases: { doi: 'dois' },
  description:
    'Fetch metadata, all revisions, JATS XML and revision PDF links, and the published journal DOI for bioRxiv or medRxiv preprints. The API supplies the abstract for the latest revision only. Accepts DOIs of the form 10.NNNN/… and publisher article links, including dated early PDF URLs. Checks the first 10 distinct valid references and returns the rest in unprocessed[] for the next call. Unparseable entries go to failed[]. Successful references to the same DOI share one result. With server="both" (default), checks both servers for a bare DOI and uses the named publisher for a dated early link. The revisions name the answering server. failed[] reports each unsuccessful reference with a reason and retryable flag. A rate-limited entry carries the requested wait when supplied. Results follow input order.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    dois: z
      .array(
        z
          .string()
          .describe(
            'Preprint DOI (e.g. 10.1101/2024.01.15.575123 or 10.64898/2026.05.07.723463), doi.org URL, or publisher article link, including dated early PDF URLs. Accepts doi: labels, vN, and recognized page suffixes such as .full. Returns the bare DOI and all revisions.',
          ),
      )
      .min(1)
      .max(200)
      .describe(
        'Up to 200 preprint references. Looks up the first 10 distinct valid references and returns the rest in unprocessed.',
      ),
    server: z
      .enum(['biorxiv', 'medrxiv', 'both'])
      .default('both')
      .describe('Server to query. "both" checks bioRxiv and medRxiv in parallel for each DOI.'),
  }),

  output: z.object({
    preprints: z
      .array(
        z
          .object({
            doi: z
              .string()
              .describe(
                'The requested DOI in bare form (any URL, doi: prefix, or suffix removed).',
              ),
            revisions: z
              .array(RevisionSchema.describe('A single preprint revision.'))
              .describe('All revisions for this preprint, earliest first.'),
          })
          .describe('A preprint and all its revisions.'),
      )
      .describe('Successfully resolved preprints with their full revision history.'),
    failed: z
      .array(
        z
          .object({
            doi: z
              .string()
              .describe(
                'Failed reference, as a bare DOI or as sent for dated early URLs and invalid input.',
              ),
            error: z.string().describe('Error description.'),
            reason: z
              .enum([
                'not_found',
                'invalid_doi_format',
                'early_doi_unresolved',
                'upstream_unavailable',
                'rate_limited',
              ])
              .describe(
                'not_found means a confirmed miss in scope. For a bare DOI, every attempted server answered with an empty collection. invalid_doi_format means malformed input. early_doi_unresolved means the dated URL did not establish one DOI and revision. upstream_unavailable means a failed lookup prevented confirming absence. rate_limited means the publisher or API returned HTTP 429.',
              ),
            retryable: z
              .boolean()
              .describe(
                'True when retrying this DOI may succeed — set for upstream_unavailable and rate_limited. A not_found or invalid_doi_format entry will not change on retry.',
              ),
            retryAfter: z
              .number()
              .optional()
              .describe(
                'Seconds the origin asked the caller to wait before the next request. Present only on a rate_limited entry whose response carried a usable Retry-After header.',
              ),
          })
          .describe('A DOI that failed to resolve.'),
      )
      .describe('DOIs that could not be resolved, with per-DOI error details.'),
    unprocessed: z
      .array(z.string().describe('A bare DOI or dated early URL that was not looked up.'))
      .describe(
        'Distinct valid references after the first 10, in input order. These were skipped. Pass them as dois in another call to continue. An empty list means every distinct valid reference was checked.',
      ),
  }),

  // Disclosure of the per-call lookup cap, set only when DOIs were left in
  // unprocessed — optional so a call that looked up everything carries none.
  enrichment: {
    truncated: z
      .boolean()
      .optional()
      .describe('True when DOIs past the first 10 were left in unprocessed.'),
    shown: z.number().optional().describe('Distinct DOIs looked up in this call.'),
    cap: z.number().optional().describe('The most distinct DOIs one call looks up.'),
    notice: z
      .string()
      .optional()
      .describe(
        'How to look up the DOIs left in unprocessed, and how many failed[] entries are retryable alongside them.',
      ),
  },

  errors: [
    {
      reason: 'doi_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Every DOI looked up resolves to empty collections on all requested servers, with every server answering, and no DOI was left in unprocessed.',
      recovery:
        'Verify a preprint DOI or retry with server="both" after a single-server lookup. If this is a journal article DOI, try biorxiv_get_published_version.',
    },
    {
      reason: 'invalid_doi_format',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Every input entry fails to match the 10.NNNN/ pattern, even after URL, doi:, and suffix stripping.',
      recovery:
        'Correct the DOI format — bioRxiv DOIs start with 10.1101/ or 10.64898/ followed by the manuscript ID.',
    },
    {
      reason: 'early_doi_unresolved',
      code: JsonRpcErrorCode.ValidationError,
      retryable: false,
      when: 'A dated publisher URL does not identify a unique DOI and revision.',
      recovery: EARLY_DOI_RECOVERY,
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      retryable: true,
      when: 'No DOI resolved, none was left in unprocessed, and a failed publisher or API lookup prevented confirming absence.',
      recovery:
        'Retry the request after a short delay — the DOIs may well exist; api.biorxiv.org did not answer.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      retryable: true,
      when: 'No DOI resolved, none was left in unprocessed, and at least one publisher or API lookup returned HTTP 429.',
      recovery:
        'Wait the retryAfter seconds when present, otherwise a minute or two, before retrying — every preprint metadata tool queries the same origin, so none of them will answer sooner.',
    },
  ],

  async handler(input, ctx) {
    ctx.log.info('Executing biorxiv_get_preprint', {
      doiCount: input.dois.length,
      server: input.server,
    });

    const service = getBiorxivApiService();
    const deadline = startCallDeadline();

    type PreprintResult = { doi: string; revisions: PreprintRevision[] };
    type FailureReason =
      | 'early_doi_unresolved'
      | 'not_found'
      | 'invalid_doi_format'
      | 'upstream_unavailable'
      | 'rate_limited';
    type FailedResult = {
      doi: string;
      error: string;
      reason: FailureReason;
      retryable: boolean;
      retryAfter?: number;
    };

    // Raw rejection values across every DOI, kept so the batch-level throw can
    // classify the failure the same way the per-DOI entries were classified.
    const rejectionErrors: unknown[] = [];
    const earlyMissHints = new Map<string, string>();
    let earlyLookupRateLimited = false;
    const servers: BiorxivServer[] =
      input.server === 'both' ? ['biorxiv', 'medrxiv'] : [input.server];

    // One DOI across the requested servers, in parallel, settled into its entry.
    // A DOI lives on one server, so the lookup ends the moment that server returns
    // its revisions and the other leg is cut short — a stalled server that does
    // not hold the DOI never holds up a DOI the other server found.
    const lookUp = async (
      reference: NonNullable<ReturnType<typeof parseDoiReference>>,
      raw: string,
    ): Promise<PreprintResult | FailedResult> => {
      let doi: string;
      let lookupServers = servers;
      if (reference.kind === 'early') {
        let resolved: Awaited<ReturnType<typeof resolveEarlyDoi>>;
        try {
          resolved = await resolveEarlyDoi(reference, input.server, service, deadline, ctx);
        } catch (err) {
          ctx.signal.throwIfAborted();
          rejectionErrors.push(err);
          const limit = findRateLimit([err]);
          earlyLookupRateLimited ||= limit !== undefined;
          return {
            doi: raw,
            error: limit
              ? 'The early URL lookup was rate-limited.'
              : `The early URL could not be resolved. ${EARLY_DOI_RECOVERY}`,
            reason: limit ? 'rate_limited' : 'upstream_unavailable',
            retryable: true,
            ...(limit?.retryAfter === undefined ? {} : { retryAfter: limit.retryAfter }),
          };
        }
        if (resolved.kind === 'unresolved') {
          return {
            doi: raw,
            error: EARLY_DOI_RECOVERY,
            reason: 'early_doi_unresolved',
            retryable: false,
          };
        }
        if (resolved.kind === 'not_found') {
          earlyMissHints.set(raw, resolved.hint);
          return { doi: raw, error: resolved.hint, reason: 'not_found', retryable: false };
        }
        doi = resolved.doi;
        if (resolved.revisions) return { doi, revisions: resolved.revisions };
        lookupServers = [reference.server];
      } else {
        doi = reference.doi;
      }
      const reportedDoi = reference.kind === 'early' ? raw : doi;
      const { hit, outcomes } = await firstHit(
        lookupServers.map(
          (server) => (signal: AbortSignal) =>
            service.getDetails(doi, server, deadline, ctx, signal),
        ),
        (revisions) => revisions.length > 0,
        ctx.signal,
      );
      if (hit) {
        if (reference.kind === 'early' && hit.value.some((row) => row.doi !== doi)) {
          const error = 'The metadata response did not confirm the canonical DOI.';
          return { doi: reportedDoi, error, reason: 'upstream_unavailable', retryable: true };
        }
        return { doi, revisions: hit.value };
      }

      // No server held the DOI, so every lookup had answered or failed. "Not
      // found" is a claim about what the servers reported, so it requires every
      // attempted server to have answered — a server that failed leaves absence
      // unestablished and the DOI retryable.
      const rejections = outcomes.flatMap((r, i) =>
        r?.status === 'rejected'
          ? [{ server: lookupServers[i] as BiorxivServer, error: r.reason as unknown }]
          : [],
      );
      if (rejections.length > 0) {
        const errors = rejections.map((f) => f.error);
        rejectionErrors.push(...errors);
        // A 429 is an upstream failure that named a wait. Splitting it out is
        // what lets the caller act on the wait instead of guessing one.
        const rateLimit = findRateLimit(errors);
        const detail = rejections
          .map(
            (f) => `${f.server}: ${f.error instanceof Error ? f.error.message : String(f.error)}`,
          )
          .join('; ');
        return {
          doi: reportedDoi,
          error: `Lookup failed — ${detail}`,
          reason: rateLimit ? 'rate_limited' : 'upstream_unavailable',
          retryable: true,
          ...(rateLimit?.retryAfter !== undefined && { retryAfter: rateLimit.retryAfter }),
        };
      }

      const missing =
        lookupServers.length === 2
          ? 'Not found on bioRxiv or medRxiv.'
          : `Not found on ${lookupServers[0]}.`;
      const hint =
        reference.kind === 'early'
          ? EARLY_DOI_RECOVERY
          : detailsNotFoundHint(doi, lookupServers, '');
      if (reference.kind === 'early') earlyMissHints.set(raw, hint);
      return {
        doi: reportedDoi,
        error: hint ? `${missing} ${hint}` : missing,
        reason: 'not_found',
        retryable: false,
      };
    };

    // Every entry is classified before any request. An unparseable entry fails in
    // its place, under the text the caller sent — there is no bare DOI to report;
    // a repeat of a DOI already seen takes no place; and only the first
    // MAX_LOOKUPS distinct DOIs are looked up. The rest are returned, never
    // fetched here, so the call stays one parallel round under one deadline.
    const entries: (FailedResult | Promise<PreprintResult | FailedResult>)[] = [];
    const seen = new Set<string>();
    const unprocessed: string[] = [];
    let hasEarlyReference = false;
    for (const raw of input.dois) {
      const reference = parseDoiReference(raw);
      if (!reference) {
        entries.push({
          doi: raw,
          error: `Invalid DOI format — must match 10.NNNN/… (e.g. 10.1101/… or 10.64898/…).`,
          reason: 'invalid_doi_format',
          retryable: false,
        });
      } else {
        hasEarlyReference ||= reference.kind === 'early';
        const key =
          reference.kind === 'doi' ? reference.doi : `${reference.path}|${reference.version ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (seen.size > MAX_LOOKUPS)
          unprocessed.push(reference.kind === 'doi' ? reference.doi : raw);
        else entries.push(lookUp(reference, raw));
      }
    }

    // Awaited in input order, so neither list follows the order lookups answer in.
    const settledEntries = await Promise.all(entries);
    // A cancelled call is not a partial result, whatever the lookups that finished
    // first or the DOIs left in unprocessed.
    ctx.signal.throwIfAborted();

    const preprints: { doi: string; revisions: z.infer<typeof RevisionSchema>[] }[] = [];
    const resolvedDois = new Set<string>();
    const failed: FailedResult[] = [];
    for (const entry of settledEntries) {
      if ('revisions' in entry) {
        if (resolvedDois.has(entry.doi)) continue;
        resolvedDois.add(entry.doi);
        const revisions = entry.revisions.map((row) =>
          isNumberedRevision(row)
            ? { ...row, pdfUrl: pdfUrl(row.server, row.doi, row.version) }
            : row,
        );
        preprints.push({ doi: entry.doi, revisions });
      } else failed.push(entry);
    }

    // A batch-level error speaks for every requested DOI, so it applies only when
    // nothing resolved and no DOI was left unlooked-up.
    if (preprints.length === 0 && unprocessed.length === 0) {
      if (failed.every((f) => f.reason === 'invalid_doi_format')) {
        throw ctx.fail('invalid_doi_format', `Invalid DOI format: ${echoEntries(input.dois)}`);
      }
      // A rate limit outranks a generic upstream failure here: both say "retry",
      // but only one says when, and retrying sooner than the origin asked would
      // land back inside the same limit.
      const rateLimit = findRateLimit(rejectionErrors);
      const retryable = failed.filter((f) => f.retryable);
      const unresolved = failed.flatMap((f) =>
        f.reason === 'early_doi_unresolved' ? [f.doi] : [],
      );
      const ambiguity = unresolved.length
        ? `No unique DOI and revision for ${unresolved.join(', ')}.`
        : '';
      const failureMessage = () =>
        `No DOI could be resolved — ${retryable.map((f) => `${f.doi}: ${f.error}`).join('; ')}${ambiguity ? ` ${ambiguity} ${EARLY_DOI_RECOVERY}` : ''}`;
      if (rateLimit) {
        const wait = describeWait(rateLimit.retryAfter);
        throw ctx.fail('rate_limited', failureMessage(), {
          ...(rateLimit.retryAfter !== undefined && { retryAfter: rateLimit.retryAfter }),
          recovery: {
            hint: earlyLookupRateLimited
              ? `Wait ${wait} before retrying the early URL lookup.`
              : `Wait ${wait} before retrying — api.biorxiv.org is rate-limiting this host, and every preprint metadata tool queries the same origin.`,
          },
        });
      }
      if (retryable.length > 0) {
        throw ctx.fail(
          'upstream_unavailable',
          failureMessage(),
          hasEarlyReference
            ? {
                recovery: {
                  hint: 'Retry the failed lookups after a short delay. The failed requests could not establish whether the preprints exist.',
                },
              }
            : undefined,
        );
      }
      // The error replaces failed[], so an invalid entry beside the absent DOIs
      // is named apart from them rather than reported as not found.
      const dois = (reason: FailureReason) =>
        failed.flatMap((f) => (f.reason === reason ? [f.doi] : []));
      const invalid = dois('invalid_doi_format');
      const missing = dois('not_found');
      if (unresolved.length > 0) {
        throw ctx.fail(
          'early_doi_unresolved',
          `${ambiguity}${missing.length ? ` No match for ${missing.join(', ')}.` : ''}${invalid.length ? ` Invalid DOI format: ${echoEntries(invalid)}.` : ''}`,
        );
      }
      const advice = Map.groupBy(
        missing,
        (doi) =>
          earlyMissHints.get(doi) ??
          detailsNotFoundHint(doi, servers, 'Verify the DOI exists on bioRxiv or medRxiv.'),
      );
      const recovery = [...advice]
        .map(([hint, group]) => (advice.size === 1 ? hint : `For ${group.join(', ')} — ${hint}`))
        .join(' ');
      throw ctx.fail(
        'doi_not_found',
        `None of the requested DOIs were found: ${missing.join(', ')}${invalid.length > 0 ? `. Invalid DOI format: ${echoEntries(invalid)}` : ''}`,
        { recovery: { hint: recovery } },
      );
    }

    if (unprocessed.length > 0) {
      // The remainder recipe alone never retries a lookup that failed transiently.
      const retryable = failed.filter((f) => f.retryable).length;
      const singular = hasEarlyReference ? 'reference' : 'DOI';
      const plural = hasEarlyReference ? 'references' : 'DOIs';
      const retry =
        retryable === 0
          ? ''
          : ` ${retryable} failed[] ${retryable === 1 ? `entry is retryable — include its ${singular}` : `entries are retryable — include their ${plural}`} in a later call, after any retryAfter wait.`;
      ctx.enrich.truncated({
        shown: MAX_LOOKUPS,
        cap: MAX_LOOKUPS,
        guidance: `Looked up the first ${MAX_LOOKUPS} distinct ${plural}; ${unprocessed.length} more ${unprocessed.length === 1 ? 'is' : 'are'} in unprocessed — pass unprocessed as dois in another call to continue.${retry}`,
      });
    }

    return { preprints, failed, unprocessed };
  },

  format: (result) => {
    const lines: string[] = [];

    if (result.preprints.length > 0) {
      lines.push(`## Preprints (${result.preprints.length})`);
      for (const p of result.preprints) {
        lines.push('');
        lines.push(formatPreprint(p.doi, p.revisions));
      }
    }

    if (result.failed.length > 0) {
      lines.push('\n## Failed DOIs');
      for (const f of result.failed) {
        const wait = f.retryAfter === undefined ? '' : `, retry after: ${f.retryAfter}s`;
        lines.push(`- **${f.doi}**: ${f.error} (${f.reason}, retryable: ${f.retryable}${wait})`);
      }
    }

    if (result.unprocessed.length > 0) {
      lines.push(`\n## Unprocessed DOIs (${result.unprocessed.length})`);
      for (const doi of result.unprocessed) lines.push(`- ${doi}`);
    }

    return [{ type: 'text', text: lines.join('\n') || 'No results.' }];
  },
});
