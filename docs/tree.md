# biorxiv-mcp-server - Directory Structure

Generated on: 2026-12-29 04:47:01

```text
biorxiv-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   ├── split-changelog.ts
│   └── tree.ts
├── skills/
│   └── biorxiv-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── biorxiv-get-fulltext.tool.ts
│   │       │   ├── biorxiv-get-preprint.tool.ts
│   │       │   ├── biorxiv-get-published-version.tool.ts
│   │       │   ├── biorxiv-list-categories.tool.ts
│   │       │   ├── biorxiv-list-published-versions.tool.ts
│   │       │   ├── biorxiv-list-recent.tool.ts
│   │       │   ├── biorxiv-save-preprint.tool.ts
│   │       │   ├── biorxiv-search-preprints.tool.ts
│   │       │   └── index.ts
│   │       └── utils/
│   │           ├── limit-clamp.ts
│   │           └── server-failure.ts
│   ├── services/
│   │   ├── biorxiv/
│   │   │   ├── biorxiv-service.ts
│   │   │   └── types.ts
│   │   ├── biorxiv-fulltext/
│   │   │   ├── biorxiv-fulltext-service.ts
│   │   │   ├── page-figures.ts
│   │   │   ├── pdf-entry.ts
│   │   │   └── pdf-worker.ts
│   │   ├── europe-pmc/
│   │   │   ├── europe-pmc-service.ts
│   │   │   ├── normalize-author.ts
│   │   │   ├── query-syntax-hint.ts
│   │   │   └── types.ts
│   │   ├── article-xml.ts
│   │   ├── download-pdf.ts
│   │   ├── read-bounded-response.ts
│   │   ├── resolve-early-doi.ts
│   │   ├── resolve-revision.ts
│   │   ├── shared.ts
│   │   └── upstream-text-tables.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── fixtures/
│   │   └── highwire/
│   │       ├── biorxiv-015347v1.html
│   │       ├── biorxiv-336701v1.html
│   │       ├── biorxiv-596311v1.html
│   │       ├── biorxiv-627082v3.html
│   │       ├── biorxiv-736286v2.html
│   │       ├── biorxiv-736350v1.html
│   │       ├── medrxiv-20062463v1.html
│   │       ├── medrxiv-26361261v1.html
│   │       ├── medrxiv-26361515v1.html
│   │       └── medrxiv-26365491v1.html
│   ├── helpers/
│   │   ├── call-budget.ts
│   │   ├── highwire-fixtures.ts
│   │   ├── markdown-fixtures.ts
│   │   ├── pdf-fixture.ts
│   │   ├── pubs-fixtures.ts
│   │   ├── rate-limit.ts
│   │   └── rejection.ts
│   ├── prompts/
│   ├── resources/
│   ├── scripts/
│   │   └── bundle-agent-docs.test.ts
│   ├── services/
│   │   ├── biorxiv/
│   │   │   └── biorxiv-service.test.ts
│   │   ├── biorxiv-fulltext/
│   │   │   └── biorxiv-fulltext-service.test.ts
│   │   ├── europe-pmc/
│   │   │   ├── europe-pmc-service.empty-body.test.ts
│   │   │   ├── europe-pmc-service.test.ts
│   │   │   ├── normalize-author.test.ts
│   │   │   └── query-syntax-hint.test.ts
│   │   ├── download-pdf.test.ts
│   │   ├── resolve-revision.test.ts
│   │   └── shared.test.ts
│   └── tools/
│       ├── utils/
│       │   ├── limit-clamp.test.ts
│       │   └── server-failure.test.ts
│       ├── biorxiv-get-fulltext.figures.test.ts
│       ├── biorxiv-get-fulltext.pdf.test.ts
│       ├── biorxiv-get-fulltext.tool.test.ts
│       ├── biorxiv-get-fulltext.word-count.test.ts
│       ├── biorxiv-get-preprint.tool.test.ts
│       ├── biorxiv-get-published-version.fallback.test.ts
│       ├── biorxiv-get-published-version.tool.test.ts
│       ├── biorxiv-list-categories.tool.test.ts
│       ├── biorxiv-list-published-versions.tool.test.ts
│       ├── biorxiv-list-recent.category.test.ts
│       ├── biorxiv-list-recent.funder.test.ts
│       ├── biorxiv-list-recent.tool.test.ts
│       ├── biorxiv-save-preprint.tool.test.ts
│       ├── biorxiv-search-preprints.empty-body.test.ts
│       ├── biorxiv-search-preprints.fallback-abstract.test.ts
│       ├── biorxiv-search-preprints.rate-limit.test.ts
│       ├── biorxiv-search-preprints.tool.test.ts
│       ├── biorxiv-search-preprints.upstream-failure.test.ts
│       ├── doi-input.test.ts
│       ├── funder-awards.test.ts
│       ├── incomplete-answer.test.ts
│       └── multi-slash-doi.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
