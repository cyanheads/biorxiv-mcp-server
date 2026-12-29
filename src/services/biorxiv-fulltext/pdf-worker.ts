/**
 * @fileoverview Isolate PDF.js CPU work and failures from the MCP transport.
 * @module services/biorxiv-fulltext/pdf-worker
 */
import { Worker } from 'node:worker_threads';
import type { Context } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import type { MarkdownImage } from 'scholarly-parse';
import { type CallDeadline, ladderBudgetMs, remainingBudgetMs } from '@/services/shared.js';

/** A request processes one already bounded publisher download. */
export type PdfWork =
  | { bytes: Uint8Array; validate: true }
  | { bytes: Uint8Array; sourceUrl: string }
  | { bytes: Uint8Array; images: MarkdownImage[] };

/** The parser rejects PDFs without a readable body. */
export type PdfArticle = { markdown: string; pdfNotice: string; title?: string };

async function runWorker<T>(work: PdfWork, deadline: CallDeadline, ctx: Context): Promise<T> {
  ctx.signal.throwIfAborted();
  ladderBudgetMs(deadline, 'PDF extraction');
  const entry = new URL(
    import.meta.url.endsWith('.ts') ? './pdf-entry.ts' : './pdf-entry.js',
    import.meta.url,
  );
  const worker = new Worker(entry, { workerData: work, stdout: true, stderr: true });
  // PDF.js diagnostics belong neither on the stdio transport nor in a client's logs.
  worker.stdout?.resume();
  worker.stderr?.resume();
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const cancel = () => reject(ctx.signal.reason);
  const expired = () => reject(timeout('PDF extraction exceeded the remaining call budget.'));
  const timer = setTimeout(expired, remainingBudgetMs(deadline));
  ctx.signal.addEventListener('abort', cancel, { once: true });
  worker.once('message', resolve);
  worker.once('error', () => reject(serviceUnavailable('The PDF reader failed.')));
  worker.once('exit', () =>
    reject(serviceUnavailable('The PDF reader stopped before returning a result.')),
  );
  try {
    const result = await promise;
    ctx.signal.throwIfAborted();
    if (!remainingBudgetMs(deadline))
      throw timeout('PDF extraction exceeded the remaining call budget.');
    return result;
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener('abort', cancel);
    await worker.terminate();
  }
}

/** Check the page tree without requiring extractable text or detaching the caller's bytes. */
export function hasPdfPage(bytes: Uint8Array, deadline: CallDeadline, ctx: Context) {
  return runWorker<boolean>({ bytes, validate: true }, deadline, ctx);
}

/** Extract the article in a worker that can be stopped even midway through a page. */
export function readPdfArticle(
  bytes: Uint8Array,
  sourceUrl: string,
  deadline: CallDeadline,
  ctx: Context,
) {
  return runWorker<PdfArticle | undefined>({ bytes, sourceUrl }, deadline, ctx);
}

/** Resolve only the requested pictures, in the same order as their Markdown links. */
export function loadPdfImages(
  bytes: Uint8Array,
  images: MarkdownImage[],
  deadline: CallDeadline,
  ctx: Context,
) {
  return runWorker<(Uint8Array | undefined)[]>({ bytes, images }, deadline, ctx);
}
