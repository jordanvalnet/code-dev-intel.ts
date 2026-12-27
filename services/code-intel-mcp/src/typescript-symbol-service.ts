import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { assertWithinWorkspace } from './safe-path.ts';
import { HttpError } from './server-utils.ts';
import { DEFAULT_INCLUDE_ASSETS, isAssetPath, isAssetSpecifier } from '../../indexer/src/asset-modules.ts';
import { createImportResolver } from '../../indexer/src/import-resolver.ts';
import { createUnresolvedCollector } from '../../indexer/src/module-graph-extractor.ts';
import { getModuleFacts } from '../../indexer/src/workspace-graph-cache.ts';
import type {
  CalleeEntry,
  CallerEntry,
  CallSite,
  DependencyEdge,
  DependencyGraphResult,
  FileOutlineItem,
  FileOutlineResult,
  FindCalleesResult,
  FindCallersResult,
  FindSymbolMatch,
  FindSymbolResult,
  SymbolContentResult,
  SymbolElsewhere,
  SymbolLocation,
  SymbolNotFoundResult,
  SymbolQueryResult,
  SymbolSuggestion
} from './contracts.ts';

const SUPPORTED_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']);
/**
 * A dependency graph is read by an agent that pays per token: the count says how
 * complete the answer is, this many entries say where to look.
 */
const DEPENDENCY_GRAPH_UNRESOLVED_LIMIT = 20;
const DEFAULT_COMPILER_OPTIONS: ts.CompilerOptions = {
  allowJs: true,
  checkJs: false,
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.ReactJSX,
  strict: false,
  skipLibCheck: true
};

type ProjectContext = {
  projectFiles: string[];
  compilerOptions: ts.CompilerOptions;
};

function collectCodeFiles(rootPath: string): string[] {
  const result: string[] = [];

  function walk(currentPath: string): void {
    const entries = readdirSync(currentPath);

    for (const entry of entries) {
      const fullPath = join(currentPath, entry);
      const stats = statSync(fullPath);

      if (stats.isDirectory()) {
        if (entry === 'node_modules' || entry === '.git' || entry === 'dist' || entry === 'coverage') {
          continue;
        }
        walk(fullPath);
        continue;
      }

      const extension = extname(fullPath).toLowerCase();
      if (SUPPORTED_EXTENSIONS.has(extension)) {
        result.push(fullPath);
      }
    }
  }

  walk(rootPath);
  return result;
}

function toSymbolLocation(sourceFile: ts.SourceFile, textSpan: ts.TextSpan): SymbolLocation {
  const start = sourceFile.getLineAndCharacterOfPosition(textSpan.start);
  const end = sourceFile.getLineAndCharacterOfPosition(textSpan.start + textSpan.length);

  return {
    filePath: sourceFile.fileName,
    startLine: start.line + 1,
    startColumn: start.character + 1,
    endLine: end.line + 1,
    endColumn: end.character + 1
  };
}

function resolveTargetFilePath(workspaceRoot: string, filePath: string): string {
  // Boundary check first: realpath-resolves symlinks and rejects absolute or `..`
  // escapes (throws 'path outside workspace root'), exactly like search-text and
  // file-collection do. Without it `resolve()` lets an absolute filePath replace the
  // workspace root and every symbol tool becomes an arbitrary-file reader.
  try {
    assertWithinWorkspace(workspaceRoot, filePath);
  } catch {
    throw new HttpError(400, 'path outside workspace root', 'PATH_OUTSIDE_WORKSPACE_ROOT');
  }
  const absoluteFilePath = resolve(workspaceRoot, filePath);
  if (!existsSync(absoluteFilePath)) {
    // The caller's own spelling, not the absolute path: that is what it has to correct,
    // and a wrong path is its mistake to fix, not a failure of the server.
    throw new HttpError(400, `file not found: ${filePath}`, 'FILE_NOT_FOUND');
  }
  return absoluteFilePath;
}

type FileDeclaration = {
  name: string;
  /** Names of the enclosing declarations, outermost first: `['Repo']` for a method of `Repo`. */
  containers: string[];
  /** Same vocabulary as the outline and `findSymbol`: `class`, `method`, `const`, `import`… */
  kind: string;
  node: ts.Node;
  /** Where the language service is asked about it: its name, or the `constructor` keyword. */
  anchorOffset: number;
  /** Declared inside a function body. */
  local: boolean;
  /**
   * A property of an object literal whose value is a function (`{ stop: () => … }`) or
   * another object literal. It answers a qualified name (`service.stop`) and feeds the
   * suggestions, but a bare name still goes through the identifier lookup, so the key of
   * an argument object cannot shadow a real declaration further down the file.
   */
  memberOnly: boolean;
};

type DeclarationShape = {
  name: string;
  kind: string;
  anchorOffset: number;
  /** Its name qualifies what is declared inside it. */
  container: boolean;
  memberOnly: boolean;
};

type SymbolAnchor = {
  offset: number;
  /** Set when the name is declared in the requested file, unset when it is only used there. */
  declaration?: FileDeclaration;
  /** Other declarations of the file that the same request fits. */
  alternatives: FileDeclaration[];
};

const MAX_SIMILAR_NAMES = 8;
const MAX_DECLARED_ELSEWHERE = 8;
const MAX_LISTED_ALTERNATIVES = 5;

/** Thrown by the symbol tools when the request names nothing in the file; the tool layer answers with `result`. */
export class SymbolNotFoundError extends Error {
  readonly result: SymbolNotFoundResult;

  constructor(result: SymbolNotFoundResult) {
    super(result.notice);
    this.name = 'SymbolNotFoundError';
    this.result = result;
  }
}

function readDeclarationName(name: ts.Node | undefined): string | undefined {
  if (!name) {
    return undefined;
  }
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isFunctionValued(expression: ts.Expression | undefined): boolean {
  if (!expression) {
    return false;
  }
  const value = unwrapExpression(expression);
  return ts.isArrowFunction(value) || ts.isFunctionExpression(value);
}

function variableKind(node: ts.VariableDeclaration): string {
  const flags = ts.getCombinedNodeFlags(node);
  if (flags & ts.NodeFlags.Const) {
    return 'const';
  }
  return flags & ts.NodeFlags.Let ? 'let' : 'var';
}

function describeDeclaration(node: ts.Node, sourceFile: ts.SourceFile): DeclarationShape | undefined {
  const named = (
    nameNode: ts.Node | undefined,
    kind: string,
    container: boolean,
    memberOnly = false
  ): DeclarationShape | undefined => {
    const name = readDeclarationName(nameNode);
    if (name === undefined || !nameNode) {
      return undefined;
    }
    return { name, kind, anchorOffset: nameNode.getStart(sourceFile), container, memberOnly };
  };

  if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
    const kind = ts.isClassDeclaration(node) ? 'class' : 'function';
    if (node.name) {
      return named(node.name, kind, true);
    }
    // `export default class { … }`: the navigation tree and the outline call it `default`.
    const defaultKeyword = node.modifiers?.find((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword);
    return defaultKeyword
      ? { name: 'default', kind, anchorOffset: defaultKeyword.getStart(sourceFile), container: true, memberOnly: false }
      : undefined;
  }
  if (ts.isInterfaceDeclaration(node)) return named(node.name, 'interface', true);
  if (ts.isTypeAliasDeclaration(node)) return named(node.name, 'type', true);
  if (ts.isEnumDeclaration(node)) return named(node.name, 'enum', true);
  if (ts.isModuleDeclaration(node)) return named(node.name, 'module', true);
  if (ts.isVariableDeclaration(node)) return named(node.name, variableKind(node), true);
  if (ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) return named(node.name, 'property', true);
  if (ts.isMethodDeclaration(node) || ts.isMethodSignature(node)) return named(node.name, 'method', true);
  if (ts.isGetAccessorDeclaration(node)) return named(node.name, 'getter', true);
  if (ts.isSetAccessorDeclaration(node)) return named(node.name, 'setter', true);
  if (ts.isConstructorDeclaration(node)) {
    const keyword = node.getChildren(sourceFile).find((child) => child.kind === ts.SyntaxKind.ConstructorKeyword);
    return {
      name: 'constructor',
      kind: 'constructor',
      anchorOffset: (keyword ?? node).getStart(sourceFile),
      container: true,
      memberOnly: false
    };
  }
  if (ts.isEnumMember(node)) return named(node.name, 'enum member', false);
  if (ts.isParameter(node) && ts.isParameterPropertyDeclaration(node, node.parent)) {
    return named(node.name, 'property', false);
  }
  if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportEqualsDeclaration(node)) {
    return named(node.name, 'import', false);
  }
  if (ts.isImportClause(node)) return named(node.name, 'import', false);
  if (ts.isExportSpecifier(node)) return named(node.name, 'alias', false);
  if (ts.isPropertyAssignment(node)) {
    if (isFunctionValued(node.initializer)) return named(node.name, 'method', true, true);
    if (ts.isObjectLiteralExpression(unwrapExpression(node.initializer))) return named(node.name, 'property', true, true);
  }

  return undefined;
}

