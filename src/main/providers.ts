import type { MainExtensionContext } from '@acidify/cecilia-plugin-sdk/main';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';

import { PROVIDER_DEFAULT_BASE_URLS, type ProviderConfig, type ProviderKind } from '../types.ts';

/**
 * Adapts Cecilia's proxy-aware `ctx.net.fetch` to the standard Fetch API expected by `@ai-sdk/*`.
 */
export function createSdkFetch(ctx: MainExtensionContext): typeof fetch {
  const sdkFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (typeof input === 'string') {
      return ctx.net.fetch(input, init);
    }
    if (input instanceof URL) {
      return ctx.net.fetch(input.toString(), init);
    }
    const headers = new Headers(input.headers);
    if (init?.headers) {
      for (const [key, value] of new Headers(init.headers).entries()) {
        headers.set(key, value);
      }
    }
    return ctx.net.fetch(input.url, {
      method: init?.method ?? input.method,
      headers,
      body: init?.body ?? (input.body as BodyInit | null | undefined),
      signal: init?.signal ?? input.signal,
    });
  };
  return sdkFetch as typeof fetch;
}

export interface ResolvedModelOptions {
  kind: ProviderKind;
  name: string;
  baseUrl: string;
  apiKey?: string;
  modelId: string;
}

/**
 * Instantiates a Vercel AI SDK LanguageModel for one of the four supported provider protocols:
 * - `openai`: OpenAI Responses API (`createOpenAI(...).responses(modelId)`)
 * - `openai-compatible`: OpenAI Chat Completions compatible API
 * - `anthropic`: Anthropic Messages API
 * - `google`: Google Generative AI (Gemini) API
 */
export function createLanguageModel(ctx: MainExtensionContext, options: ResolvedModelOptions): LanguageModel {
  const sdkFetch = createSdkFetch(ctx);
  const baseURL = options.baseUrl.trim().replace(/\/+$/, '') || PROVIDER_DEFAULT_BASE_URLS[options.kind];
  const apiKey = options.apiKey?.trim() || undefined;
  const modelId = options.modelId.trim();

  if (!modelId) {
    throw new Error('未指定模型名称');
  }

  switch (options.kind) {
    case 'openai': {
      const provider = createOpenAI({
        apiKey: apiKey ?? '',
        baseURL,
        fetch: sdkFetch,
      });
      return provider.responses(modelId);
    }
    case 'openai-compatible': {
      const provider = createOpenAICompatible({
        name: options.name || 'openai-compatible',
        apiKey,
        baseURL,
        includeUsage: true,
        supportsMultiPartToolContent: true,
        fetch: sdkFetch,
      });
      return provider.chatModel(modelId);
    }
    case 'anthropic': {
      const provider = createAnthropic({
        apiKey: apiKey ?? '',
        baseURL,
        fetch: sdkFetch,
      });
      return provider(modelId);
    }
    case 'google': {
      const provider = createGoogleGenerativeAI({
        apiKey: apiKey ?? '',
        baseURL,
        fetch: sdkFetch,
      });
      return provider(modelId);
    }
    case 'acp':
      throw new Error('ACP 供应商通过本地 Harness 进程运行，不使用 HTTP 模型接口');
  }
}

/**
 * Fetches available model IDs from the provider's native `/models` endpoint through `ctx.net.fetch`.
 */
export async function fetchProviderModels(
  ctx: MainExtensionContext,
  options: Pick<ProviderConfig, 'kind' | 'baseUrl'> & { apiKey?: string },
  signal?: AbortSignal,
): Promise<string[]> {
  const baseUrl = options.baseUrl.trim().replace(/\/+$/, '') || PROVIDER_DEFAULT_BASE_URLS[options.kind];
  const apiKey = options.apiKey?.trim();

  let url = `${baseUrl}/models`;
  const headers: Record<string, string> = { Accept: 'application/json' };

  switch (options.kind) {
    case 'openai':
    case 'openai-compatible':
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      break;
    case 'anthropic':
      if (apiKey) headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
      break;
    case 'google':
      if (apiKey) {
        headers['x-goog-api-key'] = apiKey;
      }
      url = `${baseUrl}/models?pageSize=100`;
      break;
    case 'acp':
      throw new Error('请使用 ACP 探测拉取本地 Harness 模型');
  }

  const response = await ctx.net.fetch(url, { method: 'GET', headers, signal });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`拉取模型列表失败（HTTP ${response.status}）${body ? `：${body.slice(0, 160)}` : ''}`);
  }

  const json = (await response.json()) as Record<string, unknown>;
  const ids: string[] = [];

  if (options.kind === 'google' && Array.isArray(json.models)) {
    for (const entry of json.models) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as { name?: unknown; supportedGenerationMethods?: unknown };
      if (typeof item.name !== 'string') continue;
      if (
        Array.isArray(item.supportedGenerationMethods) &&
        !item.supportedGenerationMethods.includes('generateContent')
      ) {
        continue;
      }
      ids.push(item.name.replace(/^models\//, ''));
    }
  } else if (Array.isArray(json.data)) {
    for (const entry of json.data) {
      if (!entry || typeof entry !== 'object') continue;
      const id = (entry as { id?: unknown }).id;
      if (typeof id === 'string' && id.trim()) ids.push(id.trim());
    }
  } else if (Array.isArray(json.models)) {
    for (const entry of json.models) {
      if (typeof entry === 'string' && entry.trim()) {
        ids.push(entry.trim());
      } else if (entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string') {
        ids.push((entry as { id: string }).id.trim());
      }
    }
  }

  return Array.from(new Set(ids)).sort((a, b) => a.localeCompare(b));
}
