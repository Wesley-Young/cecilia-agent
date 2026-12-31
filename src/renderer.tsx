import { type Peer, samePeer } from '@acidify/cecilia-plugin-sdk/model';
import { defineRendererPlugin, type RendererExtensionContext } from '@acidify/cecilia-plugin-sdk/renderer';
import { Button, Tooltip } from '@acidify/cecilia-plugin-sdk/ui';
import { Bot } from 'lucide-react';

import { ChatCopilotPanel } from './renderer/ChatCopilotPanel.tsx';
import { NavWorkspaceMain, NavWorkspaceSidebar } from './renderer/NavWorkspace.tsx';
import { SettingsPanel } from './renderer/SettingsPanel.tsx';
import { dispatchPendingPrompt, requestAnimatedCopilotClose } from './renderer/state.ts';
import { workspaceStore } from './renderer/workspace-store.ts';

import './styles.css';

const NAV_VIEW_ID = 'workspace';
const SIDE_PANEL_ID = 'copilot';

interface HeaderActionButtonProps {
  activeSidePanel: string | null;
  openSidePanel: (id: string) => void;
  closeSidePanel: () => void;
}

function CopilotHeaderButton({ activeSidePanel, openSidePanel, closeSidePanel }: HeaderActionButtonProps) {
  const isOpen = activeSidePanel === SIDE_PANEL_ID;
  return (
    <Tooltip content="Copilot" placement="bottom">
      <Button
        variant="ghost"
        size="sm"
        isIconOnly
        aria-label="Copilot"
        className={isOpen ? 'cag-header-btn cag-header-btn-active' : 'cag-header-btn'}
        onPress={() => {
          if (isOpen) {
            requestAnimatedCopilotClose(closeSidePanel);
          } else {
            openSidePanel(SIDE_PANEL_ID);
          }
        }}
      >
        <Bot size={14} />
      </Button>
    </Tooltip>
  );
}

function isCopilotOpenForPeer(ctx: RendererExtensionContext, peer: Peer): boolean {
  const active = ctx.workspace.getActiveChat();
  return Boolean(active && samePeer(active.peer, peer) && active.activeSidePanel === SIDE_PANEL_ID);
}

function triggerMessageQuestion(ctx: RendererExtensionContext, peer: Peer, seq: number | null, selectedText?: string) {
  const startNewSession = !isCopilotOpenForPeer(ctx, peer);
  ctx.workspace.openChat(peer);
  ctx.workspace.openSidePanel(SIDE_PANEL_ID);
  const prompt = selectedText?.trim()
    ? `结合当前聊天上下文，帮我看看这段话在说什么或有什么背景：「${selectedText.trim()}」`
    : seq
      ? `看看当前会话中 seq=${seq} 这条消息前后的聊天记录，解释一下来龙去脉。`
      : '结合当前聊天上下文，帮我解释一下这条消息的来龙去脉。';
  dispatchPendingPrompt({
    target: 'chat',
    peer,
    prompt,
    startNewSession,
  });
}

