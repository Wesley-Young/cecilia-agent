import type { MainExtensionContext } from '@acidify/cecilia-plugin-sdk/main';
import { type Peer, peerKey } from '@acidify/cecilia-plugin-sdk/model';

import {
  type AgentSession,
  type AgentSessionSummary,
  type AgentSettings,
  type AgentStateSnapshot,
  DEFAULT_AGENT_SETTINGS,
  type ProviderConfig,
  type PublicProviderConfig,
  type UpsertProviderInput,
} from '../types.ts';

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const PROVIDERS_KEY = 'providers';
const SETTINGS_KEY = 'settings';
const FALLBACK_SESSION_PREFIX = 'session:';
const MAX_SESSIONS = 100;

function secretKeyForProvider(providerId: string): string {
  const safeId = providerId.replace(/[^\w-]/g, '_');
  return `provider_${safeId}_apiKey`;
}

function sanitizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function sanitizeModels(models: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of models) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function toSessionSummary(session: AgentSession): AgentSessionSummary {
  return {
    id: session.id,
    title: session.title,
    scope: session.scope,
    peer: session.peer,
    peerTitle: session.peerTitle,
    messageCount: session.messages.length,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

export function chatSessionIdForPeer(peer: Peer): string {
  return `chat-${peerKey(peer).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

export class AgentStore {
  private readonly ctx: MainExtensionContext;

  constructor(ctx: MainExtensionContext) {
    this.ctx = ctx;
  }

  async getProviders(): Promise<ProviderConfig[]> {
    const stored = await this.ctx.storage.global.get<ProviderConfig[]>(PROVIDERS_KEY);
    if (!Array.isArray(stored)) return [];
    return stored.filter((item) => item && typeof item.id === 'string' && typeof item.kind === 'string');
  }

  async getProvider(providerId: string): Promise<ProviderConfig | undefined> {
    const providers = await this.getProviders();
    return providers.find((item) => item.id === providerId);
  }

  async getProviderApiKey(providerId: string): Promise<string | undefined> {
    return this.ctx.secrets.get(secretKeyForProvider(providerId));
  }

  async getPublicProviders(): Promise<PublicProviderConfig[]> {
    const providers = await this.getProviders();
    return Promise.all(
      providers.map(async (provider) => {
        const key = await this.getProviderApiKey(provider.id);
        return {
          ...provider,
          hasApiKey: Boolean(key && key.trim().length > 0),
        };
      }),
    );
  }

  async getSettings(): Promise<AgentSettings> {
    const stored = await this.ctx.storage.global.get<Partial<AgentSettings>>(SETTINGS_KEY);
    return {
      ...DEFAULT_AGENT_SETTINGS,
      ...stored,
      systemPrompt: typeof stored?.systemPrompt === 'string' ? stored.systemPrompt : '',
    };
  }

  async getStateSnapshot(): Promise<AgentStateSnapshot> {
    const [providers, settings] = await Promise.all([this.getPublicProviders(), this.getSettings()]);
    return {
      providers,
      settings,
      activeProfileId: this.ctx.account.getActiveProfileId(),
    };
  }

  async upsertProvider(input: UpsertProviderInput): Promise<AgentStateSnapshot> {
    const providers = await this.getProviders();
    const id = input.id?.trim() || `prov-${randomUUID().slice(0, 8)}`;
    const nextRecord: ProviderConfig = {
      id,
      name: input.name.trim() || '未命名供应商',
      kind: input.kind,
      baseUrl: sanitizeBaseUrl(input.baseUrl),
      models: sanitizeModels(input.models),
      enabled: input.enabled,
    };

    if (input.apiKey !== undefined) {
      const trimmedKey = input.apiKey.trim();
      if (trimmedKey.length > 0) {
        await this.ctx.secrets.set(secretKeyForProvider(id), trimmedKey);
      } else {
        await this.ctx.secrets.delete(secretKeyForProvider(id));
      }
    }

    const existingIndex = providers.findIndex((item) => item.id === id);
    if (existingIndex >= 0) {
      providers[existingIndex] = nextRecord;
    } else {
      providers.push(nextRecord);
    }
    await this.ctx.storage.global.set(PROVIDERS_KEY, providers);

    // Remember the first enabled model automatically if none has been selected yet.
    const settings = await this.getSettings();
    if ((!settings.lastProviderId || !settings.lastModelId) && nextRecord.enabled && nextRecord.models[0]) {
      await this.ctx.storage.global.set(SETTINGS_KEY, {
        ...settings,
        lastProviderId: nextRecord.id,
        lastModelId: nextRecord.models[0],
      });
    }

    return this.getStateSnapshot();
  }

  async deleteProvider(providerId: string): Promise<AgentStateSnapshot> {
    const providers = await this.getProviders();
    const remaining = providers.filter((item) => item.id !== providerId);
    await this.ctx.storage.global.set(PROVIDERS_KEY, remaining);
    await this.ctx.secrets.delete(secretKeyForProvider(providerId));

    const settings = await this.getSettings();
    if (settings.lastProviderId === providerId) {
      const fallback = remaining.find((item) => item.enabled && item.models.length > 0);
      await this.ctx.storage.global.set(SETTINGS_KEY, {
        ...settings,
        lastProviderId: fallback?.id ?? '',
        lastModelId: fallback?.models[0] ?? '',
      });
    }

    return this.getStateSnapshot();
  }

  async updateSettings(patch: Partial<AgentSettings>): Promise<AgentStateSnapshot> {
    const current = await this.getSettings();
    const next: AgentSettings = {
      ...current,
      ...patch,
      systemPrompt: typeof patch.systemPrompt === 'string' ? patch.systemPrompt : current.systemPrompt,
    };
    await this.ctx.storage.global.set(SETTINGS_KEY, next);
    return this.getStateSnapshot();
  }

  private getSessionsDir(): string | null {
    const profileDir = this.ctx.storage.getProfileDir();
    if (!profileDir) return null;
    return join(profileDir, 'sessions');
  }

  private sessionFilePath(dir: string, sessionId: string): string {
    const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return join(dir, `${safeId}.json`);
  }

  async listSessions(scope?: 'global' | 'chat'): Promise<AgentSessionSummary[]> {
    const sessions = await this.readAllSessions();
    const filtered = scope ? sessions.filter((item) => item.scope === scope) : sessions;
    filtered.sort((a, b) => b.updatedAt - a.updatedAt);
    return filtered.map(toSessionSummary);
  }

  async getSession(sessionId: string): Promise<AgentSession | null> {
    const dir = this.getSessionsDir();
    if (dir) {
      try {
        const raw = await readFile(this.sessionFilePath(dir, sessionId), 'utf8');
        const parsed = JSON.parse(raw) as AgentSession;
        if (parsed && typeof parsed.id === 'string' && Array.isArray(parsed.messages)) {
          return parsed;
        }
      } catch {
        return null;
      }
    }
    const stored = await this.ctx.storage.profile.get<AgentSession>(`${FALLBACK_SESSION_PREFIX}${sessionId}`);
    return stored ?? null;
  }

  async saveSession(session: AgentSession): Promise<void> {
    const dir = this.getSessionsDir();
    if (dir) {
      await mkdir(dir, { recursive: true });
      const target = this.sessionFilePath(dir, session.id);
      const temp = `${target}.${randomUUID().slice(0, 6)}.tmp`;
      await writeFile(temp, JSON.stringify(session), 'utf8');
      await rename(temp, target);
      return;
    }
    await this.ctx.storage.profile.set(`${FALLBACK_SESSION_PREFIX}${session.id}`, session);
  }

  async deleteSession(sessionId: string): Promise<void> {
    const dir = this.getSessionsDir();
    if (dir) {
      try {
        await unlink(this.sessionFilePath(dir, sessionId));
      } catch {
        // Ignore missing session files.
      }
      return;
    }
    await this.ctx.storage.profile.delete(`${FALLBACK_SESSION_PREFIX}${sessionId}`);
  }

  async createSession(input: {
    id?: string;
    scope: 'global' | 'chat';
    peer?: Peer;
    peerTitle?: string;
    title?: string;
  }): Promise<AgentSession> {
    const now = Date.now();
    const session: AgentSession = {
      id: input.id ?? `sess-${randomUUID().slice(0, 10)}`,
      title: input.title?.trim() || (input.scope === 'chat' ? input.peerTitle || '会话助手' : '新对话'),
      scope: input.scope,
      peer: input.peer,
      peerTitle: input.peerTitle,
      messageCount: 0,
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
    await this.saveSession(session);
    await this.pruneOldSessions();
    return session;
  }

  async getOrCreateChatSession(peer: Peer, peerTitle?: string): Promise<AgentSession> {
    const id = chatSessionIdForPeer(peer);
    const existing = await this.getSession(id);
    if (existing) {
      if (peerTitle && existing.peerTitle !== peerTitle) {
        existing.peerTitle = peerTitle;
        existing.title = peerTitle;
        await this.saveSession(existing);
      }
      return existing;
    }
    return this.createSession({
      id,
      scope: 'chat',
      peer,
      peerTitle,
      title: peerTitle || '会话助手',
    });
  }

  private async readAllSessions(): Promise<AgentSession[]> {
    const dir = this.getSessionsDir();
    if (dir) {
      try {
        const files = await readdir(dir);
        const sessions: AgentSession[] = [];
        for (const file of files) {
          if (!file.endsWith('.json')) continue;
          try {
            const raw = await readFile(join(dir, file), 'utf8');
            const parsed = JSON.parse(raw) as AgentSession;
            if (parsed && typeof parsed.id === 'string' && Array.isArray(parsed.messages)) {
              sessions.push(parsed);
            }
          } catch {
            // Skip corrupted session files.
          }
        }
        return sessions;
      } catch {
        return [];
      }
    }

    const keys = await this.ctx.storage.profile.keys(FALLBACK_SESSION_PREFIX);
    const sessions: AgentSession[] = [];
    for (const key of keys) {
      const value = await this.ctx.storage.profile.get<AgentSession>(key);
      if (value && typeof value.id === 'string' && Array.isArray(value.messages)) {
        sessions.push(value);
      }
    }
    return sessions;
  }

  private async pruneOldSessions(): Promise<void> {
    const sessions = await this.readAllSessions();
    if (sessions.length <= MAX_SESSIONS) return;
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    const stale = sessions.slice(MAX_SESSIONS);
    await Promise.all(stale.map((item) => this.deleteSession(item.id)));
  }
}
