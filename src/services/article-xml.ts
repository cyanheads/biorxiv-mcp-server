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
function europePmcMetadata(data: Uint8Array, doi: string) {
  const root = new DOMParser().parseFromString(
    new TextDecoder().decode(data),
    'text/xml',
  ).documentElement;
  if (root.localName !== 'article' || root.ownerDocument.children.length !== 1) return;
  const metas = root.querySelectorAll(':scope > front > article-meta');
  const meta = metas[0];
  if (!meta || metas.length !== 1) return;
  let foundDoi = false;
  for (const id of meta.querySelectorAll(':scope > article-id')) {
    if (id.getAttribute('pub-id-type')?.toLowerCase() !== 'doi') continue;
    if (id.textContent?.trim().toLowerCase() !== doi) return;
    foundDoi = true;
  }
  if (!foundDoi) return;
  let version: string | undefined;
  for (const item of meta.querySelectorAll(
    ':scope > article-version, :scope > article-version-alternatives > article-version',
  )) {
    const type = item.getAttribute('article-version-type');
    if (type !== null && type !== 'number') continue;
    const number = item.textContent?.trim();
    if (!number || !/^[1-9]\d*$/.test(number)) return;
    if (version !== undefined && version !== number) return;
    version = number;
  }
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
  requestedVersion?: string,
) {
  const parsed = parseJats(data, { maxInputBytes: XML_MAX_BYTES });
  if (!parsed.ok) return;
  const document = parsed.document;
  const advertisedDoi = document.metadata.identifiers?.doi;
  const normalizedDoi = doi.toLowerCase();
  if (advertisedDoi && advertisedDoi !== normalizedDoi) return;
  let license: string | undefined;
  if (requestedVersion !== undefined) {
    const metadata = europePmcMetadata(data, normalizedDoi);
    if (!metadata) return;
    if (metadata.version !== requestedVersion)
      return { kind: 'different' as const, version: metadata.version };
    license = metadata.license;
  }
  if (!document.body.length) return;
  const markdown = toMarkdown(document, { metadata: false }).trim();
  if (!markdown) return;
  return {
    kind: 'article' as const,
    markdown,
    contentFormat: 'jats-markdown' as const,
    ...(document.metadata.title && { title: document.metadata.title }),
    sourceUrl,
    ...(requestedVersion !== undefined && { provider: 'europepmc' as const }),
    ...(license && { license }),
  };
}
