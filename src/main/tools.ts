import type { MainExtensionContext } from '@acidify/cecilia-plugin-sdk/main';
import {
  type ChatMessage,
  type ForwardedMessage,
  friendName,
  groupName,
  type MessageReaction,
  type MessageSearchHit,
  memberName,
  type Peer,
  type ReadableMediaTarget,
  type Scene,
  type Segment,
  samePeer,
  searchMessageTypes,
} from '@acidify/cecilia-plugin-sdk/model';
import { tool } from 'ai';
import { z } from 'zod';

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_MESSAGES_PER_FETCH = 120;
const MAX_FORWARD_MESSAGES_PER_FETCH = 100;
const DEEPSEEK_WEB_SEARCH_URL = 'https://api.deepseek.com/v1/tools/search';
const DEEPSEEK_WEB_FETCH_URL = 'https://api.deepseek.com/v1/tools/fetch';
const MAX_WEB_SEARCH_QUERY_CHARS = 128;
const MAX_WEB_FETCH_URL_CHARS = 8_192;
const DEFAULT_WEB_FETCH_MAX_CHARS = 16_000;
const MAX_WEB_FETCH_MAX_CHARS = 32_000;

const sceneSchema = z.enum(['friend', 'group', 'dataline']);

type MediaResourceKind = 'img' | 'mface';
type ChatResourceKind = MediaResourceKind | 'fwd';

const FULL_MEDIA_REF_RE = /^(friend|group|dataline)-(\d+)-(img|mface)-(\d+)-(\d+)$/;
const SHORT_MEDIA_REF_RE = /^(img|mface)-(\d+)-(\d+)$/;
const FULL_FORWARD_REF_RE = /^(friend|group|dataline)-(\d+)-fwd-(\d+)-(\d+)$/;
const SHORT_FORWARD_REF_RE = /^fwd-(\d+)-(\d+)$/;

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
  seq?: number | null;
  messageId?: number;
  activePeer?: Peer;
  mediaRefs?: Map<string, ReadableMediaTarget>;
  forwardRefs?: Map<string, string>;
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
      case 'file':
        parts.push(`[文件 ${seg.name} (${formatFileSize(seg.size)})]`);
        break;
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
            seq: msg.seq,
            messageId: msg.id,
            activePeer: options.activePeer,
            mediaRefs: options.mediaRefs,
            forwardRefs: options.forwardRefs,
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
          seq: item.seq,
          messageId: item.id,
          activePeer: options.activePeer,
          mediaRefs: options.mediaRefs,
          forwardRefs: options.forwardRefs,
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
  /** DeepSeek API key enabling `web_search` and `web_fetch` via `api.deepseek.com/v1/tools/*`. */
  webToolsApiKey?: string;
  /** Optional shared tool runtime so pre-attached selected messages register media/forward refs for subsequent tool calls. */
  runtime?: CeciliaToolRuntime;
}

export interface CeciliaToolRuntime {
  readonly mediaRefs: Map<string, ReadableMediaTarget>;
  readonly forwardRefs: Map<string, string>;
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
          found.set(hit.id, {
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
          });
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
  const nestedCounter: NestedRefCounter = { img: 0, mface: 0, fwd: 0 };
  const speakerRegistry = new SpeakerRegistry(ctx.account.getSnapshot().self?.uin);

