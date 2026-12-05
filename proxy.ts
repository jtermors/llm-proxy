// proxy.ts — Vervangt middleware.ts in Next.js 16.
// Voegt beveiligingsheaders toe aan alle API-routes en regelt CORS centraal, zodat ook
// foutantwoorden (401, 400, 501, ...) CORS-headers krijgen voor toegestane origins.
// CORS staat UIT tenzij CORS_ORIGINS exacte origins bevat; onbekende origins krijgen niets.
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

const EXPOSE_HEADERS = [
  'X-Request-Id', 'X-Router-Provider', 'X-Router-Model', 'X-Router-Selection', 'X-Router-Reason',
  'X-Router-Fallback', 'X-Router-Fallback-Reason', 'X-Router-Finish-Reason', 'X-Router-Warning',
  'X-Router-Stripped-Params', 'X-Router-Auto', 'X-Router-Task', 'X-Router-Task-Source',
].join(', ');
const DEFAULT_ALLOW_HEADERS = 'Authorization, Content-Type, X-Router-Task, X-Admin-Token';

function allowedOrigin(request: NextRequest): string | null {
  const origin = request.headers.get('origin');
  if (!origin) return null;
  const list = (process.env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.includes(origin) ? origin : null;
}

// Alleen veilige header-namen weerspiegelen (tokens als header-NAAM, geen waarden).
function allowHeaders(request: NextRequest): string {
  const req = request.headers.get('access-control-request-headers');
  if (!req) return DEFAULT_ALLOW_HEADERS;
  const names = req.split(',').map((s) => s.trim()).filter((s) => /^[A-Za-z0-9-]{1,64}$/.test(s)).slice(0, 30);
  return names.length ? names.join(', ') : DEFAULT_ALLOW_HEADERS;
}

export function proxy(request: NextRequest) {
  const origin = allowedOrigin(request);

  if (request.method === 'OPTIONS') {
    const headers: Record<string, string> = { Vary: 'Origin' };
    if (origin) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
      headers['Access-Control-Allow-Headers'] = allowHeaders(request);
      headers['Access-Control-Max-Age'] = '600';
    }
    return new NextResponse(null, { status: 204, headers });
  }

  // Host-root-paden intern doorsturen naar de echte API-routes (zie opmerking bij `config`).
  // OpenAI-clients die de basis-URL op de host-root zetten, sturen /v1/... en /health zonder /api.
  const { pathname } = request.nextUrl;
  const needsRewrite =
    (pathname === '/v1' || pathname.startsWith('/v1/') || pathname === '/health') &&
    !pathname.startsWith('/api/');

  const response = needsRewrite
    ? NextResponse.rewrite(new URL('/api' + pathname + request.nextUrl.search, request.url))
    : NextResponse.next();
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('Referrer-Policy', 'no-referrer');
  if (origin) {
    response.headers.set('Vary', 'Origin');
    response.headers.set('Access-Control-Allow-Origin', origin);
    response.headers.set('Access-Control-Expose-Headers', EXPOSE_HEADERS);
  }
  response.headers.delete('X-Powered-By');
  return response;
}

// Ook de host-root-paden (/v1/*, /health) worden gematcht, zodat de proxy ze intern kan doorsturen
// naar /api/* en tegelijk CORS/security-headers en de OPTIONS-preflight erop kan toepassen.
export const config = {
  matcher: ['/api/:path*', '/v1/:path*', '/health'],
};
