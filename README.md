# LLM-router (1min.ai → Abacus RouteLLM)

Een minimale, veilige server-side proxy met een OpenAI-compatibel endpoint (`POST /v1/chat/completions`). De proxy stuurt verzoeken naar **1min.ai** en valt, als je dat aanzet, terug op **Abacus RouteLLM**.

## 1. Architectuur & aannames

```
Client → Express (/v1/chat/completions)
  → helmet, rate limit, Content-Type-controle, limiet op body-grootte (vóór het parsen)
  → validatie (messages, role, content, model, max_tokens)
  → model-resolver: GET /models (gecachet) ∩ MODEL_ALLOWLIST
  → 1min.ai (één poging, geen automatische retry)
      ↳ fout die in aanmerking komt + fallback aan → RouteLLM (één poging)
  → gestructureerde JSON-fout (geen stacktraces, geen upstream-details)
```

- 1min.ai basis-URL: `https://api.1min.ai/openai/v1` (bevestigd)
- Fallback **alleen** bij: HTTP 402, HTTP 429 met `insufficient`/`credit`/`quota`/`balance` in de body, en HTTP 502/503/504.
- **Geen** fallback bij: 400, 401, 403, 422, andere 4xx, 500, time-outs (het verzoek is mogelijk al verwerkt en gefactureerd), netwerkfouten, ongeldige 2xx-antwoorden en onvolledige streams.
- Alleen de velden uit een vaste lijst gaan door naar de provider: `model, messages, max_tokens, temperature, top_p, stop, presence_penalty, frequency_penalty, user`. `n` > 1 wordt geweigerd.
- API-sleutels komen alleen uit omgevingsvariabelen, nooit uit het verzoek van de client.
- **Toegang:** alle `/v1/*`-endpoints vereisen `Authorization: Bearer <PROXY_AUTH_TOKEN>` (vergelijking in constante tijd). Alleen `GET /health` is open.
- **Bereikbaarheid:** de server luistert standaard alleen op `127.0.0.1`. Het token is één gedeeld geheim, geen gebruikersbeheer en geen TLS. **Stel de proxy niet publiek open.** Wil je hem extern bereikbaar maken, zet er dan een eigen beveiligde laag voor (reverse proxy met TLS, firewall/VPN).
- **Modelkeuze:** er is **geen ingebouwde lijst** met model-ID's. Jij stelt `MODEL_ALLOWLIST` in op basis van `npm run models`. Een model wordt alleen gebruikt als het zowel in de allowlist staat als in de actuele `GET /models` van 1min.ai.
- **Volgorde ≠ prijs:** standaard bepaalt de volgorde van de allowlist welk model eerst komt. Dat is **jouw prioriteit en niet automatisch de goedkoopste**. Sorteren op prijs gebeurt alleen met `PRICE_SORT=true`, en alleen als **elk** beschikbaar model een prijsveld in `/models` heeft. Of 1min.ai zulke velden levert, is niet bevestigd.

## 2. Installatie

Vereist: Node.js 18.17 of hoger.

```bash
npm install
cp .env.example .env   # vul daarna je echte sleutels in .env in
```

Voorbeeldwaarden uit `.env.example` (`your_...`, `your-org`) worden bij het opstarten **geweigerd**.

## 3. Configuratie

