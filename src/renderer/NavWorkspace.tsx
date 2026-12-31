import { createSearchIndex, getCeciliaSdk, type RendererExtensionContext } from '@acidify/cecilia-plugin-sdk/renderer';
import {
  AlertDialog,
  Button,
  ContextMenu,
  Dialog,
  type PluginContextMenuItem,
  type PluginContextMenuPosition,
  Spinner,
  TextField,
  Tooltip,
  toast,
} from '@acidify/cecilia-plugin-sdk/ui';
import {
  ArrowUpRight,
  ChevronRight,
  Copy,
  Download,
  MessageSquare,
  MessagesSquare,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { type MouseEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { AgentSession, AgentSessionSummary } from '../types.ts';
import { AgentChatPane, type AgentChatStarter } from './AgentChatPane.tsx';
import { buildExportFilename, downloadMarkdownFile, formatSessionAsMarkdown } from './export-markdown.ts';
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

function exportSessionToFile(session: AgentSession): void {
  const markdown = formatSessionAsMarkdown(session);
  downloadMarkdownFile(buildExportFilename(session.title), markdown);
  toast('已导出 Markdown');
}

async function copySessionAsMarkdown(session: AgentSession): Promise<void> {
  const markdown = formatSessionAsMarkdown(session);
  try {
    await getCeciliaSdk().clipboard.writeText(markdown);
    toast('已复制 Markdown');
  } catch {
    toast.danger('复制失败');
  }
}

function SessionRow({
  item,
  active,
  running,
  rowRef,
  onSelect,
  onDelete,
  onContextMenu,
}: {
  item: AgentSessionSummary;
  active: boolean;
  running: boolean;
  rowRef: (el: HTMLDivElement | null) => void;
  onSelect: () => void;
  onDelete: () => void;
  onContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
}) {
  const showPeerSubtitle = Boolean(item.scope === 'chat' && item.peerTitle && item.peerTitle !== item.title);
  return (
    <div
      ref={rowRef}
      className={
        active ? 'cag-session-item cag-session-item-active cag-press-scale' : 'cag-session-item cag-press-scale'
      }
      onContextMenu={onContextMenu}
    >
      <button type="button" className="cag-session-select" onClick={onSelect}>
        {running ? (
          <Spinner size="sm" className="cag-session-spinner" />
        ) : item.scope === 'chat' ? (
          <MessagesSquare size={14} className="cag-session-icon" />
        ) : (
          <MessageSquare size={14} className="cag-session-icon" />
        )}
        <div className="cag-session-text">
          <div className="cag-session-name">{item.title}</div>
          <div className="cag-session-sub">
            {showPeerSubtitle ? <span className="cag-session-peer">{item.peerTitle}</span> : null}
            <span className="cag-session-time">{formatRelativeTime(item.updatedAt)}</span>
          </div>
        </div>
      </button>
      <button type="button" className="cag-session-delete" aria-label={`删除 ${item.title}`} onClick={onDelete}>
        <Trash2 size={13} />
      </button>
    </div>
  );
}

export function NavWorkspaceSidebar() {
  const { globalSessions, chatSessions, runningSessionIds, activeSession, loadingList } = useWorkspaceStore();
  const [searchQuery, setSearchQuery] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<AgentSessionSummary | null>(null);
  const [renameTarget, setRenameTarget] = useState<AgentSessionSummary | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    item: AgentSessionSummary;
    at: PluginContextMenuPosition;
  } | null>(null);
  const [chatSectionOpen, setChatSectionOpen] = useState(true);

  const listRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [indicator, setIndicator] = useState<IndicatorState | undefined>();

  useEffect(() => {
    workspaceStore.ensureLoaded();
  }, []);

  const globalMatcher = useMemo(
    () =>
      createSearchIndex(globalSessions, (item) => ({
        names: [item.title, item.peerTitle ?? ''].filter(Boolean),
        number: item.peer?.uin,
      })),
    [globalSessions],
  );

  const chatMatcher = useMemo(
    () =>
      createSearchIndex(chatSessions, (item) => ({
        names: [item.title, item.peerTitle ?? ''].filter(Boolean),
        number: item.peer?.uin,
      })),
    [chatSessions],
  );

  const trimmedQuery = searchQuery.trim();
  const filteredGlobalSessions = useMemo(
    () => (trimmedQuery ? globalMatcher.search(trimmedQuery) : globalSessions),
    [trimmedQuery, globalMatcher, globalSessions],
  );
  const filteredChatSessions = useMemo(
    () => (trimmedQuery ? chatMatcher.search(trimmedQuery) : chatSessions),
    [trimmedQuery, chatMatcher, chatSessions],
  );

  const effectiveChatOpen = trimmedQuery ? true : chatSectionOpen;

  const activeId = activeSession?.id;
  const isActiveVisible = Boolean(
    activeId &&
      (filteredGlobalSessions.some((item) => item.id === activeId) ||
        (effectiveChatOpen && filteredChatSessions.some((item) => item.id === activeId))),
  );
  const layoutSignature = `${filteredGlobalSessions.map((s) => s.id).join(',')}|${filteredChatSessions.map((s) => s.id).join(',')}|${effectiveChatOpen}`;

  // Measure active row position relative to `.cag-session-list` to slide the spring selection pill like Cecilia's sidebar.
  useLayoutEffect(() => {
    void layoutSignature;
    if (!activeId || !isActiveVisible) {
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
  }, [activeId, isActiveVisible, layoutSignature]);

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    const targetId = deleteTarget.id;
    setDeleteTarget(null);
    await workspaceStore.deleteSession(targetId);
  };

  const openRenameDialog = (item: AgentSessionSummary) => {
    setRenameTarget(item);
    setRenameDraft(item.title);
  };

  const handleConfirmRename = async () => {
    if (!renameTarget || renaming) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    setRenaming(true);
    try {
      await workspaceStore.renameSession(renameTarget.id, trimmed);
      setRenameTarget(null);
    } catch (error) {
      toast.danger(error instanceof Error ? error.message : '重命名失败');
    } finally {
      setRenaming(false);
    }
  };

  const handleExportSessionById = async (id: string, mode: 'download' | 'copy') => {
    try {
      const full = activeSession?.id === id ? activeSession : await workspaceStore.fetchSession(id);
      if (!full || full.messages.length === 0) {
        toast('暂无可导出内容');
        return;
      }
      if (mode === 'download') {
        exportSessionToFile(full);
      } else {
        await copySessionAsMarkdown(full);
      }
    } catch (error) {
      toast.danger(error instanceof Error ? error.message : '导出失败');
    }
  };

  const openSessionContextMenu = (item: AgentSessionSummary, event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    setContextMenu({
      item,
      at: { x: event.clientX, y: event.clientY },
    });
  };

  const contextMenuItems: PluginContextMenuItem[] = [];
  if (contextMenu) {
    const { item } = contextMenu;
    contextMenuItems.push({
      id: 'rename',
      label: '重命名',
      icon: <Pencil size={14} />,
      onAction: () => openRenameDialog(item),
    });
    if (item.messageCount > 0) {
      contextMenuItems.push(
        {
          id: 'copy-md',
          label: '复制 Markdown',
          icon: <Copy size={14} />,
          onAction: () => void handleExportSessionById(item.id, 'copy'),
        },
        {
          id: 'export-md',
          label: '导出 Markdown',
          icon: <Download size={14} />,
          onAction: () => void handleExportSessionById(item.id, 'download'),
        },
      );
    }
    if (contextMenuItems.length > 0) {
      contextMenuItems.push({ type: 'separator', id: 'sep-delete' });
    }
    contextMenuItems.push({
      id: 'delete',
      label: '删除',
      icon: <Trash2 size={14} />,
      variant: 'danger',
      onAction: () => setDeleteTarget(item),
    });
  }

  const onEmptyGlobalSession = activeSession?.scope === 'global' && activeSession.messages.length === 0;
  const hasAnySessions = globalSessions.length > 0 || chatSessions.length > 0;
  const noSearchMatches =
    Boolean(trimmedQuery) && filteredGlobalSessions.length === 0 && filteredChatSessions.length === 0;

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

      {hasAnySessions ? (
        <div className="cag-sidebar-search-wrap">
          <div className="cag-sidebar-search">
            <Search size={13} className="cag-sidebar-search-icon" aria-hidden="true" />
            <input
              type="text"
              className="cag-sidebar-search-input"
              value={searchQuery}
              placeholder="搜索对话"
              aria-label="搜索对话"
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            {searchQuery ? (
              <button
                type="button"
                className="cag-sidebar-search-clear"
                aria-label="清除搜索"
                onClick={() => setSearchQuery('')}
              >
                <X size={12} />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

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
        ) : noSearchMatches ? (
          <div className="cag-sidebar-empty">无匹配对话</div>
        ) : (
          <>
            {filteredGlobalSessions.length === 0 ? (
              trimmedQuery ? null : (
                <div className="cag-sidebar-empty">暂无对话</div>
              )
            ) : (
              filteredGlobalSessions.map((item) => (
                <SessionRow
                  key={item.id}
                  item={item}
                  active={activeId === item.id}
                  running={runningSessionIds.has(item.id)}
                  rowRef={(el) => {
                    rowRefs.current[item.id] = el;
                  }}
                  onSelect={() => void workspaceStore.selectSession(item.id)}
                  onDelete={() => setDeleteTarget(item)}
                  onContextMenu={(event) => openSessionContextMenu(item, event)}
                />
              ))
            )}

            {filteredChatSessions.length > 0 ? (
              <div className="cag-sidebar-group">
                <button
                  type="button"
                  className="cag-sidebar-group-toggle"
                  aria-expanded={effectiveChatOpen}
                  onClick={() => setChatSectionOpen((v) => !v)}
                >
                  <ChevronRight
                    size={12}
                    className={effectiveChatOpen ? 'cag-chevron cag-chevron-open' : 'cag-chevron'}
                  />
                  <span>Copilot</span>
                </button>
                <div
                  className={effectiveChatOpen ? 'cag-collapse cag-collapse-open' : 'cag-collapse'}
                  aria-hidden={!effectiveChatOpen}
                >
                  <div className="cag-collapse-inner">
                    <div className="cag-sidebar-group-list">
                      {filteredChatSessions.map((item) => (
                        <SessionRow
                          key={item.id}
                          item={item}
                          active={activeId === item.id}
                          running={runningSessionIds.has(item.id)}
                          rowRef={(el) => {
                            rowRefs.current[item.id] = el;
                          }}
                          onSelect={() => void workspaceStore.selectSession(item.id)}
                          onDelete={() => setDeleteTarget(item)}
                          onContextMenu={(event) => openSessionContextMenu(item, event)}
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

      <ContextMenu
        at={contextMenu?.at}
        onClose={() => setContextMenu(null)}
        items={contextMenuItems}
        aria-label="对话操作"
      />

      <Dialog
        isOpen={Boolean(renameTarget)}
        onClose={() => setRenameTarget(null)}
        title="重命名对话"
        footer={
          <div className="cag-dialog-footer">
            <Button variant="secondary" size="sm" onPress={() => setRenameTarget(null)}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              isPending={renaming}
              isDisabled={!renameDraft.trim()}
              onPress={() => void handleConfirmRename()}
            >
              保存
            </Button>
          </div>
        }
      >
        <TextField
          label="标题"
          value={renameDraft}
          onChange={setRenameDraft}
          maxLength={60}
          autoFocus
          onKeyDown={(event) => {
            if (event.key === 'Enter' && renameDraft.trim()) {
              event.preventDefault();
              void handleConfirmRename();
            }
          }}
        />
      </Dialog>

      <AlertDialog
        isOpen={Boolean(deleteTarget)}
        title="删除对话"
        description={
          deleteTarget
            ? deleteTarget.scope === 'chat'
              ? `删除「${deleteTarget.title}」？不影响 QQ 聊天记录。`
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
  const canExport = Boolean(activeSession && activeSession.messages.length > 0);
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
            <Tooltip
              content={activeSession?.peerTitle ? `前往「${activeSession.peerTitle}」` : '前往原聊天'}
              placement="bottom"
            >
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
          {canExport && activeSession ? (
            <Tooltip content="导出 Markdown" placement="bottom">
              <Button
                variant="ghost"
                size="sm"
                isIconOnly
                aria-label="导出 Markdown"
                onPress={() => exportSessionToFile(activeSession)}
              >
                <Download size={14} />
              </Button>
            </Tooltip>
          ) : null}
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
