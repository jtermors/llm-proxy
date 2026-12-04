// Provider-neutral model discovery: provider.listModels() ∩ allowlist, ordered by admin policy, cached for a TTL.
import type { Config } from './config';
import type { Logger } from './logger';
import type { LlmProvider } from './providers/types';
import type { ResolvedModel, ResolvedModels, VerifiedPrices } from './types';

export { fetchModelEntries, ModelDiscoveryError } from './providers/http';

function toNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
}

/**
 * Diagnostic only (`npm run models`): detects price-like fields in a raw /models entry. NEVER used for ranking,
 * because unit, currency and validity of such fields are unknown. Ranking uses only admin-verified MODEL_PRICES.
 */
export function extractInputCost(entry: Record<string, unknown>): number | undefined {
  const direct = toNumber(entry.input_cost_per_token) ?? toNumber(entry.price) ?? toNumber(entry.input_price);
  if (direct !== undefined) return direct;
  const pricing = entry.pricing;
  const asNum = toNumber(pricing);
  if (asNum !== undefined) return asNum;
  if (pricing && typeof pricing === 'object') {
    const p = pricing as Record<string, unknown>;
    return toNumber(p.prompt) ?? toNumber(p.input) ?? toNumber(p.input_cost_per_token) ?? toNumber(p.input_price);
  }
  return undefined;
}

/** Diagnostic counterpart of extractInputCost. A bare `price`/`pricing` number is NOT treated as an output price. */
export function extractOutputCost(entry: Record<string, unknown>): number | undefined {
  const direct = toNumber(entry.output_cost_per_token) ?? toNumber(entry.output_price);
  if (direct !== undefined) return direct;
  const pricing = entry.pricing;
  if (pricing && typeof pricing === 'object') {
    const p = pricing as Record<string, unknown>;
    return toNumber(p.completion) ?? toNumber(p.output) ?? toNumber(p.output_cost_per_token) ?? toNumber(p.output_price);
  }
  return undefined;
}

export interface ResolveOptions {
  allowlist: string[];
  /** Manual priority (subset of allowlist); remaining allowlist IDs follow in allowlist order. */
  preferenceOrder?: string[];
  /** Administrator-declared included/unlimited models; ranked first (in preference order). */
  includedModels?: string[];
  preferredDefault?: string;
  priceSort?: boolean;
  verifiedPrices?: VerifiedPrices;
  maxOutputTokens?: number;
  modelMaxOutputTokens?: Record<string, number>;
  priceEstimateInputTokens?: number;
}

function isValidPrice(p: { input: number; output: number } | undefined): p is { input: number; output: number } {
  return !!p && Number.isFinite(p.input) && Number.isFinite(p.output) && p.input >= 0 && p.output >= 0;
}

/**
 * Pure function: intersect provider models with the allowlist and order them.
 * 1. INCLUDED_MODELS that are available (administrator's statement; never inferred from the API).
 * 2. If PRICE_SORT is on AND every remaining model has a valid verified price: ascending estimated cost.
 *    Any missing/invalid price disables price sorting entirely (no partial price claims).
 * 3. Otherwise: MODEL_PREFERENCE_ORDER, then the rest of MODEL_ALLOWLIST.
 * Models not in BOTH the provider catalog and the allowlist are never used (new catalog models never auto-activate).
 */
export function resolveModels(apiModels: Array<{ id?: unknown }>, opts: ResolveOptions, now = Date.now()): ResolvedModels {
  const { allowlist, preferenceOrder = [], includedModels = [], preferredDefault, priceSort = false, verifiedPrices } = opts;
  const globalMax = opts.maxOutputTokens ?? 1024;
  const refIn = opts.priceEstimateInputTokens ?? 1000;
  const ids = new Set(apiModels.map((m) => m.id).filter((id): id is string => typeof id === 'string' && id.length > 0));

  const manualOrder = [...preferenceOrder.filter((id) => allowlist.includes(id)), ...allowlist.filter((id) => !preferenceOrder.includes(id))];

  const available: ResolvedModel[] = [];
  const missingFromApi: string[] = [];
  for (const id of manualOrder) {
    if (!ids.has(id)) {
      missingFromApi.push(id);
      continue;
    }
    const maxOutputTokens = Math.min(opts.modelMaxOutputTokens?.[id] ?? globalMax, globalMax);
    const price = verifiedPrices?.prices[id];
    const m: ResolvedModel = { id, maxOutputTokens, rankReason: 'admin_preference' };
    if (isValidPrice(price)) {
      m.inputPrice = price.input;
      m.outputPrice = price.output;
      m.estimatedCost = price.input * refIn + price.output * maxOutputTokens;
    }
    available.push(m);
  }

  const included = available.filter((m) => includedModels.includes(m.id));
  included.forEach((m) => (m.rankReason = 'included_manual'));
  const rest = available.filter((m) => !includedModels.includes(m.id));

  let pricingUsed = false;
  let pricingNote: string | undefined;
  if (priceSort && rest.length > 0) {
    const priced = rest.filter((m) => m.estimatedCost !== undefined).length;
    if (!verifiedPrices) {
      pricingNote = 'PRICE_SORT staat aan, maar er zijn geen geverifieerde prijzen (MODEL_PRICES); handmatige volgorde gebruikt';
    } else if (priced !== rest.length) {
      pricingNote = `PRICE_SORT staat aan, maar slechts ${priced}/${rest.length} beschikbare modellen hebben een geldige geverifieerde prijs; prijssortering uitgeschakeld, handmatige volgorde gebruikt`;
    } else {
      rest.sort((a, b) => (a.estimatedCost as number) - (b.estimatedCost as number)); // stable
      rest.forEach((m) => (m.rankReason = 'verified_price'));
      pricingUsed = true;
    }
  }

  const models = [...included, ...rest];
  const configuredDefault = preferredDefault && models.some((m) => m.id === preferredDefault) ? preferredDefault : undefined;
  const base = pricingUsed ? 'price' : 'preference';
  return {
    models,
    defaultModel: configuredDefault ?? models[0]?.id,
    defaultReason: configuredDefault ? 'default_model_config' : models[0]?.rankReason,
    pricingUsed,
    ordering: included.length > 0 ? (`included>${base}` as const) : base,
    pricingNote,
    missingFromApi,
    fetchedAt: now,
  };
}