/** Every named declaration of a file, in source order, with the names that enclose it. */
function collectFileDeclarations(sourceFile: ts.SourceFile): FileDeclaration[] {
  const declarations: FileDeclaration[] = [];

  function visit(node: ts.Node, containers: string[], local: boolean, parentLocal: boolean): void {
    const shape = describeDeclaration(node, sourceFile);
    let childContainers = containers;

    if (shape) {
      // A parameter property (`constructor(private readonly db: Db)`) is a member of the
      // class, not something declared inside its constructor.
      const isParameterProperty = ts.isParameter(node);
      declarations.push({
        name: shape.name,
        kind: shape.kind,
        anchorOffset: shape.anchorOffset,
        memberOnly: shape.memberOnly,
        containers: isParameterProperty ? containers.slice(0, -1) : containers,
        local: isParameterProperty ? parentLocal : local,
        node
      });
      if (shape.container) {
        childContainers = [...containers, shape.name];
      }
    }

    const childLocal = local || ts.isFunctionLike(node) || ts.isClassStaticBlockDeclaration(node);
    node.forEachChild((child) => visit(child, childContainers, childLocal, local));
  }

  visit(sourceFile, [], false, false);
  return declarations;
}

function qualifiedNameOf(declaration: FileDeclaration): string {
  return [...declaration.containers, declaration.name].join('.');
}

/** The member a qualified name ends with: `findByCustomer` for `Repo.findByCustomer`. */
function lastPart(parts: string[]): string {
  return parts[parts.length - 1] ?? '';
}

/** `Repo.findByCustomer` -> `['Repo', 'findByCustomer']`; anything that is not dotted names -> one part. */
function splitQualifiedName(symbol: string): string[] {
  const parts = symbol.split('.');
  return parts.every((part) => part.trim().length > 0) ? parts.map((part) => part.trim()) : [symbol];
}

function endsWithParts(containers: string[], suffix: string[]): boolean {
  if (suffix.length > containers.length) {
    return false;
  }
  const offset = containers.length - suffix.length;
  return suffix.every((part, index) => containers[offset + index] === part);
}

/** A string used as the name of a member: `{ 'content-type': … }`, `headers['content-type']`. */
function isMemberNameLiteral(node: ts.Node): node is ts.StringLiteralLike {
  if (!ts.isStringLiteralLike(node) || !node.parent) {
    return false;
  }
  const parent = node.parent;
  return (
    (ts.isPropertyAssignment(parent) && parent.name === node) ||
    (ts.isElementAccessExpression(parent) && parent.argumentExpression === node)
  );
}

/** The first place the file uses `symbol` as a name: an identifier, or a string that names a member. */
function findIdentifierOffset(sourceFile: ts.SourceFile, symbol: string): number | undefined {
  let result: number | undefined;

  function visit(node: ts.Node): void {
    if (result !== undefined) {
      return;
    }

    if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) && node.text === symbol) {
      result = node.getStart(sourceFile);
      return;
    }
    if (isMemberNameLiteral(node) && node.text === symbol) {
      // Past the opening quote, where the language service reads the name.
      result = node.getStart(sourceFile) + 1;
      return;
    }

    node.forEachChild(visit);
  }

  visit(sourceFile);
  return result;
}

/** `a?.b!.c` and `a . b` read as `a.b.c`. */
function normalizeAccessPath(text: string): string {
  return text.replace(/\s+|[?!]/g, '');
}

/**
 * A qualified name that no declaration of the file answers may still be written in it
 * as an expression (`this.useCase.run`, `Factory.create`) or as a type (`ns.Type`):
 * the member named there is the anchor.
 */
function findMemberAccessOffset(sourceFile: ts.SourceFile, parts: string[]): number | undefined {
  const memberName = lastPart(parts);
  const owner = parts.slice(0, -1).join('.');
  let result: number | undefined;

  const matchesOwner = (expression: ts.Node): boolean => {
    const text = normalizeAccessPath(expression.getText(sourceFile));
    return text === owner || text.endsWith(`.${owner}`);
  };

  function visit(node: ts.Node): void {
    if (result !== undefined) {
      return;
    }

    if (ts.isPropertyAccessExpression(node) && node.name.text === memberName && matchesOwner(node.expression)) {
      result = node.name.getStart(sourceFile);
      return;
    }
    if (ts.isQualifiedName(node) && node.right.text === memberName && matchesOwner(node.left)) {
      result = node.right.getStart(sourceFile);
      return;
    }

    node.forEachChild(visit);
  }

  visit(sourceFile);
  return result;
}

/**
 * Finds what `symbol` names in the file: a declaration first, then a use. The name is
 * never matched as raw text: a partial name or a mention in a comment used to anchor on
 * whatever symbol sat at that position, and the caller got that symbol's answer under
 * the name it asked for.
 *
 * When several declarations fit, the outermost one wins and, at the same depth, the
 * first. That makes each of them reachable: the bare name is the module-level one, a
 * qualified name is the member.
 */
function resolveSymbolAnchor(
  sourceFile: ts.SourceFile,
  symbol: string,
  declarations: FileDeclaration[]
): SymbolAnchor | undefined {
  const parts = splitQualifiedName(symbol);
  let matches = declarations.filter((declaration) => !declaration.memberOnly && declaration.name === symbol);

  if (matches.length === 0 && parts.length > 1) {
    const memberName = lastPart(parts);
    const owner = parts.slice(0, -1);
    matches = declarations.filter(
      (declaration) => declaration.name === memberName && endsWithParts(declaration.containers, owner)
    );
  }

  if (matches.length > 0) {
    // Overloads, a getter with its setter and merged declarations share one qualified
    // name: they are one symbol to the caller, not an ambiguity.
    const distinct = new Map<string, FileDeclaration>();
    for (const match of [...matches].sort((left, right) => left.containers.length - right.containers.length)) {
      const key = qualifiedNameOf(match);
      if (!distinct.has(key)) {
        distinct.set(key, match);
      }
    }
    const [declaration, ...alternatives] = [...distinct.values()];
    if (declaration) {
      return { offset: declaration.anchorOffset, declaration, alternatives };
    }
  }

  // The whole name first: a string key may contain dots (`'home.title'`).
  const usageOffset =
    findIdentifierOffset(sourceFile, symbol) ??
    (parts.length > 1 ? findMemberAccessOffset(sourceFile, parts) : undefined);
  return usageOffset === undefined ? undefined : { offset: usageOffset, alternatives: [] };
}

