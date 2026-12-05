# Architectuur & Implementatieplan: `llm-proxy` v2 (VPS, OpenRouter & SearXNG Search)

Dit document bevat de volledige technische specificatie en implementatiestappen om de bestaande `jtermors/llm-proxy` uit te breiden voor deployment op een eigen VPS, waarbij dure Abacus RouteLLM-fallbacks worden vervangen door OpenRouter en lokale **Web Search** en **Deep Search** worden toegevoegd via SearXNG.

---

## 1. Doelstellingen & Architectuurwijzigingen

1. **Vervanging van Abacus RouteLLM door OpenRouter:** Kostenbeheersing door gebruik te maken van OpenRouter (`https://openrouter.ai/api/v1`) als primaire/fallback provider naast `1min.ai`.
2. **Zelf-gehoste Web Search & Deep Search op de VPS:** Gebruik van een interne **SearXNG**-container (zonder externe zoek-API-kosten) gecombineerd met `@mozilla/readability` en `jsdom` voor het opschonen van volledige webpagina's.
3. **VPS Deployment met Docker & Caddy:** Volledig geïsoleerde Docker Compose-setup met automatische TLS/HTTPS via Caddy.
4. **Bugfixes voor Redeneermodellen & Time-outs:** Verhogen van `REQUEST_TIMEOUT_MS` naar `90000` en `MAX_OUTPUT_TOKENS` naar `4096` om lege antwoorden (`empty_content`) bij redeneermodellen (`glm-5.3-flash`, `deepseek-flash`) en afgebroken deep searches te voorkomen.

### Systeemoverzicht (Dataflow)
```text
Client (POST /v1/chat/completions + Header: X-Router-Search: web | deep)
  │
  ▼
Caddy (TLS / HTTPS Reverse Proxy)
  │
  ▼
llm-router (Express / Node.js)
  ├──► [Optioneel: X-Router-Search actief]
  │      ├──► SearXNG (http://searxng:8080/search?format=json)
  │      └──► (Bij 'deep') Parallelle fetch + @mozilla/readability HTML-parser
  │      └──► Injectie van broncontext als 'system'-bericht in messages[]
  │
  ├──► Primaire Provider: 1min.ai (https://api.1min.ai/openai/v1)
  │      └──► Parameter-stripper (alleen actief voor provider === 'onemin')
  │
  └──► Fallback Provider: OpenRouter (https://openrouter.ai/api/v1)
```

---

## 2. Infrastructuur & Docker Compose Setup

### 2.1 `docker-compose.yml`
Vervang of breid de bestaande `docker-compose.yml` uit met `searxng` en `caddy`. SearXNG luistert uitsluitend op het interne Docker-netwerk `ai-net`.

```yaml
services:
  llm-router:
    build: .
    container_name: llm-router
    restart: unless-stopped
    env_file: .env
    expose:
      - "3000"
    depends_on:
      - searxng
    networks:
      - ai-net

  searxng:
    image: searxng/searxng:latest
    container_name: searxng
    restart: unless-stopped
    volumes:
      - ./searxng:/etc/searxng:rw
    environment:
      - SEARXNG_BASE_URL=http://searxng:8080/
    expose:
      - "8080"
    networks:
      - ai-net

  caddy:
    image: caddy:alpine
    container_name: caddy
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
    depends_on:
      - llm-router
    networks:
      - ai-net

networks:
  ai-net:
    driver: bridge

volumes:
  caddy_data:
```

### 2.2 `searxng/settings.yml`
Maak de directory `./searxng` aan en plaats onderstaande configuratie om JSON-output te activeren en rate-limiting op het interne netwerk uit te schakelen:

```yaml
use_default_settings: true

server:
  secret_key: "VERVANG_DIT_DOOR_EEN_LANGE_WILLEKEURIGE_HEX_STRING"
  limiter: false

search:
  formats:
    - html
    - json
  default_lang: "nl"
  engines:
    - name: duckduckgo
      disabled: false
    - name: brave
      disabled: false
    - name: startpage
      disabled: false
    - name: wikipedia
      disabled: false
```

