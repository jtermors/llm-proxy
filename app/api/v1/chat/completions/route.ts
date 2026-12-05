// POST /api/v1/chat/completions — Kern van de proxy: valideer → model oplossen → 1min.ai → optionele fallback.

import { randomUUID } from 'node:crypto';
import { validateBearerToken, errorResponse } from '@/lib/auth';
import { getRouter } from '@/lib/router';
import { autoSelectModel } from '@/src/autoSelect';
import { checkRateLimit, clientKey } from '@/lib/rateLimit';
import { corsHeaders, preflightResponse } from '@/lib/cors';
import { MAX_TOTAL_MESSAGE_CHARS, TASK_TYPES, type TaskType } from '@/src/config';
import type { ErrorCategory } from '@/src/fallback';
import type { LlmProvider, SamplingParam } from '@/src/providers/types';
import { extractMultimodal, oneMinNativeChat } from '@/src/providers/onemin-native';
import type { ChatCompletionResponse, ChatMessage, SelectionReason, UpstreamChatRequest } from '@/src/types';

export const dynamic = 'force-dynamic';

const ROLES = new Set(['system', 'user', 'assistant', 'tool', 'developer']);
const MAX_MESSAGES = 200;

// Module-level concurrency limiter.
let inFlight = 0;

class ValidationError extends Error {}

function optNumber(body: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new ValidationError(`'${key}' moet een getal zijn tussen ${min} en ${max}`);
  }
  return v;
}

function optInt(body: Record<string, unknown>, key: string): number | undefined {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new ValidationError(`'${key}' moet een geheel getal \u2265 1 zijn`);
  return v;
}

function messageChars(messages: ChatMessage[]): number {
  let total = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') total += m.content.length;
    else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        const text = (part as { text?: unknown })?.text;
        total += typeof text === 'string' ? text.length : JSON.stringify(part ?? '').length;
      }
    }
  }
  return total;
}

/** True when any message carries OpenAI multimodal content parts (image_url / file / non-text type). */
function hasMultimodalContent(messages: ChatMessage[]): boolean {
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      const p = part as { type?: unknown; image_url?: unknown; file?: unknown } | null;
      if (!p || typeof p !== 'object') continue;
      if (typeof p.type === 'string' && p.type !== 'text') return true;
      if (p.image_url !== undefined || p.file !== undefined) return true;
    }
  }
  return false;
}

function validateMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new ValidationError("'messages' moet een niet-lege array zijn");
  if (raw.length > MAX_MESSAGES) throw new ValidationError(`'messages' mag maximaal ${MAX_MESSAGES} berichten bevatten`);
  const out = raw.map((m: unknown, i: number) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) throw new ValidationError(`messages[${i}] moet een object zijn`);
    const msg = m as Record<string, unknown>;
    if (typeof msg.role !== 'string' || !ROLES.has(msg.role)) {
      throw new ValidationError(`messages[${i}].role ontbreekt of is ongeldig`);
    }
    const hasToolCalls = Array.isArray(msg.tool_calls) && (msg.tool_calls as unknown[]).length > 0;
    // content may be a string, a multimodal array, or null when the assistant turn only carries tool_calls.
    if (typeof msg.content !== 'string' && !Array.isArray(msg.content) && !(msg.content === null && hasToolCalls)) {
      throw new ValidationError(`messages[${i}].content ontbreekt of is ongeldig`);
    }
    const result: ChatMessage = { role: msg.role as ChatMessage['role'], content: msg.content as ChatMessage['content'] };
    if (typeof msg.name === 'string') result.name = msg.name;
    if (typeof msg.tool_call_id === 'string') result.tool_call_id = msg.tool_call_id;
    if (hasToolCalls) result.tool_calls = msg.tool_calls as unknown[];
    return result;
  });
  const chars = messageChars(out);
  if (chars > MAX_TOTAL_MESSAGE_CHARS) {
    throw new ValidationError(`De berichten bevatten samen ${chars} tekens; het maximum is ${MAX_TOTAL_MESSAGE_CHARS}`);
  }
  return out;
}

