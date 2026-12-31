import type { ExtensionLogger } from '@acidify/cecilia-plugin-sdk/main';

import {
  type AcpContentBlock,
  type AcpContextUsageUpdate,
  type AcpInitializeResult,
  type AcpMcpServer,
  type AcpPromptResult,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionInfoResult,
  type AcpSessionListResult,
  type AcpSessionUpdateParams,
  extractContextUsageUpdate,
} from './protocol.ts';
import { resolveAcpBinary } from './resolve-binary.ts';

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_STDERR_CHARS = 4_000;

interface JsonRpcIncoming {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface AcpClientOptions {
  command: string;
  args: string[];
  logger: ExtensionLogger;
  onExit?: (error?: Error) => void;
  onSessionInfoUpdate?: (sessionId: string, info: { title?: string; updatedAt?: string }) => void;
  onUsageUpdate?: (sessionId: string, usage: AcpContextUsageUpdate) => void;
}

export type AcpUpdateListener = (params: AcpSessionUpdateParams) => void;
export type AcpPermissionHandler = (params: AcpRequestPermissionParams) => Promise<AcpRequestPermissionResult>;

function formatJsonRpcError(error: { code?: number; message?: string; data?: unknown }, fallback: string): string {
  const base = error.message?.trim() || fallback;
  if (error.data && typeof error.data === 'object' && 'details' in error.data) {
    const details = (error.data as { details?: unknown }).details;
    if (typeof details === 'string' && details.trim() && !base.includes(details.trim())) {
      return `${base}: ${details.trim()}`;
    }
  }
  return base;
}

/**
 * Minimal NDJSON JSON-RPC 2.0 client over stdio for communicating with local ACP harnesses (such as `agy acp`).
 */
export class AcpClient {
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly logger: ExtensionLogger;
  private readonly onExitCallback?: (error?: Error) => void;
  private readonly onSessionInfoUpdateCallback?: (
    sessionId: string,
    info: { title?: string; updatedAt?: string },
  ) => void;
  private readonly onUsageUpdateCallback?: (sessionId: string, usage: AcpContextUsageUpdate) => void;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly sessionUpdateListeners = new Map<string, AcpUpdateListener>();
  private readonly sessionPermissionHandlers = new Map<string, AcpPermissionHandler>();
  private readonly latestUsageBySession = new Map<string, AcpContextUsageUpdate>();
  private nextId = 1;
  private stdoutBuf = '';
  private stderrTail = '';
  private closed = false;
  private initResult: AcpInitializeResult | null = null;

  constructor(options: AcpClientOptions) {
    this.logger = options.logger;
    this.onExitCallback = options.onExit;
    this.onSessionInfoUpdateCallback = options.onSessionInfoUpdate;
    this.onUsageUpdateCallback = options.onUsageUpdate;

    const resolved = resolveAcpBinary(options.command);
    this.proc = spawn(resolved.command, options.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: resolved.env,
      windowsHide: true,
    });

    this.proc.stdout.setEncoding('utf8');
    this.proc.stderr.setEncoding('utf8');

    this.proc.stdout.on('data', (chunk: string) => {
      this.stdoutBuf += chunk;
      let newlineIdx = this.stdoutBuf.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = this.stdoutBuf.slice(0, newlineIdx).trim();
        this.stdoutBuf = this.stdoutBuf.slice(newlineIdx + 1);
        if (line) {
          this.handleLine(line);
        }
        newlineIdx = this.stdoutBuf.indexOf('\n');
      }
    });

