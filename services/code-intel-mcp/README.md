# code-intel-mcp

`code-intel-mcp` is a lightweight HTTP server exposing TypeScript code-intelligence tools for AI agents and automation.

## Best fit

- Project stack: **TypeScript / JavaScript** codebases
- Runtime: **Node.js 24+**
- Package manager: **pnpm 10+**

The server is project-agnostic and can be reused in any TypeScript repository.

## Available endpoints

- `GET /health`
- `GET /tools/describe`
- `POST /mcp` (JSON-RPC 2.0)
- `POST /tools/findDefinitions`
- `POST /tools/findReferences`
- `POST /tools/findImplementations`
- `POST /tools/getFileOutline`
- `POST /tools/getSymbolContent`
- `POST /tools/dependencyGraph`
- `POST /tools/searchStruct`
- `POST /tools/searchText`
- `POST /tools/findDuplicates`

## Quick start

From repo root:

```bash
pnpm install
pnpm mcp:start
```

Server default URL: `http://127.0.0.1:4545`

Installed as a package, the native CLI entrypoint is:

```bash
pnpm exec code-dev-intel start --workspaceRoot=. --port=4545
```

## CLI commands

### `start`

Starts the HTTP server in the foreground.

- Use it for manual local runs.
- The process stays attached to the current terminal.
- Exit code `0` means the server started and kept running until it was stopped normally.
- Exit code non-zero means startup failed.

Example:

```bash
pnpm exec code-dev-intel start --workspaceRoot=. --port=4545
```

### `status`

Checks whether a server is already healthy on the requested host/port.

- Exit code `0`: healthy server detected.
- Exit code non-zero: no healthy server detected.

Example:

```bash
pnpm exec code-dev-intel status --port=4545
```

### `ensure`

Ensures a healthy server is available on the requested host/port.

- If the server is already healthy, the command returns immediately with exit code `0`.
- If the server is not healthy, the CLI starts it in the background, waits for the health endpoint, then returns `0` once ready.
- If the service does not become healthy before timeout, the command exits non-zero with a clear error message.

`ensure` is the recommended command for AI agents, CI jobs, hooks, and automation because it is idempotent and removes the need for repo-local wrapper scripts.

Cross-platform consumer example:

```bash
pnpm exec code-dev-intel ensure --workspaceRoot=. --port=4545
```

Verbose example with explicit timeout:

```bash
pnpm exec code-dev-intel ensure --workspaceRoot=. --port=4545 --timeout=15000 --verbose
```

### Migrating from local wrapper scripts

If a consumer repository previously used a repo-local script to:

1. check whether code-intel was already running,
2. start it when missing,
3. wait for `/health`,
4. fail on timeout,

replace that wrapper with the native CLI command below:

```bash
pnpm exec code-dev-intel ensure --workspaceRoot=. --port=4545
```

That is now the supported and recommended entrypoint for automation.

### Recommended usage by context

- Manual local debugging: `start`
- Health probe only: `status`
- AI agents, CI, hooks, automation: `ensure`

## Startup options

You can configure startup via CLI args or environment variables.

### Workspace root

- CLI: `--workspaceRoot=<ABSOLUTE_PROJECT_PATH>`
- ENV: `CODE_INTEL_WORKSPACE_ROOT=<ABSOLUTE_PROJECT_PATH>`

If the provided workspace path is missing/invalid at launch, the server prompts for a valid path (no hardcoded repository paths in source).

### Port

- CLI: `--port=<NUMBER>`
- ENV: `CODE_INTEL_PORT=<NUMBER>`

Example:

```bash
pnpm mcp:start -- --port=4600
```

### Ensure timeout

- CLI: `--timeout=<MILLISECONDS>`

Used by `ensure` while waiting for the health endpoint to become ready.

Example:

```bash
pnpm exec code-dev-intel ensure --workspaceRoot=. --port=4545 --timeout=15000
```

### Host and health URL

