---
name: biorxiv-guide
description: Search and count bioRxiv and medRxiv preprints, trace journal publication, compare revisions, interpret figure and table coverage, or save a revision’s PDF locally.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.5"
---

## Scope

bioRxiv (biology) and medRxiv (health sciences) preprints: metadata, every revision, the preprint-to-journal crosswalk, and full text. Keyless. Listings and DOI lookups read api.biorxiv.org; keyword search is EuropePMC's ranked index, restricted to the two servers, so arXiv, Research Square, SSRN, and other preprint servers never appear.

No citation counts and no journal-article content beyond the crosswalk record. Pair with a PubMed, Crossref, or OpenAlex server for the journal side, and with an arXiv server for computational biology posted only there.

## Identifiers

- **DOI prefix is an era, not a server.** `10.1101/` is the older prefix and `10.64898/` the newer; bioRxiv and medRxiv both issue both, and a preprint keeps its DOI through every revision (`10.1101/2025.11.24.690249` was revised as v2 under `10.1101/` long after new submissions moved to `10.64898/`). Leave `server` at `"both"` for DOI lookups; the response names the server that holds it.
- **The date inside a DOI is the submission date, not the posting date.** `10.1101/2024.01.03.573434` was posted 2024-01-04; `10.1101/2025.05.22.653117` on 2025-05-27. Read `date` (or `preprintDate` on crosswalk rows) for when a preprint appeared. Older bioRxiv DOIs are plain serials with no date (`10.1101/049882`).
- **Early publisher links.** The DOI tools accept dated article and PDF links. If the publisher cannot identify a single revision, use a link containing the DOI and revision. A posting date alone cannot identify the PDF you read.
- **Versions.** Each revision has its own title, authors, and date; `biorxiv_get_preprint` lists them. Only the latest revision carries an abstract — the API keeps one per preprint. An earlier revision's own abstract and text come from `biorxiv_get_fulltext` with `version`: `10.1101/049882` v1 opens with a different abstract than the one `biorxiv_get_preprint` returns.
- **Category strings** come from `biorxiv_list_categories` or from a record's `category` or `preprintCategory` field. Record values are trimmed and lowercased. Blank values are omitted. A local `invalid_category` error can suggest close matches from the effective taxonomy.
- **Funder** is a ROR ID (`https://ror.org/<id>`), looked up by name at ror.org. A Crossref Funder Registry ID (`100000002`) is not one and is rejected before any request.
- **Publisher** is the DOI prefix of a journal publisher, the part before the slash, taken from any article DOI of the journal you care about. It names the whole publisher, not one journal: `10.1038` returns rows from many Springer Nature journals at once (`s41467-`, `s41598-`, `s41593-`, and more DOI stems on one two-day page).

## Gates

### Keyword search (`biorxiv_search_preprints`)

`query` is EuropePMC query syntax, passed through as written inside one pair of parentheses, then joined to the server's author, date, and server clauses with `AND`.

- **Spell out synonyms yourself.** Synonym expansion is off, so `"heart attack"` misses the far larger set written `"myocardial infarction"`. Search `"heart attack" OR "myocardial infarction"`.
- **Scope by field when precision matters.** A bare term or phrase matches more than the title and abstract. `TITLE_ABS:"…"`, `TITLE:"…"`, `ABSTRACT:"…"`, `AUTH:"…"`, and `AFF:"…"` all work inside `query`; `TITLE_ABS:"base editing"` and `TITLE:"base editing"` each match fewer records than the bare phrase.
- **Author names.** `author` becomes `AUTH:"…"`. Citation forms, dotted or not, such as `Bucher, G`, `Doudna, J.A.`, `De Paepe, AL`, `Lasky-Su J A.`, and `Doudna, Jennifer A` become `Bucher G`, `Doudna JA`, `De Paepe AL`, `Lasky-Su JA`, and `Doudna Jennifer A.`. Double quotes are stripped; an `author` of quotes alone is ignored with a notice beside a `query` and refused as `invalid_arguments` without one. Use `queryEcho.author` to see the spelling that selected the results. In a reported EuropePMC snapshot, `Doudna JA` matched fewer records than `Doudna J`. Start with surname and first initial and confirm identity from co-authors and institution.
- **Search defaults and continuation.** Search requests 10 rows with abstracts when available. A `limit` up to 400 is served, but only the first 100 results are enriched from bioRxiv/medRxiv: each result past them carries EuropePMC metadata and abstract with `enriched: false` and `enrichment_error: "not_attempted"`, and no `category`. To have every row enriched, page with a `limit` of 100 or less and follow each `nextCursorMark`; for a few, read them in full with `biorxiv_get_preprint`. Follow `nextCursorMark` with the same filters, even when a page has few usable records. A short upstream page ends the walk.
- **Query syntax hints.** When EuropePMC confirms zero matches, look for a notice naming a clear defect and how to repair it before broadening the search.
- **`server` scopes the search itself**, not only enrichment: `"medrxiv"` returns medRxiv preprints only.
- **The date window is first posting; the record shows the latest revision.** `date_from` / `date_to` filter on when v1 appeared, while each result's `date` and `version` are the latest revision's: a January 2024 window returned `10.1101/2024.01.29.577624` dated 2024-12-15, v2. Never re-filter search results on `date` to enforce the window.

### Posting-date listing (`biorxiv_list_recent`)

