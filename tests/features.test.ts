// Adapter layer, selection policy, capability stripping, response warnings, admin status, auth variants,
// concurrency, rate limit, CORS, message limits and startup blocking. All HTTP is mocked: no paid calls.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import request from 'supertest';
import { ConfigError, loadConfig } from '../src/config';
import { ProviderError } from '../src/fallback';
import { createOneMinProvider, oneMinModelCapabilities } from '../src/providers/onemin';
import { createProviderRegistry } from '../src/providers/registry';
import { responseWarnings } from '../src/routes/completions';
import {
  FALLBACK_ENV, ONEMIN, ROUTELLM, TEST_PROXY_TOKEN, buildApp, callsTo, completion, json, mockFetch, testConfig,
} from './helpers';

const MODELS = `GET ${ONEMIN}/models`;
const ONEMIN_CHAT = `POST ${ONEMIN}/chat/completions`;
const msgs = [{ role: 'user', content: 'Hoi' }];
const catalog = { data: [{ id: 'glm-5.3-flash' }, { id: 'deepseek-flash' }, { id: 'qwen3.8-flash' }, { id: 'gpt-4o' }] };
const sentBody = (f: jest.Mock) => JSON.parse(String((callsTo(f, `${ONEMIN}/chat`)[0]?.[1] as RequestInit).body));
const okFetch = (model = 'qwen3.8-flash') =>
  mockFetch({ [MODELS]: () => json(200, catalog), [ONEMIN_CHAT]: () => json(200, completion(model)) });

describe('Provider-adapterlaag', () => {
  test('registry: primair 1min.ai, fallback alleen als ingeschakeld', () => {
    expect(createProviderRegistry(testConfig()).fallback).toBeUndefined();
    const r = createProviderRegistry(testConfig(FALLBACK_ENV));
    expect(r.primary.name).toBe('onemin');
    expect(r.fallback?.name).toBe('routellm');
    expect(r.primary.getPricing).toBeUndefined();
    expect(r.primary.getEntitlements).toBeUndefined();
  });

  test('listModels geeft ID + capabilities + benoemde metadata', async () => {
    const f = mockFetch({ [MODELS]: () => json(200, { data: [{ id: 'glm-5.3-flash', owned_by: 'zhipu', created: 1 }, { id: 'qwen3.8-flash' }] }) });
    const models = await createOneMinProvider(testConfig(), f).listModels();
    expect(models[0]).toEqual({
      id: 'glm-5.3-flash',
      capabilities: { unsupportedParams: ['temperature', 'top_p', 'stop', 'presence_penalty', 'frequency_penalty'], source: 'provider_docs' },
      metadata: { owned_by: 'zhipu', created: 1 },
    });
    expect(models[1]?.capabilities.unsupportedParams).toEqual([]);
  });

  test.each([
    [new ProviderError('onemin', 'http', 401), 'auth_config', 'auth_error'],
    [new ProviderError('onemin', 'http', 403), 'auth_config', 'forbidden'],
    [new ProviderError('onemin', 'http', 400), 'invalid_request', 'bad_request'],
    [new ProviderError('onemin', 'http', 429, '{"error":{"code":"insufficient_quota"}}'), 'insufficient_credits', 'insufficient_credits'],
    [new ProviderError('onemin', 'http', 429, 'slow down'), 'rate_limited', 'rate_limited'],
    [new ProviderError('onemin', 'http', 503), 'provider_unavailable', 'provider_unavailable'],
    [new ProviderError('onemin', 'timeout'), 'timeout_network', 'timeout'],
    [new ProviderError('onemin', 'network'), 'timeout_network', 'network_error'],
    [new ProviderError('onemin', 'http', 500), 'unknown', 'upstream_error'],
    [new Error('x'), 'unknown', 'upstream_error'],
  ])('classifyError %#: → %s (detail %s)', (err, cls, category) => {
    const c = createOneMinProvider(testConfig()).classifyError(err, ['insufficient_quota']);
    expect(c.errorClass).toBe(cls);
    expect(c.category).toBe(category);
  });

  test('classifyError: alleen insufficient_quota is standaard fallback-geschikt; detail als metadata', () => {
    const p = createOneMinProvider(testConfig());
    const c = p.classifyError(new ProviderError('onemin', 'http', 429, '{"error":{"code":"insufficient_quota"}}'), ['insufficient_quota']);
    expect(c).toMatchObject({ fallbackEligible: true, trigger: 'insufficient_quota', metadata: { upstream_status: 429, upstream_error_code: 'insufficient_quota' } });
    expect(p.classifyError(new ProviderError('onemin', 'http', 503), ['insufficient_quota']).fallbackEligible).toBe(false);
  });
});

