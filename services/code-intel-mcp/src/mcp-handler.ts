import {
  isToolName,
  type JsonRpcError,
  type JsonRpcId,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type ToolDescriptor,
  type ToolOptionDescriptor,
  type ToolName,
  type ToolResponse
} from './contracts.ts';
import { createToolsDescribePayload } from './health-handler.ts';
import { createToolPayload, createToolRequestFromBody, createFindDuplicatesPayload } from './tool-handler.ts';
import { HttpError } from './server-utils.ts';
import { logger } from './logger.ts';

export type McpPostResponse = {
  statusCode: number;
  payload?: JsonRpcResponse;
  requestBody: unknown;
  skipResponse: boolean;
};

// Surfaced by MCP clients that read `initialize.instructions` and inject it into the
// model's context — this is how code-intel earns default usage WITHOUT any consumer-side
// AGENTS.md/CLAUDE.md forcing. Routes symbol-level intents to the precise tool and tells
// the model why it beats reflexive Grep/Read (precise file:line results, no whole-file reads).
const CODE_INTEL_USAGE_INSTRUCTIONS = [
  'code-intel gives you type-aware code intelligence for TypeScript/JavaScript.',
  'Prefer it over Grep/Glob/Read for any symbol-level task — it returns precise file:line results',
  'and the exact symbol body, so you avoid grep noise and reading whole files (large context savings).',
  '',
  'Route by intent:',
  '- you know a name but not its file -> findSymbol first, then the tools below with the file it returns',
  '- "where is X used / all usages / call sites" -> findReferences (type-checked, no false hits in comments/strings)',
  '- "where is X defined / declared / go to definition" -> findDefinitions',
  '- the full body of one function/class/type -> getSymbolContent (not Read of the whole file)',
  "- a file's structure, or the name of a class member, before a targeted read -> getFileOutline",
  '- who implements an interface/abstract/port -> findImplementations',
  '- what a file imports / coupling -> dependencyGraph; blast radius of changed files -> impactedFiles',
  '',
  'The tools that take filePath and symbol accept `Class.method`. When the file has no such symbol they',
  'answer `found: false`: that is not a failure. Retry with a name from `similarInFile` or a file from',
  '`declaredElsewhere` instead of falling back to Grep or Read.',
  '',
  'Use searchText or Grep only for non-symbol text (string literals, comments, config keys, TODOs).',
  'searchText matches literal text first and runs a regex only when that finds nothing; read `mode` and',
  '`notice` in its result before concluding that something is absent.'
].join('\n');

function createJsonRpcError(code: number, message: string, id: JsonRpcId = null, data?: unknown): JsonRpcResponse {
  const error: JsonRpcError = { code, message };
  if (data === undefined) {
    return {
      jsonrpc: '2.0',
      id,
      error
    };
  }

  error.data = data;
  return {
    jsonrpc: '2.0',
    id,
    error
  };
}

function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return candidate.jsonrpc === '2.0' && typeof candidate.method === 'string';
}

function createOptionInputSchema(descriptor: ToolOptionDescriptor): Record<string, unknown> {
  const optionSchema: Record<string, unknown> = {
    type: descriptor.type,
    description: descriptor.description
  };

  if (descriptor.type === 'array' && descriptor.items) {
    optionSchema.items = descriptor.items;
  }

  if (descriptor.type === 'object' && descriptor.additionalProperties) {
    optionSchema.additionalProperties = descriptor.additionalProperties;
  }

  if (descriptor.default !== undefined) {
    optionSchema.default = descriptor.default;
  }

  return optionSchema;
}

function createMcpToolInputSchema(tool: ToolDescriptor, hasStartupWorkspaceRoot: boolean): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  // A server started with a workspace root applies it to every call, so the schema must
  // not make a caller send one: a validating client would otherwise reject the very call
  // the README asks for.
  const required = tool.requiredRequestFields.filter(
    (field) => field !== 'options' && !(field === 'workspaceRoot' && hasStartupWorkspaceRoot)
  );

  if (tool.requiredRequestFields.includes('workspaceRoot')) {
    properties.workspaceRoot = {
      type: 'string',
      description: hasStartupWorkspaceRoot
        ? 'Leave out: the server uses the workspace root it was started with. Only for another root the server was configured to allow (absolute path).'
        : 'Absolute workspace path where the tool runs. Required: this server was started without a workspace root.'
    };
  }

  if (tool.requiredRequestFields.includes('query')) {
    properties.query = {
      type: 'string',
      description: 'Query string or structural pattern depending on the tool.'
    };
  }

  if (tool.requiredRequestFields.includes('symbol')) {
    properties.symbol = {
      type: 'string',
      description: tool.requiredRequestFields.includes('filePath')
        ? 'Name of a symbol declared or used in filePath. `Class.method` (or `namespace.fn`, `object.method`) picks a member.'
        : 'Symbol name to look up across the workspace.'
    };
  }

  if (tool.requiredRequestFields.includes('filePath')) {
    properties.filePath = {
      type: 'string',
      description: 'File path relative to the workspace root.'
    };
  }

  if (tool.options) {
    const optionProperties: Record<string, unknown> = {};
    for (const [optionName, descriptor] of Object.entries(tool.options)) {
      optionProperties[optionName] = createOptionInputSchema(descriptor);
    }

    properties.options = {
      type: 'object',
      additionalProperties: false,
      properties: optionProperties,
      required: Object.entries(tool.options)
        .filter(([, descriptor]) => descriptor.required)
        .map(([optionName]) => optionName)
    };
  }

  return {
    type: 'object',
    additionalProperties: false,
    properties,
    required
  };
}