- **Rows are revisions, and `total` counts them.** A revised preprint reappears on the day its new version posts, under its old DOI and `version` 2, 3, …. bioRxiv's 2026-10-01..07 listing held 1,460 rows, of which 1,092 were new preprints. To count new preprints, read each server's `newPreprints` from the first page, which carries the whole listing's count for those filters; to list them, keep `version` `"1"` rows.
- **It has no keyword filter.** A page is at most 30 rows (`limit` takes up to 30), so one bioRxiv week runs to dozens of pages. For a topic within a window, search with `date_from` / `date_to` and filter enriched results on `category` locally; reserve the listing for a complete category census or for the last day or two that EuropePMC has not indexed yet.
- **A funder filter is not a funder's output.** It reaches only records api.biorxiv.org linked to that ROR ID, and funder metadata is sparse before April 2025 (NIH `01cwqze88`, 2024-05-01..07: 5 rows). As of 2026-11-29, NIH returned 73 rows for 2026-10-01..07, 50 of them new preprints; NSF (`021nxhr62`) returned 282 rows for 2026-08, 194 new, and 32 and 20 with `category` Neuroscience. Its rows carry `awards` and named `funders` entries when reported, with `rorId` and per-entry `award` when available. Use the names and IDs as bioRxiv metadata. A missing ID leaves the organization identifier unknown. Report what it returns as "preprints bioRxiv links to this funder", never as everything the funder supported.

### Journal crosswalk

- **A missing `publishedJournalDoi` means bioRxiv records no journal version**, which is not proof that none exists. Before reporting a preprint as unpublished, search the journal literature by its authors and key title words on a PubMed or Crossref server; titles drift, as `10.1101/049882`'s did across its five revisions.
- **medRxiv's `type` reads `PUBLISHAHEADOFPRINT` on its preprints**, published or not. It says nothing about journal publication; `publishedJournalDoi` does.
- **Publication listings count rows, not preprints.** medRxiv can list one preprint twice with different `preprintDate` values (one week's first page: 100 rows, 97 distinct preprints). Deduplicate on `preprintDoi` before counting.
- **A past interval's total keeps growing** as bioRxiv records more matches (the medRxiv week 2026-09-01..07 held 103 rows on 2026-10-17 and 107 on 2026-10-28). State counts as of the day you ran them, and finish a walk in one session.

## Workflows

**New preprints on a topic in a period.** `biorxiv_search_preprints` with a field-scoped query and `date_from` / `date_to`, `include_abstract: false` and `limit: 100` for triage, passing each `nextCursorMark` back as `cursor_mark`. Narrow to a field by the `category` on enriched results (EuropePMC-fallback results carry none). Read abstracts for the shortlist with `biorxiv_get_preprint` (10 DOIs a call). For the last day or two, add a `biorxiv_list_recent` pass with `category`.

**Everything a category posted in a window.** `biorxiv_list_recent` with `category`, each server advanced at its own `nextCursor` until none is returned; keep `version` `"1"` rows for new preprints, whose number each server's `newPreprints` gives on the first page.

**Find a person's preprints.** `author` (surname plus initial, then surname alone if the list looks short) with `server` when the field is clear; add a topic `query` to separate namesakes.

**Has this preprint been published, and where?** `biorxiv_get_preprint` shows `publishedJournalDoi`; `biorxiv_get_published_version` adds the journal name and date. If you have a journal article DOI, pass it to `biorxiv_get_published_version` to find the preprint. If a preprint DOI misses on one server, retry with `server: "both"`. A not-found answer reflects the crosswalk's coverage. If the tool found the preprint and reports no recorded journal DOI, check again later.

**What a journal or publisher took up in a period.** `biorxiv_list_published_versions` filters on the journal's publication date, so the preprints can be years older.

- One bioRxiv publisher: pass `publisher` and walk with `limit: 100`. Rows carry no journal name, so isolate one journal by its DOI stem in `publishedDoi` (`10.1038/s41422-` is Cell Research), then call `biorxiv_get_published_version` for the full record of rows you keep.
- medRxiv, or a journal named in words: list without `publisher` on the one server and match `publishedJournal`, which those rows carry.
- Deduplicate on `preprintDoi` before counting.

**Compare revisions.** Call `biorxiv_get_fulltext` with `version: 1` and again with the bare DOI. Keep `version` fixed when paging. Add `length` to `offset` for the next chunk. To read just the text and links, send `includeImages: false` on each call. To request the whole extraction at once, set `offset: 0` and `limit` to the returned `totalChars`. In HTML, look for `##` and `###` headings to locate sections and subsections.

When the HTML is blocked by a challenge or HTTP 403, or lacks a readable body, the server tries the revision’s publisher JATS, then Europe PMC XML with the same DOI and explicit revision, then the confirmed revision’s PDF. Check `sourceUrl` and `contentFormat` before comparing tables. For caption-only HTML tables, `omittedTables` links to their cells. JATS includes readable cells and marks unavailable tables in the Markdown. For `provider: "europepmc"`, cite the returned source and check `license` when present. A copy of another revision cannot stand in for the one you requested.

If a figure link spans chunks, look for the image on the page where the link ends. Check `figures[].status` before describing a plot. A link or caption alone gives no evidence about its plotted values. On `pdf-markdown`, check `pdfNotice` for clipping before treating the last chunk as the end of the paper. Page layout can change the inferred headings, reading order and table structure.

**Keep the original PDF.** Get the numbered revision’s `pdfUrl` from `biorxiv_get_preprint`. The link identifies the requested revision even when the publisher refuses a download. If `biorxiv_save_preprint` is listed, pass that same DOI and version to save a local copy. The operator sets the destination folder with `BIORXIV_SAVE_DIR` before starting the stdio server. Supply just a filename if you need a different name. If it is taken, choose another or check the existing copy.
