/**
 * @fileoverview Save a confirmed publisher revision in the operator's local folder.
 * @module mcp-server/tools/definitions/biorxiv-save-preprint.tool
 */

import { randomUUID } from 'node:crypto';
import { lstatSync, statSync } from 'node:fs';
import { link, open, realpath, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { disabledTool, type HandlerContext, tool, z } from '@cyanheads/mcp-ts-core';
import { config } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import { hasPdfPage } from '@/services/biorxiv-fulltext/pdf-worker.js';
import { downloadPdf, isNumberedRevision } from '@/services/download-pdf.js';
import { EARLY_DOI_RECOVERY } from '@/services/resolve-early-doi.js';
import { resolveRevision, revisionInput } from '@/services/resolve-revision.js';
import {
  describeWait,
  escapeMarkdown,
  findRateLimit,
  startCallDeadline,
} from '@/services/shared.js';

function saveDirectory() {
  if (config.mcpTransportType !== 'stdio') return;
  const { saveDir } = getServerConfig();
  return saveDir &&
    isAbsolute(saveDir) &&
    statSync(saveDir, { throwIfNoEntry: false })?.isDirectory()
    ? saveDir
    : undefined;
}

function pdfFilename(name: string): string | undefined {
  if (
    !name.trim() ||
    name !== name.trim() ||
    name === '.' ||
    name.includes('..') ||
    /[\\/<>:"|?*\p{Cc}]/u.test(name) ||
    /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)
  )
    return;
  const filename = /\.pdf$/i.test(name) ? name : `${name}.pdf`;
  return filename.includes('..') || Buffer.byteLength(filename) > 255 ? undefined : filename;
}

type SaveContext = HandlerContext<'file_exists' | 'save_failed'>;

async function destination(folder: string, filename: string, ctx: SaveContext) {
  let path: string;
  try {
    path = join(await realpath(folder), filename);
    if (!lstatSync(path, { throwIfNoEntry: false })) return path;
  } catch (cause) {
    throw ctx.fail(
      'save_failed',
      'Could not inspect the local PDF destination.',
      { filename },
      { cause },
    );
  }
  throw ctx.fail('file_exists', `The PDF destination is occupied: ${path}`, { filename, path });
}

/** A hard link publishes a complete file only if the name is still free. */
async function publish(path: string, filename: string, bytes: Uint8Array, ctx: SaveContext) {
  const temp = join(dirname(path), `.biorxiv-${randomUUID()}.tmp`);
  ctx.signal.throwIfAborted();
  try {
    if ((await realpath(dirname(path))) !== dirname(path))
      throw ctx.fail('save_failed', 'The PDF folder moved during the transfer.');
    const handle = await open(temp, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(bytes, { signal: ctx.signal });
      } finally {
        await handle.close();
      }
      ctx.signal.throwIfAborted();
      await link(temp, path);
    } finally {
      await unlink(temp);
    }
  } catch (cause) {
    ctx.signal.throwIfAborted();
    if (cause instanceof Error && 'code' in cause && cause.code === 'EEXIST') {
      throw ctx.fail('file_exists', `The PDF destination is occupied: ${path}`, { filename, path });
    }
    throw ctx.fail('save_failed', 'Could not write the local PDF.', { filename }, { cause });
  }
}

