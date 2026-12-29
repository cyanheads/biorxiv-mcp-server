/**
 * @fileoverview Generate a PDF with byte-accurate cross-references for parser tests.
 * @module tests/helpers/pdf-fixture
 */

/** Each object is its Latin-1 body, starting with the catalog at 1 0 R. */
export function makePdf(objects: string[]): Buffer {
  let body = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f '];
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(body.length).padStart(10, '0')} 00000 n `);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(
    `${body}xref\n0 ${offsets.length}\n${offsets.join('\n')}\ntrailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`,
    'latin1',
  );
}