function lineOf(sourceFile: ts.SourceFile, position: number): number {
  return sourceFile.getLineAndCharacterOfPosition(position).line + 1;
}

/** Says which declaration a bare name was answered for, when the file has several. */
function describeAmbiguity(sourceFile: ts.SourceFile, symbol: string, anchor: SymbolAnchor): string | undefined {
  if (!anchor.declaration || anchor.alternatives.length === 0) {
    return undefined;
  }

  const label = (declaration: FileDeclaration): string =>
    `${qualifiedNameOf(declaration)} (line ${lineOf(sourceFile, declaration.anchorOffset)})`;
  const listed = anchor.alternatives.slice(0, MAX_LISTED_ALTERNATIVES).map(label);
  const hidden = anchor.alternatives.length - listed.length;
  const others = hidden > 0 ? `${listed.join(', ')} and ${hidden} more` : listed.join(', ');

  return (
    `"${symbol}" fits ${anchor.alternatives.length + 1} declarations in this file. ` +
    `This answer is for ${label(anchor.declaration)}. Others: ${others}. Pass one of these names as symbol to choose.`
  );
}

function splitWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);

  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= right.length; column += 1) {
      const substitution = (previous[column - 1] ?? 0) + (left[row - 1] === right[column - 1] ? 0 : 1);
      current.push(Math.min(substitution, (previous[column] ?? 0) + 1, (current[column - 1] ?? 0) + 1));
    }
    previous = current;
  }

  return previous[right.length] ?? 0;
}

/**
 * How close a declared name is to the one that was asked for, 0 meaning unrelated.
 * Three ways of being close, by decreasing weight: a typo (case, a few edits), one name
 * containing the other, and a shared word of four letters or more (`findInvoice` and
 * `findByCustomer`). Shorter words (`get`, `set`, `is`) relate nothing.
 */
function scoreNameSimilarity(requested: string, candidate: string): number {
  const left = requested.toLowerCase();
  const right = candidate.toLowerCase();
  if (left === right) {
    return 100;
  }

  const longest = Math.max(left.length, right.length);
  const shortest = Math.min(left.length, right.length);
  let score = 0;

  const distance = editDistance(left, right);
  if (distance <= Math.max(1, Math.floor(longest / 4))) {
    score = 90 - distance;
  }
  if (shortest >= 3 && (left.includes(right) || right.includes(left))) {
    score = Math.max(score, 60 + (20 * shortest) / longest);
  }

  const candidateWords = new Set(splitWords(candidate));
  const sharedLetters = [...new Set(splitWords(requested))]
    .filter((word) => word.length >= 4 && candidateWords.has(word))
    .reduce((total, word) => total + word.length, 0);
  if (sharedLetters > 0) {
    score = Math.max(score, 20 + (40 * sharedLetters) / longest);
  }

  return score;
}

function findSimilarNames(
  sourceFile: ts.SourceFile,
  declarations: FileDeclaration[],
  parts: string[]
): SymbolSuggestion[] {
  const requestedName = lastPart(parts);
  const ranked = new Map<string, { suggestion: SymbolSuggestion; score: number }>();

  for (const declaration of declarations) {
    if (declaration.local) {
      continue;
    }
    const score = scoreNameSimilarity(requestedName, declaration.name);
    const name = qualifiedNameOf(declaration);
    if (score <= 0 || ranked.has(name)) {
      continue;
    }
    ranked.set(name, {
      score,
      suggestion: { name, kind: declaration.kind, line: lineOf(sourceFile, declaration.anchorOffset) }
    });
  }

  return [...ranked.values()]
    .sort((left, right) => right.score - left.score || left.suggestion.line - right.suggestion.line)
    .slice(0, MAX_SIMILAR_NAMES)
    .map((entry) => entry.suggestion);
}

function findDeclarationsElsewhere(
  workspaceRoot: string,
  languageService: ts.LanguageService,
  requestFilePath: string,
  parts: string[]
): SymbolElsewhere[] {
  const requestedName = lastPart(parts);
  const owner = parts.length > 1 ? parts[parts.length - 2] : undefined;
  const program = languageService.getProgram();
  const found: Array<SymbolElsewhere & { ownerMatches: boolean }> = [];

  // Declaration files are left out of the search itself: a name such as `map` or
  // `create` would otherwise spend the whole result budget on lib and package typings.
  for (const item of languageService.getNavigateToItems(requestedName, 200, undefined, true)) {
    if (item.name !== requestedName || item.fileName === requestFilePath || isWithinNodeModules(item.fileName)) {
      continue;
    }
    const sourceFile = program?.getSourceFile(item.fileName);
    if (!sourceFile) {
      continue;
    }
    found.push({
      name: item.containerName ? `${item.containerName}.${item.name}` : item.name,
      kind: navigateToKindToString(item.kind),
      filePath: relative(workspaceRoot, item.fileName).replaceAll('\\', '/'),
      line: lineOf(sourceFile, item.textSpan.start),
      ownerMatches: owner !== undefined && item.containerName === owner
    });
  }

  return found
    .sort(
      (left, right) =>
        Number(right.ownerMatches) - Number(left.ownerMatches) ||
        left.filePath.localeCompare(right.filePath) ||
        left.line - right.line
    )
    .slice(0, MAX_DECLARED_ELSEWHERE)
    .map(({ name, kind, filePath, line }) => ({ name, kind, filePath, line }));
}

function createSymbolNotFoundError(params: {
  workspaceRoot: string;
  languageService: ts.LanguageService;
  sourceFile: ts.SourceFile;
  declarations: FileDeclaration[];
  symbol: string;
  reason: SymbolNotFoundResult['reason'];
}): SymbolNotFoundError {
  const parts = splitQualifiedName(params.symbol);
  const sourceFilePath = relative(params.workspaceRoot, params.sourceFile.fileName).replaceAll('\\', '/');
  const similarInFile = findSimilarNames(params.sourceFile, params.declarations, parts);
  const declaredElsewhere = findDeclarationsElsewhere(
    params.workspaceRoot,
    params.languageService,
    params.sourceFile.fileName,
    parts
  );

  const what =
    params.reason === 'symbol-not-in-file'
      ? `"${params.symbol}" is not declared or used in ${sourceFilePath}.`
      : `"${params.symbol}" is used in ${sourceFilePath}, but the type checker finds no declaration for it (an untyped or dynamically built member).`;
  const leads = [
    similarInFile.length > 0 ? 'a name from similarInFile' : undefined,
    declaredElsewhere.length > 0 ? 'a filePath from declaredElsewhere' : undefined
  ].filter((lead): lead is string => lead !== undefined);
  const next =
    leads.length > 0
      ? `Retry with ${leads.join(', or with ')}.`
      : 'getFileOutline lists what this file declares, and findSymbol searches the workspace by name.';

  return new SymbolNotFoundError({
    symbol: params.symbol,
    sourceFilePath,
    found: false,
    reason: params.reason,
    notice: `${what} ${next}`,
    similarInFile,
    declaredElsewhere
  });
}

type SymbolRequest = {
  workspaceRoot: string;
  symbol: string;
  resolvedFilePath: string;
  sourceFilePath: string;
  languageService: ts.LanguageService;
  requestSourceFile: ts.SourceFile;
  declarations: FileDeclaration[];
  anchor: SymbolAnchor;
  /** Present when the bare name fits several declarations of the file. */
  notice?: string;
};

