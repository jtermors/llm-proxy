import request from 'supertest';
import { ProviderError, isFallbackEligible } from '../src/fallback';
import {
  FALLBACK_ENV, ONEMIN, ROUTELLM, TEST_PROXY_TOKEN, buildApp, callsTo, completion, json, mockFetch, modelsResponse,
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

describe('POST /v1/chat/completions', () => {
  test('1. Primair succes: 200 van 1min.ai wordt doorgestuurd', async () => {
    const f = mockFetch({ [MODELS]: () => json(200, modelsResponse), [ONEMIN_CHAT]: () => json(200, completion('deepseek-chat')) });
    const { app } = buildApp(f, FALLBACK_ENV);

    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-chat', messages: msgs, max_tokens: 99999 });

    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe('Hallo!');
    expect(res.headers['x-router-provider']).toBe('onemin');
    const call = callsTo(f, `${ONEMIN}/chat`)[0];
    const sent = bodyOf(call);
    expect(sent.model).toBe('deepseek-chat');
    expect(sent.max_tokens).toBe(2048); // clamped to MAX_OUTPUT_TOKENS
    expect(sent.stream).toBe(false);
    expect((call?.[1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer test-onemin-key-not-real' });
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
  });

  test('1b. Zonder model wordt het eerste beschikbare allowlist-model gebruikt', async () => {
    const f = mockFetch({ [MODELS]: () => json(200, modelsResponse), [ONEMIN_CHAT]: () => json(200, completion('deepseek-chat')) });
    const { app } = buildApp(f);
    const res = await request(app).post('/v1/chat/completions').send({ messages: msgs });
    expect(res.status).toBe(200);
    expect(bodyOf(callsTo(f, `${ONEMIN}/chat`)[0]).model).toBe('deepseek-chat'); // glm-5-3-flash not in /models
  });

  test('2. Model niet toegestaan: 400, geen upstream chat-aanroep', async () => {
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

  test('3. Onvoldoende tegoed (402) → fallback naar RouteLLM → succes', async () => {
    const f = mockFetch({
      [MODELS]: () => json(200, modelsResponse),
      [ONEMIN_CHAT]: () => json(402, { error: { message: 'Payment required' } }),
      [ROUTELLM_CHAT]: () => json(200, completion('route-llm', 'Amsterdam')),
    });
    const { app } = buildApp(f, FALLBACK_ENV);

    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-chat', messages: msgs });

    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe('Amsterdam');
    expect(res.headers['x-router-provider']).toBe('routellm');
    const rcall = callsTo(f, ROUTELLM)[0];
    expect(bodyOf(rcall).model).toBe('route-llm');
    expect((rcall?.[1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer test-routellm-key-not-real' });
    expect(callsTo(f, `${ONEMIN}/chat`)).toHaveLength(1); // no retry
  });

  test('4. Tijdelijke fout (503) → fallback naar RouteLLM → succes', async () => {
    const f = mockFetch({
      [MODELS]: () => json(200, modelsResponse),
      [ONEMIN_CHAT]: () => json(503, 'Service Unavailable'),
      [ROUTELLM_CHAT]: () => json(200, completion('route-llm')),
    });
    const { app } = buildApp(f, FALLBACK_ENV);
    const res = await request(app).post('/v1/chat/completions').send({ model: 'qwen-plus', messages: msgs });
    expect(res.status).toBe(200);
    expect(res.headers['x-router-provider']).toBe('routellm');
    expect(callsTo(f, `${ONEMIN}/chat`)).toHaveLength(1);
    expect(callsTo(f, ROUTELLM)).toHaveLength(1);
  });

  test('5. Gewone clientfout (400): geen fallback, fout naar client zonder upstream-details', async () => {
    const f = mockFetch({
      [MODELS]: () => json(200, modelsResponse),
      [ONEMIN_CHAT]: () => json(400, { error: { message: 'internal detail XYZ' } }),
    });
    const { app } = buildApp(f, FALLBACK_ENV);
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-chat', messages: msgs });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('upstream_rejected_request');
    expect(JSON.stringify(res.body)).not.toContain('XYZ');
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
    expectNoLeak(res);
  });

  test('6. Fallback uitgeschakeld: 402 wordt teruggegeven, RouteLLM niet aangeroepen', async () => {
    const f = mockFetch({
      [MODELS]: () => json(200, modelsResponse),
      [ONEMIN_CHAT]: () => json(402, { error: 'insufficient credits' }),
    });
    const { app } = buildApp(f); // ROUTELLM_ENABLED defaults to false
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-chat', messages: msgs });
    expect(res.status).toBe(402);
    expect(res.body.error.code).toBe('insufficient_credits');
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
  });

  test('7. Time-out: niet fallback-geschikt, 504 teruggegeven, geen retry', async () => {
    const f = mockFetch({
      [MODELS]: () => json(200, modelsResponse),
      // Never resolves on its own; rejects with AbortError when our timeout fires.
      [ONEMIN_CHAT]: (_u, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        }),
    });
    const { app } = buildApp(f, { ...FALLBACK_ENV, REQUEST_TIMEOUT_MS: '50' });
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-chat', messages: msgs });
    expect(res.status).toBe(504);
    expect(res.body.error.code).toBe('upstream_timeout');
    expect(callsTo(f, `${ONEMIN}/chat`)).toHaveLength(1);
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
  });

  test('8. Stream geweigerd: stream:true → 501, geen upstream-aanroep', async () => {
    const f = mockFetch({ [MODELS]: () => json(200, modelsResponse) });
    const { app } = buildApp(f);
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-chat', messages: msgs, stream: true });
    expect(res.status).toBe(501);
    expect(res.body.error.code).toBe('streaming_not_implemented');
    expect(f).not.toHaveBeenCalled();
  });

  test('10. Onvoldoende tegoed via 429 met tegoed-melding → fallback', async () => {
    const f = mockFetch({
      [MODELS]: () => json(200, modelsResponse),
      [ONEMIN_CHAT]: () => json(429, { error: { message: 'Insufficient credits for this request' } }),
      [ROUTELLM_CHAT]: () => json(200, completion('route-llm')),
    });
    const { app } = buildApp(f, FALLBACK_ENV);
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-chat', messages: msgs });
    expect(res.status).toBe(200);
    expect(res.headers['x-router-provider']).toBe('routellm');
  });

  test('10b. Gewone 429 (rate limit, geen tegoed-melding) → geen fallback', async () => {
    const f = mockFetch({
      [MODELS]: () => json(200, modelsResponse),
      [ONEMIN_CHAT]: () => json(429, { error: { message: 'Too many requests, slow down' } }),
    });
    const { app } = buildApp(f, FALLBACK_ENV);
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-chat', messages: msgs });
    expect(res.status).toBe(429);
    expect(callsTo(f, ROUTELLM)).toHaveLength(0);
  });

  test('Fallback faalt ook: gestructureerde fout, geen verdere retries', async () => {
    const f = mockFetch({
      [MODELS]: () => json(200, modelsResponse),
      [ONEMIN_CHAT]: () => json(502, 'bad gateway'),
      [ROUTELLM_CHAT]: () => json(503, 'down'),
    });
    const { app } = buildApp(f, FALLBACK_ENV);
    const res = await request(app).post('/v1/chat/completions').send({ model: 'deepseek-chat', messages: msgs });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('fallback_provider_unavailable');
    expect(callsTo(f, ROUTELLM)).toHaveLength(1);
    expectNoLeak(res);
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
    mockFetch({ [MODELS]: () => json(200, modelsResponse), [ONEMIN_CHAT]: () => json(200, completion('deepseek-chat')) });

  test.each([
    ['zonder Authorization-header', undefined],
    ['met verkeerd token', 'Bearer verkeerd-token'],
    ['met juist token maar zonder Bearer-schema', TEST_PROXY_TOKEN],
  ])('%s → 401 en geen upstream-aanroep', async (_label, header) => {
    const f = okFetch();
    const { app } = buildApp(f, {}, { autoAuth: false });
    let req = request(app).post('/v1/chat/completions');
    if (header) req = req.set('Authorization', header);
    const res = await req.send({ model: 'deepseek-chat', messages: msgs });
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
      .send({ model: 'deepseek-chat', messages: msgs });
    expect(res.status).toBe(200);
    expect((await request(app).get('/health')).status).toBe(200);
  });

  test('/v1/models meldt de gebruikte volgorde (allowlist = geen prijsclaim)', async () => {
    const { app } = buildApp(okFetch());
    const res = await request(app).get('/v1/models');
    expect(res.body.ordering).toBe('allowlist');
    expect(res.body.data.map((m: { id: string }) => m.id)).toEqual(['deepseek-chat', 'qwen-plus']);
  });
});

describe('isFallbackEligible', () => {
  const http = (status: number, body = '') => new ProviderError('onemin', 'http', status, body);
  test.each([
    [402, '', true],
    [429, '{"error":"quota exceeded"}', true],
    [429, 'Your BALANCE is too low', true],
    [429, 'rate limit', false],
    [502, '', true],
    [503, '', true],
    [504, '', true],
    [400, 'insufficient', false],
    [401, '', false],
    [403, 'credit', false],
    [422, '', false],
    [404, '', false],
    [500, '', false],
  ])('HTTP %i (%s) → %s', (status, body, expected) => {
    expect(isFallbackEligible(http(status, body))).toBe(expected);
  });

  test('time-out, onvolledige stream, netwerkfout en gestarte respons zijn niet geschikt', () => {
    expect(isFallbackEligible(new ProviderError('onemin', 'timeout'))).toBe(false);
    expect(isFallbackEligible(new ProviderError('onemin', 'stream_incomplete', 200, undefined, true))).toBe(false);
    expect(isFallbackEligible(new ProviderError('onemin', 'network'))).toBe(false);
    expect(isFallbackEligible(new ProviderError('onemin', 'http', 503, '', true))).toBe(false);
    expect(isFallbackEligible(new Error('random'))).toBe(false);
  });
});
