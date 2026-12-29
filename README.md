<div align="center">
  <h1>@cyanheads/biorxiv-mcp-server</h1>
  <p><b>Search and retrieve bioRxiv and medRxiv preprints — by DOI, date interval, or keyword — via MCP. STDIO or Streamable HTTP.</b>
  <div>7 Tools · 1 optional local tool</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.6.3-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/biorxiv-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/biorxiv-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/biorxiv-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/biorxiv-mcp-server/releases/latest/download/biorxiv-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22biorxiv-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fbiorxiv-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://biorxiv.caseyjhand.com/mcp](https://biorxiv.caseyjhand.com/mcp)

</div>

---

## Overview

Search bioRxiv and medRxiv by keyword, author or posting date. Read a particular revision with its figures, check whether a journal published it, or save the publisher PDF to a local folder over stdio.

### Tools

| Tool | Description |
|:---|:---|
| `biorxiv_get_preprint` | Fetch revision history, the latest abstract, PDF links and the journal DOI for one or more preprints |
| `biorxiv_list_recent` | List preprints posted or updated within a date interval, with optional server, category, and funder filters |
| `biorxiv_search_preprints` | Search preprints by keyword and/or author via EuropePMC for relevance ranking, enriched with bioRxiv/medRxiv metadata |
| `biorxiv_get_published_version` | Resolve a preprint DOI to its journal publication record (journal DOI, name, published date), or a journal article's DOI to the preprint it was posted as |
| `biorxiv_list_published_versions` | List preprints that appeared as journal articles within a journal publication-date interval, whenever they were posted, optionally from one publisher |
| `biorxiv_get_fulltext` | Read a revision as Markdown with available figures from publisher HTML, matching XML or the PDF |
| `biorxiv_save_preprint` | Save a revision’s PDF in a configured local folder (stdio only) |
| `biorxiv_list_categories` | List valid subject category strings for bioRxiv and medRxiv |

## Capability reference

### `biorxiv_get_preprint` <sub>tool</sub>

- Pass a single reference as `doi` or a list as `dois`. The advertised input is `dois`. With the default argument repairs, `doi` is an alias. Send only one of the two keys
- Takes DOIs bare or pasted (`https://doi.org/…`, `doi:…`, a `biorxiv.org`/`medrxiv.org` article URL, an article-page suffix such as `.full`, a `vN` or `.vN` revision), scoped to `biorxiv`, `medrxiv`, or `both` (default `both`)
- Accepts up to 200 entries and processes the first 10 distinct references. Resolved aliases are grouped by DOI, and later references come back in `unprocessed[]` to pass in another call. An unprocessed early URL retains its date and publisher
- The DOI tools also accept publisher URLs with `/content/{server}/early/YYYY/MM/DD/{id}`, including PDF links. The publisher's redirect identifies the DOI and revision. A verified PDF link can also resolve when the publisher metadata identifies a single possible revision. If the date leaves several revisions possible, pass the article link that includes the DOI and revision
- Each preprint returns its full revision history in `revisions[]` — title, authors, category, license, `jatsxmlUrl`, `pdfUrl` for numbered revisions, `publishedJournalDoi` once accepted, and the `server` it was found on (`biorxiv` or `medrxiv`, ready to pass back as `server`). Funder names are omitted, and `/details` currently sends no awards. The dedicated funder listing in `biorxiv_list_recent` supplies both awards and named funding entries
- The abstract sits on the latest revision only: the upstream API keeps one abstract per preprint. An earlier revision's own abstract is on its article page, through `biorxiv_get_fulltext` with `version`
- In a partial result, `failed[]` gives each failed reference a `reason` (`not_found`, `invalid_doi_format`, `early_doi_unresolved`, `upstream_unavailable`, `rate_limited`) and a `retryable` flag. An ambiguous dated link is non-retryable. Only a confirmed miss in the selected scope counts as `not_found`
- After a confirmed miss, an unrecognized suffix on a manuscript-shaped DOI may be identified in the error. The lookup uses the suffix as supplied. Try `server: "both"` for a preprint DOI searched on only one server. If you have a journal article DOI outside the known preprint prefixes (`10.1101/`, `10.64898/`), try `biorxiv_get_published_version`

---

### `biorxiv_list_recent` <sub>tool</sub>