- CLI: `--host=<HOST>`
- CLI: `--health-url=<URL_OR_PATH>`

`--health-url` accepts either a full URL or a path such as `/health`.

Examples:

```bash
pnpm exec code-dev-intel ensure --workspaceRoot=. --host=127.0.0.1 --port=4545
pnpm exec code-dev-intel ensure --workspaceRoot=. --port=4545 --health-url=/health
```

### Verbose helper output

- CLI: `--verbose`

Useful with `ensure` to print retry progress while waiting for health.

### Request logging (debug mode)

- CLI: `--log-requests` (or `--logRequests`)
- ENV: `CODE_INTEL_LOG_REQUESTS=true`

Example:

```bash
pnpm mcp:start:logs -- --workspaceRoot=/absolute/path/to/project
```

When enabled, each request logs method, path, status, duration, request body, and response payload.

### Security/runtime environment variables

- `CODE_INTEL_HOST` (default: `127.0.0.1`)
- `CODE_INTEL_PORT` (default: `4545`)
- `CODE_INTEL_API_KEY` (optional; when set, clients must send `x-api-key`)
- `CODE_INTEL_MAX_BODY_BYTES` (default: `524288`)
- `CODE_INTEL_SPAWN_TIMEOUT` — per-child timeout in ms (defaults: `15000` for ripgrep, `30000` for ast-grep, `5000` for git and other helpers)
- `CODE_INTEL_SPAWN_MAX_BUFFER` (default: `4194304`)
- `CODE_INTEL_LOG_LEVEL` (default: `info`)
- `CODE_INTEL_CACHE_DIR` — where the persisted workspace graph lives (default: `%LOCALAPPDATA%\code-dev-intel\graph-cache\` on Windows, else `$XDG_CACHE_HOME`/`~/.cache` + `/code-dev-intel/graph-cache/`). Never inside the workspace. One file per workspace root, named by a digest of that path; delete the directory (or that one file) to clear it. Entries older than 30 days, and everything past the 32 most recent workspaces, are swept when a file is written.
- `CODE_INTEL_GRAPH_CACHE` — set to `off` (or `false`, `0`, `no`) to disable the persisted workspace graph entirely (nothing read, nothing written, no directory created).

If `CODE_INTEL_HOST` is non-local (`0.0.0.0`, LAN host, etc.) and no API key is configured,
tool requests are rejected with HTTP 401 for safety.

## Exit codes

- `start`: `0` on normal process shutdown, non-zero on startup failure.
- `status`: `0` when the server is healthy, `1` otherwise.
- `ensure`: `0` when the server is already healthy or becomes healthy after startup, `1` when startup or health validation fails.

## `findDuplicates` request example

```http
POST /tools/findDuplicates
Content-Type: application/json

{
	"workspaceRoot": "/absolute/path/to/project",
	"paths": ["src"],
	"minLines": 6,
	"minTokens": 40,
	"mode": "balanced",
	"maxGroups": 20,
	"outputFormat": "markdown"
}
```

## `searchText` request examples

Default scope (search from workspace root `.`):

```http
POST /tools/searchText
Content-Type: application/json

{
	"workspaceRoot": "/absolute/path/to/project",
	"query": "patchProfile",
	"options": {
		"maxResults": 200
	}
}
```

Scoped search in `src` only:

```http
POST /tools/searchText
Content-Type: application/json

{
	"workspaceRoot": "/absolute/path/to/project",
	"query": "patchProfile",
	"options": {
		"searchPath": "src",
		"maxResults": 200
	}
}
```

Regex search, which an invalid pattern turns into an error rather than an empty result:

```http
POST /tools/searchText
Content-Type: application/json

{
	"workspaceRoot": "/absolute/path/to/project",
	"query": "patchProfile|updateProfile",
	"options": {
		"regex": true
	}
}
```

## Self-test

```bash
pnpm mcp:self-test
```

## Basic usage example

Request:

```http
POST /tools/getSymbolContent
Content-Type: application/json

{
	"workspaceRoot": "/absolute/path/to/project",
	"filePath": "src/foo.ts",
	"symbol": "buildFoo"
}
```

## MCP JSON-RPC usage

This server exposes a JSON-RPC endpoint compatible with core MCP tool workflows.

### Initialize

```http
POST /mcp
Content-Type: application/json

{
	"jsonrpc": "2.0",
	"id": 1,
	"method": "initialize",
	"params": {
		"protocolVersion": "2024-11-05",
		"capabilities": {},
		"clientInfo": { "name": "client", "version": "1.0.0" }
	}
}
```

### List tools (`tools/list`)

```http
POST /mcp
Content-Type: application/json

{
	"jsonrpc": "2.0",
	"id": 2,
	"method": "tools/list"
}
```

### Call a tool (`tools/call`)

```http
POST /mcp
Content-Type: application/json

{
	"jsonrpc": "2.0",
	"id": 3,
	"method": "tools/call",
	"params": {
		"name": "searchText",
		"arguments": {
			"workspaceRoot": "/absolute/path/to/project",
			"query": "patchProfile",
			"options": {
				"searchPath": "src"
			}
		}
	}
}
```

## Integration guidance for any TypeScript project

1. Start server with your project root as `workspaceRoot` (CLI arg or env).
2. Keep tool requests file-relative to that root (`src/...`).
3. Ensure your target project has a valid `tsconfig.json` for best symbol resolution.
4. Use `getFileOutline` + `getSymbolContent` before broad text searches to reduce context noise.
5. Enable `--log-requests` temporarily when wiring a new agent/client.

## Notes

- `searchText` uses `ripgrep` when available and falls back to a Node implementation, which matches literal text only.
- `searchText` supports `options.searchPath` (a directory or a file, default: `.`) and `options.regex`. Omitted, the query is matched literally first and run as a ripgrep regex when that finds nothing and it uses regex syntax; `true` forces regex, `false` forces literal. The result's `mode` says which was used, and `notice` explains anything that changes how to read the matches or their absence.
- `dependencyGraph` supports `options.maxDepth` (default 5), `options.includeExternal` (default false) and `options.includeAssets` (default true).
- `dependencyGraph` and `impactedFiles` share one extractor and one resolver. Every static import form is followed (`import` / `import type`, `export … from`, `export * as ns from`, `import x = require()`, `import()` / `require()` with a string literal anywhere in the file, `import()` in a **type** position such as `type X = import('./m').Y` or `typeof import('./m')`, and JSDoc `@type {import('./m')}` in JavaScript files), and resolution is TypeScript's own from the **nearest** `tsconfig`/`jsconfig`: `paths` / `baseUrl` aliases (`@/domain/Port` is an internal edge), package `main` / `exports`, directory and index imports, declaration files, the `.mts` / `.cts` / `.mjs` / `.cjs` family, and workspace packages symlinked into `node_modules`. On a case-insensitive filesystem a mis-cased import resolves to the file's real on-disk name, so its importer still joins the graph.
- Neither tool drops what it cannot resolve: `dependencyGraph` returns `unresolved` (up to 20 `{ from, specifier, reason }` entries) plus `unresolvedCount`, `impactedFiles` returns `unresolvedCount` plus `unresolvedSample` (up to 10), counted across the whole workspace rather than only inside the impact set. Reasons are `not-found` (nothing on disk answers a specifier that names a file — relative, absolute, alias-shaped, or `baseUrl`-shaped such as `billing/invoice` when `billing/` exists under `baseUrl`), `unsupported-file-type` (the file is there but this graph does not read that kind: `.vue`, `.svelte`, `.wasm`), `outside-workspace` (targets outside `workspaceRoot` are never followed) and `dynamic-specifier`. Packages and `node:` builtins are external, never unresolved.
- `impactedFiles` takes `options.changedSymbolsByFile` (`{ "src/a.ts": ["ChangedExport"] }`) to keep only the importers that use one of those exports. A re-export carries the change onwards under the name it republishes, so a barrel stays transparent; any other importer is treated as fully changed from there on; a file in `changedFiles` with no entry counts as changed in full; and assets and modules with no readable exports (CommonJS `module.exports`) are never filtered out.
- Both tools take `options.includeAssets` (default true): imports of `.css .scss .sass .less .json .svg .png .jpg .jpeg .gif .webp .avif .woff .woff2 .graphql .gql .md .txt .yaml .yml` become graph nodes. They are resolved by exact filename only — no extension guessing, no directory index, though path aliases are substituted, a `?query` suffix is ignored, and `.json` (the one extension every JavaScript resolver appends) is tried for an extensionless specifier — and never parsed, so an asset is always a leaf and never a source of edges. Pass a changed asset to `impactedFiles` and you get the code that imports it. With `includeAssets: false` asset imports leave the graph *and* the unresolved report.
- The workspace graph `impactedFiles` builds is cached per workspace root — in memory for the life of the process, and on disk between processes — and `dependencyGraph` shares its per-file parse cache. Each call re-walks the tree and re-parses only files whose `(mtime, size)` moved, plus any file written within 2 s of being cached (filesystem timestamps are too coarse to trust that recently). Bounded at 50,000 tracked files across 16 workspace roots, least-recently-used evicted first.
- Every resolution records what its answer depended on — the file it landed on, the paths TypeScript probed and did not find, the manifests it read, the directories whose existence decided it — so a file appearing, vanishing or being renamed re-resolves only the files whose resolver actually looked at it, not the whole workspace. A content change to a `tsconfig.json` / `jsconfig.json` / `package.json` still redoes every resolution, because `paths` moves every aliased edge at once.
- After a call that changed something, the graph is written to the OS user cache directory (`%LOCALAPPDATA%\code-dev-intel\graph-cache\`, else `$XDG_CACHE_HOME` or `~/.cache/code-dev-intel/graph-cache/`), one file per workspace named by a digest of its root path — never inside the workspace, so a repository cannot ship a cache that plants edges. The next process seeds itself from it and then runs the same walk diff, so a stale or corrupt file costs a cold build and never a wrong graph. `CODE_INTEL_CACHE_DIR` moves it; `CODE_INTEL_GRAPH_CACHE=off` switches it off.
- Nothing the walk cannot watch is ever trusted from one call to the next: an answer that landed in, or probed inside, a directory the walk does not enter (`node_modules`, `dist`, `coverage`, `.next`, any dot-directory, any nested checkout) or a symlink, and any edge naming a file the walk does not report, is resolved again on every call. A package built into its own `dist/` after the graph was taken therefore shows up, rather than waiting for a server restart.
- `getFileOutline` nests the members of a class, the declarations of a namespace and the methods of an interface or object literal under `members`, and supports `options.symbolKinds` filtering, members included. Import bindings (kind `import`) are left out unless `symbolKinds` names them; `omittedImports` counts them.
- The tools that take `filePath` and `symbol` accept a qualified name (`InvoiceRepository.findByCustomer`). When the file has no such symbol they answer HTTP 200 with `ok: true` and `data.found: false`, plus `similarInFile` and `declaredElsewhere`, instead of an error; when a bare name fits several declarations, `data.notice` says which one was answered. A `filePath` that does not exist is HTTP 400 `file not found: <path as given>`. Details in the root README, "Naming a symbol in a file".
- MCP `tools/list` declares `workspaceRoot` required only when the server was started without a workspace root.
- `/health` stays lightweight (liveness + tool list + discovery links).
- `/tools/describe` is machine-readable discovery and maps to MCP `tools/list` semantics.
- `/mcp` supports JSON-RPC methods: `initialize`, `notifications/initialized`, `tools/list`, `tools/call`.

