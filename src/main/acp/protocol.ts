import type { AcpProbeSummary, AgentPermissionOption, AgentUsage } from '../../types.ts';
import { CECILIA_MCP_SERVER_NAME, CECILIA_MCP_TOOL_NAMES } from './mcp-server.ts';

export interface AcpClientCapabilities {
  fs?: {
    readTextFile?: boolean;
    writeTextFile?: boolean;
  };
  terminal?: boolean;
}

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: {
    image?: boolean;
    audio?: boolean;
    embeddedContext?: boolean;
  };
  mcpCapabilities?: {
    http?: boolean;
    sse?: boolean;
  };
  sessionCapabilities?: {
    load?: Record<string, unknown>;
    resume?: Record<string, unknown>;
    close?: Record<string, unknown>;
    list?: Record<string, unknown>;
    fork?: Record<string, unknown>;
    additionalDirectories?: Record<string, unknown>;
  };
  _meta?: {
    antigravity?: {
      tier?: boolean;
      systemPrompt?: { append?: boolean };
      autoReview?: boolean;
      turnUsage?: boolean;
    };
    [key: string]: unknown;
  };
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities?: AcpAgentCapabilities;
  agentInfo?: {
    name?: string;
    version?: string;
  };
  authMethods?: Array<{
    id: string;
    name?: string;
    description?: string;
  }>;
}

export type AcpMcpServer =
  | {
      type: 'http';
      name: string;
      url: string;
      headers?: Array<{ name: string; value: string }>;
    }
  | {
      name: string;
      command: string;
      args: string[];
      env?: Array<{ name: string; value: string }>;
    };

export interface AcpConfigOptionChoice {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: AcpConfigOptionChoice[];
}

export interface AcpSessionInfoResult {
  sessionId: string;
  models?: {
    currentModelId?: string;
    availableModels?: Array<{ modelId: string; name?: string; description?: string }>;
  };
  modes?: {
    currentModeId?: string;
    availableModes?: Array<{ id: string; name?: string; description?: string }>;
  };
  configOptions?: AcpConfigOption[];
  _meta?: Record<string, unknown>;
}

export type AcpContentBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export interface AcpPromptResult {
  stopReason?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
    totalTokens?: number;
  };
  _meta?: Record<string, unknown>;
}

export interface AcpListedSessionInfo {
  sessionId: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
  _meta?: Record<string, unknown>;
}

export interface AcpSessionListResult {
  sessions?: AcpListedSessionInfo[];
  nextCursor?: string;
}

export interface AcpUsageCost {
  amount?: number;
  currency?: string;
}

export interface AcpContextUsageUpdate {
  used: number;
  size: number;
  cost?: {
    amount: number;
    currency: string;
  };
}

export interface AcpSessionUpdateParams {
  sessionId: string;
  update: {
    sessionUpdate: string;
    content?: unknown;
    toolCallId?: string;
    title?: string;
    updatedAt?: string;
    kind?: string;
    status?: string;
    rawInput?: unknown;
    rawOutput?: unknown;
    locations?: unknown;
    configOptions?: AcpConfigOption[];
    currentModeId?: string;
    used?: number;
    size?: number;
    cost?: AcpUsageCost | null;
    _meta?: Record<string, unknown>;
  };
}

export interface AcpRequestPermissionParams {
  sessionId: string;
  toolCall?: {
    toolCallId?: string;
    title?: string;
    kind?: string;
    status?: string;
    rawInput?: unknown;
    _meta?: Record<string, unknown>;
  };
  options?: Array<{
    optionId: string;
    name?: string;
    kind?: string;
  }>;
}

export interface AcpRequestPermissionResult {
  outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };
}

export function extractTextFromAcpContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!content || typeof content !== 'object') return '';
  if (Array.isArray(content)) {
    return content.map(extractTextFromAcpContent).join('');
  }
  const rec = content as Record<string, unknown>;
  if (rec.type === 'text' && typeof rec.text === 'string') {
    return rec.text;
  }
  if (typeof rec.text === 'string') {
    return rec.text;
  }
  if (rec.content !== undefined) {
    return extractTextFromAcpContent(rec.content);
  }
  return '';
}

const MCP_SCHEMA_PATH_RE = /[/\\]mcp[/\\]cecilia(?:_[a-z0-9]+)?[/\\]([a-z0-9_]+)\.json$/i;

function isCeciliaMcpServerName(serverName: string | undefined): boolean {
  if (!serverName) return false;
  const lower = serverName.trim().toLowerCase();
  return lower === CECILIA_MCP_SERVER_NAME || lower.startsWith(`${CECILIA_MCP_SERVER_NAME}_`);
}