/** The shared first step of every tool that takes `filePath` and `symbol`. */
function openSymbolRequest(workspaceRoot: string, filePath: string, symbol: string): SymbolRequest {
  const resolvedFilePath = resolveTargetFilePath(workspaceRoot, filePath);
  const languageService = createLanguageService(workspaceRoot, resolvedFilePath);
  const requestSourceFile = languageService.getProgram()?.getSourceFile(resolvedFilePath);
  if (!requestSourceFile) {
    throw new Error(`unable to read source file: ${filePath}`);
  }

  const declarations = collectFileDeclarations(requestSourceFile);
  const anchor = resolveSymbolAnchor(requestSourceFile, symbol, declarations);
  if (!anchor) {
    throw createSymbolNotFoundError({
      workspaceRoot,
      languageService,
      sourceFile: requestSourceFile,
      declarations,
      symbol,
      reason: 'symbol-not-in-file'
    });
  }

  return {
    workspaceRoot,
    symbol,
    resolvedFilePath,
    sourceFilePath: relative(workspaceRoot, resolvedFilePath).replaceAll('\\', '/'),
    languageService,
    requestSourceFile,
    declarations,
    anchor,
    notice: describeAmbiguity(requestSourceFile, symbol, anchor)
  };
}

/**
 * A name that is only used in the file, and that the type checker resolves to nothing
 * (a member of an `any`), has no definition and no references to report. Say so: an
 * empty list would read as "defined nowhere" or "used nowhere".
 */
function assertResolved(request: SymbolRequest, resultCount: number): void {
  if (resultCount > 0 || request.anchor.declaration) {
    return;
  }
  throw createSymbolNotFoundError({
    workspaceRoot: request.workspaceRoot,
    languageService: request.languageService,
    sourceFile: request.requestSourceFile,
    declarations: request.declarations,
    symbol: request.symbol,
    reason: 'definition-not-resolved'
  });
}

function withNotice(request: SymbolRequest): { notice?: string } {
  return request.notice === undefined ? {} : { notice: request.notice };
}

function isWithinNodeModules(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/');
  return normalized.includes('/node_modules/') || normalized.startsWith('node_modules/');
}

function isAmbientDeclarationFile(filePath: string): boolean {
  return filePath.replaceAll('\\', '/').toLowerCase().endsWith('.d.ts');
}

function resolveProjectContext(workspaceRoot: string): ProjectContext {
  const tsconfigPath = ts.findConfigFile(workspaceRoot, (fileName) => ts.sys.fileExists(fileName), 'tsconfig.json');

  if (!tsconfigPath) {
    return {
      projectFiles: collectCodeFiles(workspaceRoot),
      compilerOptions: DEFAULT_COMPILER_OPTIONS
    };
  }

  const configFile = ts.readConfigFile(tsconfigPath, (fileName) => ts.sys.readFile(fileName));
  if (configFile.error) {
    throw new Error(ts.formatDiagnostic(configFile.error, createMinimalHost()));
  }

  const parsedConfig = ts.parseJsonConfigFileContent(
    configFile.config,
    ts.sys,
    dirname(tsconfigPath),
    undefined,
    tsconfigPath
  );

  return {
    projectFiles: parsedConfig.fileNames,
    compilerOptions: {
      ...DEFAULT_COMPILER_OPTIONS,
      ...parsedConfig.options
    }
  };
}

function createLanguageService(workspaceRoot: string, targetFilePath: string): ts.LanguageService {
  const context = resolveProjectContext(workspaceRoot);
  const projectFiles = [...context.projectFiles];

  if (!projectFiles.includes(targetFilePath)) {
    projectFiles.push(targetFilePath);
  }

  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => projectFiles,
    getScriptVersion: () => '1',
    getScriptSnapshot: (fileName) => {
      if (!existsSync(fileName)) {
        return undefined;
      }
      return ts.ScriptSnapshot.fromString(readFileSync(fileName, 'utf8'));
    },
    getCurrentDirectory: () => workspaceRoot,
    getCompilationSettings: () => context.compilerOptions,
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
    fileExists: (fileName) => ts.sys.fileExists(fileName),
    readFile: (fileName) => ts.sys.readFile(fileName),
    readDirectory: (rootDir, extensions, excludes, includes, depth) =>
      ts.sys.readDirectory(rootDir, extensions, excludes, includes, depth),
    directoryExists: (directoryPath) => ts.sys.directoryExists(directoryPath),
    getDirectories: (directoryPath) => ts.sys.getDirectories(directoryPath)
  };

  return ts.createLanguageService(host, ts.createDocumentRegistry());
}

function createMinimalHost(): ts.FormatDiagnosticsHost {
  return {
    getCanonicalFileName: (fileName) => fileName,
    getCurrentDirectory: () => process.cwd(),
    getNewLine: () => '\n'
  };
}

function normalizeOutputLocation(workspaceRoot: string, location: SymbolLocation): SymbolLocation {
  return {
    ...location,
    filePath: relative(workspaceRoot, location.filePath).replaceAll('\\', '/')
  };
}

function toLineColumn(sourceFile: ts.SourceFile, position: number): { line: number; column: number } {
  const loc = sourceFile.getLineAndCharacterOfPosition(position);
  return {
    line: loc.line + 1,
    column: loc.character + 1
  };
}

function getTypeText(checker: ts.TypeChecker, node: ts.Node, explicitTypeNode?: ts.TypeNode): string {
  if (explicitTypeNode) {
    return explicitTypeNode.getText();
  }

  try {
    return checker.typeToString(checker.getTypeAtLocation(node));
  } catch {
    return 'unknown';
  }
}

function buildParametersSignature(node: ts.SignatureDeclaration, checker: ts.TypeChecker): string {
  return node.parameters
    .map((parameter) => {
      const name = parameter.name.getText();
      const type = getTypeText(checker, parameter, parameter.type);
      const optionalToken = parameter.questionToken ? '?' : '';
      const restToken = parameter.dotDotDotToken ? '...' : '';
      return `${restToken}${name}${optionalToken}: ${type}`;
    })
    .join(', ');
}

function resolveReturnTypeForSignatureNode(node: ts.SignatureDeclaration, checker: ts.TypeChecker): string {
  if (node.type) {
    return node.type.getText();
  }

  const declarationSignature = checker.getSignatureFromDeclaration(node);
  if (!declarationSignature) {
    return 'unknown';
  }

  return checker.typeToString(checker.getReturnTypeOfSignature(declarationSignature));
}

