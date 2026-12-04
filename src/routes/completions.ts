// POST /v1/chat/completions handler: validate → resolve model → 1min.ai → optional RouteLLM fallback.
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { MAX_TOTAL_MESSAGE_CHARS, TASK_TYPES, type Config, type TaskType } from '../config';
import type { ErrorCategory } from '../fallback';
import type { Logger } from '../logger';
import type { ModelResolver } from '../modelResolver';
import type { LlmProvider, SamplingParam } from '../providers/types';
import type { ChatCompletionResponse, ChatMessage, SelectionReason, UpstreamChatRequest } from '../types';

export interface CompletionsDeps {
  config: Config;
  logger: Logger;
  resolver: Pick<ModelResolver, 'getModels'>;
  primary: LlmProvider;
  fallback?: LlmProvider;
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

/**
 * Content-free quality signals of a completion. The response itself is passed through unchanged; these only add
 * headers/logs. No automatic retry is ever made because of them.
 */
export function responseWarnings(result: ChatCompletionResponse): string[] {
  const first = result.choices?.[0] as { finish_reason?: unknown; message?: Record<string, unknown> } | undefined;
  const msg = first?.message;
  const warnings: string[] = [];
  if (first?.finish_reason === 'length') warnings.push('truncated');
  if (first?.finish_reason === 'content_filter') warnings.push('content_filter');
  if (typeof msg?.refusal === 'string' && msg.refusal.trim() !== '') warnings.push('refusal');
  const content = msg?.content;
  const hasToolCalls = Array.isArray(msg?.tool_calls) && (msg?.tool_calls as unknown[]).length > 0;
  const empty = content === undefined || content === null || (typeof content === 'string' && content.trim() === '') || (Array.isArray(content) && content.length === 0);
  if (empty && !hasToolCalls && !warnings.includes('refusal')) warnings.push('empty_content');
  return warnings;
}

function setResultHeaders(
  res: Response,
  h: { provider: string; model?: string; selection: string; finishReason: unknown; warnings: string[]; fallbackReason?: string; stripped: string[] },
): void {
  res.setHeader('X-Router-Provider', h.provider);
  if (h.model) res.setHeader('X-Router-Model', h.model);
  res.setHeader('X-Router-Selection', h.selection);
  res.setHeader('X-Router-Fallback', h.fallbackReason ? 'true' : 'false');
  if (h.fallbackReason) res.setHeader('X-Router-Fallback-Reason', h.fallbackReason);
  if (typeof h.finishReason === 'string') res.setHeader('X-Router-Finish-Reason', h.finishReason);
  if (h.warnings.length > 0) res.setHeader('X-Router-Warning', h.warnings.join(', '));
  if (h.stripped.length > 0) res.setHeader('X-Router-Stripped-Params', h.stripped.join(', '));
}

/** Counts message text characters (string content, or `text` of content parts; other parts by JSON length). */
function messageChars(messages: ChatMessage[]): number {
  let total = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') total += m.content.length;
    else for (const part of m.content) {
      const text = (part as { text?: unknown })?.text;
      total += typeof text === 'string' ? text.length : JSON.stringify(part ?? '').length;
    }
  }
  return total;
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
  const out = raw.map((m, i) => {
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
  const chars = messageChars(out);
  if (chars > MAX_TOTAL_MESSAGE_CHARS) {
    throw new ValidationError(`De berichten bevatten samen ${chars} tekens; het maximum is ${MAX_TOTAL_MESSAGE_CHARS}`);
  }
  return out;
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

function optInt(body: Record<string, unknown>, key: string): number | undefined {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new ValidationError(`'${key}' moet een geheel getal ≥ 1 zijn`);
  return v;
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

      const taskHeader = req.get('x-router-task')?.trim().toLowerCase();
      if (taskHeader !== undefined && taskHeader !== '' && !(TASK_TYPES as readonly string[]).includes(taskHeader)) {
        return sendError(res, 400, 'invalid_task', `X-Router-Task moet een van ${TASK_TYPES.join(', ')} zijn.`, requestId);
      }
      const task = taskHeader ? (taskHeader as TaskType) : undefined;

      let messages: ChatMessage[];
      let requestedMax: number | undefined;
      let sampling: Partial<Pick<UpstreamChatRequest, SamplingParam>>;
      try {
        messages = validateMessages(b.messages);
        if (b.model !== undefined && (typeof b.model !== 'string' || b.model.trim() === '')) {
          throw new ValidationError("'model' moet een niet-lege string zijn");
        }
        requestedMax = optInt(b, 'max_tokens') ?? optInt(b, 'max_completion_tokens');
        if (b.n !== undefined && b.n !== 1) throw new ValidationError("'n' wordt alleen ondersteund met waarde 1");
        const stop = b.stop;
        if (stop !== undefined && typeof stop !== 'string' && !(Array.isArray(stop) && stop.every((s) => typeof s === 'string'))) {
          throw new ValidationError("'stop' moet een string of array van strings zijn");
        }
        sampling = {
          temperature: optNumber(b, 'temperature', 0, 2),
          top_p: optNumber(b, 'top_p', 0, 1),
          presence_penalty: optNumber(b, 'presence_penalty', -2, 2),
          frequency_penalty: optNumber(b, 'frequency_penalty', -2, 2),
          stop: stop as string | string[] | undefined,
        };
      } catch (e) {
        if (e instanceof ValidationError) return sendError(res, 400, 'invalid_request', e.message, requestId);
        throw e;
      }

      // Resolve model against the dynamically discovered allowlist. Only server config decides; the provider is never client-selectable.
      let resolved;
      try {
        resolved = await resolver.getModels();
      } catch {
        return sendError(res, 503, 'models_unavailable', 'De lijst met beschikbare modellen kon niet worden opgehaald.', requestId);
      }
      const allowed = resolved.models.map((m) => m.id);
      const requested = typeof b.model === 'string' ? b.model.trim() : undefined;
      let model: string;
      let selection: SelectionReason;
      const taskModel = task ? config.taskPreferences[task].find((id) => allowed.includes(id)) : undefined;
      if (requested) {
        if (!allowed.includes(requested)) {
          logger.info('Model geweigerd', { request_id: requestId, model: requested.slice(0, 100) });
          return sendError(res, 400, 'model_not_allowed', `Model '${requested.slice(0, 100)}' is niet toegestaan. Toegestaan: ${allowed.join(', ') || '(geen)'}.`, requestId);
        }
        model = requested;
        selection = 'client_requested';
      } else if (taskModel) {
        model = taskModel;
        selection = 'task_preference';
      } else if (resolved.defaultModel) {
        if (task) logger.info('Geen beschikbaar model voor taakvoorkeur; standaardmodel gebruikt', { request_id: requestId, task });
        model = resolved.defaultModel;
        selection = resolved.defaultReason ?? 'admin_preference';
      } else {
        return sendError(res, 503, 'no_models_available', 'Er is momenteel geen toegestaan model beschikbaar.', requestId);
      }

      // Output limit: per-model limit (already capped by MAX_OUTPUT_TOKENS); client may only ask for less.
      const modelLimit = resolved.models.find((m) => m.id === model)?.maxOutputTokens ?? config.maxOutputTokens;
      const maxTokens = Math.min(requestedMax ?? modelLimit, modelLimit);

      // Capability check: strip parameters the provider documents as unsupported for this model (and report it).
      const unsupported = new Set(primary.modelCapabilities(model).unsupportedParams);
      const stripped: string[] = [];
      for (const key of Object.keys(sampling) as SamplingParam[]) {
        if (sampling[key] === undefined) delete sampling[key];
        else if (unsupported.has(key)) {
          stripped.push(key);
          delete sampling[key];
        }
      }
      if (stripped.length > 0) logger.info('Niet-ondersteunde parameters verwijderd', { request_id: requestId, model, stripped_params: stripped });

      const request: UpstreamChatRequest = {
        model,
        messages,
        max_tokens: maxTokens,
        ...sampling,
        user: typeof b.user === 'string' ? b.user.slice(0, 256) : undefined,
      };
      // Never log prompt content: only metadata.
      logger.debug('Aanvraag ontvangen', { request_id: requestId, model, selection_reason: selection, task, messages: messages.length, max_tokens: maxTokens });

      const succeed = (provider: LlmProvider, result: ChatCompletionResponse, fallbackReason?: string): void => {
        const summary = completionSummary(result);
        const warnings = responseWarnings(result);
        const finalModel = fallbackReason ? (typeof result.model === 'string' ? result.model : config.routellm.model) : model;
        logger.info(fallbackReason ? 'Aanvraag voltooid via fallback' : 'Aanvraag voltooid', {
          request_id: requestId, provider: provider.name, model: finalModel, selection_reason: selection, task, status: 200,
          latency_ms: Date.now() - started, max_tokens: maxTokens, ...summary, warnings, stripped_params: stripped,
          fallback_used: !!fallbackReason, fallback_reason: fallbackReason,
        });
        if (warnings.length > 0) logger.warn('Antwoord met waarschuwing (geen automatische herhaling)', { request_id: requestId, model: finalModel, warnings });
        setResultHeaders(res, { provider: provider.name, model: finalModel, selection, finishReason: summary.finish_reason, warnings, fallbackReason, stripped });
        res.status(200).json(result);
      };

      let primaryError: unknown;
      try {
        return succeed(primary, await primary.chatCompletion(request));
      } catch (e) {
        primaryError = e;
      }

      const pc = primary.classifyError(primaryError, config.fallbackTriggers);
      logger.info('Foutclassificatie', {
        request_id: requestId, provider: primary.name, error_class: pc.errorClass, error_category: pc.category,
        fallback_trigger: pc.trigger, fallback_eligible: pc.fallbackEligible, reason: pc.reason, ...pc.metadata,
      });

      if (pc.fallbackEligible && fallback && pc.trigger) {
        logger.warn('Fallback naar tweede provider: tweede betaalde aanvraag', { request_id: requestId, provider: fallback.name, fallback_reason: pc.trigger });
        try {
          return succeed(fallback, await fallback.chatCompletion(request), pc.trigger);
        } catch (fallbackError) {
          // No further retries: report the fallback failure.
          const fc = fallback.classifyError(fallbackError, []);
          logger.error('Fallback mislukt', {
            request_id: requestId, provider: fallback.name, error_class: fc.errorClass, error_category: fc.category,
            primary_error_class: pc.errorClass, latency_ms: Date.now() - started, fallback_used: true, fallback_reason: pc.trigger,
          });
          res.setHeader('X-Router-Fallback', 'true');
          res.setHeader('X-Router-Fallback-Reason', pc.trigger);
          const mapped = mapFinalError(fc.category, fc.metadata.upstream_status);
          return sendError(res, mapped.status, `fallback_${mapped.code}`, `Primaire provider en fallback zijn beide mislukt. ${mapped.message}`, requestId);
        }
      }

      logger.warn('Aanvraag mislukt', {
        request_id: requestId, provider: primary.name, model, selection_reason: selection, upstream_status: pc.metadata.upstream_status,
        error_class: pc.errorClass, error_category: pc.category, fallback_trigger: pc.trigger, fallback_eligible: pc.fallbackEligible,
        latency_ms: Date.now() - started, fallback_used: false, fallback_configured: !!fallback,
      });
      res.setHeader('X-Router-Fallback', 'false');
      const mapped = mapFinalError(pc.category, pc.metadata.upstream_status);
      return sendError(res, mapped.status, mapped.code, mapped.message, requestId);
    } catch (e) {
      logger.error('Onverwachte fout in completions-handler', { request_id: requestId, error: (e as Error)?.name });
      if (!res.headersSent) sendError(res, 500, 'internal_error', 'Er is een interne fout opgetreden.', requestId);
    }
  };
}
