# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-12-28

Read a preprint revision with its figures and save the original PDF locally over stdio.

## [0.6.3](changelog/0.6.x/0.6.3.md) — 2026-12-20

Verify Europe PMC full text against the requested revision and distinguish ambiguous dated links from outages.

## [0.6.2](changelog/0.6.x/0.6.2.md) — 2026-12-10

Resolve dated preprint links and read revision-specific JATS

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-11-29

biorxiv_list_recent reads funder listings from the funder endpoint and takes a limit, biorxiv_search_preprints serves up to 400 rows a page, and per-server listing failures carry retry fields.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-11-21 · ⚠️ Breaking

Search handles citation-form author names and final pages, and DOI lookups suggest recovery after a confirmed miss.

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-10-29

biorxiv_search_preprints groups the caller's query before joining its own clauses, so an unparenthesized OR filters again; biorxiv_list_recent reports each server's new-preprint count; titles ending in ' #' keep the '#' in content[] headings.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-10-28

Publishes the biorxiv-guide Agent Skill over MCP as skill://biorxiv-guide/SKILL.md and moves to mcp-ts-core 0.13.18, with MCP SDK 2.4 and the fix for the per-request HTTP memory leak in 0.13.16.

## [0.4.3](changelog/0.4.x/0.4.3.md) — 2026-10-25

biorxiv_get_fulltext keeps short sections headed with a navigation word and renders lists nested in reference entries inline. A 429 with Retry-After 0 or a past date backs off like one with no header, and caller text echoed into notices is Markdown-escaped.

## [0.4.2](changelog/0.4.x/0.4.2.md) — 2026-10-23

biorxiv_get_published_version resolves a journal article's DOI to its preprint, biorxiv_list_published_versions filters by publisher DOI prefix, and biorxiv_get_fulltext renders figures, references, and formulas once. Only the latest revision carries an abstract, and record server is lowercase.

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-10-17

Every tool call runs its upstream requests on one 50 s budget, so a hung origin ends in a classified error before a client's 60 s timeout. biorxiv_get_preprint and biorxiv_search_preprints serve their per-call cap instead of rejecting an oversized request, and biorxiv_list_published_versions takes a limit (default 25).

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-10-15

Adds biorxiv_list_published_versions, which lists preprints published as journal articles by journal publication date. biorxiv_get_fulltext keeps citation labels and reference text, names tables whose cells are not on the page, and drops its 50,000-character limit ceiling.

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-10-07

Updates @cyanheads/mcp-ts-core to 0.13.13: tool errors now carry a request id, client error data no longer exposes stack traces, request context, or root causes, and the Docker image installs dependencies natively per architecture.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-09-22 · ⚠️ Breaking

Adds a bioRxiv funder filter and awards field, defaults biorxiv_list_recent to omit abstracts, and cleans Highwire markup from titles and abstracts

## [0.2.8](changelog/0.2.x/0.2.8.md) — 2026-09-22

Fixes empty EuropePMC bodies, category-filter mismatches, 10.64898/ crosswalk lookups, and DOI/version input handling

## [0.2.7](changelog/0.2.x/0.2.7.md) — 2026-09-19

Adopts mcp-ts-core 0.13.5 — date-key parameter aliases, richer tool-error text, and a stateless HTTP session default

## [0.2.6](changelog/0.2.x/0.2.6.md) — 2026-08-25

Fixes the GHCR build stage that made 0.2.5 ship with no container image — this is the first tagged image, carrying everything 0.2.5 shipped elsewhere

## [0.2.5](changelog/0.2.x/0.2.5.md) — 2026-08-25

Adopts @cyanheads/mcp-ts-core 0.12.3 (MCP SDK v2): HTTP now serves protocol revision 2026-07-28, tool inputs reject undeclared keys, and a source run defaults MCP_SESSION_MODE to stateless

## [0.2.4](changelog/0.2.x/0.2.4.md) — 2026-08-09

