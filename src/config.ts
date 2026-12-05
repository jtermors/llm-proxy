// Loads and validates configuration from environment variables. Fails fast on invalid input.
import { createHash } from 'node:crypto';
import type { LogLevel, VerifiedPrices } from './types';

export const ONEMIN_BASE_URL = 'https://api.1min.ai/openai/v1';

/** Conservative model-ID syntax check; real availability is verified against GET /models at runtime. */
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const MIN_TOKEN_LENGTH = 32;
/** 1min.ai rejects (does not reduce) output limits above 32,768 tokens (docs, verified 2026-12-05). */
export const ONEMIN_MAX_OUTPUT_TOKENS = 32_768;
/** Below this, reasoning models (e.g. glm-5.3-flash, deepseek-flash) often return empty/truncated (yet charged) answers. */
export const LOW_OUTPUT_TOKENS_WARNING = 256;
/** 1min.ai documents a 100,000-character limit per request (2026-12-05); enforced locally over all message text. */
export const MAX_TOTAL_MESSAGE_CHARS = 100_000;
/** Task types a client may hint via the X-Router-Task header. */
export const TASK_TYPES = ['simple', 'complex'] as const;
export type TaskType = (typeof TASK_TYPES)[number];

/**
 * Conditions under which a failed 1min.ai request may be retried ONCE at RouteLLM.
 * - insufficient_quota: HTTP 429 with error.code "insufficient_quota" — documented by 1min.ai (2026-12-05).
 * - http_402: HTTP 402 — NOT documented by 1min.ai's OpenAI-compatible API.
 * - quota_text_429: HTTP 429 whose body only mentions credit/quota/balance (no code) — NOT documented.
 * - gateway_5xx: HTTP 502/503/504 — NOT documented as "temporary outage, not charged".
 */
export const FALLBACK_TRIGGERS = ['insufficient_quota', 'http_402', 'quota_text_429', 'gateway_5xx'] as const;
export type FallbackTrigger = (typeof FALLBACK_TRIGGERS)[number];
export const VERIFIED_FALLBACK_TRIGGERS: readonly FallbackTrigger[] = ['insufficient_quota'];

