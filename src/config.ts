// Loads and validates configuration from environment variables. Fails fast on invalid input.
import type { LogLevel } from './types';

export const ONEMIN_BASE_URL = 'https://api.1min.ai/openai/v1';

export const DEFAULT_ALLOWLIST = 'glm-5-3-flash,deepseek-chat,deepseek-coder,qwen-turbo,qwen-plus';

export interface Config {
  port: number;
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

  const allowlist = (env.MODEL_ALLOWLIST ?? DEFAULT_ALLOWLIST)
    .split(',')
    .map((s) => s.trim())
    .filter((s, i, arr) => s.length > 0 && arr.indexOf(s) === i);
  if (allowlist.length === 0) problems.push('MODEL_ALLOWLIST is leeg');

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
