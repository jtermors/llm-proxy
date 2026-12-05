// Provider adapter contract. Small and explicit on purpose: every provider is one file implementing this interface.
import type { FallbackTrigger } from '../config';
import type { ErrorCategory } from '../fallback';
import type { ChatCompletionResponse, UpstreamChatRequest } from '../types';

/** Provider-neutral error classes. Detailed categories are kept as metadata (`category`). */
export type ProviderErrorClass =
  | 'auth_config'
  | 'invalid_request'
  | 'insufficient_credits'
  | 'rate_limited'
  | 'provider_unavailable'
  | 'timeout_network'
  | 'unknown';

/** Sampling parameters that some upstream models reject. */
export const SAMPLING_PARAMS = ['temperature', 'top_p', 'stop', 'presence_penalty', 'frequency_penalty'] as const;
export type SamplingParam = (typeof SAMPLING_PARAMS)[number];

export interface ModelCapabilities {
  /** Parameters the router strips before forwarding, because the provider rejects them for this model. */
  unsupportedParams: SamplingParam[];
  /** Where this knowledge comes from ('provider_docs' = documentation, not the API). */
  source: 'provider_docs' | 'none';
}

export interface ProviderModel {
  id: string;
  capabilities: ModelCapabilities;
  /** Provider-specific raw fields, explicitly named. Never used for routing decisions. */
  metadata?: Record<string, unknown>;
}

export interface ClassifiedProviderError {
  errorClass: ProviderErrorClass;
  /** Detailed category (metadata). */
  category: ErrorCategory;
  /** Fallback trigger this failure matches, if any. */
  trigger?: FallbackTrigger;
  /** True only when the trigger matches AND is enabled in config. */
  fallbackEligible: boolean;
  reason: string;
  metadata: { upstream_status?: number; upstream_error_code?: string };
}

export interface LlmProvider {
  readonly name: string;
  /** Model IDs (+ capabilities where known). One read-only request; no retries. */
  listModels(): Promise<ProviderModel[]>;
  /** Static capability lookup for a model ID (used before forwarding). */
  modelCapabilities(modelId: string): ModelCapabilities;
  /** Non-streaming chat completion in the shared OpenAI Chat Completions subset. Single attempt. */
  chatCompletion(request: UpstreamChatRequest): Promise<ChatCompletionResponse>;
  /**
   * Streaming chat completion (OpenAI-compatible SSE). Resolves to the raw upstream Response once the
   * headers have arrived and the status is 2xx, so the caller can pipe its body straight through.
   * Throws a ProviderError BEFORE any bytes are sent when the upstream rejects the request or the
   * connection fails, allowing the caller to return a normal JSON error / fall back. Single attempt.
   */
  chatCompletionStream(request: UpstreamChatRequest): Promise<Response>;
  classifyError(error: unknown, enabledTriggers: readonly FallbackTrigger[]): ClassifiedProviderError;
  /**
   * Optional, only for providers that expose reliable, machine-readable pricing / entitlements.
   * Not implemented by 1min.ai (its /models has no price fields, observed 2026-12-04 UTC) nor by RouteLLM
   * (pricing fields were only seen with a platform key, not confirmed for the user's account).
   */
  getPricing?(): Promise<unknown>;
  getEntitlements?(): Promise<unknown>;
}

export const NO_CAPABILITY_LIMITS: ModelCapabilities = { unsupportedParams: [], source: 'none' };
