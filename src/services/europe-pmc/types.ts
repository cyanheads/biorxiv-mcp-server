/**
 * @fileoverview Normalized EuropePMC search results and paging limits.
 * @module services/europe-pmc/types
 */

/** Default number of ranked rows requested per page. */
export const DEFAULT_SEARCH_LIMIT = 10;

/**
 * Ranked rows one call reads, bounding the abstract lookup. EuropePMC serves up
 * to 1,000 a page; 400 holds a page with abstracts near 1 MB on each response
 * surface.
 */
export const MAX_SEARCH_LIMIT = 400;

/**
 * Ranked rows one call enriches with bioRxiv/medRxiv `/details` lookups, so a
 * page of any size sends no more of them than a 100-row page.
 */
export const MAX_ENRICHED_RESULTS = 100;

/**
 * A preprint search result from EuropePMC, used for enrichment. Carries no
 * abstract: the ranked search uses the `lite` result type, and abstracts come
 * from `EuropePmcService.getAbstracts`.
 */
export interface EuropePmcResult {
  authors?: string;
  doi: string;
  publishedDate?: string;
  title?: string;
}

/** Return value from EuropePmcService.search() — carries the upstream grand total alongside results */
export interface EuropePmcSearchResult {
  /** The author sent in the AUTH clause, when present. */
  author?: string;
  /** Total matches reported by EuropePMC, if supplied. */
  hitCount?: number;
  /** Opaque upstream cursor, retained on full pages that supply one. */
  nextCursorMark?: string;
  results: EuropePmcResult[];
  /** Number of upstream rows on the page before DOI filtering. */
  rowCount: number;
}
