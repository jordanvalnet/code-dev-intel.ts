import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startMcpSkeletonServer } from '../../../services/code-intel-mcp/src/server.ts';
import * as astGrepService from '../../../services/code-intel-mcp/src/ast-grep-service.ts';
import * as textSearchService from '../../../services/code-intel-mcp/src/search-text-service.ts';
import { DEFAULT_INCLUDE_ASSETS } from '../../../services/indexer/src/asset-modules.ts';

let runningServer: Server | undefined;

async function startServer(
  defaultWorkspaceRoot?: string
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = startMcpSkeletonServer(0, defaultWorkspaceRoot);
  runningServer = server;

  await new Promise<void>((resolveReady) => {
    server.once('listening', () => resolveReady());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('invalid server address');
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => {
          if (error) {
            rejectClose(error);
            return;
          }
          resolveClose();
        });
      })
  };
}

afterEach(async () => {
  if (!runningServer) {
    delete process.env.CODE_INTEL_HOST;
    delete process.env.CODE_INTEL_API_KEY;
    return;
  }

  await new Promise<void>((resolveClose) => {
    runningServer?.close(() => resolveClose());
  });

  runningServer = undefined;
  delete process.env.CODE_INTEL_HOST;
  delete process.env.CODE_INTEL_API_KEY;
});

