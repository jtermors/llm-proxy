# LLM-router (1min.ai → Abacus RouteLLM)

Een minimale, veilige server-side proxy met een OpenAI-compatibel endpoint (`POST /v1/chat/completions`). De proxy stuurt verzoeken naar **1min.ai** en valt alleen terug op **Abacus RouteLLM** als je dat bewust aanzet en de fout aan een ingeschakelde trigger voldoet.

> Feiten over de API's, met de datum waarop ze gecontroleerd zijn, staan in [UNVERIFIED.md](./UNVERIFIED.md). Deze README beschrijft wat de **code** doet.

## 1. Architectuur

```
Client → Express
  → helmet, (optioneel) CORS, rate limit, Bearer-token, Content-Type-controle, limiet op body-grootte
  → MAX_CONCURRENCY (vol → 503 router_busy)
  → validatie (≤ 200 berichten, ≤ 100.000 tekens, role, content, model, max_tokens, n=1, stream, X-Router-Task)
  → model-resolver: provider.listModels() (gecachet) ∩ MODEL_ALLOWLIST → selectievolgorde (§5)
  → outputlimiet per model + niet-ondersteunde parameters verwijderen (capabilities van de provider)
  → primaire provider (1min.ai): één poging, geen automatische retry
      ↳ provider.classifyError(): past de fout bij een INGESCHAKELDE trigger + fallback aan → fallback-provider (één poging)
  → antwoord + X-Router-*-headers, of een gestructureerde JSON-fout (geen stacktraces, geen upstream-details)
```

### Provider-adapterlaag

De kern (`src/routes/completions.ts`, `src/modelResolver.ts`) kent geen provider-specifieke details. Elke provider is één bestand dat de interface `LlmProvider` (`src/providers/types.ts`) implementeert:

| Methode | Doel |
|---|---|
| `listModels()` | Model-ID's ophalen (één leesverzoek), met capabilities waar die bekend zijn en benoemde ruwe velden als `metadata` |
| `modelCapabilities(id)` | Welke sampling-parameters dit model niet accepteert (bron: provider-docs) |
| `chatCompletion(req)` | Eén niet-streaming Chat Completions-aanroep, zonder retry |
| `classifyError(err, triggers)` | Fout → neutrale klasse (`auth_config`, `invalid_request`, `insufficient_credits`, `rate_limited`, `provider_unavailable`, `timeout_network`, `unknown`) + of fallback mag |
| `getPricing?()` / `getEntitlements?()` | Optioneel, alleen voor providers met betrouwbare, machineleesbare prijzen/rechten. **Niet** geïmplementeerd voor 1min.ai en RouteLLM (zie UNVERIFIED.md) |

`src/providers/registry.ts` koppelt de adapters: `onemin` als primaire provider en `routellm` als optionele fallback. Een nieuwe provider toevoegen: zie [docs/ADDING_PROVIDER.md](./docs/ADDING_PROVIDER.md).

### Basisregels

- 1min.ai basis-URL: `https://api.1min.ai/openai/v1` (vast in de code).
- Alleen velden uit een vaste lijst gaan naar de provider: `model, messages, max_tokens, temperature, top_p, stop, presence_penalty, frequency_penalty, user`. `n` > 1 wordt geweigerd. `max_tokens` wordt **altijd** meegestuurd en begrensd (nooit samen met `max_completion_tokens`).
- De client kan **geen** provider kiezen; alleen de serverconfiguratie bepaalt dat.
- API-sleutels komen alleen uit omgevingsvariabelen, nooit uit het verzoek van de client en nooit in logs, headers of foutmeldingen. Gesprekken worden niet opgeslagen.
- **Toegang:** alle `/v1/*`-endpoints vereisen `Authorization: Bearer <token>` (vergelijking van SHA-256-digests in constante tijd). Alleen `GET /health` is open en geeft alleen `{"status":"ok"}`. De rate limit per IP is een extra rem en **geen** vervanging voor deze authenticatie.
- **Bereikbaarheid:** de server luistert standaard alleen op `127.0.0.1`. Het token is één gedeeld geheim, er is geen gebruikersbeheer en geen TLS. **Stel de proxy niet publiek open**. Voor externe toegang heb je een eigen beveiligde laag nodig (reverse proxy met TLS, firewall/VPN).

