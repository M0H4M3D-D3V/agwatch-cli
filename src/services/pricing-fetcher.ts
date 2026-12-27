import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPricingCacheFile } from '../utils/paths.js';
import {
  buildPricingIndex,
  costOf,
  resolvePricing,
  type ModelPricing,
  type PricingIndex,
  type PricingSources,
  type TokenCounts,
} from './model-pricing.js';

export type { ModelPricing, PricingIndex } from './model-pricing.js';

const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const MODELS_DEV_URL = 'https://models.dev/api.json';
const CACHE_FILE = getPricingCacheFile();
// Shipped with the package, for first runs without a network connection.
const BUNDLED_FILE = fileURLToPath(new URL('../../data/pricing.json', import.meta.url));
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;
export const PRICING_SCHEMA_VERSION = 3;

type PricingFile = { pricing: PricingIndex; ts: number };

let cachedPricing: PricingIndex | null = null;
let cachedTimestamp: number | null = null;
let resolved = new Map<string, ModelPricing | null>();

function usePricing(file: PricingFile): PricingIndex {
  cachedPricing = file.pricing;
  cachedTimestamp = file.ts;
  resolved = new Map();
  return file.pricing;
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Pricing request failed (${res.status})`);
  return await res.json() as T;
}

/** Download both price lists. One of them failing is fine; both failing throws. */
export async function downloadPricing({ requireAll = false } = {}): Promise<PricingIndex> {
  const [liteLLM, modelsDev] = await Promise.allSettled([
    fetchJson<NonNullable<PricingSources['liteLLM']>>(LITELLM_URL),
    fetchJson<NonNullable<PricingSources['modelsDev']>>(MODELS_DEV_URL),
  ]);
  const failed = [liteLLM, modelsDev].find((result) => result.status === 'rejected');
  if (requireAll && failed) throw failed.reason;
  const pricing = buildPricingIndex({
    liteLLM: liteLLM.status === 'fulfilled' ? liteLLM.value : undefined,
    modelsDev: modelsDev.status === 'fulfilled' ? modelsDev.value : undefined,
  });
  if (Object.keys(pricing).length === 0) throw new Error('No usable pricing response');
  return pricing;
}

function isPricing(value: unknown): value is ModelPricing {
  const entry = value as Partial<ModelPricing> | null;
  return !!entry && typeof entry === 'object'
    && [entry.input, entry.output, entry.cachedInput, entry.cachedWrite]
      .every((price) => typeof price === 'number' && Number.isFinite(price) && price >= 0);
}

function readPricingFile(file: string): PricingFile | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { schemaVersion?: number; ts?: number; pricing?: object };
    if (parsed.schemaVersion !== PRICING_SCHEMA_VERSION || !parsed.ts || !parsed.pricing) return null;
    const pricing = Object.fromEntries(Object.entries(parsed.pricing).filter(([, value]) => isPricing(value))) as PricingIndex;
    return Object.keys(pricing).length > 0 ? { ts: Number(parsed.ts), pricing } : null;
  } catch {
    return null;
  }
}

function writeCache(file: PricingFile): void {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true, mode: 0o700 });
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ schemaVersion: PRICING_SCHEMA_VERSION, ...file }), { encoding: 'utf8', mode: 0o600 });
  } catch { /* prices still work for this run */ }
}

export async function fetchPricing(force = false): Promise<PricingIndex> {
  if (!force && cachedPricing) return cachedPricing;

  const cache = readPricingFile(CACHE_FILE);
  if (!force && cache && Date.now() - cache.ts < CACHE_TTL_MS) return usePricing(cache);

  const bundled = readPricingFile(BUNDLED_FILE);
  try {
    // Bundled entries underneath keep models that a list has since dropped.
    const file = { ts: Date.now(), pricing: { ...bundled?.pricing, ...await downloadPricing() } };
    writeCache(file);
    return usePricing(file);
  } catch {
    const newest = [cache, bundled].filter((file): file is PricingFile => !!file).sort((a, b) => b.ts - a.ts)[0];
    return newest ? usePricing(newest) : {};
  }
}

/** Current price of a model, or null when no list knows it. */
export function getModelPricing(model: string): ModelPricing | null {
  if (!cachedPricing) return null;
  let pricing = resolved.get(model);
  if (pricing === undefined) {
    pricing = resolvePricing(model, cachedPricing);
    resolved.set(model, pricing);
  }
  return pricing;
}

export function estimateCost(model: string, tokens: TokenCounts): number {
  const pricing = getModelPricing(model);
  return pricing ? costOf(pricing, tokens) : 0;
}

export async function refreshPricing(): Promise<void> {
  await fetchPricing(true);
}

export function getCachedPricing(): PricingIndex | null {
  return cachedPricing;
}

export function getPricingTimestamp(): number | null {
  return cachedTimestamp ?? readPricingFile(CACHE_FILE)?.ts ?? null;
}

export function formatPricingDate(ts: number): string {
  const d = new Date(ts);
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
  const dd = String(d.getDate()).padStart(2, '0');
  const yyyy = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${dd} ${month} ${yyyy} · ${hh}:${mi}`;
}
