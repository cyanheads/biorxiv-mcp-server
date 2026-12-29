/**
 * @fileoverview biorxiv_get_fulltext tool — retrieves a preprint's full text by
 * fetching its rendered HTML page (`www.{server}.org/content/{doi}v{N}.full`) and
 * extracting readable Markdown. The version is the one requested — the version
 * input or a vN suffix on the DOI, which must agree when both are given — or
 * else the latest; either way the details API is queried first (to confirm the
 * version exists and for clean not-found handling), then the HTML is fetched
 * and run through the framework extractor. On refusal or missing text, the tool tries
 * publisher JATS, Europe PMC and the verified revision's PDF. bioRxiv and medRxiv share the
 * 10.1101/ DOI prefix, so the default server="both" resolves the DOI against both
 * in parallel; the fan-out is narrower than biorxiv_get_published_version's — only
 * the resolution step fans out, it ends the moment the server holding the DOI
 * answers (the other lookup is cut short, so a stalled server never spends the
 * article page's budget), and the publisher fetch targets that one server. Long
 * articles are paged with offset/limit character chunking;
 * the tables the page carries no cells for (`omittedTables`) ride on every chunk.
 * Preprints without a readable representation return a typed `fulltext_unavailable` error
 * routing to biorxiv_get_preprint, while an origin rate limit (HTTP 429) routes to
 * a retryable `rate_limited` error carrying the origin's Retry-After wait.
 *
 * This tool touches three origins that can each rate-limit independently — the
 * article-page host during the full-text fetch, Europe PMC during fallback, and api.biorxiv.org during
 * version resolution — and all raise the single `rate_limited` reason. A
 * caller's move is the same either way (wait the stated interval, then retry),
 * so a second reason would only add a branch with no distinct action behind it;
 * what does differ is the fallback advice, since biorxiv_get_preprint shares the
 * metadata origin and is therefore useless while that one is the limited one.
 * The recovery hint names the limiting origins — either, or both, since one
 * server answering resolution does not establish that the metadata origin let
 * the other one through — and adapts the fallback to them.
 * @module mcp-server/tools/definitions/biorxiv-get-fulltext.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { defaultIsTransient } from '@cyanheads/mcp-ts-core/utils';
import { getBiorxivFullTextService } from '@/services/biorxiv-fulltext/biorxiv-fulltext-service.js';
import { pageFigures } from '@/services/biorxiv-fulltext/page-figures.js';
import { isNumberedRevision, pdfUrl } from '@/services/download-pdf.js';
import { EARLY_DOI_RECOVERY } from '@/services/resolve-early-doi.js';
import { resolveRevision, revisionInput } from '@/services/resolve-revision.js';
import {
  CALL_BUDGET_MS,
  describeWait,
  escapeMarkdown,
  findRateLimit,
  remainingBudgetMs,
  startCallDeadline,
} from '@/services/shared.js';

/**
 * Whether the article-page fetch ended on the call's budget running out before
 * the page had failed at all: it was never requested, or its one request was
 * still waiting when the budget cut it off. A page that timed out, answered an
 * error, or dropped the connection on its own failed, whatever was left.
 */
function endedOnCallBudget(err: McpError): boolean {
  const data = err.data as { reason?: unknown; retryAttempts?: unknown } | undefined;
  if (data?.reason !== 'retry_deadline_exceeded') return false;
  if (data.retryAttempts === 0) return true;
  // The budget's abort reaches a request in flight, headers or body, as
  // `fetchWithTimeout`'s FetchSignalTimeout.
  const { cause } = err;
  return (
    data.retryAttempts === 1 &&
    cause instanceof McpError &&
    (cause.data as { errorSource?: unknown } | undefined)?.errorSource === 'FetchSignalTimeout'
  );
}

/** A share of the call's budget as an error message states it: `500 ms`, `49.5 s`. */
function describeDuration(ms: number): string {
  return ms < 1_000 ? `${ms} ms` : `${(ms / 1_000).toFixed(1)} s`;
}

