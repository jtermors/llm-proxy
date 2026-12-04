// Dynamic model discovery: GET /models on 1min.ai, intersected with the allowlist, cached for a TTL.
import type { Config } from './config';
import type { Logger } from './logger';
import type { FetchLike, ResolvedModel, ResolvedModels } from './types';

export class ModelDiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelDiscoveryError';
  }
}

function toNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
}

/**
 * Extracts an input price from a model entry. 1min.ai's /models exposes NO price fields
 * (observed 2026-12-05: only id/object/created/owned_by). Several common shapes are accepted so a
 * future catalog change is detected; units are unknown and only used for relative ordering.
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

/** Output counterpart of extractInputCost. A bare `price`/`pricing` number is NOT treated as an output price. */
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
  /** Admin-attested included/unlimited models; always ranked first (in preference order). */
  includedModels?: string[];
  preferredDefault?: string;
  priceSort?: boolean;
  maxOutputTokens?: number;
  priceEstimateInputTokens?: number;
}

/**
 * Pure function: intersect API models with the allowlist and order them.
 *
 * Order (deliberately conservative — never claim "cheapest" or "unlimited" without evidence):
 * 1. INCLUDED_MODELS that are available (admin attests the account terms include them).
 * 2. If PRICE_SORT is on AND every remaining model has BOTH an input and an output price in /models:
 *    ascending estimated cost = input × PRICE_ESTIMATE_INPUT_TOKENS + output × MAX_OUTPUT_TOKENS.
 * 3. Otherwise: MODEL_PREFERENCE_ORDER, then the rest of MODEL_ALLOWLIST — a manual preference, not a price ranking.
 * Models that are not in BOTH /models and the allowlist are never used.
 */
export function resolveModels(apiEntries: Array<Record<string, unknown>>, opts: ResolveOptions, now = Date.now()): ResolvedModels {
  const { allowlist, preferenceOrder = [], includedModels = [], preferredDefault, priceSort = false } = opts;
  const maxOut = opts.maxOutputTokens ?? 1024;
  const refIn = opts.priceEstimateInputTokens ?? 1000;

  const byId = new Map<string, Record<string, unknown>>();
  for (const e of apiEntries) {
    if (typeof e.id === 'string' && e.id) byId.set(e.id, e);
  }

  // Manual priority: preference order first, then the remaining allowlist entries.
  const manualOrder = [...preferenceOrder.filter((id) => allowlist.includes(id)), ...allowlist.filter((id) => !preferenceOrder.includes(id))];

  const available: ResolvedModel[] = [];
  const missingFromApi: string[] = [];
  for (const id of manualOrder) {
    const entry = byId.get(id);
    if (!entry) {
      missingFromApi.push(id);
      continue;
    }
    const inputCost = extractInputCost(entry);
    const outputCost = extractOutputCost(entry);
    const estimatedCost = inputCost !== undefined && outputCost !== undefined ? inputCost * refIn + outputCost * maxOut : undefined;
    available.push({ id, inputCost, outputCost, estimatedCost, rankReason: 'admin_preference_order' });
  }

  const included = available.filter((m) => includedModels.includes(m.id));
  included.forEach((m) => (m.rankReason = 'included_admin_verified'));
  const rest = available.filter((m) => !includedModels.includes(m.id));

  let pricingUsed = false;
  let pricingNote: string | undefined;
  if (priceSort && rest.length > 0) {
    const priced = rest.filter((m) => m.estimatedCost !== undefined).length;
    if (priced === rest.length) {
      rest.sort((a, b) => (a.estimatedCost as number) - (b.estimatedCost as number)); // stable
      rest.forEach((m) => (m.rankReason = 'price_estimate'));
      pricingUsed = true;
    } else {
      pricingNote =
        priced === 0
          ? 'PRICE_SORT staat aan, maar /models gaf geen (input- én output)prijzen; handmatige voorkeursvolgorde gebruikt'
          : `PRICE_SORT staat aan, maar slechts ${priced}/${rest.length} modellen hebben input- én outputprijs; handmatige voorkeursvolgorde gebruikt`;
    }
  }

  const models = [...included, ...rest];
  const configuredDefault = preferredDefault && models.some((m) => m.id === preferredDefault) ? preferredDefault : undefined;
  const defaultModel = configuredDefault ?? models[0]?.id;
  const defaultReason = configuredDefault ? 'default_model_config' : models[0]?.rankReason;
  const base = pricingUsed ? 'price' : 'preference';

  return {
    models,
    defaultModel,
    defaultReason,
    pricingUsed,
    ordering: included.length > 0 ? (`included>${base}` as const) : base,
    pricingNote,
    missingFromApi,
    fetchedAt: now,
  };
}

