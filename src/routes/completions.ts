// POST /v1/chat/completions handler: validate → resolve model → 1min.ai → optional RouteLLM fallback.
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { Config } from '../config';
import { classifyError, isFallbackEligible, type ErrorCategory } from '../fallback';
import type { Logger } from '../logger';
import type { ModelResolver } from '../modelResolver';
import type { ChatCompletionResponse, ChatMessage, ChatProvider, UpstreamChatRequest } from '../types';

export interface CompletionsDeps {
  config: Config;
  logger: Logger;
  resolver: Pick<ModelResolver, 'getModels'>;
  primary: ChatProvider;
  fallback?: ChatProvider;
}

const ROLES = new Set(['system', 'user', 'assistant', 'tool', 'developer']);
// 1min.ai documents a limit of 200 messages per request (2026-12-05).
const MAX_MESSAGES = 200;

/** Sends a structured error. Never includes stack traces or upstream bodies. */
export function sendError(res: Response, status: number, code: string, message: string, requestId?: string): void {
  res.status(status).json({ error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error', code, request_id: requestId } });
}

class ValidationError extends Error {}

/** Safe, content-free summary of a completion for logs: finish_reason + token usage only. */
function completionSummary(result: ChatCompletionResponse): Record<string, unknown> {
  const first = result.choices?.[0] as { finish_reason?: unknown } | undefined;
  const u = result.usage;
  return {
    finish_reason: typeof first?.finish_reason === 'string' ? first.finish_reason : undefined,
    usage: u
      ? {
          prompt_tokens: u.prompt_tokens,
          completion_tokens: u.completion_tokens,
          total_tokens: u.total_tokens,
          reasoning_tokens: u.completion_tokens_details?.reasoning_tokens,
        }
      : undefined,
  };
}

function setResultHeaders(res: Response, provider: string, model: string | undefined, selection: string, finishReason: unknown): void {
  res.setHeader('X-Router-Provider', provider);
  if (model) res.setHeader('X-Router-Model', model);
  res.setHeader('X-Router-Selection', selection);
  if (typeof finishReason === 'string') res.setHeader('X-Router-Finish-Reason', finishReason);
}

function optNumber(body: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new ValidationError(`'${key}' moet een getal zijn tussen ${min} en ${max}`);
  }
  return v;
}

function validateMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new ValidationError("'messages' moet een niet-lege array zijn");
  if (raw.length > MAX_MESSAGES) throw new ValidationError(`'messages' mag maximaal ${MAX_MESSAGES} berichten bevatten`);
  return raw.map((m, i) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) throw new ValidationError(`messages[${i}] moet een object zijn`);
    const msg = m as Record<string, unknown>;
    if (typeof msg.role !== 'string' || !ROLES.has(msg.role)) {
      throw new ValidationError(`messages[${i}].role ontbreekt of is ongeldig`);
    }
    if (typeof msg.content !== 'string' && !Array.isArray(msg.content)) {
      throw new ValidationError(`messages[${i}].content ontbreekt of is ongeldig`);
    }
    const out: ChatMessage = { role: msg.role as ChatMessage['role'], content: msg.content as ChatMessage['content'] };
    if (typeof msg.name === 'string') out.name = msg.name;
    if (typeof msg.tool_call_id === 'string') out.tool_call_id = msg.tool_call_id;
    return out;
  });
}

