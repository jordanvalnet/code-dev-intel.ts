import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resetBundledRipgrepPathCacheForTests,
  resetRipgrepRunnerForTests,
  searchTextWithRipgrep,
  TextSearchQueryError,
  setRipgrepRunnerForTests
} from '../../../services/code-intel-mcp/src/search-text-service.ts';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

function createWorkspaceFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'dev-intel-text-search-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'file.ts'), "const message = buildGreeting('A');\n", 'utf8');
  return root;
}

afterEach(() => {
  resetRipgrepRunnerForTests();
});

describe('search-text-service', () => {
  it('returns parsed ripgrep matches', () => {
    setRipgrepRunnerForTests(() => ({
      status: 0,
      stdout: 'src/file.ts:1:17:const message = buildGreeting(\'A\');',
      stderr: ''
    }));

    const result = searchTextWithRipgrep('E:/workspace', 'buildGreeting');

    expect(result.engine).toBe('ripgrep');
    expect(result.matches.length).toBe(1);
    expect(result.matches[0]?.filePath).toBe('src/file.ts');
    expect(result.matches[0]?.line).toBe(1);
  });

  it('returns no matches for ripgrep status 1', () => {
    setRipgrepRunnerForTests(() => ({
      status: 1,
      stdout: '',
      stderr: ''
    }));

    const result = searchTextWithRipgrep('E:/workspace', 'buildGreeting');

    expect(result.engine).toBe('ripgrep');
    expect(result.matches).toEqual([]);
  });

  it('passes timeout and maxBuffer to ripgrep runner', () => {
    process.env.CODE_INTEL_SPAWN_TIMEOUT = '7777';
    process.env.CODE_INTEL_SPAWN_MAX_BUFFER = '123456';
    let receivedTimeout = 0;
    let receivedMaxBuffer = 0;

    setRipgrepRunnerForTests((_command, _args, options) => {
      receivedTimeout = options.timeout;
      receivedMaxBuffer = options.maxBuffer;
      return {
        status: 1,
        stdout: '',
        stderr: ''
      };
    });

    searchTextWithRipgrep('E:/workspace', 'buildGreeting');

    // The search passes what is left of one shared budget, so up to a few ms less.
    expect(receivedTimeout).toBeLessThanOrEqual(7777);
    expect(receivedTimeout).toBeGreaterThan(7000);
    expect(receivedMaxBuffer).toBe(123456);
    delete process.env.CODE_INTEL_SPAWN_TIMEOUT;
    delete process.env.CODE_INTEL_SPAWN_MAX_BUFFER;
  });

  it('uses node fallback when ripgrep is unavailable', () => {
    const workspaceRoot = createWorkspaceFixture();

    setRipgrepRunnerForTests(() => ({
      status: null,
      stdout: '',
      stderr: 'spawn rg ENOENT',
      error: new Error('spawn rg ENOENT')
    }));

    const result = searchTextWithRipgrep(workspaceRoot, 'buildGreeting');

    expect(result.engine).toBe('node-fallback');
    expect(result.matches.length).toBeGreaterThan(0);
    expect(result.matches[0]?.filePath).toBe('src/file.ts');
  });

  it('degrades to the node engine with a reason when ripgrep exceeds the spawn timeout', () => {
    const workspaceRoot = createWorkspaceFixture();
    setRipgrepRunnerForTests(() => ({
      status: null,
      stdout: '',
      stderr: '',
      error: Object.assign(new Error('spawnSync rg ETIMEDOUT'), { code: 'ETIMEDOUT' })
    }));

    const result = searchTextWithRipgrep(workspaceRoot, 'buildGreeting');

    expect(result.engine).toBe('node-fallback');
    expect(result.engineFallbackReason).toContain('ripgrep timed out');
    expect(result.engineFallbackReason).toContain('CODE_INTEL_SPAWN_TIMEOUT');
    expect(result.matches.map((match) => match.filePath)).toEqual(['src/file.ts']);
  });

  it('uses the bundled ripgrep binary in a real install (never the node fallback)', () => {
    // Real runner + real resolution: under pnpm the platform package is only visible from
    // @vscode/ripgrep's own location, which used to silently degrade to the node fallback.
    resetRipgrepRunnerForTests();
    resetBundledRipgrepPathCacheForTests();
    const workspaceRoot = createWorkspaceFixture();

    const result = searchTextWithRipgrep(workspaceRoot, 'buildGreeting');

    expect(result.engineFallbackReason).toBeUndefined();
    expect(result.engine).toBe('ripgrep');
    expect(result.matches.map((match) => match.filePath)).toEqual(['src/file.ts']);
  });

  it('passes the query as a pattern operand (-e) and terminates options with -- so a leading-dash query cannot inject ripgrep flags', () => {
    const workspaceRoot = createWorkspaceFixture();
    let receivedArgs: readonly string[] = [];

    setRipgrepRunnerForTests((_command, args) => {
      receivedArgs = args;
      return { status: 1, stdout: '', stderr: '' };
    });

    searchTextWithRipgrep(workspaceRoot, '--pre=./evil.sh');

    const patternFlagIndex = receivedArgs.indexOf('-e');
    expect(patternFlagIndex).toBeGreaterThan(-1);
    expect(receivedArgs[patternFlagIndex + 1]).toBe('--pre=./evil.sh');
    expect(receivedArgs[patternFlagIndex + 2]).toBe('--');
    // Everything after '--' is a search path inside the workspace, never a flag.
    expect(receivedArgs.slice(patternFlagIndex + 3).every((value) => !value.startsWith('-'))).toBe(true);
  });

  it('searches workspace root by default', () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'dev-intel-text-search-root-default-'));
    mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
    mkdirSync(join(workspaceRoot, 'lib'), { recursive: true });
    mkdirSync(join(workspaceRoot, '.next'), { recursive: true });
    writeFileSync(join(workspaceRoot, 'src', 'keep.ts'), 'const value = patchProfile();\n', 'utf8');
    writeFileSync(join(workspaceRoot, 'lib', 'also-keep.ts'), 'const value = patchProfile();\n', 'utf8');
    writeFileSync(join(workspaceRoot, '.next', 'generated.js'), 'patchProfile();\n', 'utf8');

    setRipgrepRunnerForTests(() => ({
      status: null,
      stdout: '',
      stderr: 'spawn rg ENOENT',
      error: new Error('spawn rg ENOENT')
    }));

    const result = searchTextWithRipgrep(workspaceRoot, 'patchProfile');

    expect(result.engine).toBe('node-fallback');
    const filePaths = new Set(result.matches.map((match) => match.filePath));
    expect(filePaths.has('src/keep.ts')).toBe(true);
    expect(filePaths.has('lib/also-keep.ts')).toBe(true);
    expect(filePaths.has('.next/generated.js')).toBe(false);
  });

  it('limits search to searchPath when provided', () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'dev-intel-text-search-scope-'));
    mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
    mkdirSync(join(workspaceRoot, 'lib'), { recursive: true });
    writeFileSync(join(workspaceRoot, 'src', 'keep.ts'), 'const value = patchProfile();\n', 'utf8');
    writeFileSync(join(workspaceRoot, 'lib', 'skip.ts'), 'const value = patchProfile();\n', 'utf8');

    setRipgrepRunnerForTests(() => ({
      status: null,
      stdout: '',
      stderr: 'spawn rg ENOENT',
      error: new Error('spawn rg ENOENT')
    }));

    const result = searchTextWithRipgrep(workspaceRoot, 'patchProfile', 200, 'src');

    expect(result.engine).toBe('node-fallback');
    expect(result.matches.length).toBe(1);
    expect(result.matches[0]?.filePath).toBe('src/keep.ts');
  });

  describe('engine fallback reason (regression: bug #4)', () => {
    it('reports the underlying spawn error when falling back to node', () => {
      const workspaceRoot = createWorkspaceFixture();

      setRipgrepRunnerForTests(() => ({
        status: null,
        stdout: '',
        stderr: 'spawn rg ENOENT',
        error: new Error('spawn rg ENOENT')
      }));

      const result = searchTextWithRipgrep(workspaceRoot, 'buildGreeting');

      expect(result.engine).toBe('node-fallback');
      expect(result.engineFallbackReason).toBeDefined();
      expect(result.engineFallbackReason).toContain('ENOENT');
    });

    it('does not set engineFallbackReason when ripgrep succeeds', () => {
      setRipgrepRunnerForTests(() => ({
        status: 0,
        stdout: '',
        stderr: ''
      }));

      const result = searchTextWithRipgrep('E:/workspace', 'buildGreeting');

      expect(result.engine).toBe('ripgrep');
      expect(result.engineFallbackReason).toBeUndefined();
    });
  });

  it('ignores gitignore patterns in node fallback', () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'dev-intel-text-search-gitignore-'));
    mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
    writeFileSync(join(workspaceRoot, '.gitignore'), 'src/ignored.ts\n', 'utf8');
    writeFileSync(join(workspaceRoot, 'src', 'ignored.ts'), 'patchProfile();\n', 'utf8');
    writeFileSync(join(workspaceRoot, 'src', 'included.ts'), 'patchProfile();\n', 'utf8');

    setRipgrepRunnerForTests(() => ({
      status: null,
      stdout: '',
      stderr: 'spawn rg ENOENT',
      error: new Error('spawn rg ENOENT')
    }));

    const result = searchTextWithRipgrep(workspaceRoot, 'patchProfile');

    expect(result.engine).toBe('node-fallback');
    expect(result.matches.length).toBe(1);
    expect(result.matches[0]?.filePath).toBe('src/included.ts');
  });

  describe('literal and regex modes (regression: a regex query used to return [] silently)', () => {
    // Real runner and real bundled ripgrep: these behaviours depend on how ripgrep itself
    // treats the pattern, which a mocked runner cannot show.
    function createModesFixture(): string {
      const root = mkdtempSync(join(tmpdir(), 'dev-intel-text-search-modes-'));
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'src', 'repo.ts'), 'export async function recordVisit(id: string) {}\n', 'utf8');
      writeFileSync(join(root, 'src', 'use.ts'), 'await repo.recordVisit(id);\nconst visitLabel = 1;\n', 'utf8');
      return root;
    }

    function filePathsOf(result: { matches: Array<{ filePath: string }> }): string[] {
      return [...new Set(result.matches.map((match) => match.filePath))].sort();
    }

    it('matches a plain query literally, without a notice', () => {
      const result = searchTextWithRipgrep(createModesFixture(), 'recordVisit');

      expect(result.engine).toBe('ripgrep');
      expect(result.mode).toBe('literal');
      expect(filePathsOf(result)).toEqual(['src/repo.ts', 'src/use.ts']);
      expect(result.notice).toBeUndefined();
    });

    it('keeps the literal reading when it finds something, even with regex characters in the query', () => {
      const result = searchTextWithRipgrep(createModesFixture(), 'recordVisit(');

      expect(result.mode).toBe('literal');
      expect(filePathsOf(result)).toEqual(['src/repo.ts', 'src/use.ts']);
      expect(result.notice).toBeUndefined();
    });

    it.each([
      ['an alternation', 'recordVisit|otherName', ['src/repo.ts', 'src/use.ts']],
      ['word boundaries', '\\bvisitLabel\\b', ['src/use.ts']],
      ['an escaped parenthesis', 'repo\\.recordVisit\\(', ['src/use.ts']]
    ])('runs a query with %s as a regex when it has no literal match, and says so', (_label, query, expected) => {
      const result = searchTextWithRipgrep(createModesFixture(), query);

      expect(result.engine).toBe('ripgrep');
      expect(result.mode).toBe('regex');
      expect(filePathsOf(result)).toEqual(expected);
      expect(result.notice).toContain('run as a ripgrep regex');
    });

    it('says when a regex-looking query matches neither literally nor as a regex', () => {
      const result = searchTextWithRipgrep(createModesFixture(), 'notHere|norThere');

      expect(result.mode).toBe('regex');
      expect(result.matches).toEqual([]);
      expect(result.notice).toContain('neither as literal text nor as a ripgrep regex');
    });

    it('says when a regex-looking query has no literal match and is not a valid regex', () => {
      const result = searchTextWithRipgrep(createModesFixture(), 'notHere(');

      expect(result.mode).toBe('literal');
      expect(result.matches).toEqual([]);
      expect(result.notice).toContain('not a valid ripgrep regex');
      expect(result.notice).toContain('unclosed group');
    });

    it('gives no notice for a plain query that simply matches nothing', () => {
      const result = searchTextWithRipgrep(createModesFixture(), 'notHereAtAll');

      expect(result.mode).toBe('literal');
      expect(result.matches).toEqual([]);
      expect(result.notice).toBeUndefined();
    });

    it('with regex: false, never runs the regex, and points to the option', () => {
      const result = searchTextWithRipgrep(createModesFixture(), 'recordVisit|otherName', 200, undefined, {
        regex: false
      });

      expect(result.mode).toBe('literal');
      expect(result.matches).toEqual([]);
      expect(result.notice).toContain('options.regex');
    });

    it('with regex: true, runs the regex only', () => {
      const result = searchTextWithRipgrep(createModesFixture(), 'vis.tLabel', 200, undefined, { regex: true });

      expect(result.mode).toBe('regex');
      expect(filePathsOf(result)).toEqual(['src/use.ts']);
      expect(result.notice).toBeUndefined();
    });

    it('with regex: true, rejects an invalid regex instead of returning no matches', () => {
      const run = () => searchTextWithRipgrep(createModesFixture(), 'recordVisit(', 200, undefined, { regex: true });

      expect(run).toThrow(TextSearchQueryError);
      expect(run).toThrow(/not a valid ripgrep regex: unclosed group/);
    });

    it('passes --fixed-strings for the literal search and drops it for the regex retry', () => {
      const argsSeen: string[][] = [];
      setRipgrepRunnerForTests((_command, args) => {
        argsSeen.push([...args]);
        return { status: 1, stdout: '', stderr: '' };
      });

      searchTextWithRipgrep(createWorkspaceFixture(), 'a|b');

      expect(argsSeen).toHaveLength(2);
      expect(argsSeen[0]).toContain('--fixed-strings');
      expect(argsSeen[1]).not.toContain('--fixed-strings');
      // The query stays a '-e' operand in both runs.
      for (const args of argsSeen) {
        expect(args[args.indexOf('-e') + 1]).toBe('a|b');
      }
    });

    it('does not retry a plain query as a regex', () => {
      let runs = 0;
      setRipgrepRunnerForTests(() => {
        runs += 1;
        return { status: 1, stdout: '', stderr: '' };
      });

      searchTextWithRipgrep(createWorkspaceFixture(), 'foo.bar');

      expect(runs).toBe(1);
    });
  });

  describe('scope and partial results', () => {
    it('accepts a file as searchPath', () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'dev-intel-text-search-file-scope-'));
      mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
      writeFileSync(join(workspaceRoot, 'src', 'keep.ts'), 'patchProfile();\n', 'utf8');
      writeFileSync(join(workspaceRoot, 'src', 'other.ts'), 'patchProfile();\n', 'utf8');

      const result = searchTextWithRipgrep(workspaceRoot, 'patchProfile', 200, 'src/keep.ts');

      expect(result.matches.map((match) => match.filePath)).toEqual(['src/keep.ts']);
      expect(result.notice).toBeUndefined();
    });

    it('says when searchPath does not exist and the whole workspace was searched', () => {
      const result = searchTextWithRipgrep(createWorkspaceFixture(), 'buildGreeting', 200, 'no/such/dir');

      expect(result.matches.map((match) => match.filePath)).toEqual(['src/file.ts']);
      expect(result.notice).toContain('searchPath "no/such/dir"');
      expect(result.notice).toContain('whole workspace');
    });

    it('keeps the matches of a ripgrep run that could not read every path (status 2)', () => {
      setRipgrepRunnerForTests(() => ({
        status: 2,
        stdout: "src/file.ts:1:17:const message = buildGreeting('A');",
        stderr: 'rg: src/locked.ts: Access is denied. (os error 5)\n'
      }));

      const result = searchTextWithRipgrep(createWorkspaceFixture(), 'buildGreeting');

      expect(result.engine).toBe('ripgrep');
      expect(result.matches.map((match) => match.filePath)).toEqual(['src/file.ts']);
      expect(result.notice).toContain('could not read every path');
      expect(result.notice).toContain('Access is denied');
    });
  });

  describe('node fallback and regex', () => {
    const ripgrepMissing = () => ({
      status: null,
      stdout: '',
      stderr: 'spawn rg ENOENT',
      error: new Error('spawn rg ENOENT')
    });

    it('does not run a regex and says nothing was searched when regex: true', () => {
      setRipgrepRunnerForTests(ripgrepMissing);

      const result = searchTextWithRipgrep(createWorkspaceFixture(), 'build\\w+', 200, undefined, { regex: true });

      expect(result.engine).toBe('node-fallback');
      expect(result.mode).toBe('regex');
      expect(result.matches).toEqual([]);
      expect(result.engineFallbackReason).toContain('ENOENT');
      expect(result.notice).toContain('Nothing was searched');
    });

    it('says a regex-looking query with no literal match was not run as a regex', () => {
      setRipgrepRunnerForTests(ripgrepMissing);

      const result = searchTextWithRipgrep(createWorkspaceFixture(), 'buildGreeting|other');

      expect(result.engine).toBe('node-fallback');
      expect(result.mode).toBe('literal');
      expect(result.matches).toEqual([]);
      expect(result.notice).toContain('matches literal text only');
    });
  });
});