function extractMcpToolFromRecord(record: unknown): { serverName?: string; toolName?: string; args?: unknown } | null {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const rec = record as Record<string, unknown>;
  const serverName =
    typeof rec.ServerName === 'string'
      ? rec.ServerName
      : typeof rec.serverName === 'string'
        ? rec.serverName
        : undefined;
  const toolName =
    typeof rec.ToolName === 'string' ? rec.ToolName : typeof rec.toolName === 'string' ? rec.toolName : undefined;
  if (!serverName && !toolName) return null;
  const args = 'Arguments' in rec ? rec.Arguments : 'arguments' in rec ? rec.arguments : undefined;
  return { serverName, toolName, args };
}

/**
 * Extracts normalized Cecilia tool name (and unwrapped MCP arguments when invoked via `call_mcp_tool`)
 * from an ACP tool call's `title`, `rawInput`, or `_meta`.
 */
export function resolveCeciliaToolCall(params: {
  title?: string;
  rawInput?: unknown;
  meta?: Record<string, unknown>;
}): { toolName: string; args?: unknown } | null {
  // 1. Authoritative structured MCP call payload (e.g. Antigravity `call_mcp_tool`: `{ ServerName, ToolName, Arguments }`).
  const fromInput = extractMcpToolFromRecord(params.rawInput);
  if (
    isCeciliaMcpServerName(fromInput?.serverName) &&
    fromInput?.toolName &&
    CECILIA_MCP_TOOL_NAMES.has(fromInput.toolName)
  ) {
    return {
      toolName: fromInput.toolName,
      ...(fromInput.args !== undefined ? { args: fromInput.args } : {}),
    };
  }

  // Do not confuse reading a lazy MCP schema file (`.../mcp/cecilia[_hash]/list_conversations.json`) with calling the tool.
  if (params.rawInput && typeof params.rawInput === 'object' && !Array.isArray(params.rawInput)) {
    const pathVal =
      (params.rawInput as Record<string, unknown>).Path ?? (params.rawInput as Record<string, unknown>).path;
    if (typeof pathVal === 'string' && MCP_SCHEMA_PATH_RE.test(pathVal)) {
      return null;
    }
  }

  // 2. Structured `_meta` fields from ACP harnesses.
  if (params.meta) {
    for (const value of Object.values(params.meta)) {
      const fromMeta = extractMcpToolFromRecord(value);
      if (
        isCeciliaMcpServerName(fromMeta?.serverName) &&
        fromMeta?.toolName &&
        CECILIA_MCP_TOOL_NAMES.has(fromMeta.toolName)
      ) {
        return { toolName: fromMeta.toolName };
      }
      if (typeof value === 'string') {
        const name = extractCeciliaToolName(value);
        if (name) return { toolName: name };
      }
    }
  }

  // 3. Title-based fallback (`mcp__cecilia__<tool>`, `cecilia:<tool>`, `cecilia/<tool>`, `MCP Tool <tool>`).
  const fromTitle = extractCeciliaToolName(params.title);
  if (fromTitle) {
    return { toolName: fromTitle };
  }

  return null;
}

export function extractCeciliaToolName(rawNameOrTitle: string | undefined): string | null {
  if (!rawNameOrTitle) return null;
  const trimmed = rawNameOrTitle.trim();
  if (!trimmed || trimmed.endsWith('.json')) return null;
  if (CECILIA_MCP_TOOL_NAMES.has(trimmed)) return trimmed;

  const prefixPatterns = [
    new RegExp(`^mcp__${CECILIA_MCP_SERVER_NAME}(?:_[a-z0-9]+)?__([a-z0-9_]+)$`, 'i'),
    new RegExp(`^${CECILIA_MCP_SERVER_NAME}(?:_[a-z0-9]+)?[/:.]([a-z0-9_]+)$`, 'i'),
    /^MCP Tool ([a-z0-9_]+)$/i,
    new RegExp(`\\b(?:mcp__)?${CECILIA_MCP_SERVER_NAME}(?:_[a-z0-9]+)?(?:__|[/:.])([a-z0-9_]+)(?!\\.json)\\b`, 'i'),
  ];
  for (const re of prefixPatterns) {
    const match = re.exec(trimmed);
    if (match?.[1] && CECILIA_MCP_TOOL_NAMES.has(match[1])) {
      return match[1];
    }
  }
  return null;
}

