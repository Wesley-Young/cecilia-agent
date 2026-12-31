import type { MainExtensionContext } from '@acidify/cecilia-plugin-sdk/main';

import type { AcpProviderConfig, FetchModelsOutput, ProviderConfig } from '../../types.ts';
import { AcpClient } from './client.ts';
import { CECILIA_MCP_SERVER_NAME, CeciliaMcpServer, type McpEndpointDescriptor } from './mcp-server.ts';
import { type AcpContextUsageUpdate, type AcpMcpServer, extractModelsAndProbe } from './protocol.ts';

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const IDLE_DISPOSE_MS = 30 * 60 * 1000;

interface PooledClientEntry {
  signature: string;
  client: AcpClient;
  activeRuns: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

function buildConfigSignature(config: AcpProviderConfig): string {
  return JSON.stringify({
    preset: config.preset,
    command: config.command.trim(),
    args: config.args,
  });
}

function resolveMcpBridgeScriptPath(): string | null {
  try {
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      join(currentDir, 'mcp-bridge.mjs'),
      join(currentDir, '..', 'mcp-bridge.mjs'),
      join(currentDir, '..', '..', 'dist', 'mcp-bridge.mjs'),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // Ignore resolution errors.
  }
  return null;
}

export interface AcpManagerOptions {
  onSessionInfoUpdate?: (
    providerId: string,
    remoteSessionId: string,
    info: { title?: string; updatedAt?: string },
  ) => void;
  onUsageUpdate?: (providerId: string, remoteSessionId: string, usage: AcpContextUsageUpdate) => void;
}

/**
 * Manages pooled ACP subprocesses, the shared loopback Cecilia MCP server, and isolated workspaces.
 */
export class AcpManager {
  private readonly ctx: MainExtensionContext;
  private readonly onSessionInfoUpdate?: AcpManagerOptions['onSessionInfoUpdate'];
  private readonly onUsageUpdate?: AcpManagerOptions['onUsageUpdate'];
  readonly mcpServer: CeciliaMcpServer;
  private readonly pool = new Map<string, PooledClientEntry>();
  private readonly connecting = new Map<string, Promise<PooledClientEntry>>();

  constructor(ctx: MainExtensionContext, options: AcpManagerOptions = {}) {
    this.ctx = ctx;
    this.onSessionInfoUpdate = options.onSessionInfoUpdate;
    this.onUsageUpdate = options.onUsageUpdate;
    this.mcpServer = new CeciliaMcpServer(ctx);
  }

  async resolveWorkspaceCwd(config: AcpProviderConfig): Promise<string> {
    const configured = config.cwd?.trim();
    if (configured) {
      return configured;
    }
    const baseDir = this.ctx.storage.getProfileDir() ?? this.ctx.storage.getGlobalDir();
    const isolated = join(baseDir, 'acp-workspace');
    await mkdir(isolated, { recursive: true });
    return isolated;
  }

