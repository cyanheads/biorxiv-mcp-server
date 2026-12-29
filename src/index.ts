#!/usr/bin/env node
/**
 * @fileoverview biorxiv-mcp-server entry point. Initializes BiorxivApiService,
 * EuropePmcService, and BiorxivFullTextService in setup(), then registers all
 * tool definitions and the published skills/ tree with createApp().
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { saveEnabled } from './mcp-server/tools/definitions/biorxiv-save-preprint.tool.js';
import { allToolDefinitions } from './mcp-server/tools/definitions/index.js';
import { initBiorxivApiService } from './services/biorxiv/biorxiv-service.js';
import { initBiorxivFullTextService } from './services/biorxiv-fulltext/biorxiv-fulltext-service.js';
import { initEuropePmcService } from './services/europe-pmc/europe-pmc-service.js';

await createApp({
  name: 'biorxiv-mcp-server',
  title: 'biorxiv-mcp-server',
  tools: [...allToolDefinitions],
  resources: [],
  prompts: [],
  skills: 'skills',
  instructions: `bioRxiv/medRxiv preprints, addressed by 10.1101/ or 10.64898/ DOI and searched across both servers by default. Find preprints with biorxiv_search_preprints (keyword or author, ranked by EuropePMC) or biorxiv_list_recent (a date interval, filtered by a category string from biorxiv_list_categories and, on bioRxiv, by a funder ROR ID). Resolve a DOI with biorxiv_get_preprint for metadata and revisions, including pdfUrl for each numbered revision. Use biorxiv_get_fulltext for Markdown and available figure images (includeImages=false keeps links and captions without images).${saveEnabled ? ' Use biorxiv_save_preprint to save the publisher PDF locally.' : ''} Use biorxiv_get_published_version for the journal crosswalk once a preprint has been published — it also takes the DOI of a journal article and returns the preprint it was posted as. biorxiv_list_published_versions lists those crosswalk records by journal publication date — the preprints that became journal articles in an interval, whenever they were posted, filtered on bioRxiv by the DOI prefix of a journal publisher.`,
  // Stateless HTTP: no tool gates on ctx.requestInput, so no session store is needed.
  sessionMode: 'stateless',
  // Public hosted catalog — serve full landing inventory even when MCP_AUTH_MODE=jwt/oauth.
  landing: { requireAuth: false },
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  setup(core) {
    initBiorxivApiService(core.config, core.storage);
    initEuropePmcService(core.config, core.storage);
    initBiorxivFullTextService(core.config, core.storage);
  },
});