export interface Config {
  port: number;
  /** Bind address. Defaults to loopback so the proxy is not exposed by accident. */
  host: string;
  /** Plain proxy token (if configured that way); only kept so the logger can scrub it. */
  proxyAuthToken?: string;
  /** SHA-256 digest of the proxy token clients send as "Authorization: Bearer <token>" on /v1/*. */
  proxyAuthDigest: Buffer;
  /** Optional separate admin token digest; when set, /v1/admin/* also requires "X-Admin-Token". */
  adminTokenDigest?: Buffer;
  adminToken?: string;
  maxConcurrency: number;
  /** Exact allowed browser origins. Empty = no CORS headers at all. */
  corsOrigins: string[];
  /** ISO date on which the administrator last checked INCLUDED_MODELS against the account terms. */
  includedModelsCheckedAt?: string;
  /** Admin-verified prices (MODEL_PRICES + unit/source/check date). */
  verifiedPrices?: VerifiedPrices;
  /** Per-model output limits (each ≤ MAX_OUTPUT_TOKENS). */
  modelMaxOutputTokens: Record<string, number>;
  /** Ordered candidate models per task type (subsets of the allowlist). */
  taskPreferences: Record<TaskType, string[]>;
  /** Allowlisted models able to accept image/PDF (multimodal) input; first available is used when a request carries non-text content. */
  visionModels: string[];
  /** Allowlisted models that accept `reasoning_effort` (OpenAI reasoning models: gpt-5/o3). For all other models reasoning_effort is stripped (they reject it with HTTP 400). */
  reasoningModels: string[];
  /** Web search (native 1min.ai grounding) defaults, applied when a request enables web search. */
  webSearch: { numOfSite: number; maxWord: number };
  /** Sort by price only when the admin opts in AND every available model carries a price. */
  priceSort: boolean;
  onemin: { apiKey: string; baseUrl: string };
  routellm: { enabled: boolean; apiKey?: string; baseUrl?: string; model?: string };
  modelAllowlist: string[];
  /** Optional admin preference; must survive intersection with /models to be used. */
  preferredDefaultModel?: string;
  /** Manual priority (subset of allowlist). Missing allowlist entries are appended in allowlist order. */
  modelPreferenceOrder: string[];
  /** Admin-attested included/unlimited models (subset of allowlist). Not verifiable via the 1min.ai API. */
  includedModels: string[];
  /** Reference input size used only for price-based ranking estimates. */
  priceEstimateInputTokens: number;
  /** Which classified failures may trigger the (paid) fallback. Only used when RouteLLM is enabled. */
  fallbackTriggers: FallbackTrigger[];
  maxOutputTokens: number;
  modelCacheTtlSeconds: number;
  maxRequestBodyBytes: number;
  requestTimeoutMs: number;
  logLevel: LogLevel;
  showCostWarning: boolean;
  trustProxy: boolean | number | string;
  rateLimitPerMinute: number;
  /** When true, GET /models offers the virtual "auto" alias and the chat endpoint resolves it server-side. */
  autoModelEnabled: boolean;
  /** The virtual alias name clients configure once (default "auto"). Must NOT collide with a real allowlisted model. */
  autoModelName: string;
  /** Heuristic thresholds that classify an "auto" request as 'complex' (vs 'simple') when no X-Router-Task is given. */
  autoComplexCharThreshold: number;
  autoComplexMessageCount: number;
}

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Ongeldige configuratie:\n - ${problems.join('\n - ')}`);
    this.name = 'ConfigError';
  }
}

const LOG_LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error', 'silent'];

/** Values copied verbatim from .env.example must never be accepted as real keys. */
const PLACEHOLDER_PATTERN = /^(your_|<|changeme|xxx)/i;

function parseBool(value: string | undefined, def: boolean): boolean {
  if (value === undefined || value.trim() === '') return def;
  const v = value.trim().toLowerCase();
  if (['true', '1', 'yes', 'ja'].includes(v)) return true;
  if (['false', '0', 'no', 'nee'].includes(v)) return false;
  throw new Error(`ongeldige booleaanse waarde "${value}"`);
}

function parseIntInRange(
  name: string,
  value: string | undefined,
  def: number,
  min: number,
  max: number,
  problems: string[],
): number {
  if (value === undefined || value.trim() === '') return def;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    problems.push(`${name} moet een geheel getal zijn tussen ${min} en ${max} (kreeg "${value}")`);
    return def;
  }
  return n;
}

function parseList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s, i, arr) => s.length > 0 && arr.indexOf(s) === i);
}

/** Accepts YYYY-MM-DD that is a real calendar date and not more than one day in the future. */
function parseCheckedDate(name: string, value: string | undefined, problems: string[]): string | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  const d = new Date(`${v}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) {
    problems.push(`${name} moet een datum zijn in het formaat JJJJ-MM-DD (kreeg "${v}")`);
    return undefined;
  }
  if (d.getTime() > Date.now() + 86_400_000) problems.push(`${name} ligt in de toekomst`);
  return v;
}

/** Splits "id:a:b" from the right, so model IDs may themselves contain ':'. */
function splitFromRight(entry: string, parts: number): string[] | undefined {
  const segs = entry.split(':');
  if (segs.length < parts) return undefined;
  const tail = segs.splice(segs.length - (parts - 1));
  return [segs.join(':'), ...tail];
}

function isHttpsUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];

  const oneminKey = env.ONEMIN_API_KEY?.trim() ?? '';
  if (!oneminKey) problems.push('ONEMIN_API_KEY ontbreekt (vereist)');
  else if (PLACEHOLDER_PATTERN.test(oneminKey)) problems.push('ONEMIN_API_KEY bevat nog de voorbeeldwaarde uit .env.example');

  const bool = (name: string, def: boolean): boolean => {
    try {
      return parseBool(env[name], def);
    } catch (e) {
      problems.push(`${name}: ${(e as Error).message}`);
      return def;
    }
  };

  // FALLBACK_ENABLED is an alias for ROUTELLM_ENABLED; either one being true enables fallback.
  const routellmEnabled = bool('ROUTELLM_ENABLED', false) || bool('FALLBACK_ENABLED', false);
  const routellm: Config['routellm'] = { enabled: routellmEnabled };
  if (routellmEnabled) {
    const key = env.ROUTELLM_API_KEY?.trim() ?? '';
    const baseUrl = env.ROUTELLM_BASE_URL?.trim().replace(/\/+$/, '') ?? '';
    const model = env.ROUTELLM_MODEL?.trim() ?? '';
    if (!key || PLACEHOLDER_PATTERN.test(key)) problems.push('ROUTELLM_API_KEY ontbreekt of is een voorbeeldwaarde terwijl fallback aanstaat');
    if (!baseUrl || !isHttpsUrl(baseUrl) || /your-org/i.test(baseUrl))
      problems.push('ROUTELLM_BASE_URL ontbreekt, is geen https-URL, of is nog de voorbeeldwaarde');
    if (!model || PLACEHOLDER_PATTERN.test(model)) problems.push('ROUTELLM_MODEL ontbreekt of is een voorbeeldwaarde terwijl fallback aanstaat');
    routellm.apiKey = key;
    routellm.baseUrl = baseUrl;
    routellm.model = model;
  }

  // No built-in default: model IDs must come from the admin after checking `npm run models`.
  const allowlist = parseList(env.MODEL_ALLOWLIST);
  if (allowlist.length === 0) {
    problems.push("MODEL_ALLOWLIST ontbreekt of is leeg (vereist). Draai 'npm run models' om de echte ID's bij 1min.ai te zien");
  }
  const badIds = allowlist.filter((id) => !MODEL_ID_PATTERN.test(id));
  if (badIds.length > 0) problems.push(`MODEL_ALLOWLIST bevat ongeldige model-ID's: ${badIds.join(', ')}`);
  const placeholderIds = allowlist.filter((id) => PLACEHOLDER_PATTERN.test(id));
  if (placeholderIds.length > 0) problems.push(`MODEL_ALLOWLIST bevat voorbeeldwaarden: ${placeholderIds.join(', ')}`);

  const subsetOfAllowlist = (name: string, ids: string[]): string[] => {
    const outside = ids.filter((id) => !allowlist.includes(id));
    if (outside.length > 0) problems.push(`${name} bevat ID's die niet in MODEL_ALLOWLIST staan: ${outside.join(', ')}`);
    return ids;
  };
  const modelPreferenceOrder = subsetOfAllowlist('MODEL_PREFERENCE_ORDER', parseList(env.MODEL_PREFERENCE_ORDER));
  const includedModels = subsetOfAllowlist('INCLUDED_MODELS', parseList(env.INCLUDED_MODELS));
  const visionModels = subsetOfAllowlist('VISION_MODELS', parseList(env.VISION_MODELS));
  const reasoningModels = subsetOfAllowlist('REASONING_MODELS', parseList(env.REASONING_MODELS));

  const triggerList = env.FALLBACK_TRIGGERS === undefined || env.FALLBACK_TRIGGERS.trim() === ''
    ? [...VERIFIED_FALLBACK_TRIGGERS]
    : parseList(env.FALLBACK_TRIGGERS);
  const badTriggers = triggerList.filter((t) => !(FALLBACK_TRIGGERS as readonly string[]).includes(t));
  if (badTriggers.length > 0) {
    problems.push(`FALLBACK_TRIGGERS bevat onbekende waarden: ${badTriggers.join(', ')} (toegestaan: ${FALLBACK_TRIGGERS.join(', ')})`);
  }

  // Proxy auth: either the plain token (≥32 chars) or its SHA-256 hex digest — exactly one of them.
  const proxyAuthToken = env.PROXY_AUTH_TOKEN?.trim() ?? '';
  const proxyAuthSha = env.PROXY_AUTH_TOKEN_SHA256?.trim().toLowerCase() ?? '';
  let proxyAuthDigest = Buffer.alloc(32);
  if (proxyAuthToken && proxyAuthSha) {
    problems.push('Stel PROXY_AUTH_TOKEN óf PROXY_AUTH_TOKEN_SHA256 in, niet allebei');
  } else if (proxyAuthSha) {
    if (!/^[0-9a-f]{64}$/.test(proxyAuthSha)) problems.push('PROXY_AUTH_TOKEN_SHA256 moet 64 hexadecimale tekens zijn (SHA-256)');
    else proxyAuthDigest = Buffer.from(proxyAuthSha, 'hex');
  } else if (!proxyAuthToken) {
    problems.push('PROXY_AUTH_TOKEN of PROXY_AUTH_TOKEN_SHA256 ontbreekt (vereist; clients sturen het token als Bearer-token)');
  } else if (PLACEHOLDER_PATTERN.test(proxyAuthToken)) problems.push('PROXY_AUTH_TOKEN bevat nog de voorbeeldwaarde');
  else if (proxyAuthToken.length < MIN_TOKEN_LENGTH) problems.push(`PROXY_AUTH_TOKEN moet minimaal ${MIN_TOKEN_LENGTH} tekens zijn`);
  else if (proxyAuthToken === oneminKey || proxyAuthToken === env.ROUTELLM_API_KEY?.trim()) {
    problems.push('PROXY_AUTH_TOKEN mag niet gelijk zijn aan een provider-API-sleutel');
  } else proxyAuthDigest = createHash('sha256').update(proxyAuthToken).digest();

  const adminToken = env.ADMIN_TOKEN?.trim() || undefined;
  if (adminToken) {
    if (PLACEHOLDER_PATTERN.test(adminToken)) problems.push('ADMIN_TOKEN bevat nog de voorbeeldwaarde');
    else if (adminToken.length < MIN_TOKEN_LENGTH) problems.push(`ADMIN_TOKEN moet minimaal ${MIN_TOKEN_LENGTH} tekens zijn`);
    else if ([proxyAuthToken, oneminKey, env.ROUTELLM_API_KEY?.trim()].includes(adminToken)) {
      problems.push('ADMIN_TOKEN moet verschillen van PROXY_AUTH_TOKEN en de provider-sleutels');
    }
  }

  const includedModelsCheckedAt = parseCheckedDate('INCLUDED_MODELS_CHECKED_AT', env.INCLUDED_MODELS_CHECKED_AT, problems);
  if (includedModels.length > 0 && !env.INCLUDED_MODELS_CHECKED_AT?.trim()) {
    problems.push('INCLUDED_MODELS_CHECKED_AT (JJJJ-MM-DD) is verplicht zodra INCLUDED_MODELS is ingesteld');
  }

  // Verified prices: MODEL_PRICES=id:input:output,...  + unit, source and check date (all required together).
  let verifiedPrices: VerifiedPrices | undefined;
  const priceEntries = parseList(env.MODEL_PRICES);
  if (priceEntries.length > 0) {
    const unit = env.MODEL_PRICES_UNIT?.trim() ?? '';
    const source = env.MODEL_PRICES_SOURCE?.trim() ?? '';
    const checkedAt = parseCheckedDate('MODEL_PRICES_CHECKED_AT', env.MODEL_PRICES_CHECKED_AT, problems);
    if (!unit || PLACEHOLDER_PATTERN.test(unit)) problems.push('MODEL_PRICES_UNIT is verplicht bij MODEL_PRICES (bijv. "credits per 1M tokens")');
    if (!source || PLACEHOLDER_PATTERN.test(source)) problems.push('MODEL_PRICES_SOURCE is verplicht bij MODEL_PRICES (URL of omschrijving van de bron)');
    if (!env.MODEL_PRICES_CHECKED_AT?.trim()) problems.push('MODEL_PRICES_CHECKED_AT (JJJJ-MM-DD) is verplicht bij MODEL_PRICES');
    const prices: VerifiedPrices['prices'] = {};
    for (const entry of priceEntries) {
      const parts = splitFromRight(entry, 3);
      const input = Number(parts?.[1]);
      const output = Number(parts?.[2]);
      if (!parts || !parts[0] || parts[1] === '' || parts[2] === '' || !Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) {
        problems.push(`MODEL_PRICES-item "${entry}" is ongeldig (verwacht id:inputprijs:outputprijs, getallen ≥ 0)`);
        continue;
      }
      if (!allowlist.includes(parts[0])) problems.push(`MODEL_PRICES bevat ${parts[0]}, dat niet in MODEL_ALLOWLIST staat`);
      if (prices[parts[0]]) problems.push(`MODEL_PRICES bevat ${parts[0]} dubbel`);
      prices[parts[0]] = { input, output };
    }
    verifiedPrices = { unit, source, checkedAt: checkedAt ?? '', prices };
  }

  const taskPreferences = {} as Record<TaskType, string[]>;
  for (const t of TASK_TYPES) {
    taskPreferences[t] = subsetOfAllowlist(`TASK_PREFERENCE_${t.toUpperCase()}`, parseList(env[`TASK_PREFERENCE_${t.toUpperCase()}`]));
  }

  const corsOrigins = parseList(env.CORS_ORIGINS);
  for (const o of corsOrigins) {
    let ok = false;
    try {
      const u = new URL(o);
      ok = (u.protocol === 'https:' || u.protocol === 'http:') && u.origin === o;
    } catch {
      ok = false;
    }
    if (!ok) problems.push(`CORS_ORIGINS-item "${o}" is geen exacte origin (bijv. https://app.example.nl; geen '*', pad of slash aan het eind)`);
  }

  // Virtual "auto" alias name: syntactically valid and must not shadow a real allowlisted model id.
  const autoModelName = env.AUTO_MODEL_NAME?.trim() || 'auto';
  if (!MODEL_ID_PATTERN.test(autoModelName)) problems.push(`AUTO_MODEL_NAME "${autoModelName}" is geen geldige model-ID`);
  if (allowlist.includes(autoModelName)) {
    problems.push(`AUTO_MODEL_NAME "${autoModelName}" mag niet in MODEL_ALLOWLIST staan (de alias zou met een echt model botsen)`);
  }

  const host = env.HOST?.trim() || '127.0.0.1';

  const logLevel = (env.LOG_LEVEL?.trim().toLowerCase() || 'info') as LogLevel;
  if (!LOG_LEVELS.includes(logLevel)) problems.push(`LOG_LEVEL moet een van ${LOG_LEVELS.join(', ')} zijn`);

  const preferred = env.DEFAULT_MODEL?.trim();
  if (preferred && !allowlist.includes(preferred)) problems.push('DEFAULT_MODEL staat niet in MODEL_ALLOWLIST');

  // TRUST_PROXY: "false" (default), "true", a hop count, or an Express trust string (e.g. "loopback").
  let trustProxy: Config['trustProxy'] = false;
  const tp = env.TRUST_PROXY?.trim();
  if (tp) {
    if (/^\d+$/.test(tp)) trustProxy = Number(tp);
    else if (['true', 'false'].includes(tp.toLowerCase())) trustProxy = tp.toLowerCase() === 'true';
    else trustProxy = tp;
  }

  const config: Config = {
    port: parseIntInRange('PORT', env.PORT, 3000, 1, 65535, problems),
    host,
    proxyAuthToken: proxyAuthToken || undefined,
    proxyAuthDigest,
    adminToken,
    adminTokenDigest: adminToken ? createHash('sha256').update(adminToken).digest() : undefined,
    maxConcurrency: parseIntInRange('MAX_CONCURRENCY', env.MAX_CONCURRENCY, 8, 1, 1000, problems),
    corsOrigins,
    includedModelsCheckedAt,
    verifiedPrices,
    modelMaxOutputTokens: {},
    taskPreferences,
    visionModels,
    reasoningModels,
    webSearch: {
      numOfSite: parseIntInRange('WEB_SEARCH_NUM_SITES', env.WEB_SEARCH_NUM_SITES, 3, 1, 10, problems),
      maxWord: parseIntInRange('WEB_SEARCH_MAX_WORDS', env.WEB_SEARCH_MAX_WORDS, 1000, 100, 10_000, problems),
    },
    priceSort: bool('PRICE_SORT', false),
    onemin: { apiKey: oneminKey, baseUrl: ONEMIN_BASE_URL },
    routellm,
    modelAllowlist: allowlist,
    preferredDefaultModel: preferred || undefined,
    modelPreferenceOrder,
    includedModels,
    priceEstimateInputTokens: parseIntInRange('PRICE_ESTIMATE_INPUT_TOKENS', env.PRICE_ESTIMATE_INPUT_TOKENS, 1000, 1, 10_000_000, problems),
    fallbackTriggers: triggerList.filter((t): t is FallbackTrigger => (FALLBACK_TRIGGERS as readonly string[]).includes(t)),
    // Conservative default (1024) that still leaves room for reasoning tokens; hard upper bound = 1min.ai's documented cap.
    maxOutputTokens: parseIntInRange('MAX_OUTPUT_TOKENS', env.MAX_OUTPUT_TOKENS, 1024, 16, ONEMIN_MAX_OUTPUT_TOKENS, problems),
    modelCacheTtlSeconds: parseIntInRange('MODEL_CACHE_TTL_SECONDS', env.MODEL_CACHE_TTL_SECONDS, 300, 1, 86_400, problems),
    maxRequestBodyBytes: parseIntInRange('MAX_REQUEST_BODY_BYTES', env.MAX_REQUEST_BODY_BYTES, 65_536, 1024, 10_485_760, problems),
    requestTimeoutMs: parseIntInRange('REQUEST_TIMEOUT_MS', env.REQUEST_TIMEOUT_MS, 30_000, 1, 600_000, problems),
    logLevel,
    showCostWarning: bool('SHOW_COST_WARNING', true),
    trustProxy,
    rateLimitPerMinute: parseIntInRange('RATE_LIMIT_PER_MINUTE', env.RATE_LIMIT_PER_MINUTE, 60, 0, 100_000, problems),
    autoModelEnabled: bool('AUTO_MODEL_ENABLED', true),
    autoModelName,
    autoComplexCharThreshold: parseIntInRange('AUTO_COMPLEX_CHAR_THRESHOLD', env.AUTO_COMPLEX_CHAR_THRESHOLD, 6_000, 1, 10_000_000, problems),
    autoComplexMessageCount: parseIntInRange('AUTO_COMPLEX_MESSAGE_COUNT', env.AUTO_COMPLEX_MESSAGE_COUNT, 10, 1, 1_000, problems),
  };

  // Per-model output limits: MODEL_MAX_OUTPUT_TOKENS=id:n,...  (each n in 16..MAX_OUTPUT_TOKENS).
  for (const entry of parseList(env.MODEL_MAX_OUTPUT_TOKENS)) {
    const parts = splitFromRight(entry, 2);
    const n = Number(parts?.[1]);
    if (!parts || !parts[0] || !Number.isInteger(n) || n < 16 || n > config.maxOutputTokens) {
      problems.push(`MODEL_MAX_OUTPUT_TOKENS-item "${entry}" is ongeldig (verwacht id:n met 16 ≤ n ≤ MAX_OUTPUT_TOKENS=${config.maxOutputTokens})`);
      continue;
    }
    if (!allowlist.includes(parts[0])) problems.push(`MODEL_MAX_OUTPUT_TOKENS bevat ${parts[0]}, dat niet in MODEL_ALLOWLIST staat`);
    config.modelMaxOutputTokens[parts[0]] = n;
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
