import type { MainExtensionContext } from '@acidify/cecilia-plugin-sdk/main';
import {
  type ChatMessage,
  type ForwardedMessage,
  friendCategoryLabel,
  friendName,
  type GroupCategoriesState,
  groupName,
  isRobotUin,
  type LocalMessageScanCursor,
  type LocalMessageSummary,
  type MessageReaction,
  type MessageSearchHit,
  maxLocalMessageScanLimit,
  memberName,
  type Peer,
  type ReadableMediaTarget,
  type Scene,
  type SearchDateWindow,
  type Segment,
  samePeer,
  searchMessageTypes,
  sortFriendCategories,
  sortGroupCategories,
} from '@acidify/cecilia-plugin-sdk/model';
import { tool } from 'ai';
import { z } from 'zod';

import {
  type BatchApprovalRequester,
  CONTACT_WRITE_TOOL_NAME,
  createContactWriteTools,
  summarizeContactWriteResult,
} from './contact-write.ts';
import {
  buildConversationStatsReport,
  buildCrossConversationActivityReport,
  buildLocalScanConversationStatsReport,
  collectSharedResourcesFromMessages,
  type SharedResourceItem,
} from './stats.ts';
import { fetchWebPage } from './web-page.ts';

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_CHAT_FILE_MAX_CHARS = 16_000;
const MAX_CHAT_FILE_MAX_CHARS = 32_000;
const MAX_MESSAGES_PER_FETCH = 120;
const MAX_RANGE_MESSAGES_PER_FETCH = 150;
const MAX_STATS_SAMPLE_MESSAGES = 5_000;
const MAX_ACTIVITY_SCAN_MESSAGES = 10_000;
const MAX_CALENDAR_DAYS = 180;
const MAX_FORWARD_MESSAGES_PER_FETCH = 100;
const DEEPSEEK_WEB_SEARCH_URL = 'https://api.deepseek.com/v1/tools/search';
const MAX_WEB_SEARCH_QUERY_CHARS = 128;
const WEB_FETCH_TIMEOUT_MS = 20_000;
const WEB_FETCH_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const WEB_FETCH_MAX_REDIRECTS = 5;
const DEFAULT_WEB_FETCH_MAX_CHARS = 16_000;
const MAX_WEB_FETCH_MAX_CHARS = 32_000;

const sceneSchema = z.enum(['friend', 'group', 'dataline']);

type MediaResourceKind = 'img' | 'mface';
type ChatResourceKind = MediaResourceKind | 'fwd' | 'file';

interface ChatFileRef {
  peer: Peer;
  outgoing: boolean;
  segment: Extract<Segment, { type: 'file' }>;
}

const FULL_MEDIA_REF_RE = /^(friend|group|dataline)-(\d+)-(img|mface)-(\d+)-(\d+)$/;
const SHORT_MEDIA_REF_RE = /^(img|mface)-(\d+)-(\d+)$/;
const FULL_FORWARD_REF_RE = /^(friend|group|dataline)-(\d+)-fwd-(\d+)-(\d+)$/;
const SHORT_FORWARD_REF_RE = /^fwd-(\d+)-(\d+)$/;
const FULL_FILE_REF_RE = /^(friend|group|dataline)-(\d+)-file-(\d+)-(\d+)$/;
const SHORT_FILE_REF_RE = /^file-(\d+)-(\d+)$/;

const KNOWN_TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'mdx',
  'json',
  'jsonc',
  'jsonl',
  'ndjson',
  'yaml',
  'yml',
  'toml',
  'ini',
  'conf',
  'cfg',
  'env',
  'properties',
  'csv',
  'tsv',
  'xml',
  'html',
  'htm',
  'css',
  'scss',
  'sass',
  'less',
  'svg',
  'js',
  'mjs',
  'cjs',
  'jsx',
  'ts',
  'mts',
  'cts',
  'tsx',
  'vue',
  'svelte',
  'py',
  'pyi',
  'rb',
  'php',
  'go',
  'rs',
  'java',
  'kt',
  'kts',
  'scala',
  'c',
  'h',
  'cpp',
  'cc',
  'cxx',
  'hpp',
  'hh',
  'cs',
  'swift',
  'dart',
  'lua',
  'r',
  'pl',
  'pm',
  'sh',
  'bash',
  'zsh',
  'fish',
  'ps1',
  'bat',
  'cmd',
  'sql',
  'graphql',
  'gql',
  'proto',
  'dockerfile',
  'gitignore',
  'gitattributes',
  'editorconfig',
  'log',
  'diff',
  'patch',
  'tex',
  'bib',
  'rst',
  'adoc',
  'srt',
  'vtt',
  'ass',
  'gradle',
  'cmake',
  'mk',
  'makefile',
  'lock',
]);

const KNOWN_TEXT_BASENAMES = new Set([
  'readme',
  'license',
  'changelog',
  'makefile',
  'dockerfile',
  'procfile',
  'gemfile',
  'rakefile',
  'justfile',
  'cmakelists.txt',
]);

const KNOWN_BINARY_EXTENSIONS = new Set([
  'exe',
  'dll',
  'so',
  'dylib',
  'bin',
  'wasm',
  'o',
  'a',
  'class',
  'jar',
  'apk',
  'ipa',
  'dmg',
  'pkg',
  'msi',
  'deb',
  'rpm',
  'iso',
  'img',
  'zip',
  'rar',
  '7z',
  'tar',
  'gz',
  'tgz',
  'bz2',
  'xz',
  'zst',
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'odt',
  'ods',
  'odp',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'ico',
  'tiff',
  'avif',
  'heic',
  'psd',
  'mp3',
  'wav',
  'flac',
  'aac',
  'ogg',
  'm4a',
  'opus',
  'mp4',
  'mov',
  'avi',
  'mkv',
  'webm',
  'flv',
  'wmv',
  'ttf',
  'otf',
  'woff',
  'woff2',
  'sqlite',
  'db',
]);

const LOCAL_DATE_ONLY_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/;
const LOCAL_DATETIME_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/;

function formatLocalDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseLocalDateOnly(value: string): Date {
  const match = LOCAL_DATE_ONLY_RE.exec(value.trim());
  if (!match) {
    throw new Error(`日期格式无效：${value}，请使用 YYYY-MM-DD 格式。`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    throw new Error(`无效日期：${value}`);
  }
  return date;
}

function buildLocalDateWindows(startDateInput?: string, endDateInput?: string): SearchDateWindow[] {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  const endDate = endDateInput ? parseLocalDateOnly(endDateInput) : today;
  const startDate = startDateInput
    ? parseLocalDateOnly(startDateInput)
    : new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate() - 29, 0, 0, 0, 0);

  if (endDate.getTime() < startDate.getTime()) {
    throw new Error('结束日期不能早于起始日期。');
  }

  const windows: SearchDateWindow[] = [];
  const cursor = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate(), 0, 0, 0, 0);
  while (cursor.getTime() <= endDate.getTime() && windows.length < MAX_CALENDAR_DAYS) {
    const startTime = Math.floor(cursor.getTime() / 1000);
    const next = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1, 0, 0, 0, 0);
    const endTime = Math.floor(next.getTime() / 1000);
    windows.push({ date: formatLocalDateKey(cursor), startTime, endTime });
    cursor.setTime(next.getTime());
  }
  return windows;
}

function parseFlexibleTimeSeconds(value: string | number, bound: 'start' | 'end'): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`无效的时间戳：${String(value)}`);
    }
    const sec = value > 1e11 ? Math.floor(value / 1000) : Math.floor(value);
    return bound === 'end' ? sec + 1 : sec;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error('时间参数不能为空。');
  }
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    const sec = num > 1e11 ? Math.floor(num / 1000) : Math.floor(num);
    return bound === 'end' ? sec + 1 : sec;
  }

  const dateOnly = LOCAL_DATE_ONLY_RE.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const d = new Date(year, month - 1, day, 0, 0, 0, 0);
    if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
      throw new Error(`无效的日期：${trimmed}`);
    }
    if (bound === 'end') {
      d.setDate(d.getDate() + 1);
    }
    return Math.floor(d.getTime() / 1000);
  }

  const localDt = LOCAL_DATETIME_RE.exec(trimmed);
  if (localDt) {
    const year = Number(localDt[1]);
    const month = Number(localDt[2]);
    const day = Number(localDt[3]);
    const hour = Number(localDt[4]);
    const minute = Number(localDt[5]);
    const hasSecond = localDt[6] !== undefined;
    const second = hasSecond ? Number(localDt[6]) : 0;
    const d = new Date(year, month - 1, day, hour, minute, second, 0);
    if (
      d.getFullYear() !== year ||
      d.getMonth() !== month - 1 ||
      d.getDate() !== day ||
      d.getHours() !== hour ||
      d.getMinutes() !== minute
    ) {
      throw new Error(`无效的日期时间：${trimmed}`);
    }
    const sec = Math.floor(d.getTime() / 1000);
    if (bound === 'end') {
      return hasSecond ? sec + 1 : sec + 60;
    }
    return sec;
  }

  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) {
    throw new Error(`无法解析时间「${trimmed}」，请使用 YYYY-MM-DD、YYYY-MM-DD HH:mm 或 Unix 时间戳。`);
  }
  const sec = Math.floor(parsedMs / 1000);
  return bound === 'end' ? sec + 1 : sec;
}

function searchHitToChatMessage(hit: MessageSearchHit): ChatMessage {
  return {
    id: hit.id,
    peer: hit.peer,
    seq: hit.seq,
    anchorSeq: hit.seq,
    time: hit.time,
    sender: hit.sender,
    segments: hit.segments,
    outgoing: hit.outgoing,
    status: 'sent',
    reactions: [],
    recalledBy: null,
  };
}

function splitTimestamp(unixSeconds: number): { date: string; clock: string } {
  if (!unixSeconds || unixSeconds <= 0) return { date: '未知日期', clock: '' };
  const date = new Date(unixSeconds * 1000);
  if (Number.isNaN(date.getTime())) return { date: '未知日期', clock: '' };
  const y = date.getFullYear();
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const h = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  return { date: `${y}-${mo}-${d}`, clock: `${h}:${mi}` };
}

function formatTimestamp(unixSeconds: number): string {
  const { date, clock } = splitTimestamp(unixSeconds);
  return clock ? `${date} ${clock}` : '未知时间';
}

function sanitizeInlineName(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || fallback;
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readNonEmptyString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeHttpUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const candidate = trimmed.startsWith('//')
    ? `https:${trimmed}`
    : /^https?:\/\//i.test(trimmed)
      ? trimmed
      : /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[:/?#].*)?$/i.test(trimmed)
        ? `https://${trimmed}`
        : undefined;
  if (!candidate) return undefined;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href;
  } catch {
    // Ignore malformed URLs.
  }
  return undefined;
}

function decodeBase64Utf8(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const decoded = Buffer.from(raw, 'base64').toString('utf8').trim();
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function formatLightAppForModel(appName: string, payload: string): string {
  let root: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(payload);
    if (isJsonRecord(parsed)) root = parsed;
  } catch {
    // Ignore malformed JSON payloads.
  }

  if (!root) {
    return `[卡片 ${appName || '小程序'}]`;
  }

  const resolvedApp = readNonEmptyString(root, 'app') ?? appName;
  const prompt = readNonEmptyString(root, 'prompt');
  const meta = isJsonRecord(root.meta) ? root.meta : null;

  // Group announcement card (`com.tencent.mannounce`)
  if (resolvedApp === 'com.tencent.mannounce' && meta && isJsonRecord(meta.mannounce)) {
    const ann = meta.mannounce;
    const title = decodeBase64Utf8(readNonEmptyString(ann, 'title')) ?? '群公告';
    const content = decodeBase64Utf8(readNonEmptyString(ann, 'text')) ?? prompt ?? '';
    const compact = content.replace(/\s+/g, ' ').slice(0, 300);
    return compact ? `[群公告 ${title}: ${compact}]` : `[群公告 ${title}]`;
  }

  let source: string | undefined;
  let title: string | undefined;
  let desc: string | undefined;
  let url: string | undefined;

  if (meta) {
    if (isJsonRecord(meta.detail_1)) {
      const d = meta.detail_1;
      source = readNonEmptyString(d, 'title');
      title = readNonEmptyString(d, 'desc') ?? source;
      url = normalizeHttpUrl(readNonEmptyString(d, 'qqdocurl')) ?? normalizeHttpUrl(readNonEmptyString(d, 'url'));
    } else if (isJsonRecord(meta.news)) {
      const n = meta.news;
      source = readNonEmptyString(n, 'tag');
      title = readNonEmptyString(n, 'title') ?? readNonEmptyString(n, 'desc');
      desc = readNonEmptyString(n, 'desc');
      url = normalizeHttpUrl(readNonEmptyString(n, 'pcJumpUrl')) ?? normalizeHttpUrl(readNonEmptyString(n, 'jumpUrl'));
    } else if (isJsonRecord(meta.miniapp)) {
      const m = meta.miniapp;
      source = readNonEmptyString(m, 'source');
      title = readNonEmptyString(m, 'title');
      url = normalizeHttpUrl(readNonEmptyString(m, 'jumpUrl'));
    } else if (isJsonRecord(meta.music)) {
      const m = meta.music;
      source = readNonEmptyString(m, 'tag') ?? '音乐';
      title = readNonEmptyString(m, 'title');
      desc = readNonEmptyString(m, 'desc');
      url = normalizeHttpUrl(readNonEmptyString(m, 'jumpUrl'));
    } else if (isJsonRecord(meta.feed)) {
      const f = meta.feed;
      source = readNonEmptyString(f, 'tagName') ?? '动态';
      title = readNonEmptyString(f, 'title') ?? readNonEmptyString(f, 'content');
      desc = readNonEmptyString(f, 'forwardMessage');
      url = normalizeHttpUrl(readNonEmptyString(f, 'pcJumpUrl')) ?? normalizeHttpUrl(readNonEmptyString(f, 'jumpUrl'));
    } else if (isJsonRecord(meta.contact)) {
      const c = meta.contact;
      source = readNonEmptyString(c, 'tag') ?? '名片';
      title = readNonEmptyString(c, 'nickname');
      desc = readNonEmptyString(c, 'contact');
      url = normalizeHttpUrl(readNonEmptyString(c, 'legacyUrl')) ?? normalizeHttpUrl(readNonEmptyString(c, 'jumpUrl'));
    } else {
      // Generic fallback across unknown `meta.*` sub-objects.
      for (const entry of Object.values(meta)) {
        if (!isJsonRecord(entry)) continue;
        source ??=
          readNonEmptyString(entry, 'tag') ??
          readNonEmptyString(entry, 'source') ??
          readNonEmptyString(entry, 'tagName');
        title ??=
          readNonEmptyString(entry, 'title') ??
          readNonEmptyString(entry, 'nickname') ??
          readNonEmptyString(entry, 'desc');
        desc ??=
          readNonEmptyString(entry, 'desc') ??
          readNonEmptyString(entry, 'content') ??
          readNonEmptyString(entry, 'summary');
        url ??=
          normalizeHttpUrl(readNonEmptyString(entry, 'qqdocurl')) ??
          normalizeHttpUrl(readNonEmptyString(entry, 'pcJumpUrl')) ??
          normalizeHttpUrl(readNonEmptyString(entry, 'jumpUrl')) ??
          normalizeHttpUrl(readNonEmptyString(entry, 'url'));
      }
    }
  }

  const fields: string[] = [];
  if (title) fields.push(`标题="${title.slice(0, 140)}"`);
  if (desc && desc !== title) fields.push(`摘要="${desc.replace(/\s+/g, ' ').slice(0, 160)}"`);
  if (url) fields.push(`链接=${url}`);
  if (fields.length === 0 && prompt) {
    fields.push(prompt.slice(0, 160));
  }

  const label = source || resolvedApp || '小程序';
  return fields.length > 0 ? `[卡片/${label} ${fields.join(' ')}]` : `[卡片/${label}]`;
}

