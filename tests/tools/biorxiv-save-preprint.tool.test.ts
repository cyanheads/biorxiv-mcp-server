/**
 * @fileoverview Exercise local saves with real metadata parsing, HTTP classification and filesystem operations.
 * @module tests/tools/biorxiv-save-preprint.tool.test
 */

import { symlinkSync } from 'node:fs';
import { mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AppConfig, resetConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { biorxivSavePreprintTool as tool } from '@/mcp-server/tools/definitions/biorxiv-save-preprint.tool.js';
import { initBiorxivApiService } from '@/services/biorxiv/biorxiv-service.js';
import { makePdf } from '../helpers/pdf-fixture.js';
import { envelopeHint } from '../helpers/rejection.js';

const doi = '10.64898/2026.05.12.724527';
const web = 'https://www.biorxiv.org';
const url = `${web}/content/${doi}v2.full.pdf`;
// A real, blank page is valid for saving even though it has no text to extract.
const pdf = makePdf([
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 900] >>',
]).toString('ascii');
const revisions = [
  { doi, version: '2', title: 'New title' },
  { doi, version: '1', title: 'Old title' },
];
const transfer = vi.fn<() => Response>();
const details = vi.fn<() => Response>();
let folder: string;
beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), 'save-preprint-')));
  vi.stubEnv('BIORXIV_SAVE_DIR', folder);
  vi.stubEnv('MCP_TRANSPORT_TYPE', 'stdio');
  resetConfig();
  resetServerConfig();
  initBiorxivApiService({} as AppConfig, {} as StorageService);
  details.mockReset().mockImplementation(() => Response.json({ collection: revisions }));
  transfer
    .mockReset()
    .mockImplementation(
      () => new Response(pdf, { headers: { 'Content-Type': 'application/pdf' } }),
    );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: Request | string | URL) => {
      const location = input instanceof Request ? input.url : String(input);
      if (location.includes('/details/')) return details();
      if (location.startsWith(`${web}/content/biorxiv/early/`))
        return new Response(null, {
          status: 302,
          headers: { location: `${web}/content/${doi}v1` },
        });
      if (location.startsWith(url) || location === url.replace('v2', 'v1')) return transfer();
      throw new Error(`Unexpected request: ${location}`);
    }),
  );
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetConfig();
  resetServerConfig();
  await rm(folder, { recursive: true });
});