export const biorxivGetFulltextTool = tool('biorxiv_get_fulltext', {
  title: 'Get Preprint Full Text',
  description:
    'Retrieve a preprint as Markdown with available figures. Set includeImages=false for text and links only. Confirms the requested or latest revision. With server="both" (default), a bare DOI checks both servers in parallel and a dated URL checks its publisher. The result names the answering server. Reads rendered HTML first, including the abstract, sections, inline citation labels and references when available. On HTTP 403, a challenge or a missing body, tries publisher JATS XML, Europe PMC XML matching the DOI and revision, then the numbered revision’s PDF. HTML and PDF structure is approximate. contentFormat and sourceUrl identify the extraction. omittedTables links to cells missing from HTML. JATS renders available cells and marks unreadable tables. Page with offset and limit, using totalChars, remainingChars and hasMore. Extractions are cached per revision for one hour. On fulltext_unavailable, use biorxiv_get_preprint for the title, metadata and current abstract. A journal version may offer richer full text.',
  annotations: { readOnlyHint: true, openWorldHint: true },

  input: revisionInput.extend({
    includeImages: z
      .boolean()
      .default(true)
      .describe(
        'Attach available figure images before the text (default true). False keeps the links and captions without loading images.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Character offset into the full extracted text at which to start reading. 0 returns the beginning. To read the next chunk, use offset = prior_offset + prior_length (the length field from the previous response).',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(20000)
      .describe(
        'Maximum number of characters to return in this chunk. Default 20,000; a value past the remaining text returns the rest of the article. Check the length field for the actual count returned.',
      ),
  }),

  output: z.object({
    doi: z.string().describe('The resolved preprint DOI, in bare form.'),
    server: z.enum(['biorxiv', 'medrxiv']).describe('Server the preprint was resolved on.'),
    version: z
      .string()
      .describe(
        'Preprint version whose full text was retrieved — the requested one, or the latest revision when none was requested. Pass it back as version when paging.',
      ),
    title: z
      .string()
      .optional()
      .describe('Article title detected during extraction. Absent when the source exposed none.'),
    content: z
      .string()
      .describe(
        'The requested chunk of article Markdown. HTML and PDF section structure is approximate.',
      ),
    contentFormat: z
      .enum(['html-markdown', 'jats-markdown', 'pdf-markdown'])
      .describe(
        'Markdown extracted from the publisher HTML, publisher or Europe PMC JATS XML, or publisher PDF.',
      ),
    pdfNotice: z
      .string()
      .optional()
      .describe('PDF structure guidance and any truncated-input warning, repeated on every page.'),
    provider: z
      .literal('europepmc')
      .optional()
      .describe('Present only when Europe PMC supplied the full text.'),
    license: z
      .string()
      .optional()
      .describe('License reference from the Europe PMC article XML, when present.'),
    wordCount: z
      .number()
      .describe(
        'Approximate word count of the FULL extracted article, not just the returned chunk — whitespace-delimited tokens of the same Markdown text that totalChars measures, so Markdown markers such as # and - count too.',
      ),
    sourceUrl: z.string().describe('URL of the HTML, XML or PDF used for extraction.'),
    offset: z
      .number()
      .describe('Character offset into the full extracted text where this chunk begins.'),
    length: z.number().describe('Number of characters returned in this chunk.'),
    totalChars: z
      .number()
      .describe(
        'Total characters in the full extracted text. Use with offset and length to page through long articles.',
      ),
    remainingChars: z
      .number()
      .describe(
        'Characters remaining after this chunk (totalChars - offset - length). 0 means this chunk reaches the end.',
      ),
    hasMore: z
      .boolean()
      .describe(
        'True when more text follows this chunk. When true, call again with offset = offset + length.',
      ),
    includeImages: z
      .literal(false)
      .optional()
      .describe('False when the caller disabled image loading. Keep this setting when paging.'),
    figures: z
      .array(
        z
          .object({
            label: z
              .string()
              .describe(
                'Printed label, including the panel number when present, or Figure when unlabelled.',
              ),
            url: z
              .string()
              .describe(
                'Full-size image URL when available, otherwise the Markdown image URL. PDF fragments identify embedded pictures.',
              ),
            status: z
              .enum(['attached', 'rate_limited', 'unavailable', 'skipped'])
              .describe(
                'Attached to content, blocked by an image rate limit, unavailable within the call budget, or skipped by includeImages=false.',
              ),
          })
          .describe('One figure image on this page.'),
      )
      .optional()
      .describe(
        'Figures whose links end in this chunk, in reading order. Absent when none. Image bytes appear only in image content blocks.',
      ),
    omittedTables: z
      .array(
        z
          .object({
            label: z.string().describe('The table label as the article prints it, e.g. "Table 1".'),
            url: z
              .string()
              .describe(
                "The article origin's page that serves this table's cells. Not fetched by this tool.",
              ),
          })
          .describe('One table whose cells content does not include.'),
      )
      .optional()
      .describe(
        'Caption-only HTML tables, with the separate pages that serve their cells. Repeated on every HTML chunk. Absent on JATS and when the HTML lists none.',
      ),
  }),

  // Truncation disclosure on the enrichment channel (the framework capped-list
  // convention) alongside the gutenberg-style paging fields in output. Populated
  // via ctx.enrich.truncated only when the chunk was capped — optional so the
  // final-chunk path leaves them absent.
  enrichment: {
    truncated: z
      .boolean()
      .optional()
      .describe('True when this chunk was capped by limit and more text remains.'),
    shown: z.number().optional().describe('Characters returned in this chunk.'),
    cap: z.number().optional().describe('The limit (max characters) applied to this chunk.'),
    notice: z
      .string()
      .optional()
      .describe('Paging guidance when the content was truncated — how to fetch the next chunk.'),
  },

  errors: [
    {
      thrownBy: 'service',
      reason: 'invalid_doi_format',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The input DOI does not match the 10.NNNN/ pattern, even after URL, doi:, and suffix stripping.',
      recovery:
        'Correct the DOI format — bioRxiv/medRxiv DOIs start with 10.1101/ or 10.64898/ followed by the manuscript ID.',
    },
    {
      thrownBy: 'service',
      reason: 'version_conflict',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The version input disagrees with the revision named by a DOI suffix or dated early URL.',
      recovery:
        'Name the version once — drop the vN suffix from the DOI or the version input — or make the two agree.',
    },
    {
      thrownBy: 'service',
      reason: 'version_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The preprint exists but has no revision with the requested version number.',
      recovery:
        'Request one of the available versions listed in the error, or omit the version to read the latest revision.',
    },
    {
      thrownBy: 'service',
      reason: 'doi_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The DOI resolves to an empty collection on every attempted server.',
      recovery: 'Check the DOI, or find the correct one with biorxiv_search_preprints.',
    },
    {
      thrownBy: 'service',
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
      when: 'The dated URL lookup failed, the details API failed to resolve the DOI, the call budget expired, or the HTML, publisher XML, Europe PMC or PDF retrieval failed.',
      recovery:
        'Retry the request after a short delay — the preprint may well exist; api.biorxiv.org did not answer the version lookup.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      retryable: true,
      when: 'A dated URL, full-text or version lookup returned HTTP 429 for this host.',
      recovery:
        'Wait the retryAfter seconds when present, otherwise a minute or two, before calling again; the recovery hint names which origins are limiting and what still works meanwhile.',
    },
    {
      reason: 'fulltext_unavailable',
      code: JsonRpcErrorCode.NotFound,
      when: 'The preprint exists but the available HTML, XML or PDF sources did not yield a readable body for this revision.',
      recovery:
        'Use biorxiv_get_preprint for the title, metadata, and current abstract. The abstract describes the latest revision.',
    },
    {
      reason: 'offset_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'offset is greater than or equal to the total character length of the extracted text.',
      recovery:
        "Use an offset below totalChars — a prior response's remainingChars shows how much text is left.",
    },
  ],

  async handler(input, ctx) {
    ctx.log.info('Executing biorxiv_get_fulltext', {
      doi: input.doi,
      server: input.server,
      offset: input.offset,
      limit: input.limit,
    });

    const deadline = startCallDeadline();
    const { doi, version, server, revision, servers, outcomes, rejections } = await resolveRevision(
      input,
      deadline,
      ctx,
    );
    const jatsxmlUrl = revision?.jatsxmlUrl;
    const numbered = isNumberedRevision(revision);
    // The page is requested whatever is left of the budget — none at all still
    // serves a cached extraction — so resolution's share is measured here.
    const pageBudgetMs = remainingBudgetMs(deadline);
    const lookupMs = CALL_BUDGET_MS - pageBudgetMs;
    const result = await getBiorxivFullTextService()
      .fetchFullText(server, doi, version, deadline, ctx, jatsxmlUrl, numbered)
      .catch((err: unknown) => {
        // A fetch the caller's cancellation stopped is that cancellation.
        ctx.signal.throwIfAborted();
        // Only a page that never answered — a timeout, a 5xx, a network error, the
        // budget running out — is the retryable outage resolution reports, on the
        // other origin. An origin 4xx or an extractor rejection keeps its own code.
        if (!(err instanceof McpError && defaultIsTransient(err))) throw err;
        const jatsSourceUrl = (err.data as { jatsSourceUrl?: string } | undefined)?.jatsSourceUrl;
        if (jatsSourceUrl) {
          throw ctx.fail(
            'upstream_unavailable',
            `The ${server} JATS XML source for ${doi} v${version} failed — ${err.message}`,
            {
              doi,
              server,
              version,
              sourceUrl: jatsSourceUrl,
              recovery: {
                hint: 'Retry after a short delay. The JATS XML source failed. biorxiv_get_preprint still serves the title, metadata, and current abstract meanwhile.',
              },
            },
            { cause: err },
          );
        }
        // The slow lookup left the page too little of the budget to answer in:
        // that, not the page, is what failed.
        if (lookupMs > pageBudgetMs && endedOnCallBudget(err)) {
          const unanswered = servers.filter((_, i) => outcomes[i]?.status !== 'fulfilled');
          const resolved = `before ${server} resolved the DOI${unanswered.length > 0 ? ` (${unanswered.join(' and ')} did not answer)` : ''}`;
          throw ctx.fail(
            'upstream_unavailable',
            (err.data as { retryAttempts?: unknown }).retryAttempts === 0
              ? `Version lookup for ${doi} used the call's whole ${CALL_BUDGET_MS / 1000} s time budget ${resolved}, so the ${server} article page was never requested.`
              : `Version lookup for ${doi} used ${describeDuration(lookupMs)} of the call's ${CALL_BUDGET_MS / 1000} s time budget ${resolved}, so the ${server} article page got only the remaining ${describeDuration(pageBudgetMs)} and had not answered when the budget ran out.`,
            {
              doi,
              server,
              version,
              recovery: {
                hint: `Call biorxiv_get_fulltext again with server="${server}" — the preprint is on ${server}, so the retry spends the call's whole time budget there: the version lookup, then the article page.`,
              },
            },
            { cause: err },
          );
        }
        throw ctx.fail(
          'upstream_unavailable',
          `The ${server} article page for ${doi} v${version} did not answer — ${err instanceof Error ? err.message : String(err)}`,
          {
            doi,
            server,
            version,
            recovery: {
              hint: `Retry after a short delay — the www.${server}.org article page did not answer. api.biorxiv.org resolved this preprint, so biorxiv_get_preprint still serves its title, metadata, and current abstract meanwhile.`,
            },
          },
          { cause: err },
        );
      });
    // A page served from the cache settles even after the caller has gone.
    ctx.signal.throwIfAborted();
    if (result.kind === 'unavailable') {
      const link = numbered ? pdfUrl(server, doi, version) : undefined;
      const detail = link ? `${result.detail} PDF: ${link}` : result.detail;
      const evidence = {
        ...(link && { pdfUrl: link }),
        doi,
        server,
        version,
        sourceUrl: result.sourceUrl,
        ...(result.jatsSourceUrl && { jatsSourceUrl: result.jatsSourceUrl }),
        ...(result.jatsStatus && { jatsStatus: result.jatsStatus }),
      };
      if (result.reason === 'upstream_unavailable') {
        throw ctx.fail('upstream_unavailable', detail, {
          ...evidence,
          recovery: {
            hint:
              result.representation === 'pdf'
                ? 'Retry after a short delay. PDF retrieval or extraction failed. Use biorxiv_get_preprint for metadata and the current abstract meanwhile.'
                : result.representation === 'jats'
                  ? 'Retry after a short delay. The JATS XML source timed out. Use biorxiv_get_preprint for metadata and the current abstract meanwhile.'
                  : 'Retry after a short delay. Europe PMC could not complete the lookup. Use biorxiv_get_preprint for metadata and the current abstract meanwhile.',
          },
        });
      }
      if (result.reason === 'rate_limited') {
        // Dynamic recovery — the origin's own wait is more actionable than the
        // contract's static hint. The block-page HTML never leaves the service.
        //
        // A server that answered resolution can mask a 429 the other one got from
        // the same metadata origin, so whether api.biorxiv.org is still serving is
        // read off the resolution rejections rather than assumed from the fact
        // that resolution succeeded. Pointing the caller at biorxiv_get_preprint
        // while that origin is limiting too sends them back into the limit, and a
        // retry re-runs resolution, so the wait must clear whichever origin asked
        // for the longer one.
        const metadataLimit = findRateLimit(rejections.map((f) => f.error));
        const waits = [result.retryAfter, metadataLimit?.retryAfter].filter(
          (n): n is number => n !== undefined,
        );
        const retryAfter = waits.length > 0 ? Math.max(...waits) : undefined;
        const wait = describeWait(retryAfter);
        const origin =
          result.representation === 'europepmc'
            ? 'Europe PMC'
            : result.representation === 'pdf'
              ? `the ${server} PDF source`
              : `the ${server} ${result.representation === 'jats' ? 'JATS XML source' : 'full-text origin'}`;
        throw ctx.fail('rate_limited', detail, {
          ...evidence,
          ...(retryAfter !== undefined && { retryAfter }),
          recovery: {
            hint: metadataLimit
              ? `Wait ${wait} before calling biorxiv_get_fulltext again — ${origin} and api.biorxiv.org are both rate-limiting this host, so biorxiv_get_preprint will not answer sooner either.`
              : `Wait ${wait} before calling biorxiv_get_fulltext again — ${origin} is rate-limiting this host. api.biorxiv.org answered this call, so biorxiv_get_preprint still serves the title, metadata, and current abstract meanwhile.`,
          },
        });
      }
      throw ctx.fail('fulltext_unavailable', detail, evidence);
    }

    // Both measure the one string this call pages over, so they cannot disagree
    // with each other or with content. The service trims the Markdown and never
    // returns it empty, so splitting yields no empty tokens.
    const totalChars = result.markdown.length;
    const wordCount = result.markdown.split(/\s+/).length;
    if (input.offset >= totalChars) {
      throw ctx.fail(
        'offset_out_of_range',
        `Offset ${input.offset} is past the end of the text (totalChars: ${totalChars}).`,
        { offset: input.offset, totalChars },
      );
    }

    const end = Math.min(input.offset + input.limit, totalChars);
    const content = result.markdown.slice(input.offset, end);
    const length = content.length;
    const remainingChars = totalChars - end;
    const hasMore = remainingChars > 0;
    const figures = await pageFigures(
      result,
      { server, doi, version, numbered },
      input,
      deadline,
      ctx,
    );
    ctx.signal.throwIfAborted();

    if (hasMore) {
      ctx.enrich.truncated({
        shown: length,
        cap: input.limit,
        guidance: `Full text truncated at the ${input.limit}-character limit. Call biorxiv_get_fulltext again with doi=${doi}, version=${version}, offset=${end}${input.includeImages ? '' : ', includeImages=false'} to read the next chunk.`,
      });
    }

    return {
      doi,
      server,
      version,
      ...(result.title && { title: result.title }),
      content,
      contentFormat: result.contentFormat,
      ...(result.pdfNotice && { pdfNotice: result.pdfNotice }),
      ...(result.provider && { provider: result.provider }),
      ...(result.license && { license: result.license }),
      wordCount,
      sourceUrl: result.sourceUrl,
      offset: input.offset,
      length,
      totalChars,
      remainingChars,
      hasMore,
      ...(!input.includeImages && { includeImages: false as const }),
      ...(figures.length > 0 && { figures }),
      ...(result.omittedTables && { omittedTables: result.omittedTables }),
    };
  },

  // The page title is upstream text and is escaped; `content` is extractor-produced
  // Markdown meant to render as Markdown, and the DOI and source URL are copied
  // back into calls, so those stay raw.
  format: (result) => {
    const lines: string[] = [];
    lines.push(`## ${result.title ? escapeMarkdown(result.title) : result.doi}`);
    lines.push(
      `**DOI:** ${result.doi} | **Server:** ${result.server} | **Version:** v${result.version}`,
    );
    const end = result.offset + result.length;
    lines.push(
      `**Characters ${result.offset.toLocaleString()}–${(end - 1).toLocaleString()} of ${result.totalChars.toLocaleString()}** | Length: ${result.length.toLocaleString()} | Remaining: ${result.remainingChars.toLocaleString()} | hasMore: ${result.hasMore}`,
    );
    lines.push(`**Full-article word count:** ${result.wordCount}`);
    lines.push(`**Source:** ${result.sourceUrl}`);
    if (result.provider) lines.push(`**Provider:** ${result.provider}`);
    if (result.license) lines.push(`**License:** ${escapeMarkdown(result.license)}`);
    lines.push(`**Format:** ${result.contentFormat}`);
    if (result.pdfNotice) lines.push(result.pdfNotice);
    if (result.contentFormat === 'html-markdown') {
      lines.push(
        '\n> Extracted from the rendered HTML page — section structure is best-effort and not guaranteed (this is not JATS). Treat headings and reference formatting as approximate.',
      );
    }
    if (result.includeImages === false) lines.push('includeImages=false');
    if (result.figures) {
      lines.push('\n**Figures on this page**');
      for (const figure of result.figures) {
        lines.push(`- ${escapeMarkdown(figure.label)} (${figure.status}) — ${figure.url}`);
      }
    }
    const tables = result.omittedTables ?? [];
    if (tables.length > 0) {
      lines.push(
        `\n**${tables.length === 1 ? '1 table' : `${tables.length} tables`} not included:** the article page carries only each caption; the cells are served at:`,
      );
      for (const table of tables) lines.push(`- ${escapeMarkdown(table.label)}: ${table.url}`);
    }
    lines.push('\n---\n');
    lines.push(result.content);
    if (result.hasMore) {
      lines.push(
        `\n---\n_Call biorxiv_get_fulltext again with doi=${result.doi}, version=${result.version}, offset=${end}${result.includeImages === false ? ', includeImages=false' : ''} to read the next chunk._`,
      );
    } else if (tables.length > 0) {
      lines.push('\n---\n_End of extracted text. The table cells listed above are not included._');
    } else {
      lines.push('\n---\n_End of extracted text._');
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
