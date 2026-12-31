import type {
  ChatMessage,
  LocalMessageSummary,
  MessageReaction,
  Peer,
  Segment,
} from '@acidify/cecilia-plugin-sdk/model';

const URL_EXTRACT_RE = /https?:\/\/[^\s<>()[\]{}"'`，。！？、；：）】》」』]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?)]+$/;

export interface SharedResourceItem {
  kind: 'link' | 'file';
  seq: number | null;
  time: number;
  senderUin: number;
  senderLabel: string;
  title: string;
  url?: string;
  fileRef?: string;
  sizeLabel?: string;
}

export interface ConversationStatsFormatDeps {
  conversationName: string;
  peer: Peer;
  messages: readonly ChatMessage[];
  truncated: boolean;
  rangeLabel?: string;
  speakerLabels: ReadonlyMap<number, string>;
  speakerHeaderLine: string | null;
  topSpeakersLimit: number;
  topHotLimit: number;
  formatTimestamp: (unixSeconds: number) => string;
  formatFileSize: (bytes: number) => string;
  formatReactions: (reactions: readonly MessageReaction[]) => string[] | undefined;
  formatPreview: (msg: ChatMessage) => string;
  registerFileRef: (msg: ChatMessage, seg: Extract<Segment, { type: 'file' }>, order: number) => string;
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const val = record[key];
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(TRAILING_PUNCT_RE, '');
  const candidate = cleaned.startsWith('//') ? `https:${cleaned}` : cleaned;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    // Ignore malformed URLs.
  }
  return undefined;
}

function extractLightAppLink(payload: string): { title: string; url: string } | null {
  let root: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(payload);
    if (isJsonRecord(parsed)) root = parsed;
  } catch {
    return null;
  }
  if (!root || !isJsonRecord(root.meta)) return null;

  for (const entry of Object.values(root.meta)) {
    if (!isJsonRecord(entry)) continue;
    const url =
      normalizeUrl(readString(entry, 'qqdocurl')) ??
      normalizeUrl(readString(entry, 'pcJumpUrl')) ??
      normalizeUrl(readString(entry, 'jumpUrl')) ??
      normalizeUrl(readString(entry, 'url'));
    if (!url) continue;
    const title = readString(entry, 'title') ?? readString(entry, 'desc') ?? readString(root, 'prompt') ?? url;
    return { title: title.replace(/\s+/g, ' ').slice(0, 80), url };
  }
  return null;
}

function extractTextUrls(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(URL_EXTRACT_RE)) {
    const normalized = normalizeUrl(match[0]);
    if (normalized) found.push(normalized);
  }
  return found;
}

function localDateAndHour(unixSeconds: number): { date: string; hour: string } | null {
  if (!unixSeconds || unixSeconds <= 0) return null;
  const d = new Date(unixSeconds * 1000);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  return { date: `${y}-${mo}-${day}`, hour: `${h}:00` };
}

