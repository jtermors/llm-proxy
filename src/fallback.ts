// Error classification and fallback eligibility.
import { VERIFIED_FALLBACK_TRIGGERS, type FallbackTrigger } from './config';
import type { Logger } from './logger';
import type { ClassifiedProviderError, ProviderErrorClass } from './providers/types';
import type { ProviderName } from './types';

export type ProviderErrorKind =
  | 'http' // upstream answered with a non-2xx status
  | 'timeout' // request aborted by our timeout (upstream may still have processed/charged it)
  | 'network' // connection-level failure (DNS, reset, ...)
  | 'invalid_response' // 2xx but body is not a valid chat completion
  | 'stream_incomplete'; // response body started but did not complete

export class ProviderError extends Error {
  constructor(
    public readonly provider: ProviderName,
    public readonly kind: ProviderErrorKind,
    public readonly status?: number,
    /** Raw upstream body (truncated). Used for classification only, never returned to clients. */
    public readonly body?: string,
    /** True if any response bytes were already received (relevant for streaming). */
    public readonly responseStarted = false,
  ) {
    super(`${provider}: ${kind}${status ? ` ${status}` : ''}`);
    this.name = 'ProviderError';
  }
}

export type ErrorCategory =
  | 'insufficient_credits'
  | 'provider_unavailable'
  | 'rate_limited'
  | 'bad_request'
  | 'auth_error'
  | 'forbidden'
  | 'unprocessable'
  | 'client_error'
  | 'upstream_error'
  | 'timeout'
  | 'network_error'
  | 'invalid_response'
  | 'stream_incomplete';

export interface Classification {
  category: ErrorCategory;
  /** The fallback trigger this failure matches (if any). Eligibility also needs the trigger to be enabled. */
  trigger?: FallbackTrigger;
  eligible: boolean;
  reason: string;
}

const CREDIT_PATTERN = /insufficient|credit|quota|balance/i;