describe('mcp skeleton server', () => {
  it('rejects unknown fields in request body with HTTP 400', async () => {
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const response = await fetch(`${baseUrl}/tools/searchText`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        query: 'buildGreeting',
        unexpectedField: 'nope'
      })
    });

    const json = (await response.json()) as { ok: boolean; error: string };

    expect(response.status).toBe(400);
    expect(json.ok).toBe(false);
    expect(json.error).toBe('invalid tool request body');

    await close();
    runningServer = undefined;
  });

  it('rejects workspaceRoot outside configured default root', async () => {
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');
    const outsideRoot = mkdtempSync(join(tmpdir(), 'dev-intel-outside-root-'));
    const { baseUrl, close } = await startServer(workspaceRoot);

    const response = await fetch(`${baseUrl}/tools/searchText`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot: outsideRoot,
        query: 'buildGreeting'
      })
    });

    const json = (await response.json()) as { ok: boolean; error: string };

    expect(response.status).toBe(400);
    expect(json.ok).toBe(false);
    expect(json.error).toBe('workspaceRoot must stay within configured default workspace root');

    await close();
    runningServer = undefined;
  });

  it('rejects oversized payload with HTTP 413', async () => {
    process.env.CODE_INTEL_MAX_BODY_BYTES = '1024';
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');
    const oversized = 'x'.repeat(1200);

    const response = await fetch(`${baseUrl}/tools/searchText`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        query: oversized
      })
    });

    const json = (await response.json()) as { ok: boolean; error: string };

    expect(response.status).toBe(413);
    expect(json.ok).toBe(false);
    expect(json.error).toBe('payload too large');

    delete process.env.CODE_INTEL_MAX_BODY_BYTES;
    await close();
    runningServer = undefined;
  });

  it('rejects invalid json body with HTTP 400', async () => {
    const { baseUrl, close } = await startServer();

    const response = await fetch(`${baseUrl}/tools/searchText`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"workspaceRoot":"bad"'
    });

    const json = (await response.json()) as { ok: boolean; error: string };

    expect(response.status).toBe(400);
    expect(json.ok).toBe(false);
    expect(json.error).toBe('invalid json body');

    await close();
    runningServer = undefined;
  });

  it('rejects tool requests on non-local host when API key is missing', async () => {
    process.env.CODE_INTEL_HOST = '0.0.0.0';
    delete process.env.CODE_INTEL_API_KEY;
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const response = await fetch(`${baseUrl}/tools/searchText`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        query: 'buildGreeting'
      })
    });

    const json = (await response.json()) as { ok: boolean; error: string };

    expect(response.status).toBe(401);
    expect(json.ok).toBe(false);
    expect(json.error).toBe('api key required for non-local host');

    await close();
    runningServer = undefined;
  });

  it('enforces x-api-key when CODE_INTEL_API_KEY is configured', async () => {
    process.env.CODE_INTEL_API_KEY = 'dev-secret';
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const unauthorizedResponse = await fetch(`${baseUrl}/tools/searchText`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        query: 'buildGreeting'
      })
    });

    const authorizedResponse = await fetch(`${baseUrl}/tools/searchText`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'dev-secret'
      },
      body: JSON.stringify({
        workspaceRoot,
        query: 'buildGreeting'
      })
    });

    expect(unauthorizedResponse.status).toBe(401);
    expect(authorizedResponse.status).toBe(200);

    await close();
    runningServer = undefined;
  });

  it('returns health payload', async () => {
    const { baseUrl, close } = await startServer();

    const response = await fetch(`${baseUrl}/health`);
    const json = (await response.json()) as {
      ok: boolean;
      status: string;
      tools: string[];
      discovery: { toolsDescribePath: string; mcpEquivalentMethod: string };
    };

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.status).toBe('up');
    expect(json.tools).toContain('findDefinitions');
    expect(json.discovery.toolsDescribePath).toBe('/tools/describe');
    expect(json.discovery.mcpEquivalentMethod).toBe('tools/list');

    await close();
    runningServer = undefined;
  });

  it('returns machine-readable tool descriptions', async () => {
    const { baseUrl, close } = await startServer();

    const response = await fetch(`${baseUrl}/tools/describe`);
    const json = (await response.json()) as {
      ok: boolean;
      standard: { protocol: string; equivalentMethod: string };
      tools: Array<{
        name: string;
        endpoint: string;
        requiredRequestFields: string[];
        options?: Record<string, unknown>;
      }>;
    };

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.standard.protocol).toBe('model-context-protocol');
    expect(json.standard.equivalentMethod).toBe('tools/list');

    const searchText = json.tools.find((tool) => tool.name === 'searchText');
    expect(searchText?.endpoint).toBe('/tools/searchText');
    expect(searchText?.requiredRequestFields).toContain('workspaceRoot');
    expect(searchText?.requiredRequestFields).toContain('query');
    expect(searchText?.options?.searchPath).toBeDefined();

    await close();
    runningServer = undefined;
  });

  it('supports MCP initialize over JSON-RPC', async () => {
    const { baseUrl, close } = await startServer();

    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' }
        }
      })
    });

    const json = (await response.json()) as {
      jsonrpc: string;
      id: number;
      result: {
        protocolVersion: string;
        capabilities: { tools: { listChanged: boolean } };
      };
    };

    expect(response.status).toBe(200);
    expect(json.jsonrpc).toBe('2.0');
    expect(json.id).toBe(1);
    expect(json.result.protocolVersion).toBe('2024-11-05');
    expect(json.result.capabilities.tools.listChanged).toBe(false);

    await close();
    runningServer = undefined;
  });

  it('supports MCP tools/list over JSON-RPC', async () => {
    const { baseUrl, close } = await startServer();

    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list'
      })
    });

    const json = (await response.json()) as {
      jsonrpc: string;
      id: number;
      result: {
        tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
      };
    };

    expect(response.status).toBe(200);
    expect(json.jsonrpc).toBe('2.0');
    expect(json.id).toBe(2);
    const searchTextTool = json.result.tools.find((tool) => tool.name === 'searchText');
    const fileOutlineTool = json.result.tools.find((tool) => tool.name === 'getFileOutline');
    expect(searchTextTool).toBeDefined();
    expect(searchTextTool?.inputSchema.properties.options).toBeDefined();
    expect(fileOutlineTool?.inputSchema.properties.options).toBeDefined();
    expect(fileOutlineTool?.inputSchema.properties.options).toMatchObject({
      type: 'object',
      properties: {
        symbolKinds: {
          type: 'array',
          items: {
            type: 'string'
          }
        }
      }
    });

    await close();
    runningServer = undefined;
  });

  it('supports MCP tools/call over JSON-RPC', async () => {
    const textSpy = vi.spyOn(textSearchService, 'searchTextWithRipgrep').mockReturnValue({
      query: 'buildGreeting',
      engine: 'ripgrep',
      mode: 'literal',
      matches: [
        {
          filePath: 'src/usage.ts',
          line: 3,
          column: 17,
          snippet: "const message = buildGreeting('SampleProject');"
        }
      ]
    });

    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'searchText',
          arguments: {
            workspaceRoot,
            query: 'buildGreeting',
            options: { maxResults: 20 }
          }
        }
      })
    });

    const json = (await response.json()) as {
      jsonrpc: string;
      id: number;
      result: {
        isError: boolean;
        structuredContent: { matches: Array<{ filePath: string }> };
      };
    };

    expect(response.status).toBe(200);
    expect(json.jsonrpc).toBe('2.0');
    expect(json.id).toBe(3);
    expect(json.result.isError).toBe(false);
    expect(json.result.structuredContent.matches[0]?.filePath).toBe('src/usage.ts');
    expect(textSpy).toHaveBeenCalledTimes(1);

    textSpy.mockRestore();
    await close();
    runningServer = undefined;
  });

  it('surfaces underlying error message when an MCP tool throws', async () => {
    const structSpy = vi.spyOn(astGrepService, 'searchStructWithAstGrep').mockImplementation(() => {
      throw new Error('engine exploded');
    });
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'searchStruct', arguments: { workspaceRoot, query: 'foo($A)' } }
      })
    });

    const json = (await response.json()) as {
      jsonrpc: string;
      id: number;
      error: { code: number; message: string };
    };

    expect(response.status).toBe(500);
    expect(json.jsonrpc).toBe('2.0');
    expect(json.id).toBe(99);
    expect(json.error.code).toBe(-32603);
    expect(json.error.message).toBe('Internal error: engine exploded');

    structSpy.mockRestore();
    await close();
    runningServer = undefined;
  });

  it('answers a file that does not exist as an invalid request naming the path as given', async () => {
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');
    const { baseUrl, close } = await startServer(workspaceRoot);

    const mcpResponse = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 100,
        method: 'tools/call',
        params: { name: 'getFileOutline', arguments: { filePath: 'src/does-not-exist.ts' } }
      })
    });
    const mcpJson = (await mcpResponse.json()) as { error: { code: number; message: string } };

    expect(mcpResponse.status).toBe(400);
    expect(mcpJson.error.code).toBe(-32602);
    // The caller's own spelling: an absolute path is not its to correct, and not ours to print.
    expect(mcpJson.error.message).toBe('file not found: src/does-not-exist.ts');

    const httpResponse = await fetch(`${baseUrl}/tools/getSymbolContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePath: 'src/does-not-exist.ts', symbol: 'anything' })
    });
    const httpJson = (await httpResponse.json()) as { ok: boolean; error: string };

    expect(httpResponse.status).toBe(400);
    expect(httpJson).toEqual({ ok: false, error: 'file not found: src/does-not-exist.ts' });

    await close();
    runningServer = undefined;
  });

  // `targetSymbol` lives in src/symbol-anchor.ts. Asked for in another file, it used to
  // come back as "Internal error: symbol not found in source file".
  const symbolInAnotherFile = {
    symbol: 'targetSymbol',
    sourceFilePath: 'src/definitions.ts',
    found: false,
    reason: 'symbol-not-in-file',
    similarInFile: [],
    declaredElsewhere: [{ name: 'targetSymbol', kind: 'function', filePath: 'src/symbol-anchor.ts', line: 10 }]
  };

  it('answers a symbol that is not in the file as a result over MCP', async () => {
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');
    const { baseUrl, close } = await startServer(workspaceRoot);
    const expected = symbolInAnotherFile;

    const mcpResponse = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: { name: 'getSymbolContent', arguments: { filePath: 'src/definitions.ts', symbol: 'targetSymbol' } }
      })
    });
    const mcpJson = (await mcpResponse.json()) as {
      error?: unknown;
      result: { isError: boolean; structuredContent: Record<string, unknown>; content: Array<{ text: string }> };
    };

    expect(mcpResponse.status).toBe(200);
    expect(mcpJson.error).toBeUndefined();
    expect(mcpJson.result.isError).toBe(false);
    expect(mcpJson.result.structuredContent).toMatchObject(expected);
    expect(mcpJson.result.structuredContent.notice).toContain('declaredElsewhere');
    expect(JSON.parse(mcpJson.result.content[0]?.text ?? '{}')).toMatchObject(expected);

    await close();
    runningServer = undefined;
  });

  it('answers a symbol that is not in the file as a result over HTTP', async () => {
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');
    const { baseUrl, close } = await startServer(workspaceRoot);
    const expected = symbolInAnotherFile;

    for (const tool of ['findReferences', 'findCallers']) {
      const httpResponse = await fetch(`${baseUrl}/tools/${tool}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePath: 'src/definitions.ts', symbol: 'targetSymbol' })
      });
      const httpJson = (await httpResponse.json()) as { ok: boolean; tool: string; data: Record<string, unknown> };

      expect(httpResponse.status).toBe(200);
      expect(httpJson.ok).toBe(true);
      expect(httpJson.tool).toBe(tool);
      expect(httpJson.data).toMatchObject(expected);
    }

    await close();
    runningServer = undefined;
  });

  it('requires workspaceRoot in the MCP schema only when the server was started without one', async () => {
    const listTools = async (baseUrl: string) => {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'tools/list' })
      });
      const json = (await response.json()) as {
        result: {
          tools: Array<{
            name: string;
            inputSchema: { required: string[]; properties: Record<string, { description: string }> };
          }>;
        };
      };
      return json.result.tools;
    };

    const withoutRoot = await startServer();
    for (const tool of await listTools(withoutRoot.baseUrl)) {
      expect(tool.inputSchema.required, tool.name).toContain('workspaceRoot');
    }
    await withoutRoot.close();

    // The README tells callers not to pass workspaceRoot once the server has one. A
    // schema that still required it made a validating client reject that very call.
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');
    const withRoot = await startServer(workspaceRoot);
    const tools = await listTools(withRoot.baseUrl);
    for (const tool of tools) {
      expect(tool.inputSchema.required, tool.name).not.toContain('workspaceRoot');
      expect(tool.inputSchema.properties.workspaceRoot?.description, tool.name).toContain('Leave out');
    }
    expect(tools.find((tool) => tool.name === 'getSymbolContent')?.inputSchema.required).toEqual(['filePath', 'symbol']);
    expect(tools.find((tool) => tool.name === 'findSymbol')?.inputSchema.required).toEqual(['symbol']);

    await withRoot.close();
    runningServer = undefined;
  });

  it('tells agents how to name a member and what found: false means', async () => {
    const { baseUrl, close } = await startServer();

    const initialize = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 103, method: 'initialize' })
    });
    const instructions = ((await initialize.json()) as { result: { instructions: string } }).result.instructions;

    expect(instructions).toContain('findSymbol first');
    expect(instructions).toContain('`found: false`');
    expect(instructions).toContain('`similarInFile`');
    expect(instructions).toContain('`declaredElsewhere`');

    const describe = await fetch(`${baseUrl}/tools/describe`);
    const tools = ((await describe.json()) as { tools: Array<{ name: string; description: string }> }).tools;
    const symbolContent = tools.find((tool) => tool.name === 'getSymbolContent')?.description ?? '';
    const fileOutline = tools.find((tool) => tool.name === 'getFileOutline')?.description ?? '';

    expect(symbolContent).toContain('`Class.method`');
    expect(symbolContent).toContain('`found: false`');
    expect(fileOutline).toContain('`members`');
    expect(fileOutline).toContain('`omittedImports`');
    // Same budget as the module-graph tools: these strings are paid for on every session.
    expect(symbolContent.length).toBeLessThanOrEqual(480);
    expect(fileOutline.length).toBeLessThanOrEqual(480);

    await close();
    runningServer = undefined;
  });

  it('returns JSON-RPC method not found for unknown MCP method', async () => {
    const { baseUrl, close } = await startServer();

    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'unknown/method'
      })
    });

    const json = (await response.json()) as {
      jsonrpc: string;
      id: number;
      error: { code: number; message: string };
    };

    expect(response.status).toBe(404);
    expect(json.jsonrpc).toBe('2.0');
    expect(json.id).toBe(4);
    expect(json.error.code).toBe(-32601);

    await close();
    runningServer = undefined;
  });

  it('accepts initialized notification without JSON body response', async () => {
    const { baseUrl, close } = await startServer();

    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized'
      })
    });

    expect(response.status).toBe(204);

    await close();
    runningServer = undefined;
  });

  it('resolves definitions and references through tool endpoints', async () => {
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const definitionResponse = await fetch(`${baseUrl}/tools/findDefinitions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        filePath: 'src/usage.ts',
        symbol: 'buildGreeting'
      })
    });

    const refsResponse = await fetch(`${baseUrl}/tools/findReferences`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        filePath: 'src/usage.ts',
        symbol: 'buildGreeting'
      })
    });

    const definitionJson = (await definitionResponse.json()) as {
      ok: boolean;
      data: { count: number; byFile: Record<string, string[]> };
    };
    const refsJson = (await refsResponse.json()) as {
      ok: boolean;
      data: { count: number; byFile: Record<string, string[]> };
    };

    expect(definitionResponse.status).toBe(200);
    expect(refsResponse.status).toBe(200);
    expect(definitionJson.ok).toBe(true);
    expect(Object.keys(definitionJson.data.byFile)).toContain('src/definitions.ts');

    const refFiles = new Set(Object.keys(refsJson.data.byFile));
    expect(refFiles.has('src/usage.ts')).toBe(true);
    expect(refFiles.has('src/definitions.ts')).toBe(true);

    await close();
    runningServer = undefined;
  });

  it('uses startup workspaceRoot when request body omits workspaceRoot', async () => {
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');
    const { baseUrl, close } = await startServer(workspaceRoot);

    const refsResponse = await fetch(`${baseUrl}/tools/findReferences`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        filePath: 'src/usage.ts',
        symbol: 'buildGreeting'
      })
    });

    const refsJson = (await refsResponse.json()) as {
      ok: boolean;
      data: { count: number; byFile: Record<string, string[]> };
    };

    expect(refsResponse.status).toBe(200);
    expect(refsJson.ok).toBe(true);

    const refFiles = new Set(Object.keys(refsJson.data.byFile));
    expect(refFiles.has('src/usage.ts')).toBe(true);
    expect(refFiles.has('src/definitions.ts')).toBe(true);

    await close();
    runningServer = undefined;
  });

  it('resolves structural search through searchStruct endpoint', async () => {
    const searchSpy = vi.spyOn(astGrepService, 'searchStructWithAstGrep').mockReturnValue({
      pattern: 'buildGreeting($A)',
      language: 'ts',
      matches: [
        {
          filePath: 'src/usage.ts',
          startLine: 3,
          startColumn: 17,
          endLine: 3,
          endColumn: 30,
          snippet: "buildGreeting('SampleProject')"
        }
      ]
    });

    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const response = await fetch(`${baseUrl}/tools/searchStruct`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        query: 'buildGreeting($A)',
        options: { language: 'ts' }
      })
    });

    const json = (await response.json()) as {
      ok: boolean;
      data: { matches: Array<{ filePath: string }> };
    };

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.matches[0]?.filePath).toBe('src/usage.ts');
    expect(searchSpy).toHaveBeenCalledTimes(1);

    searchSpy.mockRestore();
    await close();
    runningServer = undefined;
  });

  it('runs a regex-looking query over MCP as a regex when it has no literal match, and says so in the result', async () => {
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const call = async (args: Record<string, unknown>) => {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'searchText', arguments: { workspaceRoot, ...args } }
        })
      });
      return (await response.json()) as {
        result: {
          isError: boolean;
          content: Array<{ text: string }>;
          structuredContent: { mode: string; matches: Array<{ filePath: string }>; notice?: string };
        };
      };
    };

    const auto = await call({ query: 'buildGreeting|noSuchName' });
    expect(auto.result.isError).toBe(false);
    expect(auto.result.structuredContent.mode).toBe('regex');
    expect(auto.result.structuredContent.matches.length).toBeGreaterThan(0);
    expect(auto.result.structuredContent.notice).toContain('run as a ripgrep regex');

    const invalid = await call({ query: 'buildGreeting(', options: { regex: true } });
    expect(invalid.result.isError).toBe(true);
    expect(invalid.result.content[0]?.text).toContain('not a valid ripgrep regex');

    // A string is refused, not silently read as "omitted" (which would allow regex matches).
    const stringOption = await call({ query: 'buildGreeting|noSuchName', options: { regex: 'false' } });
    expect(stringOption.result.isError).toBe(true);
    expect(stringOption.result.content[0]?.text).toContain('options.regex must be a boolean');

    await close();
    runningServer = undefined;
  });

  it('declares the regex option of searchText in the MCP input schema', async () => {
    const { baseUrl, close } = await startServer();

    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/list', params: {} })
    });
    const json = (await response.json()) as {
      result: { tools: Array<{ name: string; description: string; inputSchema: { properties: Record<string, unknown> } }> };
    };
    const searchTextTool = json.result.tools.find((tool) => tool.name === 'searchText');

    expect(searchTextTool?.inputSchema.properties.options).toMatchObject({
      properties: { regex: { type: 'boolean' }, searchPath: { type: 'string' } }
    });
    expect(searchTextTool?.description).toContain('LITERAL text first');
    expect(searchTextTool?.description).not.toContain('text/regex search');

    await close();
    runningServer = undefined;
  });

  it('resolves text search through searchText endpoint', async () => {
    const textSpy = vi.spyOn(textSearchService, 'searchTextWithRipgrep').mockReturnValue({
      query: 'buildGreeting',
      engine: 'ripgrep',
      mode: 'literal',
      matches: [
        {
          filePath: 'src/usage.ts',
          line: 3,
          column: 17,
          snippet: "const message = buildGreeting('SampleProject');"
        }
      ]
    });

    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const response = await fetch(`${baseUrl}/tools/searchText`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        query: 'buildGreeting',
        options: { maxResults: 20 }
      })
    });

    const json = (await response.json()) as {
      ok: boolean;
      data: { matches: Array<{ filePath: string }> };
    };

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.matches[0]?.filePath).toBe('src/usage.ts');
    expect(textSpy).toHaveBeenCalledTimes(1);

    textSpy.mockRestore();
    await close();
    runningServer = undefined;
  });

  it('returns file outline symbols for a TypeScript file', async () => {
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const response = await fetch(`${baseUrl}/tools/getFileOutline`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        filePath: 'src/definitions.ts'
      })
    });

    const json = (await response.json()) as {
      ok: boolean;
      data: { symbolsByKind: Record<string, Array<{ name: string }>> };
    };

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.symbolsByKind.function?.some((item) => item.name === 'buildGreeting')).toBe(true);

    await close();
    runningServer = undefined;
  });

  it('filters outline symbols by kind and returns grouped symbols', async () => {
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const response = await fetch(`${baseUrl}/tools/getFileOutline`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        filePath: 'src/definitions.ts',
        options: {
          symbolKinds: ['function']
        }
      })
    });

    const json = (await response.json()) as {
      ok: boolean;
      data: {
        appliedKinds: string[];
        symbolsByKind: Record<string, Array<{ name: string; signature?: string }>>;
      };
    };

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.appliedKinds).toEqual(['function']);
    expect(Object.keys(json.data.symbolsByKind)).toEqual(['function']);
    expect(json.data.symbolsByKind.function?.length).toBeGreaterThan(0);
    expect(json.data.symbolsByKind.function?.[0]?.signature).toContain('function');

    await close();
    runningServer = undefined;
  });

  it('returns full symbol content for a definition', async () => {
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const response = await fetch(`${baseUrl}/tools/getSymbolContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        filePath: 'src/usage.ts',
        symbol: 'buildGreeting'
      })
    });

    const json = (await response.json()) as {
      ok: boolean;
      data: { declarationFilePath: string; content: string };
    };

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.declarationFilePath).toBe('src/definitions.ts');
    expect(json.data.content).toContain('function buildGreeting');

    await close();
    runningServer = undefined;
  });

  it('resolves implementations through findImplementations endpoint', async () => {
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const response = await fetch(`${baseUrl}/tools/findImplementations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        filePath: 'src/contract.ts',
        symbol: 'GreetingContract'
      })
    });

    const json = (await response.json()) as {
      ok: boolean;
      data: { count: number; byFile: Record<string, string[]> };
    };

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);

    const filePaths = new Set(Object.keys(json.data.byFile));
    expect(filePaths.has('src/greeting-implementation.ts')).toBe(true);

    await close();
    runningServer = undefined;
  });

  it('returns dependency graph through dependencyGraph endpoint', async () => {
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const response = await fetch(`${baseUrl}/tools/dependencyGraph`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        filePath: 'src/dep-level2.ts',
        options: {
          maxDepth: 3,
          includeExternal: true
        }
      })
    });

    const json = (await response.json()) as {
      ok: boolean;
      data: {
        dependencies: string[];
        externalDependencies: string[];
        unresolved: Array<{ from: string; specifier: string; reason: string }>;
        unresolvedCount: number;
      };
    };

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.dependencies).toContain('src/dep-level1.ts');
    // The completeness report travels with the graph: nothing was dropped here.
    expect(json.data.unresolved).toEqual([]);
    expect(json.data.unresolvedCount).toBe(0);
    expect(json.data.dependencies).toContain('src/definitions.ts');
    expect(json.data.externalDependencies).toContain('node:path');

    await close();
    runningServer = undefined;
  });

  it('returns duplicate groups through findDuplicates endpoint', async () => {
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/duplicates-workspace');

    const response = await fetch(`${baseUrl}/tools/findDuplicates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        paths: ['src'],
        minLines: 4,
        minTokens: 12,
        mode: 'fast'
      })
    });

    const json = (await response.json()) as {
      ok: boolean;
      data: { groups: Array<{ kind: string }>; summary: { scannedFiles: number } };
    };

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(Array.isArray(json.data.groups)).toBe(true);
    expect(typeof json.data.summary.scannedFiles).toBe('number');
    if (json.data.groups.length > 0) {
      expect(json.data.groups.some((group) => group.kind === 'type1' || group.kind === 'type2')).toBe(true);
    }

    await close();
    runningServer = undefined;
  });

  it('resolves callers through findCallers endpoint', async () => {
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const response = await fetch(`${baseUrl}/tools/findCallers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        filePath: 'src/call-hierarchy.ts',
        symbol: 'targetCallee'
      })
    });

    const json = (await response.json()) as {
      ok: boolean;
      data: { callers: Array<{ callerSymbol: string; filePath: string; callSite: { startLine: number } }> };
    };

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);
    const callerSymbols = new Set(json.data.callers.map((entry) => entry.callerSymbol));
    expect(callerSymbols.has('firstCaller')).toBe(true);
    expect(callerSymbols.has('secondCaller')).toBe(true);
    expect(json.data.callers[0]?.callSite.startLine).toBeGreaterThan(0);

    await close();
    runningServer = undefined;
  });

  it('returns an error payload when findCallers omits filePath/symbol', async () => {
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const response = await fetch(`${baseUrl}/tools/findCallers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceRoot })
    });

    const json = (await response.json()) as { ok: boolean; error?: string };

    expect(response.status).toBe(200);
    expect(json.ok).toBe(false);
    expect(json.error).toContain('findCallers');

    await close();
    runningServer = undefined;
  });

  it('resolves callees through findCallees endpoint', async () => {
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const response = await fetch(`${baseUrl}/tools/findCallees`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        filePath: 'src/call-hierarchy.ts',
        symbol: 'targetCallee'
      })
    });

    const json = (await response.json()) as {
      ok: boolean;
      data: { callees: Array<{ calleeSymbol: string }> };
    };

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);
    const calleeSymbols = new Set(json.data.callees.map((entry) => entry.calleeSymbol));
    expect(calleeSymbols.has('helperDouble')).toBe(true);

    await close();
    runningServer = undefined;
  });

  it('resolves a symbol by name only through findSymbol endpoint', async () => {
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const response = await fetch(`${baseUrl}/tools/findSymbol`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceRoot,
        symbol: 'buildGreeting'
      })
    });

    const json = (await response.json()) as {
      ok: boolean;
      data: { symbol: string; matches: Array<{ name: string; filePath: string; kind: string }> };
    };

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.symbol).toBe('buildGreeting');
    expect(json.data.matches.some((match) => match.filePath === 'src/definitions.ts')).toBe(true);

    await close();
    runningServer = undefined;
  });

  it('describes findSymbol as requiring symbol but not filePath', async () => {
    const { baseUrl, close } = await startServer();

    const response = await fetch(`${baseUrl}/tools/describe`);
    const json = (await response.json()) as {
      tools: Array<{ name: string; requiredRequestFields: string[] }>;
    };

    const findSymbol = json.tools.find((tool) => tool.name === 'findSymbol');
    expect(findSymbol?.requiredRequestFields).toContain('workspaceRoot');
    expect(findSymbol?.requiredRequestFields).toContain('symbol');
    expect(findSymbol?.requiredRequestFields).not.toContain('filePath');

    const findCallers = json.tools.find((tool) => tool.name === 'findCallers');
    expect(findCallers?.requiredRequestFields).toContain('filePath');
    expect(findCallers?.requiredRequestFields).toContain('symbol');

    await close();
    runningServer = undefined;
  });

  it('returns impacted files with their unresolved report through impactedFiles endpoint', async () => {
    const { baseUrl, close } = await startServer();
    const workspaceRoot = resolve(process.cwd(), 'services/code-intel-mcp/fixtures/self-test-workspace');

    const response = await fetch(`${baseUrl}/tools/impactedFiles`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceRoot, options: { changedFiles: ['src/definitions.ts'] } })
    });

    const json = (await response.json()) as {
      ok: boolean;
      data: {
        impactedFiles: string[];
        count: number;
        unresolvedCount: number;
        unresolvedSample: Array<{ from: string; specifier: string; reason: string }>;
      };
    };

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.impactedFiles).toContain('src/usage.ts');
    expect(json.data.count).toBe(json.data.impactedFiles.length);
    expect(json.data.unresolvedCount).toBe(0);
    expect(json.data.unresolvedSample).toEqual([]);

    await close();
    runningServer = undefined;
  });

  it('describes the module-graph tools as resolving tsconfig path aliases', async () => {
    const { baseUrl, close } = await startServer();

    const response = await fetch(`${baseUrl}/tools/describe`);
    const json = (await response.json()) as {
      tools: Array<{ name: string; description: string; options?: Record<string, { default?: unknown }> }>;
    };

    // These descriptions are what an MCP client puts in front of the model: if they
    // still claim relative-only resolution, agents keep avoiding the tools on the
    // alias-heavy codebases the resolution was built for.
    const dependencyGraph = json.tools.find((tool) => tool.name === 'dependencyGraph');
    expect(dependencyGraph?.description).toContain('path aliases');
    expect(dependencyGraph?.description).toContain('baseUrl');
    expect(dependencyGraph?.options?.maxDepth?.default).toBe(5);
    // An agent must be able to read completeness off the result, so the contract that
    // makes that possible is part of what the model is told.
    expect(dependencyGraph?.description).toContain('unresolved');

    const impactedFiles = json.tools.find((tool) => tool.name === 'impactedFiles');
    expect(impactedFiles?.description).toContain('path aliases');
    expect(impactedFiles?.description).toContain('baseUrl');
    expect(impactedFiles?.description).toContain('unresolvedCount');

    // Both tools have to say that an unfollowed specifier comes back with a reason and
    // that a zero count means the answer is complete — that is what an agent acts on.
    // The four reason names themselves are documented in the README: knowing them does
    // not change the call the model makes, and they cost tokens in every session.
    for (const description of [dependencyGraph?.description, impactedFiles?.description]) {
      expect(description).toContain('reason');
      expect(description).toContain('`unresolvedCount` 0 means');
    }

    await close();
    runningServer = undefined;
  });

  it('keeps the module-graph tool descriptions within their token budget', async () => {
    const { baseUrl, close } = await startServer();

    const response = await fetch(`${baseUrl}/tools/describe`);
    const json = (await response.json()) as {
      tools: Array<{ name: string; description: string; options?: Record<string, { description: string }> }>;
    };

    // An MCP client injects these strings into the model's context on every session, so
    // they are a recurring cost paid by every user of a tool whose point is token
    // economy. These two are the ones that grew: the import-form enumeration, the
    // reason-by-reason glossary and the examples belong in the README, which a model
    // reads on demand and only once.
    for (const toolName of ['dependencyGraph', 'impactedFiles']) {
      const tool = json.tools.find((entry) => entry.name === toolName);

      expect(tool?.description.length).toBeLessThanOrEqual(480);
      for (const option of Object.values(tool?.options ?? {})) {
        expect(option.description.length).toBeLessThanOrEqual(160);
      }
    }

    await close();
    runningServer = undefined;
  });

  it('declares every option its own description tells the model to send', async () => {
    const { baseUrl, close } = await startServer();

    const describeResponse = await fetch(`${baseUrl}/tools/describe`);
    const describeJson = (await describeResponse.json()) as {
      tools: Array<{ name: string; description: string; options?: Record<string, { description: string }> }>;
    };

    const impactedFiles = describeJson.tools.find((tool) => tool.name === 'impactedFiles');
    expect(impactedFiles?.description).toContain('changedSymbolsByFile');
    expect(impactedFiles?.options?.changedSymbolsByFile).toBeDefined();

    // The MCP input schema is generated with additionalProperties:false, so an option
    // the description asks for but the schema omits is rejected by any client that
    // validates arguments — the model would be told to make a call it cannot make.
    const listResponse = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    });
    const listJson = (await listResponse.json()) as {
      result: {
        tools: Array<{
          name: string;
          description: string;
          inputSchema: { properties: { options?: { properties: Record<string, unknown> } } };
        }>;
      };
    };

    for (const tool of listJson.result.tools) {
      const declared = Object.keys(tool.inputSchema.properties.options?.properties ?? {});
      for (const mentioned of tool.description.matchAll(/options\.([A-Za-z][A-Za-z0-9]*)/g)) {
        expect(`${tool.name}: ${declared.join(', ')}`).toContain(mentioned[1] ?? '');
      }
    }

    expect(
      listJson.result.tools.find((tool) => tool.name === 'impactedFiles')?.inputSchema.properties.options?.properties
        .changedSymbolsByFile
    ).toMatchObject({ type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } });

    await close();
    runningServer = undefined;
  });

  it('describes includeAssets and the extensions it covers on both module-graph tools', async () => {
    const { baseUrl, close } = await startServer();

    const response = await fetch(`${baseUrl}/tools/describe`);
    const json = (await response.json()) as {
      tools: Array<{
        name: string;
        description: string;
        options?: Record<string, { default?: unknown; description: string }>;
      }>;
    };

    for (const toolName of ['dependencyGraph', 'impactedFiles']) {
      const tool = json.tools.find((entry) => entry.name === toolName);
      const includeAssets = tool?.options?.includeAssets;

      expect(includeAssets?.default).toBe(DEFAULT_INCLUDE_ASSETS);
      // The model has to know which extensions count as assets to predict the answer.
      expect(includeAssets?.description).toContain('.css');
      expect(includeAssets?.description).toContain('.svg');
      expect(includeAssets?.description).toContain('.json');
      expect(tool?.description).toContain('includeAssets');
    }

    await close();
    runningServer = undefined;
  });

  it('rejects invalid findDuplicates body with HTTP 400', async () => {
    const { baseUrl, close } = await startServer();

    const response = await fetch(`${baseUrl}/tools/findDuplicates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        minLines: 4
      })
    });

    const json = (await response.json()) as { ok: boolean; error: string };

    expect(response.status).toBe(400);
    expect(json.ok).toBe(false);
    expect(json.error).toContain('workspaceRoot is required');

    await close();
    runningServer = undefined;
  });
});
