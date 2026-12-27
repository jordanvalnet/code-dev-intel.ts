# 04 - Executable Task Backlog (Agent-ready)

## Execution policy

- Execute tasks in order unless explicitly parallelizable.
- Update memory file after each task.
- Keep PRs small and testable.
- Use `pnpm` only (no `npm`, no `yarn`).
- For every task, quality gates must pass before handoff:
	- `pnpm lint`
	- `pnpm type-check`
	- `pnpm test`

## Phase A - Foundation (MVP week 1)

### T-001 Bootstrap repo conventions
Owner: orchestrator-agent
- Create base folder structure (`services/`, `docker/`, `scripts/`, `docs/`).
- Add `CONTRIBUTING.md` with multi-agent protocol references.
Acceptance:
- Project structure committed.
- Contribution rules documented.

### T-002 Implement SQLite schema for code intelligence
Owner: indexing-agent
- Create schema for `files`, `symbols`, `references`, `imports`, `index_runs`.
- Include migration strategy.
Acceptance:
- Schema created.
- Sample insert/query script works.

### T-003 Implement incremental file change detector
Owner: indexing-agent
- Build watcher and git-diff mode.
- Only changed files are re-indexed.
Acceptance:
- Modified file triggers targeted update.

### T-004 Implement MCP server skeleton
Owner: mcp-agent
- Expose tool endpoints with JSON contracts.
- Add health endpoint.
Acceptance:
- Local MCP server starts and returns mock responses.

### T-005 Wire LSP-based symbol resolution
Owner: mcp-agent
- Implement `findDefinitions`, `findReferences` via TS language services.
Acceptance:
- Queries resolve symbols across files.

### T-006 Add ast-grep integration
Owner: mcp-agent
- Implement `searchStruct` tool.
Acceptance:
- Pattern query returns file + range + snippet.

### T-007 Add text search integration
Owner: mcp-agent
- Implement `searchText` via ripgrep fallback.
Acceptance:
- Fast text search available when symbolic search misses.

### T-008 Docker local profiles
Owner: devops-agent
- Add compose profiles: `core`, `search-optional`.
- Keep default footprint low.
Acceptance:
- `core` boots with minimal resources.

### T-009 Local security checks
Owner: security-agent
- Add OpenGrep baseline rules and script wrapper.
Acceptance:
- Security scan runs locally and in CI.

### T-010 Shared memory enforcement
Owner: docs-agent
- Add task template and memory update checklist.
Acceptance:
- Every task PR references memory entry.

## Phase B - Reliability (weeks 2-4)

### T-011 impacted-files engine
Owner: indexing-agent
- Graph traversal from changed symbols/imports to impacted files.
Status: done (2026-02-22)

### T-012 Zoekt optional integration
Owner: devops-agent
- Dockerized on-demand full-text index for large-scale queries.
Status: done (2026-02-23)

### T-013 CI pipelines
Owner: devops-agent
- Validate lint/test/security/index smoke checks.
Status: done (2026-02-23)

### T-014 Performance budget
Owner: indexing-agent
- Set budget targets for RAM/CPU and query latency.
Status: done (2026-02-23)

### T-015 Hardening
Owner: security-agent
- Secret exclusion filters and trust boundaries for tools.

### T-016 Workspace-root allowlist for worktrees
Owner: tooling-agent
- Allow an explicit operator allowlist (`--allowed-workspace-root` / `CODE_INTEL_ALLOWED_WORKSPACE_ROOTS`) so a request workspaceRoot outside the default (e.g. a sibling git worktree) is authorized without weakening the default sandbox. Match canonical realpath; keep `..`/symlink escapes blocked.
Status: done (2026-06-13)

### T-017 Dependency refresh + light security review (2026-09)
Owner: tooling-agent
- Bump every dependency to its latest compatible version (runtime: typescript 6.0.3, @ast-grep/cli 0.45.3, zod, picomatch; dev: eslint 10, vitest 5, vite 8, typescript-eslint, @types/node 26; pnpm 10.34.5; GitHub Actions v7/v6; Docker base images), clear `pnpm audit`, fix the TS 6 `rootDir` build requirement, and de-flake the ast-grep fallback tests.
- Light security review (path sandbox, subprocess execution, network/auth exposure, supply chain) with adversarial verification.
- Verify end-to-end against a large private consumer repository (HTTP tools, MCP over HTTP, MCP over stdio, packed-tarball consumer install) before publishing.
Status: done (2026-09-04)

