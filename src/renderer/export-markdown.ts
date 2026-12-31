import type { AgentSession } from '../types.ts';

const CECILIA_MSG_LINK_RE = /\[([^\]]+)\]\(cecilia-msg:\/\/(?:friend|group|dataline)\/\d+\/\d+\)/g;
const INVALID_FILENAME_CHARS_RE = /[<>:"/\\|?*]+/g;

function stripControlChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    out += code < 32 ? '-' : raw[i];
  }
  return out;
}

function formatDateTime(timestampMs: number): string {
  if (!timestampMs || timestampMs <= 0) return '';
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${mo}-${day} ${h}:${mi}`;
}

function cleanCitationsForExport(text: string): string {
  return text.replace(CECILIA_MSG_LINK_RE, '$1');
}

export function formatSessionAsMarkdown(session: AgentSession): string {
  const lines: string[] = [`# ${session.title || 'AI Agent 对话'}`];
  const meta: string[] = [];
  if (session.peer) {
    const label = session.peerTitle
      ? `${session.peerTitle} (${session.peer.scene}/${session.peer.uin})`
      : `${session.peer.scene}/${session.peer.uin}`;
    meta.push(`关联会话：${label}`);
  }
  const exportedAt = formatDateTime(Date.now());
  if (exportedAt) {
    meta.push(`导出时间：${exportedAt}`);
  }
  if (meta.length > 0) {
    lines.push('', meta.map((item) => `> ${item}`).join('\n'));
  }

  for (const msg of session.messages) {
    const stamp = formatDateTime(msg.createdAt);
    if (msg.role === 'user') {
      lines.push('', '---', '', `## 用户${stamp ? `（${stamp}）` : ''}`);
      const tags: string[] = [];
      if (msg.selectedMessages && msg.selectedMessages.messageIds.length > 0) {
        tags.push(`已选 ${msg.selectedMessages.messageIds.length} 条消息`);
      }
      if (msg.attachments && msg.attachments.length > 0) {
        tags.push(...msg.attachments.map((att) => `图片：${att.label || '附带图片'}`));
      }
      if (tags.length > 0) {
        lines.push('', `> 附带：${tags.join('，')}`);
      }
      if (msg.text.trim()) {
        lines.push('', msg.text.trim());
      }
    } else {
      const modelSuffix = msg.modelLabel ? ` · ${msg.modelLabel}` : '';
      lines.push('', `## Agent${modelSuffix}${stamp ? `（${stamp}）` : ''}`);
      if (msg.text.trim()) {
        lines.push('', cleanCitationsForExport(msg.text.trim()));
      } else if (msg.error) {
        lines.push('', `> 错误：${msg.error}`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

export function buildExportFilename(title: string): string {
  const cleaned = stripControlChars(title)
    .replace(INVALID_FILENAME_CHARS_RE, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return `${cleaned || 'agent-chat'}.md`;
}

export function downloadMarkdownFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
