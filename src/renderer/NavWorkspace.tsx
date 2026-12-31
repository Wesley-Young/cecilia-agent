import { type Peer, peerKey } from '@acidify/cecilia-plugin-sdk/model';
import { createSearchIndex, getCeciliaSdk, type RendererExtensionContext } from '@acidify/cecilia-plugin-sdk/renderer';
import {
  AlertDialog,
  Avatar,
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
  PanelRightOpen,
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
import { consumePendingPrompt, dispatchCopilotSessionFocus, subscribePendingPrompts, useAgentState } from './state.ts';
import { useWorkspaceStore, workspaceStore } from './workspace-store.ts';

const COPILOT_SIDE_PANEL_ID = 'copilot';

function openInChatCopilot(ctx: RendererExtensionContext, peer: Peer, sessionId: string): void {
  dispatchCopilotSessionFocus({ peer, sessionId });
  ctx.workspace.openChat(peer);
  ctx.workspace.openSidePanel(COPILOT_SIDE_PANEL_ID);
}

const DEFAULT_VISIBLE_GLOBAL = 5;
const DEFAULT_VISIBLE_PEER_FOLDERS = 5;
const DEFAULT_VISIBLE_PER_FOLDER = 3;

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
  left: number;
  width: number;
  height: number;
  animate: boolean;
}

interface CopilotPeerFolder {
  key: string;
  peer?: Peer;
  title: string;
  avatarSrc?: string;
  latestUpdatedAt: number;
  sessions: AgentSessionSummary[];
}

function peerAvatarUrl(peer: Peer | undefined): string | undefined {
  if (!peer) return undefined;
  if (peer.scene === 'group') return `/avatars/group/${peer.uin}/100`;
  if (peer.scene === 'friend') return `/avatars/friend/${peer.uin}/100`;
  return undefined;
}

function groupChatSessionsByPeer(sessions: readonly AgentSessionSummary[]): CopilotPeerFolder[] {
  const byKey = new Map<string, CopilotPeerFolder>();
  for (const item of sessions) {
    const key = item.peer ? peerKey(item.peer) : 'unknown';
    const existing = byKey.get(key);
    if (existing) {
      existing.sessions.push(item);
      if (item.updatedAt > existing.latestUpdatedAt) {
        existing.latestUpdatedAt = item.updatedAt;
      }
      if (!existing.title && item.peerTitle) {
        existing.title = item.peerTitle;
      }
    } else {
      byKey.set(key, {
        key,
        peer: item.peer,
        title: item.peerTitle?.trim() || (item.peer ? String(item.peer.uin) : '未知会话'),
        avatarSrc: peerAvatarUrl(item.peer),
        latestUpdatedAt: item.updatedAt,
        sessions: [item],
      });
    }
  }
  const folders = Array.from(byKey.values());
  for (const folder of folders) {
    folder.sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  folders.sort((a, b) => b.latestUpdatedAt - a.latestUpdatedAt);
  return folders;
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
  nested = false,
  rowRef,
  onSelect,
  onDelete,
  onContextMenu,
}: {
  item: AgentSessionSummary;
  active: boolean;
  running: boolean;
  nested?: boolean;
  rowRef: (el: HTMLDivElement | null) => void;
  onSelect: () => void;
  onDelete: () => void;
  onContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      ref={rowRef}
      className={[
        'cag-session-item',
        'cag-press-scale',
        active ? 'cag-session-item-active' : '',
        nested ? 'cag-session-item-nested' : '',
      ]
        .filter(Boolean)
        .join(' ')}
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
        <span className="cag-session-name" title={item.title}>
          {item.title}
        </span>
      </button>
      <button type="button" className="cag-session-delete" aria-label={`删除 ${item.title}`} onClick={onDelete}>
        <Trash2 size={13} />
      </button>
    </div>
  );
}

