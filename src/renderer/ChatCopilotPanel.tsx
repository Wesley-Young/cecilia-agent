import { type Conversation, type Peer, peerKey, samePeer } from '@acidify/cecilia-plugin-sdk/model';
import { getCeciliaSdk, type RendererExtensionContext } from '@acidify/cecilia-plugin-sdk/renderer';
import { AlertDialog, Button, Popover, Tooltip } from '@acidify/cecilia-plugin-sdk/ui';
import { Check, ChevronDown, Maximize2, Plus, Trash2, X } from 'lucide-react';
import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { AgentSession, AgentSessionSummary, AgentStreamEvent } from '../types.ts';
import { AgentChatPane, type AgentChatStarter, type AgentDraftTransfer } from './AgentChatPane.tsx';
import { ModelPicker } from './ModelPicker.tsx';
import {
  consumeCopilotSessionFocus,
  consumePendingPrompt,
  matchesChatPrompt,
  type PendingPromptRequest,
  peekPendingPrompt,
  registerCopilotCloseHandler,
  subscribeCopilotSessionFocus,
  subscribePendingPrompts,
  useAgentState,
} from './state.ts';
import { workspaceStore } from './workspace-store.ts';

const COPILOT_WIDTH_STORAGE_KEY = 'cecilia-agent:copilot-width';
const DEFAULT_COPILOT_WIDTH = 340;
const MIN_COPILOT_WIDTH = 280;
const MAX_COPILOT_WIDTH = 520;
const CLOSE_TRANSITION_MS = 200;

const COPILOT_STARTERS: readonly AgentChatStarter[] = [
  { label: '速览最近聊天', prompt: '看看这个会话最近 50 条消息都在聊什么，按话题速览重点，关键处加上跳转链接。' },
  { label: '整理链接与文件', prompt: '翻一下近期聊天里分享的链接、工具或文件，整理成清单并加上跳转链接。' },
  { label: '翻找历史记录', prompt: '翻一下这里之前聊过「」的记录，梳理来龙去脉并加上跳转链接。' },
];

function formatRelativeTime(timestampMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const d = new Date(timestampMs);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function readSavedCopilotWidth(): number {
  try {
    const raw = globalThis.localStorage?.getItem(COPILOT_WIDTH_STORAGE_KEY);
    if (!raw) return DEFAULT_COPILOT_WIDTH;
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return Math.min(MAX_COPILOT_WIDTH, Math.max(MIN_COPILOT_WIDTH, Math.round(parsed)));
    }
  } catch {
    // Ignore storage access failures.
  }
  return DEFAULT_COPILOT_WIDTH;
}

function saveCopilotWidth(width: number): void {
  try {
    globalThis.localStorage?.setItem(COPILOT_WIDTH_STORAGE_KEY, String(Math.round(width)));
  } catch {
    // Ignore storage access failures.
  }
}

interface ChatCopilotPanelProps {
  ctx: RendererExtensionContext;
  conversation: Conversation;
  isOpen: boolean;
  close: () => void;
}

type DrawerPhase = 'entering' | 'open' | 'closing';