const savePreprint = tool('biorxiv_save_preprint', {
  title: 'Save Preprint PDF',
  description:
    'Save the publisher PDF of one confirmed revision in the local folder configured by BIORXIV_SAVE_DIR. Available over stdio only. Defaults to the latest numbered revision. Never overwrites a file. PDFs larger than 64 MiB cannot be saved.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  input: revisionInput.extend({
    filename: z
      .string()
      .optional()
      .describe(
        'Single filename without path separators or .. (e.g. study.pdf). Appends .pdf if absent. Defaults to the DOI with its slash replaced by _ followed by vN.pdf.',
      ),
  }),
  output: z.object({
    doi: z.string().describe('Resolved preprint DOI.'),
    server: z.enum(['biorxiv', 'medrxiv']).describe('Publisher that supplied the PDF.'),
    version: z.string().describe('Number of the saved revision.'),
    title: z.string().optional().describe('Title on this revision, if supplied.'),
    path: z.string().describe('Absolute path to the saved PDF.'),
    filename: z.string().describe('Saved filename including the extension.'),
    sizeBytes: z.number().int().positive().describe('Saved PDF size in bytes.'),
  }),
  errors: [
    {
      reason: 'invalid_doi_format',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The reference is malformed.',
      recovery: 'Supply the DOI or a publisher article URL.',
    },
    {
      reason: 'version_conflict',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Two revision selectors disagree.',
      recovery: 'Omit version or match the revision in the link.',
    },
    {
      reason: 'version_not_found',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'The requested number is absent.',
      recovery: 'Use one of the listed revisions or omit version for the latest.',
    },
    {
      reason: 'doi_not_found',
      thrownBy: 'service',
      code: JsonRpcErrorCode.NotFound,
      when: 'No publisher returned the DOI.',
      recovery: 'Check the DOI with biorxiv_search_preprints.',
    },
    {
      reason: 'early_doi_unresolved',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The early link did not identify a unique revision.',
      recovery: EARLY_DOI_RECOVERY,
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      retryable: true,
      when: 'A lookup failed, metadata did not confirm the revision or PDF retrieval or validation could not finish.',
      recovery: 'Retry after a short delay. Check numbered revisions with biorxiv_get_preprint.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      retryable: true,
      when: 'The publisher or metadata service returned HTTP 429.',
      recovery:
        'Wait the retryAfter seconds when present, otherwise a minute or two, before calling again.',
    },
    {
      reason: 'invalid_filename',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The filename is unsafe or too long.',
      recovery:
        'Choose a plain filename such as study.pdf without separators or .. and at most 255 bytes including .pdf.',
    },
    {
      reason: 'file_exists',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The destination already exists.',
      recovery: 'Choose another filename. Existing files are never replaced.',
    },
    {
      reason: 'save_failed',
      code: JsonRpcErrorCode.InternalError,
      when: 'The destination is unavailable or the local write failed.',
      recovery:
        'Check that BIORXIV_SAVE_DIR names an existing writable absolute folder with space and hard link support.',
    },
    {
      reason: 'pdf_refused',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The publisher refused access.',
      recovery: 'Open the PDF URL in a browser to check access.',
    },
    {
      reason: 'pdf_missing',
      code: JsonRpcErrorCode.NotFound,
      when: 'The publisher returned HTTP 404 or 410 for this PDF.',
      recovery: 'Check other revisions with biorxiv_get_preprint.',
    },
    {
      reason: 'pdf_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      retryable: false,
      when: 'The PDF is too large, invalid or redirected away from this revision.',
      recovery: 'Open the publisher PDF URL directly to inspect the file.',
    },
  ],
  async handler(input, ctx) {
    const folder = saveDirectory();
    if (!folder) throw ctx.fail('save_failed', 'No local PDF folder is available.');
    const supplied = input.filename === undefined ? undefined : pdfFilename(input.filename);
    if (input.filename !== undefined && !supplied)
      throw ctx.fail('invalid_filename', 'Invalid local PDF filename.');
    const deadline = startCallDeadline();
    const { doi, version, server, revision, rejections } = await resolveRevision(
      input,
      deadline,
      ctx,
    );
    if (!isNumberedRevision(revision))
      throw ctx.fail(
        'upstream_unavailable',
        'The publisher metadata did not confirm a numbered revision.',
      );
    const filename = supplied ?? pdfFilename(`${doi.replaceAll('/', '_')}v${version}.pdf`);
    if (!filename) throw ctx.fail('invalid_filename', 'The DOI does not yield a safe filename.');
    const path = await destination(folder, filename, ctx);
    const result = await downloadPdf(server, doi, version, deadline, ctx);
    if (result.kind === 'unavailable') {
      const evidence = { doi, version, server, pdfUrl: result.sourceUrl };
      const message = `${result.detail} PDF: ${result.sourceUrl}`;
      switch (result.reason) {
        case 'refused':
          throw ctx.fail('pdf_refused', message, evidence);
        case 'missing':
          throw ctx.fail('pdf_missing', message, evidence);
        case 'upstream_unavailable':
          throw ctx.fail('upstream_unavailable', message, evidence);
        case 'rate_limited': {
          const other = findRateLimit(rejections.map((r) => r.error));
          const retryAfter = Math.max(other?.retryAfter ?? 0, result.retryAfter ?? 0) || undefined;
          throw ctx.fail('rate_limited', message, {
            ...evidence,
            ...(retryAfter && { retryAfter }),
            recovery: {
              hint: `Wait ${describeWait(retryAfter)} before retrying the PDF download.`,
            },
          });
        }
        default:
          throw ctx.fail('pdf_unavailable', message, { ...evidence, pdfStatus: result.reason });
      }
    }
    let readable: boolean;
    try {
      readable = await hasPdfPage(result.bytes, deadline, ctx);
    } catch (cause) {
      ctx.signal.throwIfAborted();
      if (!(cause instanceof McpError)) throw cause;
      throw ctx.fail(
        'upstream_unavailable',
        `PDF validation could not finish. PDF: ${result.sourceUrl}`,
        { doi, version, server, pdfUrl: result.sourceUrl },
        { cause },
      );
    }
    if (!readable) {
      throw ctx.fail(
        'pdf_unavailable',
        `The publisher response has no readable PDF page. PDF: ${result.sourceUrl}`,
        { doi, version, server, pdfUrl: result.sourceUrl, pdfStatus: 'invalid' },
      );
    }
    await publish(path, filename, result.bytes, ctx);
    return {
      doi,
      version,
      server,
      ...(revision.title && { title: revision.title }),
      path,
      filename,
      sizeBytes: result.bytes.byteLength,
    };
  },
  format: (result) => [
    {
      type: 'text',
      text: [
        ...(result.title ? [`## ${escapeMarkdown(result.title)}`] : []),
        `**DOI:** ${result.doi} | **Server:** ${result.server} | **Version:** v${result.version}`,
        `**File:** ${escapeMarkdown(result.filename)} | **Size:** ${result.sizeBytes} bytes`,
        `**Path:** ${escapeMarkdown(result.path)}`,
      ].join('\n'),
    },
  ],
});

/** Keep the initialization instructions and registration gate in sync. */
export const saveEnabled = Boolean(saveDirectory());

/** Only stdio operators with a local directory opt into filesystem writes. */
export const biorxivSavePreprintTool = saveEnabled
  ? savePreprint
  : disabledTool(savePreprint, {
      reason: 'Local PDF saving requires stdio and an existing absolute folder.',
      hint: 'Set BIORXIV_SAVE_DIR on the local stdio server.',
    });
