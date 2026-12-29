/** @fileoverview Bounded JATS downloads and extraction for both full-text providers. */
import { DOMParser } from 'linkedom';
import { toMarkdown } from 'scholarly-parse';
import { parseJats } from 'scholarly-parse/jats';

const XML_MAX_BYTES = 32 * 1024 * 1024;

/** Enforce the JATS parser's input budget before buffering its response. */
export async function readArticleXml(response: Response): Promise<Uint8Array | undefined> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > XML_MAX_BYTES) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}

/** The parser keeps only the first DOI and no revision. Read all identity evidence at the article's own front matter. */
function articleIdentity(data: Uint8Array, doi: string, provider: 'publisher' | 'europepmc') {
  const root = new DOMParser().parseFromString(
    new TextDecoder().decode(data),
    'text/xml',
  ).documentElement;
  if (root.localName !== 'article' || root.ownerDocument.children.length !== 1) return;
  const metas = root.querySelectorAll(':scope > front > article-meta');
  const meta = metas[0];
  if (!meta) return provider === 'publisher' ? {} : undefined;
  if (metas.length !== 1) return;
  let foundDoi = false;
  let version: string | undefined;
  for (const id of meta.querySelectorAll(':scope > article-id')) {
    if (provider === 'publisher' && id.getAttribute('hwp:sub-type') === 'pisa') {
      // Highwire's identifier ends in the posting revision. Its separate
      // dotted article-version can read either 1.2 or 2.1 for a v2 paper.
      const pisa = /^(?:bio|med)rxiv;([^;]+)v([1-9]\d*)$/i.exec(id.textContent?.trim() ?? '');
      if (pisa) {
        if (pisa[1]?.toLowerCase() !== doi.slice(doi.indexOf('/') + 1)) return;
        if (version && version !== pisa[2]) return;
        version = pisa[2];
      }
    }
    if (id.getAttribute('pub-id-type')?.toLowerCase() !== 'doi') continue;
    if (id.textContent?.trim().toLowerCase() !== doi) return;
    foundDoi = true;
  }
  if (!foundDoi && provider === 'europepmc') return;
  for (const item of meta.querySelectorAll(
    ':scope > article-version, :scope > article-version-alternatives > article-version',
  )) {
    const type = item.getAttribute('article-version-type')?.toLowerCase();
    if (type !== undefined && type !== 'number') continue;
    const number = item.textContent?.trim();
    if (provider === 'publisher' && !type && !/^\d+$/.test(number ?? '')) continue;
    if (!number || !/^[1-9]\d*$/.test(number)) return;
    if (version !== undefined && version !== number) return;
    version = number;
  }
  if (provider === 'publisher') return { version };
  if (!version) return;
  const license = meta
    .querySelector(
      ':scope > permissions > license > ali\\:license_ref, :scope > permissions > ali\\:license_ref',
    )
    ?.textContent?.trim();
  return { version, license };
}

/** Publisher XML is linked by revision. Europe PMC indexes by DOI and must independently identify the revision. */
export function extractJats(
  data: Uint8Array,
  sourceUrl: string,
  doi: string,
  requestedVersion: string,
  provider: 'publisher' | 'europepmc',
) {
  const parsed = parseJats(data, { maxInputBytes: XML_MAX_BYTES });
  if (!parsed.ok) return;
  const document = parsed.document;
  const advertisedDoi = document.metadata.identifiers?.doi;
  const normalizedDoi = doi.toLowerCase();
  if (advertisedDoi && advertisedDoi !== normalizedDoi) return;
  const metadata = articleIdentity(data, normalizedDoi, provider);
  if (!metadata) return;
  if (metadata.version && metadata.version !== requestedVersion)
    return { kind: 'different' as const, version: metadata.version };
  if (!document.body.length) return;
  const markdown = toMarkdown(document, { metadata: false }).trim();
  if (!markdown) return;
  return {
    kind: 'article' as const,
    markdown,
    contentFormat: 'jats-markdown' as const,
    ...(document.metadata.title && { title: document.metadata.title }),
    sourceUrl,
    ...(provider === 'europepmc' && { provider }),
    ...(metadata.license && { license: metadata.license }),
  };
}
