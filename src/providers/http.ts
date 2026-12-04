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

/* TODO(streaming): SSE support.
 * - Forward `data:` chunks as they arrive.
 * - Only treat the stream as complete when `data: [DONE]` is received; otherwise raise
 *   ProviderError(kind 'stream_incomplete', responseStarted=true) — never fall back once bytes were sent.
 * - 1min.ai documents SSE with a final `data: [DONE]`; a stream without it must be treated as incomplete. */
