import type { MainExtensionContext } from '@acidify/cecilia-plugin-sdk/main';
import type { Peer } from '@acidify/cecilia-plugin-sdk/model';
import { z } from 'zod';

import { type BatchApprovalRequester, CONTACT_WRITE_TOOL_NAME } from '../contact-write.ts';
import {
  type CeciliaToolRuntime,
  createCeciliaReadOnlyTools,
  createCeciliaToolRuntime,
  summarizeToolResult,
} from '../tools.ts';

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MCP_SERVER_NAME = 'cecilia';
const MCP_SERVER_VERSION = '1.2.0';
const DEFAULT_MCP_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_MCP_PORT = 48_321;
const MCP_PORT_STORAGE_KEY = 'acp.mcpPort';
const MCP_TOKEN_SEED_SECRET_KEY = 'acp.mcpTokenSeed';

export const CECILIA_MCP_SERVER_NAME = MCP_SERVER_NAME;

export const CECILIA_READONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'get_account_info',
  'list_conversations',
  'get_recent_messages',
  'get_messages_around',
  'get_messages_in_range',
  'get_conversation_calendar',
  'list_conversation_senders',
  'analyze_conversation_stats',
  'analyze_activity_overview',
  'search_messages',
  'list_contact_categories',
  'list_friends',
  'list_groups',
  'get_user_profile',
  'get_group_members',
  'expand_forward',
  'inspect_image',
  'read_chat_file',
  'web_fetch',
  'web_search',
]);

/** Cecilia MCP tools that enforce their own mandatory interactive fine-grained approval card inside `execute()`. */
export const CECILIA_SELF_GATED_TOOL_NAMES: ReadonlySet<string> = new Set([CONTACT_WRITE_TOOL_NAME]);

/** All Cecilia MCP tools (read-only tools + self-gated write tools with mandatory in-app approval). */
export const CECILIA_MCP_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...CECILIA_READONLY_TOOL_NAMES,
  ...CECILIA_SELF_GATED_TOOL_NAMES,
]);

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

type McpContentBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

interface AiToolLike {
  description?: string;
  inputSchema?: unknown;
  execute?: (
    input: unknown,
    options: { toolCallId: string; messages: unknown[]; abortSignal?: AbortSignal },
  ) => Promise<unknown> | unknown;
  toModelOutput?: (params: { toolCallId: string; input: unknown; output: unknown }) => unknown;
}

export interface McpSessionScopeConfig {
  boundPeer?: Peer;
  runtime?: CeciliaToolRuntime;
  webFetchEnabled: boolean;
  webToolsApiKey?: string;
  requestBatchApproval?: BatchApprovalRequester;
  getAbortSignal?: () => AbortSignal | undefined;
  onToolCompleted?: (toolName: string, summary: string) => void;
}

interface RegisteredScope {
  scopeId: string;
  token: string;
  config: McpSessionScopeConfig;
  runtime: CeciliaToolRuntime;
  mcpSessionIds: Set<string>;
}