export function buildConversationStatsReport(deps: ConversationStatsFormatDeps): {
  totalMessages: number;
  activeSpeakers: number;
  formatted: string;
} {
  const {
    conversationName,
    peer,
    messages,
    truncated,
    rangeLabel,
    speakerLabels,
    speakerHeaderLine,
    topSpeakersLimit,
    topHotLimit,
    formatTimestamp,
    formatFileSize,
    formatReactions,
    formatPreview,
    registerFileRef,
  } = deps;

  if (messages.length === 0) {
    const rangeBit = rangeLabel ? ` | 区间: ${rangeLabel}` : '';
    return {
      totalMessages: 0,
      activeSpeakers: 0,
      formatted: `会话统计: ${conversationName} (${peer.scene}/${peer.uin})${rangeBit}\n\n(无消息样本)`,
    };
  }

  interface SpeakerStat {
    uin: number;
    label: string;
    total: number;
    images: number;
    forwards: number;
    linksOrFiles: number;
  }

  const speakerStats = new Map<number, SpeakerStat>();
  const dayCounts = new Map<string, number>();
  const hourCounts = new Map<string, number>();
  const msgBySeq = new Map<number, ChatMessage>();
  const replyTargets = new Map<number, { count: number; fallbackSender?: string; fallbackPreview?: string }>();
  const reactedList: Array<{ msg: ChatMessage; totalReactions: number }> = [];
  const sharedResources: SharedResourceItem[] = [];
  const seenSharedUrls = new Set<string>();

  const typeCounts = {
    text: 0,
    image: 0,
    sticker: 0,
    forward: 0,
    linkOrCard: 0,
    file: 0,
    record: 0,
    video: 0,
    recalled: 0,
  };

  let minTime = Number.POSITIVE_INFINITY;
  let maxTime = 0;

  for (const msg of messages) {
    if (msg.seq !== null && msg.seq > 0) {
      msgBySeq.set(msg.seq, msg);
    }
    if (msg.time > 0) {
      if (msg.time < minTime) minTime = msg.time;
      if (msg.time > maxTime) maxTime = msg.time;
      const dh = localDateAndHour(msg.time);
      if (dh) {
        dayCounts.set(dh.date, (dayCounts.get(dh.date) ?? 0) + 1);
        hourCounts.set(dh.hour, (hourCounts.get(dh.hour) ?? 0) + 1);
      }
    }

    if (msg.status === 'recalled') {
      typeCounts.recalled += 1;
      continue;
    }

    const uin = msg.sender.uin;
    const label = (uin > 0 ? speakerLabels.get(uin) : undefined) ?? (msg.outgoing ? '我' : msg.sender.name || '系统');
    let sp = uin > 0 ? speakerStats.get(uin) : undefined;
    if (uin > 0 && !sp) {
      sp = { uin, label, total: 0, images: 0, forwards: 0, linksOrFiles: 0 };
      speakerStats.set(uin, sp);
    }
    if (sp) sp.total += 1;

    let hasText = false;
    let hasImage = false;
    let hasSticker = false;
    let hasForward = false;
    let hasLinkOrCard = false;
    let hasFile = false;
    let hasRecord = false;
    let hasVideo = false;
    let fileOrder = 0;

    for (const seg of msg.segments) {
      switch (seg.type) {
        case 'text': {
          if (seg.text.trim()) hasText = true;
          for (const url of extractTextUrls(seg.text)) {
            hasLinkOrCard = true;
            if (!seenSharedUrls.has(url) && sharedResources.length < 25) {
              seenSharedUrls.add(url);
              sharedResources.push({
                kind: 'link',
                seq: msg.seq,
                time: msg.time,
                senderUin: uin,
                senderLabel: label,
                title: url.slice(0, 80),
                url,
              });
            }
          }
          break;
        }
        case 'markdown': {
          if (seg.content.trim()) hasText = true;
          for (const url of extractTextUrls(seg.content)) {
            hasLinkOrCard = true;
            if (!seenSharedUrls.has(url) && sharedResources.length < 25) {
              seenSharedUrls.add(url);
              sharedResources.push({
                kind: 'link',
                seq: msg.seq,
                time: msg.time,
                senderUin: uin,
                senderLabel: label,
                title: url.slice(0, 80),
                url,
              });
            }
          }
          break;
        }
        case 'image':
          if (seg.subType === 'sticker') hasSticker = true;
          else hasImage = true;
          break;
        case 'market-face':
          hasSticker = true;
          break;
        case 'forward':
          hasForward = true;
          break;
        case 'light-app': {
          hasLinkOrCard = true;
          const cardLink = extractLightAppLink(seg.payload);
          if (cardLink && !seenSharedUrls.has(cardLink.url) && sharedResources.length < 25) {
            seenSharedUrls.add(cardLink.url);
            sharedResources.push({
              kind: 'link',
              seq: msg.seq,
              time: msg.time,
              senderUin: uin,
              senderLabel: label,
              title: cardLink.title,
              url: cardLink.url,
            });
          }
          break;
        }
        case 'file': {
          hasFile = true;
          fileOrder += 1;
          const ref = registerFileRef(msg, seg, fileOrder);
          if (sharedResources.length < 25) {
            sharedResources.push({
              kind: 'file',
              seq: msg.seq,
              time: msg.time,
              senderUin: uin,
              senderLabel: label,
              title: seg.name,
              fileRef: ref,
              sizeLabel: formatFileSize(seg.size),
            });
          }
          break;
        }
        case 'record':
          hasRecord = true;
          break;
        case 'video':
          hasVideo = true;
          break;
        case 'reply': {
          if (seg.seq > 0) {
            const existing = replyTargets.get(seg.seq);
            if (existing) {
              existing.count += 1;
            } else {
              const fallbackPreview = seg.segments
                .map((s) => (s.type === 'text' ? s.text : `[${s.type}]`))
                .join('')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 70);
              replyTargets.set(seg.seq, {
                count: 1,
                fallbackSender: seg.senderName || String(seg.senderUin || ''),
                fallbackPreview,
              });
            }
          }
          break;
        }
      }
    }

    if (hasText) typeCounts.text += 1;
    if (hasImage) typeCounts.image += 1;
    if (hasSticker) typeCounts.sticker += 1;
    if (hasForward) typeCounts.forward += 1;
    if (hasLinkOrCard) typeCounts.linkOrCard += 1;
    if (hasFile) typeCounts.file += 1;
    if (hasRecord) typeCounts.record += 1;
    if (hasVideo) typeCounts.video += 1;

    if (sp) {
      if (hasImage || hasSticker) sp.images += 1;
      if (hasForward) sp.forwards += 1;
      if (hasLinkOrCard || hasFile) sp.linksOrFiles += 1;
    }

    if (msg.reactions && msg.reactions.length > 0) {
      const totalReactions = msg.reactions.reduce((sum, r) => sum + Math.max(0, r.count), 0);
      if (totalReactions > 0) {
        reactedList.push({ msg, totalReactions });
      }
    }
  }

  const validMessages = messages.length - typeCounts.recalled;
  const actualSpan =
    Number.isFinite(minTime) && maxTime >= minTime
      ? `${formatTimestamp(minTime)} ~ ${formatTimestamp(maxTime)}`
      : '未知时间';

  const lines: string[] = [
    `会话统计: ${conversationName} (${peer.scene}/${peer.uin})`,
    `样本: ${messages.length}条${truncated ? '（已达样本上限）' : ''} | 有效消息: ${validMessages}条 | 活跃发言人: ${speakerStats.size}人`,
    `覆盖时间: ${actualSpan}${rangeLabel ? `（查询区间: ${rangeLabel}）` : ''}`,
  ];
  if (speakerHeaderLine) {
    lines.push(speakerHeaderLine);
  }

  // Message type breakdown
  const typeBits: string[] = [];
  if (typeCounts.text > 0) typeBits.push(`文本 ${typeCounts.text}`);
  if (typeCounts.image > 0) typeBits.push(`图片 ${typeCounts.image}`);
  if (typeCounts.sticker > 0) typeBits.push(`表情包 ${typeCounts.sticker}`);
  if (typeCounts.linkOrCard > 0) typeBits.push(`链接/卡片 ${typeCounts.linkOrCard}`);
  if (typeCounts.forward > 0) typeBits.push(`合并转发 ${typeCounts.forward}`);
  if (typeCounts.file > 0) typeBits.push(`文件 ${typeCounts.file}`);
  if (typeCounts.record > 0) typeBits.push(`语音 ${typeCounts.record}`);
  if (typeCounts.video > 0) typeBits.push(`视频 ${typeCounts.video}`);
  if (typeCounts.recalled > 0) typeBits.push(`已撤回 ${typeCounts.recalled}`);
  if (typeBits.length > 0) {
    lines.push(`内容分布: ${typeBits.join(', ')}`);
  }

  // Peak hours & daily trend
  const topHours = Array.from(hourCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([h, c]) => `${h}(${c}条)`);
  if (topHours.length > 0) {
    lines.push(`活跃高峰时段: ${topHours.join(', ')}`);
  }
  if (dayCounts.size > 1) {
    const daily = Array.from(dayCounts.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .slice(-14)
      .map(([d, c]) => `${d}(${c}条)`);
    lines.push(`按日消息数: ${daily.join(', ')}`);
  }

  // Top speakers
  const sortedSpeakers = Array.from(speakerStats.values())
    .sort((a, b) => b.total - a.total)
    .slice(0, topSpeakersLimit);
  if (sortedSpeakers.length > 0) {
    lines.push('', `## 活跃发言榜 (Top ${sortedSpeakers.length})`);
    for (let i = 0; i < sortedSpeakers.length; i += 1) {
      const s = sortedSpeakers[i];
      const pct = validMessages > 0 ? Math.round((s.total / validMessages) * 100) : 0;
      const extras: string[] = [];
      if (s.images > 0) extras.push(`图/表情 ${s.images}`);
      if (s.forwards > 0) extras.push(`转发 ${s.forwards}`);
      if (s.linksOrFiles > 0) extras.push(`链接/文件 ${s.linksOrFiles}`);
      const extraStr = extras.length > 0 ? ` (${extras.join(', ')})` : '';
      lines.push(`${i + 1}. ${s.label}: ${s.total}条 (${pct}%)${extraStr}`);
    }
  }

  // Most replied messages (discussion hotspots)
  const topReplied = Array.from(replyTargets.entries())
    .filter(([, info]) => info.count >= 2)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, topHotLimit);
  if (topReplied.length > 0) {
    lines.push('', `## 讨论热点（被回复最多）`);
    for (const [seq, info] of topReplied) {
      const targetMsg = msgBySeq.get(seq);
      if (targetMsg) {
        const speaker =
          (targetMsg.sender.uin > 0 ? speakerLabels.get(targetMsg.sender.uin) : undefined) ??
          (targetMsg.outgoing ? '我' : targetMsg.sender.name || '未知');
        const preview = formatPreview(targetMsg);
        lines.push(`- #${seq} (${formatTimestamp(targetMsg.time)}) ${speaker} [被回复 ${info.count} 次]: ${preview}`);
      } else {
        const senderStr = info.fallbackSender ? `${info.fallbackSender} ` : '';
        lines.push(`- #${seq} ${senderStr}[被回复 ${info.count} 次]: ${info.fallbackPreview || '(样本外消息)'}`);
      }
    }
  }

  // Top reacted messages
  const topReacted = reactedList.sort((a, b) => b.totalReactions - a.totalReactions).slice(0, topHotLimit);
  if (topReacted.length > 0) {
    lines.push('', `## 高互动消息（表态最多）`);
    for (const { msg, totalReactions } of topReacted) {
      const seqTag = msg.seq !== null ? `#${msg.seq}` : `#local${msg.id}`;
      const speaker =
        (msg.sender.uin > 0 ? speakerLabels.get(msg.sender.uin) : undefined) ??
        (msg.outgoing ? '我' : msg.sender.name || '未知');
      const reacts = formatReactions(msg.reactions)?.join(', ') ?? '';
      const preview = formatPreview(msg);
      lines.push(
        `- ${seqTag} (${formatTimestamp(msg.time)}) ${speaker} [共 ${totalReactions} 表态: ${reacts}]: ${preview}`,
      );
    }
  }

  // Shared links & files
  if (sharedResources.length > 0) {
    lines.push('', `## 分享的链接与文件 (${sharedResources.length}项)`);
    for (const item of sharedResources) {
      const seqTag = item.seq !== null ? `#${item.seq}` : '';
      if (item.kind === 'file') {
        lines.push(
          `- ${seqTag} ${formatTimestamp(item.time)} ${item.senderLabel} [文件 id=${item.fileRef} ${item.title} (${item.sizeLabel})]`,
        );
      } else {
        lines.push(
          `- ${seqTag} ${formatTimestamp(item.time)} ${item.senderLabel}: ${item.title}${item.url && item.url !== item.title ? ` (${item.url})` : ''}`,
        );
      }
    }
  }

  return {
    totalMessages: messages.length,
    activeSpeakers: speakerStats.size,
    formatted: lines.join('\n'),
  };
}

