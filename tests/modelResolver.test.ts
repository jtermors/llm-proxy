// Scenario 9: model resolver (intersection, pricing sort, allowlist order, caching) + config + logger.
import { ConfigError, loadConfig } from '../src/config';
import { createLogger } from '../src/logger';
import { ModelResolver, extractInputCost, resolveModels } from '../src/modelResolver';
import { buildReport } from '../src/listModels';
import { ONEMIN, json, mockFetch, testConfig } from './helpers';

const silent = createLogger('silent');

describe('resolveModels (scenario 9)', () => {
  const allowlist = ['glm-5-3-flash', 'deepseek-chat', 'qwen-turbo', 'qwen-plus'];

  test('doorsnede van /models met allowlist; ontbrekende modellen gerapporteerd', () => {
    const r = resolveModels([{ id: 'qwen-plus' }, { id: 'gpt-4o' }, { id: 'deepseek-chat' }], allowlist);
    expect(r.models.map((m) => m.id)).toEqual(['deepseek-chat', 'qwen-plus']);
    expect(r.missingFromApi).toEqual(['glm-5-3-flash', 'qwen-turbo']);
    expect(r.defaultModel).toBe('deepseek-chat');
  });

  test('zonder prijsinformatie blijft de allowlist-volgorde behouden', () => {
    const r = resolveModels([{ id: 'qwen-plus' }, { id: 'qwen-turbo' }, { id: 'deepseek-chat' }], allowlist);
    expect(r.pricingUsed).toBe(false);
    expect(r.models.map((m) => m.id)).toEqual(['deepseek-chat', 'qwen-turbo', 'qwen-plus']);
  });

  const fullyPriced = [
    { id: 'deepseek-chat', pricing: { prompt: '0.0000003', completion: '0.000001' } },
    { id: 'qwen-plus', input_cost_per_token: 0.0000001 },
    { id: 'glm-5-3-flash', price: 0.0000004 },
    { id: 'qwen-turbo', pricing: { input: 0.0000002 } },
  ];

  test('prijsvelden aanwezig maar PRICE_SORT uit → allowlist-volgorde (geen claim "goedkoopste")', () => {
    const r = resolveModels(fullyPriced, allowlist);
    expect(r.pricingUsed).toBe(false);
    expect(r.ordering).toBe('allowlist');
    expect(r.models.map((m) => m.id)).toEqual(allowlist);
  });

  test('PRICE_SORT aan en elk model heeft een prijs → oplopend op inputprijs', () => {
    const r = resolveModels(fullyPriced, allowlist, undefined, 0, true);
    expect(r.pricingUsed).toBe(true);
    expect(r.ordering).toBe('price');
    expect(r.models.map((m) => m.id)).toEqual(['qwen-plus', 'qwen-turbo', 'deepseek-chat', 'glm-5-3-flash']);
    expect(r.defaultModel).toBe('qwen-plus');
  });

  test('PRICE_SORT aan maar onvolledige prijzen → allowlist-volgorde met waarschuwing', () => {
    const partial = [{ id: 'deepseek-chat', price: 5 }, { id: 'qwen-plus' }];
    const r = resolveModels(partial, allowlist, undefined, 0, true);
    expect(r.pricingUsed).toBe(false);
    expect(r.models.map((m) => m.id)).toEqual(['deepseek-chat', 'qwen-plus']);
    expect(r.pricingNote).toMatch(/1\/2/);
  });

  test('PRICE_SORT aan zonder enige prijsvelden → allowlist-volgorde met waarschuwing', () => {
    const r = resolveModels([{ id: 'qwen-plus' }, { id: 'deepseek-chat' }], allowlist, undefined, 0, true);
    expect(r.ordering).toBe('allowlist');
    expect(r.models.map((m) => m.id)).toEqual(['deepseek-chat', 'qwen-plus']);
    expect(r.pricingNote).toMatch(/geen prijsvelden/);
  });

  test('een ID dat niet in /models staat wordt nooit gebruikt, ook niet als standaard', () => {
    const r = resolveModels([{ id: 'qwen-plus' }], ['deepseek-chat', 'qwen-plus'], 'deepseek-chat');
    expect(r.models.map((m) => m.id)).toEqual(['qwen-plus']);
    expect(r.defaultModel).toBe('qwen-plus');
    expect(r.missingFromApi).toEqual(['deepseek-chat']);
  });

  test('DEFAULT_MODEL voorkeur wordt gebruikt als het beschikbaar is, anders eerste model', () => {
    expect(resolveModels([{ id: 'deepseek-chat' }, { id: 'qwen-plus' }], allowlist, 'qwen-plus').defaultModel).toBe('qwen-plus');
    expect(resolveModels([{ id: 'deepseek-chat' }], allowlist, 'qwen-plus').defaultModel).toBe('deepseek-chat');
  });

  test('extractInputCost herkent diverse vormen en negeert onzin', () => {
    expect(extractInputCost({ price: 2 })).toBe(2);
    expect(extractInputCost({ pricing: 3 })).toBe(3);
    expect(extractInputCost({ pricing: { input_cost_per_token: '0.5' } })).toBe(0.5);
    expect(extractInputCost({ pricing: { prompt: 'gratis' } })).toBeUndefined();
    expect(extractInputCost({ price: -1 })).toBeUndefined();
    expect(extractInputCost({})).toBeUndefined();
  });
});