| Variabele | Standaard | Uitleg |
|-----------|-----------|--------|
| `ONEMIN_API_KEY` | — (vereist) | API-sleutel van 1min.ai |
| `ROUTELLM_ENABLED` / `FALLBACK_ENABLED` | `false` | Zet de RouteLLM-fallback aan (de twee namen werken hetzelfde) |
| `ROUTELLM_API_KEY` | — | Verplicht als fallback aanstaat |
| `ROUTELLM_BASE_URL` | placeholder | https-URL van RouteLLM voor jouw organisatie (**verifiëren**) |
| `ROUTELLM_MODEL` | placeholder | Model-ID voor de fallback (**verifiëren**) |
| `PROXY_AUTH_TOKEN` | — (vereist) | Token dat clients als Bearer sturen. Minimaal 32 tekens en niet gelijk aan een providersleutel (`openssl rand -hex 32`) |
| `HOST` | `127.0.0.1` | Bind-adres. Alleen `0.0.0.0` gebruiken achter een eigen beveiligde laag (in Docker is dit nodig, zie hieronder) |
| `MODEL_ALLOWLIST` | — (vereist) | Model-ID's uit `npm run models`, in jouw voorkeursvolgorde. Geldig formaat: letters, cijfers en `._:/-` |
| `DEFAULT_MODEL` | (leeg) | Voorkeursmodel; anders het eerste beschikbare model |
| `PRICE_SORT` | `false` | Sorteren op prijs uit `/models`. Werkt alleen als elk beschikbaar model een prijs heeft; anders blijft de allowlist-volgorde gelden en volgt er een waarschuwing in de log |
| `MAX_OUTPUT_TOKENS` | `2048` | Maximum voor `max_tokens` (wordt altijd meegestuurd) |
| `MODEL_CACHE_TTL_SECONDS` | `300` | Hoe lang de modellijst in de cache blijft |
| `MAX_REQUEST_BODY_BYTES` | `65536` | Maximale grootte van de request body (bij overschrijding: 413) |
| `REQUEST_TIMEOUT_MS` | `30000` | Time-out per aanroep naar een provider |
| `PORT` | `3000` | Poort van de server |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` of `silent` |
| `SHOW_COST_WARNING` | `true` | Waarschuwing bij het opstarten dat de fallback extra kosten geeft |
| `RATE_LIMIT_PER_MINUTE` | `60` | Maximaal aantal verzoeken per minuut per IP (`0` = uit) |
| `TRUST_PROXY` | `false` | Express-instelling `trust proxy`. Zet dit alleen aan achter een eigen reverse proxy |

## 4. Starten

```bash
npm run dev               # ontwikkeling (ts-node)
npm run build && npm start  # productie (dist/)
npm test                  # tests (Jest, met gemockte HTTP-aanroepen)
```

Volgorde bij het opstarten: configuratie controleren (bij een fout stopt de router direct) → modellen ophalen → server starten. Als het ophalen van de modellen mislukt, start de server toch en probeert hij het opnieuw bij de eerste aanvraag. Bij SIGTERM/SIGINT sluit de server netjes af.

### Docker

```bash
cp .env.example .env      # vul echte sleutels in; .env staat in .gitignore en .dockerignore
docker compose up -d --build
curl http://localhost:3000/health
docker compose down
```

De image draait als niet-root gebruiker met een alleen-lezen bestandssysteem. Sleutels komen uitsluitend via `.env` binnen en zitten nooit in de image. In de container luistert de server op `0.0.0.0`, maar `docker-compose.yml` koppelt de poort alleen aan `127.0.0.1` van de host. Zo is hij van buitenaf niet bereikbaar.

Modellijst bekijken in de container: `docker compose run --rm llm-router node dist/listModels.js`

### CI (GitHub Actions)

`.github/workflows/ci.yml` draait bij elke push en pull request op `main`:

1. `npm ci` → typecheck → tests → build (zonder echte API-sleutels; alle tests gebruiken nagebootste HTTP).
2. Docker-image bouwen. Bij een push naar `main` of een tag `vX.Y.Z` wordt het image gepubliceerd naar `ghcr.io/<eigenaar>/<repo>` met de ingebouwde `GITHUB_TOKEN`. Pull requests bouwen alleen en pushen niet.

Er zijn geen extra GitHub-secrets nodig. Het gepubliceerde package is standaard privé; zichtbaarheid pas je aan via GitHub → Packages.

## 5. Modellen bijwerken

1. **Bekijk wat 1min.ai nu echt aanbiedt** (één leesverzoek, de sleutel wordt niet getoond):
   ```bash
   set -a; . ./.env; set +a     # laadt .env in deze shell
   npm run models
   ```
   Je krijgt alle model-ID's te zien. Per model staat erbij welke prijsvelden (indien aanwezig) in de respons zitten. Als `MODEL_ALLOWLIST` al gevuld is, zie je ook welke ID's `usable` zijn en welke `not_found`.
2. **Zet de gewenste ID's in `MODEL_ALLOWLIST`**, exact gespeld zoals ze in de lijst staan, in je eigen voorkeursvolgorde. Zoek GLM-, DeepSeek- en Qwen-modellen in de lijst. Ga niet uit van namen als `deepseek-chat` of `qwen-turbo` zonder dat ze in de lijst staan.
3. **Herstart de router.** In de logregel `Modellijst bijgewerkt` zie je:
   - `available`: modellen die zowel in de allowlist als in `/models` staan;
   - `in_allowlist_not_in_api`: ID's die niet zijn gevonden. Die worden nooit gebruikt;
   - `sorting`: `prijs` (alleen met `PRICE_SORT=true` en volledige prijsinformatie) of `volgorde allowlist = beheerdersprioriteit (niet per se de goedkoopste)`.

Met `GET /v1/models` (met token) zie je welke modellen op dit moment toegestaan zijn, plus `ordering`.

Let bij `PRICE_SORT=true` op het volgende: de router vergelijkt de ruwe getallen uit `/models`. De eenheid (per token, per 1K, credits) is niet bevestigd. Controleer dat handmatig in de uitvoer van `npm run models` voordat je dit aanzet.

## 6. Kostenwaarschuwingen

- **Een fallback kost extra.** Elke aanvraag die naar RouteLLM gaat, wordt apart gefactureerd door Abacus AI.
- **Geen automatische retry.** Er komt nooit een tweede poging bij dezelfde provider.
- **Time-out = geen fallback.** Het oorspronkelijke verzoek kan al gefactureerd zijn. Een fallback zou de kosten dan verdubbelen.
- `max_tokens` wordt altijd begrensd op `MAX_OUTPUT_TOKENS`.

## 7. API-gebruik

```bash
curl -s http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer $PROXY_AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"<ID uit je allowlist>","messages":[{"role":"user","content":"Hallo!"}],"max_tokens":256}'
```

- Bij succes krijg je het OpenAI-compatibele antwoord terug, plus de headers `X-Router-Provider` (`onemin` of `routellm`) en `X-Request-Id`.
- Fouten hebben deze vorm: `{"error":{"message":"…","type":"…","code":"…","request_id":"…"}}`.
- Belangrijke codes: `model_not_allowed` (400), `invalid_request` (400), `unsupported_media_type` (415), `payload_too_large` (413), `insufficient_credits` (402), `upstream_timeout` (504), `provider_unavailable` (503), `streaming_not_implemented` (501).
- `stream: true` wordt voorlopig geweigerd met **501**.
- Overige endpoints: `GET /health` en `GET /v1/models`.

## 8. Niet-bevestigde API-gedragingen (handmatig verifiëren)

Zie [UNVERIFIED.md](./UNVERIFIED.md) voor de details. Kort samengevat:
1. De exacte HTTP-status en foutbody bij "onvoldoende tegoed" op 1min.ai
2. Of `GET /models` prijsvelden teruggeeft
3. De exacte RouteLLM basis-URL voor jouw organisatie
4. Het exacte RouteLLM model-ID in jouw abonnement
5. Of het 1min.ai-endpoint SSE-streaming ondersteunt
6. Het formaat van de rate-limit-headers op 1min.ai
7. Of `/models` contextvenstergroottes bevat
8. De exacte model-ID-string van GLM-5.3 Flash op 1min.ai
