// Entry point: validate config → discover models → start server → graceful shutdown.
import { ConfigError, LOW_OUTPUT_TOKENS_WARNING, VERIFIED_FALLBACK_TRIGGERS, loadConfig } from './config';
import { createLogger } from './logger';
import { ModelResolver } from './modelResolver';
import { createProviderRegistry } from './providers/registry';
import { createApp } from './server';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    const problems = e instanceof ConfigError ? e.problems : ['onbekende configuratiefout'];
    process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level: 'error', msg: 'Configuratie ongeldig, router stopt', problems })}\n`);
    process.exit(1);
  }

  const logger = createLogger(config.logLevel, [config.onemin.apiKey, config.routellm.apiKey, config.proxyAuthToken, config.adminToken]);
  const { primary, fallback } = createProviderRegistry(config);
  const resolver = new ModelResolver(config, logger, primary);

  if (fallback && config.showCostWarning) {
    logger.warn('LET OP: RouteLLM-fallback staat aan. Elke fallback-aanvraag kan extra kosten veroorzaken bij Abacus AI.', {
      routellm_model: config.routellm.model,
    });
  }
  if (!fallback) logger.info('RouteLLM-fallback staat uit');
  if (fallback) {
    const unverified = config.fallbackTriggers.filter((t) => !VERIFIED_FALLBACK_TRIGGERS.includes(t));
    logger.info('Fallback-triggers', { triggers: config.fallbackTriggers });
    if (unverified.length > 0) {
      logger.warn('LET OP: niet-gedocumenteerde fallback-triggers staan aan. Als de eerste aanvraag toch is verwerkt, betaal je dubbel (1min.ai én RouteLLM).', { unverified });
    }
  }
  if (config.maxOutputTokens < LOW_OUTPUT_TOKENS_WARNING) {
    logger.warn('MAX_OUTPUT_TOKENS is laag: redeneermodellen kunnen lege of afgekapte (wel gefactureerde) antwoorden geven', {
      max_output_tokens: config.maxOutputTokens,
    });
  }
  if (config.includedModels.length > 0) {
    logger.warn('INCLUDED_MODELS is ingesteld: deze modellen krijgen voorrang op basis van JOUW verklaring dat ze inbegrepen/onbeperkt zijn. De 1min.ai-API kan dit niet bevestigen.', {
      included_models: config.includedModels, checked_at: config.includedModelsCheckedAt,
    });
  }
  if (config.priceSort && !config.verifiedPrices) {
    logger.warn('PRICE_SORT=true maar MODEL_PRICES ontbreekt: er wordt niet op prijs gesorteerd');
  }

  try {
    await resolver.refresh();
  } catch (e) {
    // Do not crash: discovery is retried on the next request.
    logger.warn('Modellen ophalen bij opstarten mislukt; wordt opnieuw geprobeerd bij de eerste aanvraag', { error: (e as Error).message });
  }

  const app = createApp({ config, logger, resolver, primary, fallback });
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(config.host);
  if (!loopback) {
    logger.warn('Router luistert op een niet-lokaal adres. Zet hem alleen achter een eigen beveiligde laag (TLS/firewall); stel hem niet publiek open.', { host: config.host });
  }
  const server = app.listen(config.port, config.host, () =>
    logger.info('LLM-router gestart', {
      host: config.host, port: config.port, fallback_enabled: !!fallback, price_sort: config.priceSort, max_output_tokens: config.maxOutputTokens,
    }),
  );
  server.requestTimeout = config.requestTimeoutMs * 2 + 5_000;

  const shutdown = (signal: string): void => {
    logger.info('Afsluiten gestart', { signal });
    server.close(() => {
      logger.info('Router netjes afgesloten');
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (r) => logger.error('Onafgehandelde promise-rejectie', { error: (r as Error)?.name }));
}

void main();
