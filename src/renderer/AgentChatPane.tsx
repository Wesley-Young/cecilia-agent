import type { Peer } from '@acidify/cecilia-plugin-sdk/model';
import { getCeciliaSdk, type RendererExtensionContext } from '@acidify/cecilia-plugin-sdk/renderer';
import { Avatar, Button, Card, Checkbox, Chip, PeerAvatar, Spinner, toast } from '@acidify/cecilia-plugin-sdk/ui';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Bot,
  Brain,
  CheckCircle2,
  ChevronRight,
  Copy,
  Image as ImageIcon,
  ImagePlus,
  MessagesSquare,
  RotateCcw,
  ShieldAlert,
  Square,
  Users,
  Wrench,
  X,
} from 'lucide-react';
import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type MutableRefObject,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {
  type AgentBatchApprovalItem,
  type AgentContextSnapshot,
  type AgentImageAttachment,
  type AgentMessage,
  type AgentMessagePart,
  type AgentPermissionRequest,
  type AgentSelectedMessagesRef,
  type AgentSession,
  type AgentStateSnapshot,
  type AgentStreamEvent,
  type AgentToolCallRecord,
  type AgentUsage,
  CONTEXT_COMPACT_THRESHOLD,
  type CompactSessionInput,
  type RegenerateAgentInput,
  type RespondPermissionInput,
  type RunAgentInput,
  type RunAgentOutput,
} from '../types.ts';
import { MarkdownView } from './MarkdownView.tsx';
import { formatToolLabel, resolveSelectedModel } from './state.ts';
import { type AtCandidate, findAtTrigger, formatAtInsertion, useAtCandidates } from './useAtMentions.ts';
import { useSmoothText } from './useSmoothText.ts';

export interface AgentChatStarter {
  label: string;
  prompt: string;
}

export interface AgentDraftTransfer {
  prompt: string;
  attachments: AgentImageAttachment[];
  selectedMessages: AgentSelectedMessagesRef | null;
}

export interface AgentChatPaneProps {
  ctx: RendererExtensionContext;
  state: AgentStateSnapshot | null;
  session: AgentSession | null;
  loading?: boolean;
  /** Vertical switch direction from the previous session (`1` down, `-1` up, `0` initial/other). */
  enterDirection?: -1 | 0 | 1;
  peer?: Peer;
  peerTitle?: string;
  compact?: boolean;
  starters: readonly AgentChatStarter[];
  onSessionChange: (updater: (prev: AgentSession | null) => AgentSession | null) => void;
  /** External prompt trigger (e.g. from context menus). Processed once per unique `triggerId`. */
  externalTrigger?: {
    triggerId: string;
    prompt: string;
    attachments?: AgentImageAttachment[];
    selectedMessages?: AgentSelectedMessagesRef;
  } | null;
  onExternalTriggerConsumed?: (triggerId: string) => void;
  /** Optional ref populated with a getter that reads the unsent draft & pending attachments. */
  readDraftRef?: MutableRefObject<(() => AgentDraftTransfer) | null>;
  /** Optional callback to move the current unsent draft & attachments into a fresh empty session. */
  onMoveToNewSession?: (draft: AgentDraftTransfer) => void;
  /** Optional controls rendered immediately to the left of the send/stop button in the composer footer. */
  composerActions?: ReactNode;
}

interface PendingDeltaOp {
  assistantMessageId: string;
  kind: 'text' | 'reasoning';
  partId: string;
  delta: string;
}

const BOTTOM_THRESHOLD_PX = 36;
const JUMP_BUTTON_THRESHOLD_PX = 160;
const MAX_PENDING_IMAGES = 6;
const MAX_IMAGE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_RAW_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 2048;
const IMAGE_COMPRESS_QUALITY = 0.85;
const SUPPORTED_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('读取图片失败'));
      }
    };
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(blob);
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), type, quality);
  });
}

/**
 * Downscales large static screenshots/photos to at most `MAX_IMAGE_DIMENSION` on the longest edge and re-encodes to
 * WebP/JPEG so pasted Retina screenshots shrink by 70–90% while preserving GIF animations verbatim.
 */
async function compressImageFileForUpload(file: File): Promise<{ blob: Blob; mimeType: string }> {
  const originalMime = file.type.toLowerCase();
  if (originalMime === 'image/gif' || typeof createImageBitmap !== 'function') {
    return { blob: file, mimeType: originalMime };
  }

  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file);
    const { width, height } = bitmap;
    if (width <= 0 || height <= 0) {
      return { blob: file, mimeType: originalMime };
    }

    const longest = Math.max(width, height);
    const scale = longest > MAX_IMAGE_DIMENSION ? MAX_IMAGE_DIMENSION / longest : 1;
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));
    const resized = scale < 1;

    // Skip re-encoding tiny already-compressed files that do not exceed dimensions.
    if (!resized && file.size <= 160 * 1024 && originalMime !== 'image/png') {
      return { blob: file, mimeType: originalMime };
    }

    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const context = canvas.getContext('2d');
    if (!context) {
      return { blob: file, mimeType: originalMime };
    }
    context.drawImage(bitmap, 0, 0, targetWidth, targetHeight);

    const webp = await canvasToBlob(canvas, 'image/webp', IMAGE_COMPRESS_QUALITY);
    const encoded =
      webp && webp.type === 'image/webp' ? webp : await canvasToBlob(canvas, 'image/jpeg', IMAGE_COMPRESS_QUALITY);
    if (!encoded) {
      return { blob: file, mimeType: originalMime };
    }
    if (resized || encoded.size < file.size) {
      return { blob: encoded, mimeType: encoded.type || 'image/webp' };
    }
    return { blob: file, mimeType: originalMime };
  } catch {
    return { blob: file, mimeType: originalMime };
  } finally {
    bitmap?.close();
  }
}

function attachmentIdentityKey(att: AgentImageAttachment, index: number): string {
  return `${att.kind}:${att.localId ?? att.fileId ?? att.url ?? att.label ?? index}:${index}`;
}

function isImageFileTransfer(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind === 'file' && (!item.type || item.type.startsWith('image/'))) {
        return true;
      }
    }
  }
  return Array.from(dataTransfer.types ?? []).includes('Files');
}

type SlashCommandName = 'clear' | 'compact';

interface SlashCommandDef {
  name: SlashCommandName;
  usage: string;
  description: string;
}

const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  { name: 'clear', usage: '/clear', description: '清空对话' },
  { name: 'compact', usage: '/compact', description: '压缩上下文' },
];

const SLASH_INPUT_RE = /^\/([a-zA-Z]*)$/;

function formatClockTime(timestampMs: number): string {
  if (!timestampMs) return '';
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return '';
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

function shortModelName(modelLabel?: string): string {
  if (!modelLabel) return '';
  const idx = modelLabel.lastIndexOf(' / ');
  return idx >= 0 ? modelLabel.slice(idx + 3) : modelLabel;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2);
  } catch {
    return String(value);
  }
}

function applyDeltaOps(
  prev: AgentSession | null,
  sessionId: string,
  ops: readonly PendingDeltaOp[],
): AgentSession | null {
  if (!prev || prev.id !== sessionId || ops.length === 0) return prev;
  let changed = false;

  const messages = prev.messages.map((msg) => {
    const matched = ops.filter((op) => op.assistantMessageId === msg.id);
    if (matched.length === 0) return msg;
    changed = true;

    const parts: AgentMessagePart[] = msg.parts ? msg.parts.map((p) => (p.type === 'tool-call' ? p : { ...p })) : [];
    let nextText = msg.text;
    let nextReasoning = msg.reasoning ?? '';

    for (const op of matched) {
      if (op.kind === 'text') {
        const existingIndex = parts.findIndex((p) => p.type === 'text' && p.id === op.partId);
        if (existingIndex >= 0) {
          const target = parts[existingIndex] as { type: 'text'; id: string; text: string };
          target.text += op.delta;
        } else {
          parts.push({ type: 'text', id: op.partId, text: op.delta });
          if (nextText.length > 0) {
            nextText += '\n\n';
          }
        }
        nextText += op.delta;
      } else {
        const existingIndex = parts.findIndex((p) => p.type === 'reasoning' && p.id === op.partId);
        if (existingIndex >= 0) {
          const target = parts[existingIndex] as { type: 'reasoning'; id: string; text: string };
          target.text += op.delta;
        } else {
          parts.push({ type: 'reasoning', id: op.partId, text: op.delta });
        }
        nextReasoning += op.delta;
      }
    }

    return {
      ...msg,
      text: nextText,
      reasoning: nextReasoning,
      parts,
    };
  });

  return changed ? { ...prev, messages } : prev;
}

type WorkStepPart = Extract<AgentMessagePart, { type: 'reasoning' | 'tool-call' }>;

type FeedRenderBlock =
  | { kind: 'text'; key: string; part: Extract<AgentMessagePart, { type: 'text' }>; isLast: boolean }
  | { kind: 'compaction'; key: string; part: Extract<AgentMessagePart, { type: 'compaction' }> }
  | { kind: 'work'; key: string; steps: WorkStepPart[]; isLast: boolean };

function partKey(part: AgentMessagePart): string {
  return part.type === 'tool-call' ? part.toolCall.toolCallId : part.id;
}

function groupMessageParts(parts: readonly AgentMessagePart[]): FeedRenderBlock[] {
  const blocks: FeedRenderBlock[] = [];
  let workBuf: WorkStepPart[] = [];

  const flushWork = (isLast: boolean) => {
    if (workBuf.length === 0) return;
    blocks.push({
      kind: 'work',
      key: `work-${partKey(workBuf[0])}`,
      steps: workBuf,
      isLast,
    });
    workBuf = [];
  };

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part.type === 'text') {
      flushWork(false);
      blocks.push({ kind: 'text', key: part.id, part, isLast: i === parts.length - 1 });
    } else if (part.type === 'compaction') {
      flushWork(false);
      blocks.push({ kind: 'compaction', key: part.id, part });
    } else {
      workBuf.push(part);
    }
  }
  flushWork(true);
  return blocks;
}