### T-018 tsconfig paths alias resolution
Owner: tooling-agent
- Resolve `compilerOptions.paths` / `baseUrl` aliases (e.g. `@/domain/ports/Port`) in both module-graph engines (`dependencyGraph` in services/code-intel-mcp, `impactedFiles`/`buildWorkspaceGraph` in services/indexer), which until 0.4.0 followed relative specifiers only and reported every alias as external.
- Share one resolver (`services/indexer/src/import-resolver.ts`): load `tsconfig.json` (else `jsconfig.json`) with the TypeScript API (handles `extends`, comments, trailing commas, `pathsBasePath`), apply TypeScript precedence (exact key wins, else longest-prefix wildcard; matched pattern is terminal; `baseUrl` only when nothing matched), cache per workspace root on the mtimes of the whole `extends` chain, and reject any target outside `workspaceRoot`.
- Keep the public API unchanged (`maxDepth`, `includeExternal`, `options.changedFiles`); bare packages and `node:` builtins stay external.
Status: done (2026-09-04)

### T-019 Exhaustive module graph
Owner: tooling-agent
- Cover every statically resolvable dependency form in one shared extractor (`services/indexer/src/module-graph-extractor.ts`), read from a single parse per file: import/export clauses in all shapes, `export * as ns from`, `import x = require()`, `import()`/`require()` string literals anywhere in the file, `import()` in a type position, and JSDoc `import()` types in JavaScript. `dependencyGraph` and `impactedFiles` must not be able to disagree about the same repository.
- Resolve with TypeScript's own `ts.resolveModuleName` from the **nearest** `tsconfig`/`jsconfig`, and never drop what cannot be resolved: results carry `unresolved`/`unresolvedCount` (`dependencyGraph`) and `unresolvedCount`/`unresolvedSample` (`impactedFiles`) with reasons `not-found`, `unsupported-file-type`, `outside-workspace`, `dynamic-specifier`. Packages and `node:` builtins stay external.
- Treat imported non-code files as graph leaves behind `options.includeAssets` (default true), resolved by exact filename only.
- Cache the workspace graph per root for the life of the process, with parses and resolutions invalidated by different signals, and share the per-file parse cache with `dependencyGraph`.
- Keep additions to the public API additive and documented (`services/code-intel-mcp/src/contracts.ts`, `/tools/describe`, MCP `tools/list`, README).
Status: done (2026-09-04)

### T-020 Incremental resolution invalidation + persisted graph cache
Owner: tooling-agent
- Replace "any change to the file set re-resolves everything" with the rule a language server uses: capture each resolution's provenance (resolved target, TypeScript's failed lookup locations and affecting locations, the exact candidates asset resolution probed, and any directory whose existence decided a `baseUrl`-shaped verdict), normalised to the walk's spelling, and re-resolve only the files whose provenance the walk diff intersects. Keep full re-resolution for a `tsconfig`/`jsconfig`/`package.json` content change.
- Read TypeScript's provenance fields through a widening view (they are `@internal`) and fail a test loudly if a resolution that can only have been reached by probing comes back without them.
- Prove equality rather than assert it: every scenario, and a seeded property test over a generated 300-file workspace (60 mutations by default, `CODE_INTEL_MUTATION_STEPS` for a long soak), must deep-equal a from-scratch build of the same workspace state.
- Persist the entry to the OS user cache directory (never inside the workspace), keyed by a digest of the canonical root, validated field by field on load, written atomically, tolerating an unwritable or full disk, and swept so the directory cannot grow without bound; `CODE_INTEL_CACHE_DIR` and `CODE_INTEL_GRAPH_CACHE=off` control it.
- Do not let persistence make the walk's blind spots permanent: a resolution whose target or probed paths lie where the walk never looks (build output, hidden directories, nested checkouts, symlinks), or which names a file the walk does not report at all, is re-resolved on every call instead of being trusted from memory or from disk.
- Confirm a suspected rename with the content before adopting the deleted file's parse: `(mtime, size, extension)` is a hint, and an archive restored with its timestamps is the ordinary way it lies.
- Report `invalidatedByProvenance`, `unwatchableFiles`, `persistedLoad` and `persistedSave` in the cache stats so the rule can be seen working.
Status: done (2026-09-05)

