import type { ChatMessage, MessageReaction, Peer, Segment } from '@acidify/cecilia-plugin-sdk/model';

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
