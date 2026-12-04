// Error classification and fallback eligibility.
import type { Logger } from './logger';
import type { ProviderName } from './types';

export type ProviderErrorKind =
  | 'http' // upstream answered with a non-2xx status
  | 'timeout' // request aborted by our timeout (upstream may still have processed/charged it)
  | 'network' // connection-level failure (DNS, reset, ...)
  | 'invalid_response' // 2xx but body is not a valid chat completion
  | 'stream_incomplete'; // stream started but ended without a proper end marker (future use)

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
  eligible: boolean;
  reason: string;
}

const CREDIT_PATTERN = /insufficient|credit|quota|balance/i;

export function classifyError(err: unknown): Classification {
  if (!(err instanceof ProviderError)) {
    return { category: 'upstream_error', eligible: false, reason: 'onbekende fout, geen fallback' };
  }

  switch (err.kind) {
    case 'timeout':
      // A timed-out request may already have been processed and billed: never fall back.
      return { category: 'timeout', eligible: false, reason: 'time-out: mogelijk al verwerkt/gefactureerd, geen fallback' };
    case 'stream_incomplete':
      return { category: 'stream_incomplete', eligible: false, reason: 'stream zonder eindmarkering: onvolledig antwoord, geen fallback' };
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

  if (status === 402) return { category: 'insufficient_credits', eligible: true, reason: 'HTTP 402: onvoldoende tegoed' };
  if (status === 429) {
    return CREDIT_PATTERN.test(body)
      ? { category: 'insufficient_credits', eligible: true, reason: 'HTTP 429 met tegoed/quota-melding' }
      : { category: 'rate_limited', eligible: false, reason: 'HTTP 429 zonder tegoed-melding (rate limit), geen fallback' };
  }
  if (status === 502 || status === 503 || status === 504) {
    return { category: 'provider_unavailable', eligible: true, reason: `HTTP ${status}: provider tijdelijk niet beschikbaar` };
  }
  if (status === 400) return { category: 'bad_request', eligible: false, reason: 'HTTP 400: ongeldige aanvraag, geen fallback' };
  if (status === 401) return { category: 'auth_error', eligible: false, reason: 'HTTP 401: authenticatiefout, geen fallback' };
  if (status === 403) return { category: 'forbidden', eligible: false, reason: 'HTTP 403: geen toegang, geen fallback' };
  if (status === 422) return { category: 'unprocessable', eligible: false, reason: 'HTTP 422: onverwerkbare aanvraag, geen fallback' };
  if (status >= 400 && status < 500) return { category: 'client_error', eligible: false, reason: `HTTP ${status}: clientfout, geen fallback` };
  return { category: 'upstream_error', eligible: false, reason: `HTTP ${status}: niet als fallback-geschikt gemarkeerd` };
}

/** Returns true only for explicitly whitelisted conditions (402, credit-related 429, 502/503/504). */
export function isFallbackEligible(err: unknown, logger?: Logger, requestId?: string): boolean {
  const c = classifyError(err);
  logger?.info('Foutclassificatie', {
    request_id: requestId,
    provider: err instanceof ProviderError ? err.provider : undefined,
    status: err instanceof ProviderError ? err.status : undefined,
    error_category: c.category,
    fallback_eligible: c.eligible,
    reason: c.reason,
  });
  return c.eligible;
}
