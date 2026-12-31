import type { RendererExtensionContext } from '@acidify/cecilia-plugin-sdk/renderer';
import {
  AlertDialog,
  Button,
  Card,
  Chip,
  Dialog,
  Select,
  Spinner,
  Switch,
  Tabs,
  TextArea,
  TextField,
  toast,
} from '@acidify/cecilia-plugin-sdk/ui';
import { AlertTriangle, Pencil, Plus, RefreshCw, Terminal, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';

import {
  ACP_PERMISSION_POLICY_LABELS,
  ACP_PRESETS,
  type AcpHarnessPreset,
  type AcpPermissionPolicy,
  type AcpProbeSummary,
  type AcpProviderConfig,
  type AgentStateSnapshot,
  type FetchModelsOutput,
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
  acpPreset: AcpHarnessPreset;
  acpCommand: string;
  acpArgsText: string;
  acpCwd: string;
  acpPermissionPolicy: AcpPermissionPolicy;
  acpThoughtLevel: string;
  acpMode: string;
}

const PROTOCOL_OPTIONS: readonly { value: ProviderKind; label: string }[] = [
  { value: 'openai', label: PROVIDER_KIND_LABELS.openai },
  { value: 'openai-compatible', label: PROVIDER_KIND_LABELS['openai-compatible'] },
  { value: 'anthropic', label: PROVIDER_KIND_LABELS.anthropic },
  { value: 'google', label: PROVIDER_KIND_LABELS.google },
  { value: 'acp', label: PROVIDER_KIND_LABELS.acp },
];

const ACP_PRESET_OPTIONS: readonly { value: AcpHarnessPreset; label: string }[] = [
  { value: 'agy', label: ACP_PRESETS.agy.label },
  { value: 'claude-code', label: ACP_PRESETS['claude-code'].label },
  { value: 'codex', label: ACP_PRESETS.codex.label },
  { value: 'opencode', label: ACP_PRESETS.opencode.label },
  { value: 'custom', label: ACP_PRESETS.custom.label },
];

const ACP_POLICY_OPTIONS: readonly { value: AcpPermissionPolicy; label: string }[] = [
  { value: 'deny-local', label: ACP_PERMISSION_POLICY_LABELS['deny-local'] },
  { value: 'ask', label: ACP_PERMISSION_POLICY_LABELS.ask },
  { value: 'allow-all', label: ACP_PERMISSION_POLICY_LABELS['allow-all'] },
];

function parseArgsText(raw: string): string[] {
  const args: string[] = [];
  const tokenRe = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g;
  for (const match of raw.matchAll(tokenRe)) {
    const token = match[1] !== undefined ? match[1].replace(/\\"/g, '"') : (match[2] ?? match[3] ?? '');
    if (token.length > 0) args.push(token);
  }
  return args;
}

function formatArgsText(args: readonly string[]): string {
  return args.map((item) => (/\s/.test(item) ? `"${item.replace(/"/g, '\\"')}"` : item)).join(' ');
}

function buildAcpConfigFromDraft(form: ProviderDraft): AcpProviderConfig {
  return {
    preset: form.acpPreset,
    command: form.acpCommand.trim(),
    args: parseArgsText(form.acpArgsText),
    ...(form.acpCwd.trim() ? { cwd: form.acpCwd.trim() } : {}),
    permissionPolicy: form.acpPermissionPolicy,
    ...(form.acpThoughtLevel.trim() ? { thoughtLevel: form.acpThoughtLevel.trim() } : {}),
    ...(form.acpMode.trim() ? { mode: form.acpMode.trim() } : {}),
  };
}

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
  const defaultPreset = ACP_PRESETS.agy;
  return {
    name: '',
    kind: 'openai-compatible',
    baseUrl: '',
    modelsText: '',
    enabled: true,
    apiKey: '',
    clearApiKey: false,
    hasApiKey: false,
    acpPreset: 'agy',
    acpCommand: defaultPreset.command,
    acpArgsText: formatArgsText(defaultPreset.args),
    acpCwd: '',
    acpPermissionPolicy: 'deny-local',
    acpThoughtLevel: '',
    acpMode: '',
  };
}

function createDraftFromExisting(provider: PublicProviderConfig): ProviderDraft {
  const defaultPreset = ACP_PRESETS.agy;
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
    acpPreset: provider.acp?.preset ?? 'agy',
    acpCommand: provider.acp?.command ?? defaultPreset.command,
    acpArgsText: formatArgsText(provider.acp?.args ?? defaultPreset.args),
    acpCwd: provider.acp?.cwd ?? '',
    acpPermissionPolicy: provider.acp?.permissionPolicy ?? 'deny-local',
    acpThoughtLevel: provider.acp?.thoughtLevel ?? '',
    acpMode: provider.acp?.mode ?? '',
  };
}