function formatDurationMs(durationMs: number): string {
  return durationMs < 1000 ? `${durationMs}ms` : `${(durationMs / 1000).toFixed(1)}s`;
}

function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0K';
  if (tokens >= 1_000_000) {
    const m = Math.floor(tokens / 10_000) / 100;
    return `${Number(m.toFixed(2))}M`;
  }
  if (tokens < 100) return '<0.1K';
  const k = Math.floor(tokens / 100) / 10;
  return `${Number(k.toFixed(1))}K`;
}

function UsageBreakdown({ usage }: { usage: AgentUsage }) {
  const items: Array<{ label: string; raw: number }> = [];
  if (usage.inputTokens !== undefined && usage.inputTokens >= 0) {
    items.push({ label: '输入', raw: usage.inputTokens });
  }
  if (usage.outputTokens !== undefined && usage.outputTokens >= 0) {
    items.push({ label: '输出', raw: usage.outputTokens });
  }
  if (usage.cacheReadTokens !== undefined && usage.cacheReadTokens > 0) {
    items.push({ label: '缓存读', raw: usage.cacheReadTokens });
  }
  if (usage.cacheWriteTokens !== undefined && usage.cacheWriteTokens > 0) {
    items.push({ label: '缓存写', raw: usage.cacheWriteTokens });
  }
  if (items.length === 0 && usage.totalTokens !== undefined && usage.totalTokens > 0) {
    items.push({ label: '总计', raw: usage.totalTokens });
  }
  if (items.length === 0) return null;

  const tooltip = items.map((item) => `${item.label} ${item.raw.toLocaleString('en-US')}`).join('  ');

  return (
    <div className="cag-feed-usage" title={tooltip}>
      {items.map((item) => (
        <span key={item.label} className="cag-usage-item">
          <span className="cag-usage-label">{item.label}</span>
          <span className="cag-usage-value">{formatTokenCount(item.raw)}</span>
        </span>
      ))}
    </div>
  );
}

function summarizeToolCalls(calls: readonly AgentToolCallRecord[]): string {
  const counts = new Map<string, number>();
  for (const call of calls) {
    const label = formatToolLabel(call.toolName);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .map(([label, count]) => (count > 1 ? `${label} ×${count}` : label))
    .join('、');
}

function previewFirstLine(text: string): string {
  const compact = text.trim().replace(/\s+/g, ' ');
  return compact.length > 80 ? `${compact.slice(0, 80)}…` : compact;
}

function CompactionDivider({ beforeTokens, afterTokens }: { beforeTokens: number; afterTokens: number }) {
  return (
    <div className="cag-compaction-divider">
      <span className="cag-compaction-line" aria-hidden="true" />
      <span className="cag-compaction-label">
        已压缩上下文 {formatTokenCount(beforeTokens)} → {formatTokenCount(afterTokens)}
      </span>
      <span className="cag-compaction-line" aria-hidden="true" />
    </div>
  );
}

const CONTEXT_RING_RADIUS = 5;
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS;

function formatContextCost(cost: { amount: number; currency: string }): string {
  try {
    const decimals = cost.amount > 0 && cost.amount < 0.01 ? 4 : 3;
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: cost.currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: decimals,
    }).format(cost.amount);
  } catch {
    return `${cost.amount.toFixed(4)} ${cost.currency}`;
  }
}

function ContextMeter({
  context,
  compact,
  dense,
}: {
  context?: AgentContextSnapshot;
  compact?: boolean;
  dense?: boolean;
}) {
  const used = context?.usedTokens ?? 0;
  const limit = context?.limitTokens || CONTEXT_COMPACT_THRESHOLD;
  const compacting = Boolean(context?.compacting);
  const compactionCount = context?.compactionCount ?? 0;
  const isAcpContext = context?.source === 'acp';
  const cost = context?.cost;

  const ratio = limit > 0 ? Math.min(1, Math.max(0, used / limit)) : 0;
  const percent = Math.min(100, Math.round(ratio * 100));
  const exactPercent = limit > 0 ? ((used / limit) * 100).toFixed(1) : '0.0';
  const dashOffset = CONTEXT_RING_CIRCUMFERENCE * (1 - ratio);

  const toneClass =
    ratio >= 0.9
      ? 'cag-context-meter cag-context-meter-danger'
      : ratio >= 0.75
        ? 'cag-context-meter cag-context-meter-warn'
        : 'cag-context-meter';

  const tooltipLines = [
    `上下文 ${used.toLocaleString('en-US')} / ${limit.toLocaleString('en-US')} tokens（${exactPercent}%）`,
  ];
  if (isAcpContext) {
    if (cost) {
      tooltipLines.push(`会话费用 ${formatContextCost(cost)}`);
    }
  } else {
    tooltipLines.push(`达 ${formatTokenCount(limit)} 自动压缩`);
    if (compactionCount > 0) {
      tooltipLines.push(`已压缩 ${compactionCount} 次`);
    }
  }

  return (
    <div className={toneClass} title={tooltipLines.join('\n')}>
      {compacting ? (
        <>
          <Spinner size="sm" className="cag-context-spinner" />
          <span className="cag-context-status">压缩中…</span>
        </>
      ) : (
        <>
          <svg className="cag-context-ring" width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
            <circle className="cag-context-ring-track" cx="7" cy="7" r={CONTEXT_RING_RADIUS} />
            <circle
              className="cag-context-ring-fill"
              cx="7"
              cy="7"
              r={CONTEXT_RING_RADIUS}
              strokeDasharray={CONTEXT_RING_CIRCUMFERENCE}
              strokeDashoffset={dashOffset}
            />
          </svg>
          {!dense ? (
            <span className="cag-context-value">
              {formatTokenCount(used)} / {formatTokenCount(limit)}
            </span>
          ) : null}
          <span className="cag-context-pct">{percent}%</span>
          {!compact && compactionCount > 0 ? (
            <span className="cag-context-compacted">已压缩 {compactionCount} 次</span>
          ) : null}
        </>
      )}
    </div>
  );
}

