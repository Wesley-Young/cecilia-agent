import type { Peer } from '@acidify/cecilia-plugin-sdk/model';
import type { RendererExtensionContext } from '@acidify/cecilia-plugin-sdk/renderer';
import { useSyncExternalStore } from 'react';

import type { AgentSession, AgentSessionSummary, AgentStreamEvent } from '../types.ts';
import type { PendingPromptRequest } from './state.ts';

export interface WorkspaceSnapshot {
  globalSessions: AgentSessionSummary[];
  chatSessions: AgentSessionSummary[];
  runningSessionIds: ReadonlySet<string>;
  activeSession: AgentSession | null;
  /** Vertical switch direction (`1` moved down in sidebar, `-1` moved up, `0` initial/same). */
  enterDirection: -1 | 0 | 1;
  loadingList: boolean;
  loadingSession: boolean;
  externalTrigger: {
    triggerId: string;
    prompt: string;
    attachments?: PendingPromptRequest['attachments'];
    selectedMessages?: PendingPromptRequest['selectedMessages'];
  } | null;
}

function splitSessions(all: readonly AgentSessionSummary[]): {
  globalSessions: AgentSessionSummary[];
  chatSessions: AgentSessionSummary[];
} {
  const globalSessions = all.filter((s) => s.scope === 'global').sort((a, b) => b.updatedAt - a.updatedAt);
  const chatSessions = all
    .filter((s) => s.scope === 'chat' && s.messageCount > 0)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return { globalSessions, chatSessions };
}

class AgentWorkspaceStore {
  private snapshot: WorkspaceSnapshot = {
    globalSessions: [],
    chatSessions: [],
    runningSessionIds: new Set(),
    activeSession: null,
    enterDirection: 0,
    loadingList: true,
    loadingSession: false,
    externalTrigger: null,
  };

  private readonly listeners = new Set<() => void>();
  private ctx: RendererExtensionContext | null = null;
  private initialized = false;
  private disposers: Array<() => void> = [];

  attach(ctx: RendererExtensionContext): () => void {
    this.detach();
    this.ctx = ctx;
    this.initialized = false;
    this.snapshot = {
      globalSessions: [],
      chatSessions: [],
      runningSessionIds: new Set(),
      activeSession: null,
      enterDirection: 0,
      loadingList: true,
      loadingSession: false,
      externalTrigger: null,
    };

    const offEvent = ctx.rpc.onEvent<AgentStreamEvent>('agent:event', (event) => {
      if (event.type === 'run:start') {
        if (!this.snapshot.runningSessionIds.has(event.sessionId)) {
          const next = new Set(this.snapshot.runningSessionIds);
          next.add(event.sessionId);
          this.update({ runningSessionIds: next });
        }
      } else if (event.type === 'run:finish' || event.type === 'run:error') {
        if (this.snapshot.runningSessionIds.has(event.sessionId)) {
          const next = new Set(this.snapshot.runningSessionIds);
          next.delete(event.sessionId);
          this.update({ runningSessionIds: next });
        }
      } else if (event.type === 'run:context') {
        const has = this.snapshot.runningSessionIds.has(event.sessionId);
        if (event.context.compacting && !has) {
          const next = new Set(this.snapshot.runningSessionIds);
          next.add(event.sessionId);
          this.update({ runningSessionIds: next });
        } else if (!event.context.compacting && has && event.runId.startsWith('compact-')) {
          const next = new Set(this.snapshot.runningSessionIds);
          next.delete(event.sessionId);
          this.update({ runningSessionIds: next });
        }
      } else if (event.type === 'session:updated') {
        const activeSession =
          this.snapshot.activeSession && this.snapshot.activeSession.id === event.session.id
            ? {
                ...this.snapshot.activeSession,
                title: event.session.title,
                updatedAt: event.session.updatedAt,
                messageCount: event.session.messageCount,
              }
            : this.snapshot.activeSession;
        if (event.session.scope === 'global') {
          const without = this.snapshot.globalSessions.filter((item) => item.id !== event.session.id);
          const globalSessions = [event.session, ...without].sort((a, b) => b.updatedAt - a.updatedAt);
          this.update({ globalSessions, activeSession });
        } else if (event.session.scope === 'chat') {
          const without = this.snapshot.chatSessions.filter((item) => item.id !== event.session.id);
          const chatSessions =
            event.session.messageCount > 0
              ? [event.session, ...without].sort((a, b) => b.updatedAt - a.updatedAt)
              : without;
          this.update({ chatSessions, activeSession });
        }
      } else if (event.type === 'session:deleted') {
        const globalSessions = this.snapshot.globalSessions.filter((item) => item.id !== event.sessionId);
        const chatSessions = this.snapshot.chatSessions.filter((item) => item.id !== event.sessionId);
        const runningSessionIds = this.snapshot.runningSessionIds.has(event.sessionId)
          ? new Set([...this.snapshot.runningSessionIds].filter((id) => id !== event.sessionId))
          : this.snapshot.runningSessionIds;
        this.update({ globalSessions, chatSessions, runningSessionIds });
      } else if (event.type === 'state:updated') {
        void this.reloadList();
      }
    });

    this.disposers = [offEvent];
    return () => this.detach();
  }