function completionSummary(result: ChatCompletionResponse): Record<string, unknown> {
  const first = result?.choices?.[0] as { finish_reason?: unknown } | undefined;
  const u = result?.usage;
  return {
    finish_reason: typeof first?.finish_reason === 'string' ? first.finish_reason : undefined,
    usage: u
      ? {
          prompt_tokens: u?.prompt_tokens,
          completion_tokens: u?.completion_tokens,
          total_tokens: u?.total_tokens,
          reasoning_tokens: u?.completion_tokens_details?.reasoning_tokens,
        }
      : undefined,
  };
}

function responseWarnings(result: ChatCompletionResponse): string[] {
  const first = result?.choices?.[0] as { finish_reason?: unknown; message?: Record<string, unknown> } | undefined;
  const msg = first?.message;
  const warnings: string[] = [];
  if (first?.finish_reason === 'length') warnings.push('truncated');
  if (first?.finish_reason === 'content_filter') warnings.push('content_filter');
  if (typeof msg?.refusal === 'string' && (msg.refusal as string).trim() !== '') warnings.push('refusal');
  const content = msg?.content;
  const hasToolCalls = Array.isArray(msg?.tool_calls) && (msg?.tool_calls as unknown[]).length > 0;
  const empty = content === undefined || content === null || (typeof content === 'string' && content.trim() === '') || (Array.isArray(content) && content.length === 0);
  if (empty && !hasToolCalls && !warnings.includes('refusal')) warnings.push('empty_content');
  return warnings;
}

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
      return { status: 502, code: 'upstream_auth_error', message: 'De router kon niet authenticeren bij de provider.' };
    case 'timeout':
      return { status: 504, code: 'upstream_timeout', message: 'De provider reageerde niet op tijd. Het verzoek is mogelijk toch verwerkt; er is niet automatisch opnieuw geprobeerd.' };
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

/**
 * Emulates an OpenAI streaming (SSE) response from a complete ChatCompletion result. Used for the
 * multimodal (image) path, whose upstream native API is non-streaming: when the client asked for a
 * stream we still deliver a valid SSE sequence (role delta, one content delta, final [DONE]).
 */
function completionToSSE(result: ChatCompletionResponse, model: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const id = typeof result?.id === 'string' ? result.id : `chatcmpl-${randomUUID()}`;
  const created = typeof result?.created === 'number' ? (result.created as number) : Math.floor(Date.now() / 1000);
  const choice = (result?.choices?.[0] ?? {}) as { message?: { content?: unknown }; finish_reason?: unknown };
  const content = typeof choice?.message?.content === 'string' ? choice.message.content : '';
  const finish = typeof choice?.finish_reason === 'string' ? choice.finish_reason : 'stop';
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (delta: Record<string, unknown>, finish_reason: string | null = null) => {
        const payload = { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason }] };
        controller.enqueue(enc.encode(`data: ${JSON.stringify(payload)}\n\n`));
      };
      send({ role: 'assistant' });
      if (content !== '') send({ content });
      send({}, finish);
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
}

function jsonResponse(data: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      ...(headers ?? {}),
    },
  });
}

