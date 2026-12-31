import type { MainExtensionContext } from '@acidify/cecilia-plugin-sdk/main';
import { type Peer, samePeer } from '@acidify/cecilia-plugin-sdk/model';

import {
  type AcpProviderConfig,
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
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const PROVIDERS_KEY = 'providers';
const SETTINGS_KEY = 'settings';
const WEB_TOOLS_API_KEY_SECRET = 'deepseek_web_tools_apiKey';
const SESSIONS_INDEX_FILENAME = 'sessions-index.json';
const SESSIONS_INDEX_VERSION = 2;
const MAX_SESSIONS = 100;
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_ATTACHMENTS_TOTAL_BYTES = 100 * 1024 * 1024;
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
    throw new Error('图片不能超过 4 MB');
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

function sanitizeAcpConfig(raw: AcpProviderConfig | undefined): AcpProviderConfig | undefined {
  if (!raw) return undefined;
  const command = raw.command.trim();
  const args = Array.isArray(raw.args)
    ? raw.args.map((item) => String(item).trim()).filter((item) => item.length > 0)
    : [];
  const cwd = raw.cwd?.trim() || undefined;
  const thoughtLevel = raw.thoughtLevel?.trim() || undefined;
  const mode = raw.mode?.trim() || undefined;
  const permissionPolicy =
    raw.permissionPolicy === 'ask' || raw.permissionPolicy === 'allow-all' ? raw.permissionPolicy : 'deny-local';
  const preset = raw.preset || 'custom';
  return {
    preset,
    command,
    args,
    ...(cwd ? { cwd } : {}),
    permissionPolicy,
    ...(thoughtLevel ? { thoughtLevel } : {}),
    ...(mode ? { mode } : {}),
  };
}

interface PersistedAgentMessage extends Omit<AgentMessage, 'text'> {
  text?: string;
}

interface PersistedAgentSession
  extends Omit<AgentSession, 'messages' | 'activeRunId' | 'activeAssistantMessageId' | 'pendingPermissions'> {
  messages: PersistedAgentMessage[];
}

interface SessionsIndexFile {
  version: number;
  sessions: AgentSessionSummary[];
}

function isValidSessionSummary(raw: unknown): raw is AgentSessionSummary {
  if (!raw || typeof raw !== 'object') return false;
  const item = raw as Record<string, unknown>;
  return (
    typeof item.id === 'string' &&
    typeof item.title === 'string' &&
    (item.scope === 'global' || item.scope === 'chat') &&
    typeof item.messageCount === 'number' &&
    typeof item.createdAt === 'number' &&
    typeof item.updatedAt === 'number'
  );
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
  const {
    activeRunId: _runId,
    activeAssistantMessageId: _msgId,
    pendingPermissions: _perms,
    messages,
    ...rest
  } = session;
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
  private readonly indexCache = new Map<string, AgentSessionSummary[]>();
  private readonly indexLoadInFlight = new Map<string, Promise<AgentSessionSummary[]>>();
  private indexWriteChain: Promise<void> = Promise.resolve();

  constructor(ctx: MainExtensionContext) {
    this.ctx = ctx;
  }

  /**
   * Ensures the active profile's session index is loaded (and runs the one-time legacy redundant-field migration when
   * rebuilding from disk). Safe to call opportunistically on plugin activation or account switch.
   */
  async ensureIndexReady(): Promise<void> {
    const profileDir = this.ctx.storage.getProfileDir();
    if (!profileDir) return;
    await this.loadIndex(profileDir).catch((error) => {
      this.ctx.logger.warn('Failed to initialize agent sessions index', error);
    });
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
    const acp = input.kind === 'acp' ? sanitizeAcpConfig(input.acp) : undefined;
    if (input.kind === 'acp' && !acp?.command) {
      throw new Error('请填写 ACP 可执行命令');
    }
    const nextRecord: ProviderConfig = {
      id,
      name: input.name.trim() || '未命名供应商',
      kind: input.kind,
      baseUrl: input.kind === 'acp' ? '' : sanitizeBaseUrl(input.baseUrl),
      models: sanitizeModels(input.models),
      enabled: input.enabled,
      ...(acp ? { acp } : {}),
    };

    if (input.kind === 'acp') {
      await this.ctx.secrets.delete(secretKeyForProvider(id));
    } else if (input.apiKey !== undefined) {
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

  private safeSessionId(sessionId: string): string {
    return sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  private getSessionAttachmentsDir(sessionId: string): string | null {
    const profileDir = this.ctx.storage.getProfileDir();
    if (!profileDir) return null;
    return join(profileDir, 'attachments', this.safeSessionId(sessionId));
  }

  async saveSessionAttachment(
    sessionId: string,
    dataUrl: string,
    label?: string,
  ): Promise<{ kind: 'local'; localId: string; mimeType: string; label?: string }> {
    const decoded = decodeInlineImageDataUrl(dataUrl);
    const profileDir = this.requireProfileDir();
    const dir = join(profileDir, 'attachments', this.safeSessionId(sessionId));
    await mkdir(dir, { recursive: true });
    const localId = `att-${randomUUID().slice(0, 10)}.${decoded.ext}`;
    await writeFile(join(dir, localId), decoded.data);
    void this.reclaimAttachments(profileDir, sessionId).catch((error) => {
      this.ctx.logger.warn('Failed to reclaim agent attachment storage', error);
    });
    return {
      kind: 'local',
      localId,
      mimeType: decoded.mimeType,
      label,
    };
  }

  private async measureDirectoryBytes(dirPath: string): Promise<number> {
    try {
      const entries = await readdir(dirPath, { withFileTypes: true });
      let total = 0;
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        try {
          const info = await stat(join(dirPath, entry.name));
          total += info.size;
        } catch {
          // Ignore files removed concurrently.
        }
      }
      return total;
    } catch {
      return 0;
    }
  }

  /**
   * Removes orphaned attachment folders whose parent session no longer exists, and enforces a total per-profile
   * attachment disk budget (`MAX_ATTACHMENTS_TOTAL_BYTES`) by evicting the oldest non-protected sessions first.
   */
  private async reclaimAttachments(profileDir: string, protectedSessionId?: string): Promise<void> {
    const attachmentsRoot = join(profileDir, 'attachments');
    const entries = await readdir(attachmentsRoot, { withFileTypes: true }).catch(() => null);
    if (!entries) return;

    const sessions = await this.loadIndex(profileDir);
    const bySafeId = new Map<string, AgentSessionSummary>();
    for (const item of sessions) {
      bySafeId.set(this.safeSessionId(item.id), item);
    }

    const protectedSafeId = protectedSessionId ? this.safeSessionId(protectedSessionId) : null;
    const activeDirs: Array<{ safeId: string; dirPath: string; bytes: number; updatedAt: number }> = [];
    let totalBytes = 0;

    for (const entry of entries) {
      const entryPath = join(attachmentsRoot, entry.name);
      if (!entry.isDirectory()) continue;
      const owner = bySafeId.get(entry.name);
      if (!owner && entry.name !== protectedSafeId) {
        await rm(entryPath, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      const bytes = await this.measureDirectoryBytes(entryPath);
      if (bytes === 0 && entry.name !== protectedSafeId) {
        await rm(entryPath, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      totalBytes += bytes;
      activeDirs.push({
        safeId: entry.name,
        dirPath: entryPath,
        bytes,
        updatedAt: owner?.updatedAt ?? Date.now(),
      });
    }

    if (totalBytes <= MAX_ATTACHMENTS_TOTAL_BYTES) return;

    activeDirs.sort((a, b) => a.updatedAt - b.updatedAt);
    for (const item of activeDirs) {
      if (totalBytes <= MAX_ATTACHMENTS_TOTAL_BYTES) break;
      if (item.safeId === protectedSafeId) continue;
      await rm(item.dirPath, { recursive: true, force: true }).catch(() => undefined);
      totalBytes -= item.bytes;
    }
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

  private indexFilePath(profileDir: string): string {
    return join(profileDir, SESSIONS_INDEX_FILENAME);
  }

  private async writeJsonAtomic(targetPath: string, payload: unknown): Promise<void> {
    const temp = `${targetPath}.${randomUUID().slice(0, 6)}.tmp`;
    await writeFile(temp, JSON.stringify(payload), 'utf8');
    await rename(temp, targetPath);
  }

  private enqueueIndexWrite(profileDir: string, sessions: readonly AgentSessionSummary[]): Promise<void> {
    const snapshot = sessions.map((item) => ({ ...item }));
    this.indexCache.set(profileDir, snapshot);
    const task = async () => {
      await mkdir(profileDir, { recursive: true });
      const payload: SessionsIndexFile = {
        version: SESSIONS_INDEX_VERSION,
        sessions: snapshot,
      };
      await this.writeJsonAtomic(this.indexFilePath(profileDir), payload);
    };
    const next = this.indexWriteChain.then(task, task);
    this.indexWriteChain = next.catch(() => undefined);
    return next;
  }

  /**
   * Migration (v1.2.0, 2026-12-31): introduces `sessions-index.json` (version 2) to eliminate O(N) full session JSON
   * scans on every listing/Copilot open, and rewrites legacy session files that duplicated assistant `parts` into
   * top-level `text`/`reasoning`/`toolCalls` fields so disk usage drops by ~50%.
   */
  private async rebuildIndexAndMigrateLegacySessions(profileDir: string): Promise<AgentSessionSummary[]> {
    const sessionsDir = join(profileDir, 'sessions');
    const summaries: AgentSessionSummary[] = [];
    let migratedFiles = 0;

    try {
      const files = await readdir(sessionsDir);
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const filePath = join(sessionsDir, file);
        try {
          const raw = await readFile(filePath, 'utf8');
          const parsed = JSON.parse(raw) as PersistedAgentSession;
          if (!parsed || typeof parsed.id !== 'string' || !Array.isArray(parsed.messages)) continue;
          const hydrated = hydrateSessionFromDisk(parsed);
          if (sessionHasRedundantMessageFields(parsed)) {
            await this.writeJsonAtomic(filePath, serializeSessionForDisk(hydrated));
            migratedFiles += 1;
          }
          summaries.push(toSessionSummary(hydrated));
        } catch {
          // Skip corrupted session files.
        }
      }
    } catch {
      // Sessions directory does not exist yet for a brand-new profile.
    }

    summaries.sort((a, b) => b.updatedAt - a.updatedAt);
    await this.enqueueIndexWrite(profileDir, summaries);
    if (migratedFiles > 0) {
      this.ctx.logger.info(`Migrated ${migratedFiles} legacy agent session file(s) to deduplicated parts format`);
    }
    void this.reclaimAttachments(profileDir).catch(() => undefined);
    return summaries;
  }

  private async loadIndex(profileDir: string): Promise<AgentSessionSummary[]> {
    const cached = this.indexCache.get(profileDir);
    if (cached) return cached;

    const inFlight = this.indexLoadInFlight.get(profileDir);
    if (inFlight) return inFlight;

    const loader = (async () => {
      try {
        const raw = await readFile(this.indexFilePath(profileDir), 'utf8');
        const parsed = JSON.parse(raw) as Partial<SessionsIndexFile>;
        if (parsed && parsed.version === SESSIONS_INDEX_VERSION && Array.isArray(parsed.sessions)) {
          const valid = parsed.sessions.filter(isValidSessionSummary).sort((a, b) => b.updatedAt - a.updatedAt);
          this.indexCache.set(profileDir, valid);
          return valid;
        }
      } catch {
        // Missing, unreadable, or legacy index — rebuild from disk and migrate legacy sessions.
      }
      return await this.rebuildIndexAndMigrateLegacySessions(profileDir);
    })();

    this.indexLoadInFlight.set(profileDir, loader);
    try {
      return await loader;
    } finally {
      if (this.indexLoadInFlight.get(profileDir) === loader) {
        this.indexLoadInFlight.delete(profileDir);
      }
    }
  }

  private async upsertIndexEntry(profileDir: string, summary: AgentSessionSummary): Promise<void> {
    await this.loadIndex(profileDir);
    const current = this.indexCache.get(profileDir) ?? [];
    const next = [summary, ...current.filter((item) => item.id !== summary.id)].sort(
      (a, b) => b.updatedAt - a.updatedAt,
    );
    await this.enqueueIndexWrite(profileDir, next);
  }

  private async removeIndexEntries(profileDir: string, sessionIds: ReadonlySet<string>): Promise<void> {
    if (sessionIds.size === 0) return;
    await this.loadIndex(profileDir);
    const current = this.indexCache.get(profileDir) ?? [];
    const next = current.filter((item) => !sessionIds.has(item.id));
    if (next.length !== current.length) {
      await this.enqueueIndexWrite(profileDir, next);
    }
  }

  private async removeIndexEntry(profileDir: string, sessionId: string): Promise<void> {
    await this.removeIndexEntries(profileDir, new Set([sessionId]));
  }

  async listSessions(scope?: 'global' | 'chat'): Promise<AgentSessionSummary[]> {
    const profileDir = this.ctx.storage.getProfileDir();
    if (!profileDir) return [];
    const sessions = await this.loadIndex(profileDir);
    const filtered = scope ? sessions.filter((item) => item.scope === scope) : sessions;
    return filtered.map((item) => ({ ...item }));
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
    const profileDir = this.requireProfileDir();
    const dir = join(profileDir, 'sessions');
    await mkdir(dir, { recursive: true });
    await this.writeJsonAtomic(this.sessionFilePath(dir, session.id), serializeSessionForDisk(session));
    await this.upsertIndexEntry(profileDir, toSessionSummary(session));
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.clearSessionAttachments(sessionId);
    const profileDir = this.ctx.storage.getProfileDir();
    if (!profileDir) return;
    try {
      await unlink(this.sessionFilePath(join(profileDir, 'sessions'), sessionId));
    } catch {
      // Ignore missing session files.
    }
    await this.removeIndexEntry(profileDir, sessionId);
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
    const profileDir = this.ctx.storage.getProfileDir();
    if (!profileDir) return [];
    const sessions = await this.loadIndex(profileDir);
    return sessions
      .filter((item) => item.scope === 'chat' && item.peer && samePeer(item.peer, peer) && item.messageCount > 0)
      .map((item) => ({ ...item }));
  }

  async getOrCreateChatSession(peer: Peer, peerTitle?: string, options?: { fresh?: boolean }): Promise<AgentSession> {
    const profileDir = this.requireProfileDir();
    const indexed = await this.loadIndex(profileDir);
    const matched = indexed.filter((item) => item.scope === 'chat' && item.peer && samePeer(item.peer, peer));

    if (options?.fresh) {
      const emptySummary = matched.find((item) => item.messageCount === 0);
      if (emptySummary) {
        const existingEmpty = await this.getSession(emptySummary.id);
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
          if (changed) {
            existingEmpty.updatedAt = Date.now();
            await this.saveSession(existingEmpty);
          }
          return existingEmpty;
        }
        await this.removeIndexEntry(profileDir, emptySummary.id);
      }
      return this.createSession({
        scope: 'chat',
        peer,
        peerTitle,
        title: '新对话',
      });
    }

    const latestSummary = matched[0];
    if (latestSummary) {
      const latest = await this.getSession(latestSummary.id);
      if (latest) {
        if (peerTitle && latest.peerTitle !== peerTitle) {
          latest.peerTitle = peerTitle;
          await this.saveSession(latest);
        }
        return latest;
      }
      await this.removeIndexEntry(profileDir, latestSummary.id);
    }

    return this.createSession({
      scope: 'chat',
      peer,
      peerTitle,
      title: '新对话',
    });
  }

  private async pruneOldSessions(): Promise<void> {
    const profileDir = this.ctx.storage.getProfileDir();
    if (!profileDir) return;
    const sessions = await this.loadIndex(profileDir);
    if (sessions.length > MAX_SESSIONS) {
      const stale = sessions.slice(MAX_SESSIONS);
      const staleIds = new Set(stale.map((item) => item.id));
      const sessionsDir = join(profileDir, 'sessions');
      await Promise.all(
        stale.map(async (item) => {
          await this.clearSessionAttachments(item.id);
          await unlink(this.sessionFilePath(sessionsDir, item.id)).catch(() => undefined);
        }),
      );
      await this.removeIndexEntries(profileDir, staleIds);
    }
    await this.reclaimAttachments(profileDir).catch(() => undefined);
  }
}