describe('Selectie: taakvoorkeur, outputlimiet, capabilities', () => {
  test('X-Router-Task kiest het eerste beschikbare model uit TASK_PREFERENCE_<TAAK>', async () => {
    const f = okFetch();
    const { app } = buildApp(f, { TASK_PREFERENCE_COMPLEX: 'qwen3.8-flash,deepseek-flash', TASK_PREFERENCE_SIMPLE: 'glm-5.3-flash' });
    const res = await request(app).post('/v1/chat/completions').set('X-Router-Task', 'complex').send({ messages: msgs });
    expect(res.status).toBe(200);
    expect(res.headers['x-router-selection']).toBe('task_preference');
    expect(sentBody(f).model).toBe('qwen3.8-flash');
  });

  test('taakvoorkeur zonder beschikbaar model → standaardmodel; expliciet model gaat altijd voor', async () => {
    const f = mockFetch({ [MODELS]: () => json(200, { data: [{ id: 'deepseek-flash' }] }), [ONEMIN_CHAT]: () => json(200, completion('deepseek-flash')) });
    const { app } = buildApp(f, { TASK_PREFERENCE_SIMPLE: 'glm-5.3-flash' });
    const res = await request(app).post('/v1/chat/completions').set('X-Router-Task', 'simple').send({ messages: msgs });
    expect(res.headers['x-router-selection']).toBe('admin_preference');
    expect(sentBody(f).model).toBe('deepseek-flash');

    const f2 = okFetch();
    const { app: app2 } = buildApp(f2, { TASK_PREFERENCE_SIMPLE: 'glm-5.3-flash' });
    const res2 = await request(app2).post('/v1/chat/completions').set('X-Router-Task', 'simple').send({ model: 'qwen3.8-flash', messages: msgs });
    expect(res2.headers['x-router-selection']).toBe('client_requested');
  });

  test('ongeldige X-Router-Task → 400 zonder upstream-aanroep', async () => {
    const f = okFetch();
    const { app } = buildApp(f);
    const res = await request(app).post('/v1/chat/completions').set('X-Router-Task', 'hard').send({ messages: msgs });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_task');
    expect(f).not.toHaveBeenCalled();
  });

  test('MODEL_MAX_OUTPUT_TOKENS begrenst per model; client kan alleen lager vragen', async () => {
    const env = { MODEL_MAX_OUTPUT_TOKENS: 'qwen3.8-flash:300' };
    for (const [asked, expected] of [[undefined, 300], [5000, 300], [100, 100]] as const) {
      const f = okFetch();
      const { app } = buildApp(f, env);
      await request(app).post('/v1/chat/completions').send({ model: 'qwen3.8-flash', messages: msgs, ...(asked ? { max_tokens: asked } : {}) });
      expect(sentBody(f).max_tokens).toBe(expected);
    }
  });

  test.each([[0], [1.5], ['100'], [-3]])('ongeldige max_tokens %j → 400', async (v) => {
    const f = okFetch();
    const { app } = buildApp(f);
    const res = await request(app).post('/v1/chat/completions').send({ model: 'qwen3.8-flash', messages: msgs, max_tokens: v });
    expect(res.status).toBe(400);
    expect(f).not.toHaveBeenCalled();
  });

  test('DeepSeek/GLM: sampling-parameters worden verwijderd en gemeld; Qwen: doorgegeven', async () => {
    const params = { temperature: 0.5, top_p: 0.9, stop: ['x'], presence_penalty: 0.1, frequency_penalty: 0.2 };
    const f = okFetch('deepseek-flash');
    const { app } = buildApp(f);
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-flash', messages: msgs, ...params });
    expect(res.status).toBe(200);
    expect(res.headers['x-router-stripped-params']).toBe('temperature, top_p, presence_penalty, frequency_penalty, stop');
    const body = sentBody(f);
    for (const k of Object.keys(params)) expect(body).not.toHaveProperty(k);

    const f2 = okFetch();
    const { app: app2 } = buildApp(f2);
    const res2 = await request(app2).post('/v1/chat/completions').send({ model: 'qwen3.8-flash', messages: msgs, temperature: 0.5 });
    expect(res2.headers['x-router-stripped-params']).toBeUndefined();
    expect(sentBody(f2).temperature).toBe(0.5);
    expect(oneMinModelCapabilities('GLM-5').unsupportedParams.length).toBe(5);
  });

  test('client kan geen provider kiezen: X-Router-Provider/provider-veld worden genegeerd', async () => {
    const f = okFetch();
    const { app } = buildApp(f, FALLBACK_ENV);
    const res = await request(app).post('/v1/chat/completions').set('X-Router-Provider', 'routellm').send({ model: 'qwen3.8-flash', messages: msgs, provider: 'routellm' });
    expect(res.headers['x-router-provider']).toBe('onemin');
    expect(res.headers['x-router-fallback']).toBe('false');
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
    expect(sentBody(f)).not.toHaveProperty('provider');
  });
});

