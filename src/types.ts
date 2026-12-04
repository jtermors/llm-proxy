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
  /** Includes reasoning tokens on 1min.ai (documented). */
  completion_tokens?: number;
  total_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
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

/**
 * Why a model got its position. Never claims "cheapest" or "unlimited" on its own:
 * - included_admin_verified: listed in INCLUDED_MODELS by the admin after checking account terms.
 * - price_estimate: ranked by input+capped-output price from /models (only when every candidate is priced).
 * - admin_preference_order: manual MODEL_PREFERENCE_ORDER / allowlist order (no price claim).
 */
export type SelectionReason = 'included_admin_verified' | 'price_estimate' | 'admin_preference_order';

export interface ResolvedModel {
  id: string;
  /** Input price per token (as exposed by /models) if present, else undefined. */
  inputCost?: number;
  /** Output price per token (as exposed by /models) if present, else undefined. */
  outputCost?: number;
  /** Estimated cost for a reference request (input tokens + MAX_OUTPUT_TOKENS), only when both prices exist. */
  estimatedCost?: number;
  rankReason: SelectionReason;
}

export interface ResolvedModels {
  models: ResolvedModel[];
  defaultModel: string | undefined;
  /** Why the default model was chosen (DEFAULT_MODEL config, or the rank reason of the first model). */
  defaultReason?: SelectionReason | 'default_model_config';
  /** True only when (part of) the order was determined by price. */
  pricingUsed: boolean;
  /** How the order was determined, for logs and /v1/models. */
  ordering: 'preference' | 'price' | 'included>preference' | 'included>price';
  /** Why price sorting was not applied (if requested but impossible). */
  pricingNote?: string;
  missingFromApi: string[];
  fetchedAt: number;
}