export function collectSharedResourcesFromMessages(deps: {
  messages: readonly ChatMessage[];
  speakerLabels: ReadonlyMap<number, string>;
  formatFileSize: (bytes: number) => string;
  registerFileRef: (msg: ChatMessage, seg: Extract<Segment, { type: 'file' }>, order: number) => string;
  limit?: number;
}): SharedResourceItem[] {
  const { messages, speakerLabels, formatFileSize, registerFileRef, limit = 25 } = deps;
  const sharedResources: SharedResourceItem[] = [];
  const seenSharedUrls = new Set<string>();

  for (const msg of messages) {
    if (msg.status === 'recalled') continue;
    const uin = msg.sender.uin;
    const label = (uin > 0 ? speakerLabels.get(uin) : undefined) ?? (msg.outgoing ? '我' : msg.sender.name || '系统');
    let fileOrder = 0;

    for (const seg of msg.segments) {
      if (sharedResources.length >= limit) return sharedResources;
      if (seg.type === 'text') {
        for (const url of extractTextUrls(seg.text)) {
          if (sharedResources.length >= limit) return sharedResources;
          if (!seenSharedUrls.has(url)) {
            seenSharedUrls.add(url);
            sharedResources.push({
              kind: 'link',
              seq: msg.seq,
              time: msg.time,
              senderUin: uin,
              senderLabel: label,
              title: url.slice(0, 80),
              url,
            });
          }
        }
      } else if (seg.type === 'markdown') {
        for (const url of extractTextUrls(seg.content)) {
          if (sharedResources.length >= limit) return sharedResources;
          if (!seenSharedUrls.has(url)) {
            seenSharedUrls.add(url);
            sharedResources.push({
              kind: 'link',
              seq: msg.seq,
              time: msg.time,
              senderUin: uin,
              senderLabel: label,
              title: url.slice(0, 80),
              url,
            });
          }
        }
      } else if (seg.type === 'light-app') {
        const cardLink = extractLightAppLink(seg.payload);
        if (cardLink && !seenSharedUrls.has(cardLink.url)) {
          seenSharedUrls.add(cardLink.url);
          sharedResources.push({
            kind: 'link',
            seq: msg.seq,
            time: msg.time,
            senderUin: uin,
            senderLabel: label,
            title: cardLink.title,
            url: cardLink.url,
          });
        }
      } else if (seg.type === 'file') {
        fileOrder += 1;
        const ref = registerFileRef(msg, seg, fileOrder);
        sharedResources.push({
          kind: 'file',
          seq: msg.seq,
          time: msg.time,
          senderUin: uin,
          senderLabel: label,
          title: seg.name,
          fileRef: ref,
          sizeLabel: formatFileSize(seg.size),
        });
      }
    }
  }

  return sharedResources;
}