describe('Antwoordsignalen (geen automatische herhaling)', () => {
  const resp = (message: Record<string, unknown>, finish_reason = 'stop') => ({ choices: [{ index: 0, message, finish_reason }] });
  test.each([
    [resp({ role: 'assistant', content: 'ok' }), []],
    [resp({ role: 'assistant', content: 'deels' }, 'length'), ['truncated']],
    [resp({ role: 'assistant', content: '' }), ['empty_content']],
    [resp({ role: 'assistant', content: null, refusal: 'Dat kan ik niet doen.' }), ['refusal']],
    [resp({ role: 'assistant', content: '' }, 'content_filter'), ['content_filter', 'empty_content']],
    [resp({ role: 'assistant', content: null, tool_calls: [{ id: 't' }] }, 'tool_calls'), []],
  ])('responseWarnings %#', (r, expected) => {
    expect(responseWarnings(r)).toEqual(expected);
  });

  test('weigering: X-Router-Warning=refusal, één upstream-aanroep', async () => {
    const refusal = { ...completion('qwen3.8-flash'), choices: [{ index: 0, message: { role: 'assistant', content: null, refusal: 'Nee.' }, finish_reason: 'stop' }] };
    const f = mockFetch({ [MODELS]: () => json(200, catalog), [ONEMIN_CHAT]: () => json(200, refusal) });
    const { app } = buildApp(f, FALLBACK_ENV);
    const res = await request(app).post('/v1/chat/completions').send({ model: 'qwen3.8-flash', messages: msgs });
    expect(res.status).toBe(200);
    expect(res.headers['x-router-warning']).toBe('refusal');
    expect(res.body.choices[0].message.refusal).toBe('Nee.');
    expect(callsTo(f, `${ONEMIN}/chat`)).toHaveLength(1);
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
  });
});