### T-021 Cross-platform CI matrix + multi-OS release smoke + per-OS perf budget
Owner: tooling-agent
- Run the `quality` gate on `ubuntu-latest`, `windows-latest` and `macos-latest` with `fail-fast: false`, so the ~21 `process.platform` branches (native ripgrep/ast-grep binaries, `realpath` and case handling, `LOCALAPPDATA` vs `XDG_CACHE_HOME`, spawn shapes and timeouts, atomic rename, line endings) are exercised by CI instead of by one machine. Coverage is produced once (ubuntu + Node 24).
- Broaden the Node coverage the `engines.node` field implies: Node 22 and 24 run the full gate, Node 20 runs a `runtime-compat` gate (lint, type-check, build, `--self-test` of the COMPILED server) because the dev toolchain cannot run there - vitest 5 requires `^22.12 || ^24 || >=26`, and `node --experimental-strip-types`, which the CLI integration test spawns, only exists from 22.6.
- Add a `release-smoke` job on the same three OS: pack the tarball a publish would produce (`pnpm pack` runs `prepack`), install it into a throwaway project, start the installed server on a free port and drive `/health` plus one `searchStruct`. This is where a `files` mistake, a missing per-platform optional dependency or a Windows-only path bug in the shipped code becomes visible.
- Make the searchText perf budget platform-aware (`__tests__/unit/code-intel-mcp/perf.test.ts`): 2000 ms on linux/darwin, a calibrated Windows number, and `CODE_INTEL_PERF_BUDGET_MS` as an operator override. The test must REPORT the duration it measured, so the budget can be recalibrated from evidence rather than from feel.
- Leave `perf-budget.yml`, `security.yml`, `pr-memory-reference.yml` and the `indexer-smoke`/`security` jobs on ubuntu: their thresholds and their tooling are calibrated for one runner.
Status: done (2026-09-06)

### T-022 AGENTS.md for AI agents + public-repository rule + real Node requirement
Owner: docs-agent
- Add an `AGENTS.md` for AI coding agents: what the package is, the public-repository rule, the CONTRIBUTING workflow (backlog order, shared memory, pull request references, `pnpm` only, task branches, definition of done) and the real commands.
- Write the public-repository rule into `CONTRIBUTING.md`, `docs/ai/03-shared-memory-protocol.md` and the PR template: no personal data, machine details or references to private projects in the code, docs, shared memory, changelog, commits or pull requests. Redact the machine details already in the memory file, the one edit to a past entry the protocol allows.
- State the three pull request references where agents read them: the task ID, the memory entry's UTC timestamp and the memory file, which `pr-memory-reference` checks.
- Move `engines.node` to `>=22.12.0` (see T-021 Next): Node 18 and 20 are end-of-life, and 22.12 is what the toolchain already needs. Drop the Node 20 `runtime-compat` job and have the Node 22 floor entry build and self-test the compiled package on top of the full suite.
Status: done (2026-11-22)

### T-023 Dependency and supply-chain refresh
Owner: tooling-agent
- Bring every dependency to its latest release and `pnpm audit` to zero at every severity. A major that is a port rather than a version bump (TypeScript 7) is recorded, not forced.
- Move pnpm to its latest major, with its settings in `pnpm-workspace.yaml`, and drop the overrides nothing needs any more.
- Pin the CI supply chain: actions by commit SHA, OpenGrep by version with signature verification, least-privilege `permissions`, and a weekly dependency audit so a new advisory does not wait for a pull request.
- Pin and harden the Docker files: versioned base images instead of `latest`, production dependencies only, a non-root user, and a build context without logs, caches or credentials.
Status: done (2026-11-22)

### T-024 Release pipeline: CI publishing and security patches
Owner: tooling-agent
- Publish from CI only: `.github/workflows/publish.yml` on a pushed `vX.Y.Z` tag. One job, without credentials, refuses a tag that does not match `package.json`, is not on `main`, has no changelog section, would ship `[Unreleased]` entries or is already on npm. It also verifies registry signatures, audits the runtime dependencies, runs the quality gates, and packs and smoke-tests the tarball. A second job, in the `npm` environment, waits for one maintainer approval, then publishes that same tarball with npm trusted publishing (OIDC) and provenance. No npm token anywhere.
- Add `pnpm security:patch`, the deterministic half of an unattended security patch:
  - audit, then `pnpm audit --fix update`;
  - overrides only when every advisory left is in a transitive development dependency;
  - the gates, then the record (memory entry, plus a patch release when a range a consumer installs moved and `[Unreleased]` is empty);
  - a JSON report with no local paths, saying when a person is needed.
