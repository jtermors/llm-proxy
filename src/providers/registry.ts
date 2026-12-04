// Simple, explicit provider registry: one primary (1min.ai), one optional fallback (RouteLLM).
// Adding a provider = new adapter file + one line here (see docs/ADDING_PROVIDER.md).
import type { Config } from '../config';
import type { FetchLike } from '../types';
import { createOneMinProvider } from './onemin';
import { createRouteLlmProvider } from './routellm';
import type { LlmProvider } from './types';

export interface ProviderRegistry {
  primary: LlmProvider;
  fallback?: LlmProvider;
}

export function createProviderRegistry(config: Config, fetchImpl: FetchLike = globalThis.fetch): ProviderRegistry {
  return { primary: createOneMinProvider(config, fetchImpl), fallback: createRouteLlmProvider(config, fetchImpl) };
}
