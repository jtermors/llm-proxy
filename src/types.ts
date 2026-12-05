// Shared types for the LLM router.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool' | 'developer';
  // string, OpenAI multimodal content-part array, or null (an assistant turn that only carries tool_calls).
  content: string | unknown[] | null;
  name?: string;
  tool_call_id?: string;
  /** Assistant tool/function-call requests, forwarded verbatim (OpenAI-compatible). */
  tool_calls?: unknown[];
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
  stream?: boolean;
  /** OpenAI tool/function-calling definitions, forwarded verbatim. */
  tools?: unknown[];
  /** 'none' | 'auto' | 'required' | { type:'function', function:{name} }, forwarded verbatim. */
  tool_choice?: unknown;
  /** Structured-output / JSON-mode directive, forwarded verbatim. */
  response_format?: unknown;
  /** Whether the model may emit tool calls in parallel, forwarded verbatim. */
  parallel_tool_calls?: boolean;
  /** Reasoning effort for OpenAI reasoning models (gpt-5/o3). Forwarded only to reasoning-capable models; stripped otherwise. */
  reasoning_effort?: 'minimal' | 'low' | 'medium' | 'high';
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

/** Provider identifier (adapter name), e.g. 'onemin' or 'routellm'. */
export type ProviderName = string;

/**
 * Why a model was chosen / got its position. Never claims "cheapest" or "unlimited" on its own:
 * - included_manual: listed in INCLUDED_MODELS by the administrator (checked on INCLUDED_MODELS_CHECKED_AT).
 * - verified_price: ranked by admin-verified prices (MODEL_PRICES with unit, source and check date).
 * - admin_preference: manual MODEL_PREFERENCE_ORDER / allowlist order (no price claim).
 * - task_preference: first available model from TASK_PREFERENCE_<TASK> (selected via X-Router-Task).
 * - default_model_config: DEFAULT_MODEL.
 * - client_requested: the client named an allowed model.
 */
export type SelectionReason =
  | 'included_manual'
  | 'verified_price'
  | 'admin_preference'
  | 'task_preference'
  | 'default_model_config'
  | 'client_requested';

/** Internal schema for admin-verified prices. All prices share one unit. */
export interface VerifiedPrices {
  unit: string;
  source: string;
  /** ISO date (YYYY-MM-DD) on which the administrator checked the prices. */
  checkedAt: string;
  prices: Record<string, { input: number; output: number }>;
}

export interface ResolvedModel {
  id: string;
  /** Effective output limit for this model (per-model limit capped by MAX_OUTPUT_TOKENS). */
  maxOutputTokens: number;
  inputPrice?: number;
  outputPrice?: number;
  /** Estimated cost (input × PRICE_ESTIMATE_INPUT_TOKENS + output × maxOutputTokens) in the verified unit. */
  estimatedCost?: number;
  rankReason: Extract<SelectionReason, 'included_manual' | 'verified_price' | 'admin_preference'>;
}

export interface ResolvedModels {
  models: ResolvedModel[];
  defaultModel: string | undefined;
  defaultReason?: SelectionReason;
  /** True only when (part of) the order was determined by verified prices. */
  pricingUsed: boolean;
  ordering: 'preference' | 'price' | 'included>preference' | 'included>price';
  /** Why price sorting was not applied (if requested but impossible). */
  pricingNote?: string;
  missingFromApi: string[];
  fetchedAt: number;
}
