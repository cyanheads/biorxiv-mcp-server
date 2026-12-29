/**
 * @fileoverview Exercise transfer bounds, revision-preserving redirects and typed PDF failures.
 * @module tests/services/download-pdf.test
 */
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { downloadPdf, pdfUrl } from '@/services/download-pdf.js';
import { readBoundedResponse } from '@/services/read-bounded-response.js';
import { startCallDeadline } from '@/services/shared.js';

const doi = '10.1101/2024.05.28.596311';
const sourceUrl = `https://www.medrxiv.org/content/${doi}v3.full.pdf`;
const pdf = '%PDF-1.7\n%%EOF';
function download() {
  return downloadPdf('medrxiv', doi, '3', startCallDeadline(), createMockContext());
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetServerConfig();
});

it('keeps a configured publisher path but drops credentials and signed query parameters', () => {
  vi.stubEnv('MEDRXIV_WEB_BASE_URL', 'https://user:secret@mirror.example/site/?token=secret');
  resetServerConfig();
  expect(pdfUrl('medrxiv', doi, '3')).toBe(`https://mirror.example/site/content/${doi}v3.full.pdf`);
});

it('follows two same-revision redirects without exposing query secrets', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.redirect(`${sourceUrl}?token=first`))
    .mockResolvedValueOnce(Response.redirect(`${sourceUrl}?token=second`))
    .mockResolvedValueOnce(new Response(pdf));
  vi.stubGlobal('fetch', request);
  const result = await download();
  expect(result).toMatchObject({ kind: 'pdf', sourceUrl });
  expect(request).toHaveBeenCalledTimes(3);
  expect(String(request.mock.calls[2]?.[0])).toBe(`${sourceUrl}?token=second`);
});
it.each([
  'https://elsewhere.example/document.pdf',
  sourceUrl.replace('v3', 'v4'),
  sourceUrl.replace('https://', 'https://user@'),
])('declines redirect to %s', async (target) => {
  const request = vi.fn(async () => Response.redirect(target));
  vi.stubGlobal('fetch', request);
  expect(await download()).toMatchObject({ reason: 'redirect', sourceUrl });
  expect(request).toHaveBeenCalledTimes(1);
});
it('stops redirect cycles', async () => {
  const request = vi.fn(async () => Response.redirect(sourceUrl));
  vi.stubGlobal('fetch', request);
  expect(await download()).toMatchObject({ reason: 'redirect' });
  expect(request).toHaveBeenCalledTimes(6);
});
it('bounds announced and streamed sizes, accepting the exact boundary', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(pdf, { headers: { 'content-length': String(64 * 1024 * 1024 + 1) } }),
    ),
  );
  expect(await download()).toMatchObject({ reason: 'too_large' });
  const stream = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const part of ['ab', 'cd', 'ef']) controller.enqueue(Buffer.from(part));
          controller.close();
        },
      }),
    );
  expect(await readBoundedResponse(stream(), 6)).toEqual(Buffer.from('abcdef'));
  expect(await readBoundedResponse(stream(), 5)).toBeUndefined();
});
it.each(['', '<html>denied</html>', '%PDF-1.7\npartial'])(
  'rejects incomplete data %j',
  async (body) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body)),
    );
    expect(await download()).toMatchObject({ reason: 'invalid' });
  },
);
it('retries transient errors, stopping at a 429 without a usable wait', async () => {
  vi.useFakeTimers();
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '0' } }));
  vi.stubGlobal('fetch', request);
  const result = download();
  await vi.runAllTimersAsync();
  const value = await result;
  expect(value).toMatchObject({ reason: 'rate_limited' });
  expect(value).not.toHaveProperty('retryAfter');
  expect(request).toHaveBeenCalledTimes(3);
});
it('reports a spent call budget without starting a transfer', async () => {
  const deadline = startCallDeadline();
  vi.useFakeTimers();
  vi.advanceTimersByTime(51_000);
  vi.stubGlobal('fetch', vi.fn());
  expect(await downloadPdf('medrxiv', doi, '3', deadline, createMockContext())).toMatchObject({
    reason: 'upstream_unavailable',
  });
  expect(fetch).not.toHaveBeenCalled();
});
