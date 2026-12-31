import { type Conversation, type Peer, peerKey } from '@acidify/cecilia-plugin-sdk/model';
import { getCeciliaSdk, type RendererExtensionContext } from '@acidify/cecilia-plugin-sdk/renderer';
import { AlertDialog, Button, Tooltip } from '@acidify/cecilia-plugin-sdk/ui';
import { Maximize2, Trash2, X } from 'lucide-react';
import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { AgentSession } from '../types.ts';
import { AgentChatPane, type AgentChatStarter } from './AgentChatPane.tsx';
import { ModelPicker } from './ModelPicker.tsx';
import {
  consumePendingPrompt,
  matchesChatPrompt,
  type PendingPromptRequest,
  registerCopilotCloseHandler,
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
  const [loading, setLoading] = useState(true);
  const [confirmClear, setConfirmClear] = useState(false);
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
    void ctx.rpc
      .mutate<AgentSession>('sessions.getForChat', {
        peer: stablePeer,
        peerTitle: convNameRef.current,
      })
      .then((next) => {
        if (cancelled) return;
        setSession(next);
        setLoading(false);
      })
      .catch(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [ctx, isOpen, stablePeer]);

  // Listen for context menu prompts targeting this conversation.
  useEffect(() => {
    if (!isOpen) return;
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
        setExternalTrigger({
          triggerId: consumed.id,
          prompt: consumed.prompt,
          attachments: consumed.attachments,
          selectedMessages: consumed.selectedMessages,
        });
      }
    });
  }, [isOpen, stablePeer]);

  const handleClear = async () => {
    if (!session) return;
    setConfirmClear(false);
    const cleared = await ctx.rpc.mutate<AgentSession>('sessions.clear', { id: session.id });
    setSession(cleared);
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
            <span className="cag-copilot-title">Copilot</span>
          </div>
          <div className="cag-copilot-actions">
            <ModelPicker
              state={state}
              compact
              onSelect={(providerId, modelId) => {
                void ctx.rpc.mutate('settings.update', {
                  lastProviderId: providerId,
                  lastModelId: modelId,
                });
              }}
            />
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
            {session && session.messages.length > 0 ? (
              <Button variant="ghost" size="sm" isIconOnly aria-label="清空对话" onPress={() => setConfirmClear(true)}>
                <Trash2 size={14} />
              </Button>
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
        />

        <AlertDialog
          isOpen={confirmClear}
          title="清空对话"
          description="仅清空此处的 Copilot 记录，不影响 QQ 聊天记录。"
          confirmLabel="清空"
          cancelLabel="取消"
          danger
          onCancel={() => setConfirmClear(false)}
          onConfirm={() => void handleClear()}
        />
      </aside>
    </div>
  );
}
