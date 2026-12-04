// Structured JSON logger. Never logs API keys, Authorization headers or full prompt content.
import type { LogLevel } from './types';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

/** Keys whose values are always redacted, wherever they appear in a log record. */
const SENSITIVE_KEY = /^(authorization|api[_-]?key|apikey|x-api-key|password|secret|cookie|set-cookie)$/i;

export const PROMPT_PREVIEW_CHARS = 50;

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

/** Truncates prompt text for logging (max 50 chars). */
export function promptPreview(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined;
  return text.length > PROMPT_PREVIEW_CHARS ? `${text.slice(0, PROMPT_PREVIEW_CHARS)}…` : text;
}

export function createLogger(
  level: LogLevel,
  secrets: Array<string | undefined> = [],
  sink: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): Logger {
  // Any configured secret value is scrubbed from all string output as a last line of defence.
  const knownSecrets = secrets.filter((s): s is string => typeof s === 'string' && s.length >= 8);

  const scrubString = (s: string): string =>
    knownSecrets.reduce((acc, secret) => acc.split(secret).join('[GEREDIGEERD]'), s);

  const sanitize = (value: unknown, depth = 0): unknown => {
    if (depth > 6) return '[te diep]';
    if (typeof value === 'string') return scrubString(value);
    if (Array.isArray(value)) return value.map((v) => sanitize(v, depth + 1));
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = SENSITIVE_KEY.test(k) ? '[GEREDIGEERD]' : sanitize(v, depth + 1);
      }
      return out;
    }
    return value;
  };

  const write = (lvl: Exclude<LogLevel, 'silent'>, msg: string, fields?: Record<string, unknown>): void => {
    if (ORDER[lvl] < ORDER[level]) return;
    const record = { ts: new Date().toISOString(), level: lvl, msg: scrubString(msg), ...(sanitize(fields ?? {}) as object) };
    try {
      sink(JSON.stringify(record));
    } catch {
      // Logging must never crash the process.
    }
  };

  return {
    debug: (m, f) => write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
  };
}