describe('Admin-status en health', () => {
  const STATUS_ENV = {
    ...FALLBACK_ENV,
    INCLUDED_MODELS: 'qwen3.8-flash',
    INCLUDED_MODELS_CHECKED_AT: '2026-12-01',
    TASK_PREFERENCE_SIMPLE: 'glm-5.3-flash',
    PRICE_SORT: 'true',
    MODEL_PRICES: 'glm-5.3-flash:1:2,deepseek-flash:1:1,qwen3.8-flash:3:3',
    MODEL_PRICES_UNIT: 'credits per 1M tokens',
    MODEL_PRICES_SOURCE: 'https://example.invalid/prijzen',
    MODEL_PRICES_CHECKED_AT: '2026-12-02',
  };

  test('status toont catalogus, beleid en controledata; lekt geen geheimen', async () => {
    const f = okFetch();
    const { app, resolver } = buildApp(f, STATUS_ENV);
    let res = await request(app).get('/v1/admin/status');
    expect(res.status).toBe(200);
    expect(res.body.catalog.state).toBe('not_loaded');
    expect(f).not.toHaveBeenCalled(); // status never triggers a provider call

    await resolver.getModels();
    res = await request(app).get('/v1/admin/status');
    expect(res.headers['cache-control']).toBe('no-store');
    const b = res.body;
    expect(b.catalog.state).toBe('ok');
    expect(typeof b.catalog.fetched_at).toBe('string');
    expect(b.catalog.available_models[0]).toEqual({ id: 'qwen3.8-flash', rank_reason: 'included_manual', max_output_tokens: 1024 });
    expect(b.catalog.available_models[1].rank_reason).toBe('verified_price');
    expect(b.included_models).toMatchObject({ models: ['qwen3.8-flash'], set_by: 'administrator', checked_at: '2026-12-01' });
    expect(b.pricing.verified_prices).toMatchObject({ source: 'https://example.invalid/prijzen', unit: 'credits per 1M tokens', checked_at: '2026-12-02' });
    expect(b.task_preferences.simple).toEqual(['glm-5.3-flash']);
    expect(b.fallback).toEqual({ enabled: true, triggers: ['insufficient_quota'] });
    const text = JSON.stringify(b);
    for (const secret of [TEST_PROXY_TOKEN, FALLBACK_ENV.ROUTELLM_API_KEY, testConfig().onemin.apiKey, ROUTELLM]) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/balance|saldo|credits_remaining/i);
  });

  test('status na mislukte catalogus-refresh: error zonder upstream-body', async () => {
    const f = mockFetch({ [MODELS]: () => json(401, { error: { message: 'secret detail' } }) });
    const { app, resolver } = buildApp(f);
    await expect(resolver.getModels()).rejects.toThrow();
    const res = await request(app).get('/v1/admin/status');
    expect(res.body.catalog.state).toBe('error');
    expect(res.body.catalog.last_error).toBe('GET /models gaf HTTP 401');
    expect(JSON.stringify(res.body)).not.toContain('secret detail');
  });

  test('status vereist proxy-token; met ADMIN_TOKEN ook X-Admin-Token', async () => {
    const admin = 'admin-token-for-tests-only-0123456789abcdef';
    const { app } = buildApp(okFetch(), { ADMIN_TOKEN: admin }, { autoAuth: false });
    expect((await request(app).get('/v1/admin/status')).status).toBe(401);
    const auth = `Bearer ${TEST_PROXY_TOKEN}`;
    expect((await request(app).get('/v1/admin/status').set('Authorization', auth)).status).toBe(403);
    expect((await request(app).get('/v1/admin/status').set('Authorization', auth).set('X-Admin-Token', 'wrong')).status).toBe(403);
    expect((await request(app).get('/v1/admin/status').set('Authorization', auth).set('X-Admin-Token', admin)).status).toBe(200);
  });

  test('/health geeft alleen status ok', async () => {
    const res = await request(buildApp(okFetch(), FALLBACK_ENV, { autoAuth: false }).app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });
});