function formatReactionsForModel(reactions: readonly MessageReaction[]): string[] | undefined {
  if (!reactions || reactions.length === 0) return undefined;
  return reactions.map((r) => {
    let icon = `face:${r.code}`;
    if (r.type === 2) {
      const codePoint = Number(r.code);
      if (Number.isInteger(codePoint) && codePoint > 0 && codePoint <= 0x10ffff) {
        try {
          icon = String.fromCodePoint(codePoint);
        } catch {
          icon = `emoji:${r.code}`;
        }
      }
    }
    return `${icon}×${r.count}${r.isAdded ? '(我)' : ''}`;
  });
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function buildResourceRef(
  peer: Peer,
  kind: ChatResourceKind,
  seq: number | null,
  order: number,
  activePeer?: Peer,
  fallbackId?: number,
): { displayRef: string; fullRef: string } {
  const seqPart = seq !== null ? String(seq) : `local${fallbackId ?? 0}`;
  const shortRef = `${kind}-${seqPart}-${order}`;
  const fullRef = `${peer.scene}-${peer.uin}-${shortRef}`;
  const omitPeer = Boolean(activePeer && samePeer(peer, activePeer));
  return {
    displayRef: omitPeer ? shortRef : fullRef,
    fullRef,
  };
}

interface NestedRefCounter {
  img: number;
  mface: number;
  fwd: number;
}

interface FormatSegmentOptions {
  peer?: Peer;
  outgoing?: boolean;
  seq?: number | null;
  messageId?: number;
  activePeer?: Peer;
  mediaRefs?: Map<string, ReadableMediaTarget>;
  forwardRefs?: Map<string, string>;
  fileRefs?: Map<string, ChatFileRef>;
  /** Present when formatting segments inside an expanded forward bundle (no outer peer/seq). */
  nestedCounter?: NestedRefCounter;
  /** Message seqs already present in the current formatted batch (used to skip redundant reply previews). */
  batchSeqs?: ReadonlySet<number>;
  /** Resolved unique speaker labels for UINs in the current batch (used for mentions and replies). */
  speakerLabels?: ReadonlyMap<number, string>;
  inReplyPreview?: boolean;
}

export function formatSegmentsForModel(segments: readonly Segment[], options: FormatSegmentOptions = {}): string {
  const parts: string[] = [];
  let imgOrder = 0;
  let mfaceOrder = 0;
  let fwdOrder = 0;
  let fileOrder = 0;

  for (const seg of segments) {
    switch (seg.type) {
      case 'text':
        parts.push(seg.text);
        break;
      case 'mention': {
        if (seg.uin === null) {
          parts.push('@全体成员');
          break;
        }
        const knownLabel = options.speakerLabels?.get(seg.uin);
        if (knownLabel) {
          parts.push(`@${knownLabel}`);
        } else {
          const cleanName = sanitizeInlineName(seg.name.replace(/^@/, ''), String(seg.uin));
          parts.push(`@${cleanName}(${seg.uin})`);
        }
        break;
      }
      case 'face':
        parts.push(seg.summary || `[表情:${seg.faceId}]`);
        break;
      case 'reply': {
        if (!options.inReplyPreview && options.batchSeqs?.has(seg.seq)) {
          parts.push(`[回复 #${seg.seq}] `);
          break;
        }
        const knownLabel = options.speakerLabels?.get(seg.senderUin);
        const sender =
          knownLabel ??
          (seg.senderName
            ? `${sanitizeInlineName(seg.senderName, String(seg.senderUin))}(${seg.senderUin})`
            : String(seg.senderUin));
        const preview = formatSegmentsForModel(seg.segments, { inReplyPreview: true }).slice(0, 80);
        parts.push(`[回复 #${seg.seq} ${sender}: ${preview}] `);
        break;
      }
      case 'image': {
        if (options.inReplyPreview || (!options.peer && !options.nestedCounter)) {
          parts.push(`[图片${seg.subType === 'sticker' ? '(动画表情)' : ''}${seg.summary ? ` ${seg.summary}` : ''}]`);
          break;
        }
        const target: ReadableMediaTarget = { type: 'image', fileId: seg.fileId };
        let displayRef: string;
        if (options.peer) {
          imgOrder += 1;
          const built = buildResourceRef(
            options.peer,
            'img',
            options.seq ?? null,
            imgOrder,
            options.activePeer,
            options.messageId,
          );
          displayRef = built.displayRef;
          options.mediaRefs?.set(built.displayRef, target);
          options.mediaRefs?.set(built.fullRef, target);
        } else {
          const counter = options.nestedCounter as NestedRefCounter;
          counter.img += 1;
          displayRef = `img-fwd-${counter.img}`;
          options.mediaRefs?.set(displayRef, target);
        }
        parts.push(
          `[图片${seg.subType === 'sticker' ? '(动画表情)' : ''} id=${displayRef}${seg.summary ? ` 摘要=${seg.summary}` : ''}]`,
        );
        break;
      }
      case 'market-face': {
        if (options.inReplyPreview || (!options.peer && !options.nestedCounter)) {
          parts.push(`[商城表情${seg.summary ? ` ${seg.summary}` : ''}]`);
          break;
        }
        const target: ReadableMediaTarget = { type: 'market-face', url: seg.url };
        let displayRef: string;
        if (options.peer) {
          mfaceOrder += 1;
          const built = buildResourceRef(
            options.peer,
            'mface',
            options.seq ?? null,
            mfaceOrder,
            options.activePeer,
            options.messageId,
          );
          displayRef = built.displayRef;
          options.mediaRefs?.set(built.displayRef, target);
          options.mediaRefs?.set(built.fullRef, target);
        } else {
          const counter = options.nestedCounter as NestedRefCounter;
          counter.mface += 1;
          displayRef = `mface-fwd-${counter.mface}`;
          options.mediaRefs?.set(displayRef, target);
        }
        parts.push(`[商城表情${seg.summary ? ` ${seg.summary}` : ''} id=${displayRef}]`);
        break;
      }
      case 'record':
        parts.push(`[语音 ${seg.duration}s]`);
        break;
      case 'video':
        parts.push(`[视频 ${seg.duration}s ${seg.width}x${seg.height}]`);
        break;
      case 'file': {
        if (options.inReplyPreview || !options.peer) {
          parts.push(`[文件 ${seg.name} (${formatFileSize(seg.size)})]`);
          break;
        }
        fileOrder += 1;
        const built = buildResourceRef(
          options.peer,
          'file',
          options.seq ?? null,
          fileOrder,
          options.activePeer,
          options.messageId,
        );
        const refRecord: ChatFileRef = {
          peer: options.peer,
          outgoing: Boolean(options.outgoing),
          segment: seg,
        };
        options.fileRefs?.set(built.displayRef, refRecord);
        options.fileRefs?.set(built.fullRef, refRecord);
        parts.push(`[文件 id=${built.displayRef} ${seg.name} (${formatFileSize(seg.size)})]`);
        break;
      }
      case 'forward': {
        const previewText = seg.preview.length > 0 ? ` | ${seg.preview.slice(0, 4).join(' / ')}` : '';
        if (options.inReplyPreview || !seg.resId || (!options.peer && !options.nestedCounter)) {
          parts.push(`[合并转发: ${seg.title || seg.summary}${previewText}]`);
          break;
        }
        let displayRef: string;
        if (options.peer) {
          fwdOrder += 1;
          const built = buildResourceRef(
            options.peer,
            'fwd',
            options.seq ?? null,
            fwdOrder,
            options.activePeer,
            options.messageId,
          );
          displayRef = built.displayRef;
          options.forwardRefs?.set(built.displayRef, seg.resId);
          options.forwardRefs?.set(built.fullRef, seg.resId);
        } else {
          const counter = options.nestedCounter as NestedRefCounter;
          counter.fwd += 1;
          displayRef = `fwd-sub-${counter.fwd}`;
          options.forwardRefs?.set(displayRef, seg.resId);
        }
        parts.push(`[合并转发 id=${displayRef}: ${seg.title || seg.summary}${previewText}]`);
        break;
      }
      case 'light-app':
        parts.push(formatLightAppForModel(seg.appName, seg.payload));
        break;
      case 'markdown':
        parts.push(seg.content);
        break;
      case 'nudge':
        parts.push(`[拍一拍: ${seg.senderName} ${seg.action} ${seg.receiverName} ${seg.suffix}]`);
        break;
      case 'group-member-increase':
        parts.push(`[入群: ${seg.userName}(${seg.userUin})]`);
        break;
      case 'group-mute':
        parts.push(seg.duration > 0 ? `[禁言: ${seg.userName} ${seg.duration}s]` : `[解除禁言: ${seg.userName}]`);
        break;
      case 'group-whole-mute':
        parts.push(seg.isMute ? '[开启全员禁言]' : '[关闭全员禁言]');
        break;
      case 'group-essence':
        parts.push(`[${seg.isSet ? '设为精华' : '移出精华'} seq=${seg.seq}]`);
        break;
      case 'unknown':
        parts.push(seg.summary || '[未知消息]');
        break;
    }
  }
  return parts.join('').trim();
}

const RESERVED_SELF_LABEL = '我';

interface SpeakerEntry {
  uin: number;
  name: string;
  isSelf: boolean;
}

interface ResolvedBatchSpeakers {
  /** Maps `uin` -> unique inline label used on message lines, mentions, and replies. */
  labels: Map<number, string>;
  /** Compact header legend line, e.g. `发言人: 张三#6789=123456789, 张三#4321=987654321, 我(小王)=10001`. */
  headerLine: string | null;
}

/**
 * Computes the minimal UIN tail length (at least 4 digits) that makes every colliding UIN distinct.
 */
function findUniqueUinSuffixLen(uins: readonly number[]): number {
  const strs = uins.map(String);
  const maxLen = strs.reduce((acc, s) => Math.max(acc, s.length), 4);
  for (let len = 4; len <= maxLen; len += 1) {
    const tails = new Set(strs.map((s) => s.slice(-len)));
    if (tails.size === strs.length) return len;
  }
  return maxLen;
}

/**
 * Tracks speaker names seen across a single agent run so duplicate display names are disambiguated
 * deterministically by UIN suffix (e.g. `张三#6789` vs `张三#4321`) both within a batch and across pages.
 * The label `我` is always reserved for the current account to prevent spoofing by other members.
 */
class SpeakerRegistry {
  private readonly selfUin?: number;
  private readonly knownNameToUins = new Map<string, Set<number>>();

  constructor(selfUin?: number) {
    this.selfUin = selfUin;
  }

  resolveForBatch(
    items: readonly { sender: { uin: number; name?: string }; outgoing: boolean }[],
  ): ResolvedBatchSpeakers {
    const batchSpeakers = new Map<number, SpeakerEntry>();

    for (const item of items) {
      const uin = item.sender.uin;
      if (!uin || uin <= 0) continue;
      const isSelf = Boolean(item.outgoing || (this.selfUin !== undefined && uin === this.selfUin));
      const cleanName = sanitizeInlineName(item.sender.name, String(uin));
      const existing = batchSpeakers.get(uin);
      if (existing) {
        if (item.sender.name?.trim()) existing.name = cleanName;
        if (isSelf) existing.isSelf = true;
      } else {
        batchSpeakers.set(uin, { uin, name: cleanName, isSelf });
      }
    }

    for (const entry of batchSpeakers.values()) {
      if (entry.isSelf) continue;
      let set = this.knownNameToUins.get(entry.name);
      if (!set) {
        set = new Set<number>();
        this.knownNameToUins.set(entry.name, set);
      }
      set.add(entry.uin);
    }

    const labels = new Map<number, string>();
    const usedLabels = new Set<string>([RESERVED_SELF_LABEL]);
    const rawNonSelfNames = new Set<string>();
    for (const entry of batchSpeakers.values()) {
      if (!entry.isSelf) rawNonSelfNames.add(entry.name);
    }

    const headerParts: string[] = [];

    // First pass: assign self and non-colliding names.
    const colliding: SpeakerEntry[] = [];
    for (const entry of batchSpeakers.values()) {
      if (entry.isSelf) {
        labels.set(entry.uin, RESERVED_SELF_LABEL);
        continue;
      }
      const seenUins = this.knownNameToUins.get(entry.name);
      const hasCollision = entry.name === RESERVED_SELF_LABEL || (seenUins !== undefined && seenUins.size > 1);
      if (hasCollision) {
        colliding.push(entry);
      } else {
        labels.set(entry.uin, entry.name);
        usedLabels.add(entry.name);
      }
    }

    // Second pass: deterministically disambiguate colliding names with minimal unique UIN suffix.
    for (const entry of colliding) {
      const seenUins = Array.from(this.knownNameToUins.get(entry.name) ?? [entry.uin]);
      const uinStr = String(entry.uin);
      let suffixLen = seenUins.length > 1 ? findUniqueUinSuffixLen(seenUins) : 4;
      let candidate = `${entry.name}#${uinStr.slice(-suffixLen)}`;
      while ((usedLabels.has(candidate) || rawNonSelfNames.has(candidate)) && suffixLen < uinStr.length) {
        suffixLen += 1;
        candidate = `${entry.name}#${uinStr.slice(-suffixLen)}`;
      }
      if (usedLabels.has(candidate)) {
        candidate = `${entry.name}(${uinStr})`;
      }
      labels.set(entry.uin, candidate);
      usedLabels.add(candidate);
    }

    for (const entry of batchSpeakers.values()) {
      const label = labels.get(entry.uin);
      if (!label) continue;
      if (entry.isSelf) {
        const alias =
          entry.name && entry.name !== String(entry.uin) && entry.name !== RESERVED_SELF_LABEL ? `(${entry.name})` : '';
        headerParts.push(`${RESERVED_SELF_LABEL}${alias}=${entry.uin}`);
      } else {
        headerParts.push(`${label}=${entry.uin}`);
      }
    }

    return {
      labels,
      headerLine: headerParts.length > 0 ? `发言人: ${headerParts.join(', ')}` : null,
    };
  }
}

function formatMessageStatusPrefix(status: ChatMessage['status']): string {
  switch (status) {
    case 'sending':
      return '[发送中] ';
    case 'failed':
      return '[发送失败] ';
    default:
      return '';
  }
}

function formatCompactMessageLines(
  messages: readonly ChatMessage[],
  options: {
    activePeer: Peer | undefined;
    mediaRefs: Map<string, ReadableMediaTarget>;
    forwardRefs: Map<string, string>;
    fileRefs: Map<string, ChatFileRef>;
    speakerLabels: ReadonlyMap<number, string>;
  },
): string[] {
  if (messages.length === 0) return ['(无消息)'];

  const batchSeqs = new Set<number>();
  for (const msg of messages) {
    if (msg.seq !== null && msg.seq > 0) batchSeqs.add(msg.seq);
  }

  const lines: string[] = [];
  let currentDate = '';

  for (const msg of messages) {
    const { date, clock } = splitTimestamp(msg.time);
    if (date !== currentDate) {
      if (lines.length > 0) lines.push('');
      lines.push(`[${date}]`);
      currentDate = date;
    }

    const seqTag = msg.seq !== null ? `#${msg.seq}` : `#local${msg.id}`;
    const speaker =
      (msg.sender.uin > 0 ? options.speakerLabels.get(msg.sender.uin) : undefined) ??
      (msg.outgoing ? RESERVED_SELF_LABEL : sanitizeInlineName(msg.sender.name, String(msg.sender.uin || '系统')));

    const body =
      msg.status === 'recalled'
        ? '[消息已撤回]'
        : formatSegmentsForModel(msg.segments, {
            peer: msg.peer,
            outgoing: msg.outgoing,
            seq: msg.seq,
            messageId: msg.id,
            activePeer: options.activePeer,
            mediaRefs: options.mediaRefs,
            forwardRefs: options.forwardRefs,
            fileRefs: options.fileRefs,
            batchSeqs,
            speakerLabels: options.speakerLabels,
          });

    const statusPrefix = formatMessageStatusPrefix(msg.status);
    const reactions = formatReactionsForModel(msg.reactions);
    const reactionSuffix = reactions ? ` {${reactions.join(', ')}}` : '';
    const timePart = clock ? ` ${clock}` : '';
    lines.push(`${seqTag}${timePart} ${speaker}: ${statusPrefix}${body}${reactionSuffix}`);
  }

  return lines;
}

function formatCompactSearchHits(
  hits: readonly (MessageSearchHit & { conversationName: string })[],
  options: {
    activePeer: Peer | undefined;
    mediaRefs: Map<string, ReadableMediaTarget>;
    forwardRefs: Map<string, string>;
    fileRefs: Map<string, ChatFileRef>;
    speakers: ResolvedBatchSpeakers;
    indexing: boolean;
    hasMore: boolean;
  },
): string {
  const header = `搜索命中: ${hits.length}条 | hasMore=${options.hasMore}${options.indexing ? ' | indexing=true(本地索引构建中)' : ''}`;
  const lines: string[] = [header];
  if (options.speakers.headerLine) {
    lines.push(options.speakers.headerLine);
  }
  if (hits.length === 0) {
    lines.push('', '(无命中消息)');
    return lines.join('\n');
  }

  // Group hits by conversation while preserving order of first appearance.
  const groups = new Map<
    string,
    { peer: Peer; name: string; items: (MessageSearchHit & { conversationName: string })[] }
  >();
  for (const hit of hits) {
    const key = `${hit.peer.scene}/${hit.peer.uin}`;
    let group = groups.get(key);
    if (!group) {
      group = { peer: hit.peer, name: hit.conversationName, items: [] };
      groups.set(key, group);
    }
    group.items.push(hit);
  }

  for (const group of groups.values()) {
    lines.push('', `## ${group.name} (${group.peer.scene}/${group.peer.uin})`);
    const batchSeqs = new Set<number>(group.items.map((h) => h.seq).filter((s) => s > 0));
    let currentDate = '';

    for (const item of group.items) {
      const { date, clock } = splitTimestamp(item.time);
      if (date !== currentDate) {
        lines.push(`[${date}]`);
        currentDate = date;
      }
      const speaker =
        (item.sender.uin > 0 ? options.speakers.labels.get(item.sender.uin) : undefined) ??
        (item.outgoing ? RESERVED_SELF_LABEL : sanitizeInlineName(item.sender.name, String(item.sender.uin || '系统')));
      const content =
        formatSegmentsForModel(item.segments, {
          peer: item.peer,
          outgoing: item.outgoing,
          seq: item.seq,
          messageId: item.id,
          activePeer: options.activePeer,
          mediaRefs: options.mediaRefs,
          forwardRefs: options.forwardRefs,
          fileRefs: options.fileRefs,
          batchSeqs,
          speakerLabels: options.speakers.labels,
        }) || item.text;
      const timePart = clock ? ` ${clock}` : '';
      lines.push(`#${item.seq}${timePart} ${speaker}: ${content}`);
    }
  }

  return lines.join('\n');
}

function resolveForwardSenderLabels(items: readonly ForwardedMessage[]): string[] {
  // ForwardedMessage does not expose sender UIN; use distinct non-empty avatarUrl values to detect same-name speakers.
  const avatarsByName = new Map<string, string[]>();
  const rawNames = items.map((item) => sanitizeInlineName(item.senderName, 'QQ用户'));

  for (let i = 0; i < items.length; i += 1) {
    const name = rawNames[i];
    const avatar = items[i].avatarUrl?.trim() || '';
    if (!avatar) continue;
    let list = avatarsByName.get(name);
    if (!list) {
      list = [];
      avatarsByName.set(name, list);
    }
    if (!list.includes(avatar)) list.push(avatar);
  }

  return items.map((item, idx) => {
    const name = rawNames[idx];
    const avatars = avatarsByName.get(name);
    if (!avatars || avatars.length <= 1) return name;
    const avatar = item.avatarUrl?.trim() || '';
    const slot = avatar ? avatars.indexOf(avatar) : -1;
    return slot >= 0 ? `${name}#${slot + 1}` : name;
  });
}

function formatCompactForwardMessages(
  items: readonly ForwardedMessage[],
  options: {
    id: string;
    total: number;
    offset: number;
    hasMore: boolean;
    nextOffset: number | null;
    activePeer: Peer | undefined;
    mediaRefs: Map<string, ReadableMediaTarget>;
    forwardRefs: Map<string, string>;
    nestedCounter: NestedRefCounter;
  },
): string {
  const header = `合并转发 ${options.id} | ${items.length}/${options.total}条 (offset=${options.offset})${
    options.hasMore && options.nextOffset !== null ? ` | nextOffset=${options.nextOffset}` : ''
  }`;
  if (items.length === 0) return `${header}\n\n(无消息)`;

  const senderLabels = resolveForwardSenderLabels(items);
  const batchSeqs = new Set<number>(items.map((m) => m.seq).filter((s) => s > 0));
  const lines: string[] = [header];
  let currentDate = '';

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const { date, clock } = splitTimestamp(item.time);
    if (date !== currentDate) {
      lines.push('', `[${date}]`);
      currentDate = date;
    }
    const indexTag = `#${options.offset + i + 1}${item.seq > 0 ? `(seq=${item.seq})` : ''}`;
    const content = formatSegmentsForModel(item.segments, {
      activePeer: options.activePeer,
      mediaRefs: options.mediaRefs,
      forwardRefs: options.forwardRefs,
      nestedCounter: options.nestedCounter,
      batchSeqs,
    });
    const timePart = clock ? ` ${clock}` : '';
    lines.push(`${indexTag}${timePart} ${senderLabels[i]}: ${content}`);
  }

  return lines.join('\n');
}

