// Bearer-token-verificatie met constant-time vergelijking.
import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Controleert of het Authorization-header een geldig Bearer-token bevat
 * door de SHA-256 hash te vergelijken met de verwachte digest.
 * Constant-time om timing-aanvallen te voorkomen.
 */
export function validateBearerToken(
  authHeader: string | null | undefined,
  expectedDigest: Buffer,
): boolean {
  if (!authHeader) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  const token = match?.[1]?.trim();
  if (!token) return false;
  try {
    const givenDigest = createHash('sha256').update(token).digest();
    return timingSafeEqual(givenDigest, expectedDigest);
  } catch {
    return false;
  }
}

/** Bouwt een gestandaardiseerd foutantwoord (OpenAI-stijl, zonder stacktraces). */
export function errorResponse(
  status: number,
  code: string,
  message: string,
  requestId?: string,
): Response {
  return new Response(
    JSON.stringify({
      error: {
        message,
        type: status >= 500 ? 'server_error' : 'invalid_request_error',
        code,
        request_id: requestId,
      },
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/json',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      },
    },
  );
}

/** Voegt beveiligingsheaders toe aan een Response. */
export function withSecurityHeaders(res: Response, extra?: Record<string, string>): Response {
  const headers = new Headers(res.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Cache-Control', 'no-store');
  headers.set('Referrer-Policy', 'no-referrer');
  if (extra) {
    for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
