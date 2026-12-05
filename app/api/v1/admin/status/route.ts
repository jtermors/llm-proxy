// GET /api/v1/admin/status — Beheerdersstatus. Vereist Bearer-token (+ optioneel admin-token).

import { validateBearerToken, errorResponse } from '@/lib/auth';
import { getRouter } from '@/lib/router';
import { buildAdminStatus } from '@/src/routes/status';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  let deps;
  try {
    deps = getRouter();
  } catch {
    return errorResponse(500, 'config_error', 'De router kon niet worden geïnitialiseerd.');
  }

  const { config, logger, resolver, registry } = deps;

  if (!validateBearerToken(request.headers.get('authorization'), config.proxyAuthDigest)) {
    return errorResponse(401, 'unauthorized', 'Ontbrekend of ongeldig toegangstoken.');
  }

  if (config.adminTokenDigest) {
    if (!validateBearerToken(request.headers.get('x-admin-token'), config.adminTokenDigest)) {
      logger.warn('Statusverzoek geweigerd: ontbrekend of ongeldig admin-token');
      return errorResponse(403, 'forbidden', 'Ontbrekend of ongeldig admin-token.');
    }
  }

  const catalog = resolver.getStatus();
  const status = buildAdminStatus(config, catalog, !!registry?.fallback);

  return new Response(JSON.stringify(status), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
}
