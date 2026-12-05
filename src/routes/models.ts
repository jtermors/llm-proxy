// Builds the GET /v1/models response body. Shared by the Express route and the Next.js route so both stay identical.
// Returns an OpenAI-/TypingMind-compatible model list: each entry has id, object, created and owned_by. When the
// virtual "auto" alias is enabled it is listed FIRST and clearly marked as a router alias (not a real model).
// Models outside the allowlist are never included (the resolver already intersected with the allowlist).
import type { Config } from '../config';
import type { ResolvedModels } from '../types';

/** Fixed, deterministic timestamp for virtual/synthetic model entries (TypingMind reads `created`). */
export const MODEL_CREATED_EPOCH = 1_733_000_000;
/** rank_reason value for the virtual alias. Not a SelectionReason: it is never used to rank or bill a real model. */
export const AUTO_ROUTER_REASON = 'router_alias';

export interface ModelListEntry {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
  rank_reason: string;
  description?: string;
}

export function buildModelsResponse(resolved: ResolvedModels, config: Config): Record<string, unknown> {
  const real: ModelListEntry[] = (resolved.models ?? []).map((m) => ({
    id: m.id,
    object: 'model',
    created: MODEL_CREATED_EPOCH,
    owned_by: 'onemin',
    rank_reason: m.rankReason,
  }));

  const data: ModelListEntry[] = [];
  if (config.autoModelEnabled) {
    data.push({
      id: config.autoModelName,
      object: 'model',
      created: MODEL_CREATED_EPOCH,
      owned_by: 'llm-router',
      rank_reason: AUTO_ROUTER_REASON,
      description: 'Virtuele router-alias: de proxy kiest per verzoek automatisch een toegestaan model. Dit is geen echt model.',
    });
  }
  data.push(...real);

  return {
    object: 'list',
    data,
    recommended_model: config.autoModelEnabled ? config.autoModelName : resolved.defaultModel,
    default_model: resolved.defaultModel,
    default_reason: resolved.defaultReason,
    ordering: resolved.ordering,
  };
}
