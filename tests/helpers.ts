// Test helpers: a URL-routing fetch mock and an app factory with fake (non-secret) config.
import express from 'express';
import { loadConfig, type Config } from '../src/config';
import { createLogger } from '../src/logger';
import { ModelResolver } from '../src/modelResolver';
import { createOneMinProvider } from '../src/providers/onemin';
import { createRouteLlmProvider } from '../src/providers/routellm';
import { createApp } from '../src/server';
import type { FetchLike } from '../src/types';

export const ONEMIN = 'https://api.1min.ai/openai/v1';
export const ROUTELLM = 'https://routellm.test.invalid/v1';

export type Route = (url: string, init?: RequestInit) => Promise<Response> | Response;

export function json(status: number, body: unknown): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export const completion = (model: string, content = 'Hallo!') => ({
  id: 'chatcmpl-test',
  object: 'chat.completion',
  model,
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
});

export const modelsResponse = { object: 'list', data: [{ id: 'deepseek-flash' }, { id: 'qwen3.8-flash' }, { id: 'gpt-4o' }] };

/** Creates a jest fetch mock. `routes` maps "METHOD URL" → handler. Unknown URLs fail the test loudly. */
export function mockFetch(routes: Record<string, Route>): jest.Mock & FetchLike {
  return jest.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`;
    const handler = routes[key];
    if (!handler) throw new Error(`Onverwachte fetch: ${key}`);
    return handler(url, init);
  }) as jest.Mock & FetchLike;
}

/** Fake proxy token for tests only (not a real secret). */
export const TEST_PROXY_TOKEN = 'test-proxy-token-0123456789abcdef-not-real';

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    ONEMIN_API_KEY: 'test-onemin-key-not-real',
    PROXY_AUTH_TOKEN: TEST_PROXY_TOKEN,
    MODEL_ALLOWLIST: 'glm-5.3-flash,deepseek-flash,qwen3.8-flash',
    LOG_LEVEL: 'silent',
    RATE_LIMIT_PER_MINUTE: '0',
    ...overrides,
  });
}

export const FALLBACK_ENV = {
  ROUTELLM_ENABLED: 'true',
  ROUTELLM_API_KEY: 'test-routellm-key-not-real',
  ROUTELLM_BASE_URL: ROUTELLM,
  ROUTELLM_MODEL: 'route-llm',
};

/**
 * Builds the app. By default a thin wrapper injects the valid proxy token when the test did not set
 * an Authorization header, so scenario tests focus on routing. Pass `{ autoAuth: false }` to test auth.
 */
export function buildApp(
  fetchImpl: FetchLike,
  env: Record<string, string> = {},
  opts: { autoAuth?: boolean; logSink?: (line: string) => void } = {},
) {
  const config = testConfig(env);
  // With a logSink, log at debug level WITHOUT the secret-scrubbing safety net, so a leak test proves the code
  // never passes keys/prompts to the logger in the first place.
  const logger = opts.logSink ? createLogger('debug', [], opts.logSink) : createLogger('silent');
  const primary = createOneMinProvider(config, fetchImpl);
  const resolver = new ModelResolver(config, logger, primary);
  const inner = createApp({ config, logger, resolver, primary, fallback: createRouteLlmProvider(config, fetchImpl) });
  if (opts.autoAuth === false) return { app: inner, config, resolver };
  const app = express();
  app.use((req, _res, next) => {
    if (!req.headers.authorization) req.headers.authorization = `Bearer ${TEST_PROXY_TOKEN}`;
    next();
  });
  app.use(inner);
  return { app, config, resolver };
}

export function callsTo(fetchMock: jest.Mock, prefix: string): unknown[][] {
  return fetchMock.mock.calls.filter((c) => String(c[0]).startsWith(prefix));
}

/** Resolver backed by the real 1min.ai adapter over a mocked fetch. */
export function resolverFor(config: Config, fetchImpl: FetchLike, now?: () => number): ModelResolver {
  return new ModelResolver(config, createLogger('silent'), createOneMinProvider(config, fetchImpl), now);
}
