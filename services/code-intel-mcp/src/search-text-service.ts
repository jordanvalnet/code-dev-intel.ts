import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import type { TextMatch, TextSearchResult } from './contracts.ts';
import { assertWithinWorkspace } from './safe-path.ts';
import { isCommandUnavailableError, isSpawnTimeoutError, safeSpawnSync } from './safe-spawn.ts';
import { collectWorkspaceFiles } from './file-collection.ts';
import { logger } from './logger.ts';

const DEFAULT_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs', '.json']);
const DEFAULT_MAX_RESULTS = 200;
// The first ripgrep launch from a fresh server process costs ~5 s on Windows (binary cold
// start / AV scan) even though later searches take ~0.2 s; 5 s tripped that systematically.
const DEFAULT_RIPGREP_TIMEOUT_MS = 15_000;
const ALLOWED_RIPGREP_BINARIES = ['rg', 'rg.exe', 'rg.cmd'];

type RipgrepRunner = (
  command: string,
  args: string[],
  options: { cwd: string; encoding: BufferEncoding; timeout: number; maxBuffer: number }
) => { status: number | null; stdout: string; stderr: string; error?: unknown };

const defaultRipgrepRunner: RipgrepRunner = (command, args, options) =>
  safeSpawnSync(command, args, {
    cwd: options.cwd,
    encoding: options.encoding,
    timeoutMs: options.timeout,
    maxBufferBytes: options.maxBuffer,
    allowedCommands: ALLOWED_RIPGREP_BINARIES
  });

let ripgrepRunner: RipgrepRunner = defaultRipgrepRunner;

let cachedResolvedRipgrepPath: string | undefined;
let resolvedRipgrepPathChecked = false;

function resolveBundledRipgrepPath(): string | undefined {
  if (resolvedRipgrepPathChecked) {
    return cachedResolvedRipgrepPath;
  }
  resolvedRipgrepPathChecked = true;

  const overridePath = process.env.CODE_INTEL_RIPGREP_PATH?.trim();
  if (overridePath && existsSync(overridePath)) {
    cachedResolvedRipgrepPath = overridePath;
    return cachedResolvedRipgrepPath;
  }

  const arch = process.env.npm_config_arch || process.arch;
  const binaryName = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const platformPkg = `@vscode/ripgrep-${process.platform}-${arch}`;
  const requireFromHere = createRequire(import.meta.url);

  // 1) Hoisted layouts (npm/yarn): the platform package is visible from this file.
  const direct = tryResolveExistingFile(requireFromHere, `${platformPkg}/bin/${binaryName}`);
  if (direct) {
    cachedResolvedRipgrepPath = direct;
    return cachedResolvedRipgrepPath;
  }

  // 2) Isolated layouts (pnpm): the platform package is an optionalDependency of
  //    @vscode/ripgrep, so it is only resolvable from inside that package — exactly
  //    what @vscode/ripgrep's own `rgPath` does. Resolving from our file fails there
  //    and used to silently degrade searchText to the Node fallback engine.
  try {
    const ripgrepEntry = requireFromHere.resolve('@vscode/ripgrep');
    const fromRipgrep = tryResolveExistingFile(createRequire(ripgrepEntry), `${platformPkg}/bin/${binaryName}`);
    if (fromRipgrep) {
      cachedResolvedRipgrepPath = fromRipgrep;
      return cachedResolvedRipgrepPath;
    }

    // 3) Legacy: a binary downloaded next to the package by its postinstall.
    const legacyBinary = resolve(dirname(ripgrepEntry), '..', 'bin', binaryName);
    if (existsSync(legacyBinary)) {
      cachedResolvedRipgrepPath = legacyBinary;
      return cachedResolvedRipgrepPath;
    }

    logger.warn('failed to resolve bundled @vscode/ripgrep binary', { platformPkg, ripgrepEntry });
  } catch (error) {
    logger.warn('failed to resolve bundled @vscode/ripgrep binary', {
      message: error instanceof Error ? error.message : String(error)
    });
  }

  return undefined;
}

