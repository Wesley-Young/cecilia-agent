import type { MainExtensionContext } from '@acidify/cecilia-plugin-sdk/main';
import { type Peer, samePeer } from '@acidify/cecilia-plugin-sdk/model';

import {
  type AgentMessage,
  type AgentSession,
  type AgentSessionSummary,
  type AgentSettings,
  type AgentStateSnapshot,
  type AgentToolCallRecord,
  DEFAULT_AGENT_SETTINGS,
  type ProviderConfig,
  type PublicProviderConfig,
  type UpdateAgentSettingsInput,
  type UpsertProviderInput,
} from '../types.ts';

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const PROVIDERS_KEY = 'providers';
const SETTINGS_KEY = 'settings';
const WEB_TOOLS_API_KEY_SECRET = 'deepseek_web_tools_apiKey';
const MAX_SESSIONS = 100;
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
const LOCAL_ATTACHMENT_ID_RE = /^[a-zA-Z0-9_-]+\.(png|jpg|gif|webp)$/;
const DATA_URL_IMAGE_RE = /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i;

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

export function decodeInlineImageDataUrl(dataUrl: string): { data: Uint8Array; mimeType: string; ext: string } {
  const match = DATA_URL_IMAGE_RE.exec(dataUrl.trim());
  if (!match) {
    throw new Error('仅支持 PNG、JPEG、GIF 或 WebP 图片');
  }
  const rawMime = match[1].toLowerCase();
  const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  const ext = MIME_TO_EXT[mimeType];
  if (!ext) {
    throw new Error('不支持的图片格式');
  }
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.byteLength === 0) {
    throw new Error('图片内容为空');
  }
  if (buffer.byteLength > MAX_INLINE_IMAGE_BYTES) {
    throw new Error('单张图片不能超过 4 MB');
  }
  return {
    data: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
    mimeType,
    ext,
  };
}

export function isOfficialDeepSeekUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl.trim());
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      parsed.hostname.toLowerCase() === 'api.deepseek.com'
    );
  } catch {
    return false;
  }
}

function findReusableDeepSeekProvider(providers: readonly PublicProviderConfig[]): PublicProviderConfig | null {
  const candidates = providers.filter((p) => p.hasApiKey && isOfficialDeepSeekUrl(p.baseUrl));
  if (candidates.length === 0) return null;
  return candidates.find((p) => p.enabled) ?? candidates[0];
}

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

interface PersistedAgentMessage extends Omit<AgentMessage, 'text'> {
  text?: string;
}

interface PersistedAgentSession extends Omit<AgentSession, 'messages' | 'activeRunId' | 'activeAssistantMessageId'> {
  messages: PersistedAgentMessage[];
}

