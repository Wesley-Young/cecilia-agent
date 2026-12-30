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
import { KeyRound, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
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
                <div className="cag-provider-meta">
                  <span className="cag-provider-key-state">
                    <KeyRound size={12} />
                    <span>{provider.hasApiKey ? '已设密钥' : '无密钥'}</span>
                  </span>
                  <span className="cag-provider-count">{provider.models.length} 个模型</span>
                </div>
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

  const promptContent = (
    <div className="cag-settings-section">
      <div className="cag-form-stack">
        <TextArea label="附加系统提示词" value={systemPrompt} onChange={setSystemPrompt} placeholder="可选" rows={6} />

        <div className="cag-runtime-footer">
          <Button variant="primary" size="sm" isPending={savingPrompt} onPress={() => void handleSavePrompt()}>
            保存
          </Button>
        </div>
      </div>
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
            { id: 'prompt', label: '提示词' },
          ]}
        />
        {tab === 'providers' ? (
          <Button variant="primary" size="sm" onPress={() => setEditorDraft(createEmptyDraft())}>
            <Plus size={14} />
            <span>添加供应商</span>
          </Button>
        ) : null}
      </div>

      {tab === 'providers' ? providersContent : promptContent}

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