function buildOutlineSignature(node: ts.Node | undefined, checker: ts.TypeChecker, declarationKind: string): string | undefined {
  if (!node) {
    return undefined;
  }

  if (ts.isFunctionDeclaration(node)) {
    const name = node.name?.getText() ?? 'anonymous';
    const parameters = buildParametersSignature(node, checker);
    const returnType = resolveReturnTypeForSignatureNode(node, checker);
    return `function ${name}(${parameters}): ${returnType}`;
  }

  if (ts.isMethodDeclaration(node) || ts.isMethodSignature(node)) {
    const name = node.name.getText();
    const parameters = buildParametersSignature(node, checker);
    const returnType = resolveReturnTypeForSignatureNode(node, checker);
    return `method ${name}(${parameters}): ${returnType}`;
  }

  if (ts.isConstructorDeclaration(node)) {
    const parameters = buildParametersSignature(node, checker);
    return `constructor(${parameters})`;
  }

  if (ts.isGetAccessorDeclaration(node)) {
    return `getter ${node.name.getText()}(): ${resolveReturnTypeForSignatureNode(node, checker)}`;
  }

  if (ts.isSetAccessorDeclaration(node)) {
    return `setter ${node.name.getText()}(${buildParametersSignature(node, checker)})`;
  }

  if (ts.isPropertyAssignment(node)) {
    const value = unwrapExpression(node.initializer);
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
      const parameters = buildParametersSignature(value, checker);
      return `method ${node.name.getText()}(${parameters}): ${resolveReturnTypeForSignatureNode(value, checker)}`;
    }
    return `property ${node.name.getText()}: ${getTypeText(checker, node)}`;
  }

  if (ts.isModuleDeclaration(node)) {
    return `namespace ${node.name.getText()}`;
  }

  if (ts.isClassDeclaration(node)) {
    const className = node.name?.getText() ?? 'anonymous';
    return `class ${className}`;
  }

  if (ts.isInterfaceDeclaration(node)) {
    return `interface ${node.name.getText()}`;
  }

  if (ts.isTypeAliasDeclaration(node)) {
    return `type ${node.name.getText()} = ${node.type.getText()}`;
  }

  if (ts.isEnumDeclaration(node)) {
    return `enum ${node.name.getText()}`;
  }

  if (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertySignature(node) || ts.isParameter(node)) {
    const prefix = declarationKind === 'property' ? 'property' : declarationKind;
    return `${prefix} ${node.name.getText()}: ${getTypeText(checker, node, node.type)}`;
  }

  // Whatever else the navigation tree names: its first line, never a body.
  return `${declarationKind} ${(node.getText().split('\n')[0] ?? '').trimEnd()}`;
}

function cleanSignatureText(signature?: string): string | undefined {
  if (!signature) {
    return signature;
  }

  return signature.replaceAll(String.raw`\u003c`, '<').replaceAll(String.raw`\u003e`, '>');
}

function normalizeSymbolKindFilters(options?: { symbolKinds?: string[] }): Set<string> | null {
  const rawKinds = options?.symbolKinds;
  if (!rawKinds || rawKinds.length === 0) {
    return null;
  }

  const normalizedKinds = rawKinds.map((kind) => kind.trim().toLowerCase()).filter((kind) => kind.length > 0);
  if (normalizedKinds.length === 0) {
    return null;
  }

  return new Set(normalizedKinds);
}

/** An import binding. The navigation tree calls it `alias`, like a re-export. */
const IMPORT_KIND = 'import';

type OutlineContext = {
  sourceFile: ts.SourceFile;
  checker: ts.TypeChecker;
  allowedKinds: Set<string> | null;
  summaryOnly: boolean;
  /** Start and end of each import statement of the file. */
  importRanges: Array<[number, number]>;
  /** Import bindings left out because the caller named no kinds. */
  omittedImports: number;
};

function collectImportRanges(sourceFile: ts.SourceFile): Array<[number, number]> {
  return sourceFile.statements
    .filter((statement) => ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement))
    .map((statement) => [statement.getStart(sourceFile), statement.getEnd()]);
}

/**
 * Where an outline item is anchored: its name. A constructor and an unnamed default
 * export (`export default class { … }`) have none and are anchored on their first token.
 * Every other unnamed item is a callback, which is not something a caller looks up.
 */
function outlineAnchorPosition(item: ts.NavigationTree): number | undefined {
  if (item.nameSpan && item.nameSpan.start >= 0 && item.nameSpan.length > 0) {
    return item.nameSpan.start;
  }
  const isUnnamedDefault =
    item.text === 'default' &&
    (item.kind === ts.ScriptElementKind.classElement || item.kind === ts.ScriptElementKind.functionElement);
  return item.kind === ts.ScriptElementKind.constructorImplementationElement || isUnnamedDefault
    ? item.spans[0]?.start
    : undefined;
}

/** The object literal or class expression a variable or property is initialised with. */
function memberBearingValue(node: ts.Node | undefined): ts.ObjectLiteralExpression | ts.ClassExpression | undefined {
  if (!node || !(ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node))) {
    return undefined;
  }
  const value = node.initializer ? unwrapExpression(node.initializer) : undefined;
  return value && (ts.isObjectLiteralExpression(value) || ts.isClassExpression(value)) ? value : undefined;
}

/** A method, or an object literal that holds one at any depth (`{ api: { get() {} } }`). */
function carriesMethods(item: ts.NavigationTree, sourceFile: ts.SourceFile): boolean {
  if (item.kind === ts.ScriptElementKind.memberFunctionElement) {
    return true;
  }
  const position = outlineAnchorPosition(item);
  const value = position === undefined ? undefined : memberBearingValue(findBestDeclarationNode(sourceFile, position));
  return (
    value !== undefined &&
    ts.isObjectLiteralExpression(value) &&
    (item.childItems ?? []).some((child) => carriesMethods(child, sourceFile))
  );
}

/**
 * What an item lists under itself. A class lists every member and a namespace every
 * declaration, because that is where the code of such a file lives. An interface and an
 * object literal list their methods only: their data fields are read in one call with
 * getSymbolContent, and listing them would multiply the payload of a file of types.
 * Nothing is listed under a function: its locals are not what a caller navigates to.
 */
function outlineMembers(
  item: ts.NavigationTree,
  kind: string,
  node: ts.Node | undefined,
  sourceFile: ts.SourceFile
): readonly ts.NavigationTree[] {
  const children = item.childItems ?? [];
  const value = memberBearingValue(node);
  if (kind === 'class' || kind === 'module' || (value && ts.isClassExpression(value))) {
    return children;
  }
  if (kind === 'interface' || value) {
    return children.filter((child) => carriesMethods(child, sourceFile));
  }
  return [];
}

function collectOutlineItems(
  items: readonly ts.NavigationTree[],
  context: OutlineContext
): Record<string, FileOutlineItem[]> | undefined {
  // A Map, not an object: `constructor` is one of the kinds, and on a plain object that
  // key already names Object's own.
  const buckets = new Map<string, FileOutlineItem[]>();

  for (const item of items) {
    const position = outlineAnchorPosition(item);
    if (position === undefined) {
      continue;
    }

    const isImport =
      item.kind === ts.ScriptElementKind.alias && context.importRanges.some(([start, end]) => position >= start && position < end);
    const kind = isImport ? IMPORT_KIND : item.kind;
    const declarationNode = findBestDeclarationNode(context.sourceFile, position);
    const members = collectOutlineItems(outlineMembers(item, kind, declarationNode, context.sourceFile), context);

    const included = context.allowedKinds ? context.allowedKinds.has(kind.toLowerCase()) : !isImport;
    // A container of another kind is kept when it carries members that were asked for.
    if (!included && !members) {
      if (isImport && !context.allowedKinds) {
        context.omittedImports += 1;
      }
      continue;
    }

    const span = item.spans[0] ?? item.nameSpan ?? { start: position, length: 0 };
    const start = toLineColumn(context.sourceFile, span.start);
    const end = toLineColumn(context.sourceFile, span.start + span.length);
    const signature = context.summaryOnly
      ? undefined
      : cleanSignatureText(buildOutlineSignature(declarationNode, context.checker, kind));

    const bucket = buckets.get(kind) ?? [];
    bucket.push({
      name: item.text,
      startLine: start.line,
      startColumn: start.column,
      endLine: end.line,
      endColumn: end.column,
      ...(signature === undefined ? {} : { signature }),
      ...(members ? { members } : {})
    });
    buckets.set(kind, bucket);
  }

  if (buckets.size === 0) {
    return undefined;
  }

  for (const bucket of buckets.values()) {
    bucket.sort((left, right) => left.startLine - right.startLine || left.startColumn - right.startColumn);
  }
  return Object.fromEntries(buckets);
}

