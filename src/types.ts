// Shared types for the LLM router.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool' | 'developer';
  content: string | unknown[];
  name?: string;
  tool_call_id?: string;
}

/** Sanitised request body that is actually sent upstream (whitelisted fields only). */
export interface UpstreamChatRequest {
  model: string;
  messages: ChatMessage[];
  max_tokens: number;
  temperature?: number;
  top_p?: number;
  stop?: string | string[];
  presence_penalty?: number;
  frequency_penalty?: number;
  user?: string;
  stream?: false;
}

export interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface ChatCompletionResponse {
  id?: string;
  object?: string;
  model?: string;
  choices: unknown[];
  usage?: Usage;
  [key: string]: unknown;
}

export type ProviderName = 'onemin' | 'routellm';

export interface ChatProvider {
  readonly name: ProviderName;
  chatCompletion(req: UpstreamChatRequest): Promise<ChatCompletionResponse>;
}

export interface ResolvedModel {
  id: string;
  /** Input price per token (normalised) if the provider exposed pricing, else undefined. */
  inputCost?: number;
}

export interface ResolvedModels {
  models: ResolvedModel[];
  defaultModel: string | undefined;
  /** True only when models were actually ordered by price (PRICE_SORT on + every model priced). */
  pricingUsed: boolean;
  /** How the order was determined, for logs and /v1/models. */
  ordering: 'price' | 'allowlist';
  /** Why price sorting was not applied (if requested but impossible). */
  pricingNote?: string;
  missingFromApi: string[];
  fetchedAt: number;
}
