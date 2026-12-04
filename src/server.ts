// Express app setup: security headers, rate limiting, content-type + size checks, routes, error handling.
import { createHash, timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { createCompletionsHandler, sendError, type CompletionsDeps } from './routes/completions';

export function createApp(deps: CompletionsDeps): express.Express {
  const { config, logger, resolver } = deps;
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use(helmet());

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
  const expectedDigest = createHash('sha256').update(config.proxyAuthToken).digest();
  app.use('/v1', (req: Request, res: Response, next: NextFunction) => {
    const header = req.get('authorization') ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    const given = createHash('sha256').update(match?.[1]?.trim() ?? '').digest();
    if (!match || !timingSafeEqual(given, expectedDigest)) {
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

  // Content-Type check runs before the body parser so non-JSON bodies are never read.
  const requireJson = (req: Request, res: Response, next: NextFunction): void => {
    if (!req.is('application/json')) {
      return sendError(res, 415, 'unsupported_media_type', "Content-Type moet 'application/json' zijn.");
    }
    next();
  };
  // express.json enforces the size limit while streaming (and via Content-Length) before parsing.
  const jsonParser = express.json({ limit: config.maxRequestBodyBytes, strict: true });

  app.post('/v1/chat/completions', requireJson, jsonParser, createCompletionsHandler(deps));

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
