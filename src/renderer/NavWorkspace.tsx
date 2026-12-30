import { getCeciliaSdk, type RendererExtensionContext } from '@acidify/cecilia-plugin-sdk/renderer';
import { AlertDialog, Button, Spinner, Tooltip } from '@acidify/cecilia-plugin-sdk/ui';
import { ArrowUpRight, ChevronRight, MessageSquare, MessagesSquare, Plus, Trash2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import type { AgentSessionSummary } from '../types.ts';
import { AgentChatPane, type AgentChatStarter } from './AgentChatPane.tsx';
import { ModelPicker } from './ModelPicker.tsx';
import { consumePendingPrompt, subscribePendingPrompts, useAgentState } from './state.ts';
import { useWorkspaceStore, workspaceStore } from './workspace-store.ts';

const GLOBAL_STARTERS: readonly AgentChatStarter[] = [
  { label: '速览未读消息', prompt: '看看现在有哪些未读会话，挑值得关注的群聊和私聊速览一下重点。' },
  { label: '翻找最近链接', prompt: '搜一下最近聊天里大家分享过的链接，按话题或时间列个清单并加上跳转链接。' },
  { label: '跨会话搜记录', prompt: '在全部聊天记录里搜一下关于「」的内容，汇总相关对话并加上跳转链接。' },
];

const CHAT_STARTERS: readonly AgentChatStarter[] = [
  { label: '速览最近聊天', prompt: '看看这个会话最近 50 条消息都在聊什么，按话题速览重点，关键处加上跳转链接。' },
  { label: '整理链接与文件', prompt: '翻一下近期聊天里分享的链接、工具或文件，整理成清单并加上跳转链接。' },
  { label: '翻找历史记录', prompt: '翻一下这里之前聊过「」的记录，梳理来龙去脉并加上跳转链接。' },
];

interface IndicatorState {
  top: number;
  height: number;
  animate: boolean;
}

function formatRelativeTime(timestampMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const d = new Date(timestampMs);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function SessionRow({
  item,
  active,
  rowRef,
  onSelect,
  onDelete,
}: {
  item: AgentSessionSummary;
  active: boolean;
  rowRef: (el: HTMLDivElement | null) => void;
  onSelect: () => void;
  onDelete: () => void;
}) {
  return (
    <div
      ref={rowRef}
      className={
        active ? 'cag-session-item cag-session-item-active cag-press-scale' : 'cag-session-item cag-press-scale'
      }
    >
      <button type="button" className="cag-session-select" onClick={onSelect}>
        {item.scope === 'chat' ? (
          <MessagesSquare size={14} className="cag-session-icon" />
        ) : (
          <MessageSquare size={14} className="cag-session-icon" />
        )}
        <div className="cag-session-text">
          <div className="cag-session-name">{item.title}</div>
          <div className="cag-session-sub">{formatRelativeTime(item.updatedAt)}</div>
        </div>
      </button>
      <button type="button" className="cag-session-delete" aria-label={`删除 ${item.title}`} onClick={onDelete}>
        <Trash2 size={13} />
      </button>
    </div>
  );
}

export function NavWorkspaceSidebar() {
  const { globalSessions, chatSessions, activeSession, loadingList } = useWorkspaceStore();
  const [deleteTarget, setDeleteTarget] = useState<AgentSessionSummary | null>(null);
  const [chatSectionOpen, setChatSectionOpen] = useState(true);

  const listRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [indicator, setIndicator] = useState<IndicatorState | undefined>();

  useEffect(() => {
    workspaceStore.ensureLoaded();
  }, []);

  const activeId = activeSession?.id;
  const isActiveHiddenInCollapsedChat = Boolean(
    !chatSectionOpen && activeId && chatSessions.some((item) => item.id === activeId),
  );
  const layoutSignature = `${globalSessions.map((s) => s.id).join(',')}|${chatSessions.map((s) => s.id).join(',')}|${chatSectionOpen}`;

  // Measure active row position relative to `.cag-session-list` to slide the spring selection pill like Cecilia's sidebar.
  useLayoutEffect(() => {
    void layoutSignature;
    if (!activeId || isActiveHiddenInCollapsedChat) {
      setIndicator(undefined);
      return;
    }
    const listEl = listRef.current;
    const rowEl = rowRefs.current[activeId];
    if (!listEl || !rowEl) {
      setIndicator(undefined);
      return;
    }
    const listRect = listEl.getBoundingClientRect();
    const rowRect = rowEl.getBoundingClientRect();
    const top = Math.round(rowRect.top - listRect.top + listEl.scrollTop);
    const height = Math.round(rowRect.height);
    if (height <= 0) {
      setIndicator(undefined);
      return;
    }
    setIndicator((prev) => ({
      top,
      height,
      animate: prev !== undefined,
    }));
  }, [activeId, isActiveHiddenInCollapsedChat, layoutSignature]);

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    const targetId = deleteTarget.id;
    setDeleteTarget(null);
    await workspaceStore.deleteSession(targetId);
  };

  const onEmptyGlobalSession = activeSession?.scope === 'global' && activeSession.messages.length === 0;

  return (
    <div className="cag-nav-sidebar">
      <div className="cag-nav-sidebar-head">
        <span className="cag-nav-sidebar-title">对话</span>
        <Button
          variant="ghost"
          size="sm"
          isIconOnly
          isDisabled={onEmptyGlobalSession}
          aria-label="新建对话"
          onPress={() => void workspaceStore.createNewSession()}
        >
          <Plus size={15} />
        </Button>
      </div>

      <div ref={listRef} className="cag-session-list">
        {indicator ? (
          <span
            aria-hidden="true"
            className={
              indicator.animate ? 'cag-sidebar-indicator cag-sidebar-indicator-animate' : 'cag-sidebar-indicator'
            }
            style={{ translate: `0 ${indicator.top}px`, height: `${indicator.height}px` }}
          />
        ) : null}

        {loadingList ? (
          <div className="cag-center-state">
            <Spinner size="sm" />
          </div>
        ) : (
          <>
            {globalSessions.length === 0 ? (
              <div className="cag-sidebar-empty">暂无对话</div>
            ) : (
              globalSessions.map((item) => (
                <SessionRow
                  key={item.id}
                  item={item}
                  active={activeId === item.id}
                  rowRef={(el) => {
                    rowRefs.current[item.id] = el;
                  }}
                  onSelect={() => void workspaceStore.selectSession(item.id)}
                  onDelete={() => setDeleteTarget(item)}
                />
              ))
            )}

            {chatSessions.length > 0 ? (
              <div className="cag-sidebar-group">
                <button
                  type="button"
                  className="cag-sidebar-group-toggle"
                  aria-expanded={chatSectionOpen}
                  onClick={() => setChatSectionOpen((v) => !v)}
                >
                  <ChevronRight
                    size={12}
                    className={chatSectionOpen ? 'cag-chevron cag-chevron-open' : 'cag-chevron'}
                  />
                  <span>Copilot</span>
                </button>
                <div
                  className={chatSectionOpen ? 'cag-collapse cag-collapse-open' : 'cag-collapse'}
                  aria-hidden={!chatSectionOpen}
                >
                  <div className="cag-collapse-inner">
                    <div className="cag-sidebar-group-list">
                      {chatSessions.map((item) => (
                        <SessionRow
                          key={item.id}
                          item={item}
                          active={activeId === item.id}
                          rowRef={(el) => {
                            rowRefs.current[item.id] = el;
                          }}
                          onSelect={() => void workspaceStore.selectSession(item.id)}
                          onDelete={() => setDeleteTarget(item)}
                        />
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>

      <AlertDialog
        isOpen={Boolean(deleteTarget)}
        title="删除对话"
        description={
          deleteTarget
            ? deleteTarget.scope === 'chat'
              ? `删除「${deleteTarget.title}」的 Copilot 记录？不影响 QQ 聊天记录。`
              : `删除「${deleteTarget.title}」后无法恢复。`
            : ''
        }
        confirmLabel="删除"
        cancelLabel="取消"
        danger
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}

export function NavWorkspaceMain({ ctx }: { ctx: RendererExtensionContext }) {
  const { state } = useAgentState(ctx);
  const { activeSession, enterDirection, loadingSession, externalTrigger } = useWorkspaceStore();
  const hasCustomWindowControls = getCeciliaSdk().env.hasCustomWindowControls;

  useEffect(() => {
    workspaceStore.ensureLoaded();
  }, []);

  useEffect(() => {
    const existing = consumePendingPrompt((req) => req.target === 'global');
    if (existing) {
      void workspaceStore.dispatchGlobalTrigger(existing);
    }
    return subscribePendingPrompts((req) => {
      if (req.target !== 'global') return;
      const consumed = consumePendingPrompt((item) => item.id === req.id);
      if (consumed) void workspaceStore.dispatchGlobalTrigger(consumed);
    });
  }, []);

  const boundPeer = activeSession?.scope === 'chat' ? activeSession.peer : undefined;
  const titleMotionClass =
    enterDirection < 0
      ? 'cag-main-title-wrap cag-anim-title-down'
      : enterDirection > 0
        ? 'cag-main-title-wrap cag-anim-title-up'
        : 'cag-main-title-wrap';

  return (
    <section className="cag-main">
      <header
        className={
          hasCustomWindowControls ? 'cag-main-header app-drag cag-main-header-controls-pad' : 'cag-main-header app-drag'
        }
      >
        <div key={activeSession?.id ?? 'empty'} className={titleMotionClass}>
          <div className="cag-main-title">{activeSession?.title || '新对话'}</div>
          {boundPeer ? (
            <Tooltip content="前往原聊天" placement="bottom">
              <Button
                variant="ghost"
                size="sm"
                isIconOnly
                className="app-no-drag cag-main-jump-btn"
                aria-label="前往原聊天"
                onPress={() => ctx.workspace.openChat(boundPeer)}
              >
                <ArrowUpRight size={14} />
              </Button>
            </Tooltip>
          ) : null}
        </div>
        <div className="cag-main-header-right app-no-drag">
          <ModelPicker
            state={state}
            onSelect={(providerId, modelId) => workspaceStore.setGlobalModel(providerId, modelId)}
          />
        </div>
      </header>

      <AgentChatPane
        ctx={ctx}
        state={state}
        session={activeSession}
        loading={loadingSession}
        enterDirection={enterDirection}
        peer={boundPeer}
        peerTitle={boundPeer ? activeSession?.peerTitle : undefined}
        starters={boundPeer ? CHAT_STARTERS : GLOBAL_STARTERS}
        onSessionChange={workspaceStore.updateActiveSession}
        externalTrigger={externalTrigger}
        onExternalTriggerConsumed={() => workspaceStore.clearExternalTrigger()}
      />
    </section>
  );
}