function tryResolveExistingFile(requireFn: NodeJS.Require, specifier: string): string | undefined {
  try {
    const resolved = requireFn.resolve(specifier);
    return existsSync(resolved) ? resolved : undefined;
  } catch {
    return undefined;
  }
}

export function resetBundledRipgrepPathCacheForTests(): void {
  cachedResolvedRipgrepPath = undefined;
  resolvedRipgrepPathChecked = false;
}

export function setRipgrepRunnerForTests(runner: RipgrepRunner): void {
  ripgrepRunner = runner;
}

export function resetRipgrepRunnerForTests(): void {
  ripgrepRunner = defaultRipgrepRunner;
}

const RIPGREP_LINE_REGEX = /^((?:[A-Za-z]:)?[^:]+):(\d+):(\d+):(.*)$/;

function parseRipgrepLine(workspaceRoot: string, line: string): TextMatch | undefined {
  const match = RIPGREP_LINE_REGEX.exec(line);
  if (!match) {
    return undefined;
  }

  const [, filePath, lineRaw, columnRaw, snippet] = match;
  if (!filePath || !lineRaw || !columnRaw) {
    return undefined;
  }

  const lineNumber = Number(lineRaw);
  const columnNumber = Number(columnRaw);
  if (!Number.isFinite(lineNumber) || !Number.isFinite(columnNumber)) {
    return undefined;
  }

  return {
    filePath: relative(workspaceRoot, resolve(workspaceRoot, filePath)).replaceAll('\\', '/'),
    line: lineNumber,
    column: columnNumber,
    snippet: (snippet ?? '').trim()
  };
}

interface SearchScope {
  includePaths: string[];
  /** Set when the requested searchPath could not be used and the whole workspace was searched instead. */
  notice?: string;
}

function collectFiles(rootPath: string, includePaths: string[]): string[] {
  const canonicalRoot = assertWithinWorkspace(rootPath, '.');
  const gitignorePatterns = loadGitignoreExcludePatterns(canonicalRoot);

  return collectWorkspaceFiles({
    workspaceRoot: canonicalRoot,
    includePaths,
    excludePatterns: [
      '**/.git/**',
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '**/.next/**',
      ...gitignorePatterns
    ],
    allowedExtensions: DEFAULT_EXTENSIONS
  });
}

function resolveSearchScope(workspaceRoot: string, searchPath?: string): SearchScope {
  const normalizedSearchPath = searchPath?.trim();
  if (!normalizedSearchPath || normalizedSearchPath === '.') {
    return { includePaths: ['.'] };
  }

  try {
    const resolvedSearchPath = assertWithinWorkspace(workspaceRoot, normalizedSearchPath);
    const stats = statSync(resolvedSearchPath);
    if (stats.isDirectory() || stats.isFile()) {
      return { includePaths: [normalizedSearchPath] };
    }
  } catch {
    // Not found, or outside the workspace: reported below instead of failing the search.
  }

  return {
    includePaths: ['.'],
    notice: `searchPath "${normalizedSearchPath}" is not a file or directory inside the workspace, so the whole workspace was searched.`
  };
}

function loadGitignoreExcludePatterns(workspaceRoot: string): string[] {
  const gitignorePath = resolve(workspaceRoot, '.gitignore');
  if (!existsSync(gitignorePath)) {
    return [];
  }

  const content = readFileSync(gitignorePath, 'utf8');
  const lines = content.split(/\r?\n/);
  const patterns: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) {
      continue;
    }

    const withoutLeadingSlash = trimmed.startsWith('/') ? trimmed.slice(1) : trimmed;
    const normalized = withoutLeadingSlash.replaceAll('\\', '/');

    if (!normalized) {
      continue;
    }

    if (normalized.endsWith('/')) {
      patterns.push(`${normalized}**`);
    } else {
      patterns.push(normalized, `${normalized}/**`);
    }
  }

  return patterns;
}

