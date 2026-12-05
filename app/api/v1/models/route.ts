// GET /api/v1/models — Lijst van beschikbare modellen. Vereist Bearer-token.

import { validateBearerToken, errorResponse } from '@/lib/auth';
import { getRouter } from '@/lib/router';
import { buildModelsResponse } from '@/src/routes/models';
import { checkRateLimit, clientKey } from '@/lib/rateLimit';
import { corsHeaders, preflightResponse } from '@/lib/cors';

export const dynamic = 'force-dynamic';

export async function OPTIONS(request: Request): Promise<Response> {
  try {
    return preflightResponse(request, getRouter().config);
  } catch {
    return new Response(null, { status: 204 });
  }
}

export async function GET(request: Request): Promise<Response> {
  let deps;
  try {
    deps = getRouter();
  } catch (e) {
    return errorResponse(500, 'config_error', 'De router kon niet worden geïnitialiseerd.');
  }

  const { config, resolver } = deps;

  if (!validateBearerToken(request.headers.get('authorization'), config.proxyAuthDigest)) {
    return errorResponse(401, 'unauthorized', 'Ontbrekend of ongeldig toegangstoken.');
  }

  const rl = checkRateLimit(clientKey(request, config.trustProxy), config.rateLimitPerMinute);
  if (!rl.allowed) {
    const res = errorResponse(429, 'router_rate_limited', 'Te veel verzoeken. Probeer het later opnieuw.');
    res.headers.set('Retry-After', String(rl.retryAfter));
    return res;
  }

  try {
    const r = await resolver.getModels();
    return new Response(JSON.stringify(buildModelsResponse(r, config)), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        ...corsHeaders(request, config),
      },
    });
  } catch {
    return errorResponse(503, 'models_unavailable', 'De lijst met beschikbare modellen kon niet worden opgehaald.');
  }
}