EuropePmcService classifies HTTP 429 as a retryable rate_limited error instead of surfacing it as search_unavailable with the wait dropped (#42)

## [0.2.3](changelog/0.2.x/0.2.3.md) — 2026-08-09

BiorxivApiService classifies HTTP 429 as a retryable rate_limited error, biorxiv_list_recent raises when every server fails instead of returning an empty page, and biorxiv_search_preprints enrichment carries full revision metadata (#33, #40, #41)

## [0.2.2](changelog/0.2.x/0.2.2.md) — 2026-08-09

biorxiv_get_fulltext caches extracted articles for offset paging, classifies HTTP 429 as a retryable rate_limited error, and resolves DOIs against both servers by default (#36, #37, #38)

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-08-09

biorxiv_get_preprint and biorxiv_get_published_version distinguish upstream failures from not-found; biorxiv_list_recent surfaces exhausted cursors and failed servers (#32, #34, #35, #39)

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-07-11

Add biorxiv_get_fulltext for full-text retrieval via HTML extraction and an author filter on biorxiv_search_preprints (#19)

## [0.1.18](changelog/0.1.x/0.1.18.md) — 2026-07-11

Add EuropePMC cursor pagination to biorxiv_search_preprints, fix biorxiv_list_recent mixing unfiltered records into server-exclusive category results, and reject calendar-impossible dates before upstream calls (#27, #29, #30)

## [0.1.17](changelog/0.1.x/0.1.17.md) — 2026-07-11

Strip leaked Highwire/JATS markup from titles and abstracts, render every revision field in biorxiv_get_preprint's content[], and remove implementation-detail leaks from advertised tool descriptions (#25, #26, #31)

## [0.1.16](changelog/0.1.x/0.1.16.md) — 2026-07-11

Adopt @cyanheads/mcp-ts-core ^0.10.14; Socket supply-chain scanner + minimumReleaseAge install guard, Dockerfile hardening, and SERVER_VERSION now derives from package.json instead of a hardcoded, drifted literal (#28)

## [0.1.15](changelog/0.1.x/0.1.15.md) — 2026-06-20

Adopt @cyanheads/mcp-ts-core ^0.10.9; check-dependency-specifiers devcheck step, lint:packaging plugin-manifest checks, fresh-scaffold devcheck guards, ctx.content media collector

## [0.1.14](changelog/0.1.x/0.1.14.md) — 2026-06-12

Adopt @cyanheads/mcp-ts-core ^0.10.6; explicit server identity, ctx.enrich.total() in search, Dockerfile version label and healthcheck

## [0.1.13](changelog/0.1.x/0.1.13.md) — 2026-06-04

Fix misleading field references in biorxiv_get_published_version; surface enrichment_error reason in biorxiv_search_preprints

## [0.1.12](changelog/0.1.x/0.1.12.md) — 2026-06-02

adopt @cyanheads/mcp-ts-core ^0.9.21 — per-request log context fix, secret-stripped fetch errors, withRetry fail-fast

## [0.1.11](changelog/0.1.x/0.1.11.md) — 2026-05-31

biorxiv_list_recent: remove dead DataCanvas integration (canvas_id output, spillover handler, CANVAS_PROVIDER_TYPE config)

## [0.1.10](changelog/0.1.x/0.1.10.md) — 2026-05-30

enrichment adoption on biorxiv_search_preprints and biorxiv_list_recent: query echo, true EuropePMC hitCount, empty-result guidance via typed enrichment block; totalFound now reflects upstream hitCount

## [0.1.9](changelog/0.1.x/0.1.9.md) — 2026-05-28

mcp-ts-core ^0.9.13: 413 body cap, HTTP session-init gate, quieter client-error logging, GET /mcp keywords; MCPB placeholder fix; landing inventory unlocked

## [0.1.8](changelog/0.1.x/0.1.8.md) — 2026-05-24

services/shared.ts extraction, search-preprints format() simplification, mcp-ts-core ^0.9.6 → ^0.9.9

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-05-24

Fix server="both" category routing and medRxiv DOI enrichment.

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-05-23

Bug fixes across error contracts, search enrichment, validation, and formatting in bioRxiv tools.

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-05-23

Pre-launch polish: code simplification in list-recent tool and Europe PMC service, Docker docs added, AGENTS.md added, import order and comment cleanup.

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-05-23

Field-test bug fixes: DOI encoding, funder parsing, pagination total, EuropePMC server filter, date validation, User-Agent, new DOI prefix.

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-05-23

Error code semantics for domain validation; mcp-ts-core ^0.9.5 → ^0.9.6.

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-05-23

mcp-ts-core ^0.9.5, MCPB bundle support, optional-chain lint fixes.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-05-21

Full tool surface implementation: five bioRxiv/medRxiv tools, two API services, and tests.

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-05-21

Initial scaffold from @cyanheads/mcp-ts-core; tool-surface design for bioRxiv/medRxiv API.
