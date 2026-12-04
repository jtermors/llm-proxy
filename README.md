# LLM-router (1min.ai → Abacus RouteLLM)

Een minimale, veilige server-side proxy met een OpenAI-compatibel endpoint (`POST /v1/chat/completions`). De proxy stuurt verzoeken naar **1min.ai** en valt alleen terug op **Abacus RouteLLM** als je dat bewust aanzet en de fout aan een ingeschakelde trigger voldoet.

> Feiten over de API's, met de datum waarop ze gecontroleerd zijn, staan in [UNVERIFIED.md](./UNVERIFIED.md). Deze README beschrijft wat de **code** doet.

## 1. Architectuur

```
Client → Express (/v1/chat/completions)
  → helmet, rate limit, Bearer-token (PROXY_AUTH_TOKEN), Content-Type-controle, limiet op body-grootte (vóór het parsen)
  → validatie (messages ≤ 200, role, content, model, max_tokens, n=1, stream)
  → model-resolver: GET /models (gecachet) ∩ MODEL_ALLOWLIST → selectievolgorde (zie §5)
  → 1min.ai (één poging, geen automatische retry)
      ↳ fout past bij een INGESCHAKELDE fallback-trigger + fallback aan → RouteLLM (één poging)
  → gestructureerde JSON-fout (geen stacktraces, geen upstream-details)
```

- 1min.ai basis-URL: `https://api.1min.ai/openai/v1` (vast in de code).
- Alleen velden uit een vaste lijst gaan naar de provider: `model, messages, max_tokens, temperature, top_p, stop, presence_penalty, frequency_penalty, user`. `n` > 1 wordt geweigerd. `max_tokens` wordt **altijd** meegestuurd en begrensd op `MAX_OUTPUT_TOKENS` (nooit samen met `max_completion_tokens`; 1min.ai weigert dat).
- API-sleutels komen alleen uit omgevingsvariabelen, nooit uit het verzoek van de client en nooit in logs of foutmeldingen.
- **Toegang:** alle `/v1/*`-endpoints vereisen `Authorization: Bearer <PROXY_AUTH_TOKEN>` (vergelijking in constante tijd). Alleen `GET /health` is open. De rate limit per IP is een extra rem en **geen** vervanging voor deze authenticatie.
- **Bereikbaarheid:** de server luistert standaard alleen op `127.0.0.1`. Het token is één gedeeld geheim, er is geen gebruikersbeheer en geen TLS. **Stel de proxy niet publiek open**. Voor externe toegang heb je een eigen beveiligde laag nodig (reverse proxy met TLS, firewall/VPN).

## 2. Installatie en geheimen

Vereist: Node.js 18.17 of hoger.

```bash
npm install
cp .env.example .env          # .env staat in .gitignore en .dockerignore
openssl rand -hex 32          # → waarde voor PROXY_AUTH_TOKEN
```

Vul in `.env` minimaal `ONEMIN_API_KEY`, `PROXY_AUTH_TOKEN` en `MODEL_ALLOWLIST` in.

- Zet sleutels **alleen** in `.env` of in de secret-store van je hostingomgeving. Zet ze nooit in code, in de repository of in clientcode.
- Voorbeeldwaarden uit `.env.example` (`your_...`, `your-org`, `<...>`, `changeme`, `xxx`) worden bij het opstarten **geweigerd**, ook als model-ID.
- De router laadt `.env` niet zelf. Gebruik `set -a; . ./.env; set +a` in je shell, of Docker Compose (die leest `.env` wel).

## 3. Configuratie

