/**
 * @fileoverview Select one publisher revision for reading or saving within the caller's budget.
 * @module services/resolve-revision
 */

import { type HandlerContext, z } from '@cyanheads/mcp-ts-core';
import { getBiorxivApiService } from '@/services/biorxiv/biorxiv-service.js';
import type { BiorxivServer, PreprintRevision } from '@/services/biorxiv/types.js';
import { EARLY_DOI_RECOVERY, resolveEarlyDoi } from '@/services/resolve-early-doi.js';
import {
  type CallDeadline,
  describeWait,
  detailsNotFoundHint,
  findRateLimit,
  firstHit,
  parseDoiReference,
} from '@/services/shared.js';

/** The DOI, revision and publisher selectors common to article tools. */
export const revisionInput = z.object({
  doi: z
    .string()
    .describe(
      'Preprint DOI (e.g. 10.1101/2024.05.28.596311 or 10.64898/2026.05.07.723463), doi.org URL, or publisher article link, including dated early PDF URLs. Accepts a doi: prefix and recognized page suffixes such as .full and .full.pdf. A vN suffix or dated link selects a revision. A reference with no revision selects the latest unless version is given.',
    ),
  version: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      'Preprint revision number, as listed by biorxiv_get_preprint. Must agree with a vN suffix or dated early URL. Omit to use the revision named by the reference or the latest.',
    ),
  server: z
    .enum(['biorxiv', 'medrxiv', 'both'])
    .default('both')
    .describe(
      'Server the preprint was posted on. "both" (default) checks bioRxiv and medRxiv in parallel to resolve the DOI — the output server field names the publisher.',
    ),
});