/** Maps the final classified error to a client-facing status, code and Dutch message. */
function mapFinalError(category: ErrorCategory, status?: number): { status: number; code: string; message: string } {
  switch (category) {
    case 'insufficient_credits':
      return { status: 402, code: 'insufficient_credits', message: 'Onvoldoende tegoed bij de provider.' };
    case 'rate_limited':
      return { status: 429, code: 'rate_limited', message: 'De provider heeft het verzoek begrensd (rate limit). Probeer het later opnieuw.' };
    case 'bad_request':
    case 'unprocessable':
    case 'client_error':
      return { status: status === 422 ? 422 : 400, code: 'upstream_rejected_request', message: 'De provider heeft het verzoek als ongeldig geweigerd.' };
    case 'auth_error':
    case 'forbidden':
      // Our own credentials are wrong: not the client's fault.
      return { status: 502, code: 'upstream_auth_error', message: 'De router kon niet authenticeren bij de provider.' };
    case 'timeout':
      return {
        status: 504,
        code: 'upstream_timeout',
        message: 'De provider reageerde niet op tijd. Het verzoek is mogelijk toch verwerkt; er is niet automatisch opnieuw geprobeerd.',
      };
    case 'provider_unavailable':
      return { status: 503, code: 'provider_unavailable', message: 'De provider is tijdelijk niet beschikbaar.' };
    case 'network_error':
      return { status: 502, code: 'upstream_network_error', message: 'Er kon geen verbinding worden gemaakt met de provider.' };
    case 'invalid_response':
    case 'stream_incomplete':
      return { status: 502, code: 'invalid_upstream_response', message: 'De provider gaf een ongeldig of onvolledig antwoord.' };
    default:
      return { status: 502, code: 'upstream_error', message: 'Er is een fout opgetreden bij de provider.' };
  }
}