| Variabele | Standaard | Uitleg |
|-----------|-----------|--------|
| `ONEMIN_API_KEY` | — (vereist) | API-sleutel van 1min.ai |
| `PROXY_AUTH_TOKEN` | — (vereist) | Token dat clients als Bearer sturen. Minimaal 32 tekens en niet gelijk aan een providersleutel |
| `MODEL_ALLOWLIST` | — (vereist) | Model-ID's die gebruikt **mogen** worden, exact zoals in `npm run models`. Een model dat niet in deze lijst staat, wordt nooit gekozen, ook niet als het nieuw bij 1min.ai verschijnt |
| `MODEL_PREFERENCE_ORDER` | (leeg = allowlist-volgorde) | Handmatige prioriteit, een deelverzameling van de allowlist. Niet-genoemde allowlist-ID's komen erachter |
| `INCLUDED_MODELS` | (leeg) | Modellen die volgens **jouw accountvoorwaarden** inbegrepen/onbeperkt zijn (deelverzameling van de allowlist). Krijgen voorrang. Niet via de API te verifiëren; bij het opstarten volgt een waarschuwing |
| `DEFAULT_MODEL` | (leeg) | Vast standaardmodel (moet in de allowlist én in `/models` staan); overschrijft de berekende volgorde |
| `PRICE_SORT` | `false` | Rangschikken op geschatte kosten. Werkt alleen als **elk** beschikbaar model een input- én outputprijs in `/models` heeft |
| `PRICE_ESTIMATE_INPUT_TOKENS` | `1000` | Referentie-invoer voor de kostenschatting bij `PRICE_SORT` |
| `MAX_OUTPUT_TOKENS` | `1024` | Server-side bovengrens voor `max_tokens` (16–32768; 32768 is de gedocumenteerde 1min.ai-grens) |
| `ROUTELLM_ENABLED` / `FALLBACK_ENABLED` | `false` | Zet de RouteLLM-fallback aan (de twee namen werken hetzelfde) |
| `ROUTELLM_API_KEY` | — | Verplicht als fallback aanstaat |
| `ROUTELLM_BASE_URL` | placeholder | https-URL van RouteLLM voor jouw account |
| `ROUTELLM_MODEL` | placeholder | Model-ID voor de fallback, uit `GET <base>/models` |
| `FALLBACK_TRIGGERS` | `insufficient_quota` | Welke fouten de fallback mogen starten (zie §6) |
| `MODEL_CACHE_TTL_SECONDS` | `300` | Hoe lang de modellijst in de cache blijft |
| `MAX_REQUEST_BODY_BYTES` | `65536` | Maximale grootte van de request body (bij overschrijding: 413) |
| `REQUEST_TIMEOUT_MS` | `30000` | Time-out per aanroep naar een provider |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | Bind-adres en poort |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` of `silent` |
| `SHOW_COST_WARNING` | `true` | Waarschuwing bij het opstarten dat de fallback extra kosten geeft |
| `RATE_LIMIT_PER_MINUTE` | `60` | Maximaal aantal verzoeken per minuut per IP (`0` = uit) |
| `TRUST_PROXY` | `false` | Express-instelling `trust proxy`; alleen aanzetten achter een eigen reverse proxy |

Bij een ongeldige configuratie stopt de router direct met een lijst van problemen. Dat gebeurt bijvoorbeeld bij voorbeeldwaarden, `MODEL_PREFERENCE_ORDER`/`INCLUDED_MODELS`/`DEFAULT_MODEL` buiten de allowlist, een onbekende `FALLBACK_TRIGGERS`-waarde of een `MAX_OUTPUT_TOKENS` buiten het bereik.

## 4. Starten

```bash
set -a; . ./.env; set +a
npm run dev                  # ontwikkeling (ts-node)
npm run build && npm start   # productie (dist/)
npm test                     # tests (Jest, alle HTTP-aanroepen gemockt, geen betaalde aanvragen)
npm run -s models            # diagnose: toont modellen + aanwezige prijsvelden (zie §5)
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

## 5. Modelselectie: hoe "goedkoopste" wordt bepaald

### Diagnose (veilig)

```bash
set -a; . ./.env; set +a
npm run -s models
```

Dit doet één gratis leesverzoek (`GET /models`). De uitvoer bevat:

- alle model-ID's;
- `fields_seen`: alleen de **namen** van de velden die de API teruggeeft;
- per model eventuele prijsvelden en de geparste input-/outputprijs;
- `allowlist_check` met `usable` / `not_found`.

De sleutel en promptinhoud worden nooit getoond. Er wordt geen chataanvraag gedaan.