export interface LocalScanConversationStatsDeps {
  conversationName: string;
  peer: Peer;
  items: readonly LocalMessageSummary[];
  truncated: boolean;
  rangeLabel?: string;
  speakerLabels: ReadonlyMap<number, string>;
  speakerHeaderLine: string | null;
  hotPreviews: ReadonlyMap<number, { time: number; senderLabel: string; preview: string }>;
  sharedResources: readonly SharedResourceItem[];
  topSpeakersLimit: number;
  topHotLimit: number;
  formatTimestamp: (unixSeconds: number) => string;
  formatReactions: (reactions: readonly MessageReaction[]) => string[] | undefined;
}

export function buildLocalScanConversationStatsReport(deps: LocalScanConversationStatsDeps): {
  totalMessages: number;
  activeSpeakers: number;
  formatted: string;
} {
  const {
    conversationName,
    peer,
    items,
    truncated,
    rangeLabel,
    speakerLabels,
    speakerHeaderLine,
    hotPreviews,
    sharedResources,
    topSpeakersLimit,
    topHotLimit,
    formatTimestamp,
    formatReactions,
  } = deps;

  if (items.length === 0) {
    const rangeBit = rangeLabel ? ` | 区间: ${rangeLabel}` : '';
    return {
      totalMessages: 0,
      activeSpeakers: 0,
      formatted: `会话统计: ${conversationName} (${peer.scene}/${peer.uin})${rangeBit}\n\n(无本地消息样本)`,
    };
  }

  interface SpeakerStat {
    uin: number;
    label: string;
    total: number;
    textChars: number;
    images: number;
    forwards: number;
    linksOrFiles: number;
    recalled: number;
  }

  const speakerStats = new Map<number, SpeakerStat>();
  const dayCounts = new Map<string, number>();
  const hourCounts = new Map<string, number>();
  const itemBySeq = new Map<number, LocalMessageSummary>();
  const replyTargets = new Map<number, number>();
  const reactedList: Array<{ item: LocalMessageSummary; totalReactions: number }> = [];
  const pairInteractions = new Map<string, { fromUin: number; toUin: number; count: number }>();

  const typeCounts = {
    text: 0,
    image: 0,
    sticker: 0,
    forward: 0,
    card: 0,
    file: 0,
    record: 0,
    video: 0,
    recalled: 0,
    notices: 0,
  };

  const noticeCounts = {
    nudge: 0,
    join: 0,
    mute: 0,
    wholeMute: 0,
    essence: 0,
  };

  let minTime = Number.POSITIVE_INFINITY;
  let maxTime = 0;
  let validMessages = 0;
  let totalTextChars = 0;

  const resolveLabel = (uin: number, fallbackName?: string, outgoing?: boolean): string =>
    (uin > 0 ? speakerLabels.get(uin) : undefined) ?? (outgoing ? '我' : fallbackName?.trim() || String(uin || '系统'));

  const addPair = (fromUin: number, toUin: number) => {
    if (fromUin <= 0 || toUin <= 0 || fromUin === toUin) return;
    const key = `${fromUin}->${toUin}`;
    const existing = pairInteractions.get(key);
    if (existing) existing.count += 1;
    else pairInteractions.set(key, { fromUin, toUin, count: 1 });
  };

  for (const item of items) {
    if (item.seq !== null && item.seq > 0) {
      itemBySeq.set(item.seq, item);
    }

    if (item.notice) {
      typeCounts.notices += 1;
      switch (item.notice.type) {
        case 'nudge':
          noticeCounts.nudge += 1;
          addPair(item.notice.senderUin, item.notice.receiverUin);
          break;
        case 'group-member-increase':
          noticeCounts.join += 1;
          break;
        case 'group-mute':
          noticeCounts.mute += 1;
          break;
        case 'group-whole-mute':
          noticeCounts.wholeMute += 1;
          break;
        case 'group-essence':
          noticeCounts.essence += 1;
          break;
      }
      continue;
    }

    if (item.time > 0) {
      if (item.time < minTime) minTime = item.time;
      if (item.time > maxTime) maxTime = item.time;
      const dh = localDateAndHour(item.time);
      if (dh) {
        dayCounts.set(dh.date, (dayCounts.get(dh.date) ?? 0) + 1);
        hourCounts.set(dh.hour, (hourCounts.get(dh.hour) ?? 0) + 1);
      }
    }

    const uin = item.senderUin;
    const label = resolveLabel(uin, item.senderName, item.outgoing);

    if (item.status === 'recalled') {
      typeCounts.recalled += 1;
      const recaller = item.recalledByUin ?? uin;
      if (recaller > 0) {
        let sp = speakerStats.get(recaller);
        if (!sp) {
          sp = {
            uin: recaller,
            label: resolveLabel(recaller, recaller === uin ? item.senderName : undefined, item.outgoing),
            total: 0,
            textChars: 0,
            images: 0,
            forwards: 0,
            linksOrFiles: 0,
            recalled: 0,
          };
          speakerStats.set(recaller, sp);
        }
        sp.recalled += 1;
      }
      continue;
    }

    validMessages += 1;
    totalTextChars += item.textLength;

    let sp = uin > 0 ? speakerStats.get(uin) : undefined;
    if (uin > 0 && !sp) {
      sp = { uin, label, total: 0, textChars: 0, images: 0, forwards: 0, linksOrFiles: 0, recalled: 0 };
      speakerStats.set(uin, sp);
    }
    if (sp) {
      sp.total += 1;
      sp.textChars += item.textLength;
    }

    const types = new Set(item.segmentTypes);
    const hasText = types.has('text') || types.has('markdown');
    const hasImage = types.has('image');
    const hasSticker = types.has('market-face') || types.has('face');
    const hasForward = types.has('forward');
    const hasCard = types.has('light-app');
    const hasFile = types.has('file');
    const hasRecord = types.has('record');
    const hasVideo = types.has('video');

    if (hasText) typeCounts.text += 1;
    if (hasImage) typeCounts.image += 1;
    if (hasSticker && !hasImage) typeCounts.sticker += 1;
    if (hasForward) typeCounts.forward += 1;
    if (hasCard) typeCounts.card += 1;
    if (hasFile) typeCounts.file += 1;
    if (hasRecord) typeCounts.record += 1;
    if (hasVideo) typeCounts.video += 1;

    if (sp) {
      if (hasImage || hasSticker) sp.images += 1;
      if (hasForward) sp.forwards += 1;
      if (hasCard || hasFile) sp.linksOrFiles += 1;
    }

    if (item.replyToSeq !== null && item.replyToSeq > 0) {
      replyTargets.set(item.replyToSeq, (replyTargets.get(item.replyToSeq) ?? 0) + 1);
      if (item.replyToSenderUin !== null && item.replyToSenderUin > 0) {
        addPair(uin, item.replyToSenderUin);
      }
    }

    for (const targetUin of item.mentionUins) {
      addPair(uin, targetUin);
    }

    if (item.reactions && item.reactions.length > 0) {
      const totalReactions = item.reactions.reduce((sum, r) => sum + Math.max(0, r.count), 0);
      if (totalReactions > 0) {
        reactedList.push({ item, totalReactions });
      }
    }
  }

  const activeSpeakerList = Array.from(speakerStats.values()).filter((s) => s.total > 0);
  const actualSpan =
    Number.isFinite(minTime) && maxTime >= minTime
      ? `${formatTimestamp(minTime)} ~ ${formatTimestamp(maxTime)}`
      : '未知时间';
  const avgChars = validMessages > 0 ? Math.round(totalTextChars / validMessages) : 0;

  const lines: string[] = [
    `会话统计: ${conversationName} (${peer.scene}/${peer.uin})`,
    `扫描样本: ${validMessages + typeCounts.recalled}条${truncated ? '（已达样本上限）' : ''} | 有效消息: ${validMessages}条 (均长 ${avgChars} 字) | 活跃发言人: ${activeSpeakerList.length}人 | 活跃天数: ${dayCounts.size}天`,
    `覆盖时间: ${actualSpan}${rangeLabel ? `（查询区间: ${rangeLabel}）` : ''}`,
  ];
  if (speakerHeaderLine) {
    lines.push(speakerHeaderLine);
  }

  const typeBits: string[] = [];
  if (typeCounts.text > 0) typeBits.push(`文本 ${typeCounts.text}`);
  if (typeCounts.image > 0) typeBits.push(`图片 ${typeCounts.image}`);
  if (typeCounts.sticker > 0) typeBits.push(`表情 ${typeCounts.sticker}`);
  if (typeCounts.card > 0) typeBits.push(`卡片 ${typeCounts.card}`);
  if (typeCounts.forward > 0) typeBits.push(`合并转发 ${typeCounts.forward}`);
  if (typeCounts.file > 0) typeBits.push(`文件 ${typeCounts.file}`);
  if (typeCounts.record > 0) typeBits.push(`语音 ${typeCounts.record}`);
  if (typeCounts.video > 0) typeBits.push(`视频 ${typeCounts.video}`);
  if (typeCounts.recalled > 0) typeBits.push(`已撤回 ${typeCounts.recalled}`);
  if (typeBits.length > 0) {
    lines.push(`内容分布: ${typeBits.join(', ')}`);
  }

  const noticeBits: string[] = [];
  if (noticeCounts.nudge > 0) noticeBits.push(`戳一戳 ${noticeCounts.nudge}`);
  if (noticeCounts.essence > 0) noticeBits.push(`精华变动 ${noticeCounts.essence}`);
  if (noticeCounts.join > 0) noticeBits.push(`新成员加入 ${noticeCounts.join}`);
  if (noticeCounts.mute > 0) noticeBits.push(`禁言 ${noticeCounts.mute}`);
  if (noticeCounts.wholeMute > 0) noticeBits.push(`全员禁言变动 ${noticeCounts.wholeMute}`);
  if (noticeBits.length > 0) {
    lines.push(`互动事件: ${noticeBits.join(', ')}`);
  }

  const topHours = Array.from(hourCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([h, c]) => `${h}(${c}条)`);
  if (topHours.length > 0) {
    lines.push(`活跃高峰时段: ${topHours.join(', ')}`);
  }
  if (dayCounts.size > 1) {
    const daily = Array.from(dayCounts.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .slice(-14)
      .map(([d, c]) => `${d}(${c}条)`);
    lines.push(`近14个活跃日: ${daily.join(', ')}`);
  }

  const sortedSpeakers = activeSpeakerList.sort((a, b) => b.total - a.total).slice(0, topSpeakersLimit);
  if (sortedSpeakers.length > 0) {
    lines.push('', `## 活跃发言榜 (Top ${sortedSpeakers.length})`);
    for (let i = 0; i < sortedSpeakers.length; i += 1) {
      const s = sortedSpeakers[i];
      const pct = validMessages > 0 ? Math.round((s.total / validMessages) * 100) : 0;
      const extras: string[] = [];
      if (s.images > 0) extras.push(`图/表情 ${s.images}`);
      if (s.forwards > 0) extras.push(`转发 ${s.forwards}`);
      if (s.linksOrFiles > 0) extras.push(`卡片/文件 ${s.linksOrFiles}`);
      if (s.recalled > 0) extras.push(`撤回 ${s.recalled}`);
      const extraStr = extras.length > 0 ? ` (${extras.join(', ')})` : '';
      lines.push(`${i + 1}. ${s.label}: ${s.total}条 (${pct}%)${extraStr}`);
    }
  }

  if (peer.scene === 'group' && pairInteractions.size > 0) {
    const topPairs = Array.from(pairInteractions.values())
      .filter((p) => p.count >= 2)
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);
    if (topPairs.length > 0) {
      lines.push('', '## 高频互动关系（回复/@/戳一戳）');
      for (const p of topPairs) {
        lines.push(`- ${resolveLabel(p.fromUin)} → ${resolveLabel(p.toUin)}: ${p.count} 次`);
      }
    }
  }

  const topReplied = Array.from(replyTargets.entries())
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, topHotLimit);
  if (topReplied.length > 0) {
    lines.push('', '## 讨论热点（被回复最多）');
    for (const [seq, count] of topReplied) {
      const hydrated = hotPreviews.get(seq);
      const summary = itemBySeq.get(seq);
      if (hydrated) {
        lines.push(
          `- #${seq} (${formatTimestamp(hydrated.time)}) ${hydrated.senderLabel} [被回复 ${count} 次]: ${hydrated.preview}`,
        );
      } else if (summary) {
        const speaker = resolveLabel(summary.senderUin, summary.senderName, summary.outgoing);
        lines.push(`- #${seq} (${formatTimestamp(summary.time)}) ${speaker} [被回复 ${count} 次]`);
      } else {
        lines.push(`- #${seq} [被回复 ${count} 次]: (样本外消息，可用 get_messages_around 查看)`);
      }
    }
  }

  const topReacted = reactedList.sort((a, b) => b.totalReactions - a.totalReactions).slice(0, topHotLimit);
  if (topReacted.length > 0) {
    lines.push('', '## 高互动消息（表态最多）');
    for (const { item, totalReactions } of topReacted) {
      const seqTag = item.seq !== null ? `#${item.seq}` : `#local${item.id}`;
      const hydrated = item.seq !== null ? hotPreviews.get(item.seq) : undefined;
      const speaker = hydrated?.senderLabel ?? resolveLabel(item.senderUin, item.senderName, item.outgoing);
      const reacts = item.reactions ? (formatReactions(item.reactions)?.join(', ') ?? '') : '';
      const preview = hydrated?.preview ? `: ${hydrated.preview}` : '';
      lines.push(
        `- ${seqTag} (${formatTimestamp(item.time)}) ${speaker} [共 ${totalReactions} 表态: ${reacts}]${preview}`,
      );
    }
  }

  if (sharedResources.length > 0) {
    lines.push('', `## 分享的链接与文件 (${sharedResources.length}项)`);
    for (const item of sharedResources) {
      const seqTag = item.seq !== null ? `#${item.seq}` : '';
      if (item.kind === 'file') {
        lines.push(
          `- ${seqTag} ${formatTimestamp(item.time)} ${item.senderLabel} [文件 id=${item.fileRef} ${item.title} (${item.sizeLabel})]`,
        );
      } else {
        lines.push(
          `- ${seqTag} ${formatTimestamp(item.time)} ${item.senderLabel}: ${item.title}${item.url && item.url !== item.title ? ` (${item.url})` : ''}`,
        );
      }
    }
  }

  return {
    totalMessages: validMessages + typeCounts.recalled,
    activeSpeakers: activeSpeakerList.length,
    formatted: lines.join('\n'),
  };
}