- Takes a `start_date`/`end_date` interval, `server` (default `both`), and optional `category` (a value from `biorxiv_list_categories`) and bioRxiv-only `funder` (a ROR ID) filters; a filter that cannot be applied raises `invalid_category` or `invalid_funder`. A local category error can suggest up to three names from the effective taxonomy. The funder filter reads bioRxiv's `/funder` listing, and its rows can carry `awards` and named `funders` entries with an optional bare `rorId` and per-entry `award` as reported by bioRxiv
- Returns `limit` rows per server (default 30, cap 30; a larger value is served as 30 with a notice, and `BIORXIV_CLAMP_LIMITS=false` rejects it) from an integer `cursor` row offset, continued at each server's `nextCursor` (the cursor plus the rows served); any offset works. State is tracked per server (`{ biorxiv: { cursor, total, newPreprints }, medrxiv: { cursor, total, newPreprints } }`); a cursor past the last page is marked `exhausted: true`, and a server that did not answer is named in `failed[]` with its `reason` and `retryable`, plus `retryAfter` when a 429 named a wait
- Every page with rows left carries a continuation notice naming the cursor to pass
- Rows are revisions: `total` counts every version posted in the interval, while `newPreprints` counts the preprints whose first version posted in it, as the API reports it (absent when the API sends no count)
- Abstracts are omitted by default; `include_abstract: true` adds them. Each is the preprint's latest-revision abstract, even on a row for an earlier revision

---

### `biorxiv_search_preprints` <sub>tool</sub>

