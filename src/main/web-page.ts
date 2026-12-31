import type { MainExtensionContext } from '@acidify/cecilia-plugin-sdk/main';
import { Readability } from '@mozilla/readability';
import ipaddr from 'ipaddr.js';
import { parseHTML } from 'linkedom';

import { lookup } from 'node:dns/promises';

const MAX_URL_CHARS = 8_192;
const PLAIN_TEXT_CONTENT_TYPES = new Set(['text/csv', 'text/markdown', 'text/plain']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BLOCKED_DNS_IP_RANGES = new Set([
  'unspecified',
  'broadcast',
  'multicast',
  'linkLocal',
  'loopback',
  'carrierGradeNat',
  'private',
  'reserved',
  'uniqueLocal',
  'ipv4Mapped',
  'rfc6145',
  'rfc6052',
  '6to4',
  'teredo',
]);

export interface WebPageOptions {
  timeoutMs: number;
  maxResponseBytes: number;
  maxContentLength: number;
  maxRedirects: number;
  signal?: AbortSignal;
}

export interface WebPageContent {
  url: string;
  title: string;
  contentType: string;
  totalChars: number;
  truncated: boolean;
  content: string;
}

type ContentKind = 'html' | 'json' | 'text' | 'xml';

function getContentKind(contentType: string): ContentKind | undefined {
  if (contentType === 'text/html' || contentType === 'application/xhtml+xml') {
    return 'html';
  }
  if (contentType === 'application/json' || (contentType.startsWith('application/') && contentType.endsWith('+json'))) {
    return 'json';
  }
  if (
    contentType === 'application/xml' ||
    contentType === 'text/xml' ||
    (contentType.startsWith('application/') && contentType.endsWith('+xml'))
  ) {
    return 'xml';
  }
  if (PLAIN_TEXT_CONTENT_TYPES.has(contentType)) {
    return 'text';
  }
  return undefined;
}

function assertPublicLiteralIp(address: string): void {
  const parsed = ipaddr.process(address);
  if (parsed.range() !== 'unicast') {
    throw new Error(`不允许访问非公网地址：${address}`);
  }
}

function assertResolvedDnsAddress(address: string): void {
  const parsed = ipaddr.process(address);
  const range = parsed.range();
  // Allow unicast and proxy Fake-IP (`benchmarking`, 198.18.0.0/15) resolved by local TUN proxies,
  // while strictly blocking loopback, private LAN, link-local, ULA, CGNAT, and multicast ranges.
  if (range !== 'unicast' && (range !== 'benchmarking' || BLOCKED_DNS_IP_RANGES.has(range))) {
    throw new Error(`不允许访问非公网地址：${address}`);
  }
}

function parseWebPageUrl(input: string): URL {
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > MAX_URL_CHARS) {
    throw new Error('无效的网页链接长度');
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`无效的网页链接：${trimmed}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('只允许访问 HTTP 或 HTTPS 网页');
  }
  if (url.username || url.password) {
    throw new Error('网页 URL 不能包含用户名或密码');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    throw new Error('网页 URL 缺少域名');
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`不允许访问本地或内网地址：${host}`);
  }
  if (ipaddr.isValid(host)) {
    assertPublicLiteralIp(host);
  }
  return url;
}

async function assertSafeTargetHost(url: URL): Promise<void> {
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (ipaddr.isValid(hostname)) {
    assertPublicLiteralIp(hostname);
    return;
  }

  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    // Let proxy-aware `ctx.net.fetch` handle domains resolved remotely by a configured HTTP/SOCKS proxy.
    return;
  }

  for (const { address } of addresses) {
    assertResolvedDnsAddress(address);
  }
}

async function readLimitedBody(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array> {
  if (!body) {
    return new Uint8Array();
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > maxBytes) {
        throw new Error(`网页响应超过 ${maxBytes} 字节限制。`);
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function sniffHtmlMetaCharset(body: Uint8Array): string | undefined {
  const head = new TextDecoder('latin1').decode(body.subarray(0, Math.min(body.byteLength, 2048)));
  const direct = /<meta\b[^>]*charset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)/i.exec(head);
  return direct?.[1];
}

function decodeBody(body: Uint8Array, contentTypeHeader: string, kind: ContentKind): string {
  const headerCharset = /charset\s*=\s*["']?([^;\s"']+)/i.exec(contentTypeHeader)?.[1];
  const charset = headerCharset ?? (kind === 'html' ? sniffHtmlMetaCharset(body) : undefined) ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}

function normalizeExtractedText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractWebPageContent(
  text: string,
  url: URL,
  contentType: string,
  maxContentLength: number,
): WebPageContent {
  const kind = getContentKind(contentType);
  if (!kind) {
    throw new Error(`不支持网页内容类型：${contentType || '未知'}`);
  }

  let title = url.hostname;
  let rawContent: string;
  if (kind === 'html') {
    const { document } = parseHTML(text);
    const article = new Readability(document as unknown as ConstructorParameters<typeof Readability>[0], {
      maxElemsToParse: 100_000,
    }).parse();
    title = article?.title?.trim() || document.title?.trim() || title;
    rawContent = article?.textContent || document.body?.textContent || '';
  } else if (kind === 'json') {
    try {
      rawContent = JSON.stringify(JSON.parse(text));
    } catch {
      throw new Error('网页返回的 JSON 内容无效');
    }
  } else {
    // XML remains plain text so DTDs and external entities are never evaluated.
    rawContent = text;
  }

  const normalized = kind === 'html' ? normalizeExtractedText(rawContent) : rawContent.trim();
  if (!normalized) {
    throw new Error('网页中没有可读取的文本内容。');
  }

  const totalChars = normalized.length;
  const truncated = totalChars > maxContentLength;
  const content = truncated ? normalized.slice(0, maxContentLength) : normalized;
  return { url: url.href, title, contentType, totalChars, truncated, content };
}

export async function fetchWebPage(
  ctx: MainExtensionContext,
  input: string,
  options: WebPageOptions,
): Promise<WebPageContent> {
  let url = parseWebPageUrl(input);
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const combinedSignal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  for (let redirectCount = 0; redirectCount <= options.maxRedirects; redirectCount += 1) {
    await assertSafeTargetHost(url);

    const response = await ctx.net.fetch(url.href, {
      method: 'GET',
      redirect: 'manual',
      signal: combinedSignal,
      headers: {
        Accept:
          'text/html,application/xhtml+xml,application/json,application/xml,text/xml,text/plain,text/markdown,text/csv;q=0.9',
        'User-Agent': ctx.userAgent,
      },
    });

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (!location) {
        throw new Error(`网页返回 ${response.status}，但没有提供重定向地址。`);
      }
      if (redirectCount === options.maxRedirects) {
        throw new Error(`网页重定向次数超过 ${options.maxRedirects} 次限制。`);
      }
      url = parseWebPageUrl(new URL(location, url).href);
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`网页请求失败：HTTP ${response.status}`);
    }

    const contentTypeHeader = response.headers.get('content-type') ?? 'text/html';
    const contentType = contentTypeHeader.split(';', 1)[0].trim().toLowerCase();
    const kind = getContentKind(contentType);
    if (!kind) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`不支持网页内容类型：${contentType || '未知'}`);
    }

    const contentLength = Number(response.headers.get('content-length'));
    if (
      !response.headers.has('content-encoding') &&
      Number.isFinite(contentLength) &&
      contentLength > options.maxResponseBytes
    ) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`网页响应超过 ${options.maxResponseBytes} 字节限制。`);
    }

    const body = await readLimitedBody(response.body, options.maxResponseBytes);
    const text = decodeBody(body, contentTypeHeader, kind);
    return extractWebPageContent(text, url, contentType, options.maxContentLength);
  }

  throw new Error('网页抓取未能完成。');
}
