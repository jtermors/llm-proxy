// Shared non-streaming OpenAI-compatible chat completion call. Single attempt, no retries.
import { ProviderError } from '../fallback';
import type { ChatCompletionResponse, FetchLike, ProviderName, UpstreamChatRequest } from '../types';

const MAX_ERROR_BODY_CHARS = 2000;

export interface HttpCallOptions {
  provider: ProviderName;
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  fetchImpl: FetchLike;
}

function isAbortError(e: unknown): boolean {
  return e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError');
}

export async function postChatCompletion(opts: HttpCallOptions, body: UpstreamChatRequest): Promise<ChatCompletionResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    let res: Response;
    try {
      res = await opts.fetchImpl(`${opts.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${opts.apiKey}`,
        },
        // Streaming is not supported yet; force it off regardless of the incoming request.
        body: JSON.stringify({ ...body, stream: false }),
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (e) {
      throw new ProviderError(opts.provider, isAbortError(e) ? 'timeout' : 'network');
    }

    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      // Headers arrived but the body did not complete (aborted/broken connection): never retried elsewhere.
      throw new ProviderError(opts.provider, isAbortError(e) ? 'timeout' : 'stream_incomplete', res.status, undefined, true);
    }

    if (!res.ok) {
      throw new ProviderError(opts.provider, 'http', res.status, text.slice(0, MAX_ERROR_BODY_CHARS));
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ProviderError(opts.provider, 'invalid_response', res.status);
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { choices?: unknown }).choices)) {
      throw new ProviderError(opts.provider, 'invalid_response', res.status);
    }
    return parsed as ChatCompletionResponse;
  } finally {
    clearTimeout(timer);
  }
}

export class ModelDiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelDiscoveryError';
  }
}

/**
 * Fetches the raw model list from an OpenAI-compatible GET /models (one read-only request, no retries).
 * Never includes the key in thrown messages.
 */
export async function fetchModelEntries(
  baseUrl: string,
  apiKey: string,
  timeoutMs: number,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<Array<Record<string, unknown>>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let payload: unknown;
  try {
    const res = await fetchImpl(`${baseUrl}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: controller.signal,
      redirect: 'error',
    });
    if (!res.ok) throw new ModelDiscoveryError(`GET /models gaf HTTP ${res.status}`);
    payload = await res.json();
  } catch (e) {
    if (e instanceof ModelDiscoveryError) throw e;
    throw new ModelDiscoveryError('GET /models mislukt (netwerkfout, time-out of ongeldige JSON)');
  } finally {
    clearTimeout(timer);
  }

  // OpenAI shape is { data: [...] }; also accept a bare array or { models: [...] }.
  const p = payload as Record<string, unknown> | unknown[];
  const list = Array.isArray(p) ? p : Array.isArray(p?.data) ? p.data : Array.isArray(p?.models) ? p.models : undefined;
  if (!list) throw new ModelDiscoveryError('GET /models gaf een onverwacht formaat');
  return list.filter((e): e is Record<string, unknown> => !!e && typeof e === 'object');
}

/**
 * Opens an OpenAI-compatible streaming (SSE) chat completion. Single attempt, no retries.
 * Returns the raw upstream Response (status 2xx, body present) so the caller can pipe `res.body`
 * straight to the client. Throws a ProviderError BEFORE any bytes reach the client when the upstream
 * rejects the request (non-2xx, with the error body) or the connection fails — so the caller can still
 * send a JSON error or fall back. The connection-establishment timeout is cleared once the response
 * headers arrive; the open stream itself is then bounded by the upstream, not by this timer.
 */
export async function openChatCompletionStream(opts: HttpCallOptions, body: UpstreamChatRequest): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    let res: Response;
    try {
      res = await opts.fetchImpl(`${opts.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          Authorization: `Bearer ${opts.apiKey}`,
        },
        body: JSON.stringify({ ...body, stream: true }),
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (e) {
      throw new ProviderError(opts.provider, isAbortError(e) ? 'timeout' : 'network');
    }

    if (!res.ok) {
      let text = '';
      try {
        text = await res.text();
      } catch {
        /* ignore: we only need a best-effort error body */
      }
      throw new ProviderError(opts.provider, 'http', res.status, text.slice(0, MAX_ERROR_BODY_CHARS));
    }
    if (!res.body) {
      throw new ProviderError(opts.provider, 'invalid_response', res.status);
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}