function save(
  input: { doi?: string; filename?: string; version?: number } = {},
  signal?: AbortSignal,
) {
  return runToolContract(
    tool,
    { doi, server: 'biorxiv', ...input },
    { context: { errors: tool.errors, ...(signal && { signal }) } },
  );
}
async function failure(reason: string, input: Parameters<typeof save>[0] = {}) {
  const response = await save(input);
  expect(response.structuredContent).toMatchObject({ error: { data: { reason } } });
  expect(envelopeHint(response)).toBeTruthy();
  expect(response.content).toContainEqual(
    expect.objectContaining({ text: expect.stringContaining(envelopeHint(response)) }),
  );
  return response;
}
it('saves the latest numbered revision and reports both result surfaces', async () => {
  const result = await save();
  const filename = '10.64898_2026.05.12.724527v2.pdf';
  const path = join(folder, filename);
  expect(result.structuredContent).toEqual({
    doi,
    version: '2',
    title: 'New title',
    server: 'biorxiv',
    filename,
    path,
    sizeBytes: pdf.length,
  });
  for (const value of [doi, 'v2', 'New title', 'biorxiv', filename, path, `${pdf.length} bytes`])
    expect(JSON.stringify(result.content)).toContain(value);
  expect(await readFile(path, 'utf8')).toBe(pdf);
  expect(await readdir(folder)).toEqual([filename]);
});
it.each([`${doi}v1`, `${web}/content/biorxiv/early/2026/05/14/2026.05.12.724527.full.pdf`])(
  'saves the linked revision’s own title for %s',
  async (reference) => {
    const result = await save({ doi: reference, version: 1, filename: 'My study.PDF' });
    expect(result.structuredContent).toMatchObject({
      version: '1',
      title: 'Old title',
      filename: 'My study.PDF',
    });
    expect(JSON.stringify(result.content)).toContain('Old title');
  },
);
it('omits an unknown title and appends the extension', async () => {
  details.mockImplementation(() => Response.json({ collection: [{ doi, version: '1' }] }));
  const result = await save({ filename: 'Study' });
  expect(result.structuredContent).toMatchObject({ filename: 'Study.pdf' });
  expect(result.structuredContent).not.toHaveProperty('title');
});
it.each([
  '..',
  'x..z',
  '/absolute',
  'x/y',
  'x\\y',
  'a:b',
  'nul.pdf',
  'a\0b',
  'x'.repeat(252),
  '',
  '  ',
])('rejects unsafe name %j before lookup', async (filename) => {
  await failure('invalid_filename', { filename });
  expect(details).not.toHaveBeenCalled();
});
it('rejects invalid references, missing records and ambiguous revisions before transfer', async () => {
  await failure('invalid_doi_format', { doi: 'bad' });
  await failure('version_conflict', { doi: `${doi}v1`, version: 2 });
  await failure('version_not_found', { version: 3 });
  details.mockImplementation(() => Response.json({ collection: [] }));
  await failure('doi_not_found');
  details.mockImplementation(() => Response.json({ collection: [{ doi }] }));
  await failure('upstream_unavailable');
  expect(transfer).not.toHaveBeenCalled();
});
it('does not download over an existing file or a dangling symlink', async () => {
  const path = join(folder, 'taken.pdf');
  await writeFile(path, 'keep');
  await symlink(join(folder, 'absent.pdf'), join(folder, 'link.pdf'));
  for (const filename of ['taken', 'link']) {
    const response = await failure('file_exists', { filename });
    expect(JSON.stringify(response.content)).toContain(join(folder, `${filename}.pdf`));
  }
  expect(transfer).not.toHaveBeenCalled();
  expect(await readFile(path, 'utf8')).toBe('keep');
  expect((await readdir(folder)).sort()).toEqual(['link.pdf', 'taken.pdf']);
});
it('leaves a symlink created during transfer untouched', async () => {
  transfer.mockImplementation(() => {
    symlinkSync(join(folder, 'absent.pdf'), join(folder, 'race.pdf'));
    return new Response(pdf);
  });
  const response = await failure('file_exists', { filename: 'race' });
  expect(JSON.stringify(response.content)).toContain(join(folder, 'race.pdf'));
  expect(await readdir(folder)).toEqual(['race.pdf']);
});
it('refuses an early link without a redirect or PDF confirmation', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 403 })),
  );
  await failure('early_doi_unresolved', {
    doi: `${web}/content/biorxiv/early/2026/05/14/2026.05.12.724527.full.pdf`,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(await readdir(folder)).toEqual([]);
});
it('publishes once under concurrent writes and removes temporary names', async () => {
  const calls = await Promise.all(Array.from({ length: 5 }, () => save({ filename: 'race' })));
  expect(calls.filter((r) => !r.isError)).toHaveLength(1);
  for (const result of calls.filter((r) => r.isError))
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'file_exists', path: join(folder, 'race.pdf') } },
    });
  expect(await readdir(folder)).toEqual(['race.pdf']);
  expect(await readFile(join(folder, 'race.pdf'), 'utf8')).toBe(pdf);
});
it.each([
  ['401', 'pdf_refused'],
  ['403', 'pdf_refused'],
  ['404', 'pdf_missing'],
  ['410', 'pdf_missing'],
  ['429', 'rate_limited'],
  ['200', 'pdf_unavailable'],
])('reports PDF HTTP %s with URL and no partial file', async (code, reason) => {
  transfer.mockImplementation(
    () => new Response('Not PDF', { status: Number(code), headers: { 'Retry-After': '37' } }),
  );
  const result = await failure(reason);
  expect(result.structuredContent).toMatchObject({
    error: { data: { pdfUrl: url, ...(code === '429' && { retryAfter: 37 }) } },
  });
  expect(JSON.stringify(result.content)).toContain(url);
  expect(transfer).toHaveBeenCalledTimes(1);
  expect(await readdir(folder)).toEqual([]);
});
it.each([
  '%PDF-1.7\nnot a pdf\n%%EOF',
  '%PDF-1.7\n<html>error</html>\nstartxref\n9\n%%EOF',
  makePdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 0 /Kids [] >>']).toString(
    'ascii',
  ),
])('rejects a document without a page even with both PDF markers (%#)', async (body) => {
  transfer.mockImplementation(
    () => new Response(body, { headers: { 'Content-Type': 'application/pdf' } }),
  );
  const result = await failure('pdf_unavailable');
  expect(result.structuredContent).toMatchObject({ error: { data: { pdfUrl: url } } });
  expect(JSON.stringify(result.content)).toContain(url);
  expect(await readdir(folder)).toEqual([]);
});

it('refuses a missing or relative directory and HTTP even if configured', async () => {
  for (const [transport, dir] of [
    ['stdio', join(folder, 'missing')],
    ['stdio', 'relative'],
    ['http', folder],
  ] as const) {
    vi.stubEnv('MCP_TRANSPORT_TYPE', transport);
    vi.stubEnv('BIORXIV_SAVE_DIR', dir);
    resetConfig();
    resetServerConfig();
    await failure('save_failed');
  }
  expect(transfer).not.toHaveBeenCalled();
});
it('cancels before publication', async () => {
  const controller = new AbortController();
  transfer.mockImplementation(() => {
    controller.abort();
    return new Response(pdf);
  });
  const response = await save({}, controller.signal);
  expect(response.isError).toBe(true);
  expect(await readdir(folder)).toEqual([]);
});

it('advertises the write only on configured stdio', async () => {
  for (const [transport, dir, enabled] of [
    ['stdio', '', false],
    ['stdio', folder, true],
    ['http', folder, false],
    ['http', join(folder, 'missing'), false],
  ] as const) {
    vi.stubEnv('MCP_TRANSPORT_TYPE', transport);
    vi.stubEnv('BIORXIV_SAVE_DIR', dir);
    resetConfig();
    vi.resetModules();
    const { saveEnabled, biorxivSavePreprintTool } = await import(
      '@/mcp-server/tools/definitions/biorxiv-save-preprint.tool.js'
    );
    expect(saveEnabled).toBe(enabled);
    expect(biorxivSavePreprintTool.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
  }
});
