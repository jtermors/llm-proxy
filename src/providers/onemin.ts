// 1min.ai adapter (primary provider). API key comes only from config/env, never from the client request.
import type { Config, FallbackTrigger } from '../config';
import { classifyOpenAiCompatibleError } from '../fallback';
import type { ChatCompletionResponse, FetchLike, UpstreamChatRequest } from '../types';
import { fetchModelEntries, openChatCompletionStream, postChatCompletion } from './http';
import { NO_CAPABILITY_LIMITS, SAMPLING_PARAMS, type LlmProvider, type ModelCapabilities } from './types';

/**
 * 1min.ai documents (checked 2026-12-05) that DeepSeek- and GLM-family models reject temperature, top_p, stop,
 * presence_penalty and frequency_penalty with HTTP 400. The router strips them (and reports it) instead of
 * forwarding a request that is known to fail.
 */
const NO_SAMPLING_FAMILY = /^(deepseek|glm)/i;

export function oneMinModelCapabilities(modelId: string): ModelCapabilities {
  return NO_SAMPLING_FAMILY.test(modelId) ? { unsupportedParams: [...SAMPLING_PARAMS], source: 'provider_docs' } : NO_CAPABILITY_LIMITS;
}

export function createOneMinProvider(config: Config, fetchImpl: FetchLike = globalThis.fetch): LlmProvider {
  const { apiKey, baseUrl } = config.onemin;
  return {
    name: 'onemin',
    async listModels() {
      const entries = await fetchModelEntries(baseUrl, apiKey, config.requestTimeoutMs, fetchImpl);
      return entries
        .filter((e) => typeof e.id === 'string' && e.id)
        .map((e) => ({
          id: e.id as string,
          capabilities: oneMinModelCapabilities(e.id as string),
          metadata: { owned_by: e.owned_by, created: e.created },
        }));
    },
    modelCapabilities: oneMinModelCapabilities,
    chatCompletion(req: UpstreamChatRequest): Promise<ChatCompletionResponse> {
      return postChatCompletion(
        { provider: 'onemin', baseUrl, apiKey, timeoutMs: config.requestTimeoutMs, fetchImpl },
        { ...req, max_tokens: Math.min(req.max_tokens, config.maxOutputTokens) },
      );
    },
    chatCompletionStream(req: UpstreamChatRequest): Promise<Response> {
      return openChatCompletionStream(
        { provider: 'onemin', baseUrl, apiKey, timeoutMs: config.requestTimeoutMs, fetchImpl },
        { ...req, max_tokens: Math.min(req.max_tokens, config.maxOutputTokens) },
      );
    },
    classifyError: (err: unknown, enabled: readonly FallbackTrigger[]) => classifyOpenAiCompatibleError(err, enabled),
  };
}
