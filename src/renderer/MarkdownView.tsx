import type { Peer, Scene } from '@acidify/cecilia-plugin-sdk/model';
import { getCeciliaSdk, type RendererExtensionContext } from '@acidify/cecilia-plugin-sdk/renderer';
import { toast } from '@acidify/cecilia-plugin-sdk/ui';
import { ArrowUpRight, Check, CheckSquare, Copy, Square } from 'lucide-react';
import { Marked, type Token, type Tokens } from 'marked';
import { Fragment, memo, type ReactNode, useMemo, useState } from 'react';

interface MarkdownViewProps {
  ctx: RendererExtensionContext;
  text: string;
  streaming?: boolean;
}

const CECILIA_MSG_HREF_RE = /^cecilia-msg:\/\/(friend|group|dataline)\/(\d+)\/(\d+)$/;
const INCOMPLETE_CITATION_TAIL_RE = /\[[^\]]*\]\(cecilia-msg:[^)]*$/;

const markedParser = new Marked({
  gfm: true,
  breaks: true,
});

// Require double-tilde `~~...~~` for strikethrough so single `~` ranges and tone particles
// (e.g. `14.5~15 万`, `76.5~86.5 秒`) are never misparsed as `<del>`.
markedParser.use({
  tokenizer: {
    del(src) {
      if (!src.startsWith('~~') || src.startsWith('~~~')) {
        return undefined;
      }
      return false;
    },
  },
});

function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&apos;', "'")
    .replaceAll('&nbsp;', '\u00a0');
}

function isSafeHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

function sanitizeStreamingMarkdown(raw: string, streaming?: boolean): string {
  return streaming ? raw.replace(INCOMPLETE_CITATION_TAIL_RE, '') : raw;
}

const CodeBlock = memo(function CodeBlock({ lang, content }: { lang: string; content: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void getCeciliaSdk()
      .clipboard.writeText(content)
      .then(() => {
        setCopied(true);
        toast('已复制');
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => toast.danger('复制失败'));
  };

  return (
    <div className="cag-code-block">
      <div className="cag-code-header">
        <span className="cag-code-lang">{lang || 'code'}</span>
        <button type="button" className="cag-code-copy" onClick={handleCopy} aria-label="复制代码">
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="cag-code-pre">
        <code>{content}</code>
      </pre>
    </div>
  );
});

function openCitedMessage(ctx: RendererExtensionContext, peer: Peer, seq: number, directJump: boolean): void {
  if (!directJump) {
    ctx.workspace.openMessagePreview(peer, seq);
    return;
  }
  void ctx.workspace.jumpToMessage(peer, seq).then((ok) => {
    if (!ok) ctx.workspace.openChat(peer);
  });
}

function renderInlineTokens(
  ctx: RendererExtensionContext,
  tokens: readonly Token[] | undefined,
  keyPrefix: string,
): ReactNode {
  if (!tokens || tokens.length === 0) return null;

  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${token.type}-${idx}`;

    switch (token.type) {
      case 'text': {
        const t = token as Tokens.Text;
        if (t.tokens && t.tokens.length > 0) {
          return <Fragment key={key}>{renderInlineTokens(ctx, t.tokens, key)}</Fragment>;
        }
        return <Fragment key={key}>{decodeEntities(t.text)}</Fragment>;
      }
      case 'escape':
        return <Fragment key={key}>{decodeEntities((token as Tokens.Escape).text)}</Fragment>;
      case 'br':
        return <br key={key} />;
      case 'strong':
        return <strong key={key}>{renderInlineTokens(ctx, (token as Tokens.Strong).tokens, key)}</strong>;
      case 'em':
        return <em key={key}>{renderInlineTokens(ctx, (token as Tokens.Em).tokens, key)}</em>;
      case 'del':
        return <del key={key}>{renderInlineTokens(ctx, (token as Tokens.Del).tokens, key)}</del>;
      case 'codespan':
        return (
          <code key={key} className="cag-inline-code">
            {decodeEntities((token as Tokens.Codespan).text)}
          </code>
        );
      case 'link': {
        const link = token as Tokens.Link;
        const href = link.href.trim();
        const citationMatch = CECILIA_MSG_HREF_RE.exec(href);
        if (citationMatch) {
          const peer: Peer = { scene: citationMatch[1] as Scene, uin: Number(citationMatch[2]) };
          const seq = Number(citationMatch[3]);
          const labelText = decodeEntities(link.text || `#${seq}`);
          return (
            <a
              key={key}
              href={`#cecilia-msg-${peer.scene}-${peer.uin}-${seq}`}
              className="cag-citation"
              title={`查看消息 #${seq}`}
              onClick={(event) => {
                event.preventDefault();
                openCitedMessage(ctx, peer, seq, event.metaKey || event.ctrlKey);
              }}
            >
              {labelText}
              <ArrowUpRight size={11} className="cag-citation-icon" aria-hidden="true" />
            </a>
          );
        }

        const label =
          link.tokens && link.tokens.length > 0
            ? renderInlineTokens(ctx, link.tokens, key)
            : decodeEntities(link.text || href);
        if (!isSafeHttpUrl(href)) {
          return <Fragment key={key}>{label}</Fragment>;
        }
        return (
          <a
            key={key}
            href={href}
            title={link.title ?? undefined}
            className="cag-link"
            onClick={(event) => {
              event.preventDefault();
              getCeciliaSdk().openExternalLink(href);
            }}
          >
            {label}
          </a>
        );
      }
      case 'image': {
        const img = token as Tokens.Image;
        const url = img.href.trim();
        if (!isSafeHttpUrl(url)) {
          return <Fragment key={key}>{img.text || '[图片]'}</Fragment>;
        }
        return (
          <button
            key={key}
            type="button"
            className="cag-md-image-btn"
            onClick={() => ctx.media.openImage({ url, summary: img.text || undefined })}
          >
            <img src={url} alt={img.text || ''} className="cag-md-image" loading="lazy" />
          </button>
        );
      }
      case 'html': {
        const html = (token as Tokens.HTML).text.trim();
        if (!html || /^<!--[\s\S]*-->$/.test(html)) return null;
        return <Fragment key={key}>{html}</Fragment>;
      }
      default:
        return 'raw' in token && typeof token.raw === 'string' ? <Fragment key={key}>{token.raw}</Fragment> : null;
    }
  });
}

