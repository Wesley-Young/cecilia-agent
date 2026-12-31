import { Button, type PluginPopoverPlacement, Popover } from '@acidify/cecilia-plugin-sdk/ui';
import { Check, ChevronDown, Cpu, Terminal } from 'lucide-react';
import { useState } from 'react';

import { type AgentStateSnapshot, PROVIDER_KIND_LABELS } from '../types.ts';
import { resolveSelectedModel } from './state.ts';

interface ModelPickerProps {
  state: AgentStateSnapshot | null;
  disabled?: boolean;
  compact?: boolean;
  placement?: PluginPopoverPlacement;
  onSelect: (providerId: string, modelId: string) => void;
}

export function ModelPicker({ state, disabled, compact, placement = 'bottom end', onSelect }: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const enabledProviders = (state?.providers ?? []).filter((p) => p.enabled && p.models.length > 0);
  const resolved = resolveSelectedModel(state);

  if (enabledProviders.length === 0) {
    return (
      <span className="cag-model-empty">
        <Cpu size={13} />
        <span>未配置模型</span>
      </span>
    );
  }

  return (
    <Popover
      isOpen={open}
      onOpenChange={setOpen}
      placement={placement}
      aria-label="切换模型"
      className="cag-model-popover"
      trigger={
        <Button
          variant="ghost"
          size="sm"
          isDisabled={disabled}
          className={compact ? 'cag-model-trigger cag-model-trigger-compact' : 'cag-model-trigger'}
        >
          {resolved?.provider.kind === 'acp' ? (
            <Terminal size={13} className="cag-shrink-0" />
          ) : (
            <Cpu size={13} className="cag-shrink-0" />
          )}
          <span
            className="cag-model-trigger-label"
            title={resolved ? `${resolved.provider.name} / ${resolved.modelId}` : undefined}
          >
            {resolved ? resolved.modelId : '选择模型'}
          </span>
          <ChevronDown size={13} className="cag-shrink-0" />
        </Button>
      }
    >
      <div className="cag-model-menu">
        {enabledProviders.map((provider) => (
          <div key={provider.id} className="cag-model-group">
            <div className="cag-model-group-header">
              <span className="cag-model-group-name">{provider.name}</span>
              <span className="cag-model-group-kind">{PROVIDER_KIND_LABELS[provider.kind]}</span>
            </div>
            <div className="cag-model-group-list">
              {provider.models.map((item) => {
                const selected = resolved?.provider.id === provider.id && resolved.modelId === item;
                return (
                  <button
                    key={`${provider.id}:${item}`}
                    type="button"
                    className={selected ? 'cag-model-option cag-model-option-active' : 'cag-model-option'}
                    onClick={() => {
                      onSelect(provider.id, item);
                      setOpen(false);
                    }}
                  >
                    <span className="cag-model-option-id">{item}</span>
                    {selected ? <Check size={13} /> : null}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </Popover>
  );
}