## 2. Installatie en geheimen

Vereist: Node.js 18.17 of hoger.

```bash
npm install
cp .env.example .env          # .env staat in .gitignore en .dockerignore
openssl rand -hex 32          # → waarde voor PROXY_AUTH_TOKEN (en apart voor ADMIN_TOKEN)
```

Vul in `.env` minimaal `ONEMIN_API_KEY`, `PROXY_AUTH_TOKEN` (of `PROXY_AUTH_TOKEN_SHA256`) en `MODEL_ALLOWLIST` in.

- Zet sleutels **alleen** in `.env` of in de secret-store van je hostingomgeving. Zet ze nooit in code, in de repository of in clientcode.
- Wil je het token niet als platte tekst op de server? Zet dan `PROXY_AUTH_TOKEN_SHA256` = `printf '%s' "<token>" | sha256sum` (64 hex-tekens) en laat `PROXY_AUTH_TOKEN` leeg. Eén van de twee, niet allebei.
- Voorbeeldwaarden uit `.env.example` (`your_...`, `your-org`, `<...>`, `changeme`, `xxx`) en ontbrekende geheimen laten de start **mislukken** (exit-code 1, met een lijst van problemen).
- De router laadt `.env` niet zelf. Gebruik `set -a; . ./.env; set +a` in je shell, of Docker Compose (die leest `.env` wel).

## 3. Configuratie