export function NavWorkspaceSidebar({ ctx }: { ctx: RendererExtensionContext }) {
  const { globalSessions, chatSessions, runningSessionIds, activeSession, loadingList } = useWorkspaceStore();
  const [searchQuery, setSearchQuery] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<AgentSessionSummary | null>(null);
  const [renameTarget, setRenameTarget] = useState<AgentSessionSummary | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [contextMenu, setContextMenu] = useState<
    | { kind: 'session'; item: AgentSessionSummary; at: PluginContextMenuPosition }
    | { kind: 'folder'; folder: CopilotPeerFolder; at: PluginContextMenuPosition }
    | null
  >(null);
  const [chatSectionOpen, setChatSectionOpen] = useState(true);
  const [globalSectionOpen, setGlobalSectionOpen] = useState(true);
  const [chatFoldersExpanded, setChatFoldersExpanded] = useState(false);
  const [globalExpanded, setGlobalExpanded] = useState(false);
  const [folderOpenOverrides, setFolderOpenOverrides] = useState<Record<string, boolean>>({});
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});

  const listRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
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
  const peerFolders = useMemo(() => groupChatSessionsByPeer(filteredChatSessions), [filteredChatSessions]);

  const activeId = activeSession?.id;
  const activeGlobalIndex = activeId ? filteredGlobalSessions.findIndex((item) => item.id === activeId) : -1;
  const activeFolderIndex = activeId
    ? peerFolders.findIndex((folder) => folder.sessions.some((item) => item.id === activeId))
    : -1;

  const effectiveChatOpen = trimmedQuery ? true : chatSectionOpen;
  const effectiveGlobalOpen = trimmedQuery ? true : globalSectionOpen;
  const effectiveChatFoldersExpanded =
    Boolean(trimmedQuery) || chatFoldersExpanded || activeFolderIndex >= DEFAULT_VISIBLE_PEER_FOLDERS;
  const effectiveGlobalExpanded =
    Boolean(trimmedQuery) || globalExpanded || activeGlobalIndex >= DEFAULT_VISIBLE_GLOBAL;

  const visibleFolders = effectiveChatFoldersExpanded
    ? peerFolders
    : peerFolders.slice(0, DEFAULT_VISIBLE_PEER_FOLDERS);
  const visibleGlobalSessions = effectiveGlobalExpanded
    ? filteredGlobalSessions
    : filteredGlobalSessions.slice(0, DEFAULT_VISIBLE_GLOBAL);

  const hiddenFolderCount = Math.max(0, peerFolders.length - visibleFolders.length);
  const hiddenGlobalCount = Math.max(0, filteredGlobalSessions.length - visibleGlobalSessions.length);

  const isFolderOpen = (folder: CopilotPeerFolder) => {
    if (trimmedQuery) return true;
    const override = folderOpenOverrides[folder.key];
    if (override !== undefined) return override;
    return Boolean(activeId && folder.sessions.some((item) => item.id === activeId));
  };
  const isFolderExpanded = (folder: CopilotPeerFolder) => {
    if (trimmedQuery || expandedFolders[folder.key]) return true;
    if (!activeId) return false;
    return folder.sessions.findIndex((item) => item.id === activeId) >= DEFAULT_VISIBLE_PER_FOLDER;
  };

  const visibleFolderIds: string[] = [];
  let activeVisibleInCopilot = false;
  if (effectiveChatOpen) {
    for (const folder of visibleFolders) {
      const open = isFolderOpen(folder);
      const expanded = isFolderExpanded(folder);
      const shown = expanded ? folder.sessions : folder.sessions.slice(0, DEFAULT_VISIBLE_PER_FOLDER);
      visibleFolderIds.push(`${folder.key}:${open ? '1' : '0'}:${shown.map((s) => s.id).join(',')}`);
      if (open && activeId && shown.some((s) => s.id === activeId)) {
        activeVisibleInCopilot = true;
      }
    }
  }

  const isActiveVisible = Boolean(
    activeId &&
      (activeVisibleInCopilot || (effectiveGlobalOpen && visibleGlobalSessions.some((item) => item.id === activeId))),
  );
  const layoutSignature = [
    effectiveChatOpen,
    effectiveChatFoldersExpanded,
    visibleFolderIds.join(';'),
    effectiveGlobalOpen,
    effectiveGlobalExpanded,
    visibleGlobalSessions.map((s) => s.id).join(','),
  ].join('|');

  // Measure active row position relative to `.cag-session-list` to slide the spring selection pill like Cecilia's sidebar.
  useLayoutEffect(() => {
    void layoutSignature;
    const measure = () => {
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
      const left = Math.round(rowRect.left - listRect.left);
      const width = Math.round(rowRect.width);
      const height = Math.round(rowRect.height);
      if (height <= 0 || width <= 0) {
        setIndicator(undefined);
        return;
      }
      setIndicator((prev) => {
        if (prev && prev.top === top && prev.left === left && prev.width === width && prev.height === height) {
          return prev;
        }
        return {
          top,
          left,
          width,
          height,
          animate: prev !== undefined,
        };
      });
    };

    measure();
    const contentEl = contentRef.current;
    if (!contentEl || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(contentEl);
    return () => observer.disconnect();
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
      kind: 'session',
      item,
      at: { x: event.clientX, y: event.clientY },
    });
  };

  const openFolderContextMenu = (folder: CopilotPeerFolder, event: MouseEvent<HTMLDivElement>) => {
    if (!folder.peer) return;
    event.preventDefault();
    setContextMenu({
      kind: 'folder',
      folder,
      at: { x: event.clientX, y: event.clientY },
    });
  };

  const contextMenuItems: PluginContextMenuItem[] = [];
  if (contextMenu?.kind === 'folder' && contextMenu.folder.peer) {
    const folderPeer = contextMenu.folder.peer;
    const folderTitle = contextMenu.folder.title;
    contextMenuItems.push(
      {
        id: 'folder-open-chat',
        label: '前往原聊天',
        icon: <ArrowUpRight size={14} />,
        onAction: () => ctx.workspace.openChat(folderPeer),
      },
      {
        id: 'folder-new-chat',
        label: '在此聊天新建对话',
        icon: <Plus size={14} />,
        onAction: () => void workspaceStore.createChatSession(folderPeer, folderTitle),
      },
    );
  } else if (contextMenu?.kind === 'session') {
    const { item } = contextMenu;
    if (item.scope === 'chat' && item.peer) {
      const targetPeer = item.peer;
      contextMenuItems.push(
        {
          id: 'open-in-copilot',
          label: '在聊天旁栏打开',
          icon: <PanelRightOpen size={14} />,
          onAction: () => openInChatCopilot(ctx, targetPeer, item.id),
        },
        {
          id: 'open-peer-chat',
          label: '前往原聊天',
          icon: <ArrowUpRight size={14} />,
          onAction: () => ctx.workspace.openChat(targetPeer),
        },
        { type: 'separator', id: 'sep-nav' },
      );
    }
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
  const noSearchMatches =
    Boolean(trimmedQuery) && filteredGlobalSessions.length === 0 && filteredChatSessions.length === 0;

  return (
    <div className="cag-nav-sidebar">
      <div className="cag-sidebar-toolbar">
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
        <Tooltip content="新建对话" placement="bottom">
          <Button
            variant="ghost"
            size="sm"
            isIconOnly
            isDisabled={onEmptyGlobalSession}
            aria-label="新建对话"
            className="cag-sidebar-new-btn"
            onPress={() => void workspaceStore.createNewSession()}
          >
            <Plus size={15} />
          </Button>
        </Tooltip>
      </div>

      <div ref={listRef} className="cag-session-list">
        {indicator ? (
          <span
            aria-hidden="true"
            className={
              indicator.animate ? 'cag-sidebar-indicator cag-sidebar-indicator-animate' : 'cag-sidebar-indicator'
            }
            style={{
              translate: `${indicator.left}px ${indicator.top}px`,
              width: `${indicator.width}px`,
              height: `${indicator.height}px`,
            }}
          />
        ) : null}

        {loadingList ? (
          <div className="cag-center-state">
            <Spinner size="sm" />
          </div>
        ) : noSearchMatches ? (
          <div className="cag-sidebar-empty">无匹配对话</div>
        ) : (
          <div ref={contentRef} className="cag-sidebar-sections">
            {peerFolders.length > 0 ? (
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
                  <span className="cag-sidebar-group-label">Copilot</span>
                  <span className="cag-sidebar-group-count">{filteredChatSessions.length}</span>
                </button>
                <div
                  className={effectiveChatOpen ? 'cag-collapse cag-collapse-open' : 'cag-collapse'}
                  aria-hidden={!effectiveChatOpen}
                >
                  <div className="cag-collapse-inner">
                    <div className="cag-sidebar-group-list">
                      {visibleFolders.map((folder) => {
                        const folderOpen = isFolderOpen(folder);
                        const folderExpanded = isFolderExpanded(folder);
                        const shownSessions = folderExpanded
                          ? folder.sessions
                          : folder.sessions.slice(0, DEFAULT_VISIBLE_PER_FOLDER);
                        const hiddenInFolder = Math.max(0, folder.sessions.length - shownSessions.length);
                        const activeInFolderIndex = activeId
                          ? folder.sessions.findIndex((item) => item.id === activeId)
                          : -1;
                        const folderHasRunning = folder.sessions.some((item) => runningSessionIds.has(item.id));

                        return (
                          <div key={folder.key} className="cag-sidebar-folder">
                            <div
                              className="cag-sidebar-folder-row"
                              onContextMenu={(event) => openFolderContextMenu(folder, event)}
                            >
                              <button
                                type="button"
                                className="cag-sidebar-folder-toggle"
                                aria-expanded={folderOpen}
                                onClick={() =>
                                  setFolderOpenOverrides((prev) => ({
                                    ...prev,
                                    [folder.key]: !folderOpen,
                                  }))
                                }
                              >
                                <ChevronRight
                                  size={12}
                                  className={folderOpen ? 'cag-chevron cag-chevron-open' : 'cag-chevron'}
                                />
                                {folder.avatarSrc ? (
                                  <Avatar
                                    src={folder.avatarSrc}
                                    name={folder.title}
                                    size="sm"
                                    className="cag-sidebar-folder-avatar"
                                  />
                                ) : (
                                  <MessagesSquare size={13} className="cag-sidebar-folder-icon" aria-hidden="true" />
                                )}
                                <span className="cag-sidebar-folder-name" title={folder.title}>
                                  {folder.title}
                                </span>
                                {!folderOpen && folderHasRunning ? (
                                  <Spinner size="sm" className="cag-sidebar-folder-spinner" />
                                ) : null}
                              </button>
                              {folder.peer ? (
                                <div className="cag-sidebar-folder-actions">
                                  <button
                                    type="button"
                                    className="cag-sidebar-folder-action"
                                    title="在此聊天新建对话"
                                    aria-label={`在 ${folder.title} 新建对话`}
                                    onClick={() => {
                                      if (folder.peer) {
                                        void workspaceStore.createChatSession(folder.peer, folder.title);
                                      }
                                    }}
                                  >
                                    <Plus size={13} />
                                  </button>
                                  <button
                                    type="button"
                                    className="cag-sidebar-folder-action"
                                    title={`前往「${folder.title}」`}
                                    aria-label={`前往 ${folder.title}`}
                                    onClick={() => {
                                      if (folder.peer) {
                                        ctx.workspace.openChat(folder.peer);
                                      }
                                    }}
                                  >
                                    <ArrowUpRight size={13} />
                                  </button>
                                </div>
                              ) : null}
                            </div>
                            <div
                              className={folderOpen ? 'cag-collapse cag-collapse-open' : 'cag-collapse'}
                              aria-hidden={!folderOpen}
                            >
                              <div className="cag-collapse-inner">
                                <div className="cag-sidebar-folder-list">
                                  {shownSessions.map((item) => (
                                    <SessionRow
                                      key={item.id}
                                      item={item}
                                      active={activeId === item.id}
                                      running={runningSessionIds.has(item.id)}
                                      nested
                                      rowRef={(el) => {
                                        rowRefs.current[item.id] = el;
                                      }}
                                      onSelect={() => void workspaceStore.selectSession(item.id)}
                                      onDelete={() => setDeleteTarget(item)}
                                      onContextMenu={(event) => openSessionContextMenu(item, event)}
                                    />
                                  ))}
                                  {!trimmedQuery && folder.sessions.length > DEFAULT_VISIBLE_PER_FOLDER ? (
                                    hiddenInFolder > 0 ? (
                                      <button
                                        type="button"
                                        className="cag-sidebar-more-btn"
                                        onClick={() => setExpandedFolders((prev) => ({ ...prev, [folder.key]: true }))}
                                      >
                                        展开其余 {hiddenInFolder} 条
                                      </button>
                                    ) : activeInFolderIndex < DEFAULT_VISIBLE_PER_FOLDER ? (
                                      <button
                                        type="button"
                                        className="cag-sidebar-more-btn"
                                        onClick={() => setExpandedFolders((prev) => ({ ...prev, [folder.key]: false }))}
                                      >
                                        收起
                                      </button>
                                    ) : null
                                  ) : null}
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                      {!trimmedQuery && peerFolders.length > DEFAULT_VISIBLE_PEER_FOLDERS ? (
                        hiddenFolderCount > 0 ? (
                          <button
                            type="button"
                            className="cag-sidebar-more-btn"
                            onClick={() => setChatFoldersExpanded(true)}
                          >
                            展开其余 {hiddenFolderCount} 个会话
                          </button>
                        ) : activeFolderIndex < DEFAULT_VISIBLE_PEER_FOLDERS ? (
                          <button
                            type="button"
                            className="cag-sidebar-more-btn"
                            onClick={() => setChatFoldersExpanded(false)}
                          >
                            收起
                          </button>
                        ) : null
                      ) : null}
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            {filteredGlobalSessions.length === 0 ? (
              trimmedQuery || peerFolders.length > 0 ? null : (
                <div className="cag-sidebar-empty">暂无对话</div>
              )
            ) : (
              <div className="cag-sidebar-group">
                <button
                  type="button"
                  className="cag-sidebar-group-toggle"
                  aria-expanded={effectiveGlobalOpen}
                  onClick={() => setGlobalSectionOpen((v) => !v)}
                >
                  <ChevronRight
                    size={12}
                    className={effectiveGlobalOpen ? 'cag-chevron cag-chevron-open' : 'cag-chevron'}
                  />
                  <span className="cag-sidebar-group-label">Agent</span>
                  <span className="cag-sidebar-group-count">{filteredGlobalSessions.length}</span>
                </button>
                <div
                  className={effectiveGlobalOpen ? 'cag-collapse cag-collapse-open' : 'cag-collapse'}
                  aria-hidden={!effectiveGlobalOpen}
                >
                  <div className="cag-collapse-inner">
                    <div className="cag-sidebar-group-list">
                      {visibleGlobalSessions.map((item) => (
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
                      {!trimmedQuery && filteredGlobalSessions.length > DEFAULT_VISIBLE_GLOBAL ? (
                        hiddenGlobalCount > 0 ? (
                          <button
                            type="button"
                            className="cag-sidebar-more-btn"
                            onClick={() => setGlobalExpanded(true)}
                          >
                            展开其余 {hiddenGlobalCount} 条
                          </button>
                        ) : activeGlobalIndex < DEFAULT_VISIBLE_GLOBAL ? (
                          <button
                            type="button"
                            className="cag-sidebar-more-btn"
                            onClick={() => setGlobalExpanded(false)}
                          >
                            收起
                          </button>
                        ) : null
                      ) : null}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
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
  const boundPeerLabel = boundPeer ? activeSession?.peerTitle?.trim() || String(boundPeer.uin) : undefined;
  const boundPeerAvatar = peerAvatarUrl(boundPeer);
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
          {boundPeer && boundPeerLabel ? (
            <>
              <Tooltip content={`前往「${boundPeerLabel}」`} placement="bottom">
                <button
                  type="button"
                  className="app-no-drag cag-main-peer-btn"
                  aria-label={`前往 ${boundPeerLabel}`}
                  onClick={() => ctx.workspace.openChat(boundPeer)}
                >
                  {boundPeerAvatar ? (
                    <Avatar src={boundPeerAvatar} name={boundPeerLabel} size="sm" className="cag-main-peer-avatar" />
                  ) : (
                    <MessagesSquare size={13} className="cag-shrink-0 cag-text-muted" aria-hidden="true" />
                  )}
                  <span className="cag-main-peer-name">{boundPeerLabel}</span>
                  <ArrowUpRight size={12} className="cag-main-peer-arrow" aria-hidden="true" />
                </button>
              </Tooltip>
              <ChevronRight size={13} className="cag-main-breadcrumb-sep" aria-hidden="true" />
            </>
          ) : null}
          <div className="cag-main-title" title={activeSession?.title || '新对话'}>
            {activeSession?.title || '新对话'}
          </div>
        </div>
        <div className="cag-main-header-right app-no-drag">
          {boundPeer && activeSession ? (
            <Tooltip content="在聊天旁栏打开" placement="bottom">
              <Button
                variant="ghost"
                size="sm"
                isIconOnly
                aria-label="在聊天旁栏打开"
                onPress={() => openInChatCopilot(ctx, boundPeer, activeSession.id)}
              >
                <PanelRightOpen size={14} />
              </Button>
            </Tooltip>
          ) : null}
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
        composerActions={
          <ModelPicker
            state={state}
            placement="top end"
            onSelect={(providerId, modelId) => workspaceStore.setGlobalModel(providerId, modelId)}
          />
        }
      />
    </section>
  );
}