function resolveImplementationEntries(
  languageService: ts.LanguageService,
  sourceFilePath: string,
  offset: number
): readonly ts.ImplementationLocation[] {
  const directImplementations = languageService.getImplementationAtPosition(sourceFilePath, offset) ?? [];
  if (directImplementations.length > 0) {
    return directImplementations;
  }

  const definitions = languageService.getDefinitionAtPosition(sourceFilePath, offset) ?? [];
  const aggregated = new Map<string, ts.ImplementationLocation>();

  for (const definition of definitions) {
    const fromDefinition = languageService.getImplementationAtPosition(definition.fileName, definition.textSpan.start) ?? [];
    for (const implementation of fromDefinition) {
      const key = `${implementation.fileName}:${implementation.textSpan.start}:${implementation.textSpan.length}`;
      aggregated.set(key, implementation);
    }
  }

  return [...aggregated.values()];
}

function isDeclarationNode(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isVariableDeclaration(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    // Members and containers that are symbols in their own right. Without them a
    // namespace has no node of its own (and the whole file was returned for it), and an
    // interface member is answered with the whole interface.
    ts.isModuleDeclaration(node) ||
    ts.isMethodSignature(node) ||
    ts.isPropertySignature(node) ||
    ts.isEnumMember(node) ||
    ts.isPropertyAssignment(node) ||
    (ts.isParameter(node) && ts.isParameterPropertyDeclaration(node, node.parent))
  );
}

function findBestDeclarationNode(sourceFile: ts.SourceFile, position: number): ts.Node | undefined {
  let candidate: ts.Node | undefined;

  function visit(node: ts.Node): void {
    if (position < node.getFullStart() || position > node.getEnd()) {
      return;
    }

    if (isDeclarationNode(node)) {
      candidate = node;
    }

    node.forEachChild(visit);
  }

  visit(sourceFile);
  return candidate;
}

function resolveDependencyGraphOptions(options?: DependencyGraphOptions): {
  maxDepth: number;
  includeExternal: boolean;
  includeAssets: boolean;
} {
  const maxDepth =
    typeof options?.maxDepth === 'number' && Number.isFinite(options.maxDepth)
      ? Math.max(1, Math.floor(options.maxDepth))
      : 5;

  return {
    maxDepth,
    includeExternal: options?.includeExternal === true,
    includeAssets: options?.includeAssets ?? DEFAULT_INCLUDE_ASSETS
  };
}

function addEdge(
  edgeSet: Set<string>,
  edges: DependencyEdge[],
  from: string,
  to: string,
  kind: 'internal' | 'external'
): void {
  const edgeId = `${from}->${to}::${kind}`;
  if (edgeSet.has(edgeId)) {
    return;
  }

  edgeSet.add(edgeId);
  edges.push({ from, to, kind });
}

function handleInternalDependency(params: {
  workspaceRoot: string;
  currentRelativePath: string;
  internalTarget: string;
  dependencies: Set<string>;
  visited: Set<string>;
  queue: Array<{ absolutePath: string; depth: number }>;
  nextDepth: number;
  edgeSet: Set<string>;
  edges: DependencyEdge[];
}): void {
  const targetRelativePath = relative(params.workspaceRoot, params.internalTarget).replaceAll('\\', '/');
  params.dependencies.add(targetRelativePath);
  addEdge(params.edgeSet, params.edges, params.currentRelativePath, targetRelativePath, 'internal');

  if (params.visited.has(params.internalTarget)) {
    return;
  }

  params.visited.add(params.internalTarget);
  params.queue.push({ absolutePath: params.internalTarget, depth: params.nextDepth });
}

function handleExternalDependency(params: {
  includeExternal: boolean;
  specifier: string;
  currentRelativePath: string;
  externalDependencies: Set<string>;
  edgeSet: Set<string>;
  edges: DependencyEdge[];
}): void {
  if (!params.includeExternal) {
    return;
  }

  params.externalDependencies.add(params.specifier);
  addEdge(params.edgeSet, params.edges, params.currentRelativePath, params.specifier, 'external');
}

export interface SymbolResolutionOptions {
  includeNodeModules?: boolean;
  includeDeclarationFiles?: boolean;
}

function applyResolutionFilters(
  locations: SymbolLocation[],
  options: SymbolResolutionOptions | undefined
): SymbolLocation[] {
  const includeNodeModules = options?.includeNodeModules === true;
  const includeDeclarationFiles = options?.includeDeclarationFiles === true;

  if (includeNodeModules && includeDeclarationFiles) {
    return locations;
  }

  return locations.filter((location) => {
    if (!includeNodeModules && isWithinNodeModules(location.filePath)) {
      return false;
    }
    if (!includeDeclarationFiles && isAmbientDeclarationFile(location.filePath)) {
      return false;
    }
    return true;
  });
}

// Compact, AI-friendly output: group matches by file (the path is the heavy part, so it is
// written once per file, not once per occurrence) and render each position as the universal
// "line:col" string (1-based). Keeping the column means single-line/minified files stay
// unambiguous without any special-casing.
function groupSymbolLocations(locations: SymbolLocation[]): {
  count: number;
  byFile: Record<string, string[]>;
} {
  const byFile: Record<string, string[]> = {};
  for (const location of locations) {
    const positions = byFile[location.filePath] ?? (byFile[location.filePath] = []);
    positions.push(`${location.startLine}:${location.startColumn}`);
  }
  return { count: locations.length, byFile };
}

export function findDefinitionsBySymbol(
  workspaceRoot: string,
  filePath: string,
  symbol: string,
  options?: SymbolResolutionOptions
): SymbolQueryResult {
  const request = openSymbolRequest(workspaceRoot, filePath, symbol);
  const { resolvedFilePath, languageService } = request;
  const offset = request.anchor.offset;

  const definitions = languageService.getDefinitionAtPosition(resolvedFilePath, offset) ?? [];
  assertResolved(request, definitions.length);

  const rawLocations = definitions
    .map((definition) => {
      const sourceFile = languageService.getProgram()?.getSourceFile(definition.fileName);
      if (!sourceFile) {
        return undefined;
      }
      return toSymbolLocation(sourceFile, definition.textSpan);
    })
    .filter((value): value is SymbolLocation => Boolean(value))
    .map((location) => normalizeOutputLocation(workspaceRoot, location));

  return {
    symbol,
    sourceFilePath: request.sourceFilePath,
    ...groupSymbolLocations(applyResolutionFilters(rawLocations, options)),
    ...withNotice(request)
  };
}

export function findReferencesBySymbol(
  workspaceRoot: string,
  filePath: string,
  symbol: string,
  options?: SymbolResolutionOptions
): SymbolQueryResult {
  const request = openSymbolRequest(workspaceRoot, filePath, symbol);
  const { resolvedFilePath, languageService } = request;
  const offset = request.anchor.offset;

  const references = languageService.getReferencesAtPosition(resolvedFilePath, offset) ?? [];
  assertResolved(request, references.length);

  const rawLocations = references
    .map((reference) => {
      const sourceFile = languageService.getProgram()?.getSourceFile(reference.fileName);
      if (!sourceFile) {
        return undefined;
      }
      return toSymbolLocation(sourceFile, reference.textSpan);
    })
    .filter((value): value is SymbolLocation => Boolean(value))
    .map((location) => normalizeOutputLocation(workspaceRoot, location));

  return {
    symbol,
    sourceFilePath: request.sourceFilePath,
    ...groupSymbolLocations(applyResolutionFilters(rawLocations, options)),
    ...withNotice(request)
  };
}