function renderBlockTokens(ctx: RendererExtensionContext, tokens: readonly Token[], keyPrefix: string): ReactNode {
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${token.type}-${idx}`;

    switch (token.type) {
      case 'space':
        return null;

      case 'heading': {
        const heading = token as Tokens.Heading;
        const depth = Math.min(3, Math.max(1, heading.depth));
        return (
          <div key={key} className={`cag-md-h${depth}`}>
            {renderInlineTokens(ctx, heading.tokens, key)}
          </div>
        );
      }

      case 'paragraph': {
        const para = token as Tokens.Paragraph;
        return (
          <p key={key} className="cag-md-p">
            {renderInlineTokens(ctx, para.tokens, key)}
          </p>
        );
      }

      case 'text': {
        const t = token as Tokens.Text;
        return (
          <p key={key} className="cag-md-p">
            {t.tokens && t.tokens.length > 0 ? renderInlineTokens(ctx, t.tokens, key) : decodeEntities(t.text)}
          </p>
        );
      }

      case 'code': {
        const code = token as Tokens.Code;
        return <CodeBlock key={key} lang={code.lang ?? ''} content={code.text} />;
      }

      case 'blockquote': {
        const quote = token as Tokens.Blockquote;
        return (
          <blockquote key={key} className="cag-md-quote">
            {renderBlockTokens(ctx, quote.tokens, key)}
          </blockquote>
        );
      }

      case 'list': {
        const list = token as Tokens.List;
        const Tag = list.ordered ? 'ol' : 'ul';
        return (
          <Tag
            key={key}
            start={list.ordered && typeof list.start === 'number' && list.start !== 1 ? list.start : undefined}
            className={list.ordered ? 'cag-md-ol' : 'cag-md-ul'}
          >
            {list.items.map((item, itemIdx) => {
              const itemKey = `${key}-i-${itemIdx}`;
              const hasTask = Boolean(item.task);
              if (hasTask) {
                return (
                  <li key={itemKey} className="cag-md-task-item">
                    <span className="cag-md-task-icon" aria-hidden="true">
                      {item.checked ? <CheckSquare size={13} /> : <Square size={13} />}
                    </span>
                    <div className="cag-md-li-body">{renderBlockTokens(ctx, item.tokens, itemKey)}</div>
                  </li>
                );
              }
              return <li key={itemKey}>{renderBlockTokens(ctx, item.tokens, itemKey)}</li>;
            })}
          </Tag>
        );
      }

      case 'table': {
        const table = token as Tokens.Table;
        return (
          <div key={key} className="cag-md-table-wrap">
            <table className="cag-md-table">
              <thead>
                <tr>
                  {table.header.map((cell, ci) => {
                    const cellKey = `${key}-th-${ci}`;
                    const align = table.align[ci] ?? undefined;
                    return (
                      <th key={cellKey} style={align ? { textAlign: align } : undefined}>
                        {renderInlineTokens(ctx, cell.tokens, cellKey)}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {table.rows.map((row, ri) => {
                  const rowKey = `${key}-tr-${ri}`;
                  return (
                    <tr key={rowKey}>
                      {row.map((cell, ci) => {
                        const cellKey = `${rowKey}-td-${ci}`;
                        const align = table.align[ci] ?? undefined;
                        return (
                          <td key={cellKey} style={align ? { textAlign: align } : undefined}>
                            {renderInlineTokens(ctx, cell.tokens, cellKey)}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        );
      }

      case 'hr':
        return <hr key={key} className="cag-md-hr" />;

      case 'html': {
        const html = (token as Tokens.HTML).text.trim();
        if (!html || /^<!--[\s\S]*-->$/.test(html)) return null;
        return (
          <p key={key} className="cag-md-p">
            {html}
          </p>
        );
      }

      default:
        return 'raw' in token && typeof token.raw === 'string' && token.raw.trim() ? (
          <p key={key} className="cag-md-p">
            {token.raw}
          </p>
        ) : null;
    }
  });
}

export const MarkdownView = memo(function MarkdownView({ ctx, text, streaming }: MarkdownViewProps) {
  const prepared = useMemo(() => sanitizeStreamingMarkdown(text, streaming), [text, streaming]);
  const tokens = useMemo(() => {
    if (!prepared.trim()) return [];
    return markedParser.lexer(prepared);
  }, [prepared]);

  if (tokens.length === 0) return null;
  return <div className="cag-markdown">{renderBlockTokens(ctx, tokens, 'md')}</div>;
});