function parseSpawnTimeoutFromEnv(): number {
  const raw = process.env.CODE_INTEL_SPAWN_TIMEOUT?.trim();
  if (!raw) {
    return DEFAULT_RIPGREP_TIMEOUT_MS;
  }

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_RIPGREP_TIMEOUT_MS;
  }

  return parsed;
}

function parseSpawnMaxBufferFromEnv(): number {
  const raw = process.env.CODE_INTEL_SPAWN_MAX_BUFFER?.trim();
  if (!raw) {
    return 4 * 1024 * 1024;
  }

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 4 * 1024 * 1024;
  }

  return parsed;
}

// Characters that only mean something in a regular expression. A query that contains one
// of them and matches nothing literally was most likely written as a regex: 'a|b',
// '\bfoo\b', 'foo\(', 'get.*Id'. A lone '.' does not count: it is far more common in
// literal text ('foo.bar') than as a deliberate wildcard.
const REGEX_SYNTAX = /[\\|^$*+?()[\]{}]/;

export function looksLikeRegex(query: string): boolean {
  return REGEX_SYNTAX.test(query);
}

/** The query cannot be run as asked (an invalid regex): a caller error, not an engine failure. */
export class TextSearchQueryError extends Error {
  override name = 'TextSearchQueryError';
}

export interface TextSearchOptions {
  /**
   * `true`: run the query as a ripgrep regex only. `false`: match it as a literal string only.
   * Omitted: literal first, then as a regex when the literal search finds nothing and the
   * query uses regex syntax, and the result says so.
   */
  regex?: boolean;
}

type SearchMode = TextSearchResult['mode'];

function joinNotices(...notices: Array<string | undefined>): string | undefined {
  const present = notices.filter((notice): notice is string => Boolean(notice));
  return present.length > 0 ? present.join(' ') : undefined;
}

function buildResult(
  query: string,
  engine: TextSearchResult['engine'],
  mode: SearchMode,
  matches: TextMatch[],
  extras: { engineFallbackReason?: string; notice?: string } = {}
): TextSearchResult {
  return {
    query,
    engine,
    mode,
    matches,
    ...(extras.engineFallbackReason ? { engineFallbackReason: extras.engineFallbackReason } : {}),
    ...(extras.notice ? { notice: extras.notice } : {})
  };
}

function searchWithNodeFallback(
  workspaceRoot: string,
  query: string,
  maxResults: number,
  scope: SearchScope,
  requestedRegex: boolean | undefined,
  fallbackReason: string
): TextSearchResult {
  if (requestedRegex === true) {
    // JavaScript regexes can backtrack exponentially and their syntax is not ripgrep's,
    // so the fallback engine never runs one; it says so instead of returning a bare [].
    return buildResult(query, 'node-fallback', 'regex', [], {
      engineFallbackReason: fallbackReason,
      notice: joinNotices(
        scope.notice,
        'Nothing was searched: a regex search needs ripgrep, which could not run (see engineFallbackReason). Search for a literal string instead, or fix ripgrep.'
      )
    });
  }

  const files = collectFiles(workspaceRoot, scope.includePaths);
  const matches: TextMatch[] = [];

  for (const filePath of files) {
    if (matches.length >= maxResults) {
      break;
    }

    const content = readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/);

    for (let index = 0; index < lines.length && matches.length < maxResults; index += 1) {
      const lineContent = lines[index] ?? '';
      const columnIndex = lineContent.indexOf(query);
      if (columnIndex < 0) {
        continue;
      }

      matches.push({
        filePath: relative(workspaceRoot, filePath).replaceAll('\\', '/'),
        line: index + 1,
        column: columnIndex + 1,
        snippet: lineContent.trim()
      });
    }
  }

  const regexNotice =
    matches.length === 0 && looksLikeRegex(query) && requestedRegex !== false
      ? 'No literal match. The query uses regex syntax, but the fallback engine matches literal text only, so it was not run as a regex (see engineFallbackReason).'
      : undefined;

  return buildResult(query, 'node-fallback', 'literal', matches, {
    engineFallbackReason: fallbackReason,
    notice: joinNotices(scope.notice, regexNotice)
  });
}