  return {
    mediaRefs,
    forwardRefs,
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
  const { mediaRefs, forwardRefs, nestedCounter, speakerRegistry } = runtime;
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
      description: '读取指定会话中某条消息序号（seq）前后的上下文记录，适合定位引用消息或搜索命中后的完整对话上下文。',
      inputSchema: z.object({
        scene: sceneSchema.optional().describe('会话类型：friend / group / dataline'),
        uin: z.number().int().optional().describe('好友 QQ 号或群号'),
        seq: z.number().int().positive().describe('目标消息的 seq 序号'),
      }),
      execute: async ({ scene, uin, seq }, { abortSignal }) => {
        const target: Peer | undefined = scene && typeof uin === 'number' ? { scene, uin } : activePeer;
        if (!target) {
          throw new Error('缺少会话标识（scene 与 uin）。');
        }
        const page = await ctx.chat.getMessagesAround(target, seq, { signal: abortSignal });
        const speakers = speakerRegistry.resolveForBatch(page.messages);
        const bodyLines = formatCompactMessageLines(page.messages, {
          activePeer,
          mediaRefs,
          forwardRefs,
          speakerLabels: speakers.labels,
        });

        const headerLines = [
          `会话: ${target.scene}/${target.uin} | 锚点=#${seq} | ${page.messages.length}条 | hasOlder=${page.hasOlder} hasNewer=${page.hasNewer}`,
        ];
        if (speakers.headerLine) headerLines.push(speakers.headerLine);

        return {
          targetSeq: seq,
          count: page.messages.length,
          formatted: `${headerLines.join('\n')}\n\n${bodyLines.join('\n')}`,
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

    list_friends: tool({
      description: '列出或按关键词查找好友列表（备注、昵称、QQ 号、分组）。',
      inputSchema: z.object({
        query: z.string().optional().describe('按备注、昵称、QID、分组或 QQ 号模糊筛选'),
        limit: z.number().int().min(1).max(60).optional().describe('最多返回条数，默认 30'),
      }),
      execute: async ({ query, limit = 30 }, { abortSignal }) => {
        const friends = await ctx.contacts.listFriends(abortSignal);
        const filtered = friends
          .filter((f) => matchesKeyword(query, [f.remark, f.nickname, f.uin, f.qid, f.category]))
          .slice(0, limit);

        const lines: string[] = [`好友 (${filtered.length}/${friends.length})`];
        if (filtered.length === 0) {
          lines.push('(无匹配好友)');
        } else {
          for (const f of filtered) {
            const display = sanitizeInlineName(friendName(f), String(f.uin));
            const nick = sanitizeInlineName(f.nickname, '');
            const nickSuffix = f.remark && nick && nick !== display ? ` (昵称:${nick})` : '';
            const catSuffix = f.category ? ` [${f.category}]` : '';
            const starSuffix = f.specialCare ? ' ★特别关心' : '';
            lines.push(`- ${display}${nickSuffix}=${f.uin}${catSuffix}${starSuffix}`);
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
      description: '列出或按关键词查找群聊列表（群名、群备注、群号、人数、群公告摘要）。',
      inputSchema: z.object({
        query: z.string().optional().describe('按群名称、群备注或群号筛选'),
        limit: z.number().int().min(1).max(60).optional().describe('最多返回条数，默认 30'),
      }),
      execute: async ({ query, limit = 30 }, { abortSignal }) => {
        const groups = await ctx.contacts.listGroups(abortSignal);
        const filtered = groups.filter((g) => matchesKeyword(query, [g.name, g.remark, g.uin])).slice(0, limit);

        const lines: string[] = [`群聊 (${filtered.length}/${groups.length})`];
        if (filtered.length === 0) {
          lines.push('(无匹配群聊)');
        } else {
          for (const g of filtered) {
            const display = sanitizeInlineName(groupName(g), String(g.uin));
            const orig = sanitizeInlineName(g.name, '');
            const origSuffix = g.remark && orig && orig !== display ? ` (原名:${orig})` : '';
            const maskSuffix = g.msgMask && g.msgMask !== 'receive' ? `, ${g.msgMask}` : '';
            const ann = g.announcement ? ` | 公告: ${g.announcement.replace(/\s+/g, ' ').slice(0, 120)}` : '';
            lines.push(`- ${display}${origSuffix}=${g.uin} (${g.memberCount}人${maskSuffix})${ann}`);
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

    get_group_members: tool({
      description: '获取指定群的成员列表（群名片、昵称、QQ 号、角色、群头衔、最近发言时间），支持按关键词筛选。',
      inputSchema: z.object({
        groupUin: z.number().int().optional().describe('群号；若当前处于群聊上下文可省略'),
        query: z.string().optional().describe('按群名片、昵称、头衔或 QQ 号筛选'),
        limit: z.number().int().min(1).max(80).optional().describe('最多返回条数，默认 40'),
      }),
      execute: async ({ groupUin, query, limit = 40 }, { abortSignal }) => {
        const targetGroupUin = groupUin ?? (activePeer?.scene === 'group' ? activePeer.uin : undefined);
        if (!targetGroupUin) {
          throw new Error('缺少群号 groupUin。');
        }
        const members = await ctx.contacts.getGroupMembers(targetGroupUin, abortSignal);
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

          web_fetch: tool({
            description:
              '使用 DeepSeek 网页抓取接口读取指定 http/https 链接的正文（返回清洗后的 Markdown），适合解读聊天记录或搜索结果中的文章、博客、文档与项目页面。',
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
              const trimmedUrl = url.trim();
              if (!trimmedUrl || trimmedUrl.length > MAX_WEB_FETCH_URL_CHARS) {
                throw new Error('无效的网页链接长度。');
              }

              let parsedUrl: URL;
              try {
                parsedUrl = new URL(trimmedUrl);
              } catch {
                throw new Error(`无效的网页链接：${trimmedUrl}`);
              }
              if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
                throw new Error('仅支持读取 http 或 https 链接。');
              }
              if (parsedUrl.username || parsedUrl.password) {
                throw new Error('不支持包含认证凭据的链接。');
              }

              const payload = await callDeepSeekWebTool<{ title?: string; content?: string }>(
                ctx,
                DEEPSEEK_WEB_FETCH_URL,
                webToolsApiKey,
                { url: parsedUrl.href },
                25_000,
                abortSignal,
              );

              const rawContent = typeof payload.content === 'string' ? payload.content.trim() : '';
              const truncated = rawContent.length > maxChars;
              const content = truncated ? rawContent.slice(0, maxChars) : rawContent;

              return {
                url: parsedUrl.href,
                title: typeof payload.title === 'string' ? payload.title.trim() : '',
                totalChars: rawContent.length,
                truncated,
                content,
              };
            },
          }),
        }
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
    case 'get_messages_around':
      return `读取 seq=${String(obj.targetSeq ?? '')} 周边 ${String(obj.count ?? 0)} 条消息`;
    case 'search_messages':
      return `命中 ${String(obj.count ?? 0)} 条消息`;
    case 'list_friends':
      return `返回 ${String(obj.returned ?? 0)} / ${String(obj.total ?? 0)} 位好友`;
    case 'list_groups':
      return `返回 ${String(obj.returned ?? 0)} / ${String(obj.total ?? 0)} 个群聊`;
    case 'get_group_members':
      return `返回 ${String(obj.returned ?? 0)} / ${String(obj.totalMembers ?? 0)} 位群成员`;
    case 'expand_forward':
      return `展开 ${String(obj.id ?? '合并转发')} 的 ${String(obj.returned ?? 0)} / ${String(obj.total ?? 0)} 条消息`;
    case 'inspect_image':
      return `已读取${obj.id ? ` ${String(obj.id)}` : '图片'} (${String(obj.mimeType ?? 'image')})`;
    case 'web_search':
      return `搜索「${String(obj.query ?? '')}」命中 ${String(obj.count ?? 0)} 条`;
    case 'web_fetch': {
      const label = String(obj.title || obj.url || '网页');
      return `已读取 ${label.length > 36 ? `${label.slice(0, 36)}…` : label}`;
    }
    default:
      return '已完成';
  }
}