### Selectievolgorde (alleen modellen in `/models` ∩ `MODEL_ALLOWLIST`)

1. **`INCLUDED_MODELS`**, in handmatige volgorde, met reden `included_admin_verified`. Vul dit alleen in als je accountvoorwaarden voor dat specifieke model bevestigen dat het inbegrepen of onbeperkt is. **Noem een model nooit "onbeperkt" op basis van marketingtekst.** 1min.ai gebruikt "unlimited" ook als marketingterm, terwijl het gebruik in credits wordt afgerekend (zie UNVERIFIED.md).
2. **Geschatte kosten** (`PRICE_SORT=true`), met reden `price_estimate`. De schatting per model is `inputprijs × PRICE_ESTIMATE_INPUT_TOKENS + outputprijs × MAX_OUTPUT_TOKENS`, oplopend gesorteerd. Dit gebeurt **alleen** als elk overgebleven model beide prijzen heeft. Zodra er één ontbreekt, valt de router terug op stap 3 en logt hij een waarschuwing.
3. **Handmatige voorkeur**, met reden `admin_preference_order`: eerst `MODEL_PREFERENCE_ORDER`, daarna de rest van de allowlist. Dit is **jouw keuze en geen bewezen "goedkoopste"**.

`DEFAULT_MODEL` overschrijft het standaardmodel (`default_model_config`). Vraagt een client expliciet om een toegestaan model, dan wordt dat gebruikt (`client_requested`).

**Huidige situatie (gecontroleerd op 5-12-2026):** 1min.ai `/models` bevat alleen `id, object, created, owned_by` en **geen prijzen**. In de praktijk geldt dus stap 3. `PRICE_SORT=true` heeft geen effect; dat staat in de log en in de uitvoer van `npm run models`.

### Allowlist en prioriteit bijwerken

1. Draai `npm run -s models` en kies ID's letterlijk uit de lijst. Ga niet uit van oude namen als `deepseek-chat`, `deepseek-coder` of `qwen-turbo`.
2. Pas `MODEL_ALLOWLIST` aan (wat mag) en `MODEL_PREFERENCE_ORDER` (in welke volgorde).
3. Herstart de router. De logregel `Modellijst bijgewerkt` toont `available`, `in_allowlist_not_in_api`, `ordering` en per model de `ranking`-reden. `GET /v1/models` (met token) toont hetzelfde, met `rank_reason`, `default_model`, `default_reason` en `ordering`.

## 6. Kosten, fallback en limieten

### Kosten (volgens de 1min.ai-docs, zie UNVERIFIED.md)

- Per aanvraag reserveert 1min.ai credits voor de geschatte input + **het maximale aantal outputtokens**. Afgerekend wordt het werkelijke gebruik. Een lagere `MAX_OUTPUT_TOKENS` verkleint dus de reservering.
- **Redeneertokens tellen als output en worden gefactureerd.** `glm-5.3-flash` en `deepseek-flash` redeneren altijd. Met een te lage limiet krijg je een leeg of afgekapt antwoord (`finish_reason: "length"`) dat **wel** betaald wordt. Live voorbeeld: "Zeg alleen: hallo" kostte 80 outputtokens, waarvan 77 redeneertokens. Daarom staat de standaard op 1024 en volgt er een opstartwaarschuwing onder 256.
- De respons bevat tokens, geen credits. Een echte creditprijs per aanvraag is via de API niet te berekenen.

### Logging per aanvraag (zonder prompt, antwoord of sleutels)

Per aanvraag worden gelogd:

- `request_id`, `provider`, `model`, `selection_reason`, `max_tokens`;
- `finish_reason` en `usage` (`prompt_tokens`, `completion_tokens`, `total_tokens`, `reasoning_tokens`);
- bij een fout: `upstream_status`, `upstream_error_code`, `error_category`, `fallback_trigger`, `fallback_eligible`.

Bij `finish_reason=length` volgt een waarschuwing. Response-headers: `X-Router-Provider`, `X-Router-Model`, `X-Router-Selection`, `X-Router-Finish-Reason` en `X-Request-Id`.

### Fallback naar RouteLLM

