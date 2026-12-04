// 1min.ai client (primary provider). API key comes only from config/env, never from the client request.
import type { Config } from '../config';
import type { ChatCompletionResponse, ChatProvider, FetchLike, UpstreamChatRequest } from '../types';
import { postChatCompletion } from './http';

export function createOneMinProvider(config: Config, fetchImpl: FetchLike = globalThis.fetch): ChatProvider {
  return {
    name: 'onemin',
    chatCompletion(req: UpstreamChatRequest): Promise<ChatCompletionResponse> {
      return postChatCompletion(
        {
          provider: 'onemin',
          baseUrl: config.onemin.baseUrl,
          apiKey: config.onemin.apiKey,
          timeoutMs: config.requestTimeoutMs,
          fetchImpl,
        },
        { ...req, max_tokens: Math.min(req.max_tokens, config.maxOutputTokens) },
      );
    },
  };
}