describe('search-text-service: review of the literal-then-regex change', () => {
  afterEach(() => {
    resetRipgrepRunnerForTests();
    vi.restoreAllMocks();
    delete process.env.CODE_INTEL_SPAWN_TIMEOUT;
    delete process.env.CODE_INTEL_SPAWN_MAX_BUFFER;
  });

  function createIgnoreFixture(): string {
    const root = mkdtempSync(join(tmpdir(), 'dev-intel-text-search-ignore-'));
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'dist'), { recursive: true });
    writeFileSync(join(root, '.gitignore'), '.env\n', 'utf8');
    writeFileSync(join(root, '.env'), 'SECRET=patchProfile\n', 'utf8');
    writeFileSync(join(root, 'dist', 'a.js'), 'patchProfile();\n', 'utf8');
    writeFileSync(join(root, 'src', 'keep.ts'), 'patchProfile();\nconst isReady = true;\n', 'utf8');
    writeFileSync(join(root, 'README.md'), 'Call patchProfile first.\n', 'utf8');
    return root;
  }

  const enobufs = () => Object.assign(new Error('spawnSync rg ENOBUFS'), { code: 'ENOBUFS' });

  it('keeps the complete lines of an output that overflowed the buffer, instead of failing', () => {
    setRipgrepRunnerForTests(() => ({
      status: null,
      stdout: 'src/a.ts\u00001:1:one\nsrc/b.ts\u00002:3:two\nsrc/c.ts\u00003:',
      stderr: '',
      error: enobufs()
    }));

    const result = searchTextWithRipgrep(createWorkspaceFixture(), 'one', 200, undefined, { regex: true });

    expect(result.matches.map((match) => match.filePath)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(result.notice).toContain('CODE_INTEL_SPAWN_MAX_BUFFER');
  });

  it('does not fail when the regex retry overflows the buffer (real ripgrep)', () => {
    process.env.CODE_INTEL_SPAWN_MAX_BUFFER = '512';
    const workspaceRoot = createIgnoreFixture();
    writeFileSync(join(workspaceRoot, 'src', 'many.ts'), 'alpha beta gamma\n'.repeat(200), 'utf8');

    // maxResults above what fits in the buffer, so the truncation actually loses matches.
    const result = searchTextWithRipgrep(workspaceRoot, '\\w+ beta', 1000);

    expect(result.mode).toBe('regex');
    expect(result.matches.length).toBeGreaterThan(0);
    expect(result.notice).toContain('CODE_INTEL_SPAWN_MAX_BUFFER');
  });

  it.each([
    ['a literal newline escape', 'foo\\nbar', 'not allowed in a regex'],
    ['an unclosed group', 'foo(', 'unclosed group']
  ])('rejects a regex ripgrep cannot compile (%s) as an error, with regex: true', (_label, query, message) => {
    const run = () => searchTextWithRipgrep(createWorkspaceFixture(), query, 200, undefined, { regex: true });

    expect(run).toThrow(TextSearchQueryError);
    expect(run).toThrow(message);
  });

  it.each([['isReady || isLoaded'], ['|leading'], ['a*']])(
    'does not retry %s as a regex: it would match every line',
    (query) => {
      const result = searchTextWithRipgrep(createIgnoreFixture(), query);

      expect(result.mode).toBe('literal');
      expect(result.matches).toEqual([]);
      expect(result.notice).toContain('match the empty string');
    }
  );

  it('still runs such a query as a regex when the caller asks for it', () => {
    const result = searchTextWithRipgrep(createIgnoreFixture(), 'isReady || isLoaded', 200, undefined, { regex: true });

    expect(result.mode).toBe('regex');
    expect(result.matches.length).toBeGreaterThan(0);
  });

  it('treats exit 2 without matches and with only path errors as "no match, some paths unread", and still retries', () => {
    const calls: string[][] = [];
    setRipgrepRunnerForTests((_command, args) => {
      calls.push([...args]);
      if (args.includes('--fixed-strings')) {
        return { status: 2, stdout: '', stderr: 'rg: src/locked.ts: Access is denied. (os error 5)\n' };
      }
      return { status: 0, stdout: 'src/file.ts\u00001:17:buildGreeting', stderr: '' };
    });

    const result = searchTextWithRipgrep(createWorkspaceFixture(), 'buildGreeting|other');

    expect(calls).toHaveLength(2);
    expect(result.engine).toBe('ripgrep');
    expect(result.mode).toBe('regex');
    expect(result.matches.map((match) => match.filePath)).toEqual(['src/file.ts']);
  });

  it('reports exit 2 with only path errors under regex: true as a search that ran, not as a missing engine', () => {
    setRipgrepRunnerForTests(() => ({
      status: 2,
      stdout: '',
      stderr: 'rg: src/locked.ts: Access is denied. (os error 5)\n'
    }));

    const result = searchTextWithRipgrep(createWorkspaceFixture(), 'build\\w+', 200, undefined, { regex: true });

    expect(result.engine).toBe('ripgrep');
    expect(result.mode).toBe('regex');
    expect(result.matches).toEqual([]);
    expect(result.notice).toContain('could not read every path');
    expect(result.notice).not.toContain('Nothing was searched');
  });

  it.each([['.env'], ['dist/a.js']])('does not search %s, a file the search ignores, and says so', (searchPath) => {
    const result = searchTextWithRipgrep(createIgnoreFixture(), 'patchProfile', 200, searchPath);

    expect(result.matches).toEqual([]);
    expect(result.notice).toContain('is a file the search ignores');
  });

  it('searches a file of any type named as searchPath (ripgrep and the node fallback alike)', () => {
    const workspaceRoot = createIgnoreFixture();

    const withRipgrep = searchTextWithRipgrep(workspaceRoot, 'patchProfile', 200, 'README.md');
    expect(withRipgrep.matches.map((match) => match.filePath)).toEqual(['README.md']);

    setRipgrepRunnerForTests(() => ({ status: null, stdout: '', stderr: '', error: new Error('spawn rg ENOENT') }));
    const withFallback = searchTextWithRipgrep(workspaceRoot, 'patchProfile', 200, 'README.md');
    expect(withFallback.engine).toBe('node-fallback');
    expect(withFallback.matches.map((match) => match.filePath)).toEqual(['README.md']);

    const ignoredWithFallback = searchTextWithRipgrep(workspaceRoot, 'patchProfile', 200, '.env');
    expect(ignoredWithFallback.matches).toEqual([]);
    expect(ignoredWithFallback.notice).toContain('is a file the search ignores');
  });

  it('says why a directory under an ignored path matched nothing', () => {
    const result = searchTextWithRipgrep(createIgnoreFixture(), 'patchProfile', 200, 'dist');

    expect(result.matches).toEqual([]);
    expect(result.notice).toContain('lies under a path the search ignores');
  });

  it('says so when ripgrep prints lines that are not matches (a binary file)', () => {
    const workspaceRoot = createIgnoreFixture();
    writeFileSync(join(workspaceRoot, 'src', 'blob.ts'), 'bin\u0000ary patchProfile\n', 'utf8');

    const result = searchTextWithRipgrep(workspaceRoot, 'patchProfile', 200, 'src/blob.ts');

    expect(result.matches).toEqual([]);
    expect(result.notice).toContain('binary file matches');
  });

  it('reads the file name up to the NUL separator, so a ":" in it is kept', () => {
    setRipgrepRunnerForTests(() => ({ status: 0, stdout: 'src/a:b.ts\u00004:2:const x = 1;', stderr: '' }));

    const result = searchTextWithRipgrep(createWorkspaceFixture(), 'const');

    expect(result.matches).toEqual([{ filePath: 'src/a:b.ts', line: 4, column: 2, snippet: 'const x = 1;' }]);
  });

  it('shares one spawn timeout between the literal search and the regex retry', () => {
    process.env.CODE_INTEL_SPAWN_TIMEOUT = '1000';
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const timeouts: number[] = [];
    setRipgrepRunnerForTests((_command, _args, options) => {
      timeouts.push(options.timeout);
      now += 1500;
      return { status: 1, stdout: '', stderr: '' };
    });

    const result = searchTextWithRipgrep(createWorkspaceFixture(), 'a|b');

    expect(timeouts).toEqual([1000]);
    expect(result.matches).toEqual([]);
    expect(result.engineFallbackReason).toBeUndefined();
    expect(result.notice).toContain('regex retry could not run: ripgrep timed out after 1000ms');
  });
});
