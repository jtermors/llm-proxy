# Niet-bevestigde API-gedragingen

Onderstaande punten zijn **niet** geverifieerd tegen de echte API's. De code vangt meerdere varianten op, maar controleer ze handmatig vóór productiegebruik.

| # | Gedrag | Huidige aanname in de code | Hoe verifiëren |
|---|--------|----------------------------|----------------|
| 1 | Exacte HTTP-status en foutbody bij "onvoldoende tegoed" op 1min.ai | 402 → fallback; 429 met `insufficient`/`credit`/`quota`/`balance` in de body → fallback; 403 → **geen** fallback | Gebruik een account met (bijna) nul tegoed en log status + body |
| 2 | Of `GET /models` prijsvelden teruggeeft, en in welke eenheid | Prijssortering staat **uit** (`PRICE_SORT=false`). Ook als het aanstaat, wordt er alleen gesorteerd als elk beschikbaar model een herkend prijsveld heeft (`pricing`, `input_cost_per_token`, `price`, `input_price`). Anders geldt de allowlist-volgorde, wat **niet** hetzelfde is als "goedkoopste" | `npm run models` → kijk naar `price_fields` en `parsed_input_cost` |
| 3 | Exacte Abacus RouteLLM basis-URL voor jouw organisatie | Placeholder `ROUTELLM_BASE_URL` (moet https zijn) | Abacus-dashboard / API-documentatie |
| 4 | Exact RouteLLM model-ID in jouw abonnement | Placeholder `ROUTELLM_MODEL` | Abacus RouteLLM-documentatie |
| 5 | SSE-streaming op het 1min.ai OpenAI-compatibele endpoint | Niet geïmplementeerd: `stream: true` → HTTP 501 | Testverzoek met `stream: true` en controleer op `data: [DONE]` |
| 6 | Formaat van rate-limit-headers op 1min.ai | Niet gebruikt | Inspecteer response-headers |
| 7 | Of `/models` contextvenstergroottes bevat | Niet gebruikt | Inspecteer `/models`-respons |
| 8 | Exacte model-ID's van GLM-5.3 Flash, DeepSeek en Qwen op 1min.ai | **Geen ingebouwde ID's.** `MODEL_ALLOWLIST` is verplicht en moet door jou worden ingevuld. ID's die niet in `/models` staan, worden nooit gebruikt (ook niet als `DEFAULT_MODEL`) | `npm run models`; neem de ID's letterlijk over |
| 9 | Formaat van de `GET /models`-respons van 1min.ai | Accepteert `{data:[…]}`, een kale array of `{models:[…]}`, met een `id`-veld per model. **Wel waargenomen (4-12-2026):** met een nep-sleutel gaf het endpoint HTTP 401, dus het bestaat en controleert de sleutel. De inhoud met een echte sleutel is niet gezien | `npm run models` met je echte sleutel |
| 10 | Of een netwerkfout (bijv. verbinding verbroken) betekent dat het verzoek niet is verwerkt | Conservatief: **geen** fallback (status onbekend) | Alleen relevant als je dit gedrag wilt versoepelen |