const ReasoningBlock = memo(function ReasoningBlock({
  text,
  streaming,
  nested = false,
}: {
  text: string;
  streaming: boolean;
  nested?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const smooth = useSmoothText(text, streaming && expanded);
  const preview = !expanded && nested ? previewFirstLine(text) : '';
  return (
    <div className={nested ? 'cag-work-nested-item' : 'cag-collapsible'}>
      <button
        type="button"
        className={nested ? 'cag-tool-row cag-work-nested-row' : 'cag-collapsible-toggle'}
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <ChevronRight size={12} className={expanded ? 'cag-chevron cag-chevron-open' : 'cag-chevron'} />
        <Brain size={12} className="cag-text-muted cag-shrink-0" />
        <span className={nested ? 'cag-tool-name' : undefined}>{streaming ? '思考中' : '思考'}</span>
        {preview ? <span className="cag-tool-summary">{preview}</span> : null}
      </button>
      <div className={expanded ? 'cag-collapse cag-collapse-open' : 'cag-collapse'} aria-hidden={!expanded}>
        <div className="cag-collapse-inner">
          <div className={nested ? 'cag-reasoning-body cag-reasoning-body-nested' : 'cag-reasoning-body'}>
            {expanded ? smooth.text : text}
          </div>
        </div>
      </div>
    </div>
  );
});

const SmoothMarkdownPart = memo(function SmoothMarkdownPart({
  ctx,
  text,
  streaming,
}: {
  ctx: RendererExtensionContext;
  text: string;
  streaming: boolean;
}) {
  const smooth = useSmoothText(text, streaming);
  return <MarkdownView ctx={ctx} text={smooth.text} streaming={streaming || smooth.smoothing} />;
});

const ToolCallCard = memo(function ToolCallCard({
  call,
  nested = false,
  waiting = false,
  compacting = false,
}: {
  call: AgentToolCallRecord;
  nested?: boolean;
  waiting?: boolean;
  compacting?: boolean;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const durationMs = call.finishedAt && call.startedAt ? Math.max(0, call.finishedAt - call.startedAt) : undefined;
  const showInlinePending = !nested && waiting && call.status !== 'running';
  const displayName = formatToolLabel(call.toolName);

  return (
    <div className={nested ? 'cag-work-nested-item' : 'cag-tool-item'}>
      <button
        type="button"
        className={nested ? 'cag-tool-row cag-work-nested-row' : 'cag-tool-row'}
        aria-expanded={isOpen}
        onClick={() => setIsOpen((v) => !v)}
      >
        <span className="cag-tool-icon">
          {call.status === 'running' ? (
            <Spinner size="sm" />
          ) : call.status === 'error' ? (
            <AlertCircle size={13} className="cag-text-danger" />
          ) : (
            <CheckCircle2 size={13} className="cag-text-accent" />
          )}
        </span>
        <Wrench size={12} className="cag-text-muted cag-shrink-0" />
        <span className="cag-tool-name" title={displayName}>
          {displayName}
        </span>
        {call.resultSummary ? (
          <span className="cag-tool-summary" title={call.resultSummary}>
            {call.resultSummary}
          </span>
        ) : call.error ? (
          <span className="cag-tool-summary cag-text-danger" title={call.error}>
            {call.error}
          </span>
        ) : (
          <span className="cag-tool-spacer" aria-hidden="true" />
        )}
        {showInlinePending ? (
          <span className="cag-tool-pending">
            <Spinner size="sm" />
            <span>{compacting ? '压缩中' : '处理中'}</span>
          </span>
        ) : durationMs !== undefined ? (
          <span className="cag-tool-duration">{formatDurationMs(durationMs)}</span>
        ) : null}
        <ChevronRight
          size={12}
          className={isOpen ? 'cag-chevron cag-chevron-open cag-text-muted' : 'cag-chevron cag-text-muted'}
        />
      </button>
      <div className={isOpen ? 'cag-collapse cag-collapse-open' : 'cag-collapse'} aria-hidden={!isOpen}>
        <div className="cag-collapse-inner">
          <div className={nested ? 'cag-tool-details cag-tool-details-nested' : 'cag-tool-details'}>
            <div className="cag-tool-detail-label">参数</div>
            <pre className="cag-tool-json">{safeJsonStringify(call.args)}</pre>
            {call.error ? (
              <>
                <div className="cag-tool-detail-label">错误</div>
                <div className="cag-tool-error-text">{call.error}</div>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
});

const WorkStepsGroup = memo(function WorkStepsGroup({
  steps,
  streaming,
  compacting = false,
}: {
  steps: readonly WorkStepPart[];
  streaming: boolean;
  compacting?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);

  const toolCalls: AgentToolCallRecord[] = [];
  let reasoningCount = 0;
  for (const step of steps) {
    if (step.type === 'tool-call') {
      toolCalls.push(step.toolCall);
    } else {
      reasoningCount += 1;
    }
  }

  const runningCalls = toolCalls.filter((c) => c.status === 'running');
  const errorCount = toolCalls.filter((c) => c.status === 'error').length;
  const finishedCount = toolCalls.length - runningCalls.length;
  const lastStep = steps.at(-1);
  const isReasoningLive = streaming && runningCalls.length === 0 && lastStep?.type === 'reasoning';
  const isWaitingNext = streaming && runningCalls.length === 0 && !isReasoningLive;
  const isLive = runningCalls.length > 0 || isReasoningLive || isWaitingNext;

  let durationMs: number | undefined;
  if (!isLive && toolCalls.length > 0) {
    let minStart = Number.POSITIVE_INFINITY;
    let maxEnd = 0;
    for (const c of toolCalls) {
      if (c.startedAt && c.startedAt < minStart) minStart = c.startedAt;
      const end = c.finishedAt ?? c.startedAt;
      if (end && end > maxEnd) maxEnd = end;
    }
    if (Number.isFinite(minStart) && maxEnd >= minStart) {
      durationMs = maxEnd - minStart;
    }
  }

  let title: string;
  let summary: string | undefined;

  if (runningCalls.length > 0) {
    const runningLabels = Array.from(new Set(runningCalls.map((c) => formatToolLabel(c.toolName))));
    if (runningLabels.length === 1) {
      title = runningCalls.length > 1 ? `正在${runningLabels[0]} ×${runningCalls.length}` : `正在${runningLabels[0]}`;
    } else {
      title = `正在调用 ${runningCalls.length} 个工具`;
    }
    summary = `已完成 ${finishedCount}/${toolCalls.length}`;
  } else if (isReasoningLive) {
    title = '思考中';
    summary = toolCalls.length > 0 ? `已调用 ${toolCalls.length} 次工具` : undefined;
  } else if (toolCalls.length > 0) {
    const baseTitle = reasoningCount > 0 ? `思考并调用 ${toolCalls.length} 次工具` : `调用 ${toolCalls.length} 次工具`;
    title = errorCount > 0 ? `${baseTitle}（${errorCount} 次失败）` : baseTitle;
    summary = summarizeToolCalls(toolCalls);
  } else {
    title = '思考';
    const lastReasoning = [...steps].reverse().find((s) => s.type === 'reasoning');
    summary = lastReasoning && lastReasoning.type === 'reasoning' ? previewFirstLine(lastReasoning.text) : undefined;
  }

  return (
    <div className="cag-tool-item">
      <button type="button" className="cag-tool-row" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
        <span className="cag-tool-icon">
          {isLive ? (
            <Spinner size="sm" />
          ) : errorCount > 0 ? (
            <AlertCircle size={13} className="cag-text-danger" />
          ) : (
            <CheckCircle2 size={13} className="cag-text-accent" />
          )}
        </span>
        {toolCalls.length > 0 ? (
          <Wrench size={12} className="cag-text-muted cag-shrink-0" />
        ) : (
          <Brain size={12} className="cag-text-muted cag-shrink-0" />
        )}
        <span className="cag-tool-name">{title}</span>
        {summary ? <span className="cag-tool-summary">{summary}</span> : null}
        {isWaitingNext ? (
          <span className="cag-tool-duration">{compacting ? '压缩中' : '处理中'}</span>
        ) : durationMs !== undefined ? (
          <span className="cag-tool-duration">{formatDurationMs(durationMs)}</span>
        ) : null}
        <ChevronRight
          size={12}
          className={expanded ? 'cag-chevron cag-chevron-open cag-text-muted' : 'cag-chevron cag-text-muted'}
        />
      </button>
      <div className={expanded ? 'cag-collapse cag-collapse-open' : 'cag-collapse'} aria-hidden={!expanded}>
        <div className="cag-collapse-inner">
          <div className="cag-work-group-list">
            {steps.map((step, idx) => {
              const isLastStep = idx === steps.length - 1;
              if (step.type === 'reasoning') {
                return <ReasoningBlock key={step.id} text={step.text} streaming={streaming && isLastStep} nested />;
              }
              return <ToolCallCard key={step.toolCall.toolCallId} call={step.toolCall} nested />;
            })}
          </div>
        </div>
      </div>
    </div>
  );
});

const UserFeedRow = memo(function UserFeedRow({
  ctx,
  sessionId,
  message,
  authorName,
  authorPeer,
  entering,
}: {
  ctx: RendererExtensionContext;
  sessionId: string;
  message: AgentMessage;
  authorName: string;
  authorPeer?: Peer;
  entering?: boolean;
}) {
  const handlePreviewAttachment = (att: AgentImageAttachment) => {
    if (att.kind === 'image' && att.fileId) {
      ctx.media.openImage({
        type: 'image',
        fileId: att.fileId,
        width: 0,
        height: 0,
        subType: 'normal',
        summary: att.label || '图片',
      });
      return;
    }
    if (att.kind === 'url' && att.url) {
      ctx.media.openImage({ url: att.url, summary: att.label });
      return;
    }
    if (att.kind === 'inline' && att.dataUrl) {
      ctx.media.openImage({ url: att.dataUrl, summary: att.label });
      return;
    }
    if (att.kind === 'local' && att.localId) {
      void ctx.rpc
        .query<{ dataUrl: string }>('attachment.read', { sessionId, localId: att.localId })
        .then((res) => {
          ctx.media.openImage({ url: res.dataUrl, summary: att.label });
        })
        .catch(() => {
          toast.danger('无法读取图片');
        });
    }
  };

  return (
    <article
      className={entering ? 'cag-feed-row cag-feed-row-user cag-anim-msg-enter' : 'cag-feed-row cag-feed-row-user'}
    >
      <div className="cag-feed-avatar">
        {authorPeer ? (
          <PeerAvatar peer={authorPeer} name={authorName} size="sm" className="cag-avatar-circle" />
        ) : (
          <Avatar name={authorName} size="sm" className="cag-avatar-circle" />
        )}
      </div>
      <div className="cag-feed-head">
        <span className="cag-feed-author">{authorName}</span>
        <span className="cag-feed-time">{formatClockTime(message.createdAt)}</span>
      </div>
      <div className="cag-feed-body">
        {(message.attachments && message.attachments.length > 0) ||
        (message.selectedMessages && message.selectedMessages.messageIds.length > 0) ? (
          <div className="cag-msg-attachments">
            {message.selectedMessages && message.selectedMessages.messageIds.length > 0 ? (
              <span className="cag-attachment-tag">
                <MessagesSquare size={12} />
                <span>已选 {message.selectedMessages.messageIds.length} 条消息</span>
              </span>
            ) : null}
            {message.attachments?.map((att, idx) => (
              <button
                key={`${message.id}-att-${attachmentIdentityKey(att, idx)}`}
                type="button"
                className="cag-attachment-tag cag-attachment-tag-clickable"
                onClick={() => handlePreviewAttachment(att)}
              >
                <ImageIcon size={12} />
                <span>{att.label || '图片'}</span>
              </button>
            ))}
          </div>
        ) : null}
        <div className="cag-feed-user-text">{message.text}</div>
      </div>
    </article>
  );
});

const BatchPermissionApprovalCard = memo(function BatchPermissionApprovalCard({
  request,
  isPrimaryCard,
  onRespond,
}: {
  request: AgentPermissionRequest;
  isPrimaryCard: boolean;
  onRespond: (input: RespondPermissionInput) => Promise<void>;
}) {
  const batch = request.batch;
  const items = batch?.items ?? [];
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(items.filter((item) => item.defaultSelected !== false).map((item) => item.id)),
  );
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [showNotes, setShowNotes] = useState(false);

  const sections = useMemo(() => {
    const map = new Map<string, { section: string; sectionTitle: string; items: AgentBatchApprovalItem[] }>();
    for (const item of items) {
      const existing = map.get(item.section);
      if (existing) {
        existing.items.push(item);
      } else {
        map.set(item.section, {
          section: item.section,
          sectionTitle: item.sectionTitle,
          items: [item],
        });
      }
    }
    return Array.from(map.values());
  }, [items]);

  const effectiveSelectedIds = useMemo(() => {
    const active: string[] = [];
    for (const item of items) {
      if (!selectedIds.has(item.id)) continue;
      if (item.dependsOnId && !selectedIds.has(item.dependsOnId)) continue;
      active.push(item.id);
    }
    return active;
  }, [items, selectedIds]);

  const effectiveSet = useMemo(() => new Set(effectiveSelectedIds), [effectiveSelectedIds]);
  const hasServerScope = useMemo(() => items.some((item) => item.scope === 'server'), [items]);
  const allSelected = items.length > 0 && effectiveSelectedIds.length === items.length;

  const toggleItem = (id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const toggleSection = (sectionItems: readonly AgentBatchApprovalItem[]) => {
    const selectable = sectionItems.filter((item) => !item.dependsOnId || selectedIds.has(item.dependsOnId));
    if (selectable.length === 0) return;
    const allInSectionSelected = selectable.every((item) => selectedIds.has(item.id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const item of selectable) {
        if (allInSectionSelected) next.delete(item.id);
        else next.add(item.id);
      }
      return next;
    });
  };

  const toggleAll = () => {
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(items.map((item) => item.id)));
    }
  };

  const submitApprove = async () => {
    if (submittingId !== null || effectiveSelectedIds.length === 0) return;
    setSubmittingId('approve-selected');
    try {
      await onRespond({
        requestId: request.requestId,
        optionId: 'approve-selected',
        cancelled: false,
        approvedItemIds: effectiveSelectedIds,
      });
    } catch {
      setSubmittingId(null);
    }
  };

  const submitReject = async () => {
    if (submittingId !== null) return;
    setSubmittingId('reject-all');
    try {
      await onRespond({
        requestId: request.requestId,
        optionId: 'reject-all',
        cancelled: true,
      });
    } catch {
      setSubmittingId(null);
    }
  };

  const notes = batch?.notes ?? [];

  return (
    <Card variant="bubble" className="cag-perm-card cag-batch-card cag-anim-msg-enter">
      <div className="cag-perm-head">
        <ShieldAlert size={14} className="cag-perm-icon" aria-hidden="true" />
        <Chip color="warning" variant="soft" size="sm">
          待确认
        </Chip>
        <span className="cag-batch-scope">{hasServerScope ? '含 QQ 服务端变更' : '仅本地变更'}</span>
      </div>
      <div className="cag-perm-title">{request.title}</div>
      {batch?.summary ? <div className="cag-batch-summary">{batch.summary}</div> : null}

      {notes.length > 0 ? (
        notes.length <= 2 ? (
          <div className="cag-batch-notes">
            {notes.map((note) => (
              <div key={note} className="cag-batch-note-line">
                {note}
              </div>
            ))}
          </div>
        ) : (
          <div className="cag-perm-disclosure">
            <button
              type="button"
              className="cag-perm-toggle"
              aria-expanded={showNotes}
              onClick={() => setShowNotes((v) => !v)}
            >
              <ChevronRight size={12} className={showNotes ? 'cag-chevron cag-chevron-open' : 'cag-chevron'} />
              <span>预检说明 ({notes.length})</span>
            </button>
            <div className={showNotes ? 'cag-collapse cag-collapse-open' : 'cag-collapse'} aria-hidden={!showNotes}>
              <div className="cag-collapse-inner">
                <div className="cag-batch-notes">
                  {notes.map((note) => (
                    <div key={note} className="cag-batch-note-line">
                      {note}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )
      ) : null}

      <div className="cag-batch-sections">
        {sections.map((sec) => {
          const secSelected = sec.items.filter((item) => effectiveSet.has(item.id)).length;
          const selectable = sec.items.filter((item) => !item.dependsOnId || selectedIds.has(item.dependsOnId));
          const allInSectionSelected = selectable.length > 0 && selectable.every((item) => selectedIds.has(item.id));
          return (
            <div key={sec.section} className="cag-batch-section">
              <div className="cag-batch-section-head">
                <span className="cag-batch-section-title">
                  {sec.sectionTitle}
                  <span className="cag-batch-section-count">
                    {secSelected}/{sec.items.length}
                  </span>
                </span>
                {sec.items.length > 1 ? (
                  <button
                    type="button"
                    className="cag-batch-select-btn"
                    disabled={submittingId !== null || selectable.length === 0}
                    onClick={() => toggleSection(sec.items)}
                  >
                    {allInSectionSelected ? '全不选' : '全选'}
                  </button>
                ) : null}
              </div>
              <div className="cag-batch-items">
                {sec.items.map((item) => {
                  const depDisabled = Boolean(item.dependsOnId && !selectedIds.has(item.dependsOnId));
                  const checked = !depDisabled && selectedIds.has(item.id);
                  return (
                    <div
                      key={item.id}
                      className={depDisabled ? 'cag-batch-item cag-batch-item-disabled' : 'cag-batch-item'}
                    >
                      <Checkbox
                        isSelected={checked}
                        isDisabled={depDisabled || submittingId !== null}
                        onChange={(next) => toggleItem(item.id, next)}
                        className="cag-batch-checkbox"
                      />
                      {item.peer ? (
                        <PeerAvatar peer={item.peer} name={item.label} size="2xs" className="cag-batch-avatar" />
                      ) : null}
                      <div className="cag-batch-item-body">
                        <div className="cag-batch-item-top">
                          <span className="cag-batch-item-label">{item.label}</span>
                          {item.meta ? <span className="cag-batch-item-meta">{item.meta}</span> : null}
                        </div>
                        {depDisabled ? (
                          <div className="cag-batch-item-detail">需先勾选前置新建分组</div>
                        ) : item.detail ? (
                          <div
                            className={
                              item.destructive
                                ? 'cag-batch-item-detail cag-batch-item-detail-danger'
                                : 'cag-batch-item-detail'
                            }
                          >
                            {item.detail}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      <div className="cag-perm-actions cag-batch-actions">
        <Button
          variant={isPrimaryCard ? 'primary' : 'secondary'}
          size="sm"
          isPending={submittingId === 'approve-selected'}
          isDisabled={
            effectiveSelectedIds.length === 0 || (submittingId !== null && submittingId !== 'approve-selected')
          }
          onPress={() => void submitApprove()}
        >
          {`批准已选 (${effectiveSelectedIds.length}/${items.length})`}
        </Button>
        <Button
          variant="danger-soft"
          size="sm"
          isPending={submittingId === 'reject-all'}
          isDisabled={submittingId !== null && submittingId !== 'reject-all'}
          onPress={() => void submitReject()}
        >
          全部拒绝
        </Button>
        {items.length > 1 ? (
          <button
            type="button"
            className="cag-batch-select-btn cag-batch-toggle-all"
            disabled={submittingId !== null}
            onClick={toggleAll}
          >
            {allSelected ? '清空选择' : '全选'}
          </button>
        ) : null}
      </div>
    </Card>
  );
});

const StandardPermissionApprovalCard = memo(function StandardPermissionApprovalCard({
  request,
  isPrimaryCard,
  onRespond,
}: {
  request: AgentPermissionRequest;
  isPrimaryCard: boolean;
  onRespond: (input: RespondPermissionInput) => Promise<void>;
}) {
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [showArgs, setShowArgs] = useState(false);
  const hasRawInput =
    request.rawInput !== undefined &&
    request.rawInput !== null &&
    (typeof request.rawInput !== 'object' || Object.keys(request.rawInput as Record<string, unknown>).length > 0);

  const primaryOptionId = isPrimaryCard
    ? (request.options.find((opt) => opt.kind === 'allow_once')?.optionId ??
      request.options.find((opt) => opt.kind === 'allow_always')?.optionId)
    : undefined;

  const choose = async (optionId?: string, cancelled?: boolean) => {
    if (submittingId !== null) return;
    const key = optionId ?? '__cancel__';
    setSubmittingId(key);
    try {
      await onRespond({ requestId: request.requestId, optionId, cancelled });
    } catch {
      setSubmittingId(null);
    }
  };

  return (
    <Card variant="bubble" className="cag-perm-card cag-anim-msg-enter">
      <div className="cag-perm-head">
        <ShieldAlert size={14} className="cag-perm-icon" aria-hidden="true" />
        <Chip color="warning" variant="soft" size="sm">
          待确认
        </Chip>
      </div>
      <div className="cag-perm-title">{request.title}</div>
      {hasRawInput ? (
        <div className="cag-perm-disclosure">
          <button
            type="button"
            className="cag-perm-toggle"
            aria-expanded={showArgs}
            onClick={() => setShowArgs((v) => !v)}
          >
            <ChevronRight size={12} className={showArgs ? 'cag-chevron cag-chevron-open' : 'cag-chevron'} />
            <span>查看参数</span>
          </button>
          <div className={showArgs ? 'cag-collapse cag-collapse-open' : 'cag-collapse'} aria-hidden={!showArgs}>
            <div className="cag-collapse-inner">
              <pre className="cag-perm-args">{safeJsonStringify(request.rawInput)}</pre>
            </div>
          </div>
        </div>
      ) : null}
      <div className="cag-perm-actions">
        {request.options.map((opt) => {
          const isReject = opt.kind === 'reject_once' || opt.kind === 'reject_always';
          const variant = isReject ? 'danger-soft' : opt.optionId === primaryOptionId ? 'primary' : 'secondary';
          return (
            <Button
              key={opt.optionId}
              variant={variant}
              size="sm"
              isPending={submittingId === opt.optionId}
              isDisabled={submittingId !== null && submittingId !== opt.optionId}
              onPress={() => void choose(opt.optionId, false)}
            >
              {opt.name}
            </Button>
          );
        })}
        {request.options.length === 0 ? (
          <Button
            variant="danger-soft"
            size="sm"
            isPending={submittingId === '__cancel__'}
            onPress={() => void choose(undefined, true)}
          >
            取消
          </Button>
        ) : null}
      </div>
    </Card>
  );
});

const PermissionApprovalCard = memo(function PermissionApprovalCard({
  request,
  isPrimaryCard,
  onRespond,
}: {
  request: AgentPermissionRequest;
  isPrimaryCard: boolean;
  onRespond: (input: RespondPermissionInput) => Promise<void>;
}) {
  if (request.batch && request.batch.items.length > 0) {
    return <BatchPermissionApprovalCard request={request} isPrimaryCard={isPrimaryCard} onRespond={onRespond} />;
  }
  return <StandardPermissionApprovalCard request={request} isPrimaryCard={isPrimaryCard} onRespond={onRespond} />;
});

const AssistantFeedRow = memo(function AssistantFeedRow({
  ctx,
  message,
  streaming,
  compacting,
  entering,
  canRegenerate,
  pendingPermissions,
  onRegenerate,
  onRespondPermission,
}: {
  ctx: RendererExtensionContext;
  message: AgentMessage;
  streaming: boolean;
  compacting?: boolean;
  entering?: boolean;
  canRegenerate: boolean;
  pendingPermissions?: readonly AgentPermissionRequest[];
  onRegenerate: () => void;
  onRespondPermission: (input: RespondPermissionInput) => Promise<void>;
}) {
  const parts = message.parts ?? [];
  const lastPart = parts.at(-1);
  const showWaitingIndicator = streaming && (!lastPart || lastPart.type === 'compaction');
  const modelName = shortModelName(message.modelLabel);

  const handleCopy = () => {
    if (!message.text.trim()) return;
    void getCeciliaSdk()
      .clipboard.writeText(message.text)
      .then(() => toast('已复制'))
      .catch(() => toast.danger('复制失败'));
  };

  return (
    <article
      className={
        entering ? 'cag-feed-row cag-feed-row-assistant cag-anim-msg-enter' : 'cag-feed-row cag-feed-row-assistant'
      }
    >
      <div className="cag-feed-avatar">
        <span className="cag-agent-badge" aria-hidden="true">
          <Bot className="cag-agent-badge-icon" />
        </span>
      </div>
      <div className="cag-feed-head">
        <span className="cag-feed-author">Agent</span>
        {modelName ? (
          <span className="cag-feed-model" title={message.modelLabel}>
            {modelName}
          </span>
        ) : null}
        <span className="cag-feed-time">{formatClockTime(message.createdAt)}</span>
        {!streaming ? (
          <div className="cag-feed-actions">
            {canRegenerate ? (
              <button
                type="button"
                className="cag-feed-action-btn"
                title="重新生成"
                aria-label="重新生成"
                onClick={onRegenerate}
              >
                <RotateCcw size={12} />
              </button>
            ) : null}
            {message.text.trim() ? (
              <button type="button" className="cag-feed-action-btn" title="复制" aria-label="复制" onClick={handleCopy}>
                <Copy size={12} />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="cag-feed-body">
        {groupMessageParts(parts).map((block) => {
          if (block.kind === 'text') {
            return (
              <SmoothMarkdownPart
                key={block.key}
                ctx={ctx}
                text={block.part.text}
                streaming={streaming && block.isLast}
              />
            );
          }
          if (block.kind === 'compaction') {
            return (
              <CompactionDivider
                key={block.key}
                beforeTokens={block.part.beforeTokens}
                afterTokens={block.part.afterTokens}
              />
            );
          }
          if (block.steps.length === 1) {
            const only = block.steps[0];
            if (only.type === 'reasoning') {
              return <ReasoningBlock key={only.id} text={only.text} streaming={streaming && block.isLast} />;
            }
            return (
              <ToolCallCard
                key={only.toolCall.toolCallId}
                call={only.toolCall}
                waiting={streaming && block.isLast}
                compacting={compacting}
              />
            );
          }
          return (
            <WorkStepsGroup
              key={block.key}
              steps={block.steps}
              streaming={streaming && block.isLast}
              compacting={compacting}
            />
          );
        })}
        {pendingPermissions && pendingPermissions.length > 0 ? (
          <div className="cag-perm-list">
            {pendingPermissions.map((req, idx) => (
              <PermissionApprovalCard
                key={req.requestId}
                request={req}
                isPrimaryCard={idx === 0}
                onRespond={onRespondPermission}
              />
            ))}
          </div>
        ) : null}
        {showWaitingIndicator ? (
          <div className="cag-msg-pending">
            <Spinner size="sm" />
            <span>{compacting ? '压缩中' : parts.length === 0 ? '生成中' : '处理中'}</span>
          </div>
        ) : null}
        {message.error ? (
          <div className="cag-msg-error">
            <AlertCircle size={14} className="cag-shrink-0" />
            <span>{message.error}</span>
          </div>
        ) : null}
      </div>

      {message.usage ? <UsageBreakdown usage={message.usage} /> : null}
    </article>
  );
});

export function AgentChatPane({
  ctx,
  state,
  session,
  loading,
  enterDirection = 0,
  peer,
  peerTitle,
  compact,
  starters,
  onSessionChange,
  externalTrigger,
  onExternalTriggerConsumed,
  readDraftRef,
  onMoveToNewSession,
  composerActions,
}: AgentChatPaneProps) {
  const account = ctx.account.useAccount();
  const selfName = account.self?.nickname?.trim() || '你';
  const selfPeer: Peer | undefined = account.self?.uin ? { scene: 'friend', uin: account.self.uin } : undefined;

  const [draft, setDraft] = useState('');
  const [caretPos, setCaretPos] = useState(0);
  const [pendingAttachments, setPendingAttachments] = useState<AgentImageAttachment[]>([]);
  const [pendingSelectedMessages, setPendingSelectedMessages] = useState<AgentSelectedMessagesRef | null>(null);
  const [activeRun, setActiveRun] = useState<{ runId: string; assistantMessageId: string } | null>(null);
  const [manualCompacting, setManualCompacting] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [atIndex, setAtIndex] = useState(0);
  const [atDismissedStart, setAtDismissedStart] = useState<number | null>(null);
  const [sendError, setSendError] = useState<string | undefined>();
  const [draggingImages, setDraggingImages] = useState(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [enteringIds, setEnteringIds] = useState<ReadonlySet<string>>(() => new Set());

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const knownMessageIdsRef = useRef<{ sessionId: string | undefined; ids: Set<string> }>({
    sessionId: undefined,
    ids: new Set(),
  });
  const enterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Cecilia-style directional bottom pin: only unpins when scrollTop actually moves up.
  const atBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const pinRafRef = useRef<number | null>(null);
  const consumedTriggerRef = useRef<string | null>(null);
  const onSessionChangeRef = useRef(onSessionChange);
  onSessionChangeRef.current = onSessionChange;

  const sessionId = session?.id;
  const hydratedRunId = session?.activeRunId ?? null;
  const hydratedAssistantId = session?.activeAssistantMessageId ?? null;

  const selectedModel = resolveSelectedModel(state);

  const pinToBottomNow = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
    if (smooth && !getCeciliaSdk().env.getReducedMotion()) {
      el.scrollTo({ top: targetTop, behavior: 'smooth' });
    } else {
      el.scrollTop = targetTop;
    }
    lastScrollTopRef.current = el.scrollTop;
  }, []);

  const schedulePinBottom = useCallback(() => {
    if (!atBottomRef.current || pinRafRef.current !== null) return;
    pinRafRef.current = window.requestAnimationFrame(() => {
      pinRafRef.current = null;
      if (!atBottomRef.current) return;
      pinToBottomNow(false);
    });
  }, [pinToBottomNow]);

  useEffect(() => {
    return () => {
      if (pinRafRef.current !== null) {
        window.cancelAnimationFrame(pinRafRef.current);
      }
      if (enterTimerRef.current !== null) {
        clearTimeout(enterTimerRef.current);
      }
    };
  }, []);

  const draftSnapshotRef = useRef<AgentDraftTransfer>({
    prompt: '',
    attachments: [],
    selectedMessages: null,
  });
  draftSnapshotRef.current = {
    prompt: draft,
    attachments: pendingAttachments,
    selectedMessages: pendingSelectedMessages,
  };

  useEffect(() => {
    if (!readDraftRef) return;
    readDraftRef.current = () => ({
      prompt: draftSnapshotRef.current.prompt,
      attachments: [...draftSnapshotRef.current.attachments],
      selectedMessages: draftSnapshotRef.current.selectedMessages,
    });
    return () => {
      readDraftRef.current = null;
    };
  }, [readDraftRef]);

  // Reset bottom pin and active run indicator when switching sessions or hydrating an in-flight run.
  useEffect(() => {
    void sessionId;
    if (hydratedRunId && hydratedAssistantId) {
      setActiveRun({ runId: hydratedRunId, assistantMessageId: hydratedAssistantId });
    } else {
      setActiveRun(null);
    }
    setSendError(undefined);
    setDraft('');
    setCaretPos(0);
    setPendingAttachments([]);
    setPendingSelectedMessages(null);
    setManualCompacting(false);
    setSlashDismissed(false);
    setSlashIndex(0);
    setAtDismissedStart(null);
    setAtIndex(0);
    atBottomRef.current = true;
    lastScrollTopRef.current = 0;
    setScrolledUp(false);
  }, [sessionId, hydratedRunId, hydratedAssistantId]);

  // Pin immediately after session load or new message rows mount, and animate only newly arrived rows.
  const messageCount = session?.messages.length ?? 0;
  useLayoutEffect(() => {
    if (loading || !sessionId) return;
    const currentMsgs = session?.messages ?? [];
    const tracker = knownMessageIdsRef.current;

    if (tracker.sessionId !== sessionId) {
      knownMessageIdsRef.current = {
        sessionId,
        ids: new Set(currentMsgs.map((m) => m.id)),
      };
      setEnteringIds(new Set());
    } else {
      const arrived = currentMsgs.filter((m) => !tracker.ids.has(m.id)).map((m) => m.id);
      for (const id of arrived) tracker.ids.add(id);
      if (arrived.length > 0) {
        setEnteringIds(new Set(arrived));
        if (enterTimerRef.current !== null) clearTimeout(enterTimerRef.current);
        enterTimerRef.current = setTimeout(() => {
          enterTimerRef.current = null;
          setEnteringIds(new Set());
        }, 260);
      }
    }

    if (!atBottomRef.current) return;
    pinToBottomNow(false);
    schedulePinBottom();
  }, [sessionId, loading, session?.messages, pinToBottomNow, schedulePinBottom]);

  // Observe real DOM height growth of the feed (streaming text, code blocks, images, tool cards) to stay pinned.
  const hasFeed = !loading && messageCount > 0;
  useEffect(() => {
    if (!hasFeed) return;
    const contentEl = contentRef.current;
    if (!contentEl || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (atBottomRef.current) {
        pinToBottomNow(false);
      }
    });
    observer.observe(contentEl);
    return () => observer.disconnect();
  }, [hasFeed, pinToBottomNow]);

  // Subscribe to main-process streaming events with rAF delta batching.
  useEffect(() => {
    if (!sessionId) return;

    let pendingDeltas: PendingDeltaOp[] = [];
    let deltaRaf: number | null = null;

    const flushDeltas = () => {
      if (deltaRaf !== null) {
        window.cancelAnimationFrame(deltaRaf);
        deltaRaf = null;
      }
      if (pendingDeltas.length === 0) return;
      const batch = pendingDeltas;
      pendingDeltas = [];
      onSessionChangeRef.current((prev) => applyDeltaOps(prev, sessionId, batch));
    };

    const enqueueDelta = (op: PendingDeltaOp) => {
      pendingDeltas.push(op);
      if (deltaRaf === null) {
        deltaRaf = window.requestAnimationFrame(flushDeltas);
      }
    };

    const off = ctx.rpc.onEvent<AgentStreamEvent>('agent:event', (event) => {
      if (!('sessionId' in event) || event.sessionId !== sessionId) return;

      switch (event.type) {
        case 'run:start':
          flushDeltas();
          atBottomRef.current = true;
          setScrolledUp(false);
          setActiveRun({ runId: event.runId, assistantMessageId: event.assistantMessage.id });
          onSessionChangeRef.current((prev) => {
            if (!prev || prev.id !== sessionId) return prev;
            const base = event.replacedAssistantMessageId
              ? prev.messages.filter((m) => m.id !== event.replacedAssistantMessageId)
              : prev.messages;
            const existingIds = new Set(base.map((m) => m.id));
            const appended: AgentMessage[] = [];
            if (!existingIds.has(event.userMessage.id)) appended.push(event.userMessage);
            if (!existingIds.has(event.assistantMessage.id)) appended.push(event.assistantMessage);
            const messages = appended.length > 0 ? [...base, ...appended] : base;
            return {
              ...prev,
              title: event.sessionTitle,
              activeRunId: event.runId,
              activeAssistantMessageId: event.assistantMessage.id,
              messages,
              messageCount: messages.length,
              updatedAt: Date.now(),
            };
          });
          schedulePinBottom();
          break;

        case 'run:reasoning-delta':
          enqueueDelta({
            assistantMessageId: event.assistantMessageId,
            kind: 'reasoning',
            partId: event.partId,
            delta: event.delta,
          });
          break;

        case 'run:text-delta':
          enqueueDelta({
            assistantMessageId: event.assistantMessageId,
            kind: 'text',
            partId: event.partId,
            delta: event.delta,
          });
          break;

        case 'run:tool-call':
          flushDeltas();
          onSessionChangeRef.current((prev) => {
            if (!prev || prev.id !== sessionId) return prev;
            return {
              ...prev,
              messages: prev.messages.map((msg) => {
                if (msg.id !== event.assistantMessageId) return msg;
                const prevCalls = msg.toolCalls ?? [];
                if (prevCalls.some((c) => c.toolCallId === event.toolCall.toolCallId)) return msg;
                const prevParts = msg.parts ?? [];
                return {
                  ...msg,
                  toolCalls: [...prevCalls, event.toolCall],
                  parts: [...prevParts, { type: 'tool-call', toolCall: event.toolCall }],
                };
              }),
            };
          });
          break;

        case 'run:tool-result':
          flushDeltas();
          onSessionChangeRef.current((prev) => {
            if (!prev || prev.id !== sessionId) return prev;
            return {
              ...prev,
              messages: prev.messages.map((msg) => {
                if (msg.id !== event.assistantMessageId) return msg;
                const updateCall = (call: AgentToolCallRecord): AgentToolCallRecord =>
                  call.toolCallId === event.toolCallId
                    ? { ...call, status: 'done', resultSummary: event.resultSummary, finishedAt: event.finishedAt }
                    : call;
                return {
                  ...msg,
                  toolCalls: msg.toolCalls?.map(updateCall),
                  parts: msg.parts?.map((p) =>
                    p.type === 'tool-call' ? { ...p, toolCall: updateCall(p.toolCall) } : p,
                  ),
                };
              }),
            };
          });
          break;

        case 'run:tool-error':
          flushDeltas();
          onSessionChangeRef.current((prev) => {
            if (!prev || prev.id !== sessionId) return prev;
            return {
              ...prev,
              messages: prev.messages.map((msg) => {
                if (msg.id !== event.assistantMessageId) return msg;
                const updateCall = (call: AgentToolCallRecord): AgentToolCallRecord =>
                  call.toolCallId === event.toolCallId
                    ? { ...call, status: 'error', error: event.error, finishedAt: event.finishedAt }
                    : call;
                return {
                  ...msg,
                  toolCalls: msg.toolCalls?.map(updateCall),
                  parts: msg.parts?.map((p) =>
                    p.type === 'tool-call' ? { ...p, toolCall: updateCall(p.toolCall) } : p,
                  ),
                };
              }),
            };
          });
          break;

        case 'run:context':
          onSessionChangeRef.current((prev) => {
            if (!prev || prev.id !== sessionId) return prev;
            return { ...prev, context: event.context };
          });
          break;

        case 'run:compaction':
          flushDeltas();
          onSessionChangeRef.current((prev) => {
            if (!prev || prev.id !== sessionId) return prev;
            return {
              ...prev,
              messages: prev.messages.map((msg) => {
                if (msg.id !== event.assistantMessageId) return msg;
                const prevParts = msg.parts ?? [];
                if (prevParts.some((p) => p.type === 'compaction' && p.id === event.part.id)) return msg;
                return { ...msg, parts: [...prevParts, event.part] };
              }),
            };
          });
          break;

        case 'run:permission-request':
          flushDeltas();
          onSessionChangeRef.current((prev) => {
            if (!prev || prev.id !== sessionId) return prev;
            const current = prev.pendingPermissions ?? [];
            if (current.some((p) => p.requestId === event.request.requestId)) return prev;
            return { ...prev, pendingPermissions: [...current, event.request] };
          });
          schedulePinBottom();
          break;

        case 'run:permission-resolved':
          onSessionChangeRef.current((prev) => {
            if (!prev || prev.id !== sessionId || !prev.pendingPermissions) return prev;
            const next = prev.pendingPermissions.filter((p) => p.requestId !== event.requestId);
            return { ...prev, pendingPermissions: next.length > 0 ? next : undefined };
          });
          break;

        case 'run:finish':
          flushDeltas();
          setActiveRun((prev) => (prev?.runId === event.runId ? null : prev));
          onSessionChangeRef.current((prev) => {
            if (!prev || prev.id !== sessionId) return prev;
            return {
              ...prev,
              activeRunId: null,
              activeAssistantMessageId: null,
              pendingPermissions: undefined,
              messages: prev.messages.map((msg) =>
                msg.id === event.assistantMessageId ? { ...msg, usage: event.usage } : msg,
              ),
            };
          });
          break;

        case 'run:error':
          flushDeltas();
          setActiveRun((prev) => (prev?.runId === event.runId ? null : prev));
          onSessionChangeRef.current((prev) => {
            if (!prev || prev.id !== sessionId) return prev;
            return {
              ...prev,
              activeRunId: null,
              activeAssistantMessageId: null,
              pendingPermissions: undefined,
              messages: prev.messages.map((msg) =>
                msg.id === event.assistantMessageId ? { ...msg, error: event.error } : msg,
              ),
            };
          });
          break;
      }
    });

    return () => {
      flushDeltas();
      off();
    };
  }, [ctx, sessionId, schedulePinBottom]);

  const sendPrompt = useCallback(
    async (text: string, attachments?: AgentImageAttachment[], selectedMessages?: AgentSelectedMessagesRef) => {
      const trimmed = text.trim();
      if (!trimmed || !session || activeRun) return;
      if (!selectedModel) {
        setSendError('请先在设置中添加供应商与模型');
        return;
      }

      setSendError(undefined);
      atBottomRef.current = true;
      setScrolledUp(false);

      const payload: RunAgentInput = {
        sessionId: session.id,
        prompt: trimmed,
        providerId: selectedModel.provider.id,
        modelId: selectedModel.modelId,
        peer: peer ?? session.peer,
        peerTitle: peerTitle ?? session.peerTitle,
        attachments,
        selectedMessages,
      };

      try {
        const result = await ctx.rpc.mutate<RunAgentOutput>('agent.run', payload);
        setActiveRun((prev) => prev ?? { runId: result.runId, assistantMessageId: result.assistantMessageId });
      } catch (error) {
        setSendError(error instanceof Error ? error.message : '发送失败');
      }
    },
    [ctx, session, activeRun, selectedModel, peer, peerTitle],
  );

  const regenerateLast = useCallback(async () => {
    if (!session || activeRun) return;
    if (!selectedModel) {
      setSendError('请先在设置中添加供应商与模型');
      return;
    }

    setSendError(undefined);
    atBottomRef.current = true;
    setScrolledUp(false);

    const payload: RegenerateAgentInput = {
      sessionId: session.id,
      providerId: selectedModel.provider.id,
      modelId: selectedModel.modelId,
      peer: peer ?? session.peer,
      peerTitle: peerTitle ?? session.peerTitle,
    };

    try {
      const result = await ctx.rpc.mutate<RunAgentOutput>('agent.regenerate', payload);
      setActiveRun((prev) => prev ?? { runId: result.runId, assistantMessageId: result.assistantMessageId });
    } catch (error) {
      setSendError(error instanceof Error ? error.message : '重新生成失败');
    }
  }, [ctx, session, activeRun, selectedModel, peer, peerTitle]);

  // Auto-resize textarea between 1 and 6 lines inside the two-tier prompt box.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    void draft;
    el.style.height = 'auto';
    el.style.height = `${Math.min(140, Math.max(22, el.scrollHeight))}px`;
  }, [draft]);

  const fillPrompt = useCallback(
    (text: string, attachments?: AgentImageAttachment[], selectedMessages?: AgentSelectedMessagesRef) => {
      setDraft(text);
      setAtDismissedStart(null);
      setSlashDismissed(false);
      if (attachments && attachments.length > 0) {
        setPendingAttachments(attachments);
      }
      if (selectedMessages && selectedMessages.messageIds.length > 0) {
        setPendingSelectedMessages(selectedMessages);
      }
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        const slotIndex = el.value.indexOf('「」');
        const caret = slotIndex >= 0 ? slotIndex + 1 : el.value.length;
        el.setSelectionRange(caret, caret);
        setCaretPos(caret);
      });
    },
    [],
  );

  // Consume external prompt triggers (from context menus) by populating the input box without auto-sending.
  useEffect(() => {
    if (!externalTrigger || loading) return;
    if (consumedTriggerRef.current === externalTrigger.triggerId) return;
    consumedTriggerRef.current = externalTrigger.triggerId;
    onExternalTriggerConsumed?.(externalTrigger.triggerId);
    fillPrompt(externalTrigger.prompt, externalTrigger.attachments, externalTrigger.selectedMessages);
  }, [externalTrigger, loading, fillPrompt, onExternalTriggerConsumed]);

  const handleStop = () => {
    if (!activeRun) return;
    void ctx.rpc.mutate('agent.cancel', { runId: activeRun.runId });
  };

  const handleRespondPermission = useCallback(
    async (input: RespondPermissionInput) => {
      try {
        await ctx.rpc.mutate('agent.permissionRespond', input);
      } catch (error) {
        toast.danger(error instanceof Error ? error.message : '操作失败');
        throw error;
      }
    },
    [ctx],
  );

  const isAcpModel = selectedModel?.provider.kind === 'acp';
  const isBusy = Boolean(activeRun) || manualCompacting || Boolean(session?.context?.compacting);

  const slashMatch = !slashDismissed && !isBusy ? SLASH_INPUT_RE.exec(draft) : null;
  const slashQuery = slashMatch ? slashMatch[1].toLowerCase() : null;
  const availableSlashCommands = isAcpModel ? SLASH_COMMANDS.filter((cmd) => cmd.name !== 'compact') : SLASH_COMMANDS;
  const slashMatches =
    slashQuery !== null
      ? availableSlashCommands.filter((cmd) => cmd.name.startsWith(slashQuery) || cmd.name.includes(slashQuery))
      : [];
  const activeSlashIndex = slashMatches.length > 0 ? Math.min(slashIndex, slashMatches.length - 1) : 0;

  const rawAtTrigger = slashMatches.length === 0 && !isBusy ? findAtTrigger(draft, caretPos) : null;
  const atTrigger = rawAtTrigger && rawAtTrigger.start !== atDismissedStart ? rawAtTrigger : null;
  const activePeerForAt = peer ?? session?.peer;
  const { loading: atLoading, filter: filterAtCandidates } = useAtCandidates(
    ctx,
    activePeerForAt,
    account.self,
    Boolean(atTrigger),
  );
  const atMatches = atTrigger ? filterAtCandidates(atTrigger.query) : [];
  const activeAtIndex = atMatches.length > 0 ? Math.min(atIndex, atMatches.length - 1) : 0;
  const showAtMenu = Boolean(atTrigger) && (atLoading || atMatches.length > 0);

  const insertAtCandidate = useCallback(
    (candidate: AtCandidate) => {
      if (!atTrigger) return;
      const inserted = formatAtInsertion(candidate);
      const nextDraft = `${draft.slice(0, atTrigger.start)}${inserted}${draft.slice(atTrigger.end)}`;
      const nextCaret = atTrigger.start + inserted.length;
      setDraft(nextDraft);
      setCaretPos(nextCaret);
      setAtIndex(0);
      setAtDismissedStart(null);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      });
    },
    [atTrigger, draft],
  );

  const executeSlashCommand = useCallback(
    async (command: SlashCommandName) => {
      if (!session || isBusy) return;
      setDraft('');
      setPendingAttachments([]);
      setPendingSelectedMessages(null);
      setSendError(undefined);
      setSlashDismissed(false);
      setSlashIndex(0);

      if (command === 'clear') {
        if (session.messages.length === 0) return;
        try {
          const cleared = await ctx.rpc.mutate<AgentSession>('sessions.clear', { id: session.id });
          onSessionChangeRef.current(() => cleared);
        } catch (error) {
          setSendError(error instanceof Error ? error.message : '清空失败');
        }
        return;
      }

      if (command === 'compact') {
        if (!selectedModel) {
          setSendError('请先在设置中添加供应商与模型');
          return;
        }
        setManualCompacting(true);
        const payload: CompactSessionInput = {
          sessionId: session.id,
          providerId: selectedModel.provider.id,
          modelId: selectedModel.modelId,
          peer: peer ?? session.peer,
          peerTitle: peerTitle ?? session.peerTitle,
        };
        try {
          const updated = await ctx.rpc.mutate<AgentSession>('agent.compact', payload);
          onSessionChangeRef.current(() => updated);
        } catch (error) {
          setSendError(error instanceof Error ? error.message : '压缩失败');
        } finally {
          setManualCompacting(false);
        }
      }
    },
    [ctx, session, isBusy, selectedModel, peer, peerTitle],
  );

  const addImageFiles = useCallback(async (files: readonly File[]) => {
    const imageFiles = files.filter((file) => file.type.startsWith('image/'));
    if (imageFiles.length === 0) return;

    const added: AgentImageAttachment[] = [];
    let skippedUnsupported = 0;
    let skippedOversize = 0;

    for (const file of imageFiles) {
      const mime = file.type.toLowerCase();
      if (!SUPPORTED_IMAGE_MIME_TYPES.has(mime)) {
        skippedUnsupported += 1;
        continue;
      }
      if (file.size <= 0 || file.size > MAX_RAW_IMAGE_INPUT_BYTES) {
        skippedOversize += 1;
        continue;
      }
      try {
        const prepared = await compressImageFileForUpload(file);
        if (prepared.blob.size <= 0 || prepared.blob.size > MAX_IMAGE_FILE_BYTES) {
          skippedOversize += 1;
          continue;
        }
        const dataUrl = await readBlobAsDataUrl(prepared.blob);
        added.push({
          kind: 'inline',
          dataUrl,
          mimeType: prepared.mimeType,
          label: file.name?.trim() || '图片',
        });
      } catch {
        skippedUnsupported += 1;
      }
    }

    if (added.length > 0) {
      setPendingAttachments((prev) => {
        const slots = Math.max(0, MAX_PENDING_IMAGES - prev.length);
        if (slots === 0) {
          toast(`最多添加 ${MAX_PENDING_IMAGES} 张图片`);
          return prev;
        }
        if (added.length > slots) {
          toast(`最多添加 ${MAX_PENDING_IMAGES} 张图片，已保留前 ${slots} 张`);
        }
        return [...prev, ...added.slice(0, slots)];
      });
      setSendError(undefined);
    }

    if (skippedOversize > 0) {
      setSendError('图片不能超过 4 MB');
    } else if (skippedUnsupported > 0 && added.length === 0) {
      setSendError('仅支持 PNG、JPEG、GIF 或 WebP 图片');
    }
  }, []);

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!selectedModel || loading || isBusy) return;
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const files: File[] = [];
    for (const item of Array.from(clipboard.items ?? [])) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length === 0 && clipboard.files.length > 0) {
      for (const file of Array.from(clipboard.files)) {
        if (file.type.startsWith('image/')) files.push(file);
      }
    }
    if (files.length === 0) return;

    const plainText = clipboard.getData('text/plain');
    if (!plainText) {
      event.preventDefault();
    }
    void addImageFiles(files);
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = '';
    if (files.length > 0) {
      void addImageFiles(files);
    }
  };

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!selectedModel || loading || !isImageFileTransfer(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current += 1;
    setDraggingImages(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!selectedModel || loading || !isImageFileTransfer(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!draggingImages) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDraggingImages(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    dragDepthRef.current = 0;
    if (!draggingImages && !isImageFileTransfer(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    setDraggingImages(false);
    if (!selectedModel || loading || isBusy) return;
    const files = Array.from(event.dataTransfer.files ?? []);
    if (files.length > 0) {
      void addImageFiles(files);
    }
  };

  const handleSubmit = () => {
    const trimmed = draft.trim();
    const hasAttachments = pendingAttachments.length > 0;
    const hasSelection = Boolean(pendingSelectedMessages && pendingSelectedMessages.messageIds.length > 0);
    if ((!trimmed && !hasAttachments && !hasSelection) || isBusy) return;
    if (slashMatches.length > 0) {
      void executeSlashCommand(slashMatches[activeSlashIndex].name);
      return;
    }
    const lower = trimmed.toLowerCase();
    if (lower === '/clear') {
      void executeSlashCommand('clear');
      return;
    }
    if (lower === '/compact') {
      void executeSlashCommand('compact');
      return;
    }
    const content =
      trimmed ||
      (hasAttachments ? (pendingAttachments.length > 1 ? '看看这些图片。' : '看看这张图。') : '总结这些消息。');
    const attachments = hasAttachments ? pendingAttachments : undefined;
    const selectedMessages = pendingSelectedMessages ?? undefined;
    setDraft('');
    setPendingAttachments([]);
    setPendingSelectedMessages(null);
    void sendPrompt(content, attachments, selectedMessages);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashMatches.length > 0 && !event.nativeEvent.isComposing) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSlashIndex((prev) => (prev + 1) % slashMatches.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSlashIndex((prev) => (prev - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        setDraft(slashMatches[activeSlashIndex].usage);
        setCaretPos(slashMatches[activeSlashIndex].usage.length);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setSlashDismissed(true);
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void executeSlashCommand(slashMatches[activeSlashIndex].name);
        return;
      }
    }

    if (showAtMenu && !event.nativeEvent.isComposing) {
      if (event.key === 'ArrowDown' && atMatches.length > 0) {
        event.preventDefault();
        setAtIndex((prev) => (prev + 1) % atMatches.length);
        return;
      }
      if (event.key === 'ArrowUp' && atMatches.length > 0) {
        event.preventDefault();
        setAtIndex((prev) => (prev - 1 + atMatches.length) % atMatches.length);
        return;
      }
      if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
        if (atMatches.length > 0) {
          event.preventDefault();
          insertAtCandidate(atMatches[activeAtIndex]);
          return;
        }
      }
      if (event.key === 'Escape' && atTrigger) {
        event.preventDefault();
        setAtDismissedStart(atTrigger.start);
        return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      handleSubmit();
    }
  };

  // Directional scroll tracking modeled after Cecilia's MessageList.tsx:
  // only unpin `atBottom` when scrollTop actually moved up, never from lagging scroll events after content growth.
  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const offset = el.scrollTop;
    const scrollingUp = offset < lastScrollTopRef.current - 1;
    lastScrollTopRef.current = offset;
    const distanceFromBottom = el.scrollHeight - (offset + el.clientHeight);
    if (distanceFromBottom <= BOTTOM_THRESHOLD_PX) {
      atBottomRef.current = true;
      setScrolledUp(false);
    } else {
      if (scrollingUp) {
        atBottomRef.current = false;
      }
      if (!atBottomRef.current && distanceFromBottom > JUMP_BUTTON_THRESHOLD_PX) {
        setScrolledUp(true);
      }
    }
  };

  const handleJumpToBottom = () => {
    atBottomRef.current = true;
    setScrolledUp(false);
    pinToBottomNow(true);
  };

  const messages = session?.messages ?? [];
  const lastAssistantId = (() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'assistant') return messages[i].id;
    }
    return null;
  })();

  const streamEnterClass =
    enterDirection < 0 ? 'cag-anim-chat-down' : enterDirection > 0 ? 'cag-anim-chat-up' : 'cag-anim-view-enter';

  return (
    <div
      className={compact ? 'cag-chat-pane cag-chat-pane-compact' : 'cag-chat-pane'}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="cag-chat-viewport">
        <div ref={scrollRef} className="cag-chat-scroll" onScroll={handleScroll}>
          {loading ? (
            <div className="cag-center-state">
              <Spinner />
            </div>
          ) : messages.length === 0 ? (
            <div key={sessionId ?? 'empty'} className={`cag-empty-state ${streamEnterClass}`}>
              <div className="cag-empty-icon">
                <Bot size={20} />
              </div>
              <div className="cag-empty-title">{!selectedModel ? '未配置模型' : peerTitle || 'Agent'}</div>
              {!selectedModel ? <p className="cag-empty-desc">请在设置中添加供应商与模型</p> : null}
              {selectedModel && starters.length > 0 ? (
                <div className="cag-starters">
                  {starters.map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      className="cag-starter-btn cag-press-scale"
                      onClick={() => fillPrompt(item.prompt)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : (
            <div key={sessionId ?? 'feed'} ref={contentRef} className={`cag-feed ${streamEnterClass}`}>
              {messages.map((msg) =>
                msg.role === 'user' ? (
                  <UserFeedRow
                    key={msg.id}
                    ctx={ctx}
                    sessionId={sessionId ?? ''}
                    message={msg}
                    authorName={selfName}
                    authorPeer={selfPeer}
                    entering={enteringIds.has(msg.id)}
                  />
                ) : (
                  <AssistantFeedRow
                    key={msg.id}
                    ctx={ctx}
                    message={msg}
                    streaming={activeRun?.assistantMessageId === msg.id}
                    compacting={activeRun?.assistantMessageId === msg.id && Boolean(session?.context?.compacting)}
                    entering={enteringIds.has(msg.id)}
                    canRegenerate={!activeRun && msg.id === lastAssistantId}
                    pendingPermissions={session?.pendingPermissions?.filter((p) => p.assistantMessageId === msg.id)}
                    onRegenerate={() => void regenerateLast()}
                    onRespondPermission={handleRespondPermission}
                  />
                ),
              )}
            </div>
          )}
        </div>

        <button
          type="button"
          className={scrolledUp ? 'cag-jump-bottom cag-jump-bottom-visible' : 'cag-jump-bottom'}
          aria-label="回到底部"
          tabIndex={scrolledUp ? 0 : -1}
          onClick={handleJumpToBottom}
        >
          <ArrowDown size={15} />
        </button>
      </div>

      <div className="cag-prompt-bar">
        {sendError ? <div className="cag-inline-error">{sendError}</div> : null}
        <div className="cag-prompt-wrap">
          {slashMatches.length > 0 ? (
            <div className="cag-slash-menu" role="listbox" aria-label="斜杠命令">
              {slashMatches.map((cmd, idx) => {
                const active = idx === activeSlashIndex;
                return (
                  <button
                    key={cmd.name}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={active ? 'cag-slash-item cag-slash-item-active' : 'cag-slash-item'}
                    onMouseEnter={() => setSlashIndex(idx)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => void executeSlashCommand(cmd.name)}
                  >
                    <span className="cag-slash-cmd">{cmd.usage}</span>
                    <span className="cag-slash-desc">{cmd.description}</span>
                  </button>
                );
              })}
            </div>
          ) : showAtMenu ? (
            <div className="cag-slash-menu cag-at-menu" role="listbox" aria-label="提及联系人或群聊">
              {atLoading && atMatches.length === 0 ? (
                <div className="cag-at-loading">
                  <Spinner size="sm" />
                  <span>加载中…</span>
                </div>
              ) : (
                atMatches.map((item, idx) => {
                  const active = idx === activeAtIndex;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={active ? 'cag-slash-item cag-slash-item-active' : 'cag-slash-item'}
                      onMouseEnter={() => setAtIndex(idx)}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => insertAtCandidate(item)}
                    >
                      <span className="cag-at-person">
                        <PeerAvatar peer={item.peer} name={item.name} size="xs" className="cag-at-avatar" />
                        <span className="cag-at-name">{item.name}</span>
                        {item.kind === 'group' ? (
                          <span className="cag-at-kind" aria-label="群聊">
                            <Users size={11} aria-hidden="true" />
                            <span>{item.secondary ?? '群聊'}</span>
                          </span>
                        ) : item.secondary ? (
                          <span className="cag-at-secondary">{item.secondary}</span>
                        ) : null}
                      </span>
                      <span className="cag-at-uin">{item.uin}</span>
                    </button>
                  );
                })
              )}
            </div>
          ) : null}
          <div className="cag-prompt-box">
            {pendingAttachments.length > 0 || pendingSelectedMessages ? (
              <div className="cag-pending-attachments">
                {pendingSelectedMessages ? (
                  <span className="cag-attachment-tag">
                    <MessagesSquare size={12} />
                    <span>已选 {pendingSelectedMessages.messageIds.length} 条消息</span>
                    <button
                      type="button"
                      className="cag-attachment-remove"
                      aria-label="移除选中消息"
                      onClick={() => setPendingSelectedMessages(null)}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ) : null}
                {pendingAttachments.map((att, idx) => {
                  const attKey = attachmentIdentityKey(att, idx);
                  const previewSrc = att.kind === 'inline' ? att.dataUrl : att.kind === 'url' ? att.url : undefined;
                  return (
                    <span key={attKey} className="cag-attachment-tag">
                      {previewSrc ? (
                        <button
                          type="button"
                          className="cag-attachment-thumb-btn"
                          aria-label={`预览 ${att.label || '图片'}`}
                          onClick={() => ctx.media.openImage({ url: previewSrc, summary: att.label })}
                        >
                          <img src={previewSrc} alt={att.label || '图片'} className="cag-attachment-thumb" />
                        </button>
                      ) : (
                        <ImageIcon size={12} />
                      )}
                      <span className="cag-attachment-label">{att.label || '图片'}</span>
                      <button
                        type="button"
                        className="cag-attachment-remove"
                        aria-label="移除图片"
                        onClick={() => setPendingAttachments((prev) => prev.filter((_, itemIdx) => itemIdx !== idx))}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  );
                })}
                {onMoveToNewSession && messages.length > 0 && !isBusy ? (
                  <button
                    type="button"
                    className="cag-attachment-new-session"
                    onClick={() =>
                      onMoveToNewSession({
                        prompt: draft,
                        attachments: [...pendingAttachments],
                        selectedMessages: pendingSelectedMessages,
                      })
                    }
                  >
                    新对话提问
                  </button>
                ) : null}
              </div>
            ) : null}
            <textarea
              ref={textareaRef}
              className="cag-prompt-input"
              rows={1}
              value={draft}
              placeholder={selectedModel ? '输入消息、@ 提及或 / 命令' : '未配置模型'}
              disabled={!selectedModel || loading}
              onChange={(event) => {
                setDraft(event.target.value);
                setCaretPos(event.target.selectionStart ?? event.target.value.length);
                setSlashDismissed(false);
                setSlashIndex(0);
                setAtIndex(0);
                if (atDismissedStart !== null && (event.target.selectionStart ?? 0) <= atDismissedStart) {
                  setAtDismissedStart(null);
                }
              }}
              onClick={(event) => setCaretPos(event.currentTarget.selectionStart ?? draft.length)}
              onKeyUp={(event) => setCaretPos(event.currentTarget.selectionStart ?? draft.length)}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
            />
            <div className="cag-prompt-footer">
              <div className="cag-prompt-footer-left">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/gif,image/webp"
                  multiple
                  hidden
                  onChange={handleFileInputChange}
                />
                <button
                  type="button"
                  className="cag-prompt-icon-btn"
                  aria-label="添加图片"
                  title="添加图片"
                  disabled={!selectedModel || loading || isBusy}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <ImagePlus size={15} />
                </button>
              </div>
              <div className="cag-prompt-footer-right">
                {!isAcpModel || session?.context?.source === 'acp' ? (
                  <ContextMeter
                    context={session?.context}
                    compact={compact}
                    dense={Boolean(compact && composerActions)}
                  />
                ) : null}
                {composerActions}
                {activeRun ? (
                  <Button
                    variant="danger-soft"
                    size="sm"
                    isIconOnly
                    className="cag-prompt-btn"
                    onPress={handleStop}
                    aria-label="停止生成"
                  >
                    <Square size={12} />
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    size="sm"
                    isIconOnly
                    className="cag-prompt-btn"
                    isDisabled={
                      !selectedModel ||
                      (!draft.trim() && pendingAttachments.length === 0 && !pendingSelectedMessages) ||
                      loading ||
                      isBusy
                    }
                    onPress={handleSubmit}
                    aria-label="发送"
                  >
                    <ArrowUp size={15} />
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {draggingImages ? (
        <div className="cag-drop-overlay" aria-hidden="true">
          <div className="cag-drop-overlay-inner">
            <ImagePlus size={20} />
            <span>松开添加图片</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