describe('ModelResolver (caching en foutafhandeling)', () => {
  const MODELS = `GET ${ONEMIN}/models`;

  test('cachet resultaat binnen TTL en ververst daarna', async () => {
    let now = 1_000_000;
    const f = mockFetch({ [MODELS]: () => json(200, { data: [{ id: 'deepseek-chat' }] }) });
    const r = new ModelResolver(testConfig({ MODEL_CACHE_TTL_SECONDS: '60' }), silent, f, () => now);
    await r.getModels();
    await r.getModels();
    expect(f).toHaveBeenCalledTimes(1);
    expect((f.mock.calls[0]?.[1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer test-onemin-key-not-real' });
    now += 61_000;
    await r.getModels();
    expect(f).toHaveBeenCalledTimes(2);
  });

  test('accepteert ook een kale array en { models: [...] }', async () => {
    for (const payload of [[{ id: 'qwen-plus' }], { models: [{ id: 'qwen-plus' }] }]) {
      const r = new ModelResolver(testConfig(), silent, mockFetch({ [MODELS]: () => json(200, payload) }));
      expect((await r.getModels()).models.map((m) => m.id)).toEqual(['qwen-plus']);
    }
  });

  test('gebruikt verouderde cache als verversen mislukt', async () => {
    let now = 0;
    let fail = false;
    const f = mockFetch({ [MODELS]: () => (fail ? json(500, 'x') : json(200, { data: [{ id: 'deepseek-chat' }] })) });
    const r = new ModelResolver(testConfig({ MODEL_CACHE_TTL_SECONDS: '1' }), silent, f, () => now);
    await r.getModels();
    fail = true;
    now = 5_000;
    expect((await r.getModels()).models[0]?.id).toBe('deepseek-chat');
  });

  test('gooit fout zonder cache bij HTTP-fout of onverwacht formaat', async () => {
    await expect(new ModelResolver(testConfig(), silent, mockFetch({ [MODELS]: () => json(401, 'no') })).getModels()).rejects.toThrow('HTTP 401');
    await expect(new ModelResolver(testConfig(), silent, mockFetch({ [MODELS]: () => json(200, { foo: 1 }) })).getModels()).rejects.toThrow('onverwacht');
  });
});

describe('loadConfig', () => {
  test('ontbrekende ONEMIN_API_KEY → fail fast', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
  });

  test('voorbeeldwaarden uit .env.example worden geweigerd', () => {
    expect(() => loadConfig({ ONEMIN_API_KEY: 'your_1min_ai_api_key_here' })).toThrow(/voorbeeldwaarde/);
    expect(() =>
      loadConfig({
        ONEMIN_API_KEY: 'real-looking-key-123',
        ROUTELLM_ENABLED: 'true',
        ROUTELLM_API_KEY: 'your_abacus_api_key_here',
        ROUTELLM_BASE_URL: 'https://your-org.routellm.abacusai.app/v1',
        ROUTELLM_MODEL: 'your_routellm_model_id_here',
      }),
    ).toThrow(ConfigError);
  });

  const BASE = {
    ONEMIN_API_KEY: 'real-looking-key-123',
    PROXY_AUTH_TOKEN: 'proxy-token-0123456789abcdef0123456789',
    MODEL_ALLOWLIST: 'some-model-id',
  };

  test('standaardwaarden', () => {
    const c = loadConfig(BASE);
    expect(c.maxOutputTokens).toBe(2048);
    expect(c.modelCacheTtlSeconds).toBe(300);
    expect(c.maxRequestBodyBytes).toBe(65536);
    expect(c.port).toBe(3000);
    expect(c.host).toBe('127.0.0.1');
    expect(c.priceSort).toBe(false);
    expect(c.routellm.enabled).toBe(false);
    expect(c.modelAllowlist).toEqual(['some-model-id']);
  });

  test('geen ingebouwde standaard-allowlist: MODEL_ALLOWLIST is verplicht', () => {
    const { MODEL_ALLOWLIST: _omit, ...rest } = BASE;
    expect(() => loadConfig(rest)).toThrow(/MODEL_ALLOWLIST ontbreekt/);
    expect(() => loadConfig({ ...BASE, MODEL_ALLOWLIST: ' , ' })).toThrow(/MODEL_ALLOWLIST ontbreekt/);
  });

  test('ongeldige model-ID-syntaxis wordt geweigerd', () => {
    expect(() => loadConfig({ ...BASE, MODEL_ALLOWLIST: 'ok-model,bad id;rm' })).toThrow(/ongeldige model-ID/);
  });

  test('PROXY_AUTH_TOKEN verplicht, minimaal 32 tekens, geen voorbeeldwaarde, niet gelijk aan providersleutel', () => {
    const { PROXY_AUTH_TOKEN: _omit, ...rest } = BASE;
    expect(() => loadConfig(rest)).toThrow(/PROXY_AUTH_TOKEN ontbreekt/);
    expect(() => loadConfig({ ...BASE, PROXY_AUTH_TOKEN: 'kort' })).toThrow(/minimaal 32/);
    expect(() => loadConfig({ ...BASE, PROXY_AUTH_TOKEN: 'your_proxy_token_here_aaaaaaaaaaaaaaaaaaaa' })).toThrow(/voorbeeldwaarde/);
    const same = 'identical-key-0123456789abcdef0123456789';
    expect(() => loadConfig({ ...BASE, ONEMIN_API_KEY: same, PROXY_AUTH_TOKEN: same })).toThrow(/niet gelijk/);
  });

  test('FALLBACK_ENABLED is een alias voor ROUTELLM_ENABLED; http-URL geweigerd', () => {
    expect(() => loadConfig({ ...BASE, FALLBACK_ENABLED: 'true' })).toThrow(/ROUTELLM_API_KEY/);
    expect(() =>
      loadConfig({ ...BASE, ROUTELLM_ENABLED: 'true', ROUTELLM_API_KEY: 'abc-123456', ROUTELLM_BASE_URL: 'http://x.example/v1', ROUTELLM_MODEL: 'm' }),
    ).toThrow(/https/);
  });
});

describe('buildReport (npm run models)', () => {
  test('toont echte ID\'s, prijsvelden en allowlist-vergelijking', () => {
    const r = buildReport([{ id: 'b-model' }, { id: 'a-model', pricing: { input: 1 } }, { foo: 1 }], ['a-model', 'guessed-id']);
    expect(r.total).toBe(2);
    expect(r.models.map((m) => m.id)).toEqual(['a-model', 'b-model']);
    expect(r.models[0]?.price_fields).toEqual(['pricing']);
    expect(r.any_pricing).toBe(true);
    expect(r.allowlist_check).toEqual({ usable: ['a-model'], not_found: ['guessed-id'] });
  });
});

describe('logger', () => {
  test('redigeert gevoelige sleutels en bekende geheimen', () => {
    const lines: string[] = [];
    const log = createLogger('info', ['super-secret-key-123'], (l) => lines.push(l));
    log.info('test super-secret-key-123', { headers: { Authorization: 'Bearer abc' }, api_key: 'x', note: 'bevat super-secret-key-123', usage: { total_tokens: 7 } });
    const out = lines.join('');
    expect(out).not.toContain('super-secret-key-123');
    expect(out).not.toContain('Bearer abc');
    expect(out).toContain('"total_tokens":7');
  });

  test('respecteert logniveau', () => {
    const lines: string[] = [];
    const log = createLogger('warn', [], (l) => lines.push(l));
    log.info('nee');
    log.warn('ja');
    expect(lines).toHaveLength(1);
  });
});
