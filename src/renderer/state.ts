import type { Peer } from '@acidify/cecilia-plugin-sdk/model';
import { peerKey } from '@acidify/cecilia-plugin-sdk/model';
import type { RendererExtensionContext } from '@acidify/cecilia-plugin-sdk/renderer';
import { useEffect, useState } from 'react';

import type {
  AgentImageAttachment,
  AgentSelectedMessagesRef,
  AgentStateSnapshot,
  AgentStreamEvent,
  PublicProviderConfig,
} from '../types.ts';

export interface PendingPromptRequest {
  id: string;
  target: 'global' | 'chat';
  peer?: Peer;
  peerTitle?: string;
  prompt: string;
  attachments?: AgentImageAttachment[];
  selectedMessages?: AgentSelectedMessagesRef;
  /** When true, opens a fresh empty Copilot session instead of appending to the previous conversation. */
  startNewSession?: boolean;
}

type PromptListener = (req: PendingPromptRequest) => void;

let pendingQueue: PendingPromptRequest[] = [];
const promptListeners = new Set<PromptListener>();
let activeCopilotCloser: (() => void) | null = null;

export function registerCopilotCloseHandler(handler: () => void): () => void {
  activeCopilotCloser = handler;
  return () => {
    if (activeCopilotCloser === handler) {
      activeCopilotCloser = null;
    }
  };
}

export function requestAnimatedCopilotClose(fallbackClose: () => void): void {
  if (activeCopilotCloser) {
    activeCopilotCloser();
  } else {
    fallbackClose();
  }
}

export function dispatchPendingPrompt(req: Omit<PendingPromptRequest, 'id'>): void {
  const full: PendingPromptRequest = {
    ...req,
    id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
  };
  pendingQueue = [...pendingQueue, full];
  for (const listener of promptListeners) {
    listener(full);
  }
}

export function peekPendingPrompt(predicate: (req: PendingPromptRequest) => boolean): PendingPromptRequest | undefined {
  return pendingQueue.find(predicate);
}

export function consumePendingPrompt(
  predicate: (req: PendingPromptRequest) => boolean,
): PendingPromptRequest | undefined {
  const index = pendingQueue.findIndex(predicate);
  if (index === -1) return undefined;
  const [matched] = pendingQueue.splice(index, 1);
  return matched;
}

export function subscribePendingPrompts(listener: PromptListener): () => void {
  promptListeners.add(listener);
  return () => {
    promptListeners.delete(listener);
  };
}

export interface PendingCopilotSessionFocus {
  peer: Peer;
  sessionId: string;
}

type CopilotFocusListener = (req: PendingCopilotSessionFocus) => void;

let pendingCopilotFocus: PendingCopilotSessionFocus | null = null;
const copilotFocusListeners = new Set<CopilotFocusListener>();

export function dispatchCopilotSessionFocus(req: PendingCopilotSessionFocus): void {
  pendingCopilotFocus = req;
  for (const listener of copilotFocusListeners) {
    listener(req);
  }
}

export function consumeCopilotSessionFocus(peer: Peer): PendingCopilotSessionFocus | undefined {
  if (!pendingCopilotFocus || peerKey(pendingCopilotFocus.peer) !== peerKey(peer)) {
    return undefined;
  }
  const matched = pendingCopilotFocus;
  pendingCopilotFocus = null;
  return matched;
}

export function subscribeCopilotSessionFocus(listener: CopilotFocusListener): () => void {
  copilotFocusListeners.add(listener);
  return () => {
    copilotFocusListeners.delete(listener);
  };
}

export function matchesChatPrompt(req: PendingPromptRequest, peer: Peer): boolean {
  return req.target === 'chat' && Boolean(req.peer && peerKey(req.peer) === peerKey(peer));
}

export function useAgentState(ctx: RendererExtensionContext): {
  state: AgentStateSnapshot | null;
  loading: boolean;
  refresh: () => Promise<void>;
} {
  const [state, setState] = useState<AgentStateSnapshot | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    void ctx.rpc
      .query<AgentStateSnapshot>('state.get')
      .then((next) => {
        if (!active) return;
        setState(next);
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setLoading(false);
      });

    const off = ctx.rpc.onEvent<AgentStreamEvent>('agent:event', (event) => {
      if (event.type === 'state:updated') {
        setState(event.state);
      }
    });

    return () => {
      active = false;
      off();
    };
  }, [ctx]);

  const refresh = async () => {
    const next = await ctx.rpc.query<AgentStateSnapshot>('state.get');
    setState(next);
  };

  return { state, loading, refresh };
}

export function resolveSelectedModel(
  state: AgentStateSnapshot | null,
): { provider: PublicProviderConfig; modelId: string } | null {
  if (!state) return null;
  const enabled = state.providers.filter((p) => p.enabled && p.models.length > 0);
  if (enabled.length === 0) return null;

  const provider = enabled.find((p) => p.id === state.settings.lastProviderId) ?? enabled[0];
  const targetModelId = provider.id === state.settings.lastProviderId ? state.settings.lastModelId : '';
  const modelId = targetModelId && provider.models.includes(targetModelId) ? targetModelId : provider.models[0];

  if (!modelId) return null;
  return { provider, modelId };
}

export const TOOL_LABELS: Record<string, string> = {
  get_account_info: '获取账号信息',
  list_conversations: '读取会话列表',
  get_recent_messages: '查看最近消息',
  get_messages_around: '查看消息上下文',
  get_messages_in_range: '按时间查看消息',
  get_conversation_calendar: '查询会话活跃日历',
  list_conversation_senders: '查看本地发言人',
  analyze_conversation_stats: '统计会话活跃度',
  analyze_activity_overview: '盘点全局聊天活跃度',
  search_messages: '搜索聊天记录',
  list_contact_categories: '查看联系人分组',
  list_friends: '查询好友列表',
  list_groups: '查询群聊列表',
  get_user_profile: '查看用户资料',
  get_group_members: '查看群成员',
  apply_contact_changes: '整理联系人分组与备注',
  expand_forward: '展开合并转发',
  inspect_image: '查看聊天图片',
  read_chat_file: '读取聊天文件',
  web_search: '联网搜索',
  web_fetch: '读取网页',
};

const MCP_SCHEMA_TOOL_RE = /[/\\]mcp[/\\]cecilia(?:_[a-z0-9]+)?[/\\]([a-z0-9_]+)\.json$/i;

export function formatToolLabel(toolName: string): string {
  const direct = TOOL_LABELS[toolName];
  if (direct) return direct;
  const schemaMatch = MCP_SCHEMA_TOOL_RE.exec(toolName.trim());
  if (schemaMatch?.[1]) {
    const inner = TOOL_LABELS[schemaMatch[1]];
    return inner ? `加载「${inner}」定义` : '加载工具定义';
  }
  return toolName;
}
