import type { RendererExtensionContext } from '@acidify/cecilia-plugin-sdk/renderer';
import {
  AlertDialog,
  Button,
  Card,
  Dialog,
  Select,
  Spinner,
  Switch,
  Tabs,
  TextArea,
  TextField,
  toast,
} from '@acidify/cecilia-plugin-sdk/ui';
import { Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';

import {
  type AgentStateSnapshot,
  PROVIDER_DEFAULT_BASE_URLS,
  PROVIDER_KIND_LABELS,
  type ProviderKind,
  type PublicProviderConfig,
} from '../types.ts';
import { useAgentState } from './state.ts';

interface ProviderDraft {
  id?: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  modelsText: string;
  enabled: boolean;
  apiKey: string;
  clearApiKey: boolean;
  hasApiKey: boolean;
}

const PROTOCOL_OPTIONS: readonly { value: ProviderKind; label: string }[] = [
  { value: 'openai', label: PROVIDER_KIND_LABELS.openai },
  { value: 'openai-compatible', label: PROVIDER_KIND_LABELS['openai-compatible'] },
  { value: 'anthropic', label: PROVIDER_KIND_LABELS.anthropic },
  { value: 'google', label: PROVIDER_KIND_LABELS.google },
];

function parseModelsText(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const line of raw.split(/[\n,]/)) {
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function createEmptyDraft(): ProviderDraft {
  return {
    name: '',
    kind: 'openai-compatible',
    baseUrl: '',
    modelsText: '',
    enabled: true,
    apiKey: '',
    clearApiKey: false,
    hasApiKey: false,
  };
}

function createDraftFromExisting(provider: PublicProviderConfig): ProviderDraft {
  return {
    id: provider.id,
    name: provider.name,
    kind: provider.kind,
    baseUrl: provider.baseUrl,
    modelsText: provider.models.join('\n'),
    enabled: provider.enabled,
    apiKey: '',
    clearApiKey: false,
    hasApiKey: provider.hasApiKey,
  };
}

function ProviderEditorDialog({
  ctx,
  draft,
  onClose,
  onSaved,
}: {
  ctx: RendererExtensionContext;
  draft: ProviderDraft;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [form, setForm] = useState<ProviderDraft>(draft);
  const [saving, setSaving] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const models = parseModelsText(form.modelsText);

  const handleKindChange = (nextKind: string) => {
    const kind = nextKind as ProviderKind;
    setForm((prev) => ({ ...prev, kind }));
    setNotice(null);
  };

  const handleFetchModels = async () => {
    setFetchingModels(true);
    setNotice(null);
    try {
      const res = await ctx.rpc.mutate<{ models: string[] }>('provider.fetchModels', {
        providerId: form.id,
        kind: form.kind,
        baseUrl: form.baseUrl.trim() || PROVIDER_DEFAULT_BASE_URLS[form.kind],
        apiKey: form.clearApiKey ? '' : form.apiKey.trim() || undefined,
      });
      if (res.models.length === 0) {
        setNotice({ kind: 'error', text: '未返回任何模型' });
      } else {
        const merged = Array.from(new Set([...models, ...res.models]));
        setForm((prev) => ({ ...prev, modelsText: merged.join('\n') }));
        setNotice({ kind: 'ok', text: `已拉取 ${res.models.length} 个模型` });
      }
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : '拉取失败' });
    } finally {
      setFetchingModels(false);
    }
  };

  const handleSave = async () => {
    if (!form.name.trim()) {
      setNotice({ kind: 'error', text: '请填写名称' });
      return;
    }
    if (models.length === 0) {
      setNotice({ kind: 'error', text: '请至少填写一个模型' });
      return;
    }
    setSaving(true);
    try {
      const apiKeyPayload = form.clearApiKey ? '' : form.apiKey.trim() ? form.apiKey.trim() : undefined;
      await ctx.rpc.mutate<AgentStateSnapshot>('provider.upsert', {
        id: form.id,
        name: form.name.trim(),
        kind: form.kind,
        baseUrl: form.baseUrl.trim() || PROVIDER_DEFAULT_BASE_URLS[form.kind],
        models,
        enabled: form.enabled,
        apiKey: apiKeyPayload,
      });
      onSaved();
      onClose();
    } catch (error) {
      toast.danger(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      isOpen
      onClose={onClose}
      title={form.id ? '编辑供应商' : '添加供应商'}
      scroll="inside"
      footer={
        <div className="cag-dialog-footer">
          <Button variant="secondary" size="sm" onPress={onClose}>
            取消
          </Button>
          <Button variant="primary" size="sm" isPending={saving} onPress={() => void handleSave()}>
            保存
          </Button>
        </div>
      }
    >
      <div className="cag-form-stack">
        <TextField
          label="名称"
          value={form.name}
          onChange={(value) => setForm((prev) => ({ ...prev, name: value }))}
          autoFocus
        />

        <Select label="协议" value={form.kind} onChange={handleKindChange} options={PROTOCOL_OPTIONS} />

        <TextField
          label="Base URL"
          value={form.baseUrl}
          onChange={(value) => setForm((prev) => ({ ...prev, baseUrl: value }))}
          placeholder={PROVIDER_DEFAULT_BASE_URLS[form.kind]}
          monospace
        />

        <TextField
          label="API Key"
          type="password"
          value={form.apiKey}
          onChange={(value) => setForm((prev) => ({ ...prev, apiKey: value, clearApiKey: false }))}
          placeholder={form.hasApiKey && !form.clearApiKey ? '已保存，留空不变' : '留空表示无需鉴权'}
          monospace
          labelAction={
            form.hasApiKey && !form.clearApiKey ? (
              <Button
                variant="ghost"
                size="sm"
                onPress={() => setForm((prev) => ({ ...prev, apiKey: '', clearApiKey: true }))}
              >
                清除
              </Button>
            ) : undefined
          }
        />

        <div className="cag-field-group">
          <div className="cag-field-header">
            <span className="cag-field-label">模型（每行一个）</span>
            <Button variant="ghost" size="sm" isPending={fetchingModels} onPress={() => void handleFetchModels()}>
              <RefreshCw size={13} />
              <span>拉取模型</span>
            </Button>
          </div>
          <TextArea
            value={form.modelsText}
            onChange={(value) => setForm((prev) => ({ ...prev, modelsText: value }))}
            rows={5}
            monospace
          />
        </div>

        {notice ? (
          <div className={notice.kind === 'error' ? 'cag-notice-error' : 'cag-notice-ok'}>{notice.text}</div>
        ) : null}
      </div>
    </Dialog>
  );
}

export function SettingsPanel({ ctx }: { ctx: RendererExtensionContext }) {
  const { state, loading, refresh } = useAgentState(ctx);
  const [tab, setTab] = useState('providers');
  const [editorDraft, setEditorDraft] = useState<ProviderDraft | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PublicProviderConfig | null>(null);

  const [systemPrompt, setSystemPrompt] = useState('');
  const [savingPrompt, setSavingPrompt] = useState(false);
  const [webApiKey, setWebApiKey] = useState('');
  const [savingWebKey, setSavingWebKey] = useState(false);

  useEffect(() => {
    if (!state) return;
    setSystemPrompt(state.settings.systemPrompt);
  }, [state]);

  if (loading || !state) {
    return (
      <div className="cag-center-state">
        <Spinner size="sm" />
      </div>
    );
  }

  const handleToggleEnabled = async (provider: PublicProviderConfig, enabled: boolean) => {
    await ctx.rpc.mutate('provider.upsert', {
      id: provider.id,
      name: provider.name,
      kind: provider.kind,
      baseUrl: provider.baseUrl,
      models: provider.models,
      enabled,
    });
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const id = deleteTarget.id;
    setDeleteTarget(null);
    await ctx.rpc.mutate('provider.delete', { id });
  };

  const handleSavePrompt = async () => {
    setSavingPrompt(true);
    try {
      await ctx.rpc.mutate('settings.update', { systemPrompt });
      toast('已保存');
    } catch (error) {
      toast.danger(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSavingPrompt(false);
    }
  };

  const handleToggleWebFetch = async (enabled: boolean) => {
    try {
      await ctx.rpc.mutate('settings.update', { webFetchEnabled: enabled });
    } catch (error) {
      toast.danger(error instanceof Error ? error.message : '更新失败');
    }
  };

  const handleToggleWebTools = async (enabled: boolean) => {
    try {
      await ctx.rpc.mutate('settings.update', { webToolsEnabled: enabled });
    } catch (error) {
      toast.danger(error instanceof Error ? error.message : '更新失败');
    }
  };

  const handleSaveWebKey = async () => {
    const trimmed = webApiKey.trim();
    if (!trimmed) return;
    setSavingWebKey(true);
    try {
      await ctx.rpc.mutate('settings.update', { webToolsApiKey: trimmed });
      setWebApiKey('');
      toast('已保存');
    } catch (error) {
      toast.danger(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSavingWebKey(false);
    }
  };

  const handleClearWebKey = async () => {
    setSavingWebKey(true);
    try {
      await ctx.rpc.mutate('settings.update', { webToolsApiKey: '' });
      setWebApiKey('');
    } catch (error) {
      toast.danger(error instanceof Error ? error.message : '清除失败');
    } finally {
      setSavingWebKey(false);
    }
  };

  const providersContent = (
    <div className="cag-settings-section">
      {state.providers.length === 0 ? (
        <div className="cag-providers-empty">暂无供应商</div>
      ) : (
        <div className="cag-provider-list">
          {state.providers.map((provider) => (
            <Card key={provider.id} className="cag-provider-card">
              <div className="cag-provider-main">
                <div className="cag-provider-head">
                  <span className="cag-provider-name">{provider.name}</span>
                  <span className="cag-provider-kind">{PROVIDER_KIND_LABELS[provider.kind]}</span>
                </div>
                <div className="cag-provider-url">{provider.baseUrl}</div>
              </div>
              <div className="cag-provider-actions">
                <Switch
                  size="sm"
                  isSelected={provider.enabled}
                  aria-label={`启用 ${provider.name}`}
                  onChange={(selected) => void handleToggleEnabled(provider, selected)}
                />
                <Button
                  variant="ghost"
                  size="sm"
                  isIconOnly
                  aria-label={`编辑 ${provider.name}`}
                  onPress={() => setEditorDraft(createDraftFromExisting(provider))}
                >
                  <Pencil size={14} />
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  isIconOnly
                  aria-label={`删除 ${provider.name}`}
                  onPress={() => setDeleteTarget(provider)}
                >
                  <Trash2 size={14} />
                </Button>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );

  const webKeySourceText = state.hasWebToolsApiKey
    ? '当前使用独立 API Key'
    : state.reusableDeepSeekProvider
      ? `自动复用供应商「${state.reusableDeepSeekProvider.name}」的 API Key`
      : '请填写独立 API Key，或在「供应商」中添加 api.deepseek.com 渠道';

  const webContent = (
    <div className="cag-settings-section">
      <Card className="cag-provider-card">
        <div className="cag-provider-main">
          <div className="cag-provider-head">
            <span className="cag-provider-name">网页内容读取</span>
          </div>
          <div className="cag-web-sub">直接抓取并提取聊天或搜索结果中的网页正文，无需额外密钥</div>
        </div>
        <div className="cag-provider-actions">
          <Switch
            size="sm"
            isSelected={state.settings.webFetchEnabled}
            aria-label="启用网页内容读取"
            onChange={(selected) => void handleToggleWebFetch(selected)}
          />
        </div>
      </Card>

      <Card className="cag-provider-card">
        <div className="cag-provider-main">
          <div className="cag-provider-head">
            <span className="cag-provider-name">DeepSeek 联网搜索</span>
          </div>
          <div className="cag-web-sub">{webKeySourceText}</div>
        </div>
        <div className="cag-provider-actions">
          <Switch
            size="sm"
            isSelected={state.settings.webToolsEnabled}
            aria-label="启用 DeepSeek 联网搜索"
            onChange={(selected) => void handleToggleWebTools(selected)}
          />
        </div>
      </Card>

      <TextField
        label="DeepSeek 搜索独立 API Key（可选）"
        type="password"
        value={webApiKey}
        onChange={setWebApiKey}
        placeholder={
          state.hasWebToolsApiKey
            ? '已设置独立密钥，留空保持不变'
            : state.reusableDeepSeekProvider
              ? `留空则复用「${state.reusableDeepSeekProvider.name}」的密钥`
              : 'sk-...'
        }
        monospace
        labelAction={
          state.hasWebToolsApiKey ? (
            <Button variant="ghost" size="sm" isPending={savingWebKey} onPress={() => void handleClearWebKey()}>
              清除
            </Button>
          ) : undefined
        }
      />
    </div>
  );

  const promptContent = (
    <div className="cag-settings-section">
      <TextArea
        label="附加系统提示词"
        value={systemPrompt}
        onChange={setSystemPrompt}
        placeholder="可选"
        rows={12}
        className="cag-prompt-editor"
      />
    </div>
  );

  return (
    <div className="cag-settings">
      <div className="cag-settings-head">
        <Tabs
          selectedKey={tab}
          onSelectionChange={setTab}
          size="sm"
          aria-label="Agent 设置"
          className="cag-tabs-fit"
          items={[
            { id: 'providers', label: '供应商' },
            { id: 'web', label: '联网' },
            { id: 'prompt', label: '提示词' },
          ]}
        />
        {tab === 'providers' ? (
          <Button variant="primary" size="sm" onPress={() => setEditorDraft(createEmptyDraft())}>
            <Plus size={14} />
            <span>添加供应商</span>
          </Button>
        ) : tab === 'web' ? (
          <Button
            variant="primary"
            size="sm"
            isPending={savingWebKey}
            isDisabled={!webApiKey.trim()}
            onPress={() => void handleSaveWebKey()}
          >
            保存
          </Button>
        ) : (
          <Button variant="primary" size="sm" isPending={savingPrompt} onPress={() => void handleSavePrompt()}>
            保存
          </Button>
        )}
      </div>

      {tab === 'providers' ? providersContent : tab === 'web' ? webContent : promptContent}

      {editorDraft ? (
        <ProviderEditorDialog
          ctx={ctx}
          draft={editorDraft}
          onClose={() => setEditorDraft(null)}
          onSaved={() => void refresh()}
        />
      ) : null}

      <AlertDialog
        isOpen={Boolean(deleteTarget)}
        title="删除供应商"
        description={deleteTarget ? `删除「${deleteTarget.name}」及其已保存的密钥？` : ''}
        confirmLabel="删除"
        cancelLabel="取消"
        danger
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
}
