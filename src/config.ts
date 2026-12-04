// Loads and validates configuration from environment variables. Fails fast on invalid input.
import type { LogLevel } from './types';

export const ONEMIN_BASE_URL = 'https://api.1min.ai/openai/v1';

/** Conservative model-ID syntax check; real availability is verified against GET /models at runtime. */
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const MIN_TOKEN_LENGTH = 32;

export interface Config {
  port: number;
  /** Bind address. Defaults to loopback so the proxy is not exposed by accident. */
  host: string;
  /** Shared secret clients must send as "Authorization: Bearer <token>" on /v1/*. */
  proxyAuthToken: string;
  /** Sort by price only when the admin opts in AND every available model carries a price. */
  priceSort: boolean;
  onemin: { apiKey: string; baseUrl: string };
  routellm: { enabled: boolean; apiKey?: string; baseUrl?: string; model?: string };
  modelAllowlist: string[];
  /** Optional admin preference; must survive intersection with /models to be used. */
  preferredDefaultModel?: string;
  maxOutputTokens: number;
  modelCacheTtlSeconds: number;
  maxRequestBodyBytes: number;
  requestTimeoutMs: number;
  logLevel: LogLevel;
  showCostWarning: boolean;
  trustProxy: boolean | number | string;
  rateLimitPerMinute: number;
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
  const allowlist = (env.MODEL_ALLOWLIST ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s, i, arr) => s.length > 0 && arr.indexOf(s) === i);
  if (allowlist.length === 0) {
    problems.push("MODEL_ALLOWLIST ontbreekt of is leeg (vereist). Draai 'npm run models' om de echte ID's bij 1min.ai te zien");
  }
  const badIds = allowlist.filter((id) => !MODEL_ID_PATTERN.test(id));
  if (badIds.length > 0) problems.push(`MODEL_ALLOWLIST bevat ongeldige model-ID's: ${badIds.join(', ')}`);

  const proxyAuthToken = env.PROXY_AUTH_TOKEN?.trim() ?? '';
  if (!proxyAuthToken) problems.push('PROXY_AUTH_TOKEN ontbreekt (vereist; clients sturen dit als Bearer-token)');
  else if (PLACEHOLDER_PATTERN.test(proxyAuthToken)) problems.push('PROXY_AUTH_TOKEN bevat nog de voorbeeldwaarde');
  else if (proxyAuthToken.length < MIN_TOKEN_LENGTH) problems.push(`PROXY_AUTH_TOKEN moet minimaal ${MIN_TOKEN_LENGTH} tekens zijn`);
  else if (proxyAuthToken === oneminKey || proxyAuthToken === env.ROUTELLM_API_KEY?.trim()) {
    problems.push('PROXY_AUTH_TOKEN mag niet gelijk zijn aan een provider-API-sleutel');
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
    proxyAuthToken,
    priceSort: bool('PRICE_SORT', false),
    onemin: { apiKey: oneminKey, baseUrl: ONEMIN_BASE_URL },
    routellm,
    modelAllowlist: allowlist,
    preferredDefaultModel: preferred || undefined,
    maxOutputTokens: parseIntInRange('MAX_OUTPUT_TOKENS', env.MAX_OUTPUT_TOKENS, 2048, 1, 1_000_000, problems),
    modelCacheTtlSeconds: parseIntInRange('MODEL_CACHE_TTL_SECONDS', env.MODEL_CACHE_TTL_SECONDS, 300, 1, 86_400, problems),
    maxRequestBodyBytes: parseIntInRange('MAX_REQUEST_BODY_BYTES', env.MAX_REQUEST_BODY_BYTES, 65_536, 1024, 10_485_760, problems),
    requestTimeoutMs: parseIntInRange('REQUEST_TIMEOUT_MS', env.REQUEST_TIMEOUT_MS, 30_000, 1, 600_000, problems),
    logLevel,
    showCostWarning: bool('SHOW_COST_WARNING', true),
    trustProxy,
    rateLimitPerMinute: parseIntInRange('RATE_LIMIT_PER_MINUTE', env.RATE_LIMIT_PER_MINUTE, 60, 0, 100_000, problems),
  };

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
