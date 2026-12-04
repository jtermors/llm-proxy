// Model resolver (intersection, selection policy, caching) + config + diagnostics + logger.
import { ConfigError, loadConfig } from '../src/config';
import { createLogger } from '../src/logger';
import { extractInputCost, extractOutputCost, resolveModels } from '../src/modelResolver';
import { buildReport } from '../src/listModels';
import { ONEMIN, json, mockFetch, resolverFor, testConfig } from './helpers';

const silent = createLogger('silent');

describe('resolveModels: allowlist-doorsnede en selectiebeleid', () => {
  const allowlist = ['glm-5.3-flash', 'deepseek-flash', 'qwen3.7-flash', 'qwen3.8-flash'];
  const ids = (r: ReturnType<typeof resolveModels>) => r.models.map((m) => m.id);

  test('doorsnede van /models met allowlist; ontbrekende modellen gerapporteerd', () => {
    const r = resolveModels([{ id: 'qwen3.8-flash' }, { id: 'gpt-4o' }, { id: 'deepseek-flash' }], { allowlist });
    expect(ids(r)).toEqual(['deepseek-flash', 'qwen3.8-flash']);
    expect(r.missingFromApi).toEqual(['glm-5.3-flash', 'qwen3.7-flash']);
    expect(r.defaultModel).toBe('deepseek-flash');
  });

  test('nieuw upstream-model buiten de allowlist wordt nooit geselecteerd (ook niet met prijs)', () => {
    const vp = { unit: 'credits/1M tokens', source: 'test', checkedAt: '2026-12-01', prices: { 'qwen3.8-flash': { input: 1, output: 1 } } };
    const r = resolveModels([{ id: 'brand-new-cheap-model' }, { id: 'qwen3.8-flash' }], { allowlist, priceSort: true, verifiedPrices: vp });
    expect(ids(r)).toEqual(['qwen3.8-flash']);
  });

  test('geen geverifieerde prijzen → handmatige volgorde (allowlist), reden admin_preference', () => {
    const r = resolveModels([{ id: 'qwen3.8-flash' }, { id: 'qwen3.7-flash' }, { id: 'deepseek-flash' }], { allowlist, priceSort: true });
    expect(r.pricingUsed).toBe(false);
    expect(r.ordering).toBe('preference');
    expect(ids(r)).toEqual(['deepseek-flash', 'qwen3.7-flash', 'qwen3.8-flash']);
    expect(r.models.every((m) => m.rankReason === 'admin_preference')).toBe(true);
    expect(r.defaultReason).toBe('admin_preference');
    expect(r.pricingNote).toMatch(/geen geverifieerde/);
  });

  test('prijsvelden in /models worden genegeerd voor rangschikking', () => {
    const r = resolveModels(
      [{ id: 'qwen3.8-flash', pricing: { input: 0, output: 0 } }, { id: 'deepseek-flash', pricing: { input: 9, output: 9 } }] as unknown as Array<{ id: string }>,
      { allowlist, priceSort: true },
    );
    expect(r.pricingUsed).toBe(false);
    expect(ids(r)).toEqual(['deepseek-flash', 'qwen3.8-flash']);
  });

  test('MODEL_PREFERENCE_ORDER gaat voor; rest volgt in allowlist-volgorde', () => {
    const all = allowlist.map((id) => ({ id }));
    const r = resolveModels(all, { allowlist, preferenceOrder: ['qwen3.8-flash', 'deepseek-flash'] });
    expect(ids(r)).toEqual(['qwen3.8-flash', 'deepseek-flash', 'glm-5.3-flash', 'qwen3.7-flash']);
    expect(r.defaultModel).toBe('qwen3.8-flash');
  });

  const all = allowlist.map((id) => ({ id }));
  const verified = {
    unit: 'credits per 1M tokens',
    source: 'https://example.invalid/prijzen',
    checkedAt: '2026-12-01',
    prices: {
      'deepseek-flash': { input: 0.3, output: 1 },
      'qwen3.8-flash': { input: 0.1, output: 4 },
      'glm-5.3-flash': { input: 0.4, output: 0.5 },
      'qwen3.7-flash': { input: 0.2, output: 2 },
    },
  };

  test('geverifieerde prijzen maar PRICE_SORT uit → handmatige volgorde', () => {
    const r = resolveModels(all, { allowlist, verifiedPrices: verified });
    expect(r.pricingUsed).toBe(false);
    expect(ids(r)).toEqual(allowlist);
  });

  test('PRICE_SORT + geldige geverifieerde prijs voor elk model → oplopend op input + begrensde output', () => {
    // est = in*1000 + out*1024: glm 400+512=912; deepseek 300+1024=1324; qwen3.7 200+2048=2248; qwen3.8 100+4096=4196
    const r = resolveModels(all, { allowlist, priceSort: true, verifiedPrices: verified, maxOutputTokens: 1024, priceEstimateInputTokens: 1000 });
    expect(r.pricingUsed).toBe(true);
    expect(r.ordering).toBe('price');
    expect(ids(r)).toEqual(['glm-5.3-flash', 'deepseek-flash', 'qwen3.7-flash', 'qwen3.8-flash']);
    expect(r.models.every((m) => m.rankReason === 'verified_price')).toBe(true);
    expect(r.models[0]?.estimatedCost).toBeCloseTo(912, 6);
  });

  test('per-model outputlimiet telt mee in de rangschikking en wordt begrensd door de globale limiet', () => {
    const r = resolveModels(all, {
      allowlist, priceSort: true, verifiedPrices: verified, maxOutputTokens: 1024, priceEstimateInputTokens: 1000,
      modelMaxOutputTokens: { 'qwen3.8-flash': 16, 'glm-5.3-flash': 99999 },
    });
    expect(ids(r)[0]).toBe('qwen3.8-flash'); // 100 + 64
    expect(r.models.find((m) => m.id === 'glm-5.3-flash')?.maxOutputTokens).toBe(1024);
  });

  test('ontbrekende of ongeldige prijs → prijssortering helemaal uit, met waarschuwing', () => {
    const partial = { ...verified, prices: { 'deepseek-flash': { input: 1, output: 1 }, 'qwen3.8-flash': { input: Number.NaN, output: 1 } } };
    const r = resolveModels([{ id: 'deepseek-flash' }, { id: 'qwen3.8-flash' }], { allowlist, priceSort: true, verifiedPrices: partial });
    expect(r.pricingUsed).toBe(false);
    expect(r.pricingNote).toMatch(/1\/2/);
    expect(r.models.every((m) => m.rankReason === 'admin_preference')).toBe(true);
  });

  test('INCLUDED_MODELS (handmatig) eerst, daarna prijs of voorkeur', () => {
    const r = resolveModels(all, { allowlist, includedModels: ['qwen3.8-flash'], priceSort: true, verifiedPrices: verified, maxOutputTokens: 1024 });
    expect(ids(r)).toEqual(['qwen3.8-flash', 'glm-5.3-flash', 'deepseek-flash', 'qwen3.7-flash']);
    expect(r.models[0]?.rankReason).toBe('included_manual');
    expect(r.models[1]?.rankReason).toBe('verified_price');
    expect(r.ordering).toBe('included>price');
    expect(r.defaultReason).toBe('included_manual');

    const noPrices = resolveModels(all, { allowlist, includedModels: ['qwen3.7-flash'] });
    expect(ids(noPrices)[0]).toBe('qwen3.7-flash');
    expect(noPrices.ordering).toBe('included>preference');
  });

  test('INCLUDED_MODELS dat niet in /models staat wordt niet gebruikt', () => {
    const r = resolveModels([{ id: 'deepseek-flash' }], { allowlist, includedModels: ['qwen3.8-flash'] });
    expect(ids(r)).toEqual(['deepseek-flash']);
    expect(r.defaultReason).toBe('admin_preference');
  });

  test('een ID dat niet in /models staat wordt nooit gebruikt, ook niet als standaard', () => {
    const r = resolveModels([{ id: 'qwen3.8-flash' }], { allowlist: ['deepseek-flash', 'qwen3.8-flash'], preferredDefault: 'deepseek-flash' });
    expect(ids(r)).toEqual(['qwen3.8-flash']);
    expect(r.defaultModel).toBe('qwen3.8-flash');
    expect(r.missingFromApi).toEqual(['deepseek-flash']);
  });

  test('DEFAULT_MODEL wordt gebruikt als het beschikbaar is (reden default_model_config)', () => {
    const r = resolveModels([{ id: 'deepseek-flash' }, { id: 'qwen3.8-flash' }], { allowlist, preferredDefault: 'qwen3.8-flash' });
    expect(r.defaultModel).toBe('qwen3.8-flash');
    expect(r.defaultReason).toBe('default_model_config');
    expect(resolveModels([{ id: 'deepseek-flash' }], { allowlist, preferredDefault: 'qwen3.8-flash' }).defaultModel).toBe('deepseek-flash');
  });

  test('extractInputCost / extractOutputCost herkennen diverse vormen en negeren onzin', () => {
    expect(extractInputCost({ price: 2 })).toBe(2);
    expect(extractInputCost({ pricing: 3 })).toBe(3);
    expect(extractInputCost({ pricing: { input_cost_per_token: '0.5' } })).toBe(0.5);
    expect(extractInputCost({ pricing: { prompt: 'gratis' } })).toBeUndefined();
    expect(extractInputCost({ price: -1 })).toBeUndefined();
    expect(extractInputCost({})).toBeUndefined();
    expect(extractOutputCost({ pricing: { completion: '0.2' } })).toBe(0.2);
    expect(extractOutputCost({ output_price: 1 })).toBe(1);
    expect(extractOutputCost({ price: 2, pricing: 3 })).toBeUndefined();
  });

  test('echte 1min.ai-vorm (alleen id/object/created/owned_by) → geen prijzen', () => {
    const live = { id: 'qwen3.8-flash', object: 'model', created: 1791871969, owned_by: 'alibaba' };
    expect(extractInputCost(live)).toBeUndefined();
    expect(extractOutputCost(live)).toBeUndefined();
  });
});

