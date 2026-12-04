// Admin tool: `npm run models` — shows the model IDs that 1min.ai's GET /models returns right now,
// which field names / pricing fields the entries carry, and how MODEL_ALLOWLIST compares.
// Needs only ONEMIN_API_KEY. Never prints the key. Makes exactly one read-only GET request.
import { ONEMIN_BASE_URL } from './config';
import { extractInputCost, extractOutputCost } from './modelResolver';
import { fetchModelEntries } from './providers/http';

const PRICE_KEYS = ['pricing', 'input_cost_per_token', 'output_cost_per_token', 'price', 'input_price', 'output_price'];

export interface ModelReport {
  total: number;
  /** Union of all field NAMES seen in /models entries (no values), to spot new pricing/limit fields. */
  fields_seen: string[];
  models: Array<{ id: string; owned_by?: string; price_fields: string[]; parsed_input_cost?: number; parsed_output_cost?: number }>;
  any_pricing: boolean;
  allowlist_check?: { usable: string[]; not_found: string[] };
}

export function buildReport(entries: Array<Record<string, unknown>>, allowlist: string[]): ModelReport {
  const fields = new Set<string>();
  entries.forEach((e) => Object.keys(e).forEach((k) => fields.add(k)));
  const models = entries
    .filter((e) => typeof e.id === 'string' && e.id)
    .map((e) => ({
      id: e.id as string,
      owned_by: typeof e.owned_by === 'string' ? e.owned_by : undefined,
      price_fields: PRICE_KEYS.filter((k) => k in e),
      parsed_input_cost: extractInputCost(e),
      parsed_output_cost: extractOutputCost(e),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const ids = new Set(models.map((m) => m.id));
  return {
    total: models.length,
    fields_seen: [...fields].sort(),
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
        : '\nGeen prijsvelden gevonden: de volgorde is een handmatige voorkeur (MODEL_PREFERENCE_ORDER / MODEL_ALLOWLIST), geen prijsrangschikking. PRICE_SORT heeft dan geen effect.\n',
    );
  } catch (e) {
    process.stderr.write(`Ophalen mislukt: ${(e as Error).message}\n`);
    process.exit(1);
  }
}

if (require.main === module) void main();