describe('Beveiliging: auth-varianten, concurrency, rate limit, CORS, berichtlimiet', () => {
  test('PROXY_AUTH_TOKEN_SHA256 als alternatief voor het platte token', async () => {
    const token = 'sha-only-token-for-tests-0123456789abcdef';
    const sha = createHash('sha256').update(token).digest('hex');
    const { app } = buildApp(okFetch(), { PROXY_AUTH_TOKEN: '', PROXY_AUTH_TOKEN_SHA256: sha }, { autoAuth: false });
    expect((await request(app).get('/v1/models').set('Authorization', `Bearer ${sha}`)).status).toBe(401);
    expect((await request(app).get('/v1/models').set('Authorization', `Bearer ${token}`)).status).toBe(200);
  });

  test('MAX_CONCURRENCY: verzoek boven de limiet → 503 router_busy, zonder upstream-aanroep', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const f = mockFetch({
      [MODELS]: () => json(200, catalog),
      [ONEMIN_CHAT]: async () => {
        await gate;
        return json(200, completion('qwen3.8-flash'));
      },
    });
    const { app } = buildApp(f, { MAX_CONCURRENCY: '1' });
    const server = app.listen(0);
    try {
      const first = request(server).post('/v1/chat/completions').send({ model: 'qwen3.8-flash', messages: msgs }).then((r) => r);
      for (let i = 0; i < 50 && callsTo(f, `${ONEMIN}/chat`).length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      const second = await request(server).post('/v1/chat/completions').send({ model: 'qwen3.8-flash', messages: msgs });
      expect(second.status).toBe(503);
      expect(second.body.error.code).toBe('router_busy');
      expect(second.headers['retry-after']).toBe('1');
      release();
      expect((await first).status).toBe(200);
      expect(callsTo(f, `${ONEMIN}/chat`)).toHaveLength(1);
      // Slot is released afterwards.
      expect((await request(server).post('/v1/chat/completions').send({ model: 'qwen3.8-flash', messages: msgs })).status).toBe(200);
    } finally {
      server.close();
    }
  });

  test('rate limit → 429 router_rate_limited', async () => {
    const { app } = buildApp(okFetch(), { RATE_LIMIT_PER_MINUTE: '2' });
    await request(app).get('/health');
    await request(app).get('/health');
    const res = await request(app).get('/health');
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('router_rate_limited');
  });

  test('CORS standaard uit; met CORS_ORIGINS alleen exacte origin, preflight vóór auth', async () => {
    const off = buildApp(okFetch(), {}, { autoAuth: false }).app;
    const r0 = await request(off).get('/health').set('Origin', 'https://app.example.nl');
    expect(r0.headers['access-control-allow-origin']).toBeUndefined();

    const on = buildApp(okFetch(), { CORS_ORIGINS: 'https://app.example.nl' }, { autoAuth: false }).app;
    const pre = await request(on).options('/v1/chat/completions').set('Origin', 'https://app.example.nl');
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe('https://app.example.nl');
    expect(pre.headers['access-control-allow-headers']).toContain('Authorization');
    const other = await request(on).get('/health').set('Origin', 'https://evil.example');
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
    expect(() => testConfig({ CORS_ORIGINS: '*' })).toThrow(/CORS_ORIGINS/);
  });

  test('meer dan 100.000 tekens aan berichten → 400 zonder upstream-aanroep', async () => {
    const f = okFetch();
    const { app } = buildApp(f, { MAX_REQUEST_BODY_BYTES: '500000' });
    const big = [{ role: 'user', content: 'a'.repeat(60_000) }, { role: 'user', content: [{ type: 'text', text: 'b'.repeat(40_001) }] }];
    const res = await request(app).post('/v1/chat/completions').send({ model: 'qwen3.8-flash', messages: big });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain('100000');
    expect(f).not.toHaveBeenCalled();
  });
});