  private detach() {
    for (const dispose of this.disposers) {
      dispose();
    }
    this.disposers = [];
    this.ctx = null;
    this.initialized = false;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): WorkspaceSnapshot => this.snapshot;

  private update(patch: Partial<WorkspaceSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }

  ensureLoaded(): void {
    if (this.initialized || !this.ctx) return;
    this.initialized = true;
    void this.initLoad();
  }

  private async initLoad(): Promise<void> {
    if (!this.ctx) return;
    this.update({ loadingList: true });
    try {
      const all = await this.ctx.rpc.query<AgentSessionSummary[]>('sessions.list');
      const { globalSessions, chatSessions } = splitSessions(all);
      const runningSessionIds = new Set(all.filter((s) => s.running).map((s) => s.id));
      this.update({ globalSessions, chatSessions, runningSessionIds, loadingList: false });
      if (this.snapshot.activeSession) return;
      if (globalSessions.length > 0) {
        await this.selectSession(globalSessions[0].id);
      } else {
        await this.createNewSession();
      }
    } catch {
      this.update({ loadingList: false });
    }
  }

  async reloadList(): Promise<void> {
    if (!this.ctx) return;
    try {
      const all = await this.ctx.rpc.query<AgentSessionSummary[]>('sessions.list');
      const runningSessionIds = new Set(all.filter((s) => s.running).map((s) => s.id));
      this.update({ ...splitSessions(all), runningSessionIds });
    } catch {
      // Ignore transient refresh failures.
    }
  }

  private computeDirection(targetId: string): -1 | 0 | 1 {
    const prevId = this.snapshot.activeSession?.id;
    if (!prevId || prevId === targetId) return 0;
    const ordered = [...this.snapshot.chatSessions.map((s) => s.id), ...this.snapshot.globalSessions.map((s) => s.id)];
    const prevIndex = ordered.indexOf(prevId);
    const nextIndex = ordered.indexOf(targetId);
    if (prevIndex === -1 || nextIndex === -1 || prevIndex === nextIndex) return 0;
    return nextIndex > prevIndex ? 1 : -1;
  }

  async selectSession(id: string): Promise<void> {
    if (!this.ctx) return;
    const enterDirection = this.computeDirection(id);
    this.update({ loadingSession: true, enterDirection });
    try {
      const full = await this.ctx.rpc.query<AgentSession | null>('sessions.get', { id });
      this.update({
        activeSession: full,
        loadingSession: false,
      });
    } catch {
      this.update({ loadingSession: false });
    }
  }