/**
 * Fetches the raw model list from an OpenAI-compatible GET /models. Shared by the resolver
 * and the `npm run models` admin script. Never includes the key in thrown messages.
 */
export async function fetchModelEntries(
  baseUrl: string,
  apiKey: string,
  timeoutMs: number,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<Array<Record<string, unknown>>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let payload: unknown;
  try {
    const res = await fetchImpl(`${baseUrl}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: controller.signal,
      redirect: 'error',
    });
    if (!res.ok) throw new ModelDiscoveryError(`GET /models gaf HTTP ${res.status}`);
    payload = await res.json();
  } catch (e) {
    if (e instanceof ModelDiscoveryError) throw e;
    throw new ModelDiscoveryError('GET /models mislukt (netwerkfout, time-out of ongeldige JSON)');
  } finally {
    clearTimeout(timer);
  }

  // OpenAI shape is { data: [...] }; also accept a bare array or { models: [...] }.
  const p = payload as Record<string, unknown> | unknown[];
  const list = Array.isArray(p) ? p : Array.isArray(p?.data) ? p.data : Array.isArray(p?.models) ? p.models : undefined;
  if (!list) throw new ModelDiscoveryError('GET /models gaf een onverwacht formaat');
  return list.filter((e): e is Record<string, unknown> => !!e && typeof e === 'object');
}

export class ModelResolver {
  private cache?: ResolvedModels;
  private inflight?: Promise<ResolvedModels>;

  constructor(
    private readonly config: Config,
    private readonly logger: Logger,
    private readonly fetchImpl: FetchLike = globalThis.fetch,
    private readonly now: () => number = Date.now,
  ) {}

  private isFresh(): boolean {
    return !!this.cache && this.now() - this.cache.fetchedAt < this.config.modelCacheTtlSeconds * 1000;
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
    const entries = await fetchModelEntries(
      this.config.onemin.baseUrl,
      this.config.onemin.apiKey,
      this.config.requestTimeoutMs,
      this.fetchImpl,
    );

    const resolved = resolveModels(
      entries,
      {
        allowlist: this.config.modelAllowlist,
        preferenceOrder: this.config.modelPreferenceOrder,
        includedModels: this.config.includedModels,
        preferredDefault: this.config.preferredDefaultModel,
        priceSort: this.config.priceSort,
        maxOutputTokens: this.config.maxOutputTokens,
        priceEstimateInputTokens: this.config.priceEstimateInputTokens,
      },
      this.now(),
    );
    this.cache = resolved;

    this.logger.info('Modellijst bijgewerkt', {
      available: resolved.models.map((m) => m.id),
      in_allowlist_not_in_api: resolved.missingFromApi,
      ordering: resolved.ordering,
      ranking: resolved.models.map((m) => ({ id: m.id, reason: m.rankReason, estimated_cost: m.estimatedCost })),
      default_model: resolved.defaultModel,
      default_reason: resolved.defaultReason,
    });
    if (resolved.pricingNote) this.logger.warn(resolved.pricingNote);
    if (resolved.models.length === 0) {
      this.logger.warn('Geen enkel model uit MODEL_ALLOWLIST is beschikbaar bij 1min.ai; controleer de model-ID\'s');
    }
    return resolved;
  }
}