    this.proc.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-MAX_STDERR_CHARS);
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) {
          this.logger.debug(`[ACP stderr] ${trimmed}`);
        }
      }
    });

    this.proc.on('error', (err) => {
      this.handleClosed(new Error(`启动 ACP 进程失败：${err.message}`));
    });

    this.proc.on('close', (code, signal) => {
      const detail = this.stderrTail.trim().split(/\r?\n/).slice(-3).join(' | ');
      const reason =
        code === 0
          ? 'ACP 进程已退出'
          : `ACP 进程异常退出（code=${String(code ?? signal ?? 'unknown')}）${detail ? `：${detail}` : ''}`;
      this.handleClosed(new Error(reason));
    });
  }

  get isAlive(): boolean {
    return !this.closed && this.proc.exitCode === null && !this.proc.killed;
  }

  get initializeResult(): AcpInitializeResult | null {
    return this.initResult;
  }

  get supportsHttpMcp(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.mcpCapabilities?.http);
  }

  get supportsImagePrompt(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.promptCapabilities?.image);
  }

  get supportsLoadSession(): boolean {
    const caps = this.initResult?.agentCapabilities;
    return Boolean(caps?.loadSession || caps?.sessionCapabilities?.load);
  }

  get supportsResumeSession(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.sessionCapabilities?.resume);
  }

  get supportsCloseSession(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.sessionCapabilities?.close);
  }

  get supportsListSessions(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.sessionCapabilities?.list);
  }

  get supportsAntigravitySystemPromptAppend(): boolean {
    return Boolean(this.initResult?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append);
  }

  getLatestUsage(sessionId: string): AcpContextUsageUpdate | undefined {
    return this.latestUsageBySession.get(sessionId);
  }

  setSessionHandlers(
    sessionId: string,
    handlers: {
      onUpdate: AcpUpdateListener;
      onPermissionRequest: AcpPermissionHandler;
    },
  ): () => void {
    this.sessionUpdateListeners.set(sessionId, handlers.onUpdate);
    this.sessionPermissionHandlers.set(sessionId, handlers.onPermissionRequest);
    return () => {
      if (this.sessionUpdateListeners.get(sessionId) === handlers.onUpdate) {
        this.sessionUpdateListeners.delete(sessionId);
      }
      if (this.sessionPermissionHandlers.get(sessionId) === handlers.onPermissionRequest) {
        this.sessionPermissionHandlers.delete(sessionId);
      }
    };
  }

  private writeMessage(payload: unknown): void {
    if (this.closed || !this.proc.stdin.writable) {
      throw new Error('ACP 进程连接已关闭');
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendRequest<T>(
    method: string,
    params: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('ACP 进程已退出'));
    }
    if (options?.signal?.aborted) {
      return Promise.reject(new Error('操作已取消'));
    }

    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const cleanupAbort = () => {
        options?.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(new Error('操作已取消'));
      };

      const entry: PendingRequest = {
        method,
        resolve: (value) => {
          cleanupAbort();
          resolve(value as T);
        },
        reject: (err) => {
          cleanupAbort();
          reject(err);
        },
      };

      if (options?.timeoutMs && options.timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          cleanupAbort();
          reject(new Error(`ACP 请求 ${method} 超时`));
        }, options.timeoutMs);
      }

      if (options?.signal) {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, entry);
      try {
        this.writeMessage({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        cleanupAbort();
        reject(error instanceof Error ? error : new Error('发送 ACP 请求失败'));
      }
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (this.closed || !this.proc.stdin.writable) return;
    try {
      this.writeMessage({ jsonrpc: '2.0', method, params });
    } catch {
      // Best-effort notification.
    }
  }

  private handleLine(line: string): void {
    let msg: JsonRpcIncoming;
    try {
      msg = JSON.parse(line) as JsonRpcIncoming;
    } catch {
      this.logger.debug(`[ACP stdout non-json] ${line.slice(0, 200)}`);
      return;
    }

    // Response to a client->agent request.
    if (msg.id !== undefined && msg.method === undefined) {
      const numericId = typeof msg.id === 'number' ? msg.id : Number(msg.id);
      const pending = this.pending.get(numericId);
      if (!pending) return;
      this.pending.delete(numericId);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(new Error(formatJsonRpcError(msg.error, `ACP ${pending.method} 调用失败`)));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Agent->client notification.
    if (msg.method && msg.id === undefined) {
      if (msg.method === 'session/update' && msg.params && typeof msg.params === 'object') {
        const params = msg.params as AcpSessionUpdateParams;
        if (params.update?.sessionUpdate === 'session_info_update' && this.onSessionInfoUpdateCallback) {
          try {
            this.onSessionInfoUpdateCallback(params.sessionId, {
              title: typeof params.update.title === 'string' ? params.update.title : undefined,
              updatedAt: typeof params.update.updatedAt === 'string' ? params.update.updatedAt : undefined,
            });
          } catch (error) {
            this.logger.warn('ACP session_info_update listener threw', error);
          }
        }
        const usageUpdate = extractContextUsageUpdate(params.update);
        if (usageUpdate && typeof params.sessionId === 'string' && params.sessionId) {
          this.latestUsageBySession.set(params.sessionId, usageUpdate);
          if (this.onUsageUpdateCallback) {
            try {
              this.onUsageUpdateCallback(params.sessionId, usageUpdate);
            } catch (error) {
              this.logger.warn('ACP usage_update listener threw', error);
            }
          }
        }
        const listener = this.sessionUpdateListeners.get(params.sessionId);
        if (listener) {
          try {
            listener(params);
          } catch (error) {
            this.logger.warn('ACP session/update listener threw', error);
          }
        }
      }
      return;
    }

    // Agent->client request (requires JSON-RPC response).
    if (msg.method && msg.id !== undefined) {
      void this.handleAgentRequest(msg.id, msg.method, msg.params);
    }
  }

  private async handleAgentRequest(id: string | number, method: string, params: unknown): Promise<void> {
    if (method === 'session/request_permission' && params && typeof params === 'object') {
      const typed = params as AcpRequestPermissionParams;
      const handler = this.sessionPermissionHandlers.get(typed.sessionId);
      if (!handler) {
        this.respondSafe(id, { outcome: { outcome: 'cancelled' } });
        return;
      }
      try {
        const result = await handler(typed);
        this.respondSafe(id, result);
      } catch {
        this.respondSafe(id, { outcome: { outcome: 'cancelled' } });
      }
      return;
    }

    this.respondErrorSafe(id, -32601, `Unsupported client method: ${method}`);
  }

  private respondSafe(id: string | number, result: unknown): void {
    if (this.closed) return;
    try {
      this.writeMessage({ jsonrpc: '2.0', id, result });
    } catch {
      // Ignore write failures during shutdown.
    }
  }

  private respondErrorSafe(id: string | number, code: number, message: string): void {
    if (this.closed) return;
    try {
      this.writeMessage({ jsonrpc: '2.0', id, error: { code, message } });
    } catch {
      // Ignore write failures during shutdown.
    }
  }

  private handleClosed(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    this.sessionUpdateListeners.clear();
    this.sessionPermissionHandlers.clear();
    this.latestUsageBySession.clear();
    this.onExitCallback?.(error);
  }

  async initialize(signal?: AbortSignal): Promise<AcpInitializeResult> {
    const result = await this.sendRequest<AcpInitializeResult>(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: 'cecilia-agent',
          version: '1.2.0',
        },
      },
      { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS, signal },
    );
    this.initResult = result;
    return result;
  }

  async newSession(
    params: {
      cwd: string;
      mcpServers: AcpMcpServer[];
      meta?: Record<string, unknown>;
    },
    signal?: AbortSignal,
  ): Promise<AcpSessionInfoResult> {
    return this.sendRequest<AcpSessionInfoResult>(
      'session/new',
      {
        cwd: params.cwd,
        mcpServers: params.mcpServers,
        ...(params.meta ? { _meta: params.meta } : {}),
      },
      { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS, signal },
    );
  }

  async loadSession(
    params: {
      sessionId: string;
      cwd: string;
      mcpServers: AcpMcpServer[];
    },
    signal?: AbortSignal,
  ): Promise<AcpSessionInfoResult> {
    const method = this.supportsLoadSession ? 'session/load' : 'session/resume';
    const result = await this.sendRequest<Partial<AcpSessionInfoResult> | undefined>(
      method,
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers,
      },
      { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS, signal },
    );
    return {
      ...(result ?? {}),
      sessionId: result?.sessionId || params.sessionId,
    };
  }

  async closeSession(sessionId: string): Promise<void> {
    this.latestUsageBySession.delete(sessionId);
    if (!this.isAlive || !this.supportsCloseSession) return;
    await this.sendRequest('session/close', { sessionId }, { timeoutMs: 5_000 }).catch(() => undefined);
  }

  async listSessions(params?: { cwd?: string }, signal?: AbortSignal): Promise<AcpSessionListResult> {
    if (!this.isAlive || !this.supportsListSessions) {
      return { sessions: [] };
    }
    return this.sendRequest<AcpSessionListResult>(
      'session/list',
      { ...(params?.cwd ? { cwd: params.cwd } : {}) },
      { timeoutMs: 10_000, signal },
    );
  }

  async setConfigOption(sessionId: string, configId: string, value: string, signal?: AbortSignal): Promise<void> {
    await this.sendRequest('session/set_config_option', { sessionId, configId, value }, { timeoutMs: 15_000, signal });
  }

  async setModel(sessionId: string, modelId: string, signal?: AbortSignal): Promise<void> {
    await this.sendRequest('session/set_model', { sessionId, modelId }, { timeoutMs: 15_000, signal });
  }

  async prompt(
    params: {
      sessionId: string;
      prompt: AcpContentBlock[];
    },
    signal?: AbortSignal,
  ): Promise<AcpPromptResult> {
    // Prompt turns can legitimately run for several minutes; rely on explicit cancellation instead of a short timeout.
    return this.sendRequest<AcpPromptResult>(
      'session/prompt',
      {
        sessionId: params.sessionId,
        prompt: params.prompt,
      },
      { signal },
    );
  }

  cancel(sessionId: string): void {
    this.sendNotification('session/cancel', { sessionId });
  }

  dispose(): void {
    if (!this.closed) {
      this.handleClosed(new Error('ACP 连接已关闭'));
    }
    try {
      this.proc.stdin.end();
    } catch {
      // Ignore stdin close errors.
    }
    if (this.proc.exitCode === null && !this.proc.killed) {
      try {
        this.proc.kill('SIGTERM');
      } catch {
        // Ignore kill errors.
      }
      const procRef = this.proc;
      const forceTimer = setTimeout(() => {
        if (procRef.exitCode === null && !procRef.killed) {
          try {
            procRef.kill('SIGKILL');
          } catch {
            // Ignore force-kill errors.
          }
        }
      }, 2_000);
      forceTimer.unref?.();
    }
  }
}