function describeRipgrepFailure(result: { status: number | null; stderr: string; error?: unknown }): string {
  if (result.error instanceof Error) {
    return result.error.message;
  }
  if (typeof result.error === 'string' && result.error.length > 0) {
    return result.error;
  }
  if (typeof result.status === 'number' && result.status > 1) {
    const stderr = result.stderr.trim();
    return stderr.length > 0 ? `ripgrep exited with status ${result.status}: ${stderr}` : `ripgrep exited with status ${result.status}`;
  }
  if (result.status === null) {
    const stderr = result.stderr.trim();
    return stderr.length > 0 ? `ripgrep failed without exit status: ${stderr}` : 'ripgrep failed without exit status';
  }
  return 'ripgrep unavailable';
}

type RipgrepOutcome =
  | { kind: 'matches'; matches: TextMatch[]; partialFailure?: string }
  | { kind: 'no-match' }
  | { kind: 'invalid-regex'; message: string }
  | { kind: 'unavailable'; reason: string };

// ripgrep reports a pattern it cannot compile as "regex parse error:", followed by the
// pattern (wrapped in its own group) and a caret, then "error: <what is wrong>".
function describeRegexParseError(stderr: string): string | undefined {
  if (!stderr.includes('regex parse error')) {
    return undefined;
  }

  const errorLine = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith('error:'));
  return errorLine ? errorLine.slice('error:'.length).trim() : stderr.trim();
}

function parseRipgrepOutput(workspaceRoot: string, stdout: string, maxResults: number): TextMatch[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => parseRipgrepLine(workspaceRoot, line))
    .filter((value): value is TextMatch => Boolean(value))
    .slice(0, maxResults);
}

function runRipgrep(
  workspaceRoot: string,
  query: string,
  scope: SearchScope,
  mode: SearchMode,
  maxResults: number
): RipgrepOutcome {
  const gitignorePath = resolve(workspaceRoot, '.gitignore');
  const hasGitignore = existsSync(gitignorePath) && statSync(gitignorePath).isFile();
  const args = [
    // ripgrep leaves the file name out when it searches a single file (a file searchPath),
    // and parseRipgrepLine needs it: every line would be dropped and the search look empty.
    '--with-filename',
    '--line-number',
    '--column',
    '--no-heading',
    '--color',
    'never',
    ...(mode === 'literal' ? ['--fixed-strings'] : []),
    '--glob',
    '!**/.git/**',
    '--glob',
    '!**/node_modules/**',
    '--glob',
    '!**/dist/**',
    '--glob',
    '!**/coverage/**',
    '--glob',
    '!**/.next/**'
  ];

  if (hasGitignore) {
    args.push('--ignore-file', gitignorePath);
  }

  // '-e' makes the caller-controlled query a pattern operand even when it starts with
  // '-' (otherwise ripgrep would parse e.g. '--pre=./evil.sh' as a flag and execute it),
  // and '--' terminates option parsing before the search paths. ripgrep's regex engine
  // runs in linear time, so a caller's regex cannot stall the server.
  args.push('-e', query, '--', ...scope.includePaths.map((includePath) => resolve(workspaceRoot, includePath)));

  const result = ripgrepRunner(resolveBundledRipgrepPath() ?? 'rg', args, {
    cwd: workspaceRoot,
    encoding: 'utf8',
    timeout: parseSpawnTimeoutFromEnv(),
    maxBuffer: parseSpawnMaxBufferFromEnv()
  });

  if (result.status === 0) {
    return { kind: 'matches', matches: parseRipgrepOutput(workspaceRoot, result.stdout, maxResults) };
  }

  if (result.status === 1) {
    return { kind: 'no-match' };
  }

  if (result.status === 2) {
    const regexError = mode === 'regex' ? describeRegexParseError(result.stderr) : undefined;
    if (regexError) {
      return { kind: 'invalid-regex', message: regexError };
    }

    // Status 2 also means "some paths could not be read" while the rest was searched:
    // keep what was found rather than discarding it for the slower fallback engine.
    const matches = parseRipgrepOutput(workspaceRoot, result.stdout, maxResults);
    if (matches.length > 0) {
      const firstError = result.stderr.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim();
      return {
        kind: 'matches',
        matches,
        partialFailure: `ripgrep could not read every path, so some matches may be missing${firstError ? `: ${firstError}` : '.'}`
      };
    }
  }

  if (result.error && isSpawnTimeoutError(result.error)) {
    // A cold-cache first search on a large repository can exceed the spawn timeout;
    // degrade to the node engine (with the reason) instead of failing the request,
    // the same way searchStruct reports an ast-grep timeout.
    return {
      kind: 'unavailable',
      reason: `ripgrep timed out after ${parseSpawnTimeoutFromEnv()}ms. Increase CODE_INTEL_SPAWN_TIMEOUT (milliseconds) for large workspaces.`
    };
  }

  if (result.error && !isCommandUnavailableError(result.error)) {
    throw new Error('ripgrep execution failed');
  }

  return { kind: 'unavailable', reason: describeRipgrepFailure(result) };
}

