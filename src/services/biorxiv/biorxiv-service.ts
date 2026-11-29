/**
 * @fileoverview BiorxivApiService — wraps api.biorxiv.org endpoints for
 * preprint details (/details), date-range listing (/details with date interval,
 * or /funder for one funder's ROR ID), crosswalk (/pubs, keyed by preprint DOI
 * or by journal DOI), and journal
 * publications by publication-date interval (/pubs with date interval, or
 * /publisher for one journal DOI prefix). Owns the
 * category taxonomy and the API's category spelling, and flags a listing whose
 * category filter the API ignored or whose funder ROR ID it does not know. All
 * methods retry with exponential backoff inside the calling tool's deadline,
 * which bounds every attempt and backoff. Parses and normalizes raw JSON into
 * domain types, keeping a record's funder awards but not its funder names and
 * ROR IDs. Retries an HTML error page and an answer without
 * its `collection` array — an incomplete response, never an empty result — and
 * classifies an origin rate limit (HTTP 429) as its own retryable
 * `rate_limited` condition carrying the parsed `Retry-After` wait — never the
 * upstream response body.
 * @module services/biorxiv/biorxiv-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { McpError, rateLimited, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import {
  type CallDeadline,
  describeWait,
  detectHtmlError,
  normalizeUpstreamText,
  parseRetryAfterSeconds,
  retryWithinBudget,
  SERVER_VERSION,
} from '@/services/shared.js';
import type {
  BiorxivServer,
  CategoryTaxonomy,
  ListingFilters,
  ListingResult,
  PreprintRevision,
  PublishedListingResult,
  PublishedListingSource,
  PublishedVersion,
  RawDetailsResponse,
  RawPreprintRevision,
  RawPublishedRecord,
  RawPublishedResponse,
} from './types.js';

// ─── Hardcoded category taxonomy ─────────────────────────────────────────────
/**
 * No API endpoint provides this; it changes infrequently. Maintained here, and
 * limited to the categories the listing endpoint actually filters on: bioRxiv
 * "Epidemiology" and "Clinical Trials" and medRxiv "Vascular Medicine" appear
 * on the websites, but the API answers every spelling of them with its
 * unfiltered listing, so they are left out rather than advertised as filters.
 */
const CATEGORIES: CategoryTaxonomy = {
  biorxiv: [
    'Animal Behavior and Cognition',
    'Biochemistry',
    'Bioengineering',
    'Bioinformatics',
    'Biophysics',
    'Cancer Biology',
    'Cell Biology',
    'Developmental Biology',
    'Ecology',
    'Evolutionary Biology',
    'Genetics',
    'Genomics',
    'Immunology',
    'Microbiology',
    'Molecular Biology',
    'Neuroscience',
    'Paleontology',
    'Pathology',
    'Pharmacology and Toxicology',
    'Physiology',
    'Plant Biology',
    'Scientific Communication and Education',
    'Synthetic Biology',
    'Systems Biology',
    'Zoology',
  ],
  medrxiv: [
    'Addiction Medicine',
    'Allergy and Immunology',
    'Anesthesia',
    'Cardiovascular Medicine',
    'Dentistry and Oral Medicine',
    'Dermatology',
    'Emergency Medicine',
    'Endocrinology',
    'Epidemiology',
    'Forensic Medicine',
    'Gastroenterology',
    'Genetic and Genomic Medicine',
    'Geriatric Medicine',
    'Health Economics',
    'Health Informatics',
    'Health Policy',
    'Health Systems and Quality Improvement',
    'Hematology',
    'HIV/AIDS',
    'Infectious Diseases',
    'Intensive Care and Critical Care Medicine',
    'Medical Education',
    'Medical Ethics',
    'Nephrology',
    'Neurology',
    'Nursing',
    'Nutrition',
    'Obstetrics and Gynecology',
    'Occupational and Environmental Health',
    'Oncology',
    'Ophthalmology',
    'Orthopedics',
    'Otolaryngology',
    'Pain Medicine',
    'Palliative Medicine',
    'Pathology',
    'Pediatrics',
    'Pharmacology and Therapeutics',
    'Primary Care Research',
    'Psychiatry and Clinical Psychology',
    'Public and Global Health',
    'Radiology and Imaging',
    'Rehabilitation Medicine and Physical Therapy',
    'Respiratory Medicine',
    'Rheumatology',
    'Sexual and Reproductive Health',
    'Sports Medicine',
    'Surgery',
    'Toxicology',
    'Transplantation',
    'Urology',
  ],
};