/** Reads `error.code` from an OpenAI-style error body ({ error: { code } }); undefined if not parseable. */
export function upstreamErrorCode(body: string | undefined): string | undefined {
  if (!body) return undefined;
  try {
    const code = (JSON.parse(body) as { error?: { code?: unknown } })?.error?.code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Classifies a provider failure. Fallback is allowed ONLY when the failure matches a trigger AND that trigger is
 * enabled (default: only `insufficient_quota`, the one condition 1min.ai documents). Timeouts, network errors,
 * invalid/incomplete responses, 400/401/403/422, other 4xx and 500 never trigger a second paid generation.
 */
export function classifyError(err: unknown, enabled: readonly FallbackTrigger[] = VERIFIED_FALLBACK_TRIGGERS): Classification {
  if (!(err instanceof ProviderError)) {
    return { category: 'upstream_error', eligible: false, reason: 'onbekende fout, geen fallback' };
  }

  switch (err.kind) {
    case 'timeout':
      // A timed-out request may already have been processed and billed: never fall back.
      return { category: 'timeout', eligible: false, reason: 'time-out: mogelijk al verwerkt/gefactureerd, geen fallback' };
    case 'stream_incomplete':
      return { category: 'stream_incomplete', eligible: false, reason: 'antwoord zonder volledige afronding: onvolledig, geen fallback' };
    case 'invalid_response':
      return { category: 'invalid_response', eligible: false, reason: 'ongeldig 2xx-antwoord: mogelijk gefactureerd, geen fallback' };
    case 'network':
      // Conservative: we cannot prove the request never reached the provider.
      return { category: 'network_error', eligible: false, reason: 'netwerkfout: status onbekend, geen fallback' };
    case 'http':
      break;
  }

  if (err.responseStarted) {
    return { category: 'stream_incomplete', eligible: false, reason: 'antwoord was al gestart, geen fallback' };
  }

  const status = err.status ?? 0;
  const body = err.body ?? '';
  const withTrigger = (category: ErrorCategory, trigger: FallbackTrigger, reason: string): Classification => {
    const on = enabled.includes(trigger);
    return { category, trigger, eligible: on, reason: `${reason}${on ? '' : ` (trigger '${trigger}' staat uit, geen fallback)`}` };
  };

  if (status === 429) {
    if (upstreamErrorCode(body) === 'insufficient_quota') {
      return withTrigger('insufficient_credits', 'insufficient_quota', 'HTTP 429 insufficient_quota (gedocumenteerd door 1min.ai)');
    }
    if (CREDIT_PATTERN.test(body)) {
      return withTrigger('insufficient_credits', 'quota_text_429', 'HTTP 429 met tegoed/quota-tekst maar zonder code (niet gedocumenteerd)');
    }
    return { category: 'rate_limited', eligible: false, reason: 'HTTP 429 zonder tegoed-melding (rate limit), geen fallback' };
  }
  if (status === 402) return withTrigger('insufficient_credits', 'http_402', 'HTTP 402 (niet gedocumenteerd door 1min.ai)');
  if (status === 502 || status === 503 || status === 504) {
    return withTrigger('provider_unavailable', 'gateway_5xx', `HTTP ${status} (niet gedocumenteerd als tijdelijke storing)`);
  }
  if (status === 400) return { category: 'bad_request', eligible: false, reason: 'HTTP 400: ongeldige aanvraag, geen fallback' };
  if (status === 401) return { category: 'auth_error', eligible: false, reason: 'HTTP 401: authenticatiefout, geen fallback' };
  if (status === 403) return { category: 'forbidden', eligible: false, reason: 'HTTP 403: geen toegang, geen fallback' };
  if (status === 422) return { category: 'unprocessable', eligible: false, reason: 'HTTP 422: onverwerkbare aanvraag, geen fallback' };
  if (status >= 400 && status < 500) return { category: 'client_error', eligible: false, reason: `HTTP ${status}: clientfout, geen fallback` };
  return { category: 'upstream_error', eligible: false, reason: `HTTP ${status}: geen fallback` };
}

/** Maps a detailed category onto the provider-neutral error class. */
export function toErrorClass(category: ErrorCategory): ProviderErrorClass {
  switch (category) {
    case 'auth_error':
    case 'forbidden':
      return 'auth_config';
    case 'bad_request':
    case 'unprocessable':
    case 'client_error':
      return 'invalid_request';
    case 'insufficient_credits':
      return 'insufficient_credits';
    case 'rate_limited':
      return 'rate_limited';
    case 'provider_unavailable':
      return 'provider_unavailable';
    case 'timeout':
    case 'network_error':
      return 'timeout_network';
    default:
      return 'unknown';
  }
}

/** Shared classifier for OpenAI-compatible providers, in the adapter's return shape. */
export function classifyOpenAiCompatibleError(err: unknown, enabled: readonly FallbackTrigger[]): ClassifiedProviderError {
  const c = classifyError(err, enabled);
  const pe = err instanceof ProviderError ? err : undefined;
  return {
    errorClass: toErrorClass(c.category),
    category: c.category,
    trigger: c.trigger,
    fallbackEligible: c.eligible,
    reason: c.reason,
    metadata: { upstream_status: pe?.status, upstream_error_code: upstreamErrorCode(pe?.body) },
  };
}

/** Classifies, logs (no bodies, no prompt content) and returns whether a fallback is allowed. */
export function isFallbackEligible(
  err: unknown,
  logger?: Logger,
  requestId?: string,
  enabled: readonly FallbackTrigger[] = VERIFIED_FALLBACK_TRIGGERS,
): boolean {
  const c = classifyError(err, enabled);
  logger?.info('Foutclassificatie', {
    request_id: requestId,
    provider: err instanceof ProviderError ? err.provider : undefined,
    status: err instanceof ProviderError ? err.status : undefined,
    upstream_error_code: err instanceof ProviderError ? upstreamErrorCode(err.body) : undefined,
    error_category: c.category,
    fallback_trigger: c.trigger,
    fallback_eligible: c.eligible,
    reason: c.reason,
  });
  return c.eligible;
}
