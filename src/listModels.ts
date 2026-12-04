// Admin tool: `npm run models` — shows the model IDs that 1min.ai's GET /models returns right now,
// which (if any) pricing fields each entry carries, and how MODEL_ALLOWLIST compares.
// Needs only ONEMIN_API_KEY. Never prints the key. Makes exactly one read-only GET request.
import { ONEMIN_BASE_URL } from './config';
import { extractInputCost, fetchModelEntries } from './modelResolver';

const PRICE_KEYS = ['pricing', 'input_cost_per_token', 'price', 'input_price'];

export interface ModelReport {
  total: number;
  models: Array<{ id: string; price_fields: string[]; parsed_input_cost?: number }>;
  any_pricing: boolean;
  allowlist_check?: { usable: string[]; not_found: string[] };
}

export function buildReport(entries: Array<Record<string, unknown>>, allowlist: string[]): ModelReport {
  const models = entries
    .filter((e) => typeof e.id === 'string' && e.id)
    .map((e) => ({
      id: e.id as string,
      price_fields: PRICE_KEYS.filter((k) => k in e),
      parsed_input_cost: extractInputCost(e),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const ids = new Set(models.map((m) => m.id));
  return {
    total: models.length,
    models,
    any_pricing: models.some((m) => m.price_fields.length > 0),
    allowlist_check:
      allowlist.length > 0
        ? { usable: allowlist.filter((id) => ids.has(id)), not_found: allowlist.filter((id) => !ids.has(id)) }
        : undefined,
  };
}

async function main(): Promise<void> {
  const key = process.env.ONEMIN_API_KEY?.trim();
  if (!key) {
    process.stderr.write('ONEMIN_API_KEY ontbreekt. Zet hem in je omgeving of .env.\n');
    process.exit(1);
  }
  const allowlist = (process.env.MODEL_ALLOWLIST ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  try {
    const entries = await fetchModelEntries(ONEMIN_BASE_URL, key, 30_000);
    const report = buildReport(entries, allowlist);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.stderr.write(
      report.any_pricing
        ? "\nLet op: er zijn prijsvelden gevonden. Controleer eenheid en betekenis handmatig voordat je PRICE_SORT=true zet.\n"
        : '\nGeen prijsvelden gevonden: zet de modellen in MODEL_ALLOWLIST in je eigen voorkeursvolgorde (PRICE_SORT heeft dan geen effect).\n',
    );
  } catch (e) {
    process.stderr.write(`Ophalen mislukt: ${(e as Error).message}\n`);
    process.exit(1);
  }
}

if (require.main === module) void main();