  buildMcpServerEntry(client: AcpClient, endpoint: McpEndpointDescriptor): AcpMcpServer[] {
    if (client.supportsHttpMcp) {
      return [
        {
          type: 'http',
          name: CECILIA_MCP_SERVER_NAME,
          url: endpoint.url,
          headers: [{ name: 'Authorization', value: `Bearer ${endpoint.token}` }],
        },
      ];
    }

    const bridgePath = resolveMcpBridgeScriptPath();
    if (!bridgePath) {
      this.ctx.logger.warn('ACP harness does not advertise HTTP MCP and mcp-bridge.mjs was not found');
      return [];
    }

    return [
      {
        name: CECILIA_MCP_SERVER_NAME,
        command: process.execPath,
        args: [bridgePath],
        env: [
          { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
          { name: 'CECILIA_MCP_URL', value: endpoint.url },
          { name: 'CECILIA_MCP_TOKEN', value: endpoint.token },
        ],
      },
    ];
  }

  async acquireClient(
    provider: ProviderConfig,
    signal?: AbortSignal,
  ): Promise<{ client: AcpClient; release: () => void }> {
    const acp = provider.acp;
    if (!acp) {
      throw new Error(`供应商「${provider.name}」缺少 ACP 配置`);
    }
    const signature = buildConfigSignature(acp);
    const existing = this.pool.get(provider.id);

    if (existing && existing.signature === signature && existing.client.isAlive) {
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = undefined;
      }
      existing.activeRuns += 1;
      return {
        client: existing.client,
        release: () => this.releaseEntry(provider.id, existing),
      };
    }

    if (existing) {
      this.evictEntry(provider.id, existing);
    }

    let pending = this.connecting.get(provider.id);
    if (!pending) {
      pending = (async () => {
        const client = new AcpClient({
          command: acp.command,
          args: acp.args,
          logger: this.ctx.logger,
          onSessionInfoUpdate: (remoteSessionId, info) => {
            this.onSessionInfoUpdate?.(provider.id, remoteSessionId, info);
          },
          onUsageUpdate: (remoteSessionId, usage) => {
            this.onUsageUpdate?.(provider.id, remoteSessionId, usage);
          },
          onExit: () => {
            const current = this.pool.get(provider.id);
            if (current && current.client === client) {
              if (current.idleTimer) clearTimeout(current.idleTimer);
              this.pool.delete(provider.id);
            }
          },
        });
        try {
          await client.initialize(signal);
        } catch (error) {
          client.dispose();
          throw error;
        }
        const created: PooledClientEntry = {
          signature,
          client,
          activeRuns: 0,
        };
        this.pool.set(provider.id, created);
        return created;
      })();

      this.connecting.set(provider.id, pending);
      void pending.finally(() => {
        if (this.connecting.get(provider.id) === pending) {
          this.connecting.delete(provider.id);
        }
      });
    }

    const entry = await pending;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.activeRuns += 1;
    return {
      client: entry.client,
      release: () => this.releaseEntry(provider.id, entry),
    };
  }

  private releaseEntry(providerId: string, entry: PooledClientEntry): void {
    entry.activeRuns = Math.max(0, entry.activeRuns - 1);
    if (entry.activeRuns > 0 || !entry.client.isAlive) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (entry.activeRuns === 0 && this.pool.get(providerId) === entry) {
        this.evictEntry(providerId, entry);
      }
    }, IDLE_DISPOSE_MS);
    entry.idleTimer.unref?.();
  }

  private evictEntry(providerId: string, entry: PooledClientEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    if (this.pool.get(providerId) === entry) {
      this.pool.delete(providerId);
    }
    entry.client.dispose();
  }

  invalidateProvider(providerId: string): void {
    const existing = this.pool.get(providerId);
    if (existing) {
      this.evictEntry(providerId, existing);
    }
  }

  async closeRemoteSession(providerId: string, remoteSessionId: string): Promise<void> {
    const entry = this.pool.get(providerId);
    if (!entry?.client.isAlive) return;
    await entry.client.closeSession(remoteSessionId);
  }

  async lookupRemoteSessionTitle(providerId: string, remoteSessionId: string, cwd?: string): Promise<string | null> {
    const entry = this.pool.get(providerId);
    if (!entry?.client.isAlive || !entry.client.supportsListSessions) return null;
    try {
      const result = await entry.client.listSessions(cwd ? { cwd } : undefined);
      const matched = result.sessions?.find((item) => item.sessionId === remoteSessionId);
      return typeof matched?.title === 'string' ? matched.title : null;
    } catch {
      return null;
    }
  }

  async probeProvider(acp: AcpProviderConfig, signal?: AbortSignal): Promise<FetchModelsOutput> {
    const probeDir = await mkdtemp(join(tmpdir(), 'cecilia-acp-probe-'));
    const client = new AcpClient({
      command: acp.command,
      args: acp.args,
      logger: this.ctx.logger,
    });
    try {
      const init = await client.initialize(signal);
      const session = await client.newSession({ cwd: probeDir, mcpServers: [] }, signal);
      try {
        return extractModelsAndProbe(init, session);
      } finally {
        await client.closeSession(session.sessionId);
      }
    } finally {
      client.dispose();
      await rm(probeDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  dispose(): void {
    for (const [providerId, entry] of Array.from(this.pool.entries())) {
      this.evictEntry(providerId, entry);
    }
    this.connecting.clear();
    this.mcpServer.dispose();
  }
}