export function isCeciliaReadOnlyToolCall(params: {
  title?: string;
  rawInput?: unknown;
  meta?: Record<string, unknown>;
}): boolean {
  if (resolveCeciliaToolCall(params)) return true;

  // Also allow reading Cecilia's own lazy MCP schema JSON files generated by `agy`.
  if (params.rawInput && typeof params.rawInput === 'object' && !Array.isArray(params.rawInput)) {
    const pathVal =
      (params.rawInput as Record<string, unknown>).Path ?? (params.rawInput as Record<string, unknown>).path;
    if (typeof pathVal === 'string') {
      const schemaMatch = MCP_SCHEMA_PATH_RE.exec(pathVal);
      if (schemaMatch?.[1] && CECILIA_MCP_TOOL_NAMES.has(schemaMatch[1])) {
        return true;
      }
    }
  }
  return false;
}

export function normalizePermissionOptions(rawOptions: AcpRequestPermissionParams['options']): AgentPermissionOption[] {
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) return [];
  const result: AgentPermissionOption[] = [];
  for (const opt of rawOptions) {
    if (!opt || typeof opt.optionId !== 'string' || !opt.optionId) continue;
    const kind =
      opt.kind === 'allow_once' ||
      opt.kind === 'allow_always' ||
      opt.kind === 'reject_once' ||
      opt.kind === 'reject_always'
        ? opt.kind
        : 'reject_once';
    const fallbackName =
      kind === 'allow_once'
        ? '允许一次'
        : kind === 'allow_always'
          ? '始终允许'
          : kind === 'reject_always'
            ? '始终拒绝'
            : '拒绝';
    result.push({
      optionId: opt.optionId,
      name: opt.name?.trim() || fallbackName,
      kind,
    });
  }
  return result;
}

export function pickPermissionOption(
  options: readonly AgentPermissionOption[],
  preferredKinds: readonly AgentPermissionOption['kind'][],
): string | undefined {
  for (const kind of preferredKinds) {
    const found = options.find((opt) => opt.kind === kind);
    if (found) return found.optionId;
  }
  return undefined;
}

export function extractModelsAndProbe(
  init: AcpInitializeResult,
  session: AcpSessionInfoResult,
): { models: string[]; acpProbe: AcpProbeSummary } {
  const configOptions = session.configOptions ?? [];
  const modelOpt = configOptions.find((opt) => opt.category === 'model' || opt.id === 'model');
  const thoughtOpt = configOptions.find((opt) => opt.category === 'thought_level' || opt.id === 'thought_level');
  const modeOpt = configOptions.find((opt) => opt.category === 'mode' || opt.id === 'mode');

  const models: string[] = [];
  if (modelOpt?.options && modelOpt.options.length > 0) {
    for (const choice of modelOpt.options) {
      if (choice.value?.trim()) models.push(choice.value.trim());
    }
  } else if (session.models?.availableModels && session.models.availableModels.length > 0) {
    for (const item of session.models.availableModels) {
      if (item.modelId?.trim()) models.push(item.modelId.trim());
    }
  }

  const thoughtLevels = thoughtOpt?.options
    ?.filter((opt) => Boolean(opt.value?.trim()))
    .map((opt) => ({ value: opt.value.trim(), name: opt.name?.trim() || opt.value.trim() }));

  const modes =
    modeOpt?.options && modeOpt.options.length > 0
      ? modeOpt.options
          .filter((opt) => Boolean(opt.value?.trim()))
          .map((opt) => ({
            value: opt.value.trim(),
            name: opt.name?.trim() || opt.value.trim(),
            ...(opt.description ? { description: opt.description } : {}),
          }))
      : session.modes?.availableModes
          ?.filter((m) => Boolean(m.id?.trim()))
          .map((m) => ({
            value: m.id.trim(),
            name: m.name?.trim() || m.id.trim(),
            ...(m.description ? { description: m.description } : {}),
          }));

  const caps = init.agentCapabilities;
  const acpProbe: AcpProbeSummary = {
    agentName: init.agentInfo?.name,
    agentVersion: init.agentInfo?.version,
    supportsHttpMcp: Boolean(caps?.mcpCapabilities?.http),
    supportsImagePrompt: Boolean(caps?.promptCapabilities?.image),
    ...(thoughtLevels && thoughtLevels.length > 0 ? { thoughtLevels } : {}),
    ...(modes && modes.length > 0 ? { modes } : {}),
    ...(thoughtOpt?.currentValue ? { defaultThoughtLevel: thoughtOpt.currentValue } : {}),
    ...(modeOpt?.currentValue || session.modes?.currentModeId
      ? { defaultMode: modeOpt?.currentValue || session.modes?.currentModeId }
      : {}),
  };

  return {
    models: Array.from(new Set(models)),
    acpProbe,
  };
}