- Staat standaard **uit**. Hij is alleen actief met `ROUTELLM_ENABLED=true` plus een geldige `ROUTELLM_API_KEY`, `ROUTELLM_BASE_URL` en `ROUTELLM_MODEL`.
- **Elke fallback is een tweede betaalde aanvraag** (bij Abacus). Er is maximaal één fallback en nooit een retry bij dezelfde provider.
- `FALLBACK_TRIGGERS` bepaalt wanneer de fallback mag starten:

  | Trigger | Wanneer | Status |
  |---|---|---|
  | `insufficient_quota` (standaard) | HTTP 429 met `error.code = "insufficient_quota"` | gedocumenteerd door 1min.ai, niet live getest |
  | `http_402` | HTTP 402 | **niet** gedocumenteerd |
  | `quota_text_429` | HTTP 429 met tekst als credit/quota/balance, zonder code | **niet** gedocumenteerd |
  | `gateway_5xx` | HTTP 502/503/504 | **niet** gedocumenteerd; onbekend of de eerste aanvraag al is gefactureerd |

- **Nooit** fallback, ook niet met alle triggers aan:
  - 400 (ongeldige aanvraag, niet-ondersteund veld), 401, 403, 404 (`model_not_found`), 422, andere 4xx, 500;
  - een gewone 429 (rate limit);
  - time-out, netwerkfout, ongeldige JSON of een 2xx zonder `choices`;
  - een afgebroken antwoord.

  Bij een time-out of afgebroken antwoord kan de eerste aanvraag al verwerkt en gefactureerd zijn.

### Limieten

- `stream: true` → **501** `streaming_not_implemented`. Een niet-booleaanse `stream` → 400. Na een afgebroken antwoord wordt nooit opnieuw geprobeerd bij een andere provider.
- Maximaal 200 berichten per aanvraag (de 1min.ai-grens). 1min.ai documenteert daarnaast een maximum van 100.000 tekens; dat controleert de router niet apart, want daar zorgt `MAX_REQUEST_BODY_BYTES` (standaard 64 KB) al eerder voor.
- 1min.ai weigert volgens de docs `temperature`, `top_p`, `stop`, `frequency_penalty` en `presence_penalty` bij DeepSeek, GLM en OpenAI-redeneermodellen (HTTP 400). De router geeft die velden door als de client ze stuurt. De 400 wordt dan `upstream_rejected_request`, zonder fallback. **Laat die velden weg bij die modellen.**
- 1min.ai rate limit: 60 req/min per gebruiker op de compatibele API (docs). De rate limit van de router staat per IP standaard op 60/min.

## 7. API-gebruik

```bash
curl -s http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer $PROXY_AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"Hallo!"}],"max_tokens":400}'
```

- Zonder `model` gebruikt de router het eerste model uit de selectievolgorde (§5).
- Fouten hebben deze vorm: `{"error":{"message":"…","type":"…","code":"…","request_id":"…"}}`.
- Belangrijke codes:
  - `model_not_allowed` (400), `invalid_request` (400), `upstream_rejected_request` (400/422);
  - `unsupported_media_type` (415), `payload_too_large` (413);
  - `insufficient_credits` (402), `rate_limited` (429);
  - `upstream_auth_error` (502), `upstream_network_error` (502), `invalid_upstream_response` (502);
  - `upstream_timeout` (504), `provider_unavailable` (503), `streaming_not_implemented` (501);
  - bij een mislukte fallback krijgen de codes het voorvoegsel `fallback_`.
- Overige endpoints: `GET /health` (open) en `GET /v1/models` (met token).

## 8. Resterende risico's

Zie [UNVERIFIED.md](./UNVERIFIED.md). De belangrijkste:

1. Het echte gedrag bij onvoldoende tegoed is niet live getest.
2. Creditprijzen per model zijn niet machineleesbaar beschikbaar.
3. Welke modellen voor jouw account inbegrepen of onbeperkt zijn, is onbekend.
4. RouteLLM-URL, -sleutel en -model voor jouw account zijn nog niet ingevuld.
5. Model-ID's bij 1min.ai kunnen veranderen of verdwijnen.
