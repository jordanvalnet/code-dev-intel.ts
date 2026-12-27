import { z } from 'zod';

export interface ToolRequest {
  workspaceRoot: string;
  query?: string;
  symbol?: string;
  filePath?: string;
  options?: Record<string, unknown>;
}

export interface ToolResponse<T = unknown> {
  ok: boolean;
  tool: ToolName;
  data: T;
  error?: string;
}

export type DuplicateMode = 'fast' | 'balanced' | 'strict';
export type DuplicateKind = 'type1' | 'type2' | 'type3';
export type DuplicateSuggestedAction = 'extract-function' | 'shared-util' | 'review';
export type DuplicateOutputFormat = 'json' | 'markdown';

export interface FindDuplicatesRequest {
  workspaceRoot: string;
  paths?: string[];
  exclude?: string[];
  minLines?: number;
  minTokens?: number;
  minSimilarity?: number;
  maxGroups?: number;
  includeIntraFile?: boolean;
  mode?: DuplicateMode;
  sinceGitRef?: string;
  outputFormat?: DuplicateOutputFormat;
}

export interface DuplicateOccurrence {
  filePath: string;
  startLine: number;
  endLine: number;
  startColumn?: number;
  endColumn?: number;
  symbolName?: string;
  snippetPreview: string;
}

export interface DuplicateGroup {
  groupId: string;
  fingerprint: string;
  kind: DuplicateKind;
  similarity: number;
  occurrences: DuplicateOccurrence[];
  metrics: {
    linesPerOccurrence: number;
    tokenCount: number;
    occurrenceCount: number;
    estimatedDupLines: number;
    impactScore: number;
  };
  suggestedAction: DuplicateSuggestedAction;
}

export interface FindDuplicatesSummary {
  scannedFiles: number;
  candidateWindows: number;
  groupsFound: number;
  durationMs: number;
  mode: DuplicateMode;
  peakMemoryMb: number;
  truncated: boolean;
}

export interface FindDuplicatesResult {
  groups: DuplicateGroup[];
  summary: FindDuplicatesSummary;
  markdownReport?: string;
}