function readFiniteNumber(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return val;
    }
  }
  return undefined;
}

const PLACEHOLDER_TITLE_RE = /^(?:session\s+[0-9a-f-]{6,}|new\s+(?:chat|session|conversation)|untitled|新对话)$/i;
const MAX_AUTO_TITLE_CHARS = 28;

/**
 * Cleans an auto-generated session title (from an LLM summary or ACP `session_info_update` / `session/list`)
 * and rejects empty or generic placeholder names such as `Session 7db354db`.
 */
export function sanitizeAutoSessionTitle(raw: string | undefined): string | null {
  if (!raw) return null;
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? '';
  const cleaned = firstLine
    .replace(/^#+\s*/, '')
    .replace(/^(?:标题|title)\s*[:：]\s*/i, '')
    .replace(/^[*_`"“”'‘’「」『』《》【】[\]]+/, '')
    .replace(/[*_`"“”'‘’「」『』《》【】[\]]+$/, '')
    .replace(/[。．.!！?？:：;；]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned || PLACEHOLDER_TITLE_RE.test(cleaned)) {
    return null;
  }
  return cleaned.length > MAX_AUTO_TITLE_CHARS ? `${cleaned.slice(0, MAX_AUTO_TITLE_CHARS)}…` : cleaned;
}

export function extractUsageFromPromptResult(result: AcpPromptResult | undefined): AgentUsage | undefined {
  if (!result || typeof result !== 'object') return undefined;

  const candidates: Array<Record<string, unknown>> = [];
  if (result.usage && typeof result.usage === 'object') {
    candidates.push(result.usage as unknown as Record<string, unknown>);
  }
  const metaAg = result._meta?.antigravity;
  if (metaAg && typeof metaAg === 'object') {
    const turnUsage = (metaAg as Record<string, unknown>).turnUsage;
    if (turnUsage && typeof turnUsage === 'object') {
      candidates.push(turnUsage as Record<string, unknown>);
    }
  }
  if (result._meta?.usage && typeof result._meta.usage === 'object') {
    candidates.push(result._meta.usage as Record<string, unknown>);
  }

  for (const raw of candidates) {
    const inputTokens = readFiniteNumber(raw, 'inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens');
    const outputTokens = readFiniteNumber(
      raw,
      'outputTokens',
      'output_tokens',
      'completionTokens',
      'completion_tokens',
    );
    const cacheReadTokens = readFiniteNumber(
      raw,
      'cachedReadTokens',
      'cacheReadTokens',
      'cache_read_tokens',
      'cachedInputTokens',
    );
    const cacheWriteTokens = readFiniteNumber(raw, 'cachedWriteTokens', 'cacheWriteTokens', 'cache_write_tokens');
    const totalTokens = readFiniteNumber(raw, 'totalTokens', 'total_tokens');

    if (
      inputTokens !== undefined ||
      outputTokens !== undefined ||
      cacheReadTokens !== undefined ||
      totalTokens !== undefined
    ) {
      return {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cacheReadTokens !== undefined && cacheReadTokens > 0 ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens !== undefined && cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
      };
    }
  }

  return undefined;
}

/** Extracts context window utilization and optional cumulative cost from an ACP `usage_update` notification. */
export function extractContextUsageUpdate(
  update: AcpSessionUpdateParams['update'] | undefined,
): AcpContextUsageUpdate | undefined {
  if (!update || typeof update !== 'object' || update.sessionUpdate !== 'usage_update') {
    return undefined;
  }
  const raw = update as Record<string, unknown>;
  const used = readFiniteNumber(raw, 'used');
  const size = readFiniteNumber(raw, 'size');
  if (used === undefined || size === undefined || used < 0 || size <= 0) {
    return undefined;
  }

  let cost: AcpContextUsageUpdate['cost'];
  if (update.cost && typeof update.cost === 'object') {
    const amount = readFiniteNumber(update.cost as Record<string, unknown>, 'amount');
    const currency = typeof update.cost.currency === 'string' ? update.cost.currency.trim().toUpperCase() : '';
    if (amount !== undefined && amount >= 0 && currency) {
      cost = { amount, currency };
    }
  }

  return {
    used: Math.round(used),
    size: Math.round(size),
    ...(cost ? { cost } : {}),
  };
}
