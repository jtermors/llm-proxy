// Abacus RouteLLM client (optional fallback). Base URL and model are placeholders from env (see UNVERIFIED.md).
import type { Config } from '../config';
import type { ChatCompletionResponse, ChatProvider, FetchLike, UpstreamChatRequest } from '../types';
import { postChatCompletion } from './http';

/** Returns undefined when fallback is disabled, so it can never be called by accident. */
export function createRouteLlmProvider(config: Config, fetchImpl: FetchLike = globalThis.fetch): ChatProvider | undefined {
  const { enabled, apiKey, baseUrl, model } = config.routellm;
  if (!enabled || !apiKey || !baseUrl || !model) return undefined;
  return {
    name: 'routellm',
    chatCompletion(req: UpstreamChatRequest): Promise<ChatCompletionResponse> {
      return postChatCompletion(
        { provider: 'routellm', baseUrl, apiKey, timeoutMs: config.requestTimeoutMs, fetchImpl },
        // The fallback always uses the configured RouteLLM model, not the 1min.ai model ID.
        { ...req, model, max_tokens: Math.min(req.max_tokens, config.maxOutputTokens) },
      );
    },
  };
}