describe('ModelResolver (caching en foutafhandeling)', () => {
  const MODELS = `GET ${ONEMIN}/models`;

  test('cachet resultaat binnen TTL en ververst daarna', async () => {
    let now = 1_000_000;
    const f = mockFetch({ [MODELS]: () => json(200, { data: [{ id: 'deepseek-flash' }] }) });
    const r = resolverFor(testConfig({ MODEL_CACHE_TTL_SECONDS: '60' }), f, () => now);
    await r.getModels();
    await r.getModels();
    expect(f).toHaveBeenCalledTimes(1);
    expect((f.mock.calls[0]?.[1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer test-onemin-key-not-real' });
    now += 61_000;
    await r.getModels();
    expect(f).toHaveBeenCalledTimes(2);
  });

  test('accepteert ook een kale array en { models: [...] }', async () => {
    for (const payload of [[{ id: 'qwen3.8-flash' }], { models: [{ id: 'qwen3.8-flash' }] }]) {
      const r = resolverFor(testConfig(), mockFetch({ [MODELS]: () => json(200, payload) }));
      expect((await r.getModels()).models.map((m) => m.id)).toEqual(['qwen3.8-flash']);
    }
  });

  test('gebruikt verouderde cache als verversen mislukt', async () => {
    let now = 0;
    let fail = false;
    const f = mockFetch({ [MODELS]: () => (fail ? json(500, 'x') : json(200, { data: [{ id: 'deepseek-flash' }] })) });
    const r = resolverFor(testConfig({ MODEL_CACHE_TTL_SECONDS: '1' }), f, () => now);
    await r.getModels();
    fail = true;
    now = 5_000;
    expect((await r.getModels()).models[0]?.id).toBe('deepseek-flash');
  });

  test('gooit fout zonder cache bij HTTP-fout of onverwacht formaat', async () => {
    await expect(resolverFor(testConfig(), mockFetch({ [MODELS]: () => json(401, 'no') })).getModels()).rejects.toThrow('HTTP 401');
    await expect(resolverFor(testConfig(), mockFetch({ [MODELS]: () => json(200, { foo: 1 }) })).getModels()).rejects.toThrow('onverwacht');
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
    expect(c.maxOutputTokens).toBe(1024);
    expect(c.fallbackTriggers).toEqual(['insufficient_quota']);
    expect(c.modelPreferenceOrder).toEqual([]);
    expect(c.includedModels).toEqual([]);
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
    expect(() => loadConfig(rest)).toThrow(/PROXY_AUTH_TOKEN of PROXY_AUTH_TOKEN_SHA256 ontbreekt/);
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

describe('loadConfig: selectie- en fallbackinstellingen', () => {
  const BASE = {
    ONEMIN_API_KEY: 'real-looking-key-123',
    PROXY_AUTH_TOKEN: 'proxy-token-0123456789abcdef0123456789',
    MODEL_ALLOWLIST: 'glm-5.3-flash,deepseek-flash',
  };

  test('MODEL_PREFERENCE_ORDER en INCLUDED_MODELS moeten binnen de allowlist vallen', () => {
    expect(loadConfig({ ...BASE, MODEL_PREFERENCE_ORDER: 'deepseek-flash' }).modelPreferenceOrder).toEqual(['deepseek-flash']);
    expect(() => loadConfig({ ...BASE, MODEL_PREFERENCE_ORDER: 'gpt-4o' })).toThrow(/MODEL_PREFERENCE_ORDER.*gpt-4o/);
    expect(() => loadConfig({ ...BASE, INCLUDED_MODELS: 'qwen3.8-flash' })).toThrow(/INCLUDED_MODELS.*qwen3.8-flash/);
  });

  test('FALLBACK_TRIGGERS: alleen bekende waarden', () => {
    expect(loadConfig({ ...BASE, FALLBACK_TRIGGERS: 'insufficient_quota,gateway_5xx' }).fallbackTriggers).toEqual(['insufficient_quota', 'gateway_5xx']);
    expect(() => loadConfig({ ...BASE, FALLBACK_TRIGGERS: 'timeout' })).toThrow(/FALLBACK_TRIGGERS/);
  });

  test('MAX_OUTPUT_TOKENS boven het 1min.ai-plafond (32768) of absurd laag wordt geweigerd', () => {
    expect(loadConfig({ ...BASE, MAX_OUTPUT_TOKENS: '32768' }).maxOutputTokens).toBe(32768);
    expect(() => loadConfig({ ...BASE, MAX_OUTPUT_TOKENS: '32769' })).toThrow(/MAX_OUTPUT_TOKENS/);
    expect(() => loadConfig({ ...BASE, MAX_OUTPUT_TOKENS: '5' })).toThrow(/MAX_OUTPUT_TOKENS/);
  });

  test('alle voorbeeldwaarden uit .env.example samen worden geweigerd (incl. PROXY_AUTH_TOKEN en RouteLLM)', () => {
    const example = {
      ONEMIN_API_KEY: 'your_1min_ai_api_key_here',
      PROXY_AUTH_TOKEN: 'your_proxy_auth_token_here',
      ROUTELLM_ENABLED: 'true',
      ROUTELLM_API_KEY: 'your_abacus_api_key_here',
      ROUTELLM_BASE_URL: 'https://your-org.routellm.abacusai.app/v1',
      ROUTELLM_MODEL: 'your_routellm_model_id_here',
      MODEL_ALLOWLIST: 'your_model_id',
    };
    try {
      loadConfig(example);
      throw new Error('had moeten falen');
    } catch (e) {
      const problems = (e as ConfigError).problems.join('\n');
      for (const name of ['ONEMIN_API_KEY', 'PROXY_AUTH_TOKEN', 'ROUTELLM_API_KEY', 'ROUTELLM_BASE_URL', 'ROUTELLM_MODEL', 'MODEL_ALLOWLIST']) {
        expect(problems).toContain(name);
      }
    }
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
    expect(r.fields_seen).toEqual(['foo', 'id', 'pricing']);
  });

  test('echte 1min.ai-vorm: veldnamen zonder waarden, geen prijzen, geen geheimen', () => {
    const r = buildReport([{ id: 'qwen3.8-flash', object: 'model', created: 1, owned_by: 'alibaba' }], []);
    expect(r.any_pricing).toBe(false);
    expect(r.fields_seen).toEqual(['created', 'id', 'object', 'owned_by']);
    expect(r.models[0]).toMatchObject({ id: 'qwen3.8-flash', owned_by: 'alibaba', price_fields: [] });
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