export interface McpEndpointDescriptor {
  scopeId: string;
  url: string;
  token: string;
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

function formatError(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues.map((issue) => `${issue.path.join('.') || '参数'}: ${issue.message}`).join('；');
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  if (typeof error === 'string' && error.trim()) {
    return error.trim();
  }
  return '工具执行失败';
}

function toMcpInputSchema(schema: unknown): Record<string, unknown> {
  if (schema instanceof z.ZodType) {
    const raw = z.toJSONSchema(schema) as Record<string, unknown>;
    const { $schema: _ignored, ...rest } = raw;
    if (rest.type !== 'object') {
      return { type: 'object', properties: {} };
    }
    if (!rest.properties || typeof rest.properties !== 'object') {
      return { ...rest, properties: {} };
    }
    return rest;
  }
  return { type: 'object', properties: {} };
}

function toMcpContentBlocks(
  toolDef: AiToolLike,
  toolCallId: string,
  input: unknown,
  output: unknown,
): McpContentBlock[] {
  if (typeof toolDef.toModelOutput === 'function') {
    const formatted = toolDef.toModelOutput({ toolCallId, input, output });
    if (formatted && typeof formatted === 'object' && 'type' in formatted) {
      const typed = formatted as { type: string; value?: unknown };
      if (typed.type === 'text' && typeof typed.value === 'string') {
        return [{ type: 'text', text: typed.value }];
      }
      if (typed.type === 'content' && Array.isArray(typed.value)) {
        const blocks: McpContentBlock[] = [];
        for (const item of typed.value) {
          if (!item || typeof item !== 'object') continue;
          const part = item as Record<string, unknown>;
          if (part.type === 'text' && typeof part.text === 'string') {
            blocks.push({ type: 'text', text: part.text });
          } else if (part.type === 'file' && typeof part.mediaType === 'string') {
            const dataObj = part.data as { type?: string; data?: string } | string | undefined;
            const base64 = typeof dataObj === 'string' ? dataObj : dataObj?.data;
            if (typeof base64 === 'string' && base64.length > 0 && part.mediaType.startsWith('image/')) {
              blocks.push({ type: 'image', data: base64, mimeType: part.mediaType });
            }
          }
        }
        if (blocks.length > 0) return blocks;
      }
    }
  }

  if (typeof output === 'string') {
    return [{ type: 'text', text: output }];
  }
  try {
    return [{ type: 'text', text: JSON.stringify(output ?? {}, null, 2) }];
  } catch {
    return [{ type: 'text', text: String(output) }];
  }
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

function writeJson(res: ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function isValidLoopbackPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65_535;
}

function listenLoopback(server: Server, port: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr.port !== 'number') {
        server.close();
        reject(new Error('无法启动本地 MCP 服务端口'));
        return;
      }
      resolve(addr.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

/**
 * Hosts an in-process loopback-only Streamable HTTP MCP server exposing Cecilia's tools to local ACP
 * harnesses (`agy acp` supports `mcpCapabilities.http: true` natively; stdio-only harnesses connect via `mcp-bridge`).
 */
export class CeciliaMcpServer {
  private readonly ctx: MainExtensionContext;
  private readonly scopes = new Map<string, RegisteredScope>();
  private server: Server | null = null;
  private port: number | null = null;
  private starting: Promise<number> | null = null;
  private tokenSeed: string | null = null;
  private tokenSeedPromise: Promise<string> | null = null;

  constructor(ctx: MainExtensionContext) {
    this.ctx = ctx;
  }

  private async ensureTokenSeed(): Promise<string> {
    if (this.tokenSeed) return this.tokenSeed;
    if (this.tokenSeedPromise) return this.tokenSeedPromise;

    this.tokenSeedPromise = (async () => {
      try {
        const stored = await this.ctx.secrets.get(MCP_TOKEN_SEED_SECRET_KEY);
        if (stored && stored.length >= 32) {
          this.tokenSeed = stored;
          return stored;
        }
        const created = randomBytes(32).toString('hex');
        await this.ctx.secrets.set(MCP_TOKEN_SEED_SECRET_KEY, created).catch(() => undefined);
        this.tokenSeed = created;
        return created;
      } catch {
        const fallback = randomBytes(32).toString('hex');
        this.tokenSeed = fallback;
        return fallback;
      } finally {
        this.tokenSeedPromise = null;
      }
    })();

    return this.tokenSeedPromise;
  }

  async ensureStarted(): Promise<number> {
    if (this.port !== null && this.server?.listening) {
      return this.port;
    }
    if (this.starting) {
      return this.starting;
    }

    this.starting = (async () => {
      const server = createServer((req, res) => {
        void this.handleHttpRequest(req, res).catch((error) => {
          this.ctx.logger.warn('Cecilia MCP HTTP handler error', error);
          if (!res.headersSent) {
            writeJson(res, 500, {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32603, message: 'Internal server error' },
            });
          } else {
            res.end();
          }
        });
      });

      const savedPort = await this.ctx.storage.global.get<number>(MCP_PORT_STORAGE_KEY).catch(() => undefined);
      const preferredPort = isValidLoopbackPort(savedPort) ? savedPort : DEFAULT_MCP_PORT;

      let boundPort: number;
      try {
        boundPort = await listenLoopback(server, preferredPort);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'EADDRINUSE' || code === 'EACCES') {
          this.ctx.logger.debug(`Preferred MCP port ${preferredPort} unavailable (${code}), falling back to ephemeral`);
          boundPort = await listenLoopback(server, 0);
        } else {
          server.close();
          throw err;
        }
      }

      this.server = server;
      this.port = boundPort;
      if (boundPort !== savedPort) {
        void this.ctx.storage.global.set(MCP_PORT_STORAGE_KEY, boundPort).catch(() => undefined);
      }
      this.ctx.logger.debug(`Cecilia local MCP server listening on 127.0.0.1:${boundPort}`);
      return boundPort;
    })().finally(() => {
      this.starting = null;
    });

    return this.starting;
  }

  async upsertScope(scopeKey: string, config: McpSessionScopeConfig): Promise<McpEndpointDescriptor> {
    const [port, seed] = await Promise.all([this.ensureStarted(), this.ensureTokenSeed()]);
    const scopeId = scopeKey.replace(/[^a-zA-Z0-9_-]/g, '_');
    const existing = this.scopes.get(scopeId);
    if (existing) {
      existing.config = config;
      if (config.runtime) {
        existing.runtime = config.runtime;
      }
      return {
        scopeId: existing.scopeId,
        url: `http://127.0.0.1:${port}/mcp/${existing.scopeId}`,
        token: existing.token,
      };
    }

    const token = createHmac('sha256', seed).update(scopeId).digest('hex');
    const runtime = config.runtime ?? createCeciliaToolRuntime(this.ctx, config.boundPeer);
    this.scopes.set(scopeId, {
      scopeId,
      token,
      config,
      runtime,
      mcpSessionIds: new Set(),
    });

    return {
      scopeId,
      url: `http://127.0.0.1:${port}/mcp/${scopeId}`,
      token,
    };
  }

  getScopeRuntime(scopeKey: string): CeciliaToolRuntime | undefined {
    const scopeId = scopeKey.replace(/[^a-zA-Z0-9_-]/g, '_');
    return this.scopes.get(scopeId)?.runtime;
  }

  removeScope(scopeKey: string): void {
    const scopeId = scopeKey.replace(/[^a-zA-Z0-9_-]/g, '_');
    this.scopes.delete(scopeId);
  }

  dispose(): void {
    this.scopes.clear();
    this.port = null;
    this.starting = null;
    if (this.server) {
      try {
        this.server.closeAllConnections?.();
        this.server.close();
      } catch {
        // Ignore close errors during teardown.
      }
      this.server = null;
    }
  }

  private resolveScope(req: IncomingMessage): { scope?: RegisteredScope; status?: number; message?: string } {
    // Reject browser cross-origin requests to protect against DNS rebinding.
    const origin = req.headers.origin;
    if (origin && typeof origin === 'string' && origin.trim().length > 0) {
      return { status: 403, message: 'Forbidden origin' };
    }

    const rawUrl = req.url ?? '/';
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    const match = /^\/mcp\/([a-zA-Z0-9_-]+)$/.exec(parsed.pathname);
    if (!match) {
      return { status: 404, message: 'Not found' };
    }

    const scope = this.scopes.get(match[1]);
    if (!scope) {
      return { status: 404, message: 'Unknown MCP session scope' };
    }

    const authHeader = req.headers.authorization;
    const expected = `Bearer ${scope.token}`;
    if (typeof authHeader !== 'string' || !safeTokenEquals(authHeader.trim(), expected)) {
      return { status: 401, message: 'Unauthorized' };
    }

    return { scope };
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const resolved = this.resolveScope(req);
    if (!resolved.scope) {
      writeJson(res, resolved.status ?? 404, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: resolved.message ?? 'Not found' },
      });
      return;
    }
    const scope = resolved.scope;
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE' });
      res.end();
      return;
    }

    if (method === 'DELETE') {
      const sid = req.headers['mcp-session-id'];
      if (typeof sid === 'string') {
        scope.mcpSessionIds.delete(sid);
      }
      res.writeHead(200);
      res.end();
      return;
    }

    if (method !== 'POST') {
      res.writeHead(405, { Allow: 'POST, DELETE' });
      res.end();
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readRequestBody(req);
    } catch (error) {
      writeJson(res, 413, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: formatError(error) },
      });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    const extraHeaders: Record<string, string> = {};
    if (Array.isArray(parsed)) {
      const responses: JsonRpcResponse[] = [];
      for (const item of parsed) {
        const result = await this.dispatchJsonRpc(scope, item as JsonRpcRequest, extraHeaders);
        if (result) responses.push(result);
      }
      if (responses.length === 0) {
        res.writeHead(202, extraHeaders);
        res.end();
        return;
      }
      writeJson(res, 200, responses, extraHeaders);
      return;
    }

    const response = await this.dispatchJsonRpc(scope, parsed as JsonRpcRequest, extraHeaders);
    if (!response) {
      res.writeHead(202, extraHeaders);
      res.end();
      return;
    }
    writeJson(res, 200, response, extraHeaders);
  }

  private buildToolMap(scope: RegisteredScope): Record<string, AiToolLike> {
    return createCeciliaReadOnlyTools(this.ctx, scope.config.boundPeer, {
      webFetchEnabled: scope.config.webFetchEnabled,
      webToolsApiKey: scope.config.webToolsApiKey,
      runtime: scope.runtime,
      requestBatchApproval: scope.config.requestBatchApproval,
    }) as unknown as Record<string, AiToolLike>;
  }

  private async dispatchJsonRpc(
    scope: RegisteredScope,
    request: JsonRpcRequest,
    extraHeaders: Record<string, string>,
  ): Promise<JsonRpcResponse | null> {
    if (!request || typeof request !== 'object' || typeof request.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: request?.id ?? null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const hasId = request.id !== undefined && request.id !== null;
    const id = request.id ?? null;

    // Notifications (no `id`) require no JSON-RPC response body.
    if (!hasId) {
      return null;
    }

    switch (request.method) {
      case 'initialize': {
        const clientVersion =
          typeof request.params?.protocolVersion === 'string'
            ? request.params.protocolVersion
            : DEFAULT_MCP_PROTOCOL_VERSION;
        const mcpSessionId = randomUUID();
        scope.mcpSessionIds.add(mcpSessionId);
        extraHeaders['Mcp-Session-Id'] = mcpSessionId;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: MCP_SERVER_NAME,
              version: MCP_SERVER_VERSION,
            },
          },
        };
      }

      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };

      case 'tools/list': {
        const toolsMap = this.buildToolMap(scope);
        const tools = Object.entries(toolsMap).map(([name, def]) => ({
          name,
          description: def.description ?? '',
          inputSchema: toMcpInputSchema(def.inputSchema),
        }));
        return {
          jsonrpc: '2.0',
          id,
          result: { tools },
        };
      }

      case 'tools/call': {
        const name = typeof request.params?.name === 'string' ? request.params.name.trim() : '';
        const rawArgs =
          request.params?.arguments && typeof request.params.arguments === 'object' ? request.params.arguments : {};
        const toolsMap = this.buildToolMap(scope);
        const toolDef = toolsMap[name];
        if (!toolDef || typeof toolDef.execute !== 'function') {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `未知工具：${name || '(空)'}` }],
              isError: true,
            },
          };
        }

        try {
          const parsedInput = toolDef.inputSchema instanceof z.ZodType ? toolDef.inputSchema.parse(rawArgs) : rawArgs;
          const toolCallId = `mcp-${randomUUID().slice(0, 8)}`;
          const abortSignal = scope.config.getAbortSignal?.();
          const output = await toolDef.execute(parsedInput, {
            toolCallId,
            messages: [],
            abortSignal,
          });
          const summary = summarizeToolResult(name, output);
          scope.config.onToolCompleted?.(name, summary);
          const content = toMcpContentBlocks(toolDef, toolCallId, parsedInput, output);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content,
              isError: false,
            },
          };
        } catch (error) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: formatError(error) }],
              isError: true,
            },
          };
        }
      }

      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${request.method}` },
        };
    }
  }
}
