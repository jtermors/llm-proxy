// Express app setup: security headers, rate limiting, content-type + size checks, routes, error handling.
import { createHash, timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import type { ModelResolver } from './modelResolver';
import { buildAdminStatus } from './routes/status';
import { createCompletionsHandler, sendError, type CompletionsDeps } from './routes/completions';

export interface AppDeps extends CompletionsDeps {
  resolver: Pick<ModelResolver, 'getModels' | 'getStatus'>;
}

function tokenMatches(given: string, expected: Buffer): boolean {
  return timingSafeEqual(createHash('sha256').update(given).digest(), expected);
}

export function createApp(deps: AppDeps): express.Express {
  const { config, logger, resolver } = deps;
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use(helmet());

  // CORS is off unless CORS_ORIGINS lists exact origins. Preflights are answered before auth.
  if (config.corsOrigins.length > 0) {
    app.use((req: Request, res: Response, next: NextFunction) => {
      const origin = req.get('origin');
      if (!origin || !config.corsOrigins.includes(origin)) return next();
      res.vary('Origin');
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id, X-Router-Provider, X-Router-Model, X-Router-Selection, X-Router-Fallback, X-Router-Fallback-Reason, X-Router-Finish-Reason, X-Router-Warning, X-Router-Stripped-Params');
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Router-Task, X-Admin-Token');
        res.setHeader('Access-Control-Max-Age', '600');
        return void res.status(204).end();
      }
      next();
    });
  }

  if (config.rateLimitPerMinute > 0) {
    app.use(
      rateLimit({
        windowMs: 60_000,
        limit: config.rateLimitPerMinute,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        handler: (_req, res) => sendError(res, 429, 'router_rate_limited', 'Te veel verzoeken. Probeer het later opnieuw.'),
      }),
    );
  }

  // Unauthenticated liveness probe; reveals nothing beyond "up".
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Everything under /v1 requires the proxy's own bearer token (constant-time comparison).
  app.use('/v1', (req: Request, res: Response, next: NextFunction) => {
    const header = req.get('authorization') ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match || !tokenMatches(match[1]?.trim() ?? '', config.proxyAuthDigest)) {
      logger.warn('Verzoek geweigerd: ontbrekend of ongeldig proxy-token', { path: req.path });
      res.set('WWW-Authenticate', 'Bearer');
      return sendError(res, 401, 'unauthorized', 'Ontbrekend of ongeldig toegangstoken.');
    }
    next();
  });

  app.get('/v1/models', async (_req, res) => {
    try {
      const r = await resolver.getModels();
      res.json({
        object: 'list',
        data: r.models.map((m) => ({ id: m.id, object: 'model', rank_reason: m.rankReason })),
        default_model: r.defaultModel,
        default_reason: r.defaultReason,
        ordering: r.ordering,
      });
    } catch {
      sendError(res, 503, 'models_unavailable', 'De lijst met beschikbare modellen kon niet worden opgehaald.');
    }
  });

  // Admin status: behind proxy auth, plus X-Admin-Token when ADMIN_TOKEN is configured. No secrets, no balances.
  app.get('/v1/admin/status', (req, res) => {
    if (config.adminTokenDigest && !tokenMatches(req.get('x-admin-token') ?? '', config.adminTokenDigest)) {
      logger.warn('Statusverzoek geweigerd: ontbrekend of ongeldig admin-token');
      return sendError(res, 403, 'forbidden', 'Ontbrekend of ongeldig admin-token.');
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildAdminStatus(config, resolver.getStatus(), !!deps.fallback));
  });

  // Concurrency limit for upstream calls: reject immediately when full (no queue, no hidden waiting).
  let inFlight = 0;
  const limitConcurrency = (_req: Request, res: Response, next: NextFunction): void => {
    if (inFlight >= config.maxConcurrency) {
      res.setHeader('Retry-After', '1');
      return sendError(res, 503, 'router_busy', 'De router verwerkt al het maximale aantal gelijktijdige verzoeken. Probeer het zo opnieuw.');
    }
    inFlight += 1;
    let released = false;
    const release = (): void => {
      if (!released) {
        released = true;
        inFlight -= 1;
      }
    };
    res.on('finish', release);
    res.on('close', release);
    next();
  };

  // Content-Type check runs before the body parser so non-JSON bodies are never read.
  const requireJson = (req: Request, res: Response, next: NextFunction): void => {
    if (!req.is('application/json')) {
      return sendError(res, 415, 'unsupported_media_type', "Content-Type moet 'application/json' zijn.");
    }
    next();
  };
  // express.json enforces the size limit while streaming (and via Content-Length) before parsing.
  const jsonParser = express.json({ limit: config.maxRequestBodyBytes, strict: true });

  app.post('/v1/chat/completions', limitConcurrency, requireJson, jsonParser, createCompletionsHandler(deps));

  app.use((_req, res) => sendError(res, 404, 'not_found', 'Endpoint niet gevonden.'));

  // Final error handler: never leaks stack traces or internal details.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const type = (err as { type?: string })?.type;
    if (res.headersSent) return;
    if (type === 'entity.too.large') {
      return sendError(res, 413, 'payload_too_large', `De request body is groter dan toegestaan (${config.maxRequestBodyBytes} bytes).`);
    }
    if (type === 'entity.parse.failed') return sendError(res, 400, 'invalid_json', 'De request body is geen geldige JSON.');
    if (type === 'encoding.unsupported' || type === 'charset.unsupported') {
      return sendError(res, 415, 'unsupported_encoding', 'Niet-ondersteunde codering van de request body.');
    }
    logger.error('Onverwachte serverfout', { error: (err as Error)?.name });
    sendError(res, 500, 'internal_error', 'Er is een interne fout opgetreden.');
  });

  return app;
}
