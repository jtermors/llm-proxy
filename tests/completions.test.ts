import request from 'supertest';
import { ProviderError, isFallbackEligible } from '../src/fallback';
import {
  FALLBACK_ENV, ONEMIN, ROUTELLM, TEST_PROXY_TOKEN, buildApp, type Route, callsTo, completion, json, mockFetch, modelsResponse,
} from './helpers';

const MODELS = `GET ${ONEMIN}/models`;
const ONEMIN_CHAT = `POST ${ONEMIN}/chat/completions`;
const ROUTELLM_CHAT = `POST ${ROUTELLM}/chat/completions`;
const msgs = [{ role: 'user', content: 'Wat is de hoofdstad van Nederland?' }];

function bodyOf(call: unknown[] | undefined): Record<string, unknown> {
  return JSON.parse(String((call?.[1] as RequestInit).body));
}

function expectNoLeak(res: request.Response): void {
  const text = JSON.stringify(res.body);
  expect(text).not.toMatch(/at .+\.(ts|js):\d+/); // no stack traces
  expect(text).not.toContain('test-onemin-key-not-real');
  expect(text).not.toContain('test-routellm-key-not-real');
}

const ALL_TRIGGERS = { FALLBACK_TRIGGERS: 'insufficient_quota,http_402,quota_text_429,gateway_5xx' };
const QUOTA_429 = { error: { message: 'Insufficient quota', type: 'insufficient_quota', param: null, code: 'insufficient_quota' } };