### 2.3 `Caddyfile`
```caddyfile
api.jouwdomein.nl {
    reverse_proxy llm-router:3000
}
```

---

## 3. Codebase Aanpassingen

### 3.1 Dependencies installeren
Voeg HTML-parsing libraries toe aan `package.json`:
```bash
npm install @mozilla/readability jsdom
npm install -D @types/jsdom
```

### 3.2 Nieuwe Provider Adapter: `src/providers/openrouter.ts`
Implementeer de `LlmProvider`-interface voor OpenRouter ter vervanging van RouteLLM. Zorg dat de parameter-stripper voor `deepseek` en `glm` in `src/routes/completions.ts` **alleen** wordt toegepast wanneer `provider.name === 'onemin'`.

```typescript
import { LlmProvider, ChatCompletionRequest, ChatCompletionResponse } from './types';

export class OpenRouterProvider implements LlmProvider {
  name = 'openrouter';
  private apiKey: string;
  private baseUrl = 'https://openrouter.ai/api/v1';

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  async listModels() {
    const res = await fetch(`${this.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });
    if (!res.ok) throw new Error(`OpenRouter listModels failed: ${res.status}`);
    const data = await res.json();
    return data.data.map((m: any) => ({
      id: m.id,
      object: 'model',
      owned_by: 'openrouter',
      pricing: m.pricing,
    }));
  }

  modelCapabilities(_id: string) {
    return { unsupportedParams: [] };
  }

  async chatCompletion(req: ChatCompletionRequest): Promise<ChatCompletionResponse> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': process.env.APP_URL || 'https://localhost',
        'X-Title': 'llm-proxy',
      },
      body: JSON.stringify(req),
    });

    if (!res.ok) {
      const errBody = await res.text();
      throw { status: res.status, body: errBody };
    }

    return res.json();
  }

  classifyError(err: any, triggers: string[]) {
    const status = err?.status || 500;
    if (status === 401 || status === 403) {
      return { category: 'auth_config', allowFallback: false };
    }
    if (status === 402) {
      return { category: 'insufficient_credits', allowFallback: triggers.includes('http_402') };
    }
    if (status === 429) {
      return { category: 'rate_limited', allowFallback: triggers.includes('insufficient_quota') };
    }
    if (status >= 500) {
      return { category: 'provider_unavailable', allowFallback: triggers.includes('gateway_5xx') };
    }
    return { category: 'unknown', allowFallback: false };
  }
}
```

### 3.3 Search Module: `src/search/searxng.ts`
Deze module verzorgt zowel snelle snippets (`web`) als het parallel ophalen en opschonen van volledige webpagina's (`deep`).

```typescript
import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';

const SEARXNG_URL = process.env.SEARXNG_URL || 'http://searxng:8080';

export interface SearchResult {
  title: string;
  url: string;
  content: string;
}