export function createMcpToolsListPayload(startupWorkspaceRoot?: string): {
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
} {
  const hasStartupWorkspaceRoot = typeof startupWorkspaceRoot === 'string' && startupWorkspaceRoot.length > 0;
  const describePayload = createToolsDescribePayload();
  const tools = describePayload.tools
    .filter((tool) => tool.name !== 'health')
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: createMcpToolInputSchema(tool, hasStartupWorkspaceRoot)
    }));

  return { tools };
}

function createMcpNotificationResponse(requestBody: unknown): McpPostResponse {
  return {
    statusCode: 204,
    payload: undefined,
    requestBody,
    skipResponse: true
  };
}

function createMcpSuccessResponse(id: JsonRpcId, requestBody: unknown, result: unknown): McpPostResponse {
  return {
    statusCode: 200,
    payload: {
      jsonrpc: '2.0',
      id,
      result
    },
    requestBody,
    skipResponse: false
  };
}

function createMcpErrorResponse(
  statusCode: number,
  code: number,
  message: string,
  requestBody: unknown,
  id: JsonRpcId = null
): McpPostResponse {
  return {
    statusCode,
    payload: createJsonRpcError(code, message, id),
    requestBody,
    skipResponse: false
  };
}

export async function executeToolByName(
  tool: ToolName,
  body: unknown,
  startupWorkspaceRoot?: string
): Promise<{ payload: ToolResponse; requestBody: unknown }> {
  if (tool === 'findDuplicates') {
    const duplicatesPayload = await createFindDuplicatesPayload(body, startupWorkspaceRoot);
    return {
      payload: duplicatesPayload,
      requestBody: body
    };
  }

  const toolRequest = createToolRequestFromBody(body, startupWorkspaceRoot);
  if (!toolRequest) {
    throw new HttpError(
      400,
      'invalid tool request body: workspaceRoot is required in body or via CODE_INTEL_WORKSPACE_ROOT/--workspaceRoot',
      'WORKSPACE_ROOT_REQUIRED'
    );
  }

  return {
    payload: createToolPayload(tool, toolRequest),
    requestBody: body
  };
}

async function processMcpToolCall(
  requestBody: JsonRpcRequest,
  id: JsonRpcId,
  startupWorkspaceRoot?: string
): Promise<McpPostResponse> {
  const params = requestBody.params;
  if (!params || typeof params !== 'object') {
    return createMcpErrorResponse(400, -32602, 'Invalid params', requestBody, id);
  }

  const name = (params as { name?: unknown }).name;
  const args = (params as { arguments?: unknown }).arguments;

  if (typeof name !== 'string' || !isToolName(name)) {
    return createMcpErrorResponse(400, -32602, 'Invalid params: unknown tool name', requestBody, id);
  }

  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
    return createMcpErrorResponse(400, -32602, 'Invalid params: arguments must be an object', requestBody, id);
  }

  try {
    const toolExecution = await executeToolByName(name, args ?? {}, startupWorkspaceRoot);
    const toolPayload = toolExecution.payload;
    const text = toolPayload.ok
      ? JSON.stringify(toolPayload.data)
      : JSON.stringify({ error: toolPayload.error, data: toolPayload.data });

    return createMcpSuccessResponse(id, requestBody, {
      content: [{ type: 'text', text }],
      structuredContent: toolPayload.data,
      isError: !toolPayload.ok
    });
  } catch (error) {
    if (error instanceof HttpError) {
      return createMcpErrorResponse(error.statusCode, -32602, error.message, requestBody, id);
    }

    const message = error instanceof Error ? error.message : String(error);
    logger.error('mcp tool execution failed', {
      tool: name,
      message,
      stack: error instanceof Error ? error.stack : undefined
    });
    return createMcpErrorResponse(500, -32603, `Internal error: ${message}`, requestBody, id);
  }
}

async function dispatchMcpMethod(requestBody: JsonRpcRequest, startupWorkspaceRoot?: string): Promise<McpPostResponse> {
  const id = requestBody.id ?? null;
  const isNotification = requestBody.id === undefined;

  if (requestBody.method === 'notifications/initialized') {
    return createMcpNotificationResponse(requestBody);
  }

  if (requestBody.method === 'initialize') {
    if (isNotification) {
      return createMcpNotificationResponse(requestBody);
    }

    return createMcpSuccessResponse(id, requestBody, {
      protocolVersion: '2024-11-05',
      serverInfo: {
        name: 'code-intel-mcp',
        version: '0.1.0'
      },
      capabilities: {
        tools: {
          listChanged: false
        }
      },
      instructions: CODE_INTEL_USAGE_INSTRUCTIONS
    });
  }

  if (requestBody.method === 'tools/list') {
    if (isNotification) {
      return createMcpNotificationResponse(requestBody);
    }

    return createMcpSuccessResponse(id, requestBody, createMcpToolsListPayload(startupWorkspaceRoot));
  }

  if (requestBody.method !== 'tools/call') {
    if (isNotification) {
      return createMcpNotificationResponse(requestBody);
    }

    return createMcpErrorResponse(404, -32601, 'Method not found', requestBody, id);
  }

  if (isNotification) {
    return createMcpNotificationResponse(requestBody);
  }

  return processMcpToolCall(requestBody, id, startupWorkspaceRoot);
}

export async function processMcpPostRequest(
  requestBody: unknown,
  startupWorkspaceRoot?: string
): Promise<McpPostResponse> {
  if (Array.isArray(requestBody)) {
    return createMcpErrorResponse(400, -32600, 'Batch requests are not supported', requestBody);
  }

  if (!isJsonRpcRequest(requestBody)) {
    return createMcpErrorResponse(400, -32600, 'Invalid Request', requestBody);
  }

  return dispatchMcpMethod(requestBody, startupWorkspaceRoot);
}