- Document the release procedure, the one-time maintainer setup and the command's contract in `docs/releasing.md`, and validate the workflow with the 0.6.0 release.
Status: done (2026-11-22)

### T-025 Security patch (recurring)
Owner: security-patch
- Not a one-off task: the ID every `pnpm security:patch` record uses. Each run that changes something appends its own memory entry and opens its own pull request, following `docs/releasing.md`.
Status: recurring

### T-026 Graph cache test race on an unchanged-size edit
Owner: tooling-agent
- `does not serve a graph built before a dependency-graph read picked up an edit` aged the workspace twice to `Date.now() - 60 s`, and the edit it checks keeps the file size. When both agings fall in the same millisecond, the edited file gets the old `(mtime, size)` and the cache rightly keeps the old parse: the test failed once on ubuntu, Node 24, and passed on the rerun. Age the second write to a different moment, still past the recency margin, so the test checks what it means to check every time.
Status: done (2026-11-22)

### T-027 `security:patch` contract: what an unattended caller can rely on
Owner: tooling-agent
- State in `docs/releasing.md` what a caller that runs `pnpm security:patch` on a schedule needs to know and the docs left implicit: the pull request description and the memory entry hold no local path, like the report; `--check` exits `2` when it finds an advisory; and a lightweight tag is accepted, because `verify` checks the commit the tag points to.
- Extend the no-local-path test from the report to the pull request description and the memory entry.
Status: done (2026-11-22)

### T-028 `searchText` must never answer "no match" without saying why
Owner: tooling-agent
- `searchText` is described as a "text/regex search", yet it always runs ripgrep with `--fixed-strings`. A query written as a regex (`a|b`, `\bfoo\b`, `foo\(`) therefore returns `matches: []` with no error and no hint, which a caller reads as "this code does not exist".
- Match the query literally first, then run it as a ripgrep regex when the literal search finds nothing and the query uses regex syntax. Add `options.regex` to force either mode; with `true`, an invalid regex is an error, not an empty result.
- Every result carries `mode`, plus a `notice` whenever something changes how to read the matches or their absence: regex retry, invalid regex, a `searchPath` that does not exist, paths ripgrep could not read, or the node fallback engine, which cannot run a regex.
- While there: keep ripgrep's matches when it exits 2 because some paths were unreadable, instead of discarding them for the node fallback; and accept a file as `searchPath`, as the description says.
- Make the tool description, the MCP `initialize` instructions and both READMEs say all of this.
Status: done (2026-11-28)

### T-029 A symbol that is not in the file is an answer, and the outline lists class members
Owner: tooling-agent
- The six tools that take `filePath` and `symbol` (`getSymbolContent`, `findDefinitions`, `findReferences`, `findImplementations`, `findCallers`, `findCallees`) answer `Internal error: symbol not found in source file` when the file has no such name. A caller reads that as a broken tool and falls back to text search, when the fix is a different name or a different file. Answer with a normal result instead: `found: false`, a `reason`, the closest names declared in the file (`similarInFile`) and where that name is declared in the rest of the workspace (`declaredElsewhere`).
- Accept a qualified name (`Class.method`, `namespace.fn`, `object.method`), which is what `findSymbol`'s `containerName` leads a caller to write. When a bare name fits several declarations of the file, answer for the outermost one and say in `notice` which one that is and what the others are called.
- Stop matching a name as raw text: a partial name (`findBy`) or a name that only appears in a comment used to be answered with whatever symbol sat at that position. `getSymbolContent` on a namespace returns the namespace, not the whole file, and on an interface member returns the member.
- `getFileOutline` lists the members of a class (constructor, methods, accessors, properties), the declarations of a namespace, and the methods of an interface or of an object literal, nested under their container. A file whose code lives in a class used to come back as one entry.
- `getFileOutline` leaves import bindings out by default (kind `import`, on request through `symbolKinds`) and says how many it left out. They were most of the payload and locate no code.
- The MCP input schema declares `workspaceRoot` required only when the server was started without one, so the schema and the README ("do not pass it in tool calls") agree.
- A `filePath` that does not exist is an invalid request (HTTP 400, JSON-RPC `-32602`) naming the path as given, not an internal error naming an absolute path.
- Make the tool descriptions, the MCP `initialize` instructions and both READMEs say all of this.
Status: done (2026-12-27)

## Agent execution card (for each task)

- Read: context + architecture + memory protocol.
- Execute only current task scope.
- Produce evidence (commands and results).
- Append memory entry.
- Hand off next action.