/**
 * A category in the API's own spelling: lowercase, with `/` and `_` read as a
 * space (`HIV/AIDS` → `hiv aids`). This is the only form the listing endpoint
 * filters on — a slash, raw or percent-encoded, makes it ignore the filter —
 * and it doubles as the key input is matched on: `Cell Biology`, `cell biology`,
 * and `CELL_BIOLOGY` name the same category. `-` is read as a space too, so the websites'
 * collection slugs (`cell-biology`, `hiv-aids`) match; no category name
 * contains a hyphen of its own.
 */
function apiCategory(category: string): string {
  return category.toLowerCase().replace(/[/_-]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Pre-built sets for O(1) category membership checks, keyed by API spelling
const BIORXIV_CATEGORIES = new Set(CATEGORIES.biorxiv.map(apiCategory));
const MEDRXIV_CATEGORIES = new Set(CATEGORIES.medrxiv.map(apiCategory));

/**
 * The `messages[0].category` echo for a listing the API did not filter. It
 * appears on every unfiltered page, so it only means "filter ignored" when a
 * category was sent; an empty page carries no category echo at all.
 */
const UNFILTERED_ECHO = 'all';

/**
 * The `/funder` status — HTTP 200, empty collection — for a ROR ID the API
 * holds no funder record for. Read as an empty page, it would claim the funder
 * posted nothing in the interval. A known funder with no rows in the interval,
 * and a cursor past its last row, answer `no posts found` instead.
 */
const FUNDER_NOT_FOUND = 'funder value not found';

/**
 * The `/publisher` status — HTTP 200, empty collection — for a prefix the API
 * cannot read (`10.755`, `abc`). Read as an empty page, it would claim the
 * publisher published nothing in the interval.
 */
const PUBLISHER_NOT_RECOGNIZED = 'publisher string not recognized';

/**
 * The one status this service classifies itself rather than treating as a bug.
 * Passing it to `fetchWithTimeout` only lowers the log severity from `error` to
 * `debug`; the thrown error and its classification are unchanged.
 */
const EXPECTED_STATUSES = [429];

/**
 * Re-throws a failed api.biorxiv.org call, classifying HTTP 429 as its own
 * retryable `rate_limited` condition. Everything else — 5xx, timeout, network
 * error, the HTML-error guard below — re-throws untouched for the framework's
 * auto-classifier.
 *
 * `fetchWithTimeout` attaches the upstream response body to `err.data`
 * (`body`/`responseBody`), so the replacement payload is built from scratch
 * rather than spread: only the parsed `Retry-After` crosses into it. Retry is
 * not this function's concern — `withRetry` already honors `data.retryAfter`
 * and fails fast when the requested wait exceeds its cap, so by the time a 429
 * reaches here the waiting is over and only classification is left. A 429 the
 * budget ran out after arrives here too, in place of the expiry
 * (`retryWithinBudget`), and is classified the same.
 */
function rethrowClassified(err: unknown): never {
  const data =
    err instanceof McpError
      ? (err.data as { status?: unknown; retryAfter?: unknown } | undefined)
      : undefined;
  if (data?.status !== 429) throw err;

  const retryAfter = parseRetryAfterSeconds(data.retryAfter);
  const wait = describeWait(retryAfter);
  throw rateLimited(
    retryAfter === undefined
      ? 'api.biorxiv.org is rate-limiting this host (HTTP 429).'
      : `api.biorxiv.org is rate-limiting this host (HTTP 429) and asked for a ${retryAfter}-second wait before the next request.`,
    {
      reason: 'rate_limited',
      retryable: true,
      ...(retryAfter !== undefined && { retryAfter }),
      recovery: {
        hint: `Wait ${wait} before querying api.biorxiv.org again — every preprint metadata tool shares this origin, so they are all limited together.`,
      },
    },
    { cause: err },
  );
}

/**
 * A DOI as an api.biorxiv.org path key, for `/details` and `/pubs` alike. The
 * API reads only the first two `/`-separated segments of the key, and its web
 * server answers a raw extra segment on `/details`, or an encoded slash (`%2F`)
 * anywhere, with an Apache 404 indistinguishable from a missing route. The API
 * decodes the key once more itself, so every slash after the first is sent
 * double-encoded (`%252F`): a DOI with a second slash (`10.1093/genetics/…`)
 * arrives whole, and one no server holds draws HTTP 200 with an empty
 * collection rather than the 404. A single-slash DOI — every preprint DOI — is
 * sent as written.
 */
function doiPathKey(doi: string): string {
  const [registrant = '', ...suffix] = doi.split('/');
  return `${encodeURIComponent(registrant)}/${suffix.map(encodeURIComponent).join('%252F')}`;
}

/**
 * An api.biorxiv.org answer as a reader receives it: `collection` is an array.
 * The API sends one on every answer, rows or none — an empty interval, a cursor
 * past the end, a DOI, funder, or publisher it does not know — whatever status
 * text sits beside it, so a status is read only once the array is established.
 */
type Answer<T extends { collection?: unknown }> = T & { collection: NonNullable<T['collection']> };

/**
 * Reads one api.biorxiv.org response body as an {@link Answer}. An HTML error
 * page, and a body without a `collection` array (absent, `null`, an object, or
 * a body that is no JSON object at all), each throw a transient
 * `ServiceUnavailable` the retry ladder around the read retries. The second is
 * an incomplete response: read as zero rows, it would report a confirmed empty
 * result. It carries `upstream_unavailable`, the reason every tool reading the
 * API fails it with.
 */
function readAnswer<T extends { collection?: unknown }>(text: string, url: string): Answer<T> {
  if (detectHtmlError(text)) {
    throw serviceUnavailable('api.biorxiv.org returned HTML — likely rate-limited or down.', {
      url,
    });
  }
  const body: unknown = JSON.parse(text);
  if (
    typeof body === 'object' &&
    body !== null &&
    Array.isArray((body as { collection?: unknown }).collection)
  ) {
    return body as Answer<T>;
  }
  throw serviceUnavailable(
    'api.biorxiv.org sent a response without its collection array, so it was read as incomplete rather than empty.',
    {
      reason: 'upstream_unavailable',
      retryable: true,
      url,
      recovery: {
        hint: 'Retry after a short delay — api.biorxiv.org sent an incomplete response, which shows neither what it holds nor that it holds nothing.',
      },
    },
  );
}

// ─── Normalization helpers ───────────────────────────────────────────────────

/** An `award` value upstream uses for "no award" — absent, not a grant number. */
const AWARD_PLACEHOLDER = /^n\/?a$/i;

/**
 * Normalize one `/details` row. `server` is the server that was queried, not
 * the upstream `server` string (`"bioRxiv"`), so the value matches every
 * tool's `server` input. `withAbstract` false leaves the abstract out:
 * upstream repeats the latest revision's abstract on every revision.
 */
function normalizeRevision(
  raw: RawPreprintRevision,
  server: BiorxivServer,
  withAbstract = true,
): PreprintRevision {
  const rev: PreprintRevision = { doi: raw.doi, server };
  const title = normalizeUpstreamText(raw.title);
  if (title) rev.title = title;
  if (raw.authors) rev.authors = raw.authors;
  if (raw.author_corresponding) rev.authorCorresponding = raw.author_corresponding;
  if (raw.author_corresponding_institution)
    rev.authorCorrespondingInstitution = raw.author_corresponding_institution;
  if (raw.date) rev.date = raw.date;
  if (raw.version) rev.version = raw.version;
  if (raw.type) rev.type = raw.type;
  if (raw.license) rev.license = raw.license;
  const category = raw.category?.trim().toLowerCase();
  if (category) rev.category = category;
  if (raw.jatsxml) rev.jatsxmlUrl = raw.jatsxml;
  const abstract = withAbstract ? normalizeUpstreamText(raw.abstract) : undefined;
  if (abstract) rev.abstract = abstract;
  // Only the awards are kept; records expose no funder name or ROR ID.
  if (Array.isArray(raw.funder)) {
    const awards = new Set<string>();
    for (const { award } of raw.funder) {
      const value = typeof award === 'string' ? award.trim() : '';
      if (value && !AWARD_PLACEHOLDER.test(value)) awards.add(value);
    }
    if (awards.size > 0) rev.awards = [...awards];
  }
  // Normalize "NA" to absent — callers should check undefined, not "NA"
  if (raw.published && raw.published !== 'NA') rev.publishedJournalDoi = raw.published;
  return rev;
}

/**
 * A `/details` row's version number for ordering revisions; a row that carries
 * none ranks below every numbered row.
 */
function versionRank(raw: RawPreprintRevision): number {
  const version = Number.parseInt(raw.version ?? '', 10);
  return Number.isNaN(version) ? Number.MIN_SAFE_INTEGER : version;
}

/**
 * Normalize a `/pubs` crosswalk record or a `/publisher` row, which names its
 * preprint as `biorxiv_doi`; undefined when it names no preprint.
 */
function normalizePublished(record: RawPublishedRecord): PublishedVersion | undefined {
  const preprintDoi = record.preprint_doi || record.biorxiv_doi;
  if (!preprintDoi) return;
  const pv: PublishedVersion = { preprintDoi };
  if (record.published_doi) pv.publishedDoi = record.published_doi;
  if (record.published_journal) pv.publishedJournal = record.published_journal;
  if (record.published_date) pv.publishedDate = record.published_date;
  const preprintTitle = normalizeUpstreamText(record.preprint_title);
  if (preprintTitle) pv.preprintTitle = preprintTitle;
  if (record.preprint_authors) pv.preprintAuthors = record.preprint_authors;
  const category = record.preprint_category?.trim().toLowerCase();
  if (category) pv.preprintCategory = category;
  if (record.preprint_date) pv.preprintDate = record.preprint_date;
  const preprintAbstract = normalizeUpstreamText(record.preprint_abstract);
  if (preprintAbstract) pv.preprintAbstract = preprintAbstract;
  if (record.preprint_author_corresponding)
    pv.preprintAuthorCorresponding = record.preprint_author_corresponding;
  if (record.preprint_author_corresponding_institution)
    pv.preprintAuthorCorrespondingInstitution = record.preprint_author_corresponding_institution;
  return pv;
}

/** An envelope count, which arrives as a number or a numeric string; undefined when absent or unreadable. */
function parseCount(raw: number | string | undefined): number | undefined {
  const value = typeof raw === 'string' ? Number.parseInt(raw, 10) : raw;
  return Number.isInteger(value) ? value : undefined;
}

// ─── Service class ───────────────────────────────────────────────────────────

export class BiorxivApiService {
  private readonly baseUrl: string;
  private readonly userAgent: string;

  constructor(_config: AppConfig, _storage: StorageService) {
    const serverCfg = getServerConfig();
    this.baseUrl = serverCfg.apiBaseUrl;
    this.userAgent = serverCfg.mailto
      ? `biorxiv-mcp-server/${SERVER_VERSION} (mailto:${serverCfg.mailto})`
      : `biorxiv-mcp-server/${SERVER_VERSION}`;
  }

  /** Returns the hardcoded subject category taxonomy. No API call. */
  getCategories(): CategoryTaxonomy {
    return CATEGORIES;
  }

  /**
   * Returns true if the given category string is valid for the specified server(s).
   * Matching is case-insensitive with `_`, `-`, and `/` read as a space, so the
   * taxonomy spelling, the lowercase spelling records carry, and the websites'
   * collection slugs all match.
   * When server is 'both', the category must exist in at least one server's taxonomy.
   */
  isValidCategory(category: string, server: BiorxivServer | 'both' = 'both'): boolean {
    const key = apiCategory(category);
    if (server === 'both') return BIORXIV_CATEGORIES.has(key) || MEDRXIV_CATEGORIES.has(key);
    return (server === 'biorxiv' ? BIORXIV_CATEGORIES : MEDRXIV_CATEGORIES).has(key);
  }

  /**
   * Fetch all revisions for a DOI from a single server, in ascending version
   * order whatever order upstream lists them in, so the last is the latest:
   * rows without a version number come first, and rows that tie keep their
   * listed order ({@link versionRank}).
   * Only the latest revision carries `abstract`: upstream repeats the latest
   * revision's abstract on every revision, while title, authors, and date stay
   * per-revision.
   * Returns no revisions when this server answers with an empty collection —
   * the DOI is not on it, a DOI with a second slash included
   * ({@link doiPathKey}); an answer without a collection array, and any HTTP
   * 404, rejects.
   * Throws a retryable `rate_limited` error when the origin returns HTTP 429.
   * `signal` stops the lookup when it aborts — a fan-out leg's own signal, so
   * one leg can be cut short without cancelling the call; it defaults to the
   * caller's `ctx.signal`.
   */
  async getDetails(
    doi: string,
    server: BiorxivServer,
    deadline: CallDeadline,
    ctx: Context,
    signal: AbortSignal = ctx.signal,
  ): Promise<PreprintRevision[]> {
    return await this.request(
      `${this.baseUrl}/details/${server}/${doiPathKey(doi)}/0/json`,
      { operation: 'getDetails', attemptMs: 15_000, deadline, signal },
      ctx,
      (answer: Answer<RawDetailsResponse>) => {
        // Stable: rows with the same rank keep the order upstream listed them in.
        const collection = answer.collection.toSorted((a, b) => versionRank(a) - versionRank(b));
        return collection.map((raw, i) =>
          normalizeRevision(raw, server, i === collection.length - 1),
        );
      },
    );
  }

  /**
   * Fetch preprints posted or revised within a date interval from a single
   * server: the `/details` interval listing, or, with `filters.funder` set,
   * the `/funder` listing of the preprints that funder is linked to, whose
   * rows carry the same fields plus the funder array their awards come from.
   * Both serve a 30-row page from `cursor`, a plain row offset, and take no
   * page-size parameter, so this returns the first `limit` rows of that page,
   * sliced here before they are normalized; no row is dropped after the slice,
   * so the rows returned are what a cursor advances by.
   * `filters.category` is sent as `?category=` in the API's spelling whatever
   * form the caller used, on either endpoint; `filters.funder` is a `/funder`
   * path segment, and must already be a bare ROR ID (`normalizeRorId`).
   * Returns listing result with pagination state — `total` counts revision rows,
   * `newPreprints` the preprints first posted in the interval when upstream
   * reports a count — flagged `categoryIgnored` when
   * a category was sent but the API answered with its unfiltered listing, and
   * `funderNotFound` when the API holds no funder record for the ROR ID.
   * Throws a retryable `rate_limited` error when the origin returns HTTP 429.
   */
  async getListing(
    server: BiorxivServer,
    startDate: string,
    endDate: string,
    cursor: number,
    limit: number,
    filters: ListingFilters,
    deadline: CallDeadline,
    ctx: Context,
  ): Promise<ListingResult> {
    const { category, funder } = filters;
    // The /details listing also takes an undocumented ?funder=, but serves a
    // fraction of the funder's rows and none of their funder arrays.
    let url = funder
      ? `${this.baseUrl}/funder/${server}/${startDate}/${endDate}/${encodeURIComponent(funder)}/${cursor}/json`
      : `${this.baseUrl}/details/${server}/${startDate}/${endDate}/${cursor}/json`;
    if (category) url += `?category=${encodeURIComponent(apiCategory(category))}`;

    return await this.request(
      url,
      { operation: 'getListing', attemptMs: 20_000, deadline, signal: ctx.signal },
      ctx,
      (data: Answer<RawDetailsResponse>): ListingResult => {
        const msg = data.messages?.[0];
        // An empty interval or a cursor past the last page sends no total.
        const total = parseCount(msg?.total) ?? 0;
        // Each row keeps its abstract — its preprint's latest-revision abstract,
        // since no row says whether a later revision exists.
        const preprints = data.collection
          .slice(0, limit)
          .map((raw) => normalizeRevision(raw, server));
        const newPreprints = parseCount(msg?.count_new_papers);
        const categoryIgnored = !!category && msg?.category === UNFILTERED_ECHO;
        const funderNotFound = !!funder && msg?.status === FUNDER_NOT_FOUND;
        return {
          preprints,
          pagination: { cursor, total, ...(newPreprints !== undefined && { newPreprints }) },
          ...(categoryIgnored && { categoryIgnored }),
          ...(funderNotFound && { funderNotFound }),
        };
      },
    );
  }

  /**
   * Resolve a DOI to its crosswalk record via the /pubs endpoint, which is
   * keyed by either side: a preprint DOI, or the DOI of the journal article it
   * was published as. Returns the first record listed, or undefined when there
   * is none — a preprint not yet published, a journal article with no recorded
   * preprint, and every `10.64898/` preprint DOI, which this path form never
   * parses (see {@link getPublishedVersionByJournalDoi} for the lookup that
   * does resolve them). The record lives on the server that holds the
   * preprint: the other server answers an empty collection.
   * Throws a retryable `rate_limited` error when the origin returns HTTP 429.
   * `signal` stops the lookup when it aborts, as on {@link getDetails}.
   */
  async getPublishedVersion(
    doi: string,
    server: BiorxivServer,
    deadline: CallDeadline,
    ctx: Context,
    signal: AbortSignal = ctx.signal,
  ): Promise<PublishedVersion | undefined> {
    const record = (
      await this.fetchCrosswalk(
        doiPathKey(doi),
        server,
        'getPublishedVersion',
        deadline,
        ctx,
        signal,
      )
    )[0];
    return record ? normalizePublished(record) : undefined;
  }

  /**
   * Resolve the crosswalk record the other way round: `/pubs` keyed by the
   * journal DOI a preprint's `/details` record names. Answers for `10.64898/`
   * preprints, whose own DOI the path form never parses; a journal DOI with a
   * second slash (`10.1093/genetics/…`) arrives whole ({@link doiPathKey}).
   * Returns only the record for `preprintDoi`, or undefined when none names it.
   * Throws a retryable `rate_limited` error when the origin returns HTTP 429.
   */
  async getPublishedVersionByJournalDoi(
    journalDoi: string,
    preprintDoi: string,
    server: BiorxivServer,
    deadline: CallDeadline,
    ctx: Context,
  ): Promise<PublishedVersion | undefined> {
    const wanted = preprintDoi.toLowerCase();
    const records = await this.fetchCrosswalk(
      doiPathKey(journalDoi),
      server,
      'getPublishedVersionByJournalDoi',
      deadline,
      ctx,
      ctx.signal,
    );
    const record = records.find((r) => r.preprint_doi?.toLowerCase() === wanted);
    return record ? normalizePublished(record) : undefined;
  }

  /**
   * List the preprints published as journal articles within a journal
   * publication-date interval from one source — a server's `/pubs` listing, or
   * bioRxiv's `/publisher` listing for one journal DOI prefix, which pages the
   * same way: the first `limit` rows of the 100-row page upstream serves from
   * `cursor`, a plain row offset. The API
   * takes no page-size parameter, so the slice is taken here, on upstream rows.
   * Upstream answers an empty interval and a cursor at or past the last row
   * alike — "no articles found", no total — so `total` is absent whenever the
   * page is empty, and only the caller knows which of the two it asked for. A
   * row naming no preprint is dropped after the slice, so `rowCount` — every
   * row the slice served — is what a cursor advances by. A `/publisher` row
   * carries no journal name, authors, or abstract, so those stay absent; a
   * prefix the API cannot read is flagged `publisherNotRecognized`.
   * Throws a retryable `rate_limited` error when the origin returns HTTP 429.
   */
  async getPublishedListing(
    source: PublishedListingSource,
    startDate: string,
    endDate: string,
    cursor: number,
    limit: number,
    deadline: CallDeadline,
    ctx: Context,
  ): Promise<PublishedListingResult> {
    const byPublisher = typeof source !== 'string';
    const url = byPublisher
      ? `${this.baseUrl}/publisher/${encodeURIComponent(source.publisher)}/${startDate}/${endDate}/${cursor}`
      : `${this.baseUrl}/pubs/${source}/${startDate}/${endDate}/${cursor}/json`;
    return await this.request(
      url,
      { operation: 'getPublishedListing', attemptMs: 20_000, deadline, signal: ctx.signal },
      ctx,
      (data: Answer<RawPublishedResponse>): PublishedListingResult => {
        const rows = data.collection.slice(0, limit);
        const publications = rows.flatMap((record) => normalizePublished(record) ?? []);
        const total = parseCount(data.messages?.[0]?.total);
        const publisherNotRecognized =
          byPublisher && data.messages?.[0]?.status === PUBLISHER_NOT_RECOGNIZED;
        return {
          publications,
          pagination: { cursor, ...(total !== undefined && { total }) },
          rowCount: rows.length,
          ...(publisherNotRecognized && { publisherNotRecognized }),
        };
      },
    );
  }

  /**
   * Fetch the raw `/pubs/{server}/{key}` collection, keyed by an already
   * path-encoded DOI; `signal` stops the lookup when it aborts.
   */
  private async fetchCrosswalk(
    encodedKey: string,
    server: BiorxivServer,
    operation: string,
    deadline: CallDeadline,
    ctx: Context,
    signal: AbortSignal,
  ): Promise<RawPublishedRecord[]> {
    return await this.request(
      `${this.baseUrl}/pubs/${server}/${encodedKey}/json`,
      { operation, attemptMs: 15_000, deadline, signal },
      ctx,
      (data: Answer<RawPublishedResponse>) => data.collection,
    );
  }

  /**
   * One api.biorxiv.org read: GET `url` inside the call's retry ladder
   * ({@link retryWithinBudget}), each attempt bounded at `attemptMs` or what
   * the budget has left, whichever is less, and stopped by `signal`. `read`
   * maps the body {@link readAnswer} accepted, so it only ever sees a
   * `collection` array. An attempt that throws — an HTML page, an incomplete
   * answer, an HTTP 5xx, a timeout — is retried while the budget lasts, and an
   * HTTP 429 the ladder gives up on is rethrown as `rate_limited`
   * ({@link rethrowClassified}).
   */
  private async request<T extends { collection?: unknown }, R>(
    url: string,
    options: { operation: string; attemptMs: number; deadline: CallDeadline; signal: AbortSignal },
    ctx: Context,
    read: (answer: Answer<T>) => R,
  ): Promise<R> {
    try {
      return await retryWithinBudget(
        async ({ signal, remainingMs }) => {
          const response = await fetchWithTimeout(
            url,
            Math.min(options.attemptMs, remainingMs),
            ctx,
            {
              signal,
              headers: { 'User-Agent': this.userAgent },
              expectedStatuses: EXPECTED_STATUSES,
            },
          );
          return read(readAnswer<T>(await response.text(), url));
        },
        {
          operation: `BiorxivApiService.${options.operation}`,
          context: ctx,
          baseDelayMs: 500,
          signal: options.signal,
          deadline: options.deadline,
        },
      );
    } catch (err) {
      rethrowClassified(err);
    }
  }
}

// ─── Init / accessor ─────────────────────────────────────────────────────────

let _service: BiorxivApiService | undefined;

export function initBiorxivApiService(config: AppConfig, storage: StorageService): void {
  _service = new BiorxivApiService(config, storage);
}

export function getBiorxivApiService(): BiorxivApiService {
  if (!_service)
    throw new Error('BiorxivApiService not initialized — call initBiorxivApiService() in setup()');
  return _service;
}