export async function performWebSearch(query: string, limit = 5): Promise<SearchResult[]> {
  const url = `${SEARXNG_URL}/search?q=${encodeURIComponent(query)}&format=json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`SearXNG fout: ${res.status}`);

  const data = await res.json();
  return (data.results || []).slice(0, limit).map((r: any) => ({
    title: r.title || '',
    url: r.url || '',
    content: r.content || '',
  }));
}

async function fetchCleanPageText(url: string, maxChars = 5000): Promise<string> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);

    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; LLMProxyBot/1.0)' },
    });
    clearTimeout(timeout);

    if (!res.ok) return '';
    const html = await res.text();
    const dom = new JSDOM(html, { url });
    const reader = new Readability(dom.window.document);
    const article = reader.parse();

    const text = article?.textContent?.replace(/\s+/g, ' ').trim() || '';
    return text.slice(0, maxChars);
  } catch {
    return '';
  }
}

export async function buildSearchContext(
  userQuery: string,
  mode: 'web' | 'deep'
): Promise<string> {
  const results = await performWebSearch(userQuery, mode === 'deep' ? 5 : 4);
  if (results.length === 0) return '';

  if (mode === 'web') {
    const snippets = results
      .map((r, i) => `[${i + 1}] ${r.title} (${r.url})\nSamenvatting: ${r.content}`)
      .join('\n\n');
    return `Gebruik onderstaande actuele zoekresultaten om de vraag te beantwoorden. Vermeld bronnen met [nummer]:\n\n${snippets}`;
  }

  const pages = await Promise.all(
    results.map(async (r, i) => {
      const fullText = await fetchCleanPageText(r.url, 5000);
      const body = fullText || r.content;
      return `=== BRON [${i + 1}]: ${r.title} (${r.url}) ===\n${body}`;
    })
  );

  return `Je voert een diepgaand onderzoek uit. Analyseer onderstaande volledige bronteksten, vergelijk de feiten en schrijf een gestructureerd antwoord met bronvermelding [nummer]:\n\n${pages.join('\n\n')}`;
}
```

### 3.4 Integratie in `src/routes/completions.ts`
1. Valideer optionele header `X-Router-Search` (`web` of `deep`; bij een ongeldige waarde retourneer `400 invalid_search_mode`).
2. Haal bij een geldige header de laatste `user`-prompt op en roep `buildSearchContext(lastUserMsg, searchMode)` aan.
3. Voeg het resultaat vooraan in de `messages`-array toe als `{ role: 'system', content: searchContext }` (controleer dat het totaal aantal tekens onder de limiet van `100.000` blijft).
4. Voeg een response-header `X-Router-Search-Used: web | deep | none` toe voor transparantie en debugging.

---

## 4. Omgevingsvariabelen (`.env.example` & `.env`)

Voeg de volgende variabelen toe aan de configuratievalidatie en `.env`:

```env
# Providers
ONEMIN_API_KEY=jouw_1min_api_sleutel
OPENROUTER_API_KEY=sk-or-v1-jouw_openrouter_sleutel
FALLBACK_ENABLED=true
FALLBACK_TRIGGERS=insufficient_quota,http_402,gateway_5xx

# Zoekmachine (SearXNG)
SEARXNG_URL=http://searxng:8080

# Limieten & Timeouts (aangepast voor Deep Search & Redeneermodellen)
MAX_OUTPUT_TOKENS=4096
REQUEST_TIMEOUT_MS=90000
MAX_CONCURRENCY=8
RATE_LIMIT_PER_MINUTE=60

# Security & Netwerk
PROXY_AUTH_TOKEN=minimaal_32_tekens_willekeurig_hex
HOST=0.0.0.0
PORT=3000
```

---

## 5. Acceptatiecriteria & Testplan voor de Agent

De implementatie is geslaagd wanneer aan onderstaande eisen is voldaan:

1. **Unit & Integratietests (`npm test`):**
   - Gemockte tests voor `OpenRouterProvider` (inclusief foutclassificatie voor 401, 402, 429 en 5xx).
   - Gemockte tests voor `buildSearchContext` in zowel `web`- als `deep`-modus, inclusief afhandeling van onbereikbare externe URL's (timeouts/403).
   - Validatie dat `X-Router-Search` met een ongeldige waarde een HTTP `400` teruggeeft.
   - Verificatie dat parameter-stripping alleen plaatsvindt voor `onemin` en niet voor `openrouter`.
2. **Build & Smoke Test:**
   - `npm run build && npm run smoke:dist` slaagt foutloos zonder TypeScript-fouten.
3. **Docker Compose Verificatie:**
   - `docker compose config` valideert zonder waarschuwingen.
   - `llm-router`, `searxng` en `caddy` starten samen op binnen `ai-net`.