const AUTO_REGEX_NOTICE =
  'No literal match, so the query was run as a ripgrep regex: these are regex matches. Set options.regex to false to search for the literal text only.';

export function searchTextWithRipgrep(
  workspaceRoot: string,
  query: string,
  maxResults = DEFAULT_MAX_RESULTS,
  searchPath?: string,
  options: TextSearchOptions = {}
): TextSearchResult {
  const safeWorkspaceRoot = assertWithinWorkspace(workspaceRoot, '.');
  const scope = resolveSearchScope(safeWorkspaceRoot, searchPath);
  const firstMode: SearchMode = options.regex === true ? 'regex' : 'literal';
  const first = runRipgrep(safeWorkspaceRoot, query, scope, firstMode, maxResults);

  if (first.kind === 'unavailable') {
    return searchWithNodeFallback(safeWorkspaceRoot, query, maxResults, scope, options.regex, first.reason);
  }

  if (first.kind === 'invalid-regex') {
    throw new TextSearchQueryError(`query is not a valid ripgrep regex: ${first.message}`);
  }

  if (first.kind === 'matches') {
    return buildResult(query, 'ripgrep', firstMode, first.matches, {
      notice: joinNotices(scope.notice, first.partialFailure)
    });
  }

  if (firstMode === 'regex' || !looksLikeRegex(query)) {
    return buildResult(query, 'ripgrep', firstMode, [], { notice: scope.notice });
  }

  if (options.regex === false) {
    return buildResult(query, 'ripgrep', 'literal', [], {
      notice: joinNotices(
        scope.notice,
        'No literal match. The query uses regex syntax: set options.regex to true (or omit it) to run it as a regular expression.'
      )
    });
  }

  const retry = runRipgrep(safeWorkspaceRoot, query, scope, 'regex', maxResults);

  if (retry.kind === 'matches') {
    return buildResult(query, 'ripgrep', 'regex', retry.matches, {
      notice: joinNotices(scope.notice, AUTO_REGEX_NOTICE, retry.partialFailure)
    });
  }

  if (retry.kind === 'no-match') {
    return buildResult(query, 'ripgrep', 'regex', [], {
      notice: joinNotices(scope.notice, 'No match, neither as literal text nor as a ripgrep regex.')
    });
  }

  if (retry.kind === 'invalid-regex') {
    return buildResult(query, 'ripgrep', 'literal', [], {
      notice: joinNotices(scope.notice, `No literal match, and the query is not a valid ripgrep regex either: ${retry.message}.`)
    });
  }

  return buildResult(query, 'ripgrep', 'literal', [], {
    engineFallbackReason: retry.reason,
    notice: joinNotices(scope.notice, 'No literal match, and the regex retry could not run (see engineFallbackReason).')
  });
}