export type CatalogState = 'not_loaded' | 'ok' | 'stale' | 'error';

export interface CatalogStatus {
  state: CatalogState;
  fetchedAt?: number;
  lastErrorAt?: number;
  /** Router-generated message only (no upstream body, no secrets). */
  lastError?: string;
  resolved?: ResolvedModels;
}

export class ModelResolver {
  private cache?: ResolvedModels;
  private inflight?: Promise<ResolvedModels>;
  private lastError?: { at: number; message: string };

  constructor(
    private readonly config: Config,
    private readonly logger: Logger,
    private readonly provider: Pick<LlmProvider, 'listModels'>,
    private readonly now: () => number = Date.now,
  ) {}

  private isFresh(): boolean {
    return !!this.cache && this.now() - this.cache.fetchedAt < this.config.modelCacheTtlSeconds * 1000;
  }

  /** Snapshot for the admin status endpoint. Never triggers a provider request. */
  getStatus(): CatalogStatus {
    const failedAfterCache = !!this.lastError && (!this.cache || this.lastError.at >= this.cache.fetchedAt);
    const state: CatalogState = !this.cache ? (this.lastError ? 'error' : 'not_loaded') : this.isFresh() && !failedAfterCache ? 'ok' : 'stale';
    return { state, fetchedAt: this.cache?.fetchedAt, lastErrorAt: this.lastError?.at, lastError: this.lastError?.message, resolved: this.cache };
  }

  /** Returns cached models, refreshing when expired. Serves stale cache if a refresh fails. */
  async getModels(): Promise<ResolvedModels> {
    if (this.isFresh() && this.cache) return this.cache;
    if (!this.inflight) {
      this.inflight = this.refresh().finally(() => {
        this.inflight = undefined;
      });
    }
    try {
      return await this.inflight;
    } catch (e) {
      if (this.cache) {
        this.logger.warn('Modellijst verversen mislukt; verouderde cache wordt gebruikt', { error: (e as Error).message });
        return this.cache;
      }
      throw e;
    }
  }

  async refresh(): Promise<ResolvedModels> {
    let models;
    try {
      models = await this.provider.listModels();
    } catch (e) {
      this.lastError = { at: this.now(), message: (e as Error).name === 'ModelDiscoveryError' ? (e as Error).message : 'modellijst ophalen mislukt' };
      throw e;
    }
    const c = this.config;
    const resolved = resolveModels(
      models,
      {
        allowlist: c.modelAllowlist,
        preferenceOrder: c.modelPreferenceOrder,
        includedModels: c.includedModels,
        preferredDefault: c.preferredDefaultModel,
        priceSort: c.priceSort,
        verifiedPrices: c.verifiedPrices,
        maxOutputTokens: c.maxOutputTokens,
        modelMaxOutputTokens: c.modelMaxOutputTokens,
        priceEstimateInputTokens: c.priceEstimateInputTokens,
      },
      this.now(),
    );
    this.cache = resolved;
    this.lastError = undefined;

    this.logger.info('Modellijst bijgewerkt', {
      catalog_size: models.length,
      available: resolved.models.map((m) => m.id),
      in_allowlist_not_in_api: resolved.missingFromApi,
      ordering: resolved.ordering,
      ranking: resolved.models.map((m) => ({ id: m.id, reason: m.rankReason, estimated_cost: m.estimatedCost })),
      default_model: resolved.defaultModel,
      default_reason: resolved.defaultReason,
    });
    if (resolved.pricingNote) this.logger.warn(resolved.pricingNote);
    if (resolved.models.length === 0) {
      this.logger.warn("Geen enkel model uit MODEL_ALLOWLIST is beschikbaar bij de provider; controleer de model-ID's");
    }
    return resolved;
  }
}
