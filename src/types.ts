import type { Peer } from '@acidify/cecilia-plugin-sdk/model';

export const CONTEXT_COMPACT_THRESHOLD = 258_000;

export type ProviderKind = 'openai-compatible' | 'openai' | 'anthropic' | 'google';

export interface ProviderConfig {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  models: string[];
  enabled: boolean;
}

/** Provider record returned to the renderer (never exposes raw API keys). */
export interface PublicProviderConfig extends ProviderConfig {
  hasApiKey: boolean;
}

export interface AgentSettings {
  lastProviderId: string;
  lastModelId: string;
  systemPrompt: string;
}

export interface AgentStateSnapshot {
  providers: PublicProviderConfig[];
  settings: AgentSettings;
  activeProfileId: string | null;
}

export interface AgentImageAttachment {
  kind: 'image' | 'url';
  fileId?: string;
  url?: string;
  label?: string;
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

export interface AgentContextSnapshot {
  /** Current context occupancy in tokens (total prompt tokens including cached). */
  usedTokens: number;
  /** Hardcoded auto-compaction threshold (258K). */
  limitTokens: number;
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
}

export interface AgentSession extends AgentSessionSummary {
  messages: AgentMessage[];
  /** Rolling summary of earlier turns folded by auto-compaction. */
  compactedSummary?: string;
  /** Last message ID (inclusive) covered by `compactedSummary`. */
  compactedUpToMessageId?: string;
  /** Latest known context occupancy for this session. */
  context?: AgentContextSnapshot;
  /** Present when the main process currently has an active streaming run for this session. */
  activeRunId?: string | null;
  activeAssistantMessageId?: string | null;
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
}

export interface FetchModelsInput {
  providerId?: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey?: string;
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

export const PROVIDER_KIND_LABELS: Record<ProviderKind, string> = {
  openai: 'OpenAI Responses',
  'openai-compatible': 'OpenAI Chat Completions',
  anthropic: 'Anthropic Messages',
  google: 'Google Generative AI',
};

export const PROVIDER_DEFAULT_BASE_URLS: Record<ProviderKind, string> = {
  openai: 'https://api.openai.com/v1',
  'openai-compatible': 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta',
};

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  lastProviderId: '',
  lastModelId: '',
  systemPrompt: '',
};
