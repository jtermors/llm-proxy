# API-feiten: bevestigd, gedocumenteerd en onbevestigd

Laatste controle: **5 december 2026**.

Dit bestand hanteert drie niveaus:

- **Live bevestigd**: met een echte aanvraag waargenomen.
- **Gedocumenteerd**: staat in de officiële docs, maar is niet live getest.
- **Niet bevestigd**: geen van beide.

Geen enkel feit hieronder is een garantie voor de toekomst. Controleer opnieuw met `npm run -s models` en de docs.

Bronnen:

- https://docs.1min.ai/docs/api/openai-compatible (inclusief de pagina's over credits/limieten en rate limits), gelezen op 5-12-2026;
- de Abacus RouteLLM-documentatie, gelezen op 5-12-2026.

## 1. Live bevestigd (1min.ai, echte sleutel)

| Datum | Feit |
|---|---|
| 5-12-2026 | `GET https://api.1min.ai/openai/v1/models` → HTTP 200, `{object, data:[…]}`, **61 modellen**. Per model alleen de velden `id, object, created, owned_by`, dus **geen prijs-, credit- of contextvelden** (`npm run -s models` → `fields_seen`, `any_pricing: false`). |
| 5-12-2026 | `GET /models/{id}` → 200 met dezelfde velden. `/credits`, `/usage`, `/dashboard/billing/credit_grants` en `/api/user/credits` → 404. Saldo en creditprijzen zijn via deze API dus niet op te vragen. |
| 5-12-2026 | Waargenomen GLM/DeepSeek/Qwen-ID's: `glm-5`, `glm-5.1`, `glm-5.2`, `glm-5.3`, `glm-5.3-flash`, `deepseek-flash`, `deepseek-v4-pro`, `qwen-flash`, `qwen-plus`, `qwen-max`, `qwen3.6-flash`, `qwen3.6-plus`, `qwen3.7-flash`, `qwen3.7-plus`, `qwen3.7-max`, `qwen3.8-flash`, `qwen3.8-max`, `qwen4-max`. Oude voorbeeld-ID's zoals `deepseek-chat`, `deepseek-coder` en `qwen-turbo` stonden **niet** in de lijst. |
| 4/5-12-2026 | Chataanvraag via de router → HTTP 200 voor `glm-5.3-flash`, `deepseek-flash` en `qwen3.8-flash`. De respons is OpenAI-compatibel (`choices`, `usage`, `completion_tokens_details.reasoning_tokens`). |
| 4/5-12-2026 | `glm-5.3-flash` en `deepseek-flash` met `max_tokens: 20` → lege `content`, `finish_reason: "length"`, alle tokens gingen op aan redeneren. Met 400 kwam er wel een antwoord. |
| 5-12-2026 | De nieuwe routercode, live met `glm-5.3-flash` (standaard via `admin_preference_order`) en `max_tokens: 300` → 200, "hallo", `finish_reason: stop`, usage 18 prompt / 80 completion, **waarvan 77 redeneertokens**. De headers `X-Router-*` en de logregel bevatten provider, model, selectiereden, finish_reason en usage. In de log stonden geen sleutel, proxy-token of prompttekst (gecontroleerd met grep). |
| 4/5-12-2026 | Een onbekend model upstream → HTTP 404, `{"error":{"message":"Model not found or unavailable for this endpoint.","type":"invalid_request_error","param":"model","code":"model_not_found"}}`. De router geeft hierbij **geen** fallback en weigert modellen die niet in de lijst staan al vooraf met 400. |
| 4-12-2026 | Upstream SSE-streaming werkt. De router geeft bewust 501 op `stream:true`. |

## 2. Gedocumenteerd door 1min.ai, niet live getest

- **Credits:**
  - Per aanvraag wordt de geschatte input + de maximale output gereserveerd. Daarna wordt het werkelijke tokengebruik afgerekend tegen "the model's credit rates" en vrijgegeven wat niet is gebruikt.
  - **Redeneertokens tellen als output.** `usage` rapporteert tokens, geen credits; upstream-kostenvelden worden niet doorgegeven.
  - Een geannuleerde of afgebroken aanvraag kan toch kosten opleveren.
