import type { Peer } from '@acidify/cecilia-plugin-sdk/model';

export const CONTEXT_COMPACT_THRESHOLD = 258_000;

export type ProviderKind = 'openai-compatible' | 'openai' | 'anthropic' | 'google' | 'acp';

export type AcpHarnessPreset = 'agy' | 'claude-code' | 'codex' | 'opencode' | 'custom';

export type AcpPermissionPolicy = 'deny-local' | 'ask' | 'allow-all';

export interface AcpProviderConfig {
  preset: AcpHarnessPreset;
  command: string;
  args: string[];
  /** Optional working directory; omitted uses an isolated empty workspace inside the plugin profile directory. */
  cwd?: string;
  /** Local tool authorization policy for non-Cecilia tools (Cecilia read-only MCP tools are always allowed). */
  permissionPolicy: AcpPermissionPolicy;
  /** Optional default thinking/reasoning effort value (e.g. `low`, `medium`, `high`, `xhigh`). */
  thoughtLevel?: string;
  /** Optional default execution mode (e.g. `default`, `plan`, `auto`). */
  mode?: string;
}

export interface ProviderConfig {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  models: string[];
  enabled: boolean;
  /** Present when `kind === 'acp'`. */
  acp?: AcpProviderConfig;
}

/** Provider record returned to the renderer (never exposes raw API keys). */
export interface PublicProviderConfig extends ProviderConfig {
  hasApiKey: boolean;
}

export interface AgentSettings {
  lastProviderId: string;
  lastModelId: string;
  systemPrompt: string;
  /** Enable local built-in web page fetching (`web_fetch`, no API key required). */
  webFetchEnabled: boolean;
  /** Enable DeepSeek Web Search tool (`api.deepseek.com/v1/tools/search`). */
  webToolsEnabled: boolean;
}

export interface UpdateAgentSettingsInput extends Partial<AgentSettings> {
  /** Standalone DeepSeek Web Tools API key: omit to keep existing, empty string to clear, non-empty to set. */
  webToolsApiKey?: string;
}

export interface AgentStateSnapshot {
  providers: PublicProviderConfig[];
  settings: AgentSettings;
  /** Whether a dedicated standalone DeepSeek Web Tools API key is saved in `ctx.secrets`. */
  hasWebToolsApiKey: boolean;
  /** Official `api.deepseek.com` provider whose API key can be reused automatically when no standalone key is set. */
  reusableDeepSeekProvider: { id: string; name: string } | null;
  activeProfileId: string | null;
}

export interface AgentImageAttachment {
  kind: 'image' | 'url' | 'inline' | 'local';
  fileId?: string;
  url?: string;
  /** Transient base64 data URL submitted from renderer (`kind: 'inline'`); persisted by main as `kind: 'local'`. */
  dataUrl?: string;
  /** Persisted attachment filename inside the session's attachment folder (`kind: 'local'`). */
  localId?: string;
  mimeType?: string;
  label?: string;
}

export interface AgentSelectedMessagesRef {
  peer: Peer;
  peerTitle?: string;
  messageIds: number[];
}

export interface AgentToolCallRecord {
  toolCallId: string;
  toolName: string;
  args: unknown;
  status: 'running' | 'done' | 'error';
  resultSummary?: string;
  error?: string;
  startedAt: number;
  finishedAt?: number;
}

export type AgentMessagePart =
  | { type: 'reasoning'; id: string; text: string }
  | { type: 'text'; id: string; text: string }
  | { type: 'tool-call'; toolCall: AgentToolCallRecord }
  | { type: 'compaction'; id: string; beforeTokens: number; afterTokens: number };

export interface AgentContextCost {
  amount: number;
  currency: string;
}

export interface AgentContextSnapshot {
  /** Current context occupancy in tokens (total prompt tokens including cached). */
  usedTokens: number;
  /** Context window capacity in tokens (258K compaction threshold for direct API providers, or ACP-reported `size`). */
  limitTokens: number;
  /** Origin of this context snapshot (`'acp'` when reported via ACP `usage_update`, otherwise local/API). */
  source?: 'local' | 'acp';
  /** Optional cumulative session cost reported by ACP `usage_update`. */
  cost?: AgentContextCost;
  /** True while compaction summary is currently being generated. */
  compacting?: boolean;
  /** Number of compactions performed in this session. */
  compactionCount?: number;
  /** Timestamp of the most recent compaction. */
  lastCompactedAt?: number;
}