export function createCompletionsHandler(deps: CompletionsDeps) {
  const { config, logger, resolver, primary, fallback } = deps;

  return async (req: Request, res: Response): Promise<void> => {
    const requestId = randomUUID();
    const started = Date.now();
    res.setHeader('X-Request-Id', requestId);

    try {
      const body = req.body as unknown;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendError(res, 400, 'invalid_body', 'De request body moet een JSON-object zijn.', requestId);
      }
      const b = body as Record<string, unknown>;

      if (b.stream !== undefined && typeof b.stream !== 'boolean') {
        return sendError(res, 400, 'invalid_request', "'stream' moet een boolean zijn.", requestId);
      }
      if (b.stream === true) {
        return sendError(res, 501, 'streaming_not_implemented', 'Streaming wordt (nog) niet ondersteund. Gebruik stream: false.', requestId);
      }

      let messages: ChatMessage[];
      let upstream: Omit<UpstreamChatRequest, 'model'>;
      try {
        messages = validateMessages(b.messages);
        if (b.model !== undefined && (typeof b.model !== 'string' || b.model.trim() === '')) {
          throw new ValidationError("'model' moet een niet-lege string zijn");
        }
        const requestedMax = optNumber(b, 'max_tokens', 1, Number.MAX_SAFE_INTEGER) ?? optNumber(b, 'max_completion_tokens', 1, Number.MAX_SAFE_INTEGER);
        if (b.n !== undefined && b.n !== 1) throw new ValidationError("'n' wordt alleen ondersteund met waarde 1");
        const stop = b.stop;
        if (stop !== undefined && typeof stop !== 'string' && !(Array.isArray(stop) && stop.every((s) => typeof s === 'string'))) {
          throw new ValidationError("'stop' moet een string of array van strings zijn");
        }
        upstream = {
          messages,
          // Always send an explicit cap so the provider can never exceed MAX_OUTPUT_TOKENS.
          max_tokens: Math.min(Math.floor(requestedMax ?? config.maxOutputTokens), config.maxOutputTokens),
          temperature: optNumber(b, 'temperature', 0, 2),
          top_p: optNumber(b, 'top_p', 0, 1),
          presence_penalty: optNumber(b, 'presence_penalty', -2, 2),
          frequency_penalty: optNumber(b, 'frequency_penalty', -2, 2),
          stop: stop as string | string[] | undefined,
          user: typeof b.user === 'string' ? b.user.slice(0, 256) : undefined,
        };
      } catch (e) {
        if (e instanceof ValidationError) return sendError(res, 400, 'invalid_request', e.message, requestId);
        throw e;
      }

      // Resolve model against the dynamically discovered allowlist.
      let resolved;
      try {
        resolved = await resolver.getModels();
      } catch {
        return sendError(res, 503, 'models_unavailable', 'De lijst met beschikbare modellen kon niet worden opgehaald.', requestId);
      }
      const allowed = resolved.models.map((m) => m.id);
      const requested = typeof b.model === 'string' ? b.model.trim() : undefined;
      let model: string;
      let selection: string;
      if (requested) {
        if (!allowed.includes(requested)) {
          logger.info('Model geweigerd', { request_id: requestId, model: requested });
          return sendError(res, 400, 'model_not_allowed', `Model '${requested.slice(0, 100)}' is niet toegestaan. Toegestaan: ${allowed.join(', ') || '(geen)'}.`, requestId);
        }
        model = requested;
        selection = 'client_requested';
      } else if (resolved.defaultModel) {
        model = resolved.defaultModel;
        selection = resolved.defaultReason ?? 'admin_preference_order';
      } else {
        return sendError(res, 503, 'no_models_available', 'Er is momenteel geen toegestaan model beschikbaar.', requestId);
      }

      // Never log prompt content: only metadata.
      logger.debug('Aanvraag ontvangen', { request_id: requestId, model, selection_reason: selection, messages: messages.length, max_tokens: upstream.max_tokens });

      const request: UpstreamChatRequest = { ...upstream, model };
      let primaryError: unknown;
      try {
        const result = await primary.chatCompletion(request);
        const summary = completionSummary(result);
        logger.info('Aanvraag voltooid', {
          request_id: requestId, provider: primary.name, model, selection_reason: selection, status: 200,
          latency_ms: Date.now() - started, max_tokens: request.max_tokens, ...summary, fallback_used: false,
        });
        if (summary.finish_reason === 'length') {
          logger.warn('Antwoord afgekapt door outputlimiet (finish_reason=length); redeneertokens tellen mee en worden gefactureerd', {
            request_id: requestId, model, max_tokens: request.max_tokens,
          });
        }
        setResultHeaders(res, primary.name, model, selection, summary.finish_reason);
        res.status(200).json(result);
        return;
      } catch (e) {
        primaryError = e;
      }

      const primaryClass = classifyError(primaryError, config.fallbackTriggers);
      const eligible = isFallbackEligible(primaryError, logger, requestId, config.fallbackTriggers);

      if (eligible && fallback) {
        logger.warn('Fallback naar RouteLLM: tweede betaalde aanvraag', {
          request_id: requestId, error_category: primaryClass.category, fallback_trigger: primaryClass.trigger,
        });
        try {
          const result = await fallback.chatCompletion(request);
          const summary = completionSummary(result);
          const fbModel = typeof result.model === 'string' ? result.model : config.routellm.model;
          logger.info('Aanvraag voltooid via fallback', {
            request_id: requestId, provider: fallback.name, model: fbModel, selection_reason: `fallback:${primaryClass.trigger}`, status: 200,
            latency_ms: Date.now() - started, max_tokens: request.max_tokens, ...summary, fallback_used: true, primary_error_category: primaryClass.category,
          });
          setResultHeaders(res, fallback.name, fbModel, `fallback:${primaryClass.trigger}`, summary.finish_reason);
          res.status(200).json(result);
          return;
        } catch (fallbackError) {
          // No further retries: report the fallback failure.
          const fc = classifyError(fallbackError);
          logger.error('Fallback mislukt', {
            request_id: requestId, provider: fallback.name, error_category: fc.category, primary_error_category: primaryClass.category,
            latency_ms: Date.now() - started, fallback_used: true,
          });
          const mapped = mapFinalError(fc.category, (fallbackError as { status?: number }).status);
          return sendError(res, mapped.status, `fallback_${mapped.code}`, `Primaire provider en fallback zijn beide mislukt. ${mapped.message}`, requestId);
        }
      }

      const status = (primaryError as { status?: number }).status;
      logger.warn('Aanvraag mislukt', {
        request_id: requestId, provider: primary.name, model, selection_reason: selection, upstream_status: status,
        error_category: primaryClass.category, fallback_trigger: primaryClass.trigger, fallback_eligible: eligible,
        latency_ms: Date.now() - started, fallback_used: false, fallback_configured: !!fallback,
      });
      const mapped = mapFinalError(primaryClass.category, status);
      return sendError(res, mapped.status, mapped.code, mapped.message, requestId);
    } catch (e) {
      logger.error('Onverwachte fout in completions-handler', { request_id: requestId, error: (e as Error)?.name });
      if (!res.headersSent) sendError(res, 500, 'internal_error', 'Er is een interne fout opgetreden.', requestId);
    }
  };
}
