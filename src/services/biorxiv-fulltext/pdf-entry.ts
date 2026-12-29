/**
 * @fileoverview Worker-only PDF parsing and image decoding.
 * @module services/biorxiv-fulltext/pdf-entry
 */
import { parentPort, workerData } from 'node:worker_threads';
import { toMarkdown } from 'scholarly-parse';
import { parsePdf, pdfImageLoader } from 'scholarly-parse/pdf';
import { getDocumentProxy } from 'unpdf';
import type { PdfArticle, PdfWork } from './pdf-worker.js';

async function extract(
  work: PdfWork,
): Promise<boolean | PdfArticle | undefined | (Uint8Array | undefined)[]> {
  if ('validate' in work) {
    // A PDF header and EOF marker can also enclose a truncated download or an error page.
    try {
      const pdf = await getDocumentProxy(work.bytes, { stopAtErrors: true, verbosity: 0 });
      try {
        if (!pdf.numPages) return false;
        await pdf.getPage(1);
        return true;
      } finally {
        await pdf.loadingTask.destroy();
      }
    } catch (error) {
      if (
        error instanceof Error &&
        [
          'InvalidPDFException',
          'FormatError',
          'PasswordException',
          'UnknownErrorException',
        ].includes(error.name)
      )
        return false;
      throw error;
    }
  }
  if ('images' in work) {
    const load = pdfImageLoader(work.bytes);
    let remaining = 32 * 1024 * 1024;
    // The loader serializes decodes and shares one page read across its images.
    return Promise.all(
      work.images.map(async (image) => {
        const png = await load(image);
        if (!png || png.byteLength > remaining) return;
        remaining -= png.byteLength;
        return png;
      }),
    );
  }
  const parsed = await parsePdf(work.bytes, { baseUrl: work.sourceUrl, maxPages: 300 });
  if (!parsed.ok || !parsed.document.body.length) return;
  const markdown = toMarkdown(parsed.document, { metadata: false }).trim();
  if (!markdown) return;
  const clipped = parsed.document.diagnostics.warnings.find((w) => w.code === 'truncated-input');
  const pdfNotice = `PDF structure is approximate. Headings, tables and reading order are inferred from the page layout.${clipped ? ` truncated-input: ${clipped.message}` : ''}`;
  const title = parsed.document.metadata.title;
  return { markdown, pdfNotice, ...(title && { title }) };
}

parentPort?.postMessage(await extract(workerData));
