import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import type { TextMatch, TextSearchResult } from './contracts.ts';
import { assertWithinWorkspace } from './safe-path.ts';
import { isCommandUnavailableError, isSpawnTimeoutError, safeSpawnSync } from './safe-spawn.ts';
import { collectWorkspaceFiles } from './file-collection.ts';
import { logger } from './logger.ts';
import picomatch from 'picomatch';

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

// With --null, ripgrep prints `path\0line:column:text`, so neither a Windows drive letter
// nor a ':' inside a file name (legal on Linux and macOS) can be read as the line number.
// The ':'-separated form is kept for a CODE_INTEL_RIPGREP_PATH binary that prints it.
const RIPGREP_LINE_REGEX = /^((?:[A-Za-z]:)?[^:]+):(\d+):(\d+):(.*)$/;
const RIPGREP_AFTER_NULL_REGEX = /^(\d+):(\d+):(.*)$/;

function parseRipgrepLine(workspaceRoot: string, line: string): TextMatch | undefined {
  let filePath: string | undefined;
  let lineRaw: string | undefined;
  let columnRaw: string | undefined;
  let snippet: string | undefined;

  const nullIndex = line.indexOf('\0');
  if (nullIndex > 0) {
    const rest = RIPGREP_AFTER_NULL_REGEX.exec(line.slice(nullIndex + 1));
    if (!rest) {
      return undefined;
    }
    filePath = line.slice(0, nullIndex);
    [, lineRaw, columnRaw, snippet] = rest;
  } else {
    const match = RIPGREP_LINE_REGEX.exec(line);
    if (!match) {
      return undefined;
    }
    [, filePath, lineRaw, columnRaw, snippet] = match;
  }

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

const DEFAULT_EXCLUDE_GLOBS = ['**/.git/**', '**/node_modules/**', '**/dist/**', '**/coverage/**', '**/.next/**'];
const EXCLUDED_DESCRIPTION = '.gitignore, or the default excludes .git, node_modules, dist, coverage and .next';

interface SearchScope {
  kind: 'workspace' | 'directory' | 'file';
  includePaths: string[];
  /** Canonical absolute path of the directory or file searched. */
  absolutePath?: string;
  /** Workspace-relative, '/'-separated path of the directory or file searched. */
  relativePath?: string;
  /** Set when the requested searchPath could not be used and the whole workspace was searched instead. */
  notice?: string;
  /** Added to a result without matches: the directory searched lies under a path the search ignores. */
  noMatchHint?: string;
}

function nodeExcludePatterns(workspaceRoot: string): string[] {
  return [...DEFAULT_EXCLUDE_GLOBS, ...loadGitignoreExcludePatterns(workspaceRoot)];
}

function isExcludedByNodeRules(workspaceRoot: string, relativePath: string): boolean {
  return picomatch(nodeExcludePatterns(workspaceRoot))(relativePath);
}

function collectFiles(rootPath: string, includePaths: string[]): string[] {
  const canonicalRoot = assertWithinWorkspace(rootPath, '.');

  return collectWorkspaceFiles({
    workspaceRoot: canonicalRoot,
    includePaths,
    excludePatterns: nodeExcludePatterns(canonicalRoot),
    allowedExtensions: DEFAULT_EXTENSIONS
  });
}

function resolveSearchScope(workspaceRoot: string, searchPath?: string): SearchScope {
  const normalizedSearchPath = searchPath?.trim();
  if (!normalizedSearchPath || normalizedSearchPath === '.') {
    return { kind: 'workspace', includePaths: ['.'] };
  }

  try {
    const absolutePath = assertWithinWorkspace(workspaceRoot, normalizedSearchPath);
    const stats = statSync(absolutePath);
    const relativePath = relative(workspaceRoot, absolutePath).replaceAll('\\', '/');

    if (stats.isFile()) {
      return { kind: 'file', includePaths: [normalizedSearchPath], absolutePath, relativePath };
    }

    if (stats.isDirectory()) {
      const ignored = relativePath.length > 0 && isExcludedByNodeRules(workspaceRoot, `${relativePath}/_`);
      return {
        kind: 'directory',
        includePaths: [normalizedSearchPath],
        absolutePath,
        relativePath,
        ...(ignored
          ? {
              noMatchHint: `searchPath "${normalizedSearchPath}" lies under a path the search ignores (${EXCLUDED_DESCRIPTION}), which can be why nothing matched.`
            }
          : {})
      };
    }
  } catch {
    // Not found, or outside the workspace: reported below instead of failing the search.
  }

  return {
    kind: 'workspace',
    includePaths: ['.'],
    notice: `searchPath "${normalizedSearchPath}" is not a file or directory inside the workspace, so the whole workspace was searched.`
  };
}

function excludedFileNotice(scope: SearchScope): string {
  return `searchPath "${scope.relativePath}" is a file the search ignores (${EXCLUDED_DESCRIPTION}), so nothing was searched.`;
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

// Read as a regex, literal text such as `isReady || isLoaded` (an empty alternative) or
// `a*` matches the empty string, hence every line of every file. The automatic retry
// must not turn a literal miss into that. Testing the pattern against '' with a
// JavaScript RegExp is safe (no input to backtrack over) and agrees with ripgrep on
// everything both can compile; for Rust-only syntax, empty alternatives and groups are
// checked by hand.
function regexMatchesEmptyString(query: string): boolean {
  for (const flags of ['u', '']) {
    try {
      return new RegExp(query, flags).test('');
    } catch {
      // Not JavaScript syntax with these flags.
    }
  }

  return /^\||\|\||\|$|\(\)|\(\||\|\)/.test(query);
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

  if (scope.kind === 'file' && scope.relativePath && isExcludedByNodeRules(workspaceRoot, scope.relativePath)) {
    return buildResult(query, 'node-fallback', 'literal', [], {
      engineFallbackReason: fallbackReason,
      notice: excludedFileNotice(scope)
    });
  }

  const files = collectFiles(workspaceRoot, scope.includePaths);
  const matches: TextMatch[] = [];
  const unreadable: string[] = [];

  for (const filePath of files) {
    if (matches.length >= maxResults) {
      break;
    }

    let content: string;
    try {
      content = readFileSync(filePath, 'utf8');
    } catch {
      unreadable.push(relative(workspaceRoot, filePath).replaceAll('\\', '/'));
      continue;
    }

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

  const unreadableNotice =
    unreadable.length > 0
      ? `${unreadable.length} file(s) could not be read, so some matches may be missing (first: ${unreadable[0]}).`
      : undefined;
  const regexNotice =
    matches.length === 0 && looksLikeRegex(query) && requestedRegex !== false
      ? 'No literal match. The query uses regex syntax, but the fallback engine matches literal text only, so it was not run as a regex (see engineFallbackReason).'
      : undefined;

  return buildResult(query, 'node-fallback', 'literal', matches, {
    engineFallbackReason: fallbackReason,
    notice: joinNotices(scope.notice, unreadableNotice, regexNotice, matches.length === 0 ? scope.noMatchHint : undefined)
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
  | { kind: 'no-match'; partialFailure?: string }
  | { kind: 'invalid-regex'; message: string }
  | { kind: 'unavailable'; reason: string };

/** One spawn timeout for the whole search, however many ripgrep runs it takes. */
interface SearchBudget {
  totalMs: number;
  deadline: number;
}

function timeoutReason(budget: SearchBudget): string {
  return `ripgrep timed out after ${budget.totalMs}ms. Increase CODE_INTEL_SPAWN_TIMEOUT (milliseconds) for large workspaces.`;
}

function nonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

// "rg: <path>: <reason> (os error N)": a path ripgrep could not read, the rest of the
// search being done. The reason is localised by the operating system; the suffix is not.
function isPathErrorLine(line: string): boolean {
  return /\(os error \d+\)$/.test(line);
}

// ripgrep reports a pattern it cannot compile either as "regex parse error:" followed by
// the pattern, a caret and "error: <what is wrong>", or as a single line such as
// 'the literal "\n" is not allowed in a regex' or "compiled regex exceeds size limit".
function describeRegexError(stderr: string): string {
  const lines = nonEmptyLines(stderr);
  if (stderr.includes('regex parse error')) {
    const errorLine = lines.find((line) => line.startsWith('error:'));
    if (errorLine) {
      return errorLine.slice('error:'.length).trim();
    }
  }

  return (lines[0] ?? 'ripgrep rejected the pattern').replace(/^rg:\s*/, '');
}

function parseRipgrepOutput(
  workspaceRoot: string,
  stdout: string,
  maxResults: number
): { matches: TextMatch[]; unparsedNotice?: string } {
  const matches: TextMatch[] = [];
  const unparsed: string[] = [];

  for (const line of nonEmptyLines(stdout)) {
    const match = parseRipgrepLine(workspaceRoot, line);
    if (match) {
      matches.push(match);
    } else {
      unparsed.push(line);
    }
  }

  // A file ripgrep treats as binary (a NUL byte) prints "<path>: binary file matches (...)"
  // instead of match lines: say so rather than return a bare [].
  const unparsedNotice =
    unparsed.length > 0
      ? `ripgrep reported ${unparsed.length} line(s) that are not match lines, such as: ${unparsed[0]?.replaceAll('\0', '')}`
      : undefined;

  return { matches: matches.slice(0, maxResults), ...(unparsedNotice ? { unparsedNotice } : {}) };
}

function isBufferOverflowError(error: unknown): boolean {
  return error instanceof Error && ((error as NodeJS.ErrnoException).code === 'ENOBUFS' || error.message.includes('ENOBUFS'));
}

function ripgrepFilterArgs(workspaceRoot: string): string[] {
  const args = DEFAULT_EXCLUDE_GLOBS.flatMap((glob) => ['--glob', `!${glob}`]);
  const gitignorePath = resolve(workspaceRoot, '.gitignore');
  if (existsSync(gitignorePath) && statSync(gitignorePath).isFile()) {
    args.push('--ignore-file', gitignorePath);
  }
  return args;
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const resolved = resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

// ripgrep searches a file named on its command line even when .gitignore or a --glob
// exclude would skip it during a walk: `searchPath: ".env"` would read the .env file.
// Listing the file's own directory, one level deep and with the same filters, tells
// whether a walk would reach it.
function isFileIgnoredByRipgrep(workspaceRoot: string, scope: SearchScope, budget: SearchBudget): boolean | undefined {
  if (!scope.absolutePath) {
    return undefined;
  }

  const remaining = budget.deadline - Date.now();
  if (remaining <= 0) {
    return undefined;
  }

  const result = ripgrepRunner(
    resolveBundledRipgrepPath() ?? 'rg',
    ['--files', '--max-depth', '1', ...ripgrepFilterArgs(workspaceRoot), '--', dirname(scope.absolutePath)],
    { cwd: workspaceRoot, encoding: 'utf8', timeout: remaining, maxBuffer: parseSpawnMaxBufferFromEnv() }
  );

  if (result.status !== 0 && result.status !== 1) {
    return undefined;
  }

  const wanted = scope.absolutePath;
  return !nonEmptyLines(result.stdout).some((line) => samePath(resolve(workspaceRoot, line), wanted));
}

function runRipgrep(
  workspaceRoot: string,
  query: string,
  scope: SearchScope,
  mode: SearchMode,
  maxResults: number,
  budget: SearchBudget
): RipgrepOutcome {
  const remaining = budget.deadline - Date.now();
  if (remaining <= 0) {
    return { kind: 'unavailable', reason: timeoutReason(budget) };
  }

  const args = [
    // ripgrep leaves the file name out when it searches a single file (a file searchPath),
    // and parseRipgrepLine needs it: every line would be dropped and the search look empty.
    '--with-filename',
    '--null',
    '--line-number',
    '--column',
    '--no-heading',
    '--color',
    'never',
    ...(mode === 'literal' ? ['--fixed-strings'] : []),
    ...ripgrepFilterArgs(workspaceRoot)
  ];

  // '-e' makes the caller-controlled query a pattern operand even when it starts with
  // '-' (otherwise ripgrep would parse e.g. '--pre=./evil.sh' as a flag and execute it),
  // and '--' terminates option parsing before the search paths. ripgrep's regex engine
  // does not backtrack, so a caller's regex cannot run away; the search still blocks
  // for as long as ripgrep runs, which the shared budget bounds.
  args.push('-e', query, '--', ...scope.includePaths.map((includePath) => resolve(workspaceRoot, includePath)));

  const maxBuffer = parseSpawnMaxBufferFromEnv();
  const result = ripgrepRunner(resolveBundledRipgrepPath() ?? 'rg', args, {
    cwd: workspaceRoot,
    encoding: 'utf8',
    timeout: remaining,
    maxBuffer
  });

  if (result.status === 0) {
    const parsed = parseRipgrepOutput(workspaceRoot, result.stdout, maxResults);
    return {
      kind: 'matches',
      matches: parsed.matches,
      ...(parsed.unparsedNotice ? { partialFailure: parsed.unparsedNotice } : {})
    };
  }

  if (result.status === 1) {
    return { kind: 'no-match' };
  }

  if (result.status === 2) {
    const parsed = parseRipgrepOutput(workspaceRoot, result.stdout, maxResults);
    const errorLines = nonEmptyLines(result.stderr);
    const pathErrorsOnly = errorLines.length > 0 && errorLines.every(isPathErrorLine);

    if (mode === 'regex' && !pathErrorsOnly && parsed.matches.length === 0) {
      return { kind: 'invalid-regex', message: describeRegexError(result.stderr) };
    }

    // Status 2 also means "some paths could not be read" while the rest was searched:
    // keep that answer, matches or not, rather than discarding it for the fallback engine.
    if (parsed.matches.length > 0 || pathErrorsOnly) {
      const partialFailure = joinNotices(
        `ripgrep could not read every path, so some matches may be missing: ${errorLines[0] ?? 'no detail given'}.`,
        parsed.unparsedNotice
      );
      return parsed.matches.length > 0
        ? { kind: 'matches', matches: parsed.matches, partialFailure }
        : { kind: 'no-match', partialFailure };
    }
  }

  if (isBufferOverflowError(result.error)) {
    // spawnSync stops ripgrep once its output exceeds maxBuffer but hands back what was
    // read. The last line may be cut off; every complete line before it is a real match.
    const complete = result.stdout.slice(0, result.stdout.lastIndexOf('\n') + 1);
    const parsed = parseRipgrepOutput(workspaceRoot, complete, maxResults);
    const truncation = `ripgrep printed more than CODE_INTEL_SPAWN_MAX_BUFFER (${maxBuffer} bytes) allows and was stopped, so only the matches printed before that are listed.`;
    if (parsed.matches.length > 0) {
      return {
        kind: 'matches',
        matches: parsed.matches,
        ...(parsed.matches.length < maxResults ? { partialFailure: truncation } : {})
      };
    }
    return { kind: 'no-match', partialFailure: truncation };
  }

  if (result.error && isSpawnTimeoutError(result.error)) {
    // A cold-cache first search on a large repository can exceed the spawn timeout;
    // degrade to the node engine (with the reason) instead of failing the request,
    // the same way searchStruct reports an ast-grep timeout.
    return { kind: 'unavailable', reason: timeoutReason(budget) };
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
  const totalMs = parseSpawnTimeoutFromEnv();
  const budget: SearchBudget = { totalMs, deadline: Date.now() + totalMs };
  const firstMode: SearchMode = options.regex === true ? 'regex' : 'literal';

  if (scope.kind === 'file' && isFileIgnoredByRipgrep(safeWorkspaceRoot, scope, budget) === true) {
    return buildResult(query, 'ripgrep', firstMode, [], { notice: excludedFileNotice(scope) });
  }

  const first = runRipgrep(safeWorkspaceRoot, query, scope, firstMode, maxResults, budget);

  if (first.kind === 'unavailable') {
    return searchWithNodeFallback(safeWorkspaceRoot, query, maxResults, scope, options.regex, first.reason);
  }

  if (first.kind === 'invalid-regex') {
    throw new TextSearchQueryError(`query is not a valid ripgrep regex: ${first.message}`);
  }

  if (first.kind === 'matches') {
    return buildResult(query, 'ripgrep', firstMode, first.matches, {
      notice: joinNotices(scope.notice, first.partialFailure, first.matches.length === 0 ? scope.noMatchHint : undefined)
    });
  }

  const withNoMatchContext = (...notices: Array<string | undefined>) =>
    joinNotices(scope.notice, first.partialFailure, ...notices, scope.noMatchHint);

  if (firstMode === 'regex' || !looksLikeRegex(query)) {
    return buildResult(query, 'ripgrep', firstMode, [], { notice: withNoMatchContext() });
  }

  if (options.regex === false) {
    return buildResult(query, 'ripgrep', 'literal', [], {
      notice: withNoMatchContext(
        'No literal match. The query uses regex syntax: set options.regex to true (or omit it) to run it as a regular expression.'
      )
    });
  }

  if (regexMatchesEmptyString(query)) {
    return buildResult(query, 'ripgrep', 'literal', [], {
      notice: withNoMatchContext(
        'No literal match. Read as a regex, the query would also match the empty string, and so every line (an empty alternative as in `a||b`, or nothing but optional parts), so it was not run as one. Set options.regex to true to run it anyway.'
      )
    });
  }

  const retry = runRipgrep(safeWorkspaceRoot, query, scope, 'regex', maxResults, budget);

  if (retry.kind === 'matches') {
    return buildResult(query, 'ripgrep', 'regex', retry.matches, {
      notice: joinNotices(scope.notice, AUTO_REGEX_NOTICE, retry.partialFailure)
    });
  }

  if (retry.kind === 'no-match') {
    return buildResult(query, 'ripgrep', 'regex', [], {
      notice: withNoMatchContext('No match, neither as literal text nor as a ripgrep regex.', retry.partialFailure)
    });
  }

  if (retry.kind === 'invalid-regex') {
    return buildResult(query, 'ripgrep', 'literal', [], {
      notice: withNoMatchContext(`No literal match, and the query is not a valid ripgrep regex either: ${retry.message}.`)
    });
  }

  return buildResult(query, 'ripgrep', 'literal', [], {
    notice: withNoMatchContext(`No literal match, and the regex retry could not run: ${retry.reason}`)
  });
}