async function resolveForwardRefFromStore(
  ctx: MainExtensionContext,
  ref: string,
  activePeer: Peer | undefined,
  signal?: AbortSignal,
): Promise<string | null> {
  let peer: Peer;
  let seq: number;
  let order: number;

  const fullMatch = FULL_FORWARD_REF_RE.exec(ref);
  if (fullMatch) {
    peer = { scene: fullMatch[1] as Scene, uin: Number(fullMatch[2]) };
    seq = Number(fullMatch[3]);
    order = Number(fullMatch[4]);
  } else {
    const shortMatch = SHORT_FORWARD_REF_RE.exec(ref);
    if (!shortMatch || !activePeer) return null;
    peer = activePeer;
    seq = Number(shortMatch[1]);
    order = Number(shortMatch[2]);
  }

  if (order <= 0 || seq <= 0) return null;

  const page = await ctx.chat.getMessagesAround(peer, seq, { signal });
  const targetMsg = page.messages.find((m) => m.seq === seq);
  if (!targetMsg) return null;

  let seen = 0;
  for (const seg of targetMsg.segments) {
    if (seg.type === 'forward' && seg.resId) {
      seen += 1;
      if (seen === order) return seg.resId;
    }
  }
  return null;
}

async function resolveMediaRefFromStore(
  ctx: MainExtensionContext,
  ref: string,
  activePeer: Peer | undefined,
  signal?: AbortSignal,
): Promise<ReadableMediaTarget | null> {
  let peer: Peer;
  let kind: MediaResourceKind;
  let seq: number;
  let order: number;

  const fullMatch = FULL_MEDIA_REF_RE.exec(ref);
  if (fullMatch) {
    peer = { scene: fullMatch[1] as Scene, uin: Number(fullMatch[2]) };
    kind = fullMatch[3] as MediaResourceKind;
    seq = Number(fullMatch[4]);
    order = Number(fullMatch[5]);
  } else {
    const shortMatch = SHORT_MEDIA_REF_RE.exec(ref);
    if (!shortMatch || !activePeer) return null;
    peer = activePeer;
    kind = shortMatch[1] as MediaResourceKind;
    seq = Number(shortMatch[2]);
    order = Number(shortMatch[3]);
  }

  if (order <= 0 || seq <= 0) return null;

  const page = await ctx.chat.getMessagesAround(peer, seq, { signal });
  const targetMsg = page.messages.find((m) => m.seq === seq);
  if (!targetMsg) return null;

  let seen = 0;
  for (const seg of targetMsg.segments) {
    if (kind === 'img' && seg.type === 'image') {
      seen += 1;
      if (seen === order) {
        return { type: 'image', fileId: seg.fileId };
      }
    } else if (kind === 'mface' && seg.type === 'market-face') {
      seen += 1;
      if (seen === order) {
        return { type: 'market-face', url: seg.url };
      }
    }
  }
  return null;
}

async function resolveFileRefFromStore(
  ctx: MainExtensionContext,
  ref: string,
  activePeer: Peer | undefined,
  signal?: AbortSignal,
): Promise<ChatFileRef | null> {
  let peer: Peer;
  let seq: number;
  let order: number;

  const fullMatch = FULL_FILE_REF_RE.exec(ref);
  if (fullMatch) {
    peer = { scene: fullMatch[1] as Scene, uin: Number(fullMatch[2]) };
    seq = Number(fullMatch[3]);
    order = Number(fullMatch[4]);
  } else {
    const shortMatch = SHORT_FILE_REF_RE.exec(ref);
    if (!shortMatch || !activePeer) return null;
    peer = activePeer;
    seq = Number(shortMatch[1]);
    order = Number(shortMatch[2]);
  }

  if (order <= 0 || seq <= 0) return null;

  const page = await ctx.chat.getMessagesAround(peer, seq, { signal });
  const targetMsg = page.messages.find((m) => m.seq === seq);
  if (!targetMsg) return null;

  let seen = 0;
  for (const seg of targetMsg.segments) {
    if (seg.type === 'file') {
      seen += 1;
      if (seen === order) {
        return { peer, outgoing: targetMsg.outgoing, segment: seg };
      }
    }
  }
  return null;
}

function classifyChatFileName(fileName: string): 'text' | 'binary' | 'unknown' {
  const base = fileName.split(/[\\/]/).pop()?.trim().toLowerCase() ?? '';
  if (!base) return 'unknown';
  if (KNOWN_TEXT_BASENAMES.has(base)) return 'text';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return 'unknown';
  const ext = base.slice(dot + 1);
  if (KNOWN_BINARY_EXTENSIONS.has(ext)) return 'binary';
  if (KNOWN_TEXT_EXTENSIONS.has(ext)) return 'text';
  return 'unknown';
}

function isTextContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const lower = contentType.toLowerCase();
  return (
    lower.startsWith('text/') ||
    lower.includes('json') ||
    lower.includes('xml') ||
    lower.includes('javascript') ||
    lower.includes('typescript') ||
    lower.includes('yaml') ||
    lower.includes('csv') ||
    lower.includes('svg')
  );
}

function decodeTextBuffer(bytes: Uint8Array, strictBinaryCheck: boolean): string {
  // Handle UTF-16 BOMs (common for Windows Notepad exports).
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }

  const sampleLen = Math.min(bytes.byteLength, 8192);
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const b = bytes[i];
    if (b === 0) {
      throw new Error('该文件包含二进制数据，不支持按文本读取。');
    }
    if (b < 9 || (b > 13 && b < 32 && b !== 27)) {
      suspicious += 1;
    }
  }
  if (strictBinaryCheck && sampleLen > 0 && suspicious / sampleLen > 0.05) {
    throw new Error('该文件疑似二进制文件，不支持按文本读取。');
  }

  const sliced =
    bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;
  return new TextDecoder('utf-8', { fatal: false }).decode(sliced);
}

async function fetchBoundedBytes(
  ctx: MainExtensionContext,
  rawUrl: string,
  maxBytes: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; contentType: string | null }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('无效的文件下载链接。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持读取 http 或 https 文件链接。');
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  const response = await ctx.net.fetch(parsed.href, { method: 'GET', signal: combinedSignal });
  if (!response.ok) {
    throw new Error(`文件下载失败（HTTP ${response.status}）。`);
  }

  const contentType = response.headers.get('content-type');
  const contentLength = Number(response.headers.get('content-length'));
  if (!response.headers.has('content-encoding') && Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`文件体积超过限制（最大支持 ${formatFileSize(maxBytes)}）。`);
  }

  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`文件体积超过限制（最大支持 ${formatFileSize(maxBytes)}）。`);
    }
    return { bytes: buf, contentType };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`文件体积超过限制（最大支持 ${formatFileSize(maxBytes)}）。`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: out, contentType };
}

function matchesKeyword(query: string | undefined, fields: readonly (string | number | undefined)[]): boolean {
  const q = query?.trim().toLowerCase();
  if (!q) return true;
  return fields.some((field) =>
    String(field ?? '')
      .toLowerCase()
      .includes(q),
  );
}

