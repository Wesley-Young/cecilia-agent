import { defineMainPlugin } from '@acidify/cecilia-plugin-sdk/main';
import type { Peer } from '@acidify/cecilia-plugin-sdk/model';

import { fetchProviderModels } from './main/providers.ts';
import { AgentRunner } from './main/runner.ts';
import { AgentStore, toSessionSummary } from './main/store.ts';
import type {
  CompactSessionInput,
  CreateSessionInput,
  FetchModelsInput,
  RegenerateAgentInput,
  RespondPermissionInput,
  RunAgentInput,
  UpdateAgentSettingsInput,
  UpsertProviderInput,
} from './types.ts';

export default defineMainPlugin({
  activate(ctx) {
    const store = new AgentStore(ctx);
    const runner = new AgentRunner(ctx, store);

    ctx.subscriptions.add(() => {
      runner.dispose();
    });

    const broadcastState = async () => {
      const state = await store.getStateSnapshot();
      ctx.rpc.emit('agent:event', { type: 'state:updated', state });
      return state;
    };

    ctx.events.on('account:changed', () => {
      void store.ensureIndexReady();
      void broadcastState();
    });

    void store.ensureIndexReady();

    ctx.rpc.handle('state.get', async () => {
      return store.getStateSnapshot();
    });

    ctx.rpc.handle<UpsertProviderInput>('provider.upsert', async (input) => {
      const state = await store.upsertProvider(input);
      if (input.id) {
        runner.invalidateAcpProvider(input.id);
      }
      ctx.rpc.emit('agent:event', { type: 'state:updated', state });
      return state;
    });

    ctx.rpc.handle<{ id: string }>('provider.delete', async ({ id }) => {
      runner.invalidateAcpProvider(id);
      const state = await store.deleteProvider(id);
      ctx.rpc.emit('agent:event', { type: 'state:updated', state });
      return state;
    });

    ctx.rpc.handle<FetchModelsInput>('provider.fetchModels', async (input, signal) => {
      if (input.kind === 'acp') {
        const saved = input.providerId ? await store.getProvider(input.providerId) : undefined;
        const acp = input.acp ?? saved?.acp;
        if (!acp?.command.trim()) {
          throw new Error('请先填写 ACP 可执行命令');
        }
        return runner.probeAcpProvider(acp, signal);
      }

      const storedKey = input.providerId ? await store.getProviderApiKey(input.providerId) : undefined;
      const apiKey = input.apiKey !== undefined && input.apiKey.trim() !== '' ? input.apiKey.trim() : storedKey;
      const models = await fetchProviderModels(
        ctx,
        {
          kind: input.kind,
          baseUrl: input.baseUrl,
          apiKey,
        },
        signal,
      );
      return { models };
    });

    ctx.rpc.handle<UpdateAgentSettingsInput>('settings.update', async (patch) => {
      const state = await store.updateSettings(patch);
      ctx.rpc.emit('agent:event', { type: 'state:updated', state });
      return state;
    });

    ctx.rpc.handle<{ scope?: 'global' | 'chat' } | undefined>('sessions.list', async (input) => {
      const list = await store.listSessions(input?.scope);
      return list.map((item) => (runner.isSessionRunning(item.id) ? { ...item, running: true } : item));
    });

    ctx.rpc.handle<{ id: string }>('sessions.get', async ({ id }) => {
      const session = await store.getSession(id);
      return runner.hydrateSession(session);
    });

    ctx.rpc.handle<CreateSessionInput | undefined>('sessions.create', async (input) => {
      const session = await store.createSession({
        scope: input?.scope ?? 'global',
        peer: input?.peer,
        peerTitle: input?.peerTitle,
        title: input?.title,
      });
      ctx.rpc.emit('agent:event', { type: 'session:updated', session: toSessionSummary(session) });
      return session;
    });

    ctx.rpc.handle<{ peer: Peer; peerTitle?: string; fresh?: boolean }>(
      'sessions.getForChat',
      async ({ peer, peerTitle, fresh }) => {
        const session = await store.getOrCreateChatSession(peer, peerTitle, { fresh });
        return runner.hydrateSession(session);
      },
    );

    ctx.rpc.handle<{ peer: Peer }>('sessions.listForChat', async ({ peer }) => {
      const list = await store.listChatSessionsForPeer(peer);
      return list.map((item) => (runner.isSessionRunning(item.id) ? { ...item, running: true } : item));
    });

    ctx.rpc.handle<{ id: string; title: string }>('sessions.rename', async ({ id, title }) => {
      const session = await store.getSession(id);
      if (!session) throw new Error('对话不存在');
      const trimmed = title.trim();
      if (trimmed) {
        session.title = trimmed;
        session.titleSource = 'user';
      }
      session.updatedAt = Date.now();
      await store.saveSession(session);
      const summary = toSessionSummary(session);
      ctx.rpc.emit('agent:event', { type: 'session:updated', session: summary });
      return summary;
    });

    ctx.rpc.handle<{ id: string }>('sessions.clear', async ({ id }) => {
      runner.cancelSession(id);
      const session = await store.getSession(id);
      if (!session) throw new Error('对话不存在');
      await runner.closeSessionBinding(session);
      session.messages = [];
      session.messageCount = 0;
      session.title = '新对话';
      session.titleSource = 'default';
      session.compactedSummary = undefined;
      session.compactedUpToMessageId = undefined;
      session.context = undefined;
      session.acpBinding = undefined;
      session.updatedAt = Date.now();
      await store.clearSessionAttachments(id);
      await store.saveSession(session);
      const summary = toSessionSummary(session);
      ctx.rpc.emit('agent:event', { type: 'session:updated', session: summary });
      return runner.hydrateSession(session);
    });

    ctx.rpc.handle<{ id: string }>('sessions.delete', async ({ id }) => {
      runner.cancelSession(id);
      const existing = await store.getSession(id);
      await runner.closeSessionBinding(existing);
      await store.deleteSession(id);
      ctx.rpc.emit('agent:event', { type: 'session:deleted', sessionId: id });
      return { ok: true };
    });

    ctx.rpc.handle<RunAgentInput>('agent.run', async (input) => {
      return runner.startRun(input);
    });

    ctx.rpc.handle<RegenerateAgentInput>('agent.regenerate', async (input) => {
      return runner.regenerateLast(input);
    });

    ctx.rpc.handle<CompactSessionInput>('agent.compact', async (input) => {
      return runner.compactSession(input);
    });

    ctx.rpc.handle<{ runId: string }>('agent.cancel', async ({ runId }) => {
      return { cancelled: runner.cancel(runId) };
    });

    ctx.rpc.handle<RespondPermissionInput>('agent.permissionRespond', async (input) => {
      return { ok: runner.respondPermission(input) };
    });

    ctx.rpc.handle<{ sessionId: string; localId: string }>('attachment.read', async ({ sessionId, localId }) => {
      const { data, mimeType } = await store.readSessionAttachment(sessionId, localId);
      const base64 = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
      return {
        mimeType,
        dataUrl: `data:${mimeType};base64,${base64}`,
      };
    });
  },
});