export function findImplementationsBySymbol(
  workspaceRoot: string,
  filePath: string,
  symbol: string,
  options?: SymbolResolutionOptions
): SymbolQueryResult {
  const request = openSymbolRequest(workspaceRoot, filePath, symbol);
  const { resolvedFilePath, languageService } = request;
  const offset = request.anchor.offset;

  const implementations = resolveImplementationEntries(languageService, resolvedFilePath, offset);

  const rawLocations = implementations
    .map((implementation) => {
      const sourceFile = languageService.getProgram()?.getSourceFile(implementation.fileName);
      if (!sourceFile) {
        return undefined;
      }

      return toSymbolLocation(sourceFile, implementation.textSpan);
    })
    .filter((value): value is SymbolLocation => Boolean(value))
    .map((location) => normalizeOutputLocation(workspaceRoot, location));

  return {
    symbol,
    sourceFilePath: request.sourceFilePath,
    ...groupSymbolLocations(applyResolutionFilters(rawLocations, options)),
    ...withNotice(request)
  };
}

function toCallSite(sourceFile: ts.SourceFile, textSpan: ts.TextSpan): CallSite {
  const start = sourceFile.getLineAndCharacterOfPosition(textSpan.start);
  const end = sourceFile.getLineAndCharacterOfPosition(textSpan.start + textSpan.length);
  return {
    startLine: start.line + 1,
    startColumn: start.character + 1,
    endLine: end.line + 1,
    endColumn: end.character + 1
  };
}

function resolveCallHierarchyItem(
  languageService: ts.LanguageService,
  resolvedFilePath: string,
  offset: number
): ts.CallHierarchyItem | undefined {
  const item = languageService.prepareCallHierarchy(resolvedFilePath, offset);
  if (!item) {
    return undefined;
  }
  return Array.isArray(item) ? item[0] : item;
}

export function findCallersBySymbol(
  workspaceRoot: string,
  filePath: string,
  symbol: string
): FindCallersResult {
  const request = openSymbolRequest(workspaceRoot, filePath, symbol);
  const { resolvedFilePath, languageService } = request;
  const offset = request.anchor.offset;

  const { sourceFilePath } = request;
  const hierarchyItem = resolveCallHierarchyItem(languageService, resolvedFilePath, offset);
  if (!hierarchyItem) {
    return { symbol, sourceFilePath, callers: [], ...withNotice(request) };
  }

  const incomingCalls = languageService.provideCallHierarchyIncomingCalls(
    hierarchyItem.file,
    hierarchyItem.selectionSpan.start
  );

  const callers: CallerEntry[] = [];
  for (const incoming of incomingCalls) {
    const callerSourceFile = languageService.getProgram()?.getSourceFile(incoming.from.file);
    if (!callerSourceFile) {
      continue;
    }
    const callerFilePath = relative(workspaceRoot, incoming.from.file).replaceAll('\\', '/');
    for (const fromSpan of incoming.fromSpans) {
      callers.push({
        callerSymbol: incoming.from.name,
        filePath: callerFilePath,
        callSite: toCallSite(callerSourceFile, fromSpan)
      });
    }
  }

  return { symbol, sourceFilePath, callers, ...withNotice(request) };
}

export function findCalleesBySymbol(
  workspaceRoot: string,
  filePath: string,
  symbol: string
): FindCalleesResult {
  const request = openSymbolRequest(workspaceRoot, filePath, symbol);
  const { resolvedFilePath, languageService, requestSourceFile } = request;
  const offset = request.anchor.offset;

  const { sourceFilePath } = request;
  const hierarchyItem = resolveCallHierarchyItem(languageService, resolvedFilePath, offset);
  if (!hierarchyItem) {
    return { symbol, sourceFilePath, callees: [], ...withNotice(request) };
  }

  const outgoingCalls = languageService.provideCallHierarchyOutgoingCalls(
    hierarchyItem.file,
    hierarchyItem.selectionSpan.start
  );

  const callees: CalleeEntry[] = [];
  for (const outgoing of outgoingCalls) {
    const calleeFilePath = relative(workspaceRoot, outgoing.to.file).replaceAll('\\', '/');
    // fromSpans are the call-site spans inside the anchored source file.
    for (const fromSpan of outgoing.fromSpans) {
      callees.push({
        calleeSymbol: outgoing.to.name,
        filePath: calleeFilePath,
        callSite: toCallSite(requestSourceFile, fromSpan)
      });
    }
  }

  return { symbol, sourceFilePath, callees, ...withNotice(request) };
}

function navigateToKindToString(kind: string): string {
  return typeof kind === 'string' && kind.length > 0 ? kind : 'unknown';
}

export function findSymbolByName(workspaceRoot: string, symbol: string): FindSymbolResult {
  const context = resolveProjectContext(workspaceRoot);
  const seedFile = context.projectFiles.find((file) => SUPPORTED_EXTENSIONS.has(extname(file).toLowerCase()));
  if (!seedFile) {
    return { symbol, matches: [] };
  }

  const languageService = createLanguageService(workspaceRoot, seedFile);
  const navigateToItems = languageService.getNavigateToItems(symbol);

  // getNavigateToItems is fuzzy (substring/camelCase), so a query like "Foo" also pulls in
  // "FooBar", "getFoo", etc. Split exact-name hits from fuzzy ones and prefer the exact set;
  // fall back to fuzzy only when there is no exact match (so a partial query still returns
  // something instead of nothing). This makes "find a symbol by name" precise by default.
  const exactMatches: FindSymbolMatch[] = [];
  const fuzzyMatches: FindSymbolMatch[] = [];
  for (const item of navigateToItems) {
    const sourceFile = languageService.getProgram()?.getSourceFile(item.fileName);
    if (!sourceFile) {
      continue;
    }
    if (isWithinNodeModules(item.fileName) || isAmbientDeclarationFile(item.fileName)) {
      continue;
    }

    const start = toLineColumn(sourceFile, item.textSpan.start);
    const end = toLineColumn(sourceFile, item.textSpan.start + item.textSpan.length);

    const match: FindSymbolMatch = {
      name: item.name,
      kind: navigateToKindToString(item.kind),
      filePath: relative(workspaceRoot, item.fileName).replaceAll('\\', '/'),
      startLine: start.line,
      startColumn: start.column,
      endLine: end.line,
      endColumn: end.column,
      ...(item.containerName ? { containerName: item.containerName } : {})
    };

    if (item.name === symbol) {
      exactMatches.push(match);
    } else {
      fuzzyMatches.push(match);
    }
  }

  return { symbol, matches: exactMatches.length > 0 ? exactMatches : fuzzyMatches };
}

export function getFileOutline(
  workspaceRoot: string,
  filePath: string,
  options?: { symbolKinds?: string[]; summaryOnly?: boolean }
): FileOutlineResult {
  const resolvedFilePath = resolveTargetFilePath(workspaceRoot, filePath);
  const languageService = createLanguageService(workspaceRoot, resolvedFilePath);
  const navTree = languageService.getNavigationTree(resolvedFilePath);
  const program = languageService.getProgram();
  const sourceFile = program?.getSourceFile(resolvedFilePath);
  const checker = program?.getTypeChecker();

  if (!sourceFile || !checker) {
    throw new Error(`unable to read source file: ${filePath}`);
  }

  const context: OutlineContext = {
    sourceFile,
    checker,
    allowedKinds: normalizeSymbolKindFilters(options),
    summaryOnly: options?.summaryOnly === true,
    importRanges: collectImportRanges(sourceFile),
    omittedImports: 0
  };
  const symbolsByKind = collectOutlineItems(navTree.childItems ?? [], context) ?? {};

  return {
    filePath: relative(workspaceRoot, resolvedFilePath).replaceAll('\\', '/'),
    appliedKinds: context.allowedKinds ? [...context.allowedKinds] : [],
    symbolsByKind,
    ...(context.omittedImports > 0 ? { omittedImports: context.omittedImports } : {})
  };
}