export interface CreateCeciliaToolsOptions {
  /** Enable local built-in `web_fetch` tool (defaults to `true`). */
  webFetchEnabled?: boolean;
  /** DeepSeek API key enabling `web_search` via `api.deepseek.com/v1/tools/search`. */
  webToolsApiKey?: string;
  /** Optional shared tool runtime so pre-attached selected messages register media/forward refs for subsequent tool calls. */
  runtime?: CeciliaToolRuntime;
  /** Interactive fine-grained batch approval requester; enables contact write tools when provided. */
  requestBatchApproval?: BatchApprovalRequester;
}

export interface CeciliaToolRuntime {
  readonly mediaRefs: Map<string, ReadableMediaTarget>;
  readonly forwardRefs: Map<string, string>;
  readonly fileRefs: Map<string, ChatFileRef>;
  readonly nestedCounter: NestedRefCounter;
  readonly speakerRegistry: SpeakerRegistry;
  formatSelectedMessagesBlock(
    peer: Peer,
    peerTitle: string | undefined,
    messageIds: readonly number[],
    signal?: AbortSignal,
  ): Promise<string | null>;
}

const MAX_SELECTION_HISTORY_PAGES = 25;
const MAX_SELECTION_SEARCH_PAGES = 10;

async function resolveSelectedMessages(
  ctx: MainExtensionContext,
  peer: Peer,
  messageIds: readonly number[],
  signal?: AbortSignal,
): Promise<ChatMessage[]> {
  const uniqueIds = Array.from(new Set(messageIds.filter((id) => Number.isInteger(id) && id > 0)));
  if (uniqueIds.length === 0) return [];

  const targetSet = new Set(uniqueIds);
  const found = new Map<number, ChatMessage>();

  let cursor: number | null = null;
  let hasMore = true;
  let pages = 0;

  while (found.size < targetSet.size && hasMore && pages < MAX_SELECTION_HISTORY_PAGES) {
    const page = await ctx.chat.getMessages(peer, { cursor, signal });
    pages += 1;
    if (page.messages.length === 0) break;
    for (const msg of page.messages) {
      if (targetSet.has(msg.id)) {
        found.set(msg.id, msg);
      }
    }
    hasMore = page.hasMore;
    cursor = page.nextCursor;
    if (!cursor) break;
  }

  // Fallback to search index scan when user selected older messages beyond recent history pages.
  if (found.size < targetSet.size) {
    let searchCursor: { time: number; id: number } | null = null;
    let searchPages = 0;
    while (found.size < targetSet.size && searchPages < MAX_SELECTION_SEARCH_PAGES) {
      const page = await ctx.chat.searchMessages({
        peer,
        query: '',
        limit: 50,
        cursor: searchCursor,
        signal,
      });
      searchPages += 1;
      if (page.items.length === 0) break;
      for (const hit of page.items) {
        if (targetSet.has(hit.id) && !found.has(hit.id)) {
          found.set(hit.id, searchHitToChatMessage(hit));
        }
      }
      searchCursor = page.nextCursor;
      if (!searchCursor) break;
    }
  }

  const ordered = Array.from(found.values());
  ordered.sort((a, b) => a.time - b.time || (a.seq ?? a.id) - (b.seq ?? b.id));
  return ordered;
}

export function createCeciliaToolRuntime(ctx: MainExtensionContext, activePeer?: Peer): CeciliaToolRuntime {
  const mediaRefs = new Map<string, ReadableMediaTarget>();
  const forwardRefs = new Map<string, string>();
  const fileRefs = new Map<string, ChatFileRef>();
  const nestedCounter: NestedRefCounter = { img: 0, mface: 0, fwd: 0 };
  const speakerRegistry = new SpeakerRegistry(ctx.account.getSnapshot().self?.uin);

  return {
    mediaRefs,
    forwardRefs,
    fileRefs,
    nestedCounter,
    speakerRegistry,
    async formatSelectedMessagesBlock(peer, peerTitle, messageIds, signal) {
      const messages = await resolveSelectedMessages(ctx, peer, messageIds, signal);
      if (messages.length === 0) return null;

      let conversationName = peerTitle?.trim() || '';
      if (!conversationName) {
        const conv = await ctx.chat.getConversation(peer, signal);
        conversationName = sanitizeInlineName(conv?.name, String(peer.uin));
      } else {
        conversationName = sanitizeInlineName(conversationName, String(peer.uin));
      }

      const speakers = speakerRegistry.resolveForBatch(messages);
      const bodyLines = formatCompactMessageLines(messages, {
        activePeer,
        mediaRefs,
        forwardRefs,
        fileRefs,
        speakerLabels: speakers.labels,
      });

      const requestedCount = new Set(messageIds.filter((id) => Number.isInteger(id) && id > 0)).size;
      const countSummary =
        messages.length < requestedCount
          ? `已读取 ${messages.length}/${requestedCount} 条选中消息`
          : `共 ${messages.length} 条选中消息`;
      const headerLines = [
        `[用户多选的聊天记录上下文]`,
        `会话: ${conversationName} (${peer.scene}/${peer.uin}) | ${countSummary}`,
      ];
      if (speakers.headerLine) headerLines.push(speakers.headerLine);
      return `${headerLines.join('\n')}\n\n${bodyLines.join('\n')}`;
    },
  };
}

async function callDeepSeekWebTool<T>(
  ctx: MainExtensionContext,
  endpoint: string,
  apiKey: string,
  body: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  const response = await ctx.net.fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal: combinedSignal,
  });

  const text = await response.text();
  if (!response.ok) {
    let detail = text.trim().slice(0, 240);
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string }; message?: string };
      detail = parsed.error?.message || parsed.message || detail;
    } catch {
      // Keep raw text snippet.
    }
    throw new Error(`DeepSeek 联网接口返回 ${response.status}${detail ? `: ${detail}` : ''}`);
  }

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error('DeepSeek 联网接口返回了无效的 JSON 数据');
  }
}