  async openInWorkspace(sessionId: string, navViewId: string): Promise<void> {
    if (!this.ctx) return;
    this.initialized = true;
    await Promise.all([this.reloadList(), this.selectSession(sessionId)]);
    this.ctx.workspace.openNavView(navViewId);
  }

  async createNewSession(): Promise<AgentSession | null> {
    if (!this.ctx) return null;
    if (this.snapshot.activeSession?.scope === 'global' && this.snapshot.activeSession.messages.length === 0) {
      return this.snapshot.activeSession;
    }
    const existingEmpty = this.snapshot.globalSessions.find((item) => item.messageCount === 0);
    if (existingEmpty) {
      await this.selectSession(existingEmpty.id);
      return this.snapshot.activeSession;
    }
    const created = await this.ctx.rpc.mutate<AgentSession>('sessions.create', {
      scope: 'global',
    });
    // New sessions appear at the top of the sidebar list, so glide from above when switching from an older item.
    const enterDirection: -1 | 0 | 1 = this.snapshot.activeSession ? -1 : 0;
    this.update({ activeSession: created, enterDirection });
    return created;
  }

  async createChatSession(peer: Peer, peerTitle?: string): Promise<AgentSession | null> {
    if (!this.ctx) return null;
    const created = await this.ctx.rpc.mutate<AgentSession>('sessions.getForChat', {
      peer,
      peerTitle,
      fresh: true,
    });
    const enterDirection: -1 | 0 | 1 = this.snapshot.activeSession ? -1 : 0;
    this.update({ activeSession: created, enterDirection });
    return created;
  }

  async renameSession(id: string, title: string): Promise<AgentSessionSummary | null> {
    if (!this.ctx) return null;
    const trimmed = title.trim();
    if (!trimmed) return null;
    const summary = await this.ctx.rpc.mutate<AgentSessionSummary>('sessions.rename', { id, title: trimmed });
    if (this.snapshot.activeSession?.id === id) {
      this.update({
        activeSession: {
          ...this.snapshot.activeSession,
          title: summary.title,
          updatedAt: summary.updatedAt,
        },
      });
    }
    return summary;
  }

  async fetchSession(id: string): Promise<AgentSession | null> {
    if (!this.ctx) return null;
    return this.ctx.rpc.query<AgentSession | null>('sessions.get', { id });
  }

  async deleteSession(id: string): Promise<void> {
    if (!this.ctx) return;
    await this.ctx.rpc.mutate('sessions.delete', { id });
    if (this.snapshot.activeSession?.id === id) {
      const remainingGlobal = this.snapshot.globalSessions.filter((item) => item.id !== id);
      if (remainingGlobal.length > 0) {
        await this.selectSession(remainingGlobal[0].id);
      } else {
        await this.createNewSession();
      }
    }
  }

  setGlobalModel(providerId: string, modelId: string): void {
    if (this.ctx) {
      void this.ctx.rpc.mutate('settings.update', {
        lastProviderId: providerId,
        lastModelId: modelId,
      });
    }
  }

  updateActiveSession = (updater: (prev: AgentSession | null) => AgentSession | null): void => {
    const next = updater(this.snapshot.activeSession);
    if (next === this.snapshot.activeSession) return;
    this.update({ activeSession: next });
  };

  async dispatchGlobalTrigger(req: PendingPromptRequest): Promise<void> {
    const created = await this.createNewSession();
    if (!created) return;
    this.update({
      activeSession: created,
      externalTrigger: {
        triggerId: req.id,
        prompt: req.prompt,
        attachments: req.attachments,
        selectedMessages: req.selectedMessages,
      },
    });
  }

  clearExternalTrigger(): void {
    if (!this.snapshot.externalTrigger) return;
    this.update({ externalTrigger: null });
  }
}

export const workspaceStore = new AgentWorkspaceStore();

export function useWorkspaceStore(): WorkspaceSnapshot {
  return useSyncExternalStore(workspaceStore.subscribe, workspaceStore.getSnapshot, workspaceStore.getSnapshot);
}