export interface GetSymbolContentOptions {
  maxLines?: number;
}

const TRUNCATION_MARKER = '/* … truncated by getSymbolContent maxLines … */';

function truncateContent(
  content: string,
  maxLines: number
): { content: string; truncated: boolean; truncatedAtLine?: number } {
  if (!Number.isFinite(maxLines) || maxLines <= 0) {
    return { content, truncated: false };
  }

  const lines = content.split('\n');
  if (lines.length <= maxLines) {
    return { content, truncated: false };
  }

  const head = lines.slice(0, maxLines).join('\n');
  return {
    content: `${head}\n${TRUNCATION_MARKER}`,
    truncated: true,
    truncatedAtLine: maxLines
  };
}

/** The declaration `getSymbolContent` returns: the one in the file, or the one an import leads to. */
function locateDeclaration(request: SymbolRequest): { sourceFile: ts.SourceFile; node: ts.Node } {
  const declaration = request.anchor.declaration;
  // Declared in the requested file: that node is the answer. Only an import or a
  // re-export has to be followed to the file that really declares the symbol.
  if (declaration && declaration.kind !== IMPORT_KIND && declaration.kind !== 'alias') {
    return { sourceFile: request.requestSourceFile, node: declaration.node };
  }

  const { languageService } = request;
  const definition = (languageService.getDefinitionAtPosition(request.resolvedFilePath, request.anchor.offset) ?? [])[0];
  const sourceFile = definition ? languageService.getProgram()?.getSourceFile(definition.fileName) : undefined;
  if (!definition || !sourceFile) {
    throw createSymbolNotFoundError({
      workspaceRoot: request.workspaceRoot,
      languageService,
      sourceFile: request.requestSourceFile,
      declarations: request.declarations,
      symbol: request.symbol,
      reason: 'definition-not-resolved'
    });
  }

  return { sourceFile, node: findBestDeclarationNode(sourceFile, definition.textSpan.start) ?? sourceFile };
}

export function getSymbolContent(
  workspaceRoot: string,
  filePath: string,
  symbol: string,
  options?: GetSymbolContentOptions
): SymbolContentResult {
  const request = openSymbolRequest(workspaceRoot, filePath, symbol);
  const { sourceFile, node } = locateDeclaration(request);

  const start = toLineColumn(sourceFile, node.getStart(sourceFile));
  const end = toLineColumn(sourceFile, node.getEnd());

  const rawContent = node.getText(sourceFile);
  const maxLines = typeof options?.maxLines === 'number' ? options.maxLines : undefined;
  const { content, truncated, truncatedAtLine } =
    typeof maxLines === 'number' ? truncateContent(rawContent, maxLines) : { content: rawContent, truncated: false };

  return {
    symbol,
    sourceFilePath: request.sourceFilePath,
    declarationFilePath: relative(workspaceRoot, sourceFile.fileName).replaceAll('\\', '/'),
    startLine: start.line,
    startColumn: start.column,
    endLine: end.line,
    endColumn: end.column,
    content,
    truncated,
    ...(truncatedAtLine === undefined ? {} : { truncatedAtLine }),
    ...withNotice(request)
  };
}

export interface DependencyGraphOptions {
  maxDepth?: number;
  includeExternal?: boolean;
  /**
   * Follow imports of non-code files (stylesheets, icons, JSON…). They are resolved by
   * exact filename and never parsed, so they appear as leaves of the graph.
   */
  includeAssets?: boolean;
}

export function getDependencyGraph(
  workspaceRoot: string,
  filePath: string,
  options?: DependencyGraphOptions
): DependencyGraphResult {
  const resolvedFilePath = resolveTargetFilePath(workspaceRoot, filePath);
  const normalizedRootFilePath = relative(workspaceRoot, resolvedFilePath).replaceAll('\\', '/');

  const { maxDepth, includeExternal, includeAssets } = resolveDependencyGraphOptions(options);
  // Relative, alias, package and workspace-package specifiers, resolved as `tsc` would
  // from the nearest tsconfig/jsconfig. Packages and node builtins are external;
  // anything that names a file and does not find one is reported, never dropped.
  const importResolver = createImportResolver(workspaceRoot);
  const unresolved = createUnresolvedCollector(DEPENDENCY_GRAPH_UNRESOLVED_LIMIT);

  // An asset is a leaf by definition — nothing is ever read out of one. Asked for the
  // graph OF an asset, the honest answer is an empty one; parsing a `.md` whose fenced
  // examples contain import statements would invent edges that do not exist.
  if (isAssetPath(resolvedFilePath)) {
    return {
      rootFilePath: normalizedRootFilePath,
      maxDepth,
      dependencies: [],
      externalDependencies: [],
      edges: [],
      unresolved: [],
      unresolvedCount: 0
    };
  }

  const queue: Array<{ absolutePath: string; depth: number }> = [{ absolutePath: resolvedFilePath, depth: 0 }];
  const visited = new Set<string>([resolvedFilePath]);
  const dependencies = new Set<string>();
  const externalDependencies = new Set<string>();
  const edgeSet = new Set<string>();
  const edges: DependencyEdge[] = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) {
      continue;
    }

    if (current.depth >= maxDepth) {
      continue;
    }

    // The same extractor `impactedFiles` uses — through the same per-file parse cache,
    // so the two tools cannot disagree about which imports a file has and neither pays
    // for a parse the other already did.
    const facts = getModuleFacts(workspaceRoot, current.absolutePath);
    const currentRelativePath = relative(workspaceRoot, current.absolutePath).replaceAll('\\', '/');
    const nextDepth = current.depth + 1;

    for (const { specifier } of facts.imports) {
      const resolution = importResolver.resolveModule(current.absolutePath, specifier);

      if (resolution.kind === 'asset') {
        if (includeAssets) {
          // A dependency, and a leaf: recorded as an edge but never expanded.
          const assetRelativePath = relative(workspaceRoot, resolution.filePath).replaceAll('\\', '/');
          dependencies.add(assetRelativePath);
          addEdge(edgeSet, edges, currentRelativePath, assetRelativePath, 'internal');
        }
        continue;
      }

      if (resolution.kind === 'unresolved') {
        // With assets excluded the caller asked for a code graph, so an asset import the
        // graph did not follow is not a gap in the answer they asked for.
        if (includeAssets || !isAssetSpecifier(specifier)) {
          unresolved.add(currentRelativePath, specifier, resolution.reason);
        }
        continue;
      }

      if (resolution.kind === 'external') {
        handleExternalDependency({
          includeExternal,
          specifier,
          currentRelativePath,
          externalDependencies,
          edgeSet,
          edges
        });
        continue;
      }

      handleInternalDependency({
        workspaceRoot,
        currentRelativePath,
        internalTarget: resolution.filePath,
        dependencies,
        visited,
        queue,
        nextDepth,
        edgeSet,
        edges
      });
    }

    for (const dynamicSpecifier of facts.dynamicSpecifiers) {
      unresolved.add(currentRelativePath, dynamicSpecifier, 'dynamic-specifier');
    }
  }

  dependencies.delete(normalizedRootFilePath);

  return {
    rootFilePath: normalizedRootFilePath,
    maxDepth,
    dependencies: [...dependencies].sort((left, right) => left.localeCompare(right)),
    externalDependencies: [...externalDependencies].sort((left, right) => left.localeCompare(right)),
    edges,
    unresolved: unresolved.sample,
    unresolvedCount: unresolved.count
  };
}
