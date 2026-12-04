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
 * Extracts an input price from a model entry. Pricing support on 1min.ai is unverified,
 * so several common shapes are accepted. Units may differ between shapes; they are only used
 * for relative ordering within one response.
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

/**
 * Pure function: intersect API models with the allowlist and order them.
 *
 * Ordering rules (deliberately conservative — never claim "cheapest" without evidence):
 * - Default: allowlist order = admin priority. This is NOT necessarily the cheapest order.
 * - Price order only if `priceSort` is true AND every available model has a parseable price.
 *   Partial pricing would mix known and unknown costs, so it falls back to allowlist order.
 */
export function resolveModels(
  apiEntries: Array<Record<string, unknown>>,
  allowlist: string[],
  preferredDefault?: string,
  now = Date.now(),
  priceSort = false,
): ResolvedModels {
  const byId = new Map<string, Record<string, unknown>>();
  for (const e of apiEntries) {
    if (typeof e.id === 'string' && e.id) byId.set(e.id, e);
  }

  const models: ResolvedModel[] = [];
  const missingFromApi: string[] = [];
  for (const id of allowlist) {
    const entry = byId.get(id);
    if (!entry) missingFromApi.push(id);
    else models.push({ id, inputCost: extractInputCost(entry) });
  }

  let pricingUsed = false;
  let pricingNote: string | undefined;
  if (priceSort) {
    const priced = models.filter((m) => m.inputCost !== undefined).length;
    if (models.length > 0 && priced === models.length) {
      models.sort((a, b) => (a.inputCost as number) - (b.inputCost as number)); // stable
      pricingUsed = true;
    } else {
      pricingNote =
        priced === 0
          ? 'PRICE_SORT staat aan, maar /models gaf geen prijsvelden; allowlist-volgorde gebruikt'
          : `PRICE_SORT staat aan, maar slechts ${priced}/${models.length} modellen hebben een prijs; allowlist-volgorde gebruikt`;
    }
  }

  const defaultModel =
    preferredDefault && models.some((m) => m.id === preferredDefault) ? preferredDefault : models[0]?.id;

  return {
    models,
    defaultModel,
    pricingUsed,
    ordering: pricingUsed ? 'price' : 'allowlist',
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
      this.config.modelAllowlist,
      this.config.preferredDefaultModel,
      this.now(),
      this.config.priceSort,
    );
    this.cache = resolved;

    this.logger.info('Modellijst bijgewerkt', {
      available: resolved.models.map((m) => m.id),
      in_allowlist_not_in_api: resolved.missingFromApi,
      sorting: resolved.pricingUsed
        ? 'prijs (oplopend, uit /models)'
        : 'volgorde allowlist = beheerdersprioriteit (niet per se de goedkoopste)',
      default_model: resolved.defaultModel,
    });
    if (resolved.pricingNote) this.logger.warn(resolved.pricingNote);
    if (resolved.models.length === 0) {
      this.logger.warn('Geen enkel model uit MODEL_ALLOWLIST is beschikbaar bij 1min.ai; controleer de model-ID\'s');
    }
    return resolved;
  }
}