describe('POST /v1/chat/completions', () => {
  test('1. Primair succes: 200 van 1min.ai, max_tokens begrensd, finish_reason/selectie in headers', async () => {
    const f = mockFetch({ [MODELS]: () => json(200, modelsResponse), [ONEMIN_CHAT]: () => json(200, completion('deepseek-flash')) });
    const { app } = buildApp(f, FALLBACK_ENV);

    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-flash', messages: msgs, max_tokens: 99999 });

    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe('Hallo!');
    expect(res.headers['x-router-provider']).toBe('onemin');
    expect(res.headers['x-router-model']).toBe('deepseek-flash');
    expect(res.headers['x-router-selection']).toBe('client_requested');
    expect(res.headers['x-router-finish-reason']).toBe('stop');
    const call = callsTo(f, `${ONEMIN}/chat`)[0];
    const sent = bodyOf(call);
    expect(sent.model).toBe('deepseek-flash');
    expect(sent.max_tokens).toBe(1024); // clamped to MAX_OUTPUT_TOKENS (default 1024)
    expect(sent.max_completion_tokens).toBeUndefined(); // never both (1min.ai rejects that)
    expect(sent.stream).toBe(false);
    expect((call?.[1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer test-onemin-key-not-real' });
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
  });

  test('1a. Zonder max_tokens wordt MAX_OUTPUT_TOKENS gestuurd; kleinere waarde blijft behouden', async () => {
    const f = mockFetch({ [MODELS]: () => json(200, modelsResponse), [ONEMIN_CHAT]: () => json(200, completion('deepseek-flash')) });
    const { app } = buildApp(f, { MAX_OUTPUT_TOKENS: '600' });
    await request(app).post('/v1/chat/completions').send({ model: 'deepseek-flash', messages: msgs });
    await request(app).post('/v1/chat/completions').send({ model: 'deepseek-flash', messages: msgs, max_completion_tokens: 300 });
    const calls = callsTo(f, `${ONEMIN}/chat`);
    expect(bodyOf(calls[0]).max_tokens).toBe(600);
    expect(bodyOf(calls[1]).max_tokens).toBe(300);
  });

  test('1b. Zonder model: eerste beschikbare model in de handmatige volgorde, reden in header', async () => {
    const f = mockFetch({ [MODELS]: () => json(200, modelsResponse), [ONEMIN_CHAT]: () => json(200, completion('deepseek-flash')) });
    const { app } = buildApp(f);
    const res = await request(app).post('/v1/chat/completions').send({ messages: msgs });
    expect(res.status).toBe(200);
    expect(bodyOf(callsTo(f, `${ONEMIN}/chat`)[0]).model).toBe('deepseek-flash'); // glm-5.3-flash not in /models
    expect(res.headers['x-router-selection']).toBe('admin_preference');
  });

  test('1c. MODEL_PREFERENCE_ORDER bepaalt het standaardmodel', async () => {
    const f = mockFetch({ [MODELS]: () => json(200, modelsResponse), [ONEMIN_CHAT]: () => json(200, completion('qwen3.8-flash')) });
    const { app } = buildApp(f, { MODEL_PREFERENCE_ORDER: 'qwen3.8-flash,deepseek-flash' });
    await request(app).post('/v1/chat/completions').send({ messages: msgs });
    expect(bodyOf(callsTo(f, `${ONEMIN}/chat`)[0]).model).toBe('qwen3.8-flash');
  });

  test('1d. finish_reason=length wordt doorgegeven en gelogd als waarschuwing', async () => {
    const truncated = {
      ...completion('glm-5.3-flash', ''),
      choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 9, completion_tokens: 20, total_tokens: 29, completion_tokens_details: { reasoning_tokens: 20 } },
    };
    const f = mockFetch({
      [MODELS]: () => json(200, { data: [{ id: 'glm-5.3-flash' }] }),
      [ONEMIN_CHAT]: () => json(200, truncated),
    });
    const lines: string[] = [];
    const { app } = buildApp(f, {}, { logSink: (l) => lines.push(l) });
    const res = await request(app).post('/v1/chat/completions').send({ model: 'glm-5.3-flash', messages: msgs, max_tokens: 20 });
    expect(res.status).toBe(200);
    expect(res.headers['x-router-finish-reason']).toBe('length');
    const done = lines.map((l) => JSON.parse(l)).find((r) => r.msg === 'Aanvraag voltooid');
    expect(done).toMatchObject({ finish_reason: 'length', max_tokens: 20, usage: { completion_tokens: 20, reasoning_tokens: 20 } });
    expect(done.warnings).toEqual(['truncated', 'empty_content']);
    expect(res.headers['x-router-warning']).toBe('truncated, empty_content');
  });

  test('2. Model niet toegestaan (wel bij provider): 400, geen upstream chat-aanroep', async () => {
    const f = mockFetch({ [MODELS]: () => json(200, modelsResponse) });
    const { app } = buildApp(f, FALLBACK_ENV);

    // gpt-4o exists at the provider but is not in the allowlist.
    const res = await request(app).post('/v1/chat/completions').send({ model: 'gpt-4o', messages: msgs });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('model_not_allowed');
    expect(res.body.error.message).toContain('niet toegestaan');
    expect(callsTo(f, `${ONEMIN}/chat`)).toHaveLength(0);
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
  });

  test('2b. Model in allowlist maar ontbreekt upstream: 400, geen chat-aanroep, geen fallback', async () => {
    const f = mockFetch({ [MODELS]: () => json(200, modelsResponse) });
    const { app } = buildApp(f, FALLBACK_ENV);
    const res = await request(app).post('/v1/chat/completions').send({ model: 'glm-5.3-flash', messages: msgs });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('model_not_allowed');
    expect(callsTo(f, `${ONEMIN}/chat`)).toHaveLength(0);
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
  });

  test('2c. Upstream 404 model_not_found (verdwenen na cache): geen fallback', async () => {
    const f = mockFetch({
      [MODELS]: () => json(200, modelsResponse),
      [ONEMIN_CHAT]: () =>
        json(404, { error: { message: 'Model not found or unavailable for this endpoint.', type: 'invalid_request_error', param: 'model', code: 'model_not_found' } }),
    });
    const { app } = buildApp(f, { ...FALLBACK_ENV, ...ALL_TRIGGERS });
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-flash', messages: msgs });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('upstream_rejected_request');
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
  });

  test('3. Gedocumenteerde 429 insufficient_quota → fallback (standaardtrigger) → succes', async () => {
    const f = mockFetch({
      [MODELS]: () => json(200, modelsResponse),
      [ONEMIN_CHAT]: () => json(429, QUOTA_429),
      [ROUTELLM_CHAT]: () => json(200, completion('route-llm', 'Amsterdam')),
    });
    const { app } = buildApp(f, FALLBACK_ENV);

    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-flash', messages: msgs });

    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe('Amsterdam');
    expect(res.headers['x-router-provider']).toBe('routellm');
    expect(res.headers['x-router-fallback']).toBe('true');
    expect(res.headers['x-router-fallback-reason']).toBe('insufficient_quota');
    const rcall = callsTo(f, ROUTELLM)[0];
    expect(bodyOf(rcall).model).toBe('route-llm');
    expect(bodyOf(rcall).max_tokens).toBe(1024); // same output cap on the fallback
    expect((rcall?.[1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer test-routellm-key-not-real' });
    expect(callsTo(f, `${ONEMIN}/chat`)).toHaveLength(1); // no retry
  });

  // Undocumented conditions: no fallback by default, only when the admin explicitly enables the trigger.
  test.each([
    ['402', 402, { error: { message: 'Payment required' } }, 402, 'insufficient_credits'],
    ['429 met tegoedtekst zonder code', 429, { error: { message: 'Insufficient credits for this request' } }, 402, 'insufficient_credits'],
    ['502', 502, 'bad gateway', 503, 'provider_unavailable'],
    ['503', 503, 'Service Unavailable', 503, 'provider_unavailable'],
    ['504', 504, 'gateway timeout', 503, 'provider_unavailable'],
  ])('4. %s met standaardtriggers → GEEN fallback', async (_l, status, body, clientStatus, code) => {
    const f = mockFetch({ [MODELS]: () => json(200, modelsResponse), [ONEMIN_CHAT]: () => json(status, body) });
    const { app } = buildApp(f, FALLBACK_ENV);
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-flash', messages: msgs });
    expect(res.status).toBe(clientStatus);
    expect(res.body.error.code).toBe(code);
    expect(callsTo(f, `${ONEMIN}/chat`)).toHaveLength(1);
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
  });

  test.each([
    ['402', 402, { error: { message: 'Payment required' } }, 'http_402'],
    ['429 met tegoedtekst zonder code', 429, { error: { message: 'Insufficient credits for this request' } }, 'quota_text_429'],
    ['502', 502, 'bad gateway', 'gateway_5xx'],
    ['503', 503, 'Service Unavailable', 'gateway_5xx'],
    ['504', 504, 'gateway timeout', 'gateway_5xx'],
  ])('4b. %s met expliciet ingeschakelde trigger → fallback', async (_l, status, body, trigger) => {
    const f = mockFetch({
      [MODELS]: () => json(200, modelsResponse),
      [ONEMIN_CHAT]: () => json(status, body),
      [ROUTELLM_CHAT]: () => json(200, completion('route-llm')),
    });
    const { app } = buildApp(f, { ...FALLBACK_ENV, ...ALL_TRIGGERS });
    const res = await request(app).post('/v1/chat/completions').send({ model: 'qwen3.8-flash', messages: msgs });
    expect(res.status).toBe(200);
    expect(res.headers['x-router-provider']).toBe('routellm');
    expect(res.headers['x-router-fallback-reason']).toBe(trigger);
    expect(callsTo(f, `${ONEMIN}/chat`)).toHaveLength(1);
    expect(callsTo(f, ROUTELLM)).toHaveLength(1);
  });

  // Never a second paid generation, even with every trigger enabled.
  test.each([
    ['400 ongeldige aanvraag', 400, { error: { message: 'internal detail XYZ' } }, 400, 'upstream_rejected_request'],
    ['400 temperature niet ondersteund', 400, { error: { message: 'Unsupported parameter: temperature', code: 'unsupported_parameter' } }, 400, 'upstream_rejected_request'],
    ['401 auth', 401, { error: { message: 'bad key' } }, 502, 'upstream_auth_error'],
    ['403 verboden (ook met credit-tekst)', 403, { error: { message: 'credit plan does not allow model' } }, 502, 'upstream_auth_error'],
    ['422', 422, { error: { message: 'unprocessable' } }, 422, 'upstream_rejected_request'],
    ['500', 500, { error: { message: 'internal' } }, 502, 'upstream_error'],
    ['429 gewone rate limit', 429, { error: { message: 'Too many requests, slow down' } }, 429, 'rate_limited'],
  ])('5. %s → geen fallback (alle triggers aan), geen upstream-details naar client', async (_l, status, body, clientStatus, code) => {
    const f = mockFetch({ [MODELS]: () => json(200, modelsResponse), [ONEMIN_CHAT]: () => json(status, body) });
    const { app } = buildApp(f, { ...FALLBACK_ENV, ...ALL_TRIGGERS });
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-flash', messages: msgs });
    expect(res.status).toBe(clientStatus);
    expect(res.body.error.code).toBe(code);
    expect(JSON.stringify(res.body)).not.toContain('XYZ');
    expect(callsTo(f, `${ONEMIN}/chat`)).toHaveLength(1);
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
    expectNoLeak(res);
  });

  test('6. Fallback uitgeschakeld: insufficient_quota → 402, RouteLLM niet aangeroepen', async () => {
    const f = mockFetch({ [MODELS]: () => json(200, modelsResponse), [ONEMIN_CHAT]: () => json(429, QUOTA_429) });
    const { app } = buildApp(f); // ROUTELLM_ENABLED defaults to false
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-flash', messages: msgs });
    expect(res.status).toBe(402);
    expect(res.body.error.code).toBe('insufficient_credits');
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
  });

  test('6b. ROUTELLM_ENABLED=false met volledige RouteLLM-config: nog steeds geen fallback', async () => {
    const f = mockFetch({ [MODELS]: () => json(200, modelsResponse), [ONEMIN_CHAT]: () => json(429, QUOTA_429) });
    const { app } = buildApp(f, { ...FALLBACK_ENV, ...ALL_TRIGGERS, ROUTELLM_ENABLED: 'false' });
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-flash', messages: msgs });
    expect(res.status).toBe(402);
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
  });

  test('7. Time-out: geen fallback, 504, geen retry', async () => {
    const f = mockFetch({
      [MODELS]: () => json(200, modelsResponse),
      // Never resolves on its own; rejects with AbortError when our timeout fires.
      [ONEMIN_CHAT]: (_u, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        }),
    });
    const { app } = buildApp(f, { ...FALLBACK_ENV, ...ALL_TRIGGERS, REQUEST_TIMEOUT_MS: '50' });
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-flash', messages: msgs });
    expect(res.status).toBe(504);
    expect(res.body.error.code).toBe('upstream_timeout');
    expect(callsTo(f, `${ONEMIN}/chat`)).toHaveLength(1);
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
  });

  const brokenBody = (): Response => {
    // Headers arrive (200) but reading the body fails mid-way.
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"choices":[{"mess'));
        controller.error(new Error('socket hang up'));
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  test.each([
    ['netwerkfout (fetch gooit)', () => Promise.reject(new TypeError('fetch failed')), 502, 'upstream_network_error'],
    ['ongeldige JSON met 200', () => json(200, '{"choices": [ niet-json'), 502, 'invalid_upstream_response'],
    ['200 zonder choices', () => json(200, { id: 'x', object: 'chat.completion' }), 502, 'invalid_upstream_response'],
    ['afgebroken antwoord (body breekt af)', brokenBody, 502, 'invalid_upstream_response'],
  ])('7b. %s → geen fallback (alle triggers aan), geen retry', async (_l, handler, clientStatus, code) => {
    const f = mockFetch({ [MODELS]: () => json(200, modelsResponse), [ONEMIN_CHAT]: handler as Route });
    const { app } = buildApp(f, { ...FALLBACK_ENV, ...ALL_TRIGGERS });
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-flash', messages: msgs });
    expect(res.status).toBe(clientStatus);
    expect(res.body.error.code).toBe(code);
    expect(callsTo(f, `${ONEMIN}/chat`)).toHaveLength(1);
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
    expectNoLeak(res);
  });

  test.each([[true], ['true']])('8. stream:%j → geweigerd (true → 501, niet-boolean → 400), geen upstream-aanroep', async (stream) => {
    const f = mockFetch({ [MODELS]: () => json(200, modelsResponse) });
    const { app } = buildApp(f);
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-flash', messages: msgs, stream });
    if (stream === true) {
      expect(res.status).toBe(501);
      expect(res.body.error.code).toBe('streaming_not_implemented');
    } else {
      expect(res.status).toBe(400);
    }
    expect(f).not.toHaveBeenCalled();
  });

  test('9. Meer dan 200 berichten → 400 zonder upstream-aanroep', async () => {
    const f = mockFetch({ [MODELS]: () => json(200, modelsResponse) });
    const { app } = buildApp(f);
    const many = Array.from({ length: 201 }, () => ({ role: 'user', content: 'x' }));
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-flash', messages: many });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain('200');
    expect(f).not.toHaveBeenCalled();
  });

  test('Fallback faalt ook: gestructureerde fout, geen verdere retries', async () => {
    const f = mockFetch({
      [MODELS]: () => json(200, modelsResponse),
      [ONEMIN_CHAT]: () => json(429, QUOTA_429),
      [ROUTELLM_CHAT]: () => json(503, 'down'),
    });
    const { app } = buildApp(f, FALLBACK_ENV);
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-flash', messages: msgs });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('fallback_provider_unavailable');
    expect(callsTo(f, `${ONEMIN}/chat`)).toHaveLength(1);
    expect(callsTo(f, ROUTELLM)).toHaveLength(1);
    expectNoLeak(res);
  });
});

describe('Logging: geen sleutels of promptinhoud', () => {
  const SECRET_PROMPT = 'Mijn BSN is 123456782 en mijn wachtwoord is Geheim!42';
  const SECRET_ANSWER = 'ANTWOORD-MET-PERSOONSGEGEVENS-987';
  const SECRETS = ['test-onemin-key-not-real', 'test-routellm-key-not-real', TEST_PROXY_TOKEN, '123456782', 'Geheim!42', SECRET_ANSWER];

  test.each([
    ['succes', () => json(200, completion('deepseek-flash', SECRET_ANSWER)), 200],
    ['fout met upstream-body die de prompt herhaalt', () => json(400, { error: { message: `bad request: ${SECRET_PROMPT}` } }), 400],
    ['fallback na insufficient_quota', () => json(429, QUOTA_429), 200],
    ['netwerkfout', () => Promise.reject(new TypeError(`fetch failed ${SECRET_PROMPT}`)), 502],
  ])('%s: logregels en respons bevatten geen geheimen; wel provider/model/reden', async (_l, handler, status) => {
    const f = mockFetch({
      [MODELS]: () => json(200, modelsResponse),
      [ONEMIN_CHAT]: handler as Route,
      [ROUTELLM_CHAT]: () => json(200, completion('route-llm', SECRET_ANSWER)),
    });
    const lines: string[] = [];
    const { app } = buildApp(f, FALLBACK_ENV, { logSink: (l) => lines.push(l) });
    const res = await request(app)
      .post('/v1/chat/completions')
      .send({ model: 'deepseek-flash', messages: [{ role: 'system', content: SECRET_PROMPT }, { role: 'user', content: SECRET_PROMPT }] });
    expect(res.status).toBe(status);

    expect(lines.length).toBeGreaterThan(0);
    const allLogs = lines.join('\n');
    for (const s of SECRETS) expect(allLogs).not.toContain(s);
    if (status !== 200) for (const s of SECRETS) expect(JSON.stringify(res.body)).not.toContain(s);

    const records = lines.map((l) => JSON.parse(l));
    const final = records.find((r) => /^Aanvraag (voltooid|mislukt)/.test(r.msg));
    expect(final).toBeDefined();
    expect(final.provider).toBeDefined();
    expect(final.request_id).toBeDefined();
    if (final.msg === 'Aanvraag voltooid') {
      expect(final).toMatchObject({ model: 'deepseek-flash', selection_reason: 'client_requested', finish_reason: 'stop' });
      expect(final.usage).toMatchObject({ prompt_tokens: 5, completion_tokens: 2 });
    } else if (final.msg === 'Aanvraag mislukt') {
      expect(final.error_category).toBeDefined();
    }
  });
});

describe('Invoervalidatie en beveiliging', () => {
  const f = () => mockFetch({ [MODELS]: () => json(200, modelsResponse) });

  test('verkeerde Content-Type → 415', async () => {
    const { app } = buildApp(f());
    const res = await request(app).post('/v1/chat/completions').set('Content-Type', 'text/plain').send('hallo');
    expect(res.status).toBe(415);
  });

  test('te grote body → 413', async () => {
    const { app } = buildApp(f(), { MAX_REQUEST_BODY_BYTES: '1024' });
    const res = await request(app).post('/v1/chat/completions').send({ messages: [{ role: 'user', content: 'x'.repeat(5000) }] });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('payload_too_large');
  });

  test('ongeldige JSON → 400 zonder stacktrace', async () => {
    const { app } = buildApp(f());
    const res = await request(app).post('/v1/chat/completions').set('Content-Type', 'application/json').send('{"messages":');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_json');
    expectNoLeak(res);
  });

  test.each([
    [{}, 'messages'],
    [{ messages: [] }, 'messages'],
    [{ messages: [{ content: 'hoi' }] }, 'role'],
    [{ messages: [{ role: 'user' }] }, 'content'],
    [{ messages: [{ role: 'hacker', content: 'x' }] }, 'role'],
  ])('ongeldige berichten %j → 400', async (body, field) => {
    const { app } = buildApp(f());
    const res = await request(app).post('/v1/chat/completions').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain(field);
  });

  test('helmet-headers aanwezig, geen x-powered-by', async () => {
    const { app } = buildApp(f());
    const res = await request(app).get('/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('Toegangscontrole (PROXY_AUTH_TOKEN)', () => {
  const okFetch = () =>
    mockFetch({ [MODELS]: () => json(200, modelsResponse), [ONEMIN_CHAT]: () => json(200, completion('deepseek-flash')) });

  test.each([
    ['zonder Authorization-header', undefined],
    ['met verkeerd token', 'Bearer verkeerd-token'],
    ['met juist token maar zonder Bearer-schema', TEST_PROXY_TOKEN],
  ])('%s → 401 en geen upstream-aanroep', async (_label, header) => {
    const f = okFetch();
    const { app } = buildApp(f, {}, { autoAuth: false });
    let req = request(app).post('/v1/chat/completions');
    if (header) req = req.set('Authorization', header);
    const res = await req.send({ model: 'deepseek-flash', messages: msgs });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthorized');
    expect(f).not.toHaveBeenCalled();
    expect(JSON.stringify(res.body)).not.toContain(TEST_PROXY_TOKEN);
  });

  test('ook /v1/models vereist het token', async () => {
    const { app } = buildApp(okFetch(), {}, { autoAuth: false });
    expect((await request(app).get('/v1/models')).status).toBe(401);
  });

  test('met juist token → doorgelaten; /health blijft open', async () => {
    const f = okFetch();
    const { app } = buildApp(f, {}, { autoAuth: false });
    const res = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${TEST_PROXY_TOKEN}`)
      .send({ model: 'deepseek-flash', messages: msgs });
    expect(res.status).toBe(200);
    expect((await request(app).get('/health')).status).toBe(200);
  });

  test('/v1/models meldt de gebruikte volgorde en reden (handmatig = geen prijsclaim)', async () => {
    const { app } = buildApp(okFetch());
    const res = await request(app).get('/v1/models');
    expect(res.body.ordering).toBe('preference');
    expect(res.body.default_reason).toBe('admin_preference');
    expect(res.body.data[0].rank_reason).toBe('admin_preference');
    expect(res.body.data.map((m: { id: string }) => m.id)).toEqual(['deepseek-flash', 'qwen3.8-flash']);
  });
});

describe('isFallbackEligible', () => {
  const http = (status: number, body = '') => new ProviderError('onemin', 'http', status, body);
  const ALL = ['insufficient_quota', 'http_402', 'quota_text_429', 'gateway_5xx'] as const;
  test.each([
    // status, body, default triggers (only documented insufficient_quota), all triggers enabled
    [429, '{"error":{"code":"insufficient_quota","message":"x"}}', true, true],
    [402, '', false, true],
    [429, '{"error":"quota exceeded"}', false, true],
    [429, 'Your BALANCE is too low', false, true],
    [429, 'rate limit', false, false],
    [502, '', false, true],
    [503, '', false, true],
    [504, '', false, true],
    [400, 'insufficient', false, false],
    [400, '{"error":{"code":"insufficient_quota"}}', false, false],
    [401, '', false, false],
    [403, 'credit', false, false],
    [404, '{"error":{"code":"model_not_found"}}', false, false],
    [422, '', false, false],
    [500, '', false, false],
  ])('HTTP %i (%s) → standaard %s, alle triggers %s', (status, body, byDefault, withAll) => {
    expect(isFallbackEligible(http(status, body))).toBe(byDefault);
    expect(isFallbackEligible(http(status, body), undefined, undefined, ALL)).toBe(withAll);
  });

  test('lege triggerlijst: nooit fallback', () => {
    expect(isFallbackEligible(http(429, '{"error":{"code":"insufficient_quota"}}'), undefined, undefined, [])).toBe(false);
  });

  test('time-out, onvolledige stream, netwerkfout en gestarte respons zijn nooit geschikt', () => {
    for (const enabled of [undefined, ALL]) {
      expect(isFallbackEligible(new ProviderError('onemin', 'timeout'), undefined, undefined, enabled)).toBe(false);
      expect(isFallbackEligible(new ProviderError('onemin', 'stream_incomplete', 200, undefined, true), undefined, undefined, enabled)).toBe(false);
      expect(isFallbackEligible(new ProviderError('onemin', 'network'), undefined, undefined, enabled)).toBe(false);
      expect(isFallbackEligible(new ProviderError('onemin', 'invalid_response', 200), undefined, undefined, enabled)).toBe(false);
      expect(isFallbackEligible(new ProviderError('onemin', 'http', 503, '', true), undefined, undefined, enabled)).toBe(false);
      expect(isFallbackEligible(new Error('random'), undefined, undefined, enabled)).toBe(false);
    }
  });
});