/** A legacy HTML lookup may have a version without a confirmed metadata row. */
export async function resolveRevision(
  input: z.infer<typeof revisionInput>,
  deadline: CallDeadline,
  ctx: HandlerContext<
    | 'invalid_doi_format'
    | 'version_conflict'
    | 'version_not_found'
    | 'doi_not_found'
    | 'early_doi_unresolved'
    | 'upstream_unavailable'
    | 'rate_limited'
  >,
) {
  const parsed = parseDoiReference(input.doi);
  if (!parsed) {
    throw ctx.fail('invalid_doi_format', `Invalid DOI format: ${input.doi}`);
  }
  let servers: BiorxivServer[] = input.server === 'both' ? ['biorxiv', 'medrxiv'] : [input.server];
  let doi: string;
  let doiVersion: string | undefined;
  let knownRevisions: PreprintRevision[] | undefined;
  if (parsed.kind === 'early') {
    let resolved: Awaited<ReturnType<typeof resolveEarlyDoi>>;
    try {
      resolved = await resolveEarlyDoi(parsed, input.server, getBiorxivApiService(), deadline, ctx);
    } catch (err) {
      ctx.signal.throwIfAborted();
      const limit = findRateLimit([err]);
      if (limit) {
        throw ctx.fail('rate_limited', 'The early URL lookup was rate-limited.', {
          ...limit,
          recovery: {
            hint: `Wait ${describeWait(limit.retryAfter)} before retrying the early URL lookup.`,
          },
        });
      }
      throw ctx.fail(
        'upstream_unavailable',
        'The early URL could not be resolved.',
        {
          recovery: { hint: EARLY_DOI_RECOVERY },
        },
        { cause: err },
      );
    }
    if (resolved.kind === 'unresolved') {
      throw ctx.fail(
        'early_doi_unresolved',
        'The dated URL does not identify a unique DOI and revision.',
      );
    }
    if (resolved.kind === 'not_found') {
      throw ctx.fail('doi_not_found', `No matching preprint for ${input.doi}.`, {
        recovery: { hint: resolved.hint },
      });
    }
    doi = resolved.doi;
    doiVersion = resolved.version;
    knownRevisions = resolved.revisions;
    servers = [parsed.server];
  } else {
    doi = parsed.doi;
    doiVersion = parsed.version;
  }

  // A version can arrive two ways — a vN suffix on a pasted DOI or URL, and the
  // version input. Agreeing is fine; disagreeing is ambiguous, and fetching
  // either one would silently hand back text the caller did not ask for.
  const inputVersion = input.version === undefined ? undefined : String(input.version);
  if (doiVersion !== undefined && inputVersion !== undefined && doiVersion !== inputVersion) {
    throw ctx.fail(
      'version_conflict',
      `The DOI names version v${doiVersion} but the version input is ${inputVersion}.`,
      {
        doi,
        doiVersion,
        version: input.version,
        ...(parsed.kind === 'early' && {
          recovery: {
            hint: 'Omit the version input to read the linked revision, or use the bare DOI with the version you want.',
          },
        }),
      },
    );
  }
  const requestedVersion = inputVersion ?? doiVersion;

  // Resolve the preprint and its versions via the JSON details API — this
  // confirms the requested version exists (or supplies the latest), and gives
  // clean not-found handling. Only this step fans out, and it ends the moment
  // the server holding the DOI answers; the publisher fetch targets that server.
  const service = getBiorxivApiService();
  const { hit, outcomes } = knownRevisions
    ? {
        hit: { leg: 0, value: knownRevisions },
        outcomes: [{ status: 'fulfilled' as const, value: knownRevisions }],
      }
    : await firstHit(
        servers.map(
          (server) => (signal: AbortSignal) =>
            service.getDetails(doi, server, deadline, ctx, signal),
        ),
        (revisions) => revisions.length > 0,
        ctx.signal,
      );
  // A cancelled call is not resolved from the leg that finished first, nor
  // reported as a failed lookup.
  ctx.signal.throwIfAborted();
  // Only the lookups that had answered when resolution ended.
  const rejections = outcomes.flatMap((r, i) =>
    r?.status === 'rejected' ? [{ server: servers[i] as BiorxivServer, error: r.reason }] : [],
  );

  if (!hit) {
    // "Not found" is a claim about what the servers reported, so a server that
    // never answered leaves absence unestablished — and retryable.
    if (rejections.length > 0) {
      const detail = rejections
        .map((f) => `${f.server}: ${f.error instanceof Error ? f.error.message : String(f.error)}`)
        .join('; ');
      // The metadata origin rate-limiting resolution is the one case where the
      // usual "fall back to biorxiv_get_preprint" advice is wrong — that tool
      // queries this same origin — so the hint names the origin and says so.
      const rateLimit = findRateLimit(rejections.map((f) => f.error));
      if (rateLimit) {
        const wait = describeWait(rateLimit.retryAfter);
        throw ctx.fail(
          'rate_limited',
          `Version lookup for ${doi} failed — ${detail}`,
          {
            doi,
            servers: rejections.map((f) => f.server),
            ...(rateLimit.retryAfter !== undefined && { retryAfter: rateLimit.retryAfter }),
            recovery: {
              hint: `Wait ${wait} before retrying — api.biorxiv.org is rate-limiting this host, and biorxiv_get_preprint queries the same origin, so it will not answer sooner either.`,
            },
          },
          { cause: rejections[0]?.error },
        );
      }
      throw ctx.fail(
        'upstream_unavailable',
        `Version lookup for ${doi} failed — ${detail}`,
        {
          doi,
          servers: rejections.map((f) => f.server),
        },
        { cause: rejections[0]?.error },
      );
    }
    throw ctx.fail('doi_not_found', `No preprint found for ${doi} on ${servers.join(' or ')}.`, {
      doi,
      servers,
      recovery: {
        hint:
          parsed.kind === 'early'
            ? EARLY_DOI_RECOVERY
            : detailsNotFoundHint(
                doi,
                servers,
                'Check the DOI, or find the correct one with biorxiv_search_preprints.',
              ),
      },
    });
  }

  const server = servers[hit.leg] as BiorxivServer;
  if (
    parsed.kind === 'early' &&
    (hit.value.some((r) => r.doi !== doi) ||
      (!hit.value.some((r) => r.version === requestedVersion) && hit.value.some((r) => !r.version)))
  ) {
    throw ctx.fail(
      'upstream_unavailable',
      'The metadata response did not confirm the linked revision.',
      {
        recovery: {
          hint: 'Retry after a short delay. The site resolved the early URL, but api.biorxiv.org returned incomplete revision metadata.',
        },
      },
    );
  }
  const versions =
    parsed.kind === 'early'
      ? hit.value.flatMap((r) => (r.doi === doi && r.version ? [r.version] : []))
      : hit.value.map((r) => r.version ?? '1');
  const latestVersion = versions.at(-1) ?? '1';
  if (requestedVersion !== undefined && !versions.includes(requestedVersion)) {
    throw ctx.fail(
      'version_not_found',
      `${doi} has no version ${requestedVersion} on ${server} — available versions: ${versions.join(', ')}.`,
      {
        doi,
        server,
        version: requestedVersion,
        availableVersions: versions,
      },
    );
  }
  const version = requestedVersion ?? latestVersion;
  // The legacy version default still names an HTML path. An XML link needs
  // metadata that identifies both the DOI and the exact revision.
  const revision = hit.value.find(
    (revision) => revision.doi.toLowerCase() === doi && revision.version === version,
  );
  return { doi, version, server, revision, servers, outcomes, rejections };
}