export interface PeerActivityMetadata {
  name: string;
  category?: string;
  isRobot?: boolean;
}

export interface CrossConversationActivityDeps {
  items: readonly LocalMessageSummary[];
  truncated: boolean;
  sceneFilter: 'all' | 'friend' | 'group';
  rangeLabel: string;
  topPeersLimit: number;
  resolvePeerMeta: (peer: Peer) => PeerActivityMetadata;
  formatTimestamp: (unixSeconds: number) => string;
}

export function buildCrossConversationActivityReport(deps: CrossConversationActivityDeps): {
  scannedMessages: number;
  activePeers: number;
  formatted: string;
} {
  const { items, truncated, sceneFilter, rangeLabel, topPeersLimit, resolvePeerMeta, formatTimestamp } = deps;

  interface PeerBucket {
    peer: Peer;
    total: number;
    outgoing: number;
    incoming: number;
    textChars: number;
    speakers: Set<number>;
    days: Set<string>;
    lastTime: number;
  }

  const buckets = new Map<string, PeerBucket>();
  let totalValid = 0;

  for (const item of items) {
    if (item.notice || item.status === 'recalled') continue;
    if (sceneFilter !== 'all' && item.peer.scene !== sceneFilter) continue;
    if (item.peer.scene === 'dataline' && sceneFilter !== 'all') continue;

    totalValid += 1;
    const key = `${item.peer.scene}:${item.peer.uin}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        peer: item.peer,
        total: 0,
        outgoing: 0,
        incoming: 0,
        textChars: 0,
        speakers: new Set<number>(),
        days: new Set<string>(),
        lastTime: 0,
      };
      buckets.set(key, bucket);
    }

    bucket.total += 1;
    if (item.outgoing) bucket.outgoing += 1;
    else bucket.incoming += 1;
    bucket.textChars += item.textLength;
    if (item.senderUin > 0) bucket.speakers.add(item.senderUin);
    if (item.time > bucket.lastTime) bucket.lastTime = item.time;
    const dh = localDateAndHour(item.time);
    if (dh) bucket.days.add(dh.date);
  }

  const allBuckets = Array.from(buckets.values()).sort((a, b) => b.total - a.total || b.lastTime - a.lastTime);
  const friendBuckets = allBuckets.filter((b) => b.peer.scene === 'friend');
  const groupBuckets = allBuckets.filter((b) => b.peer.scene === 'group');

  const lines: string[] = [
    `全局本地消息活跃盘点 | 区间: ${rangeLabel}`,
    `扫描有效消息: ${totalValid}条${truncated ? '（已达扫描上限）' : ''} | 活跃会话: ${allBuckets.length}个 (好友 ${friendBuckets.length} / 群聊 ${groupBuckets.length})`,
  ];

  const formatBucketLine = (b: PeerBucket, idx: number): string => {
    const meta = resolvePeerMeta(b.peer);
    const catTag = meta.category ? ` [${meta.category}]` : '';
    const botTag = meta.isRobot ? ' [机器人]' : '';
    const ratio =
      b.peer.scene === 'friend'
        ? `我发 ${b.outgoing} / 对方 ${b.incoming}`
        : `我发 ${b.outgoing} / ${b.speakers.size}人发言`;
    return `${idx + 1}. ${meta.name} (${b.peer.scene}/${b.peer.uin})${catTag}${botTag}: ${b.total}条 (${ratio}, 活跃${b.days.size}天, 最近 ${formatTimestamp(b.lastTime)})`;
  };

  if (sceneFilter !== 'group' && friendBuckets.length > 0) {
    const topFriends = friendBuckets.slice(0, topPeersLimit);
    lines.push('', `## 活跃好友 (Top ${topFriends.length}/${friendBuckets.length})`);
    for (let i = 0; i < topFriends.length; i += 1) {
      lines.push(formatBucketLine(topFriends[i], i));
    }
  }

  if (sceneFilter !== 'friend' && groupBuckets.length > 0) {
    const topGroups = groupBuckets.slice(0, topPeersLimit);
    lines.push('', `## 活跃群聊 (Top ${topGroups.length}/${groupBuckets.length})`);
    for (let i = 0; i < topGroups.length; i += 1) {
      lines.push(formatBucketLine(topGroups[i], i));
    }
  }

  if (allBuckets.length === 0) {
    lines.push('', '(该区间内无本地聊天记录)');
  }

  return {
    scannedMessages: totalValid,
    activePeers: allBuckets.length,
    formatted: lines.join('\n'),
  };
}