export function createCeciliaReadOnlyTools(
  ctx: MainExtensionContext,
  activePeer?: Peer,
  options: CreateCeciliaToolsOptions = {},
) {
  const runtime = options.runtime ?? createCeciliaToolRuntime(ctx, activePeer);
  const { mediaRefs, forwardRefs, fileRefs, nestedCounter, speakerRegistry } = runtime;
  const webFetchEnabled = options.webFetchEnabled !== false;
  const webToolsApiKey = options.webToolsApiKey?.trim() || undefined;

  return {
    get_account_info: tool({
      description: '获取当前登录的 QQ 账号信息与在线状态。',
      inputSchema: z.object({}),
      execute: async () => {
        const snapshot = ctx.account.getSnapshot();
        const status = ctx.account.getStatus();
        return {
          online: snapshot.online,
          login: status.login,
          self: snapshot.self,
          unreadTotal: status.unread,
          activePeer: activePeer ?? null,
        };
      },
    }),

    list_conversations: tool({
      description:
        '列出最近会话（好友、群聊、数据线），支持按关键词或场景过滤，返回会话标题、peer（scene 与 uin）、未读数及最新消息摘要。',
      inputSchema: z.object({
        query: z.string().optional().describe('按会话名称、QQ号/群号或最新摘要筛选'),
        scene: sceneSchema.optional().describe('只返回指定类型的会话：friend / group / dataline'),
        onlyUnread: z.boolean().optional().describe('是否仅返回有未读消息的会话'),
        limit: z.number().int().min(1).max(60).optional().describe('最多返回条数，默认 25'),
      }),
      execute: async ({ query, scene, onlyUnread, limit = 25 }, { abortSignal }) => {
        const all = await ctx.chat.listConversations(abortSignal);
        const filtered = all
          .filter((conv) => !scene || conv.peer.scene === scene)
          .filter((conv) => !onlyUnread || conv.unread > 0)
          .filter((conv) => matchesKeyword(query, [conv.name, conv.peer.uin, conv.summary]))
          .slice(0, limit);

        const lines: string[] = [`会话列表 (${filtered.length}个)`];
        if (filtered.length === 0) {
          lines.push('(无匹配会话)');
        } else {
          for (const conv of filtered) {
            const flags: string[] = [];
            if (conv.unread > 0) flags.push(`未读:${conv.unread}`);
            if (conv.pinned) flags.push('置顶');
            if (conv.muted) flags.push('免打扰');
            if (conv.atMeSeq) flags.push(`@我:#${conv.atMeSeq}`);
            if (conv.replyMeSeq) flags.push(`回复我:#${conv.replyMeSeq}`);
            const flagStr = flags.length > 0 ? ` [${flags.join(' ')}]` : '';
            const summaryStr = conv.summary ? ` | ${conv.summary}` : '';
            lines.push(
              `- ${conv.peer.scene}/${conv.peer.uin} ${sanitizeInlineName(conv.name, String(conv.peer.uin))}${flagStr} | ${formatTimestamp(conv.time)}${summaryStr}`,
            );
          }
        }

        return {
          totalMatched: filtered.length,
          formatted: lines.join('\n'),
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),

    get_recent_messages: tool({
      description:
        '读取指定会话（好友/群聊/数据线）的近期聊天记录。若不传 scene/uin 且当前处于某聊天侧栏上下文，将默认读取当前会话。',
      inputSchema: z.object({
        scene: sceneSchema.optional().describe('会话类型：friend / group / dataline'),
        uin: z.number().int().optional().describe('好友 QQ 号或群号'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_MESSAGES_PER_FETCH)
          .optional()
          .describe('希望读取的消息条数，默认 40，最多 120'),
        cursor: z.number().int().nullable().optional().describe('可选分页游标，用于继续向上翻更早的消息'),
      }),
      execute: async ({ scene, uin, limit = 40, cursor = null }, { abortSignal }) => {
        const target: Peer | undefined = scene && typeof uin === 'number' ? { scene, uin } : activePeer;
        if (!target) {
          throw new Error('缺少会话标识（scene 与 uin），请先通过 list_conversations 查找到目标会话。');
        }

        const collected: ChatMessage[] = [];
        let nextCursor: number | null = cursor;
        let hasMore = true;
        let pages = 0;

        while (collected.length < limit && hasMore && pages < 5) {
          const page = await ctx.chat.getMessages(target, { cursor: nextCursor, signal: abortSignal });
          pages += 1;
          if (page.messages.length === 0) {
            hasMore = false;
            nextCursor = null;
            break;
          }
          // Prepend older pages so messages stay chronological (oldest -> newest).
          collected.unshift(...page.messages);
          hasMore = page.hasMore;
          nextCursor = page.nextCursor;
          if (!nextCursor) break;
        }

        const trimmed = collected.slice(-limit);
        const conv = await ctx.chat.getConversation(target, abortSignal);
        const conversationName = sanitizeInlineName(conv?.name, String(target.uin));
        const speakers = speakerRegistry.resolveForBatch(trimmed);
        const bodyLines = formatCompactMessageLines(trimmed, {
          activePeer,
          mediaRefs,
          forwardRefs,
          fileRefs,
          speakerLabels: speakers.labels,
        });

        const headerLines = [
          `会话: ${conversationName} (${target.scene}/${target.uin}) | ${trimmed.length}条 | hasMore=${hasMore}${
            nextCursor !== null ? ` nextCursor=${nextCursor}` : ''
          }`,
        ];
        if (speakers.headerLine) headerLines.push(speakers.headerLine);

        return {
          conversationName,
          count: trimmed.length,
          formatted: `${headerLines.join('\n')}\n\n${bodyLines.join('\n')}`,
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),

    get_messages_around: tool({
      description:
        '读取指定会话中某条消息序号（seq）前后的上下文记录，支持双向追更：省略 direction 时返回锚点周边上下文；传 direction="forward" 从 cursor（或 seq）往后追更新消息，传 direction="backward" 往前翻更早消息。',
      inputSchema: z.object({
        scene: sceneSchema.optional().describe('会话类型：friend / group / dataline'),
        uin: z.number().int().optional().describe('好友 QQ 号或群号'),
        seq: z.number().int().positive().describe('目标锚点消息的 seq 序号'),
        direction: z
          .enum(['forward', 'backward'])
          .optional()
          .describe('可选翻页方向：forward 往后追更新消息，backward 往前翻更早消息；省略则返回 seq 前后上下文'),
        cursor: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('可选游标（来自上次返回的 nextCursor 或 prevCursor）；指定 direction 但省略时默认从 seq 开始'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_MESSAGES_PER_FETCH)
          .optional()
          .describe('仅在指定 direction 时生效，最多连续拉取的条数，默认 40，最多 120'),
      }),
      execute: async ({ scene, uin, seq, direction, cursor, limit = 40 }, { abortSignal }) => {
        const target: Peer | undefined = scene && typeof uin === 'number' ? { scene, uin } : activePeer;
        if (!target) {
          throw new Error('缺少会话标识（scene 与 uin）。');
        }

        let collected: ChatMessage[] = [];
        let hasOlder = false;
        let hasNewer = false;
        let prevCursor: number | null = null;
        let nextCursor: number | null = null;

        if (!direction) {
          const page = await ctx.chat.getMessagesAround(target, seq, { signal: abortSignal });
          collected = page.messages;
          hasOlder = page.hasOlder;
          hasNewer = page.hasNewer;
          prevCursor = page.prevCursor;
          nextCursor = page.nextCursor;
        } else if (direction === 'forward') {
          let currentCursor: number | null = cursor ?? seq;
          let pages = 0;
          hasOlder = true;
          while (collected.length < limit && currentCursor !== null && pages < 5) {
            const page = await ctx.chat.getMessagesAround(target, seq, {
              cursor: currentCursor,
              direction: 'forward',
              signal: abortSignal,
            });
            pages += 1;
            hasNewer = page.hasNewer;
            nextCursor = page.nextCursor;
            if (page.messages.length === 0) break;
            collected.push(...page.messages);
            if (!page.hasNewer || !page.nextCursor || page.nextCursor === currentCursor) break;
            currentCursor = page.nextCursor;
          }
          collected = collected.slice(0, limit);
          if (collected.length > 0 && collected.length >= limit) {
            const lastSeq = collected.at(-1)?.seq;
            if (lastSeq) {
              nextCursor = lastSeq;
            }
          }
        } else {
          let currentCursor: number | null = cursor ?? seq;
          let pages = 0;
          hasNewer = true;
          while (collected.length < limit && currentCursor !== null && pages < 5) {
            const page = await ctx.chat.getMessagesAround(target, seq, {
              cursor: currentCursor,
              direction: 'backward',
              signal: abortSignal,
            });
            pages += 1;
            hasOlder = page.hasOlder;
            prevCursor = page.prevCursor;
            if (page.messages.length === 0) break;
            collected.unshift(...page.messages);
            if (!page.hasOlder || !page.prevCursor || page.prevCursor === currentCursor) break;
            currentCursor = page.prevCursor;
          }
          if (collected.length > limit) {
            collected = collected.slice(-limit);
            const firstSeq = collected[0]?.seq;
            if (firstSeq) {
              prevCursor = firstSeq;
              hasOlder = true;
            }
          }
        }

        const speakers = speakerRegistry.resolveForBatch(collected);
        const bodyLines = formatCompactMessageLines(collected, {
          activePeer,
          mediaRefs,
          forwardRefs,
          fileRefs,
          speakerLabels: speakers.labels,
        });

        const modeLabel =
          direction === 'forward'
            ? `向后追更(锚点=#${seq})`
            : direction === 'backward'
              ? `向前翻页(锚点=#${seq})`
              : `锚点=#${seq}`;
        const cursorBits = [
          `hasOlder=${hasOlder}${prevCursor !== null ? ` prevCursor=${prevCursor}` : ''}`,
          `hasNewer=${hasNewer}${nextCursor !== null ? ` nextCursor=${nextCursor}` : ''}`,
        ].join(' | ');
        const headerLines = [
          `会话: ${target.scene}/${target.uin} | ${modeLabel} | ${collected.length}条 | ${cursorBits}`,
        ];
        if (speakers.headerLine) headerLines.push(speakers.headerLine);

        return {
          targetSeq: seq,
          direction: direction ?? 'around',
          count: collected.length,
          formatted: `${headerLines.join('\n')}\n\n${bodyLines.join('\n')}`,
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),

    get_messages_in_range: tool({
      description:
        '按日期或时间区间直接拉取指定会话的聊天记录（如昨天全天、某天下午 2 点到 6 点），无需从最新逐页盲翻。支持 YYYY-MM-DD、YYYY-MM-DD HH:mm 或 Unix 时间戳，按时间升序返回。',
      inputSchema: z.object({
        scene: sceneSchema.optional().describe('会话类型：friend / group / dataline；省略默认当前会话'),
        uin: z.number().int().optional().describe('好友 QQ 号或群号；省略默认当前会话'),
        startTime: z
          .union([z.number(), z.string()])
          .describe('起始时间（含），如 "2026-12-30"、"2026-12-30 14:00" 或 Unix 时间戳（秒）'),
        endTime: z
          .union([z.number(), z.string()])
          .optional()
          .describe('结束时间（含），如 "2026-12-30" 或 "2026-12-30 18:00"；省略默认到当前时间'),
        senderUin: z.number().int().optional().describe('可选：仅查看该发送者 QQ 号在该时间段的发言'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_RANGE_MESSAGES_PER_FETCH)
          .optional()
          .describe(`单次最多返回条数，默认 80，最多 ${MAX_RANGE_MESSAGES_PER_FETCH}`),
        cursorTime: z.number().int().optional().describe('可选续页游标时间（来自上次返回的 nextCursorTime）'),
        cursorId: z.number().int().positive().optional().describe('可选续页游标 ID（来自上次返回的 nextCursorId）'),
      }),
      execute: async (
        { scene, uin, startTime, endTime, senderUin, limit = 80, cursorTime, cursorId },
        { abortSignal },
      ) => {
        const target: Peer | undefined = scene && typeof uin === 'number' ? { scene, uin } : activePeer;
        if (!target) {
          throw new Error('缺少会话标识（scene 与 uin），请先通过 list_conversations 查找到目标会话。');
        }

        const startSec = parseFlexibleTimeSeconds(startTime, 'start');
        const endSec =
          endTime !== undefined ? parseFlexibleTimeSeconds(endTime, 'end') : Math.floor(Date.now() / 1000) + 60;
        if (endSec <= startSec) {
          throw new Error('结束时间必须晚于起始时间。');
        }

        const collectedDesc: MessageSearchHit[] = [];
        let cursor: { time: number; id: number } | null =
          cursorTime !== undefined && cursorId !== undefined ? { time: cursorTime, id: cursorId } : null;
        let hasMore = false;
        let nextCursor: { time: number; id: number } | null = null;
        let pages = 0;

        while (collectedDesc.length < limit && pages < 5) {
          const remaining = limit - collectedDesc.length;
          const page = await ctx.chat.searchMessages({
            peer: target,
            query: '',
            type: 'all',
            startTime: startSec,
            endTime: endSec,
            senderUins: typeof senderUin === 'number' ? [senderUin] : undefined,
            cursor,
            limit: Math.min(50, remaining),
            signal: abortSignal,
          });
          pages += 1;
          collectedDesc.push(...page.items);
          nextCursor = page.nextCursor;
          hasMore = Boolean(page.nextCursor);
          if (!page.nextCursor || page.items.length === 0) break;
          cursor = page.nextCursor;
        }

        const messages = collectedDesc.reverse().map(searchHitToChatMessage);
        const conv = await ctx.chat.getConversation(target, abortSignal);
        const conversationName = sanitizeInlineName(conv?.name, String(target.uin));
        const speakers = speakerRegistry.resolveForBatch(messages);
        const bodyLines = formatCompactMessageLines(messages, {
          activePeer,
          mediaRefs,
          forwardRefs,
          fileRefs,
          speakerLabels: speakers.labels,
        });

        const rangeLabel = `${formatTimestamp(startSec)} ~ ${formatTimestamp(Math.max(startSec, endSec - 1))}`;
        const moreLabel =
          hasMore && nextCursor
            ? `hasMore=true nextCursorTime=${nextCursor.time} nextCursorId=${nextCursor.id}`
            : 'hasMore=false';
        const headerLines = [
          `会话: ${conversationName} (${target.scene}/${target.uin}) | 区间: ${rangeLabel} | ${messages.length}条 | ${moreLabel}`,
        ];
        if (speakers.headerLine) headerLines.push(speakers.headerLine);

        if (messages.length === 0) {
          const bounds = await ctx.chat
            .getSearchActiveDates({
              peer: target,
              windows: [],
              senderUins: typeof senderUin === 'number' ? [senderUin] : undefined,
              signal: abortSignal,
            })
            .catch(() => null);
          if (bounds?.minTime && bounds.maxTime) {
            headerLines.push(
              `提示: 该区间无本地记录，本会话本地存储范围约 ${formatTimestamp(bounds.minTime)} ~ ${formatTimestamp(bounds.maxTime)}，可用 get_conversation_calendar 查看活跃日期。`,
            );
          } else {
            headerLines.push('提示: 本会话本地暂无符合条件的历史记录。');
          }
        }

        return {
          conversationName,
          count: messages.length,
          hasMore,
          formatted: `${headerLines.join('\n')}\n\n${bodyLines.join('\n')}`,
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),

    get_conversation_calendar: tool({
      description:
        '零网络开销查询指定会话的本地消息时间跨度与具体活跃日期（YYYY-MM-DD），可按消息类型或发送者筛选。适合在翻找历史记录前确认本地存到了哪天、某人哪天发过言，避免盲翻空页。',
      inputSchema: z.object({
        scene: sceneSchema.optional().describe('会话类型：friend / group / dataline；省略默认当前会话'),
        uin: z.number().int().optional().describe('好友 QQ 号或群号；省略默认当前会话'),
        startDate: z.string().optional().describe('起始日期 YYYY-MM-DD；省略默认结束日期往前 30 天'),
        endDate: z.string().optional().describe('结束日期 YYYY-MM-DD；省略默认今天，单次最多查询 180 天'),
        type: z
          .enum(searchMessageTypes)
          .optional()
          .describe('可选：按消息类型筛选 all/image/video/file/record/forward/link'),
        senderUin: z.number().int().optional().describe('可选：仅查看该发送者 QQ 号的活跃日期'),
      }),
      execute: async ({ scene, uin, startDate, endDate, type, senderUin }, { abortSignal }) => {
        const target: Peer | undefined = scene && typeof uin === 'number' ? { scene, uin } : activePeer;
        if (!target) {
          throw new Error('缺少会话标识（scene 与 uin），请先通过 list_conversations 查找到目标会话。');
        }

        const windows = buildLocalDateWindows(startDate, endDate);
        const [result, conv] = await Promise.all([
          ctx.chat.getSearchActiveDates({
            peer: target,
            windows,
            type,
            senderUins: typeof senderUin === 'number' ? [senderUin] : undefined,
            signal: abortSignal,
          }),
          ctx.chat.getConversation(target, abortSignal),
        ]);
        const conversationName = sanitizeInlineName(conv?.name, String(target.uin));
        const windowSpan =
          windows.length > 0 ? `${windows[0].date} ~ ${windows[windows.length - 1].date} (${windows.length}天)` : '';
        const boundsStr =
          result.minTime && result.maxTime
            ? `${formatTimestamp(result.minTime)} ~ ${formatTimestamp(result.maxTime)}`
            : '无本地消息';

        const lines: string[] = [
          `会话日历: ${conversationName} (${target.scene}/${target.uin})`,
          `本地总时间范围: ${boundsStr}`,
          `查询窗口: ${windowSpan} | 活跃天数: ${result.activeDates.length}天`,
        ];
        if (result.activeDates.length > 0) {
          lines.push(`活跃日期: ${result.activeDates.join(', ')}`);
        } else {
          lines.push('活跃日期: (该窗口内无匹配记录)');
        }

        return {
          conversationName,
          activeDays: result.activeDates.length,
          minTime: result.minTime,
          maxTime: result.maxTime,
          formatted: lines.join('\n'),
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),

    list_conversation_senders: tool({
      description:
        '零网络开销列出指定会话中本地有发言记录的发送者（含群名片/备注/昵称别名、QQ 号、最近发言时间，包含已退群成员），按最近发言倒序排列。查某人说过什么前优先用此工具定位 senderUin。',
      inputSchema: z.object({
        scene: sceneSchema.optional().describe('会话类型：friend / group / dataline；省略默认当前会话'),
        uin: z.number().int().optional().describe('好友 QQ 号或群号；省略默认当前会话'),
        query: z.string().optional().describe('按昵称、群名片、备注或 QQ 号模糊筛选'),
        limit: z.number().int().min(1).max(100).optional().describe('最多返回人数，默认 40'),
      }),
      execute: async ({ scene, uin, query, limit = 40 }, { abortSignal }) => {
        const target: Peer | undefined = scene && typeof uin === 'number' ? { scene, uin } : activePeer;
        if (!target) {
          throw new Error('缺少会话标识（scene 与 uin），请先通过 list_conversations 查找到目标会话。');
        }

        const [senders, conv] = await Promise.all([
          ctx.chat.listSearchSenders(target, abortSignal),
          ctx.chat.getConversation(target, abortSignal),
        ]);
        const conversationName = sanitizeInlineName(conv?.name, String(target.uin));
        const filtered = senders
          .filter((s) => matchesKeyword(query, [s.name, s.uin, ...s.searchNames]))
          .slice(0, limit);

        const lines: string[] = [
          `会话发言人: ${conversationName} (${target.scene}/${target.uin}) (${filtered.length}/${senders.length}人)`,
        ];
        if (filtered.length === 0) {
          lines.push('(无匹配发言人)');
        } else {
          for (const s of filtered) {
            const display = sanitizeInlineName(s.name, String(s.uin));
            const aliases = s.searchNames.map((a) => sanitizeInlineName(a, '')).filter((a) => a && a !== display);
            const aliasStr = aliases.length > 0 ? ` (别名:${aliases.slice(0, 3).join('/')})` : '';
            const selfTag = s.isSelf ? ' [我]' : '';
            const lastStr = s.lastTime > 0 ? ` 最近:${formatTimestamp(s.lastTime)}` : '';
            lines.push(`- ${display}${aliasStr}=${s.uin}${selfTag}${lastStr}`);
          }
        }

        return {
          conversationName,
          total: senders.length,
          returned: filtered.length,
          formatted: lines.join('\n'),
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),

    analyze_conversation_stats: tool({
      description:
        '基于本地高速扫描快速聚合统计指定会话的活跃情况（支持高达 5000 条样本、零网络拉历史）：包含发言人排行、活跃时段与按日趋势、内容类型分布、高频回复/@/戳一戳互动关系、讨论热点与高表态消息预览、分享的链接与文件清单。适合群聊日报/周报/月报与盘点，发现热点 seq 后可用 get_messages_around 展开。',
      inputSchema: z.object({
        scene: sceneSchema.optional().describe('会话类型：friend / group / dataline；省略默认当前会话'),
        uin: z.number().int().optional().describe('好友 QQ 号或群号；省略默认当前会话'),
        startTime: z
          .union([z.number(), z.string()])
          .optional()
          .describe('可选起始时间，如 "2026-12-30" 或 "2026-12-30 09:00"；不传则按最近 sampleLimit 条统计'),
        endTime: z.union([z.number(), z.string()]).optional().describe('可选结束时间，默认到当前时间'),
        sampleLimit: z
          .number()
          .int()
          .min(20)
          .max(MAX_STATS_SAMPLE_MESSAGES)
          .optional()
          .describe(`最多纳入统计的消息条数，默认 500，最多 ${MAX_STATS_SAMPLE_MESSAGES}`),
        topSpeakers: z.number().int().min(3).max(25).optional().describe('活跃发言榜返回人数，默认 10'),
        topHot: z.number().int().min(3).max(20).optional().describe('热点回复/表态榜返回条数，默认 8'),
      }),
      execute: async (
        { scene, uin, startTime, endTime, sampleLimit = 500, topSpeakers = 10, topHot = 8 },
        { abortSignal },
      ) => {
        const target: Peer | undefined = scene && typeof uin === 'number' ? { scene, uin } : activePeer;
        if (!target) {
          throw new Error('缺少会话标识（scene 与 uin），请先通过 list_conversations 查找到目标会话。');
        }

        const hasRange = startTime !== undefined || endTime !== undefined;
        const startSec = startTime !== undefined ? parseFlexibleTimeSeconds(startTime, 'start') : 0;
        const endSec =
          endTime !== undefined ? parseFlexibleTimeSeconds(endTime, 'end') : Math.floor(Date.now() / 1000) + 60;
        if (hasRange && endSec <= startSec) {
          throw new Error('结束时间必须晚于起始时间。');
        }

        const scanned: LocalMessageSummary[] = [];
        let scanCursor: LocalMessageScanCursor | null = null;
        let scanTruncated = false;
        const maxPages = Math.min(12, Math.ceil(sampleLimit / maxLocalMessageScanLimit) + 1);

        for (let pageIndex = 0; pageIndex < maxPages && scanned.length < sampleLimit; pageIndex += 1) {
          const remaining = sampleLimit - scanned.length;
          const page = await ctx.chat.scanLocalMessages({
            peer: target,
            ...(hasRange && startSec > 0 ? { startTime: startSec } : {}),
            ...(hasRange ? { endTime: endSec } : {}),
            includeRecalled: true,
            includeNotices: true,
            includeReactions: true,
            order: 'desc',
            cursor: scanCursor,
            limit: Math.min(maxLocalMessageScanLimit, remaining),
            signal: abortSignal,
          });
          scanned.push(...page.items);
          scanTruncated = Boolean(page.nextCursor);
          if (!page.nextCursor || page.items.length === 0) break;
          scanCursor = page.nextCursor;
        }

        const conv = await ctx.chat.getConversation(target, abortSignal);
        const conversationName = sanitizeInlineName(conv?.name, String(target.uin));
        const rangeLabel = hasRange
          ? `${startSec > 0 ? formatTimestamp(startSec) : '最早'} ~ ${formatTimestamp(Math.max(startSec, endSec - 1))}`
          : undefined;

        // Fallback to live recent history only when the local DB has no messages yet for an unbounded query.
        if (scanned.length === 0 && !hasRange) {
          const recent = await ctx.chat.getMessages(target, { signal: abortSignal });
          const speakers = speakerRegistry.resolveForBatch(recent.messages);
          const fallbackReport = buildConversationStatsReport({
            conversationName,
            peer: target,
            messages: recent.messages,
            truncated: recent.hasMore,
            rangeLabel,
            speakerLabels: speakers.labels,
            speakerHeaderLine: speakers.headerLine,
            topSpeakersLimit: topSpeakers,
            topHotLimit: topHot,
            formatTimestamp,
            formatFileSize,
            formatReactions: formatReactionsForModel,
            formatPreview: (msg) =>
              formatSegmentsForModel(msg.segments, {
                inReplyPreview: true,
                speakerLabels: speakers.labels,
              })
                .replace(/\s+/g, ' ')
                .slice(0, 90) || '(非文本消息)',
            registerFileRef: (msg, seg, order) => {
              const built = buildResourceRef(msg.peer, 'file', msg.seq, order, activePeer, msg.id);
              const record: ChatFileRef = { peer: msg.peer, outgoing: msg.outgoing, segment: seg };
              fileRefs.set(built.displayRef, record);
              fileRefs.set(built.fullRef, record);
              return built.displayRef;
            },
          });
          return {
            conversationName,
            totalMessages: fallbackReport.totalMessages,
            activeSpeakers: fallbackReport.activeSpeakers,
            formatted: fallbackReport.formatted,
          };
        }

        const speakers = speakerRegistry.resolveForBatch(
          scanned.map((item) => ({
            sender: { uin: item.senderUin, name: item.senderName },
            outgoing: item.outgoing,
          })),
        );

        // Identify top replied & top reacted seqs to hydrate compact previews on demand.
        const replyCounts = new Map<number, number>();
        const reactedSeqs: Array<{ seq: number; count: number }> = [];
        let hasFiles = false;
        let hasLinksOrCards = false;
        let scanMinTime = Number.POSITIVE_INFINITY;
        let scanMaxTime = 0;

        for (const item of scanned) {
          if (item.time > 0) {
            if (item.time < scanMinTime) scanMinTime = item.time;
            if (item.time > scanMaxTime) scanMaxTime = item.time;
          }
          if (item.notice || item.status === 'recalled') continue;
          if (item.replyToSeq !== null && item.replyToSeq > 0) {
            replyCounts.set(item.replyToSeq, (replyCounts.get(item.replyToSeq) ?? 0) + 1);
          }
          if (item.seq !== null && item.seq > 0 && item.reactions && item.reactions.length > 0) {
            const totalReacts = item.reactions.reduce((sum, r) => sum + Math.max(0, r.count), 0);
            if (totalReacts > 0) reactedSeqs.push({ seq: item.seq, count: totalReacts });
          }
          for (const segType of item.segmentTypes) {
            if (segType === 'file') hasFiles = true;
            if (segType === 'light-app' || segType === 'text' || segType === 'markdown') hasLinksOrCards = true;
          }
        }

        const hotSeqSet = new Set<number>();
        for (const [seq] of Array.from(replyCounts.entries())
          .filter(([, count]) => count >= 2)
          .sort((a, b) => b[1] - a[1])
          .slice(0, topHot)) {
          hotSeqSet.add(seq);
        }
        for (const entry of reactedSeqs.sort((a, b) => b.count - a.count).slice(0, topHot)) {
          hotSeqSet.add(entry.seq);
        }

        const hotSeqList = Array.from(hotSeqSet).slice(0, 16);
        const hotPreviews = new Map<number, { time: number; senderLabel: string; preview: string }>();

        if (hotSeqList.length > 0) {
          let cursorIdx = 0;
          const concurrency = Math.min(4, hotSeqList.length);
          await Promise.all(
            Array.from({ length: concurrency }, async () => {
              while (cursorIdx < hotSeqList.length) {
                const seq = hotSeqList[cursorIdx++];
                if (seq === undefined) break;
                try {
                  const around = await ctx.chat.getMessagesAround(target, seq, {
                    signal: abortSignal,
                  });
                  const matched = around.messages.find((m) => m.seq === seq) ?? around.messages[0];
                  if (!matched) continue;
                  const senderLabel =
                    (matched.sender.uin > 0 ? speakers.labels.get(matched.sender.uin) : undefined) ??
                    (matched.outgoing ? '我' : sanitizeInlineName(matched.sender.name, String(matched.sender.uin)));
                  const preview =
                    formatSegmentsForModel(matched.segments, {
                      inReplyPreview: true,
                      speakerLabels: speakers.labels,
                    })
                      .replace(/\s+/g, ' ')
                      .slice(0, 90) || '(非文本消息)';
                  hotPreviews.set(seq, { time: matched.time, senderLabel, preview });
                } catch {
                  // Ignore single-message hydration failures so stats still complete.
                }
              }
            }),
          );
        }

        let sharedResources: SharedResourceItem[] = [];
        if (Number.isFinite(scanMinTime) && scanMaxTime >= scanMinTime && (hasFiles || hasLinksOrCards)) {
          const searchStart = scanMinTime;
          const searchEnd = scanMaxTime + 1;
          const [fileHits, linkHits] = await Promise.all([
            hasFiles
              ? ctx.chat
                  .searchMessages({
                    peer: target,
                    query: '',
                    type: 'file',
                    startTime: searchStart,
                    endTime: searchEnd,
                    limit: 15,
                    signal: abortSignal,
                  })
                  .then((page) => page.items.map(searchHitToChatMessage))
                  .catch(() => [] as ChatMessage[])
              : Promise.resolve([] as ChatMessage[]),
            hasLinksOrCards
              ? ctx.chat
                  .searchMessages({
                    peer: target,
                    query: '',
                    type: 'link',
                    startTime: searchStart,
                    endTime: searchEnd,
                    limit: 15,
                    signal: abortSignal,
                  })
                  .then((page) => page.items.map(searchHitToChatMessage))
                  .catch(() => [] as ChatMessage[])
              : Promise.resolve([] as ChatMessage[]),
          ]);
          const mergedResources = [...fileHits, ...linkHits].sort((a, b) => b.time - a.time);
          if (mergedResources.length > 0) {
            sharedResources = collectSharedResourcesFromMessages({
              messages: mergedResources,
              speakerLabels: speakers.labels,
              formatFileSize,
              registerFileRef: (msg, seg, order) => {
                const built = buildResourceRef(msg.peer, 'file', msg.seq, order, activePeer, msg.id);
                const record: ChatFileRef = { peer: msg.peer, outgoing: msg.outgoing, segment: seg };
                fileRefs.set(built.displayRef, record);
                fileRefs.set(built.fullRef, record);
                return built.displayRef;
              },
              limit: 25,
            });
          }
        }

        const report = buildLocalScanConversationStatsReport({
          conversationName,
          peer: target,
          items: scanned,
          truncated: scanTruncated,
          rangeLabel,
          speakerLabels: speakers.labels,
          speakerHeaderLine: speakers.headerLine,
          hotPreviews,
          sharedResources,
          topSpeakersLimit: topSpeakers,
          topHotLimit: topHot,
          formatTimestamp,
          formatReactions: formatReactionsForModel,
        });

        return {
          conversationName,
          totalMessages: report.totalMessages,
          activeSpeakers: report.activeSpeakers,
          formatted: report.formatted,
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),

    analyze_activity_overview: tool({
      description:
        '零网络开销全库扫描本地聊天记录，按好友和群聊汇总指定时间段内的互动活跃度（消息数、我发/对方发比例、活跃天数、最近互动时间及当前所属分组）。适合做近期社交活跃盘点、年度总结，以及自动整理好友/群聊分组前的快速分层。',
      inputSchema: z.object({
        scene: z.enum(['all', 'friend', 'group']).optional().describe('统计范围：all / friend / group，默认 all'),
        startTime: z
          .union([z.number(), z.string()])
          .optional()
          .describe('起始时间（含），如 "2026-12-01"；省略默认近 30 天'),
        endTime: z.union([z.number(), z.string()]).optional().describe('结束时间（含），省略默认到当前时间'),
        maxMessages: z
          .number()
          .int()
          .min(200)
          .max(MAX_ACTIVITY_SCAN_MESSAGES)
          .optional()
          .describe(`最多扫描本地消息条数，默认 3000，最多 ${MAX_ACTIVITY_SCAN_MESSAGES}`),
        topPeers: z.number().int().min(5).max(80).optional().describe('好友和群聊各自最多展示条数，默认 30'),
      }),
      execute: async ({ scene = 'all', startTime, endTime, maxMessages = 3_000, topPeers = 30 }, { abortSignal }) => {
        const nowSec = Math.floor(Date.now() / 1000);
        const startSec = startTime !== undefined ? parseFlexibleTimeSeconds(startTime, 'start') : nowSec - 30 * 86_400;
        const endSec = endTime !== undefined ? parseFlexibleTimeSeconds(endTime, 'end') : nowSec + 60;
        if (endSec <= startSec) {
          throw new Error('结束时间必须晚于起始时间。');
        }

        const scanned: LocalMessageSummary[] = [];
        let cursor: LocalMessageScanCursor | null = null;
        let truncated = false;
        const maxPages = Math.min(22, Math.ceil(maxMessages / maxLocalMessageScanLimit) + 1);

        for (let pageIndex = 0; pageIndex < maxPages && scanned.length < maxMessages; pageIndex += 1) {
          const remaining = maxMessages - scanned.length;
          const page = await ctx.chat.scanLocalMessages({
            startTime: startSec,
            endTime: endSec,
            order: 'desc',
            cursor,
            limit: Math.min(maxLocalMessageScanLimit, remaining),
            signal: abortSignal,
          });
          scanned.push(...page.items);
          truncated = Boolean(page.nextCursor);
          if (!page.nextCursor || page.items.length === 0) break;
          cursor = page.nextCursor;
        }

        const [friends, groups, groupCategories, conversations] = await Promise.all([
          ctx.contacts.listFriends(abortSignal).catch(() => []),
          ctx.contacts.listGroups(abortSignal).catch(() => []),
          ctx.contacts
            .getGroupCategories(abortSignal)
            .catch((): GroupCategoriesState => ({ categories: [], assignments: {} })),
          ctx.chat.listConversations(abortSignal).catch(() => []),
        ]);

        const friendMap = new Map(friends.map((f) => [f.uin, f]));
        const groupMap = new Map(groups.map((g) => [g.uin, g]));
        const groupCatNameMap = new Map(groupCategories.categories.map((c) => [c.id, c.name]));
        const convNameMap = new Map(conversations.map((c) => [`${c.peer.scene}:${c.peer.uin}`, c.name]));

        const report = buildCrossConversationActivityReport({
          items: scanned,
          truncated,
          sceneFilter: scene,
          rangeLabel: `${formatTimestamp(startSec)} ~ ${formatTimestamp(Math.max(startSec, endSec - 1))}`,
          topPeersLimit: topPeers,
          formatTimestamp,
          resolvePeerMeta: (peer) => {
            if (peer.scene === 'friend') {
              const f = friendMap.get(peer.uin);
              const name = f
                ? sanitizeInlineName(friendName(f), String(peer.uin))
                : sanitizeInlineName(convNameMap.get(`friend:${peer.uin}`), String(peer.uin));
              const isRobot = isRobotUin(peer.uin);
              const category = f ? (isRobot ? '机器人' : friendCategoryLabel(f.categoryId, f.category)) : undefined;
              return { name, category, isRobot };
            }
            if (peer.scene === 'group') {
              const g = groupMap.get(peer.uin);
              const name = g
                ? sanitizeInlineName(groupName(g), String(peer.uin))
                : sanitizeInlineName(convNameMap.get(`group:${peer.uin}`), String(peer.uin));
              const catId = groupCategories.assignments[String(peer.uin)];
              const category = catId ? (groupCatNameMap.get(catId) ?? '已分组') : '未分组';
              return { name, category };
            }
            return {
              name: sanitizeInlineName(convNameMap.get(`${peer.scene}:${peer.uin}`), String(peer.uin)),
            };
          },
        });

        return {
          scannedMessages: report.scannedMessages,
          activePeers: report.activePeers,
          formatted: report.formatted,
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),

    search_messages: tool({
      description: '全文搜索本地聊天记录，可跨全部会话或限定单个会话，支持按消息类型、发送者 QQ 号和时间范围筛选。',
      inputSchema: z.object({
        query: z.string().describe('搜索关键词；若仅按类型或发送者筛选可传空字符串'),
        scene: sceneSchema.optional().describe('可选：限定会话类型（需与 uin 同时传入）'),
        uin: z.number().int().optional().describe('可选：限定会话 QQ 号或群号'),
        type: z.enum(searchMessageTypes).optional().describe('可选：消息类型 all/image/video/file/record/forward/link'),
        senderUin: z.number().int().optional().describe('可选：仅匹配该发送者 QQ 号'),
        startTime: z.number().int().optional().describe('可选：起始 Unix 时间戳（秒）'),
        endTime: z.number().int().optional().describe('可选：结束 Unix 时间戳（秒）'),
        limit: z.number().int().min(1).max(40).optional().describe('最多返回命中条数，默认 20'),
      }),
      execute: async ({ query, scene, uin, type, senderUin, startTime, endTime, limit = 20 }, { abortSignal }) => {
        const peer: Peer | undefined = scene && typeof uin === 'number' ? { scene, uin } : undefined;
        const normalizeSeconds = (ts: number) => (ts > 1e11 ? Math.floor(ts / 1000) : Math.floor(ts));
        let normalizedStart = typeof startTime === 'number' ? normalizeSeconds(startTime) : undefined;
        let normalizedEnd = typeof endTime === 'number' ? normalizeSeconds(endTime) : undefined;

        // Cecilia's `messages.search` requires startTime and endTime to either both be omitted or both set with end > start.
        if (normalizedStart !== undefined && normalizedEnd === undefined) {
          normalizedEnd = Math.max(normalizedStart + 1, Math.floor(Date.now() / 1000) + 60);
        } else if (normalizedStart === undefined && normalizedEnd !== undefined) {
          normalizedStart = 0;
        }
        if (normalizedStart !== undefined && normalizedEnd !== undefined && normalizedEnd <= normalizedStart) {
          throw new Error('结束时间必须晚于起始时间。');
        }

        const page = await ctx.chat.searchMessages({
          query,
          peer,
          type,
          senderUins: typeof senderUin === 'number' ? [senderUin] : undefined,
          startTime: normalizedStart,
          endTime: normalizedEnd,
          limit,
          signal: abortSignal,
        });

        const convCache = new Map<string, string>();
        const resolveConvName = async (target: Peer): Promise<string> => {
          const key = `${target.scene}:${target.uin}`;
          const cached = convCache.get(key);
          if (cached !== undefined) return cached;
          const conv = await ctx.chat.getConversation(target, abortSignal);
          const name = sanitizeInlineName(conv?.name, String(target.uin));
          convCache.set(key, name);
          return name;
        };

        const enriched = await Promise.all(
          page.items.map(async (item) => ({
            ...item,
            conversationName: await resolveConvName(item.peer),
          })),
        );

        const speakers = speakerRegistry.resolveForBatch(enriched);
        const formatted = formatCompactSearchHits(enriched, {
          activePeer,
          mediaRefs,
          forwardRefs,
          fileRefs,
          speakers,
          indexing: page.indexing,
          hasMore: Boolean(page.nextCursor),
        });

        return {
          count: enriched.length,
          formatted,
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),

    list_contact_categories: tool({
      description:
        '列出所有服务端好友分组（含空分组、分组 ID、排序与好友数，默认分组 id=0）以及本地群聊分组（含分组 ID、排序、群数与未分组群数）。',
      inputSchema: z.object({
        scope: z.enum(['all', 'friend', 'group']).optional().describe('查询范围：all / friend / group，默认 all'),
      }),
      execute: async ({ scope = 'all' }, { abortSignal }) => {
        const lines: string[] = [];
        let friendCategoryCount = 0;
        let groupCategoryCount = 0;

        if (scope === 'all' || scope === 'friend') {
          const [categories, friends] = await Promise.all([
            ctx.contacts.listFriendCategories(abortSignal),
            ctx.contacts.listFriends(abortSignal),
          ]);
          const sorted = sortFriendCategories(categories);
          friendCategoryCount = sorted.length;

          const countsByCat = new Map<number, number>();
          let robotCount = 0;
          for (const f of friends) {
            if (isRobotUin(f.uin)) {
              robotCount += 1;
              continue;
            }
            countsByCat.set(f.categoryId, (countsByCat.get(f.categoryId) ?? 0) + 1);
          }

          lines.push(
            `## 好友分组（服务端，共 ${sorted.length} 个，好友 ${friends.length - robotCount} 人${robotCount > 0 ? `，另有机器人 ${robotCount} 个` : ''}）`,
          );
          if (sorted.length === 0) {
            lines.push('(暂无分组)');
          } else {
            for (const cat of sorted) {
              const label = friendCategoryLabel(cat.id, cat.name);
              const count = countsByCat.get(cat.id) ?? 0;
              const defTag = cat.id === 0 ? ' [默认分组·不可删除]' : '';
              lines.push(`- id=${cat.id} (sort=${cat.sortId}) ${label}: ${count}人${defTag}`);
            }
          }
        }

        if (scope === 'all' || scope === 'group') {
          const [groupCatState, groups] = await Promise.all([
            ctx.contacts.getGroupCategories(abortSignal),
            ctx.contacts.listGroups(abortSignal),
          ]);
          const sorted = sortGroupCategories(groupCatState.categories);
          groupCategoryCount = sorted.length;

          const countsByCat = new Map<string, number>();
          let ungrouped = 0;
          const validCatIds = new Set(sorted.map((c) => c.id));
          for (const g of groups) {
            const assigned = groupCatState.assignments[String(g.uin)];
            if (assigned && validCatIds.has(assigned)) {
              countsByCat.set(assigned, (countsByCat.get(assigned) ?? 0) + 1);
            } else {
              ungrouped += 1;
            }
          }

          if (lines.length > 0) lines.push('');
          lines.push(`## 群聊分组（本地，共 ${sorted.length} 个，群聊 ${groups.length} 个，未分组 ${ungrouped} 个）`);
          if (sorted.length === 0) {
            lines.push('(暂无本地群聊分组)');
          } else {
            for (const cat of sorted) {
              const count = countsByCat.get(cat.id) ?? 0;
              lines.push(`- id=${cat.id} (sort=${cat.sortId}) ${cat.name}: ${count}个群`);
            }
          }
        }

        return {
          friendCategoryCount,
          groupCategoryCount,
          formatted: lines.join('\n'),
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),

    list_friends: tool({
      description: '列出或按关键词/分组筛选好友列表（备注、昵称、QQ 号、分组及分组 ID、签名摘要、机器人标记）。',
      inputSchema: z.object({
        query: z.string().optional().describe('按备注、昵称、QID、分组或 QQ 号模糊筛选'),
        categoryId: z.number().int().min(0).optional().describe('可选：仅查看指定服务端好友分组 ID 下的好友'),
        excludeRobots: z.boolean().optional().describe('可选：是否排除官方 QQ 机器人（机器人不能改分组），默认 false'),
        limit: z.number().int().min(1).max(120).optional().describe('最多返回条数，默认 40，最多 120'),
      }),
      execute: async ({ query, categoryId, excludeRobots = false, limit = 40 }, { abortSignal }) => {
        const friends = await ctx.contacts.listFriends(abortSignal);
        const filtered = friends
          .filter((f) => !excludeRobots || !isRobotUin(f.uin))
          .filter((f) => (categoryId === undefined ? true : !isRobotUin(f.uin) && f.categoryId === categoryId))
          .filter((f) => matchesKeyword(query, [f.remark, f.nickname, f.uin, f.qid, f.category, f.bio]))
          .slice(0, limit);

        const lines: string[] = [`好友 (${filtered.length}/${friends.length})`];
        if (filtered.length === 0) {
          lines.push('(无匹配好友)');
        } else {
          for (const f of filtered) {
            const display = sanitizeInlineName(friendName(f), String(f.uin));
            const nick = sanitizeInlineName(f.nickname, '');
            const nickSuffix = f.remark && nick && nick !== display ? ` (昵称:${nick})` : '';
            const isBot = isRobotUin(f.uin);
            const catSuffix = isBot
              ? ' [机器人·不可改分组]'
              : ` [${friendCategoryLabel(f.categoryId, f.category)} #${f.categoryId}]`;
            const starSuffix = f.specialCare ? ' ★特别关心' : '';
            const bioStr = f.bio ? ` | 签名: ${f.bio.replace(/\s+/g, ' ').slice(0, 60)}` : '';
            lines.push(`- ${display}${nickSuffix}=${f.uin}${catSuffix}${starSuffix}${bioStr}`);
          }
        }

        return {
          total: friends.length,
          returned: filtered.length,
          formatted: lines.join('\n'),
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),

    list_groups: tool({
      description: '列出或按关键词/本地分组筛选群聊列表（群名、群备注、群号、所属本地分组、人数、群公告/简介摘要）。',
      inputSchema: z.object({
        query: z.string().optional().describe('按群名称、群备注、群号或所属分组名筛选'),
        categoryId: z
          .string()
          .optional()
          .describe('可选：仅查看指定本地群聊分组 ID 下的群；传 "__ungrouped__" 仅查看未分组群聊'),
        limit: z.number().int().min(1).max(120).optional().describe('最多返回条数，默认 40，最多 120'),
      }),
      execute: async ({ query, categoryId, limit = 40 }, { abortSignal }) => {
        const [groups, groupCatState] = await Promise.all([
          ctx.contacts.listGroups(abortSignal),
          ctx.contacts
            .getGroupCategories(abortSignal)
            .catch((): GroupCategoriesState => ({ categories: [], assignments: {} })),
        ]);
        const catNameById = new Map(groupCatState.categories.map((c) => [c.id, c.name]));

        const resolveGroupCat = (groupUin: number): { id: string | null; name: string } => {
          const assigned = groupCatState.assignments[String(groupUin)];
          if (assigned) {
            const name = catNameById.get(assigned);
            if (name) return { id: assigned, name };
          }
          return { id: null, name: '未分组' };
        };

        const filtered = groups
          .filter((g) => {
            const cat = resolveGroupCat(g.uin);
            if (categoryId === '__ungrouped__' && cat.id !== null) return false;
            if (categoryId && categoryId !== '__ungrouped__' && cat.id !== categoryId) return false;
            return matchesKeyword(query, [g.name, g.remark, g.uin, cat.name]);
          })
          .slice(0, limit);

        const lines: string[] = [`群聊 (${filtered.length}/${groups.length})`];
        if (filtered.length === 0) {
          lines.push('(无匹配群聊)');
        } else {
          for (const g of filtered) {
            const display = sanitizeInlineName(groupName(g), String(g.uin));
            const orig = sanitizeInlineName(g.name, '');
            const origSuffix = g.remark && orig && orig !== display ? ` (原名:${orig})` : '';
            const cat = resolveGroupCat(g.uin);
            const catTag = cat.id ? ` [${cat.name}]` : ' [未分组]';
            const maskSuffix = g.msgMask && g.msgMask !== 'receive' ? `, ${g.msgMask}` : '';
            const summary = g.announcement
              ? ` | 公告: ${g.announcement.replace(/\s+/g, ' ').slice(0, 100)}`
              : g.description
                ? ` | 简介: ${g.description.replace(/\s+/g, ' ').slice(0, 80)}`
                : '';
            lines.push(`- ${display}${origSuffix}=${g.uin}${catTag} (${g.memberCount}人${maskSuffix})${summary}`);
          }
        }

        return {
          total: groups.length,
          returned: filtered.length,
          formatted: lines.join('\n'),
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),

    get_user_profile: tool({
      description:
        '查询任意 QQ 用户（好友或非好友群友）的公开资料：昵称、个性签名、性别、年龄、QQ 等级、QID、国家与城市。',
      inputSchema: z.object({
        uin: z.number().int().positive().describe('目标 QQ 号'),
      }),
      execute: async ({ uin }, { abortSignal }) => {
        const profile = await ctx.contacts.getUserProfile(uin, abortSignal);
        const genderLabel = profile.gender === 'male' ? '男' : profile.gender === 'female' ? '女' : '未知';
        const location = [profile.country, profile.city].filter(Boolean).join(' ').trim();
        const details: string[] = [
          `QQ: ${profile.uin}`,
          `昵称: ${sanitizeInlineName(profile.nickname, '(未设置)')}`,
          `性别: ${genderLabel}`,
        ];
        if (profile.age > 0) details.push(`年龄: ${profile.age}`);
        if (profile.level > 0) details.push(`等级: Lv.${profile.level}`);
        if (profile.qid) details.push(`QID: ${profile.qid}`);
        if (location) details.push(`地区: ${location}`);
        if (profile.bio) details.push(`个性签名: ${profile.bio.replace(/\s+/g, ' ').slice(0, 200)}`);

        return {
          uin: profile.uin,
          nickname: profile.nickname,
          formatted: `用户资料\n${details.map((d) => `- ${d}`).join('\n')}`,
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),

    get_group_members: tool({
      description:
        '获取指定群的成员列表（群名片、昵称、QQ 号、角色、群头衔、最近发言时间），支持 cachedOnly 仅读本地内存缓存（零网络请求），或传 allCachedGroups=true 零网络跨全部已缓存群查找某成员所在共同群。',
      inputSchema: z.object({
        groupUin: z.number().int().optional().describe('群号；若当前处于群聊上下文可省略'),
        query: z.string().optional().describe('按群名片、昵称、头衔或 QQ 号筛选'),
        cachedOnly: z.boolean().optional().describe('仅读取内存缓存，未缓存时不触发服务端拉取，默认 false'),
        allCachedGroups: z
          .boolean()
          .optional()
          .describe('设为 true 时配合 query 零网络跨全部已缓存成员的群查找共同群成员'),
        limit: z.number().int().min(1).max(80).optional().describe('最多返回条数，默认 40'),
      }),
      execute: async (
        { groupUin, query, cachedOnly = false, allCachedGroups = false, limit = 40 },
        { abortSignal },
      ) => {
        if (allCachedGroups) {
          const trimmedQuery = query?.trim();
          if (!trimmedQuery) {
            throw new Error('跨已缓存群查找成员时必须提供 query（如 QQ 号或昵称）。');
          }
          const [cachedGroupUins, groups] = await Promise.all([
            ctx.contacts.listCachedMemberGroups(abortSignal),
            ctx.contacts.listGroups(abortSignal).catch(() => []),
          ]);
          const groupNameMap = new Map(groups.map((g) => [g.uin, sanitizeInlineName(groupName(g), String(g.uin))]));
          const matches: string[] = [];

          for (const gUin of cachedGroupUins) {
            if (matches.length >= limit) break;
            const members = await ctx.contacts.getCachedGroupMembers(gUin, abortSignal);
            if (!members) continue;
            for (const m of members) {
              if (!matchesKeyword(trimmedQuery, [m.card, m.nickname, m.uin, m.title])) continue;
              const display = sanitizeInlineName(memberName(m), String(m.uin));
              const gName = groupNameMap.get(gUin) ?? String(gUin);
              const roleSuffix = m.role && m.role !== 'member' ? ` [${m.role}]` : '';
              matches.push(`- 群 ${gName} (${gUin}): ${display}=${m.uin}${roleSuffix}`);
              if (matches.length >= limit) break;
            }
          }

          const lines: string[] = [
            `跨已缓存群检索「${trimmedQuery}」 (已缓存 ${cachedGroupUins.length}/${groups.length} 个群，命中 ${matches.length} 条)`,
          ];
          if (matches.length === 0) {
            lines.push('(在已缓存成员的群中未找到匹配成员)');
          } else {
            lines.push(...matches);
          }

          return {
            totalMembers: cachedGroupUins.length,
            returned: matches.length,
            formatted: lines.join('\n'),
          };
        }

        const targetGroupUin = groupUin ?? (activePeer?.scene === 'group' ? activePeer.uin : undefined);
        if (!targetGroupUin) {
          throw new Error('缺少群号 groupUin。');
        }
        const members = cachedOnly
          ? await ctx.contacts.getCachedGroupMembers(targetGroupUin, abortSignal)
          : await ctx.contacts.getGroupMembers(targetGroupUin, abortSignal);
        if (members === null) {
          return {
            totalMembers: 0,
            returned: 0,
            formatted: `群 ${targetGroupUin} 成员列表当前未缓存在内存中（如需从服务器拉取请将 cachedOnly 设为 false，或改用 list_conversation_senders 查看本地发过言的人）。`,
          };
        }
        const filtered = members
          .filter((m) => matchesKeyword(query, [m.card, m.nickname, m.uin, m.title, m.role]))
          .slice(0, limit);

        const lines: string[] = [`群 ${targetGroupUin} 成员 (${filtered.length}/${members.length})`];
        if (filtered.length === 0) {
          lines.push('(无匹配成员)');
        } else {
          for (const m of filtered) {
            const display = sanitizeInlineName(memberName(m), String(m.uin));
            const nick = sanitizeInlineName(m.nickname, '');
            const nickSuffix = m.card && nick && nick !== display ? ` (昵称:${nick})` : '';
            const roleSuffix = m.role && m.role !== 'member' ? ` [${m.role}]` : '';
            const titleSuffix = m.title ? ` <${sanitizeInlineName(m.title, '')}>` : '';
            const spokeSuffix = m.lastSpokeAt > 0 ? ` 活跃:${formatTimestamp(m.lastSpokeAt)}` : '';
            lines.push(`- ${display}${nickSuffix}=${m.uin}${roleSuffix}${titleSuffix} Lv.${m.level}${spokeSuffix}`);
          }
        }

        return {
          totalMembers: members.length,
          returned: filtered.length,
          formatted: lines.join('\n'),
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),

    expand_forward: tool({
      description:
        '展开聊天记录中的合并转发消息，读取其中的全部对话内容（支持继续展开嵌套转发，以及用 inspect_image 查看转发内的图片）。传入消息中标注的合并转发 id（如 fwd-123-1、group-10001-fwd-123-1 或嵌套 fwd-sub-1）。',
      inputSchema: z.object({
        id: z
          .string()
          .min(1)
          .describe('消息中标注的合并转发 id，如 fwd-123-1、group-10001-fwd-123-1 或嵌套转发 fwd-sub-1'),
        offset: z.number().int().min(0).optional().describe('起始偏移条数，默认 0，用于分页续读超长转发'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_FORWARD_MESSAGES_PER_FETCH)
          .optional()
          .describe('单次返回条数，默认 50，最多 100'),
      }),
      execute: async ({ id, offset = 0, limit = 50 }, { abortSignal }) => {
        const trimmedId = id.trim();
        const resId =
          forwardRefs.get(trimmedId) ?? (await resolveForwardRefFromStore(ctx, trimmedId, activePeer, abortSignal));
        if (!resId) {
          throw new Error(`未找到合并转发 ${trimmedId}，请确认 id 来自已读取的聊天记录。`);
        }

        const all = await ctx.chat.getForwardedMessages(resId, abortSignal);
        const slice = all.slice(offset, offset + limit);
        const hasMore = offset + slice.length < all.length;
        const nextOffset = hasMore ? offset + slice.length : null;

        const formatted = formatCompactForwardMessages(slice, {
          id: trimmedId,
          total: all.length,
          offset,
          hasMore,
          nextOffset,
          activePeer,
          mediaRefs,
          forwardRefs,
          nestedCounter,
        });

        return {
          id: trimmedId,
          total: all.length,
          returned: slice.length,
          formatted,
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),

    inspect_image: tool({
      description:
        '读取聊天记录中的图片或商城表情供多模态模型直接查看。优先传消息中的短资源 id（如 img-123-1 或 group-10001-img-123-1）；也可传外部图片 url。',
      inputSchema: z.object({
        id: z
          .string()
          .optional()
          .describe(
            '消息中标注的图片资源 id，格式为 [scene]-[uin]-[img|mface]-[seq]-[order] 或当前会话简写 [img|mface]-[seq]-[order]',
          ),
        url: z.string().optional().describe('外部图片 URL（非聊天图片时使用）'),
      }),
      execute: async ({ id, url }, { abortSignal }) => {
        let target: ReadableMediaTarget | null = null;
        const trimmedId = id?.trim();

        if (trimmedId) {
          target =
            mediaRefs.get(trimmedId) ?? (await resolveMediaRefFromStore(ctx, trimmedId, activePeer, abortSignal));
          if (!target) {
            throw new Error(`未找到图片资源 ${trimmedId}，请确认 id 来自已读取的聊天记录。`);
          }
        } else if (url?.trim()) {
          target = { type: 'url', url: url.trim() };
        } else {
          throw new Error('需要提供 id 或 url 之一。');
        }

        const media = await ctx.media.read(target, { maxBytes: MAX_IMAGE_BYTES, signal: abortSignal });
        const base64 = Buffer.from(media.data.buffer, media.data.byteOffset, media.data.byteLength).toString('base64');
        return {
          id: trimmedId,
          mimeType: media.mimeType,
          bytes: media.data.byteLength,
          fileName: media.fileName,
          base64,
        };
      },
      toModelOutput: ({ output }) => ({
        type: 'content',
        value: [
          {
            type: 'text',
            text: `已读取图片${output.id ? ` ${output.id}` : ''}（${output.mimeType}，${formatFileSize(output.bytes)}${output.fileName ? `，${output.fileName}` : ''}）`,
          },
          {
            type: 'file',
            mediaType: output.mimeType,
            data: { type: 'data', data: output.base64 },
          },
        ],
      }),
    }),

    read_chat_file: tool({
      description:
        '读取聊天记录中分享的纯文本/代码/日志/配置/Markdown/JSON/CSV 等文本类文件内容（最大 2 MB，不支持二进制文件）。传入消息中标注的文件 id（如 file-123-1 或 group-10001-file-123-1），支持 offset 分段续读。',
      inputSchema: z.object({
        id: z.string().min(1).describe('消息中标注的文件资源 id，如 file-123-1 或 group-10001-file-123-1'),
        offset: z.number().int().min(0).optional().describe('起始字符偏移量，默认 0，用于分段续读长文件'),
        maxChars: z
          .number()
          .int()
          .min(500)
          .max(MAX_CHAT_FILE_MAX_CHARS)
          .optional()
          .describe(`单次最多返回的字符数，默认 ${DEFAULT_CHAT_FILE_MAX_CHARS}，最多 ${MAX_CHAT_FILE_MAX_CHARS}`),
      }),
      execute: async ({ id, offset = 0, maxChars = DEFAULT_CHAT_FILE_MAX_CHARS }, { abortSignal }) => {
        const trimmedId = id.trim();
        const fileRef =
          fileRefs.get(trimmedId) ?? (await resolveFileRefFromStore(ctx, trimmedId, activePeer, abortSignal));
        if (!fileRef) {
          throw new Error(`未找到文件资源 ${trimmedId}，请确认 id 来自已读取的聊天记录。`);
        }

        const { segment } = fileRef;
        const kind = classifyChatFileName(segment.name);
        if (kind === 'binary') {
          throw new Error(`文件「${segment.name}」为二进制格式，当前仅支持读取纯文本、代码、日志、配置等文本类文件。`);
        }
        if (segment.size > MAX_TEXT_FILE_BYTES) {
          throw new Error(
            `文件「${segment.name}」体积为 ${formatFileSize(segment.size)}，超出文本读取上限（${formatFileSize(MAX_TEXT_FILE_BYTES)}）。`,
          );
        }

        const url = await ctx.media.resolveUrl(segment, {
          peer: fileRef.peer,
          outgoing: fileRef.outgoing,
          signal: abortSignal,
        });
        if (!url) {
          throw new Error(`无法获取文件「${segment.name}」的临时下载链接（文件可能已过期或需要在线状态）。`);
        }

        const { bytes, contentType } = await fetchBoundedBytes(ctx, url, MAX_TEXT_FILE_BYTES, 20_000, abortSignal);
        const strictCheck = kind === 'unknown' && !isTextContentType(contentType);
        const fullText = decodeTextBuffer(bytes, strictCheck);
        const safeOffset = Math.min(offset, fullText.length);
        const slice = fullText.slice(safeOffset, safeOffset + maxChars);
        const endOffset = safeOffset + slice.length;
        const hasMore = endOffset < fullText.length;

        const header = `文件: ${segment.name} (${formatFileSize(bytes.byteLength)}) | 字符 ${safeOffset}-${endOffset}/${fullText.length}${
          hasMore ? ` | hasMore=true nextOffset=${endOffset}` : ' | hasMore=false'
        }`;

        return {
          id: trimmedId,
          fileName: segment.name,
          bytes: bytes.byteLength,
          totalChars: fullText.length,
          returnedChars: slice.length,
          hasMore,
          formatted: `${header}\n\n${slice || '(空文件)'}`,
        };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: output.formatted }),
    }),

    ...(webFetchEnabled
      ? {
          web_fetch: tool({
            description:
              '直接打开并读取指定 http/https 网页链接的正文内容（支持 HTML 正文提取、JSON、XML、Markdown、CSV 与纯文本），适合解读聊天记录或搜索结果中的文章、博客、文档与项目页面。',
            inputSchema: z.object({
              url: z.string().min(1).describe('要读取的 http 或 https 网页链接'),
              maxChars: z
                .number()
                .int()
                .min(500)
                .max(MAX_WEB_FETCH_MAX_CHARS)
                .optional()
                .describe(`最多返回的正文字符数，默认 ${DEFAULT_WEB_FETCH_MAX_CHARS}，最多 ${MAX_WEB_FETCH_MAX_CHARS}`),
            }),
            execute: async ({ url, maxChars = DEFAULT_WEB_FETCH_MAX_CHARS }, { abortSignal }) => {
              return await fetchWebPage(ctx, url, {
                timeoutMs: WEB_FETCH_TIMEOUT_MS,
                maxResponseBytes: WEB_FETCH_MAX_RESPONSE_BYTES,
                maxContentLength: maxChars,
                maxRedirects: WEB_FETCH_MAX_REDIRECTS,
                signal: abortSignal,
              });
            },
          }),
        }
      : {}),

    ...(webToolsApiKey
      ? {
          web_search: tool({
            description:
              '使用 DeepSeek 联网搜索获取实时网页信息（新闻、热梗、资料、文档与事件背景）。支持 site:、-site:、after:、before: 等语法，查询最多 128 字。',
            inputSchema: z.object({
              query: z.string().min(1).describe('搜索关键词或查询语句（最多 128 字）'),
              count: z.number().int().min(1).max(20).optional().describe('返回结果条数，默认 8，最多 20'),
            }),
            execute: async ({ query, count = 8 }, { abortSignal }) => {
              const trimmedQuery = query.trim().slice(0, MAX_WEB_SEARCH_QUERY_CHARS);
              if (!trimmedQuery) {
                throw new Error('搜索关键词不能为空。');
              }

              interface DeepSeekSearchResultItem {
                title?: string;
                url?: string;
                snippet?: string;
                summary?: string;
                date?: string | null;
                site_name?: string;
                rerank_score?: number;
              }

              const payload = await callDeepSeekWebTool<{ results?: DeepSeekSearchResultItem[] }>(
                ctx,
                DEEPSEEK_WEB_SEARCH_URL,
                webToolsApiKey,
                {
                  type: 'text',
                  query: trimmedQuery,
                  count,
                  need_content: false,
                },
                20_000,
                abortSignal,
              );

              const items = Array.isArray(payload.results) ? payload.results : [];
              return {
                query: trimmedQuery,
                count: items.length,
                results: items.map((item) => {
                  const summary = (item.summary || item.snippet || '').trim().slice(0, 800);
                  return {
                    title: item.title?.trim() || '',
                    url: item.url?.trim() || '',
                    ...(item.site_name?.trim() ? { siteName: item.site_name.trim() } : {}),
                    ...(item.date ? { date: item.date } : {}),
                    summary,
                  };
                }),
              };
            },
          }),
        }
      : {}),
    ...(options.requestBatchApproval
      ? createContactWriteTools(ctx, { requestBatchApproval: options.requestBatchApproval })
      : {}),
  };
}

export function summarizeToolResult(toolName: string, output: unknown): string {
  if (!output || typeof output !== 'object') return '已完成';
  const obj = output as Record<string, unknown>;
  switch (toolName) {
    case 'get_account_info': {
      const self = obj.self as { nickname?: string; uin?: number } | null | undefined;
      return self ? `${self.nickname ?? ''} (${self.uin ?? ''})`.trim() : obj.online ? '在线' : '离线';
    }
    case 'list_conversations':
      return `找到 ${String(obj.totalMatched ?? 0)} 个会话`;
    case 'get_recent_messages':
      return `读取 ${String(obj.conversationName ?? '')} 的 ${String(obj.count ?? 0)} 条消息`;
    case 'get_messages_around': {
      const dir = obj.direction === 'forward' ? '后续' : obj.direction === 'backward' ? '更早' : '周边';
      return `读取 seq=${String(obj.targetSeq ?? '')} ${dir} ${String(obj.count ?? 0)} 条消息`;
    }
    case 'get_messages_in_range':
      return `读取 ${String(obj.conversationName ?? '')} 区间内 ${String(obj.count ?? 0)} 条消息`;
    case 'get_conversation_calendar':
      return `${String(obj.conversationName ?? '')} 窗口内 ${String(obj.activeDays ?? 0)} 天有记录`;
    case 'list_conversation_senders':
      return `返回 ${String(obj.returned ?? 0)} / ${String(obj.total ?? 0)} 位本地发言人`;
    case 'analyze_conversation_stats':
      return `统计 ${String(obj.conversationName ?? '')} 的 ${String(obj.totalMessages ?? 0)} 条消息（${String(obj.activeSpeakers ?? 0)} 人）`;
    case 'analyze_activity_overview':
      return `扫描 ${String(obj.scannedMessages ?? 0)} 条消息，覆盖 ${String(obj.activePeers ?? 0)} 个活跃会话`;
    case 'search_messages':
      return `命中 ${String(obj.count ?? 0)} 条消息`;
    case 'list_contact_categories':
      return `好友分组 ${String(obj.friendCategoryCount ?? 0)} 个 / 群分组 ${String(obj.groupCategoryCount ?? 0)} 个`;
    case 'list_friends':
      return `返回 ${String(obj.returned ?? 0)} / ${String(obj.total ?? 0)} 位好友`;
    case 'list_groups':
      return `返回 ${String(obj.returned ?? 0)} / ${String(obj.total ?? 0)} 个群聊`;
    case 'get_user_profile':
      return `${String(obj.nickname || obj.uin || '用户资料')}`;
    case 'get_group_members':
      return `返回 ${String(obj.returned ?? 0)} / ${String(obj.totalMembers ?? 0)} 位群成员`;
    case 'expand_forward':
      return `展开 ${String(obj.id ?? '合并转发')} 的 ${String(obj.returned ?? 0)} / ${String(obj.total ?? 0)} 条消息`;
    case 'inspect_image':
      return `已读取${obj.id ? ` ${String(obj.id)}` : '图片'} (${String(obj.mimeType ?? 'image')})`;
    case 'read_chat_file':
      return `已读取 ${String(obj.fileName ?? '文件')} (${String(obj.returnedChars ?? 0)} 字)`;
    case 'web_search':
      return `搜索「${String(obj.query ?? '')}」命中 ${String(obj.count ?? 0)} 条`;
    case 'web_fetch': {
      const label = String(obj.title || obj.url || '网页');
      return `已读取 ${label.length > 36 ? `${label.slice(0, 36)}…` : label}`;
    }
    case CONTACT_WRITE_TOOL_NAME:
      return summarizeContactWriteResult(output);
    default:
      return '已完成';
  }
}