- **Onvoldoende tegoed:** `429` met `insufficient_quota` ("reduce max_completion_tokens or check your available credits"). Dit is de **enige** gedocumenteerde creditfout, en daarom de enige standaard-fallbacktrigger. Live getest is dit niet; daarvoor is een leeg account nodig.
- **"Included/unlimited model policies still apply":** de docs noemen dit beleid wel, maar zeggen niet welke modellen het betreft. De marketingpagina "unlimited AI usage" gebruikt "unlimited" als verkoopterm, terwijl het gebruik in credits wordt afgerekend.
- **Outputlimiet:** standaard 4096; maximaal 32.768 (16.384 voor gpt-4o). Waarden boven de grens worden **geweigerd**, niet verlaagd. `max_tokens` en `max_completion_tokens` mogen niet samen worden gestuurd.
- **Niet-ondersteunde velden:** `temperature`, `top_p`, `stop`, `frequency_penalty` en `presence_penalty` worden met 400 geweigerd bij DeepSeek, Z.AI/GLM en OpenAI-redeneermodellen. `n` mag alleen 1 zijn; andere niet-ondersteunde velden geven 400.
- **Overige limieten:**
  - maximaal 200 berichten en 100.000 tekens;
  - generatiedeadline van 2 minuten;
  - geen upstream-retries en geen idempotentie;
  - een stream zonder `data: [DONE]` is onvolledig;
  - rate limit van 60 req/min per gebruiker op de compatibele API (de algemene specificatiepagina noemt 180 rpm).
- **GLM-5.3 Flash** draait altijd met een lage redeneerinspanning. Een kleine outputlimiet geeft een afgekapt of leeg antwoord, dat wel wordt gefactureerd.

## 3. Abacus RouteLLM

| Status | Feit |
|---|---|
| Gedocumenteerd | Basis-URL self-serve: `https://routellm.abacus.ai/v1`; enterprise: `https://<workspace_id>.abacus.ai/v1`. Het model `route-llm` is een router die zelf een onderliggend model kiest. |
| Live (5-12-2026), **niet met jouw sleutel** | `GET https://routellm.abacus.ai/v1/models` met een platformsleutel van deze werkomgeving → 200, 137 modellen, mét de prijsvelden `input_token_rate` / `output_token_rate`. Voorbeelden: `route-llm` 0,000002 / 0,00001; `zai-org/GLM-5.3-Flash` 0,00000015 / 0,0000005; `Qwen/Qwen3.8-Flash-Next` 0,00000015 / 0,00000047. De eenheid is vermoedelijk per token (niet bevestigd). Of jouw account dezelfde lijst en prijzen ziet, is **niet bevestigd**. |
| Niet bevestigd | Welke URL voor jouw account geldt, jouw sleutel en het model-ID dat je wilt gebruiken. Er is **geen** betaalde RouteLLM-chataanvraag gedaan. In `.env.example` staan daarom placeholders, die de router weigert. |

## 4. Niet bevestigd: aannames in de code

| # | Onderwerp | Wat de code doet | Hoe verifiëren |
|---|---|---|---|
| 1 | Echte respons bij onvoldoende tegoed (status, body) | Alleen `429 insufficient_quota` → fallback (als die aanstaat). `402`, een 429 met alleen tegoedtekst en 502/503/504 geven alleen fallback als je die trigger expliciet aanzet in `FALLBACK_TRIGGERS`. | Account met (bijna) nul tegoed; log status + `upstream_error_code`. |
| 2 | Of 402/429/5xx-fouten al credits kosten | Daarom staan die triggers standaard uit; time-outs en afgebroken antwoorden geven nooit fallback. | Saldo vóór en na vergelijken op app.1min.ai/members. |
| 3 | Creditprijs per model | Niet machineleesbaar beschikbaar. Selectie gebeurt via de handmatige `MODEL_PREFERENCE_ORDER`, niet op prijs. `PRICE_SORT` werkt pas als `/models` input- én outputprijzen voor alle kandidaten levert. | 1min.ai-prijspagina of je accountdashboard; daarna de volgorde handmatig instellen. |
| 4 | Welke modellen voor jouw account inbegrepen of onbeperkt zijn, en wat "unlimited" precies inhoudt (fair use, rate limits) | Niets aangenomen. Alleen modellen die je zelf in `INCLUDED_MODELS` zet, krijgen voorrang, met een waarschuwing bij het opstarten. | De lidmaatschapsvoorwaarden van je account, per model. |
| 5 | Formaat van de rate-limit-headers op 1min.ai | Niet gebruikt. | Response-headers inspecteren. |
| 6 | Of een netwerkfout betekent dat de aanvraag niet is verwerkt | Conservatief: geen fallback. | Alleen relevant als je dit wilt versoepelen. |
| 7 | Of toolcalls of andere functies extra toeslagen hebben | De router stuurt geen `tools`/`functions` door. | 1min.ai-docs/prijspagina. |
| 8 | Of de model-ID's blijven bestaan | Elke `MODEL_CACHE_TTL_SECONDS` wordt opnieuw `/models` opgehaald; verdwenen modellen worden niet meer gekozen. | `npm run -s models` → `allowlist_check.not_found`. |