export async function POST(request: Request): Promise<Response> {
  const requestId = randomUUID();
  const started = Date.now();

  let deps;
  try {
    deps = getRouter();
  } catch {
    return errorResponse(500, 'config_error', 'De router kon niet worden ge\u00efnitialiseerd.', requestId);
  }

  const { config, logger, resolver, registry } = deps;
  const primary = registry.primary;
  const fallback = registry.fallback;

  // Auth check
  if (!validateBearerToken(request.headers.get('authorization'), config.proxyAuthDigest)) {
    return errorResponse(401, 'unauthorized', 'Ontbrekend of ongeldig toegangstoken.', requestId);
  }

  // Rate limit (before consuming a concurrency slot)
  const rl = checkRateLimit(clientKey(request, config.trustProxy), config.rateLimitPerMinute);
  if (!rl.allowed) {
    const res = errorResponse(429, 'router_rate_limited', 'Te veel verzoeken. Probeer het later opnieuw.', requestId);
    res.headers.set('Retry-After', String(rl.retryAfter));
    return res;
  }

  // Concurrency check
  if (inFlight >= config.maxConcurrency) {
    return errorResponse(503, 'router_busy', 'De router verwerkt al het maximale aantal gelijktijdige verzoeken. Probeer het zo opnieuw.', requestId);
  }
  inFlight += 1;

  try {
    // Content-Type must be JSON (mirrors the Express requireJson middleware).
    const ct = request.headers.get('content-type') ?? '';
    if (!/application\/json/i.test(ct)) {
      return errorResponse(415, 'unsupported_media_type', "Content-Type moet 'application/json' zijn.", requestId);
    }
    // Reject oversized bodies early via Content-Length when the client declares one.
    const cl = request.headers.get('content-length');
    if (cl && Number.isFinite(Number(cl)) && Number(cl) > config.maxRequestBodyBytes) {
      return errorResponse(413, 'payload_too_large', `De request body is groter dan toegestaan (${config.maxRequestBodyBytes} bytes).`, requestId);
    }

    // Parse body
    let b: Record<string, unknown>;
    try {
      const raw = await request.text();
      // Authoritative size check on the actual bytes read (Content-Length may be absent or wrong).
      if (Buffer.byteLength(raw, 'utf8') > config.maxRequestBodyBytes) {
        return errorResponse(413, 'payload_too_large', `De request body is groter dan toegestaan (${config.maxRequestBodyBytes} bytes).`, requestId);
      }
      if (!raw || raw.trim() === '') {
        return errorResponse(400, 'invalid_body', 'De request body moet een JSON-object zijn.', requestId);
      }
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return errorResponse(400, 'invalid_body', 'De request body moet een JSON-object zijn.', requestId);
      }
      b = parsed as Record<string, unknown>;
    } catch {
      return errorResponse(400, 'invalid_json', 'De request body is geen geldige JSON.', requestId);
    }

    // Stream check
    if (b.stream !== undefined && typeof b.stream !== 'boolean') {
      return errorResponse(400, 'invalid_request', "'stream' moet een boolean zijn.", requestId);
    }
    const wantStream = b.stream === true;

    // Web search: enabled by (a) an OpenAI `web_search_options` object, (b) the X-Router-Web-Search
    // header, or (c) a ':online' suffix on the model id (OpenRouter-style). 1min.ai's OpenAI-compatible
    // endpoint does not support web search, so these requests are routed through the native API below.
    // The header, when present, is authoritative (true forces on, false forces off).
    let webSearchRequested = b.web_search_options !== undefined && b.web_search_options !== null && typeof b.web_search_options === 'object';
    if (typeof b.model === 'string' && /:online$/i.test(b.model.trim())) webSearchRequested = true;
    const wsHeader = request.headers.get('x-router-web-search')?.trim()?.toLowerCase();
    if (wsHeader === 'true') webSearchRequested = true;
    else if (wsHeader === 'false') webSearchRequested = false;

    // Task header
    const taskHeader = request.headers.get('x-router-task')?.trim()?.toLowerCase();
    if (taskHeader !== undefined && taskHeader !== null && taskHeader !== '' && !(TASK_TYPES as readonly string[]).includes(taskHeader)) {
      return errorResponse(400, 'invalid_task', `X-Router-Task moet een van ${TASK_TYPES.join(', ')} zijn.`, requestId);
    }
    const task: TaskType | undefined = taskHeader && (TASK_TYPES as readonly string[]).includes(taskHeader) ? (taskHeader as TaskType) : undefined;

    // Validate messages & params
    let messages: ChatMessage[];
    let requestedMax: number | undefined;
    let sampling: Partial<Pick<UpstreamChatRequest, SamplingParam>>;
    const passthrough: { tools?: unknown[]; tool_choice?: unknown; response_format?: unknown; parallel_tool_calls?: boolean; reasoning_effort?: 'minimal' | 'low' | 'medium' | 'high' } = {};
    try {
      messages = validateMessages(b.messages);
      if (b.model !== undefined && (typeof b.model !== 'string' || (b.model as string).trim() === '')) {
        throw new ValidationError("'model' moet een niet-lege string zijn");
      }
      requestedMax = optInt(b, 'max_tokens') ?? optInt(b, 'max_completion_tokens');
      if (b.n !== undefined && b.n !== 1) throw new ValidationError("'n' wordt alleen ondersteund met waarde 1");
      const stop = b.stop;
      if (stop !== undefined && typeof stop !== 'string' && !(Array.isArray(stop) && stop.every((s: unknown) => typeof s === 'string'))) {
        throw new ValidationError("'stop' moet een string of array van strings zijn");
      }
      sampling = {
        temperature: optNumber(b, 'temperature', 0, 2),
        top_p: optNumber(b, 'top_p', 0, 1),
        presence_penalty: optNumber(b, 'presence_penalty', -2, 2),
        frequency_penalty: optNumber(b, 'frequency_penalty', -2, 2),
        stop: stop as string | string[] | undefined,
      };
      // Tool / function calling + structured output: validate shape lightly, then forward verbatim.
      if (b.tools !== undefined) {
        if (!Array.isArray(b.tools)) throw new ValidationError("'tools' moet een array zijn");
        passthrough.tools = b.tools as unknown[];
      }
      if (b.tool_choice !== undefined) {
        if (typeof b.tool_choice !== 'string' && (typeof b.tool_choice !== 'object' || b.tool_choice === null)) {
          throw new ValidationError("'tool_choice' moet een string of object zijn");
        }
        passthrough.tool_choice = b.tool_choice;
      }
      if (b.response_format !== undefined) {
        if (typeof b.response_format !== 'object' || b.response_format === null || Array.isArray(b.response_format)) {
          throw new ValidationError("'response_format' moet een object zijn");
        }
        passthrough.response_format = b.response_format;
      }
      if (b.parallel_tool_calls !== undefined) {
        if (typeof b.parallel_tool_calls !== 'boolean') throw new ValidationError("'parallel_tool_calls' moet een boolean zijn");
        passthrough.parallel_tool_calls = b.parallel_tool_calls;
      }
      // Reasoning / "thinking" effort for reasoning-capable models (gpt-5/o3). Validated here, then
      // forwarded only to reasoning models after model resolution (stripped for others, which reject it).
      if (b.reasoning_effort !== undefined && b.reasoning_effort !== null) {
        if (typeof b.reasoning_effort !== 'string' || !['minimal', 'low', 'medium', 'high'].includes(b.reasoning_effort)) {
          throw new ValidationError("'reasoning_effort' moet een van minimal, low, medium, high zijn");
        }
        passthrough.reasoning_effort = b.reasoning_effort as 'minimal' | 'low' | 'medium' | 'high';
      }
    } catch (e) {
      if (e instanceof ValidationError) return errorResponse(400, 'invalid_request', e.message, requestId);
      throw e;
    }
    const isMultimodal = hasMultimodalContent(messages);

    // Resolve model
    let resolved;
    try {
      resolved = await resolver.getModels();
    } catch {
      return errorResponse(503, 'models_unavailable', 'De lijst met beschikbare modellen kon niet worden opgehaald.', requestId);
    }
    const allowed = (resolved?.models ?? []).map((m: any) => m?.id as string);
    let requested = typeof b.model === 'string' ? (b.model as string).trim() : undefined;
    // Strip the ':online' web-search suffix so the base model id resolves normally (suffix already
    // flipped webSearchRequested on above).
    if (requested) requested = requested.replace(/:online$/i, '').trim() || undefined;
    let model: string;
    let selection: SelectionReason;
    let autoMeta: { task: string; classifiedBy: string } | undefined;
    const isAutoAlias = config.autoModelEnabled && !!requested && requested.toLowerCase() === config.autoModelName.toLowerCase();
    const taskModel = task ? config.taskPreferences[task]?.find((id: string) => allowed.includes(id)) : undefined;

    if (isAutoAlias) {
      const sel = autoSelectModel({
        resolved,
        taskPreferences: config.taskPreferences,
        taskHint: task,
        totalChars: messageChars(messages),
        messageCount: messages.length,
        complexCharThreshold: config.autoComplexCharThreshold,
        complexMessageCount: config.autoComplexMessageCount,
      });
      if (!sel) return errorResponse(503, 'no_models_available', 'Er is momenteel geen toegestaan model beschikbaar.', requestId);
      model = sel.model;
      selection = sel.reason;
      autoMeta = { task: sel.task, classifiedBy: sel.classifiedBy };
    } else if (requested) {
      if (!allowed.includes(requested)) {
        logger.info('Model geweigerd', { request_id: requestId, model: requested.slice(0, 100) });
        return errorResponse(400, 'model_not_allowed', `Model '${requested.slice(0, 100)}' is niet toegestaan. Toegestaan: ${allowed.join(', ') || '(geen)'}.`, requestId);
      }
      model = requested;
      selection = 'client_requested';
    } else if (taskModel) {
      model = taskModel;
      selection = 'task_preference';
    } else if (resolved?.defaultModel) {
      if (task) logger.info('Geen beschikbaar model voor taakvoorkeur; standaardmodel gebruikt', { request_id: requestId, task });
      model = resolved.defaultModel;
      selection = resolved?.defaultReason ?? 'admin_preference';
    } else {
      return errorResponse(503, 'no_models_available', 'Er is momenteel geen toegestaan model beschikbaar.', requestId);
    }

    // Multimodal (image/PDF) routing: if the request carries non-text content, make sure the chosen model
    // can accept it. When the selected model is not vision-capable but a configured VISION_MODELS entry is
    // available, route to the first available vision model so image/PDF input just works.
    let visionOverride = false;
    if (isMultimodal && config.visionModels.length > 0) {
      const availVision = config.visionModels.filter((id: string) => allowed.includes(id));
      if (availVision.length > 0 && !availVision.includes(model)) {
        logger.info('Multimodale inhoud: naar vision-model gerouteerd', { request_id: requestId, from_model: model, to_model: availVision[0] });
        model = availVision[0];
        selection = 'task_preference';
        visionOverride = true;
      }
    }

    // Output limit
    const modelLimit = (resolved?.models ?? []).find((m: any) => m?.id === model)?.maxOutputTokens ?? config.maxOutputTokens;
    const maxTokens = Math.min(requestedMax ?? modelLimit, modelLimit);

    // Strip unsupported params
    const unsupported = new Set(primary.modelCapabilities(model)?.unsupportedParams ?? []);
    const stripped: string[] = [];
    for (const key of Object.keys(sampling) as SamplingParam[]) {
      if ((sampling as any)[key] === undefined) delete (sampling as any)[key];
      else if (unsupported.has(key)) {
        stripped.push(key);
        delete (sampling as any)[key];
      }
    }
    if (stripped.length > 0) logger.info('Niet-ondersteunde parameters verwijderd', { request_id: requestId, model, stripped_params: stripped });

    // reasoning_effort is only accepted by OpenAI reasoning models (gpt-5/o3). Other models (deepseek,
    // glm, qwen) reject it with HTTP 400, so strip it there instead of letting the request fail.
    let reasoningForwarded: string | undefined;
    if (passthrough.reasoning_effort !== undefined) {
      if (config.reasoningModels.includes(model)) {
        reasoningForwarded = passthrough.reasoning_effort;
      } else {
        logger.info('reasoning_effort verwijderd (model is geen reasoning-model)', { request_id: requestId, model, reasoning_effort: passthrough.reasoning_effort });
        delete passthrough.reasoning_effort;
        stripped.push('reasoning_effort');
      }
    }

    const upstreamRequest: UpstreamChatRequest = {
      model,
      messages,
      max_tokens: maxTokens,
      ...(sampling ?? {}),
      ...passthrough,
      user: typeof b.user === 'string' ? (b.user as string).slice(0, 256) : undefined,
    };
    logger.debug('Aanvraag ontvangen', { request_id: requestId, model, selection_reason: selection, task, messages: messages.length, max_tokens: maxTokens });

    // Success helper
    const succeed = (provider: LlmProvider, result: ChatCompletionResponse, fallbackReason?: string): Response => {
      const summary = completionSummary(result);
      const warnings = responseWarnings(result);
      const finalModel = fallbackReason ? (typeof result?.model === 'string' ? result.model : config?.routellm?.model) : model;
      logger.info(fallbackReason ? 'Aanvraag voltooid via fallback' : 'Aanvraag voltooid', {
        request_id: requestId, provider: provider?.name, model: finalModel, selection_reason: selection, task, status: 200,
        latency_ms: Date.now() - started, max_tokens: maxTokens, ...summary, warnings, stripped_params: stripped,
        fallback_used: !!fallbackReason, fallback_reason: fallbackReason,
      });
      if (warnings.length > 0) logger.warn('Antwoord met waarschuwing', { request_id: requestId, model: finalModel, warnings });

      const responseHeaders: Record<string, string> = {
        'X-Request-Id': requestId,
        'X-Router-Provider': provider?.name ?? 'unknown',
        'X-Router-Selection': selection,
        // X-Router-Reason is the documented alias of X-Router-Selection (OpenAI-neutral name).
        'X-Router-Reason': selection,
        'X-Router-Fallback': fallbackReason ? 'true' : 'false',
      };
      if (autoMeta) {
        responseHeaders['X-Router-Auto'] = 'true';
        responseHeaders['X-Router-Task'] = autoMeta.task;
        responseHeaders['X-Router-Task-Source'] = autoMeta.classifiedBy;
      }
      if (finalModel) responseHeaders['X-Router-Model'] = finalModel;
      if (reasoningForwarded) responseHeaders['X-Router-Reasoning'] = reasoningForwarded;
      if (visionOverride) responseHeaders['X-Router-Vision-Override'] = 'true';
      if (fallbackReason) responseHeaders['X-Router-Fallback-Reason'] = fallbackReason;
      if (typeof summary?.finish_reason === 'string') responseHeaders['X-Router-Finish-Reason'] = summary.finish_reason as string;
      Object.assign(responseHeaders, corsHeaders(request, config));
      if (warnings.length > 0) responseHeaders['X-Router-Warning'] = warnings.join(', ');
      if (stripped.length > 0) responseHeaders['X-Router-Stripped-Params'] = stripped.join(', ');

      return jsonResponse(result, 200, responseHeaders);
    };

    // Native path. 1min.ai's OpenAI-compatible /chat/completions rejects image/PDF content parts AND does
    // not support web search, so both image input and web-search grounding go through its native
    // asset+chat API instead (upload each image if any, then chat with optional web-search flags).
    // PDF/document input is not accepted by 1min.ai yet, so it is refused with a clear 422 rather than
    // silently dropped. No fallback is attempted for native requests.
    if (isMultimodal || webSearchRequested) {
      const mm = extractMultimodal(messages);
      if (mm.hasUnsupported) {
        return errorResponse(
          422,
          'pdf_not_supported',
          'Afbeeldingen (beeldinvoer) worden ondersteund, maar PDF-/documentinvoer wordt door de huidige provider (1min.ai) nog niet geaccepteerd. Dit werkt zodra een document-capabele provider wordt toegevoegd.',
          requestId,
        );
      }
      if (mm.images.length > 0 || webSearchRequested) {
        const hasImages = mm.images.length > 0;
        // Marks the native-path response headers with what this request used (image and/or web search).
        const setNativeHeaders = (h: Headers | Record<string, string>): void => {
          const set = (k: string, v: string) => (h instanceof Headers ? h.set(k, v) : void (h[k] = v));
          if (hasImages) set('X-Router-Multimodal', 'image');
          if (webSearchRequested) set('X-Router-Web-Search', 'true');
        };
        const nativeKind = hasImages && webSearchRequested ? 'image+web_search' : hasImages ? 'image' : 'web_search';
        try {
          const result = await oneMinNativeChat({
            apiKey: config.onemin.apiKey,
            baseUrl: config.onemin.baseUrl,
            timeoutMs: config.requestTimeoutMs,
            model,
            prompt: mm.prompt,
            images: mm.images,
            webSearch: webSearchRequested ? { numOfSite: config.webSearch.numOfSite, maxWord: config.webSearch.maxWord } : undefined,
          });
          if (wantStream) {
            const streamHeaders: Record<string, string> = {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-store',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
              'X-Content-Type-Options': 'nosniff',
              'Referrer-Policy': 'no-referrer',
              'X-Request-Id': requestId,
              'X-Router-Provider': primary?.name ?? 'onemin',
              'X-Router-Selection': selection,
              'X-Router-Reason': selection,
              'X-Router-Fallback': 'false',
            };
            setNativeHeaders(streamHeaders);
            if (visionOverride) streamHeaders['X-Router-Vision-Override'] = 'true';
            streamHeaders['X-Router-Model'] = model;
            Object.assign(streamHeaders, corsHeaders(request, config));
            logger.info('Native streamingaanvraag voltooid', {
              request_id: requestId, provider: primary?.name, model, selection_reason: selection,
              native_kind: nativeKind, images: mm.images.length, web_search: webSearchRequested, latency_ms: Date.now() - started,
            });
            return new Response(completionToSSE(result, model), { status: 200, headers: streamHeaders });
          }
          const res = succeed(primary, result);
          setNativeHeaders(res.headers);
          return res;
        } catch (e) {
          const mc = primary.classifyError(e, []);
          logger.warn('Native aanvraag mislukt', {
            request_id: requestId, provider: primary?.name, model, native_kind: nativeKind,
            images: mm.images.length, web_search: webSearchRequested,
            error_class: mc?.errorClass, error_category: mc?.category, upstream_status: mc?.metadata?.upstream_status,
            latency_ms: Date.now() - started,
          });
          const mapped = mapFinalError(mc?.category, mc?.metadata?.upstream_status);
          const errHeaders: Record<string, string> = { 'X-Request-Id': requestId, 'X-Router-Fallback': 'false' };
          setNativeHeaders(errHeaders);
          return jsonResponse(
            { error: { message: mapped.message, type: mapped.status >= 500 ? 'server_error' : 'invalid_request_error', code: mapped.code, request_id: requestId } },
            mapped.status,
            errHeaders,
          );
        }
      }
    }

    // Streaming path (OpenAI-compatible SSE). We only forward the upstream stream once the upstream has
    // accepted the request (2xx + body). A fallback is allowed ONLY here, before any byte reaches the
    // client; once bytes are flowing we never fall back. NB: the concurrency slot is released when this
    // handler returns (see finally), i.e. as soon as the stream is handed off, not when it finishes.
    if (wantStream) {
      const streamResponse = (provider: LlmProvider, upstream: Response, fallbackReason?: string): Response => {
        const finalModel = fallbackReason ? (typeof config?.routellm?.model === 'string' ? config.routellm.model : model) : model;
        logger.info(fallbackReason ? 'Streamingaanvraag gestart via fallback' : 'Streamingaanvraag gestart', {
          request_id: requestId, provider: provider?.name, model: finalModel, selection_reason: selection, task,
          max_tokens: maxTokens, stripped_params: stripped, fallback_used: !!fallbackReason, fallback_reason: fallbackReason,
        });
        const headers: Record<string, string> = {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
          // Disable proxy buffering so chunks reach the client immediately.
          'X-Accel-Buffering': 'no',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'X-Request-Id': requestId,
          'X-Router-Provider': provider?.name ?? 'unknown',
          'X-Router-Selection': selection,
          'X-Router-Reason': selection,
          'X-Router-Fallback': fallbackReason ? 'true' : 'false',
        };
        if (autoMeta) {
          headers['X-Router-Auto'] = 'true';
          headers['X-Router-Task'] = autoMeta.task;
          headers['X-Router-Task-Source'] = autoMeta.classifiedBy;
        }
        if (finalModel) headers['X-Router-Model'] = finalModel;
        if (visionOverride) headers['X-Router-Vision-Override'] = 'true';
        if (fallbackReason) headers['X-Router-Fallback-Reason'] = fallbackReason;
        if (stripped.length > 0) headers['X-Router-Stripped-Params'] = stripped.join(', ');
        Object.assign(headers, corsHeaders(request, config));
        return new Response(upstream.body, { status: 200, headers });
      };

      let streamError: unknown;
      try {
        return streamResponse(primary, await primary.chatCompletionStream(upstreamRequest));
      } catch (e) {
        streamError = e;
      }

      const sc = primary.classifyError(streamError, config.fallbackTriggers);
      logger.info('Foutclassificatie (stream)', {
        request_id: requestId, provider: primary?.name, error_class: sc?.errorClass, error_category: sc?.category,
        fallback_trigger: sc?.trigger, fallback_eligible: sc?.fallbackEligible, reason: sc?.reason, ...(sc?.metadata ?? {}),
      });

      if (sc?.fallbackEligible && fallback && sc?.trigger) {
        logger.warn('Fallback naar tweede provider (stream): tweede betaalde aanvraag', { request_id: requestId, provider: fallback?.name, fallback_reason: sc.trigger });
        try {
          return streamResponse(fallback, await fallback.chatCompletionStream(upstreamRequest), sc.trigger);
        } catch (fe) {
          const fc = fallback.classifyError(fe, []);
          logger.error('Fallback (stream) mislukt', {
            request_id: requestId, provider: fallback?.name, error_class: fc?.errorClass, error_category: fc?.category,
            primary_error_class: sc?.errorClass, latency_ms: Date.now() - started, fallback_used: true, fallback_reason: sc.trigger,
          });
          const mapped = mapFinalError(fc?.category, fc?.metadata?.upstream_status);
          return jsonResponse(
            { error: { message: `Primaire provider en fallback zijn beide mislukt. ${mapped.message}`, type: 'server_error', code: `fallback_${mapped.code}`, request_id: requestId } },
            mapped.status,
            { 'X-Request-Id': requestId, 'X-Router-Fallback': 'true', 'X-Router-Fallback-Reason': sc.trigger },
          );
        }
      }

      logger.warn('Streamingaanvraag mislukt', {
        request_id: requestId, provider: primary?.name, model, selection_reason: selection, upstream_status: sc?.metadata?.upstream_status,
        error_class: sc?.errorClass, error_category: sc?.category, latency_ms: Date.now() - started, fallback_used: false, fallback_configured: !!fallback,
      });
      const mappedStream = mapFinalError(sc?.category, sc?.metadata?.upstream_status);
      return jsonResponse(
        { error: { message: mappedStream.message, type: mappedStream.status >= 500 ? 'server_error' : 'invalid_request_error', code: mappedStream.code, request_id: requestId } },
        mappedStream.status,
        { 'X-Request-Id': requestId, 'X-Router-Fallback': 'false' },
      );
    }

    // Primary call
    let primaryError: unknown;
    try {
      return succeed(primary, await primary.chatCompletion(upstreamRequest));
    } catch (e) {
      primaryError = e;
    }

    // Classify primary error
    const pc = primary.classifyError(primaryError, config.fallbackTriggers);
    logger.info('Foutclassificatie', {
      request_id: requestId, provider: primary?.name, error_class: pc?.errorClass, error_category: pc?.category,
      fallback_trigger: pc?.trigger, fallback_eligible: pc?.fallbackEligible, reason: pc?.reason, ...(pc?.metadata ?? {}),
    });

    // Fallback if eligible
    if (pc?.fallbackEligible && fallback && pc?.trigger) {
      logger.warn('Fallback naar tweede provider: tweede betaalde aanvraag', { request_id: requestId, provider: fallback?.name, fallback_reason: pc.trigger });
      try {
        return succeed(fallback, await fallback.chatCompletion(upstreamRequest), pc.trigger);
      } catch (fallbackError) {
        const fc = fallback.classifyError(fallbackError, []);
        logger.error('Fallback mislukt', {
          request_id: requestId, provider: fallback?.name, error_class: fc?.errorClass, error_category: fc?.category,
          primary_error_class: pc?.errorClass, latency_ms: Date.now() - started, fallback_used: true, fallback_reason: pc.trigger,
        });
        const mapped = mapFinalError(fc?.category, fc?.metadata?.upstream_status);
        const headers: Record<string, string> = {
          'X-Request-Id': requestId,
          'X-Router-Fallback': 'true',
          'X-Router-Fallback-Reason': pc.trigger,
        };
        return jsonResponse(
          { error: { message: `Primaire provider en fallback zijn beide mislukt. ${mapped.message}`, type: 'server_error', code: `fallback_${mapped.code}`, request_id: requestId } },
          mapped.status,
          headers,
        );
      }
    }

    // No fallback
    logger.warn('Aanvraag mislukt', {
      request_id: requestId, provider: primary?.name, model, selection_reason: selection, upstream_status: pc?.metadata?.upstream_status,
      error_class: pc?.errorClass, error_category: pc?.category, fallback_trigger: pc?.trigger, fallback_eligible: pc?.fallbackEligible,
      latency_ms: Date.now() - started, fallback_used: false, fallback_configured: !!fallback,
    });
    const mapped = mapFinalError(pc?.category, pc?.metadata?.upstream_status);
    return jsonResponse(
      { error: { message: mapped.message, type: mapped.status >= 500 ? 'server_error' : 'invalid_request_error', code: mapped.code, request_id: requestId } },
      mapped.status,
      { 'X-Request-Id': requestId, 'X-Router-Fallback': 'false' },
    );
  } catch (e) {
    logger.error('Onverwachte fout in completions-handler', { request_id: requestId, error: (e as Error)?.name });
    return errorResponse(500, 'internal_error', 'Er is een interne fout opgetreden.', requestId);
  } finally {
    inFlight = Math.max(0, inFlight - 1);
  }
}

// Alleen POST toegestaan; GET etc. geven 405.
export async function GET(): Promise<Response> {
  return errorResponse(405, 'method_not_allowed', 'Alleen POST is toegestaan op dit endpoint.');
}

// CORS preflight (no-op unless CORS_ORIGINS is configured).
export async function OPTIONS(request: Request): Promise<Response> {
  try {
    return preflightResponse(request, getRouter().config);
  } catch {
    return new Response(null, { status: 204 });
  }
}