export function ChatCopilotPanel({ ctx, conversation, isOpen, close }: ChatCopilotPanelProps) {
  const { state } = useAgentState(ctx);
  const [session, setSession] = useState<AgentSession | null>(null);
  const [history, setHistory] = useState<AgentSessionSummary[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<AgentSessionSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [width, setWidth] = useState<number>(readSavedCopilotWidth);
  const [resizing, setResizing] = useState(false);
  const [phase, setPhase] = useState<DrawerPhase>(() => (getCeciliaSdk().env.getReducedMotion() ? 'open' : 'entering'));
  const [externalTrigger, setExternalTrigger] = useState<{
    triggerId: string;
    prompt: string;
    attachments?: PendingPromptRequest['attachments'];
    selectedMessages?: PendingPromptRequest['selectedMessages'];
  } | null>(null);

  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeRef = useRef(close);
  closeRef.current = close;
  const sessionRef = useRef<AgentSession | null>(null);
  sessionRef.current = session;
  const readDraftRef = useRef<(() => AgentDraftTransfer) | null>(null);

  // Trigger Cecilia-native spring width & slide-in on mount.
  useEffect(() => {
    if (phase !== 'entering') return;
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        setPhase('open');
      });
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [phase]);

  // Smooth Cecilia-native exit collapse before notifying host to unmount.
  const startAnimatedClose = useCallback(() => {
    if (getCeciliaSdk().env.getReducedMotion()) {
      closeRef.current();
      return;
    }
    setPhase((current) => {
      if (current === 'closing') return current;
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      closeTimerRef.current = setTimeout(() => {
        closeTimerRef.current = null;
        closeRef.current();
      }, CLOSE_TRANSITION_MS);
      return 'closing';
    });
  }, []);

  useEffect(() => {
    const unregister = registerCopilotCloseHandler(startAnimatedClose);
    return () => {
      unregister();
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, [startAnimatedClose]);

  // Use primitive identity so incoming QQ messages updating `conversation` never trigger a session reload/flicker.
  const peerScene = conversation.peer.scene;
  const peerUin = conversation.peer.uin;
  const stablePeer = useMemo<Peer>(() => ({ scene: peerScene, uin: peerUin }), [peerScene, peerUin]);
  const convNameRef = useRef(conversation.name);
  convNameRef.current = conversation.name;

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setLoading(true);
    setHistoryOpen(false);

    const pendingFocus = consumeCopilotSessionFocus(stablePeer);
    const pending = peekPendingPrompt((req) => matchesChatPrompt(req, stablePeer));
    const wantsFresh = !pendingFocus && Boolean(pending?.startNewSession);

    const loadPrimarySession = async (): Promise<AgentSession> => {
      if (pendingFocus) {
        const targeted = await ctx.rpc.query<AgentSession | null>('sessions.get', { id: pendingFocus.sessionId });
        if (targeted) return targeted;
      }
      return ctx.rpc.mutate<AgentSession>('sessions.getForChat', {
        peer: stablePeer,
        peerTitle: convNameRef.current,
        fresh: wantsFresh,
      });
    };

    void Promise.all([
      loadPrimarySession(),
      ctx.rpc.query<AgentSessionSummary[]>('sessions.listForChat', { peer: stablePeer }).catch(() => []),
    ])
      .then(([nextSession, nextHistory]) => {
        if (cancelled) return;
        setSession(nextSession);
        setHistory(nextHistory);
        setLoading(false);
      })
      .catch(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [ctx, isOpen, stablePeer]);

  // Switch directly to a specific Copilot session when handed off from the Agent workspace while already open.
  useEffect(() => {
    if (!isOpen) return;
    return subscribeCopilotSessionFocus((req) => {
      if (!samePeer(req.peer, stablePeer)) return;
      const consumed = consumeCopilotSessionFocus(stablePeer);
      if (!consumed || sessionRef.current?.id === consumed.sessionId) return;
      setHistoryOpen(false);
      setLoading(true);
      void ctx.rpc
        .query<AgentSession | null>('sessions.get', { id: consumed.sessionId })
        .then((full) => {
          if (full) setSession(full);
          setLoading(false);
        })
        .catch(() => {
          setLoading(false);
        });
    });
  }, [ctx, isOpen, stablePeer]);

  // Keep per-chat history list live as messages are sent, renamed, or deleted.
  useEffect(() => {
    if (!isOpen) return;
    return ctx.rpc.onEvent<AgentStreamEvent>('agent:event', (event) => {
      if (event.type === 'session:updated') {
        if (event.session.scope !== 'chat' || !event.session.peer || !samePeer(event.session.peer, stablePeer)) {
          return;
        }
        setSession((prev) =>
          prev && prev.id === event.session.id
            ? {
                ...prev,
                title: event.session.title,
                updatedAt: event.session.updatedAt,
                messageCount: event.session.messageCount,
              }
            : prev,
        );
        setHistory((prev) => {
          const without = prev.filter((item) => item.id !== event.session.id);
          if (event.session.messageCount <= 0) return without;
          return [event.session, ...without].sort((a, b) => b.updatedAt - a.updatedAt);
        });
      } else if (event.type === 'session:deleted') {
        setHistory((prev) => prev.filter((item) => item.id !== event.sessionId));
      }
    });
  }, [ctx, isOpen, stablePeer]);

  // Listen for context menu / selection prompts targeting this conversation.
  useEffect(() => {
    if (!isOpen) return;

    const applyRequest = (req: PendingPromptRequest) => {
      const needsFresh = Boolean(req.startNewSession) && (sessionRef.current?.messages.length ?? 0) > 0;
      const triggerPayload = {
        triggerId: req.id,
        prompt: req.prompt,
        attachments: req.attachments,
        selectedMessages: req.selectedMessages,
      };
      if (!needsFresh) {
        setExternalTrigger(triggerPayload);
        return;
      }
      setLoading(true);
      void ctx.rpc
        .mutate<AgentSession>('sessions.getForChat', {
          peer: stablePeer,
          peerTitle: convNameRef.current,
          fresh: true,
        })
        .then((freshSession) => {
          setSession(freshSession);
          setLoading(false);
          setExternalTrigger(triggerPayload);
        })
        .catch(() => {
          setLoading(false);
          setExternalTrigger(triggerPayload);
        });
    };

    const queued = consumePendingPrompt((req) => matchesChatPrompt(req, stablePeer));
    if (queued) {
      setExternalTrigger({
        triggerId: queued.id,
        prompt: queued.prompt,
        attachments: queued.attachments,
        selectedMessages: queued.selectedMessages,
      });
    }
    return subscribePendingPrompts((req) => {
      if (!matchesChatPrompt(req, stablePeer)) return;
      const consumed = consumePendingPrompt((item) => item.id === req.id);
      if (consumed) {
        applyRequest(consumed);
      }
    });
  }, [ctx, isOpen, stablePeer]);

  const startFreshSession = useCallback(
    async (carryDraft?: AgentDraftTransfer) => {
      const transfer = carryDraft ?? readDraftRef.current?.();
      const hasDraftToCarry = Boolean(
        transfer &&
          (transfer.prompt.trim() ||
            transfer.attachments.length > 0 ||
            (transfer.selectedMessages && transfer.selectedMessages.messageIds.length > 0)),
      );
      setLoading(true);
      setHistoryOpen(false);
      try {
        const freshSession = await ctx.rpc.mutate<AgentSession>('sessions.getForChat', {
          peer: stablePeer,
          peerTitle: convNameRef.current,
          fresh: true,
        });
        setSession(freshSession);
        if (hasDraftToCarry && transfer) {
          setExternalTrigger({
            triggerId: `transfer-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            prompt: transfer.prompt,
            attachments: transfer.attachments.length > 0 ? transfer.attachments : undefined,
            selectedMessages: transfer.selectedMessages ?? undefined,
          });
        }
      } finally {
        setLoading(false);
      }
    },
    [ctx, stablePeer],
  );

  const handleSelectHistorySession = async (targetId: string) => {
    setHistoryOpen(false);
    if (session?.id === targetId) return;
    setLoading(true);
    try {
      const full = await ctx.rpc.query<AgentSession | null>('sessions.get', { id: targetId });
      if (full) setSession(full);
    } finally {
      setLoading(false);
    }
  };

  const handleConfirmDeleteHistory = async () => {
    if (!deleteTarget) return;
    const targetId = deleteTarget.id;
    setDeleteTarget(null);
    await ctx.rpc.mutate('sessions.delete', { id: targetId });
    const remaining = history.filter((item) => item.id !== targetId);
    setHistory(remaining);
    if (session?.id === targetId) {
      if (remaining.length > 0) {
        await handleSelectHistorySession(remaining[0].id);
      } else {
        await startFreshSession({ prompt: '', attachments: [], selectedMessages: null });
      }
    }
  };

  const handleResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = width;
      setResizing(true);

      const handleMove = (moveEvent: PointerEvent) => {
        const delta = startX - moveEvent.clientX;
        const maxAllowed = Math.min(
          MAX_COPILOT_WIDTH,
          Math.max(MIN_COPILOT_WIDTH, Math.floor(window.innerWidth * 0.5)),
        );
        const nextWidth = Math.min(maxAllowed, Math.max(MIN_COPILOT_WIDTH, Math.round(startWidth + delta)));
        setWidth(nextWidth);
      };

      const handleUp = () => {
        setResizing(false);
        window.removeEventListener('pointermove', handleMove);
        window.removeEventListener('pointerup', handleUp);
        window.removeEventListener('pointercancel', handleUp);
        setWidth((current) => {
          saveCopilotWidth(current);
          return current;
        });
      };

      window.addEventListener('pointermove', handleMove);
      window.addEventListener('pointerup', handleUp);
      window.addEventListener('pointercancel', handleUp);
    },
    [width],
  );

  const expanded = phase === 'open';
  const shellClass = [
    'cag-copilot-shell',
    expanded ? 'cag-copilot-shell-open' : 'cag-copilot-shell-closed',
    resizing ? 'cag-copilot-resizing' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const isCurrentSessionEmpty = !session || session.messages.length === 0;
  const sessionTitle = session?.title?.trim() || '新对话';

  return (
    <div
      className={shellClass}
      style={{ width: expanded ? `${width}px` : '0px' }}
      data-peer={peerKey(stablePeer)}
      aria-hidden={phase === 'closing'}
    >
      <aside
        className={expanded ? 'cag-copilot cag-copilot-open' : 'cag-copilot cag-copilot-closed'}
        style={{ width: `${width}px` }}
      >
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整 Copilot 面板宽度"
          className="cag-copilot-resizer"
          onPointerDown={handleResizePointerDown}
        />

        <div className="cag-copilot-header">
          <div className="cag-copilot-title-wrap">
            {history.length > 0 ? (
              <Popover
                isOpen={historyOpen}
                onOpenChange={setHistoryOpen}
                placement="bottom start"
                offset={6}
                aria-label="历史对话"
                className="cag-history-popover"
                trigger={
                  <Button variant="ghost" size="sm" className="cag-copilot-title-trigger" aria-label="切换历史对话">
                    <span className="cag-copilot-title-text" title={sessionTitle}>
                      {sessionTitle}
                    </span>
                    <ChevronDown size={13} className="cag-shrink-0 cag-text-muted" aria-hidden="true" />
                  </Button>
                }
              >
                <div className="cag-history-header">历史对话</div>
                <div className="cag-history-list">
                  {history.map((item) => {
                    const active = session?.id === item.id;
                    return (
                      <div
                        key={item.id}
                        className={active ? 'cag-history-item cag-history-item-active' : 'cag-history-item'}
                      >
                        <button
                          type="button"
                          className="cag-history-select"
                          onClick={() => void handleSelectHistorySession(item.id)}
                        >
                          <div className="cag-history-title">{item.title}</div>
                          <div className="cag-history-meta">
                            <span>{formatRelativeTime(item.updatedAt)}</span>
                            <span>{item.messageCount} 条</span>
                          </div>
                        </button>
                        <div className="cag-history-trailing">
                          {active ? <Check size={13} className="cag-history-check" aria-hidden="true" /> : null}
                          <button
                            type="button"
                            className="cag-history-delete"
                            aria-label={`删除 ${item.title}`}
                            onClick={() => {
                              setHistoryOpen(false);
                              setDeleteTarget(item);
                            }}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </Popover>
            ) : (
              <span className="cag-copilot-title" title={sessionTitle}>
                {sessionTitle}
              </span>
            )}
          </div>
          <div className="cag-copilot-actions">
            <Tooltip content="新建对话" placement="bottom">
              <Button
                variant="ghost"
                size="sm"
                isIconOnly
                isDisabled={isCurrentSessionEmpty || loading}
                aria-label="新建对话"
                onPress={() => void startFreshSession()}
              >
                <Plus size={14} />
              </Button>
            </Tooltip>
            {session ? (
              <Tooltip content="在工作台打开" placement="bottom">
                <Button
                  variant="ghost"
                  size="sm"
                  isIconOnly
                  aria-label="在工作台打开"
                  onPress={() => void workspaceStore.openInWorkspace(session.id, 'workspace')}
                >
                  <Maximize2 size={13} />
                </Button>
              </Tooltip>
            ) : null}
            <Button variant="ghost" size="sm" isIconOnly aria-label="关闭" onPress={startAnimatedClose}>
              <X size={15} />
            </Button>
          </div>
        </div>

        <AgentChatPane
          ctx={ctx}
          state={state}
          session={session}
          loading={loading}
          peer={stablePeer}
          peerTitle={conversation.name}
          compact
          starters={COPILOT_STARTERS}
          onSessionChange={setSession}
          externalTrigger={externalTrigger}
          onExternalTriggerConsumed={() => setExternalTrigger(null)}
          readDraftRef={readDraftRef}
          onMoveToNewSession={(transfer) => void startFreshSession(transfer)}
          composerActions={
            <ModelPicker
              state={state}
              compact
              placement="top end"
              onSelect={(providerId, modelId) => {
                void ctx.rpc.mutate('settings.update', {
                  lastProviderId: providerId,
                  lastModelId: modelId,
                });
              }}
            />
          }
        />

        <AlertDialog
          isOpen={Boolean(deleteTarget)}
          title="删除对话"
          description={deleteTarget ? `删除「${deleteTarget.title}」？不影响 QQ 聊天记录。` : ''}
          confirmLabel="删除"
          cancelLabel="取消"
          danger
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => void handleConfirmDeleteHistory()}
        />
      </aside>
    </div>
  );
}