export function sessionHasRedundantMessageFields(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const messages = (raw as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return false;
  for (const item of messages) {
    if (!item || typeof item !== 'object') continue;
    const msg = item as Record<string, unknown>;
    if (Array.isArray(msg.parts) && msg.parts.length > 0) {
      if ('text' in msg || 'reasoning' in msg || 'toolCalls' in msg) {
        return true;
      }
    }
  }
  return false;
}

function serializeMessageForDisk(msg: AgentMessage): PersistedAgentMessage {
  if (msg.role === 'assistant' && msg.parts && msg.parts.length > 0) {
    const { text: _text, reasoning: _reasoning, toolCalls: _toolCalls, ...rest } = msg;
    return rest;
  }
  return msg;
}

export function serializeSessionForDisk(session: AgentSession): PersistedAgentSession {
  const { activeRunId: _runId, activeAssistantMessageId: _msgId, messages, ...rest } = session;
  return {
    ...rest,
    messageCount: messages.length,
    messages: messages.map(serializeMessageForDisk),
  };
}

function hydrateMessageFromDisk(raw: PersistedAgentMessage): AgentMessage {
  const parts = Array.isArray(raw.parts) && raw.parts.length > 0 ? raw.parts : undefined;
  if (!parts) {
    return {
      ...raw,
      text: typeof raw.text === 'string' ? raw.text : '',
    };
  }

  const textBlocks: string[] = [];
  let reasoning = '';
  const toolCalls: AgentToolCallRecord[] = [];

  for (const part of parts) {
    if (part.type === 'text') {
      if (part.text) textBlocks.push(part.text);
    } else if (part.type === 'reasoning') {
      if (part.text) reasoning += part.text;
    } else if (part.type === 'tool-call') {
      toolCalls.push(part.toolCall);
    }
  }

  const derivedText = textBlocks.join('\n\n');
  const fallbackText = typeof raw.text === 'string' ? raw.text : '';
  const text = derivedText || fallbackText;

  return {
    ...raw,
    text,
    reasoning: reasoning.trim() ? reasoning : undefined,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    parts,
  };
}

export function hydrateSessionFromDisk(raw: PersistedAgentSession): AgentSession {
  const messages = raw.messages.map(hydrateMessageFromDisk);
  return {
    ...raw,
    messageCount: messages.length,
    messages,
  };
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
      webFetchEnabled: typeof stored?.webFetchEnabled === 'boolean' ? stored.webFetchEnabled : true,
      webToolsEnabled: Boolean(stored?.webToolsEnabled),
    };
  }

  async getWebToolsStandaloneApiKey(): Promise<string | undefined> {
    return this.ctx.secrets.get(WEB_TOOLS_API_KEY_SECRET);
  }

  /**
   * Resolves the effective DeepSeek Web Tools API key when enabled:
   * 1. Dedicated standalone key saved in `ctx.secrets` (if set);
   * 2. Reused API key from an official `api.deepseek.com` provider (preferring enabled providers).
   */
  async resolveWebToolsApiKey(): Promise<string | undefined> {
    const settings = await this.getSettings();
    if (!settings.webToolsEnabled) return undefined;

    const standalone = (await this.getWebToolsStandaloneApiKey())?.trim();
    if (standalone) return standalone;

    const providers = await this.getPublicProviders();
    const matched = findReusableDeepSeekProvider(providers);
    if (!matched) return undefined;
    return (await this.getProviderApiKey(matched.id))?.trim() || undefined;
  }

  async getStateSnapshot(): Promise<AgentStateSnapshot> {
    const [providers, settings, standaloneKey] = await Promise.all([
      this.getPublicProviders(),
      this.getSettings(),
      this.getWebToolsStandaloneApiKey(),
    ]);
    const reusable = findReusableDeepSeekProvider(providers);
    return {
      providers,
      settings,
      hasWebToolsApiKey: Boolean(standaloneKey && standaloneKey.trim().length > 0),
      reusableDeepSeekProvider: reusable ? { id: reusable.id, name: reusable.name } : null,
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

  async updateSettings(patch: UpdateAgentSettingsInput): Promise<AgentStateSnapshot> {
    if (patch.webToolsApiKey !== undefined) {
      const trimmed = patch.webToolsApiKey.trim();
      if (trimmed.length > 0) {
        await this.ctx.secrets.set(WEB_TOOLS_API_KEY_SECRET, trimmed);
      } else {
        await this.ctx.secrets.delete(WEB_TOOLS_API_KEY_SECRET);
      }
    }

    const { webToolsApiKey: _secret, ...settingsPatch } = patch;
    const current = await this.getSettings();
    const next: AgentSettings = {
      ...current,
      ...settingsPatch,
      systemPrompt: typeof settingsPatch.systemPrompt === 'string' ? settingsPatch.systemPrompt : current.systemPrompt,
      webFetchEnabled:
        typeof settingsPatch.webFetchEnabled === 'boolean' ? settingsPatch.webFetchEnabled : current.webFetchEnabled,
      webToolsEnabled:
        typeof settingsPatch.webToolsEnabled === 'boolean' ? settingsPatch.webToolsEnabled : current.webToolsEnabled,
    };
    await this.ctx.storage.global.set(SETTINGS_KEY, next);
    return this.getStateSnapshot();
  }

  private requireProfileDir(): string {
    const profileDir = this.ctx.storage.getProfileDir();
    if (!profileDir) {
      throw new Error('请先登录账号');
    }
    return profileDir;
  }

  private getSessionsDir(): string | null {
    const profileDir = this.ctx.storage.getProfileDir();
    if (!profileDir) return null;
    return join(profileDir, 'sessions');
  }

  private getSessionAttachmentsDir(sessionId: string): string | null {
    const profileDir = this.ctx.storage.getProfileDir();
    if (!profileDir) return null;
    const safeSessionId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return join(profileDir, 'attachments', safeSessionId);
  }

  async saveSessionAttachment(
    sessionId: string,
    dataUrl: string,
    label?: string,
  ): Promise<{ kind: 'local'; localId: string; mimeType: string; label?: string }> {
    const decoded = decodeInlineImageDataUrl(dataUrl);
    const profileDir = this.requireProfileDir();
    const safeSessionId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = join(profileDir, 'attachments', safeSessionId);
    await mkdir(dir, { recursive: true });
    const localId = `att-${randomUUID().slice(0, 10)}.${decoded.ext}`;
    await writeFile(join(dir, localId), decoded.data);
    return {
      kind: 'local',
      localId,
      mimeType: decoded.mimeType,
      label,
    };
  }

  async readSessionAttachment(sessionId: string, localId: string): Promise<{ data: Uint8Array; mimeType: string }> {
    if (!LOCAL_ATTACHMENT_ID_RE.test(localId)) {
      throw new Error('无效的附件标识');
    }
    const dir = this.getSessionAttachmentsDir(sessionId);
    if (!dir) {
      throw new Error('本地附件目录不可用');
    }
    const buffer = await readFile(join(dir, localId));
    if (buffer.byteLength > MAX_INLINE_IMAGE_BYTES) {
      throw new Error('附件体积超过限制');
    }
    const ext = localId.slice(localId.lastIndexOf('.') + 1).toLowerCase();
    const mimeType = EXT_TO_MIME[ext] ?? 'image/png';
    return {
      data: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
      mimeType,
    };
  }

  async clearSessionAttachments(sessionId: string): Promise<void> {
    const dir = this.getSessionAttachmentsDir(sessionId);
    if (!dir) return;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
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
    if (!dir) return null;
    try {
      const raw = await readFile(this.sessionFilePath(dir, sessionId), 'utf8');
      const parsed = JSON.parse(raw) as PersistedAgentSession;
      if (parsed && typeof parsed.id === 'string' && Array.isArray(parsed.messages)) {
        return hydrateSessionFromDisk(parsed);
      }
    } catch {
      // Missing or corrupted session file.
    }
    return null;
  }

  async saveSession(session: AgentSession): Promise<void> {
    const dir = join(this.requireProfileDir(), 'sessions');
    await mkdir(dir, { recursive: true });
    const target = this.sessionFilePath(dir, session.id);
    const temp = `${target}.${randomUUID().slice(0, 6)}.tmp`;
    await writeFile(temp, JSON.stringify(serializeSessionForDisk(session)), 'utf8');
    await rename(temp, target);
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.clearSessionAttachments(sessionId);
    const dir = this.getSessionsDir();
    if (!dir) return;
    try {
      await unlink(this.sessionFilePath(dir, sessionId));
    } catch {
      // Ignore missing session files.
    }
  }

  async createSession(input: {
    id?: string;
    scope: 'global' | 'chat';
    peer?: Peer;
    peerTitle?: string;
    title?: string;
  }): Promise<AgentSession> {
    const now = Date.now();
    const idPrefix = input.scope === 'chat' ? 'chat' : 'sess';
    const session: AgentSession = {
      id: input.id ?? `${idPrefix}-${randomUUID().slice(0, 10)}`,
      title: input.title?.trim() || '新对话',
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

  async listChatSessionsForPeer(peer: Peer): Promise<AgentSessionSummary[]> {
    const sessions = await this.readAllSessions();
    const matched = sessions.filter(
      (item) => item.scope === 'chat' && item.peer && samePeer(item.peer, peer) && item.messages.length > 0,
    );
    matched.sort((a, b) => b.updatedAt - a.updatedAt);
    return matched.map(toSessionSummary);
  }

  async getOrCreateChatSession(peer: Peer, peerTitle?: string, options?: { fresh?: boolean }): Promise<AgentSession> {
    const sessions = await this.readAllSessions();
    const matched = sessions
      .filter((item) => item.scope === 'chat' && item.peer && samePeer(item.peer, peer))
      .sort((a, b) => b.updatedAt - a.updatedAt);

    if (options?.fresh) {
      const existingEmpty = matched.find((item) => item.messages.length === 0);
      if (existingEmpty) {
        let changed = false;
        if (peerTitle && existingEmpty.peerTitle !== peerTitle) {
          existingEmpty.peerTitle = peerTitle;
          changed = true;
        }
        if (existingEmpty.title !== '新对话') {
          existingEmpty.title = '新对话';
          changed = true;
        }
        existingEmpty.updatedAt = Date.now();
        if (changed) {
          await this.saveSession(existingEmpty);
        }
        return existingEmpty;
      }
      return this.createSession({
        scope: 'chat',
        peer,
        peerTitle,
        title: '新对话',
      });
    }

    const latest = matched[0];
    if (latest) {
      if (peerTitle && latest.peerTitle !== peerTitle) {
        latest.peerTitle = peerTitle;
        await this.saveSession(latest);
      }
      return latest;
    }

    return this.createSession({
      scope: 'chat',
      peer,
      peerTitle,
      title: '新对话',
    });
  }

  private async readAllSessions(): Promise<AgentSession[]> {
    const dir = this.getSessionsDir();
    if (!dir) return [];
    try {
      const files = await readdir(dir);
      const sessions: AgentSession[] = [];
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        try {
          const raw = await readFile(join(dir, file), 'utf8');
          const parsed = JSON.parse(raw) as PersistedAgentSession;
          if (parsed && typeof parsed.id === 'string' && Array.isArray(parsed.messages)) {
            sessions.push(hydrateSessionFromDisk(parsed));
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

  private async pruneOldSessions(): Promise<void> {
    const sessions = await this.readAllSessions();
    if (sessions.length <= MAX_SESSIONS) return;
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    const stale = sessions.slice(MAX_SESSIONS);
    await Promise.all(stale.map((item) => this.deleteSession(item.id)));
  }
}