const DEFAULT_OPTION_SENTINEL = '__default__';

type EditorNotice =
  | { kind: 'error'; text: string }
  | { kind: 'ok'; text: string; agentName?: string; agentVersion?: string };

function buildOptionalChoices(
  probed: readonly { value: string; name: string }[] | undefined,
  currentValue: string,
): Array<{ value: string; label: string }> {
  const options: Array<{ value: string; label: string }> = [{ value: DEFAULT_OPTION_SENTINEL, label: '跟随默认' }];
  const seen = new Set<string>();
  for (const item of probed ?? []) {
    if (!item.value || seen.has(item.value)) continue;
    seen.add(item.value);
    options.push({ value: item.value, label: item.name });
  }
  const trimmed = currentValue.trim();
  if (trimmed && !seen.has(trimmed)) {
    options.push({ value: trimmed, label: trimmed });
  }
  return options;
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
  const [acpProbe, setAcpProbe] = useState<AcpProbeSummary | null>(null);
  const [notice, setNotice] = useState<EditorNotice | null>(null);

  const models = parseModelsText(form.modelsText);
  const isAcp = form.kind === 'acp';
  const showThoughtSelect = Boolean(
    isAcp && ((acpProbe?.thoughtLevels && acpProbe.thoughtLevels.length > 0) || form.acpThoughtLevel.trim()),
  );
  const showModeSelect = Boolean(isAcp && ((acpProbe?.modes && acpProbe.modes.length > 0) || form.acpMode.trim()));

  const handleKindChange = (nextKind: string) => {
    const kind = nextKind as ProviderKind;
    setForm((prev) => {
      if (kind === 'acp' && !prev.name.trim()) {
        const presetInfo = ACP_PRESETS[prev.acpPreset];
        return { ...prev, kind, name: presetInfo.defaultName || prev.name };
      }
      return { ...prev, kind };
    });
    setAcpProbe(null);
    setNotice(null);
  };

  const handlePresetChange = (nextPreset: string) => {
    const preset = nextPreset as AcpHarnessPreset;
    const presetInfo = ACP_PRESETS[preset];
    setForm((prev) => {
      const prevPresetName = ACP_PRESETS[prev.acpPreset]?.defaultName;
      const shouldReplaceName = !prev.name.trim() || prev.name.trim() === prevPresetName;
      return {
        ...prev,
        acpPreset: preset,
        acpCommand: preset === 'custom' ? prev.acpCommand : presetInfo.command,
        acpArgsText: preset === 'custom' ? prev.acpArgsText : formatArgsText(presetInfo.args),
        name: shouldReplaceName && presetInfo.defaultName ? presetInfo.defaultName : prev.name,
      };
    });
    setAcpProbe(null);
    setNotice(null);
  };

  const handleFetchModels = async () => {
    if (isAcp && !form.acpCommand.trim()) {
      setNotice({ kind: 'error', text: '请先填写命令' });
      return;
    }
    setFetchingModels(true);
    setNotice(null);
    try {
      const res = await ctx.rpc.mutate<FetchModelsOutput>('provider.fetchModels', {
        providerId: form.id,
        kind: form.kind,
        baseUrl: isAcp ? '' : form.baseUrl.trim() || PROVIDER_DEFAULT_BASE_URLS[form.kind],
        apiKey: isAcp ? undefined : form.clearApiKey ? '' : form.apiKey.trim() || undefined,
        acp: isAcp ? buildAcpConfigFromDraft(form) : undefined,
      });
      if (res.acpProbe) {
        setAcpProbe(res.acpProbe);
      }
      if (res.models.length === 0) {
        setNotice(
          res.acpProbe
            ? {
                kind: 'ok',
                agentName: res.acpProbe.agentName || '本地代理',
                agentVersion: res.acpProbe.agentVersion,
                text: '未返回模型列表，请手动填写',
              }
            : { kind: 'error', text: '未返回任何模型' },
        );
      } else {
        const merged = isAcp ? res.models : Array.from(new Set([...models, ...res.models]));
        setForm((prev) => ({
          ...prev,
          modelsText: merged.join('\n'),
          acpThoughtLevel: prev.acpThoughtLevel || res.acpProbe?.defaultThoughtLevel || '',
          acpMode: prev.acpMode || res.acpProbe?.defaultMode || '',
        }));
        setNotice({
          kind: 'ok',
          agentName: res.acpProbe?.agentName,
          agentVersion: res.acpProbe?.agentVersion,
          text: `已获取 ${res.models.length} 个模型`,
        });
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
    if (isAcp && !form.acpCommand.trim()) {
      setNotice({ kind: 'error', text: '请填写命令' });
      return;
    }
    if (models.length === 0) {
      setNotice({ kind: 'error', text: '请至少填写一个模型' });
      return;
    }
    setSaving(true);
    try {
      const apiKeyPayload = isAcp
        ? undefined
        : form.clearApiKey
          ? ''
          : form.apiKey.trim()
            ? form.apiKey.trim()
            : undefined;
      await ctx.rpc.mutate<AgentStateSnapshot>('provider.upsert', {
        id: form.id,
        name: form.name.trim(),
        kind: form.kind,
        baseUrl: isAcp ? '' : form.baseUrl.trim() || PROVIDER_DEFAULT_BASE_URLS[form.kind],
        models,
        enabled: form.enabled,
        apiKey: apiKeyPayload,
        acp: isAcp ? buildAcpConfigFromDraft(form) : undefined,
      });
      onSaved();
      onClose();
    } catch (error) {
      toast.danger(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleFieldKeyDown = (event: { key: string; preventDefault: () => void }) => {
    if (event.key === 'Enter' && !saving) {
      event.preventDefault();
      void handleSave();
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
          onKeyDown={handleFieldKeyDown}
          autoFocus
        />

        <Select label="协议" value={form.kind} onChange={handleKindChange} options={PROTOCOL_OPTIONS} />

        {isAcp ? (
          <>
            <Select label="预设" value={form.acpPreset} onChange={handlePresetChange} options={ACP_PRESET_OPTIONS} />

            <div className="cag-form-row-2">
              <TextField
                label="命令"
                value={form.acpCommand}
                onChange={(value) => setForm((prev) => ({ ...prev, acpCommand: value }))}
                onKeyDown={handleFieldKeyDown}
                placeholder="agy"
                monospace
              />
              <TextField
                label="参数"
                value={form.acpArgsText}
                onChange={(value) => setForm((prev) => ({ ...prev, acpArgsText: value }))}
                onKeyDown={handleFieldKeyDown}
                placeholder="acp"
                monospace
              />
            </div>

            <TextField
              label="工作目录"
              value={form.acpCwd}
              onChange={(value) => setForm((prev) => ({ ...prev, acpCwd: value }))}
              onKeyDown={handleFieldKeyDown}
              placeholder="留空使用隔离目录"
              monospace
            />

            <div className="cag-field-group">
              <Select
                label="本地工具权限"
                value={form.acpPermissionPolicy}
                onChange={(value) =>
                  setForm((prev) => ({ ...prev, acpPermissionPolicy: value as AcpPermissionPolicy }))
                }
                options={ACP_POLICY_OPTIONS}
              />
              {form.acpPermissionPolicy === 'allow-all' ? (
                <div className="cag-notice-warn">
                  <AlertTriangle size={13} className="cag-shrink-0" />
                  <span>聊天记录可能含提示词注入，将自动放行本地文件与终端操作。</span>
                </div>
              ) : null}
            </div>

            {showThoughtSelect || showModeSelect ? (
              <div className={showThoughtSelect && showModeSelect ? 'cag-form-row-2' : undefined}>
                {showThoughtSelect ? (
                  <Select
                    label="思考强度"
                    value={form.acpThoughtLevel || DEFAULT_OPTION_SENTINEL}
                    onChange={(value) =>
                      setForm((prev) => ({ ...prev, acpThoughtLevel: value === DEFAULT_OPTION_SENTINEL ? '' : value }))
                    }
                    options={buildOptionalChoices(acpProbe?.thoughtLevels, form.acpThoughtLevel)}
                  />
                ) : null}
                {showModeSelect ? (
                  <Select
                    label="执行模式"
                    value={form.acpMode || DEFAULT_OPTION_SENTINEL}
                    onChange={(value) =>
                      setForm((prev) => ({ ...prev, acpMode: value === DEFAULT_OPTION_SENTINEL ? '' : value }))
                    }
                    options={buildOptionalChoices(acpProbe?.modes, form.acpMode)}
                  />
                ) : null}
              </div>
            ) : null}
          </>
        ) : (
          <>
            <TextField
              label="Base URL"
              value={form.baseUrl}
              onChange={(value) => setForm((prev) => ({ ...prev, baseUrl: value }))}
              onKeyDown={handleFieldKeyDown}
              placeholder={PROVIDER_DEFAULT_BASE_URLS[form.kind]}
              monospace
            />

            <TextField
              label="API Key"
              type="password"
              value={form.apiKey}
              onChange={(value) => setForm((prev) => ({ ...prev, apiKey: value, clearApiKey: false }))}
              onKeyDown={handleFieldKeyDown}
              placeholder={form.hasApiKey && !form.clearApiKey ? '已保存，留空不变' : '留空则不鉴权'}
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
          </>
        )}

        <div className="cag-field-group">
          <div className="cag-field-header">
            <span className="cag-field-label">模型（每行一个）</span>
            <Button variant="ghost" size="sm" isPending={fetchingModels} onPress={() => void handleFetchModels()}>
              <RefreshCw size={13} />
              <span>{isAcp ? '探测模型' : '拉取模型'}</span>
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
          notice.kind === 'error' ? (
            <div className="cag-notice-error">{notice.text}</div>
          ) : (
            <div className="cag-notice-ok">
              {notice.agentName ? (
                <div className="cag-notice-head">
                  <span className="cag-notice-title">{notice.agentName}</span>
                  {notice.agentVersion ? <span className="cag-notice-ver">{notice.agentVersion}</span> : null}
                </div>
              ) : null}
              <div className="cag-notice-sub">{notice.text}</div>
            </div>
          )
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
      acp: provider.acp,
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
                  {provider.kind === 'acp' && provider.acp?.permissionPolicy === 'allow-all' ? (
                    <Chip color="warning" variant="soft" size="sm">
                      自动放行
                    </Chip>
                  ) : null}
                </div>
                <div className="cag-provider-url">
                  {provider.kind === 'acp' && provider.acp ? (
                    <span className="cag-provider-cmd">
                      <Terminal size={12} className="cag-shrink-0" aria-hidden="true" />
                      <span className="cag-provider-cmd-text">
                        {[provider.acp.command, ...provider.acp.args].join(' ')}
                      </span>
                    </span>
                  ) : (
                    provider.baseUrl
                  )}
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

  const webKeySourceText = state.hasWebToolsApiKey
    ? '使用独立 API Key'
    : state.reusableDeepSeekProvider
      ? `复用「${state.reusableDeepSeekProvider.name}」的 API Key`
      : '需填写 API Key 或添加 api.deepseek.com 供应商';

  const webContent = (
    <div className="cag-settings-section">
      <Card className="cag-provider-card">
        <div className="cag-provider-main">
          <div className="cag-provider-head">
            <span className="cag-provider-name">网页读取</span>
          </div>
        </div>
        <div className="cag-provider-actions">
          <Switch
            size="sm"
            isSelected={state.settings.webFetchEnabled}
            aria-label="启用网页读取"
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
        label="独立 API Key"
        type="password"
        value={webApiKey}
        onChange={setWebApiKey}
        placeholder={
          state.hasWebToolsApiKey
            ? '已保存，留空不变'
            : state.reusableDeepSeekProvider
              ? `留空复用「${state.reusableDeepSeekProvider.name}」`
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
        label="附加提示词"
        value={systemPrompt}
        onChange={setSystemPrompt}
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
        description={
          deleteTarget
            ? deleteTarget.kind === 'acp'
              ? `删除「${deleteTarget.name}」？`
              : `删除「${deleteTarget.name}」及已保存的密钥？`
            : ''
        }
        confirmLabel="删除"
        cancelLabel="取消"
        danger
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
}
