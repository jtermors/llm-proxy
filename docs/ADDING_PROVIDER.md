# Een provider toevoegen

De router is opgebouwd rond één kleine interface: `LlmProvider` in `src/providers/types.ts`. De kern (`src/routes/completions.ts`, `src/modelResolver.ts`) roept alleen deze interface aan. Een nieuwe provider is dus één adapterbestand, een paar configuratievariabelen, één regel in de registry en tests.

> Voeg alleen een provider toe die een **OpenAI-compatibele Chat Completions-API** heeft (of waarvoor je de vertaling in de adapter houdt). Streaming wordt door de router niet ondersteund.

## Stappen

### 1. Feiten vastleggen vóór je code schrijft

- Lees de officiële docs en noteer in `UNVERIFIED.md` (met datum en label **Live bevestigd** / **Gedocumenteerd** / **Niet bevestigd**):
  - basis-URL en authenticatie;
  - foutcodes, vooral die voor onvoldoende tegoed;
  - parameters die per model geweigerd worden;
  - limieten (berichten, tekens, outputtokens, rate limit);
  - of `/models` prijzen of rechten bevat, en in welke eenheid.
- Een gratis leesverzoek (`GET /models`) mag. **Doe geen betaalde chataanvragen** zonder toestemming.
- Verzin geen prijzen, model-ID's of foutcodes.

### 2. Configuratie (`src/config.ts`)

Gebruik een eigen voorvoegsel, bijvoorbeeld `ACME_`:

| Variabele | Verplicht | Regels |
|---|---|---|
| `ACME_ENABLED` | ja | `false` als standaard; de provider bestaat alleen als dit `true` is |
| `ACME_API_KEY` | als enabled | **Geheim.** Alleen uit de omgeving; controleren met `PLACEHOLDER_PATTERN`; niet gelijk aan `PROXY_AUTH_TOKEN`/`ADMIN_TOKEN` |
| `ACME_BASE_URL` | als enabled | Alleen `https://`, zonder slash aan het eind, geen placeholder |
| `ACME_MODEL` | afhankelijk van de rol | Vast model-ID als de provider als fallback dient |

- Voeg fouten toe aan `problems` (Nederlandse melding), zodat de start met exit-code 1 stopt.
- Voeg de sleutel toe aan de lijst met geheimen die de logger wegfiltert in `src/index.ts` (`createLogger(..., [ ... ])`).
- Zet in `.env.example` alleen **lege** waarden of duidelijke placeholders, met Nederlands commentaar.
- Toon de sleutel en de basis-URL **niet** in `/v1/admin/status`.

### 3. Adapter (`src/providers/acme.ts`)

Implementeer `LlmProvider`:

```ts
export function createAcmeProvider(config: Config, fetchImpl: FetchLike = globalThis.fetch): LlmProvider | undefined {
  const { enabled, apiKey, baseUrl } = config.acme;
  if (!enabled || !apiKey || !baseUrl) return undefined;
  return {
    name: 'acme',
    async listModels() { /* fetchModelEntries(...) → { id, capabilities, metadata } */ },
    modelCapabilities: (id) => NO_CAPABILITY_LIMITS, // of: parameters die de docs weigeren
    chatCompletion: (req) => postChatCompletion({ provider: 'acme', baseUrl, apiKey, timeoutMs: config.requestTimeoutMs, fetchImpl }, req),
    classifyError: (err, enabled) => classifyOpenAiCompatibleError(err, enabled),
  };
}
```

Regels:

- **Eén poging**, geen retries (ook niet via een SDK).
- `modelCapabilities` alleen vullen op basis van de docs (`source: 'provider_docs'`); de router verwijdert die parameters en meldt dat in `X-Router-Stripped-Params`.
- `classifyError` geeft een neutrale `errorClass` (`auth_config`, `invalid_request`, `insufficient_credits`, `rate_limited`, `provider_unavailable`, `timeout_network`, `unknown`). `fallbackEligible` mag alleen `true` zijn als de fout bij een **ingeschakelde** trigger hoort. Wijkt de provider af van het OpenAI-foutformaat, schrijf dan een eigen classificatie en houd time-outs, netwerkfouten en afgebroken antwoorden **altijd** niet-fallbackbaar.
- `getPricing` / `getEntitlements` alleen implementeren als de provider betrouwbare, machineleesbare gegevens levert met een bekende eenheid. Anders weglaten.
- Ruwe velden uit `/models` alleen als benoemde `metadata`; nooit gebruiken voor routering.
- Log nooit prompts, antwoorden, sleutels of tokens.

### 4. Registry (`src/providers/registry.ts`)

Koppel de adapter aan een rol (primair of fallback). De client kan nooit zelf een provider kiezen.

### 5. Documentatie

- `README.md`: configuratietabel en, bij een nieuwe rol, het architectuurschema.
- `UNVERIFIED.md`: de feiten uit stap 1 met datum en label.

## Verplichte tests (allemaal gemockt, geen echte HTTP)

Gebruik `mockFetch`, `json` en `completion` uit `tests/helpers.ts`. Minimaal:

1. **Config:** provider staat standaard uit; ontbrekende sleutel/URL, placeholders en een niet-https-URL geven een `ConfigError`.
2. **Registry:** de provider bestaat alleen als hij ingeschakeld is.
3. **`listModels`:** juiste ID's, capabilities en metadata; ongeldige JSON → fout.
4. **`chatCompletion`:** juiste URL, `Authorization`-header en body (alleen toegestane velden, `max_tokens` begrensd); precies één aanroep.
5. **`classifyError`:** elke foutsoort → juiste `errorClass`; alleen ingeschakelde triggers → `fallbackEligible: true`; time-out, netwerkfout en ongeldige respons → nooit fallback.
6. **End-to-end via `buildApp`:** succesvol antwoord met de juiste `X-Router-*`-headers; bij een niet-fallbackbare fout geen tweede aanvraag.
7. **Geen lekken:** de sleutel komt niet voor in responses, headers, `/v1/admin/status` of logs (gebruik `logSink`).

Draai daarna `npm run typecheck`, `npm test` en `npm run build`.
