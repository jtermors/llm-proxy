// Abacus RouteLLM adapter (optional fallback). Base URL and model come from env (see UNVERIFIED.md).
import type { Config, FallbackTrigger } from '../config';
import { classifyOpenAiCompatibleError } from '../fallback';
import type { ChatCompletionResponse, FetchLike, UpstreamChatRequest } from '../types';
import { fetchModelEntries, openChatCompletionStream, postChatCompletion } from './http';
import { NO_CAPABILITY_LIMITS, type LlmProvider } from './types';

/** Returns undefined when fallback is disabled, so it can never be called by accident. */
export function createRouteLlmProvider(config: Config, fetchImpl: FetchLike = globalThis.fetch): LlmProvider | undefined {
  const { enabled, apiKey, baseUrl, model } = config.routellm;
  if (!enabled || !apiKey || !baseUrl || !model) return undefined;
  return {
    name: 'routellm',
    async listModels() {
      const entries = await fetchModelEntries(baseUrl, apiKey, config.requestTimeoutMs, fetchImpl);
      return entries
        .filter((e) => typeof e.id === 'string' && e.id)
        .map((e) => ({ id: e.id as string, capabilities: NO_CAPABILITY_LIMITS, metadata: { owned_by: e.owned_by } }));
    },
    modelCapabilities: () => NO_CAPABILITY_LIMITS,
    chatCompletion(req: UpstreamChatRequest): Promise<ChatCompletionResponse> {
      return postChatCompletion(
        { provider: 'routellm', baseUrl, apiKey, timeoutMs: config.requestTimeoutMs, fetchImpl },
        // The fallback always uses the configured RouteLLM model, never a client- or 1min.ai-chosen ID.
        { ...req, model, max_tokens: Math.min(req.max_tokens, config.maxOutputTokens) },
      );
    },
    chatCompletionStream(req: UpstreamChatRequest): Promise<Response> {
      return openChatCompletionStream(
        { provider: 'routellm', baseUrl, apiKey, timeoutMs: config.requestTimeoutMs, fetchImpl },
        // The fallback always uses the configured RouteLLM model, never a client- or 1min.ai-chosen ID.
        { ...req, model, max_tokens: Math.min(req.max_tokens, config.maxOutputTokens) },
      );
    },
    classifyError: (err: unknown, enabled: readonly FallbackTrigger[]) => classifyOpenAiCompatibleError(err, enabled),
  };
}