export interface AgentUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
}

export interface AgentMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  reasoning?: string;
  toolCalls?: AgentToolCallRecord[];
  /** Chronological timeline parts for multi-step assistant turns. */
  parts?: AgentMessagePart[];
  attachments?: AgentImageAttachment[];
  selectedMessages?: AgentSelectedMessagesRef;
  modelLabel?: string;
  usage?: AgentUsage;
  error?: string;
  createdAt: number;
}

export type AgentSessionScope = 'global' | 'chat';

export interface AgentSessionSummary {
  id: string;
  title: string;
  scope: AgentSessionScope;
  peer?: Peer;
  peerTitle?: string;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
  /** Transient runtime flag hydrated by the main process when this session has an active run. */
  running?: boolean;
}

export interface AgentPermissionOption {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
}

export interface AgentBatchApprovalItem {
  id: string;
  section: string;
  sectionTitle: string;
  label: string;
  detail?: string;
  meta?: string;
  peer?: Peer;
  /** Optional prerequisite item ID; unchecking the prerequisite disables and skips this item. */
  dependsOnId?: string;
  scope?: 'server' | 'local';
  destructive?: boolean;
  defaultSelected?: boolean;
}

export interface AgentBatchApprovalSpec {
  summary?: string;
  notes?: string[];
  items: AgentBatchApprovalItem[];
}

export interface AgentPermissionRequest {
  requestId: string;
  runId: string;
  sessionId: string;
  assistantMessageId: string;
  toolCallId?: string;
  title: string;
  kind?: string;
  rawInput?: unknown;
  /** When present, renders a fine-grained checklist allowing the user to approve a selected subset in one click. */
  batch?: AgentBatchApprovalSpec;
  options: AgentPermissionOption[];
  createdAt: number;
}

export interface RespondPermissionInput {
  requestId: string;
  optionId?: string;
  cancelled?: boolean;
  /** Item IDs approved by the user when responding to a `batch` permission request. */
  approvedItemIds?: string[];
}

export type AgentSessionTitleSource = 'default' | 'auto' | 'user';

export interface AgentSessionAcpBinding {
  providerId: string;
  remoteSessionId: string;
  cwd: string;
}

export interface AgentSession extends AgentSessionSummary {
  messages: AgentMessage[];
  /** Tracks whether `title` is the initial prompt snippet, auto-generated, or explicitly set by the user. */
  titleSource?: AgentSessionTitleSource;
  /** Rolling summary of earlier turns folded by auto-compaction. */
  compactedSummary?: string;
  /** Last message ID (inclusive) covered by `compactedSummary`. */
  compactedUpToMessageId?: string;
  /** Latest known context occupancy for this session. */
  context?: AgentContextSnapshot;
  /** Bound remote ACP session metadata when this conversation runs through an ACP harness. */
  acpBinding?: AgentSessionAcpBinding;
  /** Present when the main process currently has an active streaming run for this session. */
  activeRunId?: string | null;
  activeAssistantMessageId?: string | null;
  /** Transient pending permission requests waiting for user action during an active ACP run. */
  pendingPermissions?: AgentPermissionRequest[];
}

export interface UpsertProviderInput {
  id?: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  models: string[];
  enabled: boolean;
  /** Omit to leave existing key untouched; pass empty string to clear; pass non-empty string to update. */
  apiKey?: string;
  /** Present when `kind === 'acp'`. */
  acp?: AcpProviderConfig;
}

export interface FetchModelsInput {
  providerId?: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey?: string;
  acp?: AcpProviderConfig;
}

export interface AcpProbeSummary {
  agentName?: string;
  agentVersion?: string;
  supportsHttpMcp: boolean;
  supportsImagePrompt: boolean;
  thoughtLevels?: Array<{ value: string; name: string }>;
  modes?: Array<{ value: string; name: string; description?: string }>;
  defaultThoughtLevel?: string;
  defaultMode?: string;
}

export interface FetchModelsOutput {
  models: string[];
  acpProbe?: AcpProbeSummary;
}

export interface CreateSessionInput {
  scope?: AgentSessionScope;
  peer?: Peer;
  peerTitle?: string;
  title?: string;
}

export interface RunAgentInput {
  sessionId: string;
  prompt: string;
  providerId?: string;
  modelId?: string;
  peer?: Peer;
  peerTitle?: string;
  attachments?: AgentImageAttachment[];
  selectedMessages?: AgentSelectedMessagesRef;
}