export interface SymbolLocation {
  filePath: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

/** A name declared in the requested file that is close to the one asked for. */
export interface SymbolSuggestion {
  /** Qualified when it is a member (`Repo.findByCustomer`); pass it back as `symbol`. */
  name: string;
  kind: string;
  line: number;
}

/** A declaration of the requested name in another file of the workspace. */
export interface SymbolElsewhere {
  /** Qualified with its container when it has one. */
  name: string;
  kind: string;
  filePath: string;
  line: number;
}

/**
 * What the tools that take `filePath` and `symbol` answer when the file does not have
 * that symbol. It is a result, not an error: the caller asked for the wrong name or the
 * wrong file, and this says which names and which files would work.
 */
export interface SymbolNotFoundResult {
  symbol: string;
  sourceFilePath: string;
  found: false;
  /**
   * `symbol-not-in-file`: nothing in the file is declared or used under that name.
   * `definition-not-resolved`: the name is used there, but the type checker resolves it
   * to no declaration (a member of an `any`, a dynamically built property).
   */
  reason: 'symbol-not-in-file' | 'definition-not-resolved';
  /** The same thing in one sentence, with what to do next. */
  notice: string;
  similarInFile: SymbolSuggestion[];
  declaredElsewhere: SymbolElsewhere[];
}

export interface SymbolQueryResult {
  symbol: string;
  sourceFilePath: string;
  /** Total number of matches across all files. */
  count: number;
  /** Matches grouped by file to avoid repeating the path. Each value is a list of `"line:col"` positions (1-based), e.g. `{ "src/a.ts": ["26:5", "88:5"] }`. The column is always present, so single-line / minified files are unambiguous. */
  byFile: Record<string, string[]>;
  /** Present when `symbol` fits several declarations of the file: says which one this answer is for. */
  notice?: string;
}

export interface CallSite {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface CallerEntry {
  callerSymbol: string;
  filePath: string;
  callSite: CallSite;
}

export interface FindCallersResult {
  symbol: string;
  sourceFilePath: string;
  callers: CallerEntry[];
  /** Present when `symbol` fits several declarations of the file: says which one this answer is for. */
  notice?: string;
}

export interface CalleeEntry {
  calleeSymbol: string;
  filePath: string;
  callSite: CallSite;
}

export interface FindCalleesResult {
  symbol: string;
  sourceFilePath: string;
  callees: CalleeEntry[];
  /** Present when `symbol` fits several declarations of the file: says which one this answer is for. */
  notice?: string;
}

export interface FindSymbolMatch {
  name: string;
  kind: string;
  filePath: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  containerName?: string;
}

export interface FindSymbolResult {
  symbol: string;
  matches: FindSymbolMatch[];
}

export interface FileOutlineItem {
  name: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  signature?: string;
  /**
   * What the item contains, grouped by kind like `symbolsByKind`: every member of a
   * class, every declaration of a namespace, the methods of an interface or of an object
   * literal.
   */
  members?: Record<string, FileOutlineItem[]>;
}

export interface FileOutlineResult {
  filePath: string;
  appliedKinds: string[];
  symbolsByKind: Record<string, FileOutlineItem[]>;
  /** Import bindings left out because no `symbolKinds` was given; `symbolKinds: ["import"]` lists them. */
  omittedImports?: number;
}

export interface SymbolContentResult {
  symbol: string;
  sourceFilePath: string;
  declarationFilePath: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  content: string;
  truncated: boolean;
  truncatedAtLine?: number;
  /** Present when `symbol` fits several declarations of the file: says which one this answer is for. */
  notice?: string;
}

export interface DependencyEdge {
  from: string;
  to: string;
  kind: 'internal' | 'external';
}

/**
 * Why a specifier produced no edge. Packages and node builtins are NOT unresolved —
 * they are external dependencies — so every entry here is something the answer is
 * missing: a file that should exist and does not (`not-found`), a file that does exist
 * but of a kind this graph does not follow, such as a `.vue` or `.wasm` module
 * (`unsupported-file-type`), a target the workspace boundary rules out
 * (`outside-workspace`), or a specifier no static analysis can name
 * (`dynamic-specifier`, e.g. ``import(`./locales/${lang}`)``).
 */
export type UnresolvedReason =
  | 'not-found'
  | 'unsupported-file-type'
  | 'outside-workspace'
  | 'dynamic-specifier';

export interface UnresolvedDependency {
  /** Workspace-relative path of the file the specifier is written in. */
  from: string;
  /** The specifier as written; for a non-literal `import()`/`require()`, its source text. */
  specifier: string;
  reason: UnresolvedReason;
}

export interface DependencyGraphResult {
  rootFilePath: string;
  maxDepth: number;
  dependencies: string[];
  externalDependencies: string[];
  edges: DependencyEdge[];
  /** Distinct specifiers this graph could not follow, capped; `unresolvedCount` has the total. */
  unresolved: UnresolvedDependency[];
  unresolvedCount: number;
}

export interface ImpactedFilesResult {
  impactedFiles: string[];
  count: number;
  /**
   * Distinct specifiers the workspace graph could not follow. Each one is a possible
   * missing importer, so a non-zero count means this impact set may be incomplete.
   */
  unresolvedCount: number;
  unresolvedSample: UnresolvedDependency[];
}

export interface StructMatch {
  filePath: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  snippet: string;
}

export interface StructSearchResult {
  pattern: string;
  language: string;
  matches: StructMatch[];
  engineFallbackReason?: string;
}

export interface TextMatch {
  filePath: string;
  line: number;
  column: number;
  snippet: string;
}

export interface TextSearchResult {
  query: string;
  engine: 'ripgrep' | 'node-fallback';
  /** How `query` was matched: as a literal string, or as a ripgrep (Rust) regular expression. */
  mode: 'literal' | 'regex';
  matches: TextMatch[];
  engineFallbackReason?: string;
  /** Anything about how the search ran that the caller should know before trusting the matches, or their absence. */
  notice?: string;
}

export interface HealthResponse {
  ok: true;
  status: 'up';
  tools: ToolName[];
  discovery: {
    toolsDescribePath: '/tools/describe';
    jsonRpcPath: '/mcp';
    mcpEquivalentMethod: 'tools/list';
  };
}

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcError;
}

export type JsonSchemaPrimitiveType = 'string' | 'number' | 'boolean';

export interface ToolOptionDescriptor {
  type: JsonSchemaPrimitiveType | 'array' | 'object';
  items?: {
    type: JsonSchemaPrimitiveType;
  };
  /**
   * Value shape of an `object` option used as an open map (`{ "src/a.ts": ["Foo"] }`).
   * The MCP input schema is generated with `additionalProperties: false`, so an option
   * a description tells the model to send must declare its shape here or a validating
   * client will reject the very call the description asked for.
   */
  additionalProperties?: {
    type: JsonSchemaPrimitiveType | 'array';
    items?: {
      type: JsonSchemaPrimitiveType;
    };
  };
  required: boolean;
  default?: string | number | boolean | string[];
  description: string;
}

export interface ToolDescriptor {
  name: ToolName;
  endpoint: string;
  description: string;
  requiredRequestFields: Array<'workspaceRoot' | 'query' | 'symbol' | 'filePath' | 'options'>;
  options?: Record<string, ToolOptionDescriptor>;
}

export interface ToolsDescribeResponse {
  ok: true;
  standard: {
    protocol: 'model-context-protocol';
    equivalentMethod: 'tools/list';
  };
  tools: ToolDescriptor[];
}

export const TOOL_NAMES = [
  'findSymbol',
  'findDefinitions',
  'findReferences',
  'findImplementations',
  'getFileOutline',
  'getSymbolContent',
  'dependencyGraph',
  'findCallers',
  'findCallees',
  'searchStruct',
  'searchText',
  'findDuplicates',
  'impactedFiles',
  'health'
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export function isToolName(value: string): value is ToolName {
  return TOOL_NAMES.includes(value as ToolName);
}

const ToolOptionsSchema = z.record(z.string(), z.unknown());

export const ToolRequestBodySchema = z
  .object({
    workspaceRoot: z.string().trim().min(1).optional(),
    query: z.string().optional(),
    symbol: z.string().optional(),
    filePath: z.string().optional(),
    options: ToolOptionsSchema.optional()
  })
  .strict();

export type ToolRequestBody = z.infer<typeof ToolRequestBodySchema>;

export const FindDuplicatesRequestSchema = z
  .object({
    workspaceRoot: z.string().trim().min(1).optional(),
    paths: z.array(z.string().trim().min(1)).optional(),
    exclude: z.array(z.string().trim().min(1)).optional(),
    minLines: z.number().int().min(1).max(200).optional(),
    minTokens: z.number().int().min(1).max(5000).optional(),
    minSimilarity: z.number().min(0).max(1).optional(),
    maxGroups: z.number().int().min(1).max(1000).optional(),
    includeIntraFile: z.boolean().optional(),
    mode: z.enum(['fast', 'balanced', 'strict']).optional(),
    sinceGitRef: z
      .string()
      .trim()
      .min(1)
      .refine((value) => !value.startsWith('-'), { message: 'sinceGitRef must be a git revision, not an option' })
      .optional(),
    outputFormat: z.enum(['json', 'markdown']).optional()
  })
  .strict();

export type FindDuplicatesRequestBody = z.infer<typeof FindDuplicatesRequestSchema>;