- Takes `query` and/or `author`, optional `date_from`/`date_to` and `server` (default `both`). It requests 10 rows by default and serves a `limit` above 400 as 400 with a notice (`BIORXIV_CLAMP_LIMITS=false` rejects it instead)
- The `author` filter normalizes citation forms, dotted or not, such as `Bucher, G` to `Bucher G`, `Doudna, J. A.` to `Doudna JA`, `De Paepe, AL` to `De Paepe AL`, `Doudna J A` to `Doudna JA`, and `Doudna, Jennifer A` to `Doudna Jennifer A.`. Double quotes are stripped; an `author` of quotes alone is ignored with a notice beside a `query` and refused as `invalid_arguments` without one. `queryEcho.author` shows the spelling used for the search
- Pass `nextCursorMark` back as `cursor_mark` with the same filters. A short upstream page has no continuation. A full upstream page may carry a cursor even if some rows had no DOI and were dropped; a notice counts the dropped rows, and `truncated` keys on EuropePMC's raw rows, so `shown` can sit below `cap`
- EuropePMC ranks the matches (it indexes new preprints within 1–2 days of posting) and the bioRxiv/medRxiv API enriches the first 100 with the same fields as `biorxiv_get_preprint`; records past 100 keep their EuropePMC metadata and abstract with `enriched: false` and `enrichment_error: "not_attempted"` (to have every result enriched, repeat the search with `limit` 100 or less and follow each page's `nextCursorMark`; for a few, pass their DOIs to `biorxiv_get_preprint`, up to 10 per call). A record left with EuropePMC metadata only carries `enriched: false` and an `enrichment_error` (`service_error`, `rate_limited`, `not_found`), with `partial_results` set
- Each enriched record carries `**Revisions:** N — latest shown` beside its version in the text output when N is above 1, and `**Revisions:** 1` otherwise
- Abstracts are included by default when available. Set `include_abstract: false` to omit them
- When EuropePMC confirms no matches, the notice can point out a clear syntax defect in `query`, such as an unmatched parenthesis or a missing Boolean operand

---

### `biorxiv_get_published_version` <sub>tool</sub>

- Takes one DOI and `server` (default `both`): a preprint DOI (`10.1101/`, `10.64898/`), an early publisher article URL, or a journal article DOI, which resolves to the preprint it was posted as (`10.1016/j.cell.2020.01.001` → `10.1101/614172`); `10.64898/` DOIs resolve through the preprint's own journal DOI
- Returns the preprint DOI, journal DOI, journal name, published date, corresponding-author institution, and the `server` that answered; if no server answers it raises a retryable `upstream_unavailable` or `rate_limited`, never `doi_not_found`
- If the preprint is found and neither source records a journal DOI, `doi_not_found` advises checking again later
- Cold Spring Harbor Laboratory Press journal DOIs (`10.1101/gr.…`, `gad.…`, `lm.…`) share the preprint prefix and cannot be resolved by DOI

---

### `biorxiv_list_published_versions` <sub>tool</sub>

- Takes a `start_date`/`end_date` interval of journal publication dates and `server` (default `both`); each row matches the record `biorxiv_get_published_version` returns, and may be a preprint posted years earlier
- Returns `limit` rows per server (default 25, cap 100, the API's page; a larger value is served as 100 with a notice, and `BIORXIV_CLAMP_LIMITS=false` rejects it) from an integer `cursor`, continued at each server's `nextCursor`; a cursor past the last row is marked `exhausted: true`, and a server that did not answer is named in `failed[]` with its `reason` and `retryable`, plus `retryAfter` when a 429 named a wait
- Optional `publisher`, a journal DOI prefix (`10.7554` for eLife), lists only the bioRxiv preprints published under it; `server: "both"` queries bioRxiv alone, and `server: "medrxiv"` or a prefix the API does not recognize raises `invalid_publisher`. These rows carry no journal name, authors, or abstract
- Abstracts are omitted by default; `include_abstract: true` adds them

---

### `biorxiv_get_fulltext` <sub>tool</sub>

- Takes a DOI, `server` (default `both`), and an optional `version` (or a `vN` or `.vN` suffix; the two must agree, and a version the preprint lacks raises `version_not_found`). An early publisher article URL selects the revision it resolves to
- The tool tries HTML first. An HTTP 403, a recognized challenge, an abstract-only page or an empty extraction leads to the revision’s publisher JATS link, then to Europe PMC XML with a matching DOI and revision. If those sources have no readable body and the revision is confirmed, the tool tries its PDF
- Publisher XML rate limits and 5xx errors stop fallback and identify the XML endpoint in `sourceUrl`. An incomplete Europe PMC search is retryable. A refused search reports the status and leaves availability unknown
- Each chunk names its `sourceUrl` and `contentFormat` (`html-markdown`, `jats-markdown` or `pdf-markdown`). Europe PMC copies carry `provider: "europepmc"` and the XML’s `license` URL when available. PDF pages carry a `pdfNotice` about layout and any `truncated-input` warning. PDF downloads are bounded at 64 MiB and extraction at 300 pages
- In HTML, caption-only tables keep their captions and `omittedTables` points to their cell values. JATS renders available cells and marks unreadable tables in the Markdown
- Use `offset` and `limit` to page through the Markdown (20,000 characters by default). Each chunk reports `totalChars`, `remainingChars`, `hasMore` and `wordCount`
- Available figures arrive as labelled image blocks before the text. The page where a figure’s link ends reports its `label`, `url` and `status` in `figures[]`. Images can be `attached`, `rate_limited`, `unavailable` or `skipped`. Set `includeImages: false` for text and links only. Formula images stay links
- On `fulltext_unavailable`, `sourceUrl` identifies the HTML page. If the tool tried publisher XML, `jatsSourceUrl` identifies that request. A `jatsStatus` such as 403 distinguishes an HTTP error from a document with no readable body. A confirmed revision also carries `pdfUrl` on `fulltext_unavailable` and `rate_limited`
- A confirmed DOI miss gives the same next steps as `biorxiv_get_preprint`

---

### `biorxiv_save_preprint` <sub>tool</sub>

- Set `BIORXIV_SAVE_DIR` to the absolute path of an existing writable folder and start the server over stdio. HTTP clients, including the public endpoint, can use the `pdfUrl` from `biorxiv_get_preprint`
- Pass a `doi` and optionally `server`, `version` and `filename`. A versioned link selects that revision. A bare DOI defaults to the latest revision. For example, `{"doi":"10.64898/2026.05.12.724527","version":2}` saves `10.64898_2026.05.12.724527v2.pdf`
- Use a single filename without `/`, `\` or `..`. The tool adds `.pdf` when needed and never replaces an existing file. The folder must support hard links. Before saving, the tool checks that the PDF opens and contains a page. A successful save returns the path, filename, byte count, DOI, server, revision and its title when available

---

### `biorxiv_list_categories` <sub>tool</sub>

- No API call — a static list of 25 bioRxiv and 51 medRxiv categories, limited to the ones the listing API filters on
- Use it to pick a `category` for `biorxiv_list_recent`
- Preprint and crosswalk records trim and lowercase `category` and `preprintCategory` values. Blank values are omitted

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

bioRxiv-specific:

- `BiorxivApiService` wraps `api.biorxiv.org` (details, publications, and crosswalk endpoints) and `EuropePmcService` queries Europe PMC for search results, abstracts and full text, both with retry and exponential backoff
- `BiorxivFullTextService` extracts Markdown from publisher HTML, revision-specific JATS XML or the publisher PDF
- Every upstream retry ladder runs on what is left of the tool call's one 50 s budget, so a hung origin ends before a client's 60 s request timeout — in a classified, retryable error, or, when the step that hung is optional, in a result that says what is missing
- Queries `biorxiv` and `medrxiv` in parallel when `server="both"`, each result naming the server that answered; a lookup by DOI stops waiting once the server holding that DOI answers
- Polite `User-Agent` header including a mailto address (`BIORXIV_MAILTO` env var) per Cold Spring Harbor Lab API guidelines
- Pairs with **pubmed-mcp-server** (post-publication), **openalex-mcp-server** (citation analytics), and **crossref-mcp-server** (DOI metadata)

Agent-friendly output:

- Graceful partial failure — per-DOI and per-server failures land in `failed[]` with a typed `reason` and `retryable` flag instead of aborting the call
- No silent empties — an `api.biorxiv.org` answer without its `collection` array is retried, then fails as a retryable `upstream_unavailable`, never reading as an empty page
- Rate-limit transparency — a 429 surfaces as `reason: "rate_limited"` with the parsed `retryAfter` wait, distinct from `upstream_unavailable`
- Typed enrichment status — `biorxiv_search_preprints` results carry `enriched` plus a typed `enrichment_error` (`service_error` / `rate_limited` / `not_found`)
- Clean titles and abstracts — export markup and symbol placeholders (`{beta}`, `[&ge;]`) are resolved to plain text

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http biorxiv-mcp-server https://biorxiv.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add biorxiv-mcp-server -- npx -y @cyanheads/biorxiv-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "biorxiv-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/biorxiv-mcp-server"]
    }
  }
}
```

A contact email in `BIORXIV_MAILTO` (`-e BIORXIV_MAILTO=you@example.com`, or an `env` entry) identifies your requests in the `User-Agent` header, as the Cold Spring Harbor Lab API guidelines ask. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

All configuration is validated at startup via Zod schemas in `src/config/server-config.ts`.

| Variable | Description | Default |
|:---|:---|:---|
| `BIORXIV_MAILTO` | Email address for the `User-Agent` header; optional but recommended. | — |
| `BIORXIV_API_BASE_URL` | Override the bioRxiv API base URL. | `https://api.biorxiv.org` |
| `EUROPEPMC_API_BASE_URL` | Override the EuropePMC base URL. | `https://www.ebi.ac.uk/europepmc/webservices/rest` |
| `BIORXIV_CLAMP_LIMITS` | When `true`, a `limit` above a tool's per-call cap (search 400, published versions 100, recent 30) is served as the cap with a notice, and the schema advertises no maximum. When `false`, the cap is the schema maximum and a larger value is rejected. | `true` |
| `BIORXIV_SAVE_DIR` | Absolute path to an existing local folder for `biorxiv_save_preprint` (stdio only). | Unset (disabled) |
| `BIORXIV_WEB_BASE_URL` | bioRxiv origin for dated links, HTML, XML, PDFs and figures. | `https://www.biorxiv.org` |
| `MEDRXIV_WEB_BASE_URL` | medRxiv origin for dated links, HTML, XML, PDFs and figures. | `https://www.medrxiv.org` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_HTTP_ENDPOINT_PATH` | HTTP endpoint path. | `/mcp` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). A relative path resolves against the application root, which for an installed server is the server package's own directory. | `<app-root>/logs` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). A secret inside a free-form value is not redacted. | `false` |
| `OTEL_ENABLED` | Enable OpenTelemetry instrumentation. | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports are **off by default**. Set `MCP_USAGE_REPORTING=true` to opt in. Any `DO_NOT_TRACK` value other than `0`, `false`, `no`, or `off` keeps reports off.

Once a day and at shutdown, the server sends tool-call counts, failure types, latency, server and runtime versions, OS, and CPU architecture to `https://telemetry.cyanheads.com/v1/reports`. Reports identify the installation only by a keyed hash of a random ID and never include argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/biorxiv-mcp-server.git
  cd biorxiv-mcp-server && bun install
  cp .env.example .env   # optionally set BIORXIV_MAILTO
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -e BIORXIV_MAILTO=your@email.com -p 3010:3010 ghcr.io/cyanheads/biorxiv-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/biorxiv-mcp-server`; the server listens at `http://localhost:3010/mcp`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/biorxiv-mcp-server:latest"]`. To build locally, `docker build -t biorxiv-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point — registers tools and initializes services. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools` | Seven retrieval tools and one opt-in local PDF save tool. |
| `src/services/biorxiv` | `BiorxivApiService` — details, publications, and crosswalk endpoint wrappers with retry. |
| `src/services/biorxiv-fulltext` | `BiorxivFullTextService` — article retrieval, Markdown extraction and per-revision caching. |
| `src/services/europe-pmc` | `EuropePmcService` — keyword and author search, abstracts and preprint full text. |
| `tests/` | Unit and integration tests mirroring the `src/` structure. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools via the barrel in `src/mcp-server/tools/definitions/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](./LICENSE) for details.
