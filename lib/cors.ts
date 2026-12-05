// CORS handling for the Next.js routes, mirroring the Express server: OFF unless CORS_ORIGINS lists exact origins.
// Only an origin present in the allowlist ever receives Access-Control-* headers; otherwise nothing is added and
// behaviour is unchanged. This never relaxes same-origin defaults for unknown origins.
import type { Config } from '../src/config';

const EXPOSE_HEADERS = [
  'X-Request-Id',
  'X-Router-Provider',
  'X-Router-Model',
  'X-Router-Selection',
  'X-Router-Reason',
  'X-Router-Fallback',
  'X-Router-Fallback-Reason',
  'X-Router-Finish-Reason',
  'X-Router-Warning',
  'X-Router-Stripped-Params',
  'X-Router-Auto',
  'X-Router-Task',
  'X-Router-Task-Source',
].join(', ');

/** Returns the CORS headers to merge into a response, or an empty object when the origin is not allowlisted. */
export function corsHeaders(request: Request, config: Config): Record<string, string> {
  const origin = request.headers.get('origin');
  if (!origin || !config.corsOrigins.includes(origin)) return {};
  return {
    Vary: 'Origin',
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Expose-Headers': EXPOSE_HEADERS,
  };
}

/** Builds the preflight (OPTIONS) response. Allowlisted origins get full CORS; others get a bare 204. */
export function preflightResponse(request: Request, config: Config): Response {
  const origin = request.headers.get('origin');
  if (!origin || !config.corsOrigins.includes(origin)) return new Response(null, { status: 204 });
  return new Response(null, {
    status: 204,
    headers: {
      Vary: 'Origin',
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Router-Task, X-Admin-Token',
      'Access-Control-Max-Age': '600',
    },
  });
}
