// Test helpers: a URL-routing fetch mock and an app factory with fake (non-secret) config.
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

export const modelsResponse = { object: 'list', data: [{ id: 'deepseek-chat' }, { id: 'qwen-plus' }, { id: 'gpt-4o' }] };

/** Creates a jest fetch mock. `routes` maps "METHOD URL" → handler. Unknown URLs fail the test loudly. */
export function mockFetch(routes: Record<string, Route>): jest.Mock & FetchLike {
  return jest.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`;
    const handler = routes[key];
    if (!handler) throw new Error(`Onverwachte fetch: ${key}`);
    return handler(url, init);
  }) as jest.Mock & FetchLike;
}

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    ONEMIN_API_KEY: 'test-onemin-key-not-real',
    MODEL_ALLOWLIST: 'glm-5-3-flash,deepseek-chat,qwen-plus',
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

export function buildApp(fetchImpl: FetchLike, env: Record<string, string> = {}) {
  const config = testConfig(env);
  const logger = createLogger('silent');
  const resolver = new ModelResolver(config, logger, fetchImpl);
  const app = createApp({
    config,
    logger,
    resolver,
    primary: createOneMinProvider(config, fetchImpl),
    fallback: createRouteLlmProvider(config, fetchImpl),
  });
  return { app, config };
}

export function callsTo(fetchMock: jest.Mock, prefix: string): unknown[][] {
  return fetchMock.mock.calls.filter((c) => String(c[0]).startsWith(prefix));
}
