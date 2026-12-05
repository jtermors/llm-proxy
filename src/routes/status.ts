// Builds the admin status document. Contains configuration metadata only: no keys, tokens, URLs with secrets or balances.
import type { Config } from '../config';
import type { CatalogStatus } from '../modelResolver';

const iso = (ms?: number): string | undefined => (ms === undefined ? undefined : new Date(ms).toISOString());

export function buildAdminStatus(config: Config, catalog: CatalogStatus, fallbackActive: boolean): Record<string, unknown> {
  const r = catalog.resolved;
  return {
    catalog: {
      provider: 'onemin',
      state: catalog.state,
      fetched_at: iso(catalog.fetchedAt),
      cache_ttl_seconds: config.modelCacheTtlSeconds,
      last_error: catalog.lastError,
      last_error_at: iso(catalog.lastErrorAt),
      available_models: r?.models.map((m) => ({ id: m.id, rank_reason: m.rankReason, max_output_tokens: m.maxOutputTokens })) ?? [],
      allowlisted_but_missing: r?.missingFromApi ?? [],
      default_model: r?.defaultModel,
      default_reason: r?.defaultReason,
      ordering: r?.ordering,
    },
    allowlist: config.modelAllowlist,
    preference_order: config.modelPreferenceOrder,
    default_model_config: config.preferredDefaultModel ?? null,
    task_preferences: config.taskPreferences,
    output_limits: { global_max_output_tokens: config.maxOutputTokens, per_model: config.modelMaxOutputTokens },
    pricing: {
      price_sort: config.priceSort,
      used: r?.pricingUsed ?? false,
      note: r?.pricingNote,
      verified_prices: config.verifiedPrices
        ? { source: config.verifiedPrices.source, unit: config.verifiedPrices.unit, checked_at: config.verifiedPrices.checkedAt, models: Object.keys(config.verifiedPrices.prices) }
        : null,
    },
    included_models: {
      models: config.includedModels,
      set_by: config.includedModels.length > 0 ? 'administrator' : null,
      note: config.includedModels.length > 0 ? 'Ingesteld door beheerder; niet bevestigd via de provider-API' : undefined,
      checked_at: config.includedModelsCheckedAt ?? null,
    },
    fallback: { enabled: fallbackActive, triggers: fallbackActive ? config.fallbackTriggers : [] },
    auto_model: {
      enabled: config.autoModelEnabled,
      alias: config.autoModelName,
      recommended: config.autoModelEnabled ? config.autoModelName : (r?.defaultModel ?? null),
      heuristic: { complex_char_threshold: config.autoComplexCharThreshold, complex_message_count: config.autoComplexMessageCount },
      note: 'auto is een virtuele routeralias, geen echt model; de keuze gebruikt alleen serverconfiguratie.',
    },
    limits: { max_concurrency: config.maxConcurrency, rate_limit_per_minute: config.rateLimitPerMinute, max_request_body_bytes: config.maxRequestBodyBytes },
  };
}