export interface RunAgentOutput {
  runId: string;
  sessionId: string;
  userMessageId: string;
  assistantMessageId: string;
}

export interface RegenerateAgentInput {
  sessionId: string;
  providerId?: string;
  modelId?: string;
  peer?: Peer;
  peerTitle?: string;
}

export type CompactSessionInput = RegenerateAgentInput;

export type AgentStreamEvent =
  | {
      type: 'run:start';
      runId: string;
      sessionId: string;
      sessionTitle: string;
      providerId: string;
      modelId: string;
      userMessage: AgentMessage;
      assistantMessage: AgentMessage;
      /** When regenerating, replaces the previous assistant message with this id. */
      replacedAssistantMessageId?: string;
    }
  | {
      type: 'run:reasoning-delta';
      runId: string;
      sessionId: string;
      assistantMessageId: string;
      partId: string;
      delta: string;
    }
  | {
      type: 'run:text-delta';
      runId: string;
      sessionId: string;
      assistantMessageId: string;
      partId: string;
      delta: string;
    }
  | {
      type: 'run:tool-call';
      runId: string;
      sessionId: string;
      assistantMessageId: string;
      toolCall: AgentToolCallRecord;
    }
  | {
      type: 'run:tool-result';
      runId: string;
      sessionId: string;
      assistantMessageId: string;
      toolCallId: string;
      resultSummary: string;
      finishedAt: number;
    }
  | {
      type: 'run:tool-error';
      runId: string;
      sessionId: string;
      assistantMessageId: string;
      toolCallId: string;
      error: string;
      finishedAt: number;
    }
  | {
      type: 'run:context';
      runId: string;
      sessionId: string;
      context: AgentContextSnapshot;
    }
  | {
      type: 'run:compaction';
      runId: string;
      sessionId: string;
      assistantMessageId: string;
      part: { type: 'compaction'; id: string; beforeTokens: number; afterTokens: number };
    }
  | {
      type: 'run:permission-request';
      runId: string;
      sessionId: string;
      assistantMessageId: string;
      request: AgentPermissionRequest;
    }
  | {
      type: 'run:permission-resolved';
      runId: string;
      sessionId: string;
      requestId: string;
    }
  | {
      type: 'run:finish';
      runId: string;
      sessionId: string;
      assistantMessageId: string;
      usage?: AgentUsage;
      aborted?: boolean;
    }
  | {
      type: 'run:error';
      runId: string;
      sessionId: string;
      assistantMessageId: string;
      error: string;
    }
  | {
      type: 'session:updated';
      session: AgentSessionSummary;
    }
  | {
      type: 'session:deleted';
      sessionId: string;
    }
  | {
      type: 'state:updated';
      state: AgentStateSnapshot;
    };

export const PROVIDER_KIND_LABELS = {
  openai: 'OpenAI Responses',
  'openai-compatible': 'OpenAI Chat Completions',
  anthropic: 'Anthropic Messages',
  google: 'Google Generative AI',
  acp: '本地代理 (ACP)',
} satisfies Record<ProviderKind, string>;

export const PROVIDER_DEFAULT_BASE_URLS = {
  openai: 'https://api.openai.com/v1',
  'openai-compatible': 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta',
  acp: '',
} satisfies Record<ProviderKind, string>;

export const ACP_PERMISSION_POLICY_LABELS = {
  'deny-local': '仅 Cecilia 只读工具（推荐）',
  ask: '本地工具每次确认',
  'allow-all': '自动允许全部工具',
} satisfies Record<AcpPermissionPolicy, string>;

export const ACP_PRESETS = {
  agy: { label: 'Antigravity', defaultName: 'Antigravity', command: 'agy', args: ['acp'] },
  'claude-code': { label: 'Claude Code', defaultName: 'Claude Code', command: 'claude-code-acp', args: [] },
  codex: { label: 'Codex', defaultName: 'Codex', command: 'codex-acp', args: [] },
  opencode: { label: 'OpenCode', defaultName: 'OpenCode', command: 'opencode', args: ['acp'] },
  custom: { label: '自定义命令', defaultName: '', command: '', args: [] },
} satisfies Record<AcpHarnessPreset, { label: string; defaultName: string; command: string; args: string[] }>;

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  lastProviderId: '',
  lastModelId: '',
  systemPrompt: '',
  webFetchEnabled: true,
  webToolsEnabled: false,
};
