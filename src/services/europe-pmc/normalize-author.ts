/**
 * @fileoverview Author names in citation form, rewritten to the form EuropePMC's
 * `AUTH:` field indexes. The search service builds its `AUTH:"…"` phrase from
 * this, and the search tool reads it to tell an author that names no one apart
 * from a blank field.
 * @module services/europe-pmc/normalize-author
 */

/**
 * One initial: a run of dotted letters (`J.`, `J.A.`, `J.A`) or a single letter,
 * dotted or not (`J`), so `Bucher, G` and `De Paepe, A L` read as initials just
 * as their dotted forms do.
 */
const initial = /^(?:\p{L}\.)+\p{L}?$|^\p{L}$/u;
const fullGivenName = /^\p{L}[\p{L}\p{M}'’\u2010-\u2011-]+$/u;
// The comma-and-initials form can delimit any surname. Other multiword
// forms can be a group or include a full given name, so leave them intact.
const singleSurname = /^\p{L}[\p{L}\p{M}.'’\u2010-\u2011-]*$/u;

/**
 * Normalizes citation punctuation in the given-name part of an author name:
 * `Doudna, J. A.`, `Doudna, J A`, and `Doudna J. A.` become `Doudna JA`, and
 * `Doudna, Jennifer` becomes `Doudna Jennifer`. Every other form comes back
 * trimmed and otherwise as given. Double quotes are removed first, since one
 * would close the `AUTH:` phrase, so an input holding nothing else comes back
 * as `''`, which names no author.
 */
export function normalizeAuthor(input: string): string {
  const author = input.replace(/"/g, '').trim();
  const comma = author.indexOf(',');
  const separator = comma >= 0 ? comma : author.endsWith('.') ? author.search(/\s/u) : -1;
  if (separator <= 0) return author;

  const surname = author.slice(0, separator).trimEnd();
  const givenNames = author.slice(separator + 1).trim();
  const tokens = givenNames.split(/\s+/u);
  const simpleSurname = singleSurname.test(surname);
  if ((comma > 0 || simpleSurname) && tokens.every((token) => initial.test(token))) {
    return `${surname} ${givenNames.replace(/[.\s]/gu, '')}`;
  }
  if (comma > 0 && simpleSurname && tokens.every((token) => fullGivenName.test(token))) {
    return `${surname} ${givenNames}`;
  }
  return author;
}