| Variabele | Standaard | Uitleg |
|-----------|-----------|--------|
| `ONEMIN_API_KEY` | — (vereist) | API-sleutel van 1min.ai |
| `PROXY_AUTH_TOKEN` | — (vereist*) | Token dat clients als Bearer sturen. Minimaal 32 tekens en niet gelijk aan een providersleutel |
| `PROXY_AUTH_TOKEN_SHA256` | — (vereist*) | Alternatief: SHA-256 (64 hex-tekens) van het token. *Precies één van beide instellen |
| `ADMIN_TOKEN` | (leeg) | Optioneel extra token voor `GET /v1/admin/status` (header `X-Admin-Token`). Minimaal 32 tekens, anders dan de andere tokens/sleutels |
| `MODEL_ALLOWLIST` | — (vereist) | Model-ID's die gebruikt **mogen** worden, exact zoals in `npm run models`. Nieuwe upstream-modellen worden nooit vanzelf gekozen |
| `MODEL_PREFERENCE_ORDER` | (leeg = allowlist-volgorde) | Handmatige prioriteit, deelverzameling van de allowlist |
| `INCLUDED_MODELS` | (leeg) | Modellen die volgens **jouw accountvoorwaarden** inbegrepen zijn (deelverzameling van de allowlist). Krijgen voorrang. Niet via de API te verifiëren |
| `INCLUDED_MODELS_CHECKED_AT` | — | Datum (JJJJ-MM-DD, niet in de toekomst) waarop je dat hebt gecontroleerd. Verplicht zodra `INCLUDED_MODELS` gevuld is |
| `DEFAULT_MODEL` | (leeg) | Vast standaardmodel (allowlist én `/models`); overschrijft de berekende volgorde |
| `TASK_PREFERENCE_SIMPLE` / `TASK_PREFERENCE_COMPLEX` | (leeg) | Modelvoorkeur per taaktype (deelverzameling van de allowlist), gekozen via header `X-Router-Task` (`simple` of `complex`) |
| `PRICE_SORT` | `false` | Rangschikken op **geverifieerde** prijzen uit `MODEL_PRICES`. Zonder `MODEL_PRICES` geen effect (waarschuwing bij opstarten) |
| `MODEL_PRICES` | (leeg) | `id:inputprijs:outputprijs,...` (getallen ≥ 0, ID's uit de allowlist), door jou overgenomen uit een officiële bron |
| `MODEL_PRICES_UNIT` / `MODEL_PRICES_SOURCE` / `MODEL_PRICES_CHECKED_AT` | — | Eenheid (bijv. `credits per 1M tokens`), bron (URL/omschrijving) en controledatum. Alle drie verplicht bij `MODEL_PRICES` |
| `PRICE_ESTIMATE_INPUT_TOKENS` | `1000` | Referentie-invoer voor de kostenschatting bij `PRICE_SORT` |
| `MAX_OUTPUT_TOKENS` | `1024` | Globale bovengrens voor `max_tokens` (16–32768; 32768 is de gedocumenteerde 1min.ai-grens) |
| `MODEL_MAX_OUTPUT_TOKENS` | (leeg) | Lagere grens per model: `id:n,...` met 16 ≤ n ≤ `MAX_OUTPUT_TOKENS` |
| `ROUTELLM_ENABLED` / `FALLBACK_ENABLED` | `false` | Zet de RouteLLM-fallback aan (de twee namen werken hetzelfde) |
| `ROUTELLM_API_KEY` | — | Verplicht als fallback aanstaat |
| `ROUTELLM_BASE_URL` | placeholder | https-URL van RouteLLM voor jouw account |
| `ROUTELLM_MODEL` | placeholder | Model-ID voor de fallback, uit `GET <base>/models` |
| `FALLBACK_TRIGGERS` | `insufficient_quota` | Welke fouten de fallback mogen starten (§6) |
| `MAX_CONCURRENCY` | `8` | Maximaal aantal gelijktijdige chataanvragen (1–1000). Vol → direct 503 `router_busy` met `Retry-After: 1`, geen wachtrij |
| `CORS_ORIGINS` | (leeg = geen CORS) | Exacte origins (bijv. `https://app.example.nl`), komma-gescheiden. Geen `*` |
| `MODEL_CACHE_TTL_SECONDS` | `300` | Hoe lang de modellijst in de cache blijft |
| `MAX_REQUEST_BODY_BYTES` | `65536` | Maximale grootte van de request body (bij overschrijding: 413) |
| `REQUEST_TIMEOUT_MS` | `30000` | Time-out per aanroep naar een provider |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | Bind-adres en poort |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` of `silent` |
| `SHOW_COST_WARNING` | `true` | Waarschuwing bij het opstarten dat de fallback extra kosten geeft |
| `RATE_LIMIT_PER_MINUTE` | `60` | Maximaal aantal verzoeken per minuut per IP (`0` = uit) |
| `TRUST_PROXY` | `false` | Express-instelling `trust proxy`; alleen aanzetten achter een eigen reverse proxy |

Bij een ongeldige configuratie stopt de router direct met een lijst van problemen (voorbeeldwaarden, ID's buiten de allowlist, ontbrekende controledatum of prijsbron, onbekende trigger, getallen buiten bereik, enz.).

## 4. Starten

```bash
set -a; . ./.env; set +a
npm run dev                  # ontwikkeling (ts-node)
npm run build && npm start   # productie (dist/)
npm test                     # tests (Jest, alle HTTP-aanroepen gemockt, geen betaalde aanvragen)
npm run build && npm run smoke:dist   # start dist/ op een willekeurige poort met nep-sleutels (netwerk geblokkeerd) en test /health
npm run -s models            # diagnose: toont modellen + aanwezige velden (zie §5)
```

Volgorde bij het opstarten: configuratie controleren → modellen ophalen → server starten. Als het ophalen van de modellen mislukt, start de server toch en probeert hij het opnieuw bij de eerste aanvraag. Bij SIGTERM/SIGINT sluit de server netjes af.

### Docker

```bash
docker compose up -d --build
curl http://localhost:3000/health
docker compose run --rm llm-router node dist/listModels.js   # diagnose in de container
docker compose down
```

De image draait als niet-root gebruiker met een alleen-lezen bestandssysteem. Sleutels komen uitsluitend via `.env` binnen en zitten nooit in de image. In de container luistert de server op `0.0.0.0`, maar `docker-compose.yml` koppelt de poort alleen aan `127.0.0.1` van de host.

### CI (GitHub Actions)

`.github/workflows/ci.yml` draait bij elke push en pull request op `main`: `npm ci` → typecheck → tests → build (zonder echte sleutels), daarna een Docker-build. Bij een push naar `main` of een tag `vX.Y.Z` wordt het image gepubliceerd naar `ghcr.io/<eigenaar>/<repo>` met de ingebouwde `GITHUB_TOKEN`.

### Hosting

De hosting van het Abacus-platform ondersteunt op dit moment Next.js-apps (en NestJS). Deze Express-server is daar **niet** gedeployed. Er is nog nergens gedeployed; dat gebeurt pas na jouw toestemming. Zie UNVERIFIED.md voor de gedocumenteerde Abacus-hostingkosten.

## 5. Modelselectie

### Diagnose (veilig)

```bash
set -a; . ./.env; set +a
npm run -s models
```

Dit doet één gratis leesverzoek (`GET /models`) en toont alle model-ID's, `fields_seen` (alleen veldnamen), eventuele prijsvelden en `allowlist_check` (`usable` / `not_found`). De sleutel en promptinhoud worden nooit getoond. Er wordt geen chataanvraag gedaan.

### Selectievolgorde (alleen modellen in `/models` ∩ `MODEL_ALLOWLIST`)

De volgorde van de lijst (en het standaardmodel) wordt zo bepaald:

1. **`included_manual`**: `INCLUDED_MODELS`, in jouw volgorde. Vul dit alleen in als je accountvoorwaarden voor dat specifieke model bevestigen dat het inbegrepen is, en zet de controledatum in `INCLUDED_MODELS_CHECKED_AT`. **Noem een model nooit "onbeperkt" op basis van marketingtekst** (zie UNVERIFIED.md).
2. **`verified_price`**: alleen met `PRICE_SORT=true` **en** `MODEL_PRICES` (met eenheid, bron en datum) **en** een prijs voor elk overgebleven model. Schatting: `inputprijs × PRICE_ESTIMATE_INPUT_TOKENS + outputprijs × outputlimiet van het model`, oplopend. Ontbreekt er één prijs, dan geldt stap 3 met een `pricing.note`. Prijsvelden die een provider zelf in `/models` zet, worden **niet** gebruikt voor de selectie (eenheid en geldigheid zijn onbekend).
3. **`admin_preference`**: eerst `MODEL_PREFERENCE_ORDER`, daarna de rest van de allowlist. Dit is **jouw keuze, geen bewezen "goedkoopste"**.

`DEFAULT_MODEL` overschrijft het standaardmodel (`default_model_config`).

Per aanvraag:

1. Stuurt de client een toegestaan `model` mee → `client_requested`. Een model buiten de lijst → 400 `model_not_allowed`.
2. Anders, met header `X-Router-Task: simple|complex` → het eerste beschikbare model uit `TASK_PREFERENCE_<TAAK>` (`task_preference`). Een ongeldige waarde → 400 `invalid_task`. Is geen enkel voorkeursmodel beschikbaar, dan volgt het standaardmodel.
3. Anders het standaardmodel met de reden uit de lijst hierboven.

**Huidige situatie (live gecontroleerd op 2026-12-04 23:34 UTC):** 1min.ai `/models` bevat alleen `id, object, created, owned_by` en **geen prijzen**. Zonder `MODEL_PRICES` geldt dus stap 3.

### Outputlimiet en niet-ondersteunde parameters

- `max_tokens` = min(gevraagd, limiet van het model). Limiet van het model = `MODEL_MAX_OUTPUT_TOKENS[id]` of anders `MAX_OUTPUT_TOKENS`. Zonder `max_tokens` van de client wordt de limiet zelf gestuurd. `max_tokens` moet een geheel getal ≥ 1 zijn.
- Volgens de 1min.ai-docs weigeren DeepSeek- en GLM-modellen `temperature`, `top_p`, `stop`, `presence_penalty` en `frequency_penalty` met een 400. De router **verwijdert** die velden bij model-ID's die met `deepseek` of `glm` beginnen, in plaats van de aanvraag te laten mislukken, en meldt dat in de header `X-Router-Stripped-Params` en in de log. Andere modellen (bijv. Qwen) krijgen de velden wel.

### Allowlist en prioriteit bijwerken

1. Draai `npm run -s models` en kies ID's letterlijk uit de lijst. Ga niet uit van oude namen als `deepseek-chat`, `deepseek-coder` of `qwen-turbo`.
2. Pas `MODEL_ALLOWLIST`, `MODEL_PREFERENCE_ORDER` en eventueel `TASK_PREFERENCE_*` aan.
3. Herstart de router en controleer `GET /v1/admin/status` of `GET /v1/models`.

## 6. Kosten, fallback, signalering en limieten

### Kosten (volgens de 1min.ai-docs, zie UNVERIFIED.md)

- Per aanvraag reserveert 1min.ai credits voor de geschatte input + **het maximale aantal outputtokens**. Afgerekend wordt het werkelijke gebruik. Een lagere outputlimiet verkleint dus de reservering.
- **Redeneertokens tellen als output en worden gefactureerd.** `glm-5.3-flash` en `deepseek-flash` redeneren altijd. Met een te lage limiet krijg je een leeg of afgekapt antwoord dat **wel** betaald wordt. Daarom staat de standaard op 1024 en volgt er een opstartwaarschuwing onder 256.
- De respons bevat tokens, geen credits. Een echte creditprijs per aanvraag is via de API niet te berekenen.

### Signalering in het antwoord (geen automatische herhaling)

| Header | Inhoud |
|---|---|
| `X-Request-Id` | ID van de aanvraag (ook in de log en in foutmeldingen) |
| `X-Router-Provider` / `X-Router-Model` | Welke provider en welk model het antwoord gaven |
| `X-Router-Selection` | `client_requested`, `task_preference`, `included_manual`, `verified_price`, `admin_preference` of `default_model_config` |
| `X-Router-Fallback` / `X-Router-Fallback-Reason` | `true`/`false` en de trigger (bijv. `insufficient_quota`) |
| `X-Router-Finish-Reason` | `finish_reason` van de provider |
| `X-Router-Warning` | Eén of meer van: `truncated` (`finish_reason: length`), `content_filter`, `refusal`, `empty_content` |
| `X-Router-Stripped-Params` | Verwijderde, niet-ondersteunde parameters |

Bij een waarschuwing wordt het antwoord ongewijzigd doorgegeven; de router probeert het **niet** opnieuw.

### Logging per aanvraag (zonder prompt, antwoord, persoonsgegevens of sleutels)

Per aanvraag: `request_id`, `provider`, `model`, `selection_reason`, `task`, `status`, `latency_ms`, `max_tokens`, `finish_reason`, `usage` (inclusief `reasoning_tokens`), `warnings`, `stripped_params`, `fallback_used`, `fallback_reason`. Bij een fout: `error_class`, `error_category`, `upstream_status`, `upstream_error_code`, `fallback_trigger`, `fallback_eligible`. Sleutels en tokens worden daarnaast uit alle logregels weggefilterd.

### Fallback naar RouteLLM

- Staat standaard **uit**. Hij is alleen actief met `ROUTELLM_ENABLED=true` plus een geldige `ROUTELLM_API_KEY`, `ROUTELLM_BASE_URL` en `ROUTELLM_MODEL`. RouteLLM gebruikt altijd het geconfigureerde `ROUTELLM_MODEL`.
- **Elke fallback is een tweede betaalde aanvraag** (bij Abacus). Er is maximaal één fallback en nooit een retry bij dezelfde provider.
- `FALLBACK_TRIGGERS`:

  | Trigger | Wanneer | Status |
  |---|---|---|
  | `insufficient_quota` (standaard) | HTTP 429 met `error.code = "insufficient_quota"` | gedocumenteerd door 1min.ai, niet live getest |
  | `http_402` | HTTP 402 | **niet** gedocumenteerd |
  | `quota_text_429` | HTTP 429 met tekst als credit/quota/balance, zonder code | **niet** gedocumenteerd |
  | `gateway_5xx` | HTTP 502/503/504 | **niet** gedocumenteerd; onbekend of de eerste aanvraag al is gefactureerd |

  Zet je een niet-gedocumenteerde trigger aan, dan volgt bij het opstarten een waarschuwing over mogelijk dubbele kosten.

- **Nooit** fallback, ook niet met alle triggers aan: 400, 401, 403, 404, 422, andere 4xx, 500, een gewone 429 (rate limit), time-out, netwerkfout, ongeldige JSON, een 2xx zonder `choices` of een afgebroken antwoord. Bij een time-out of afgebroken antwoord kan de eerste aanvraag al verwerkt en gefactureerd zijn.

### Limieten

- `stream: true` → **501** `streaming_not_implemented`. Alleen Chat Completions wordt ondersteund.
- Maximaal 200 berichten en samen **100.000 tekens** aan tekst-`content` per aanvraag (de gedocumenteerde 1min.ai-grenzen) → anders 400 `invalid_request`.
- `MAX_REQUEST_BODY_BYTES` (standaard 64 KB) → 413; `MAX_CONCURRENCY` → 503 `router_busy`; `RATE_LIMIT_PER_MINUTE` per IP → 429.
- 1min.ai rate limit: 60 req/min per gebruiker op de compatibele API (docs).

## 7. API-gebruik

```bash
curl -s http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer $PROXY_AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -H "X-Router-Task: simple" \
  -d '{"messages":[{"role":"user","content":"Hallo!"}],"max_tokens":400}'
```

- Fouten hebben deze vorm: `{"error":{"message":"…","type":"…","code":"…","request_id":"…"}}`.
- Belangrijke codes:
  - `model_not_allowed`, `invalid_request`, `invalid_task` (400), `upstream_rejected_request` (400/422);
  - `unsupported_media_type` (415), `payload_too_large` (413);
  - `insufficient_credits` (402), `rate_limited` (429);
  - `upstream_auth_error`, `upstream_network_error`, `invalid_upstream_response` (502);
  - `upstream_timeout` (504), `provider_unavailable`, `router_busy`, `models_unavailable`, `no_models_available` (503), `streaming_not_implemented` (501);
  - bij een mislukte fallback krijgen de codes het voorvoegsel `fallback_`.

### Overige endpoints

- `GET /health` (open): alleen `{"status":"ok"}`.
- `GET /v1/models` (met token): toegestane, beschikbare modellen met `rank_reason`.
- `GET /v1/admin/status` (met token; als `ADMIN_TOKEN` gezet is óók header `X-Admin-Token`, anders 403). Antwoord met `Cache-Control: no-store`:
  - `catalog`: `state` (`not_loaded`, `ok`, `stale`, `error`), `fetched_at`, `last_error(_at)`, beschikbare modellen met reden en outputlimiet, allowlist-ID's die upstream ontbreken, standaardmodel;
  - `allowlist`, `preference_order`, `default_model_config`, `task_preferences`, `output_limits`;
  - `pricing`: `price_sort`, of prijzen gebruikt worden, en bij `MODEL_PRICES` de `source`, `unit` en `checked_at`;
  - `included_models`: modellen, `set_by: administrator`, `checked_at`;
  - `fallback`: `enabled` + triggers; `limits`.

  Geen sleutels, tokens, provider-URL's of saldi.

## 8. Resterende risico's

Zie [UNVERIFIED.md](./UNVERIFIED.md). De belangrijkste:

1. Het echte gedrag bij onvoldoende tegoed is niet live getest.
2. Creditprijzen per model zijn niet machineleesbaar beschikbaar; `MODEL_PRICES` moet je zelf bijhouden.
3. Welke modellen voor jouw account inbegrepen zijn, is onbekend.
4. RouteLLM-URL, -sleutel en -model voor jouw account zijn nog niet ingevuld.
5. Model-ID's bij 1min.ai kunnen veranderen of verdwijnen.
