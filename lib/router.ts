// Singleton: initialises config, logger, provider registry and model resolver once per process.
import { loadConfig, type Config } from '../src/config';
import { createLogger, type Logger } from '../src/logger';
import { ModelResolver } from '../src/modelResolver';
import { createProviderRegistry, type ProviderRegistry } from '../src/providers/registry';

export interface RouterDeps {
  config: Config;
  logger: Logger;
  registry: ProviderRegistry;
  resolver: ModelResolver;
}

let _deps: RouterDeps | undefined;
let _initError: Error | undefined;

export function getRouter(): RouterDeps {
  if (_initError) throw _initError;
  if (_deps) return _deps;

  try {
    // ONEMIN_API_KEY wordt gelezen uit .env (via Next.js dotenv-integratie).
    const config = loadConfig(process.env);
    const logger = createLogger(
      config.logLevel,
      [config.onemin.apiKey, config.routellm.apiKey, config.proxyAuthToken, config.adminToken],
    );
    const registry = createProviderRegistry(config);
    const resolver = new ModelResolver(config, logger, registry.primary);
    _deps = { config, logger, registry, resolver };

    // Achtergrond-refresh bij eerste start (niet blokkeren).
    void resolver.refresh().catch((e: Error) => {
      logger.warn('Modellen ophalen bij opstarten mislukt; wordt opnieuw geprobeerd bij de eerste aanvraag', { error: e?.message });
    });

    return _deps;
  } catch (e) {
    _initError = e as Error;
    throw _initError;
  }
}