export default defineRendererPlugin({
  activate(ctx) {
    ctx.subscriptions.add(workspaceStore.attach(ctx));

    // 1. Custom settings panel for multi-provider & model management.
    ctx.settings.registerPanel(() => <SettingsPanel ctx={ctx} />);

    // 2. Top-level Agent Workspace NavView (native left sidebar + full-bleed custom right pane).
    ctx.panels.registerNavView({
      id: NAV_VIEW_ID,
      title: 'Agent',
      icon: <Bot size={18} />,
      priority: 40,
      layout: 'custom',
      keepAlive: true,
      renderSidebar: () => <NavWorkspaceSidebar ctx={ctx} />,
      renderMain: () => <NavWorkspaceMain ctx={ctx} />,
    });

    // 3. Per-chat Copilot Side Panel + chat header action button.
    ctx.panels.registerChatSidePanel({
      id: SIDE_PANEL_ID,
      title: 'Copilot',
      priority: 30,
      render: ({ conversation, isOpen, close }) => (
        <ChatCopilotPanel ctx={ctx} conversation={conversation} isOpen={isOpen} close={close} />
      ),
    });

    ctx.slots.register('chat.header.actions', {
      id: 'copilot-toggle',
      priority: 30,
      label: 'Copilot',
      renderIcon: (sizeClass) => <Bot className={sizeClass} />,
      render: ({ activeSidePanel, openSidePanel, closeSidePanel }) => (
        <CopilotHeaderButton
          activeSidePanel={activeSidePanel}
          openSidePanel={openSidePanel}
          closeSidePanel={closeSidePanel}
        />
      ),
    });

    ctx.slots.register('chat.selection.actions', {
      id: 'ask-copilot-selection',
      priority: 30,
      render: ({ conversation, selectedIds, exitSelection }) => (
        <Button
          variant="secondary"
          size="sm"
          isDisabled={selectedIds.length === 0}
          onPress={() => {
            if (selectedIds.length === 0) return;
            const ids = [...selectedIds];
            const startNewSession = !isCopilotOpenForPeer(ctx, conversation.peer);
            exitSelection();
            ctx.workspace.openSidePanel(SIDE_PANEL_ID);
            dispatchPendingPrompt({
              target: 'chat',
              peer: conversation.peer,
              peerTitle: conversation.name,
              prompt: `帮我看看这 ${ids.length} 条选中消息，梳理重点并加上跳转链接。`,
              selectedMessages: {
                peer: conversation.peer,
                peerTitle: conversation.name,
                messageIds: ids,
              },
              startNewSession,
            });
          }}
        >
          <Bot size={15} aria-hidden="true" />问 Copilot
        </Button>
      ),
    });

    // 4. Command palette shortcuts.
    ctx.commands.register({
      id: 'open-workspace',
      title: '打开 Agent',
      category: 'Agent',
      keywords: ['agent', 'ai', 'llm', 'assistant'],
      icon: <Bot size={15} />,
      defaultShortcut: 'Mod+Shift+KeyA',
      run: () => {
        ctx.workspace.openNavView(NAV_VIEW_ID);
      },
    });

    ctx.commands.register({
      id: 'toggle-copilot',
      title: '切换 Copilot',
      category: 'Agent',
      keywords: ['copilot', 'ai', 'summary', '总结'],
      icon: <Bot size={15} />,
      when: () => ctx.workspace.getActiveChat() !== null,
      run: () => {
        const active = ctx.workspace.getActiveChat();
        if (active?.activeSidePanel === SIDE_PANEL_ID) {
          requestAnimatedCopilotClose(() => ctx.workspace.closeSidePanel());
        } else {
          ctx.workspace.openSidePanel(SIDE_PANEL_ID);
        }
      },
    });

    // 5. Context menus (read-only analysis & image understanding).
    ctx.menus.register('menu.message', {
      id: 'ask-about-message',
      label: '问 Copilot',
      icon: <Bot size={14} />,
      group: 'agent',
      priority: 20,
      when: (menuCtx) => Boolean(menuCtx.peer ?? menuCtx.message?.peer),
      onAction: (menuCtx) => {
        const peer = menuCtx.peer ?? menuCtx.message?.peer;
        if (!peer) return;
        triggerMessageQuestion(ctx, peer, menuCtx.message?.seq ?? null, menuCtx.selectedText);
      },
    });

    ctx.menus.register('menu.conversation', {
      id: 'summarize-conversation',
      label: '用 Copilot 总结',
      icon: <Bot size={14} />,
      group: 'agent',
      priority: 20,
      onAction: ({ conversation }) => {
        const startNewSession = !isCopilotOpenForPeer(ctx, conversation.peer);
        ctx.workspace.openChat(conversation.peer);
        ctx.workspace.openSidePanel(SIDE_PANEL_ID);
        dispatchPendingPrompt({
          target: 'chat',
          peer: conversation.peer,
          peerTitle: conversation.name,
          prompt: '看看当前会话最近的聊天记录，按话题速览大家在聊什么，关键处加上跳转链接。',
          startNewSession,
        });
      },
    });

    ctx.menus.register('menu.image-viewer', {
      id: 'analyze-image',
      label: '用 Copilot 分析',
      icon: <Bot size={14} />,
      group: 'agent',
      priority: 20,
      onAction: ({ image }) => {
        const attachment =
          image.type === 'image'
            ? { kind: 'image' as const, fileId: image.fileId, label: image.summary || '图片' }
            : { kind: 'url' as const, url: image.url, label: image.summary || '图片' };

        const activeChat = ctx.workspace.getActiveChat();
        if (activeChat) {
          const startNewSession = !isCopilotOpenForPeer(ctx, activeChat.peer);
          ctx.workspace.openSidePanel(SIDE_PANEL_ID);
          dispatchPendingPrompt({
            target: 'chat',
            peer: activeChat.peer,
            peerTitle: activeChat.conversation.name,
            prompt: '看看这张图里有什么内容，如果有文字、梗或关键信息也顺便解释一下。',
            attachments: [attachment],
            startNewSession,
          });
        } else {
          ctx.workspace.openNavView(NAV_VIEW_ID);
          dispatchPendingPrompt({
            target: 'global',
            prompt: '看看这张图里有什么内容，如果有文字、梗或关键信息也顺便解释一下。',
            attachments: [attachment],
          });
        }
      },
    });
  },
});
