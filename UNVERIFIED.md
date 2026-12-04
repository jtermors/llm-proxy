# Niet-bevestigde API-gedragingen

Onderstaande punten zijn **niet** geverifieerd tegen de echte API's. De code vangt meerdere varianten op, maar controleer ze handmatig vóór productiegebruik.

| # | Gedrag | Huidige aanname in de code | Hoe verifiëren |
|---|--------|----------------------------|----------------|
| 1 | Exacte HTTP-status en foutbody bij "onvoldoende tegoed" op 1min.ai | 402 → fallback; 429 met `insufficient`/`credit`/`quota`/`balance` in de body → fallback; 403 → **geen** fallback | Gebruik een account met (bijna) nul tegoed en log status + body |
| 2 | Of `GET /models` prijsvelden teruggeeft | Herkent `pricing` (getal of `{prompt,input,…}`), `input_cost_per_token`, `price`, `input_price`; anders allowlist-volgorde | `curl -H "Authorization: Bearer $KEY" https://api.1min.ai/openai/v1/models` |
| 3 | Exacte Abacus RouteLLM basis-URL voor jouw organisatie | Placeholder `ROUTELLM_BASE_URL` (moet https zijn) | Abacus-dashboard / API-documentatie |
| 4 | Exact RouteLLM model-ID in jouw abonnement | Placeholder `ROUTELLM_MODEL` | Abacus RouteLLM-documentatie |
| 5 | SSE-streaming op het 1min.ai OpenAI-compatibele endpoint | Niet geïmplementeerd: `stream: true` → HTTP 501 | Testverzoek met `stream: true` en controleer op `data: [DONE]` |
| 6 | Formaat van rate-limit-headers op 1min.ai | Niet gebruikt | Inspecteer response-headers |
| 7 | Of `/models` contextvenstergroottes bevat | Niet gebruikt | Inspecteer `/models`-respons |
| 8 | Exacte model-ID-string van GLM-5.3 Flash op 1min.ai | Kandidaat `glm-5-3-flash`; wordt alleen gebruikt als `/models` dit ID teruggeeft | Zoek in `/models`-respons; pas `MODEL_ALLOWLIST` aan |
| 9 | Of een netwerkfout (bijv. verbinding verbroken) betekent dat het verzoek niet is verwerkt | Conservatief: **geen** fallback (status onbekend) | Alleen relevant als je dit gedrag wilt versoepelen |