describe('Configuratie: nieuwe velden', () => {
  test('INCLUDED_MODELS vereist INCLUDED_MODELS_CHECKED_AT (geldige, niet-toekomstige datum)', () => {
    expect(() => testConfig({ INCLUDED_MODELS: 'qwen3.8-flash' })).toThrow(/INCLUDED_MODELS_CHECKED_AT/);
    expect(() => testConfig({ INCLUDED_MODELS: 'qwen3.8-flash', INCLUDED_MODELS_CHECKED_AT: '2026-13-01' })).toThrow(/JJJJ-MM-DD/);
    expect(() => testConfig({ INCLUDED_MODELS: 'qwen3.8-flash', INCLUDED_MODELS_CHECKED_AT: '2999-01-01' })).toThrow(/toekomst/);
    expect(testConfig({ INCLUDED_MODELS: 'qwen3.8-flash', INCLUDED_MODELS_CHECKED_AT: '2026-12-01' }).includedModelsCheckedAt).toBe('2026-12-01');
  });

  test('MODEL_PRICES vereist eenheid, bron en datum; ongeldige prijzen geweigerd', () => {
    expect(() => testConfig({ MODEL_PRICES: 'qwen3.8-flash:1:2' })).toThrow(ConfigError);
    const meta = { MODEL_PRICES_UNIT: 'credits per 1M tokens', MODEL_PRICES_SOURCE: 'https://example.invalid', MODEL_PRICES_CHECKED_AT: '2026-12-01' };
    expect(() => testConfig({ ...meta, MODEL_PRICES: 'qwen3.8-flash:-1:2' })).toThrow(/ongeldig/);
    expect(() => testConfig({ ...meta, MODEL_PRICES: 'qwen3.8-flash:abc:2' })).toThrow(/ongeldig/);
    expect(() => testConfig({ ...meta, MODEL_PRICES: 'gpt-4o:1:2' })).toThrow(/niet in MODEL_ALLOWLIST/);
    const c = testConfig({ ...meta, MODEL_PRICES: 'qwen3.8-flash:0.5:2' });
    expect(c.verifiedPrices).toEqual({ unit: meta.MODEL_PRICES_UNIT, source: meta.MODEL_PRICES_SOURCE, checkedAt: '2026-12-01', prices: { 'qwen3.8-flash': { input: 0.5, output: 2 } } });
    expect(c.priceSort).toBe(false); // PRICE_SORT default false
  });

  test('MODEL_MAX_OUTPUT_TOKENS: ≤ MAX_OUTPUT_TOKENS, ID in allowlist', () => {
    expect(() => testConfig({ MODEL_MAX_OUTPUT_TOKENS: 'qwen3.8-flash:5000' })).toThrow(/MODEL_MAX_OUTPUT_TOKENS/);
    expect(() => testConfig({ MODEL_MAX_OUTPUT_TOKENS: 'gpt-4o:100' })).toThrow(/niet in MODEL_ALLOWLIST/);
    expect(testConfig({ MODEL_MAX_OUTPUT_TOKENS: 'qwen3.8-flash:512' }).modelMaxOutputTokens).toEqual({ 'qwen3.8-flash': 512 });
  });

  test('taakvoorkeur alleen uit allowlist; token-varianten exclusief; ADMIN_TOKEN-eisen', () => {
    expect(() => testConfig({ TASK_PREFERENCE_COMPLEX: 'gpt-4o' })).toThrow(/TASK_PREFERENCE_COMPLEX/);
    expect(() => testConfig({ PROXY_AUTH_TOKEN_SHA256: 'a'.repeat(64) })).toThrow(/niet allebei/);
    expect(() => testConfig({ PROXY_AUTH_TOKEN: '', PROXY_AUTH_TOKEN_SHA256: 'xyz' })).toThrow(/64 hexadecimale/);
    expect(() => testConfig({ ADMIN_TOKEN: 'kort' })).toThrow(/ADMIN_TOKEN/);
    expect(() => testConfig({ ADMIN_TOKEN: TEST_PROXY_TOKEN })).toThrow(/ADMIN_TOKEN moet verschillen/);
  });

  test('loadConfig zonder geheimen faalt met duidelijke melding', () => {
    expect(() => loadConfig({ MODEL_ALLOWLIST: 'x' })).toThrow(/ONEMIN_API_KEY ontbreekt/);
  });
});

describe('Opstarten (echt proces)', () => {
  const root = path.resolve(__dirname, '..');
  const run = (env: Record<string, string>) =>
    spawnSync(process.execPath, ['-r', 'ts-node/register/transpile-only', 'src/index.ts'], {
      cwd: root,
      env: { PATH: process.env.PATH ?? '', ...env },
      encoding: 'utf8',
      timeout: 20_000,
    });

  test('voorbeeldwaarden uit .env.example blokkeren de start (exit 1, geen sleutel in output)', () => {
    const r = run({ ONEMIN_API_KEY: 'your_1min_ai_api_key_here', PROXY_AUTH_TOKEN: 'your_proxy_token_here', MODEL_ALLOWLIST: 'your_model_id' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Configuratie ongeldig');
    expect(r.stderr).toContain('ONEMIN_API_KEY bevat nog de voorbeeldwaarde');
  }, 30_000);

  test('ontbrekende geheimen blokkeren de start', () => {
    const r = run({});
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('ONEMIN_API_KEY ontbreekt');
    expect(r.stderr).toContain('PROXY_AUTH_TOKEN of PROXY_AUTH_TOKEN_SHA256 ontbreekt');
  }, 30_000);
});
