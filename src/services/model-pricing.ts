import { nonNegativeNumber } from '../utils/numbers.js';

/** Prices in USD per token. */
export type PriceSet = {
  input: number;
  output: number;
  cachedInput: number;
  cachedWrite: number;
  /** Anthropic's one-hour cache writes cost more than the default five-minute ones. */
  cachedWrite1h?: number;
};

export type ModelPricing = PriceSet & {
  /** Higher rates for requests whose whole prompt is larger than `tokens`. */
  above?: PriceSet & { tokens: number };
  /** Rates of the faster service tier, used for "-fast" model ids. */
  priority?: PriceSet;
};

/** Keyed by modelKey(). */
export type PricingIndex = Record<string, ModelPricing>;

export type TokenCounts = {
  input: number;
  output: number;
  cached: number;
  written: number;
  /** The part of `written` that went to the one-hour cache. */
  written1h?: number;
};

type LiteLLMEntry = Record<string, unknown> & { litellm_provider?: string };
type ModelsDevCost = {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
  tiers?: Array<Omit<ModelsDevCost, 'tiers'> & { tier?: { type?: string; size?: number } }>;
};
type ModelsDevModel = {
  cost?: ModelsDevCost;
  experimental?: { modes?: { fast?: { cost?: ModelsDevCost } } };
};

export type PricingSources = {
  liteLLM?: Record<string, LiteLLMEntry>;
  modelsDev?: Record<string, { models?: Record<string, ModelsDevModel> }>;
};

// Who makes which models. The maker's price wins over a reseller's.
const MAKERS: Array<[RegExp, string[]]> = [
  [/^claude/, ['anthropic']],
  [/^(?:gpt|chatgpt|codex|o\d)/, ['openai']],
  [/^(?:gemini|gemma)/, ['google', 'gemini']],
  [/^grok/, ['xai']],
  [/^glm/, ['zai']],
  [/^kimi/, ['moonshotai', 'moonshot']],
  [/^minimax/, ['minimax']],
  [/^deepseek/, ['deepseek']],
  [/^(?:qwen|qwq|qvq)/, ['alibaba', 'dashscope']],
  [/^(?:mistral|ministral|magistral|codestral|devstral|pixtral)/, ['mistral']],
  [/^command/, ['cohere', 'cohere_chat']],
  [/^mimo/, ['xiaomi']],
  [/^step-/, ['stepfun']],
  [/^mercury/, ['inception']],
];

function isMaker(provider: string, key: string): boolean {
  return MAKERS.some(([models, providers]) => models.test(key) && providers.includes(provider));
}

/** The bare, comparable id: no provider path, region prefix, or context marker. */
export function modelKey(raw: string): string {
  let key = raw.trim().toLowerCase();
  key = key.slice(key.lastIndexOf('/') + 1);
  key = key.replace(/\[[^\]]*\]$/, '');
  key = key.replace(/^(?:[a-z-]+\.)+(?=[a-z])/, ''); // bedrock: us.anthropic.claude-…
  key = key.replace('@', '-'); // vertex: claude-…@20250514
  if (key.startsWith('claude')) key = key.replace(/-v\d+(?::\d+)?$/, '').replace(/(\d)\.(\d)/g, '$1-$2');
  return key;
}

function withoutDate(key: string): string {
  return key.replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/, '').replace(/-latest$/, '');
}

/** Name shown in reports: the real model, prefixed by its vendor when that is obvious. */
export function displayModel(raw: string): string {
  const key = withoutDate(modelKey(raw ?? ''));
  if (!key) return 'unknown';
  if (key.startsWith('claude')) return `anthropic/${key}`;
  if (/^(?:gpt|codex|chatgpt|o\d)/.test(key)) return `openai/${key}`;
  if (key.startsWith('gemini')) return `google/${key}`;
  if (key.startsWith('grok')) return `xai/${key}`;
  return key;
}

function optionalNumber(value: unknown): number | undefined {
  const parsed = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function priceSet(
  input: unknown, output: unknown, cachedInput: unknown, cachedWrite: unknown, cachedWrite1h?: unknown,
): PriceSet | null {
  const i = optionalNumber(input);
  const o = optionalNumber(output);
  if (i === undefined || o === undefined || (i === 0 && o === 0)) return null;
  const set: PriceSet = {
    input: i,
    output: o,
    cachedInput: optionalNumber(cachedInput) ?? i * 0.1,
    cachedWrite: optionalNumber(cachedWrite) ?? i * 1.25,
  };
  const oneHour = optionalNumber(cachedWrite1h);
  if (oneHour !== undefined) set.cachedWrite1h = oneHour;
  return set;
}

function fromLiteLLM(entry: LiteLLMEntry): ModelPricing | null {
  const read = (suffix: string) => priceSet(
    entry[`input_cost_per_token${suffix}`],
    entry[`output_cost_per_token${suffix}`],
    entry[`cache_read_input_token_cost${suffix}`],
    entry[`cache_creation_input_token_cost${suffix}`],
    entry[`cache_creation_input_token_cost_above_1hr${suffix}`],
  );
  const base = read('');
  if (!base) return null;
  const pricing: ModelPricing = base;

  const thresholds = Object.keys(entry)
    .map((key) => /^input_cost_per_token_above_(\d+)k_tokens$/.exec(key)?.[1])
    .filter((value): value is string => !!value)
    .map(Number)
    .sort((a, b) => a - b);
  if (thresholds[0]) {
    const above = read(`_above_${thresholds[0]}k_tokens`);
    if (above) pricing.above = { ...above, tokens: thresholds[0] * 1000 };
  }
  const priority = read('_priority');
  if (priority) pricing.priority = priority;
  return pricing;
}

function fromModelsDev(model: ModelsDevModel): ModelPricing | null {
  const read = (cost?: ModelsDevCost) => {
    if (!cost) return null;
    const perToken = (value?: number) => (typeof value === 'number' ? value / 1_000_000 : undefined);
    return priceSet(perToken(cost.input), perToken(cost.output), perToken(cost.cache_read), perToken(cost.cache_write));
  };
  const base = read(model.cost);
  if (!base) return null;
  const pricing: ModelPricing = base;
  const tier = model.cost?.tiers
    ?.filter((entry) => entry.tier?.type === 'context' && entry.tier.size)
    .sort((a, b) => a.tier!.size! - b.tier!.size!)[0];
  const above = read(tier);
  if (above) pricing.above = { ...above, tokens: tier!.tier!.size! };
  const priority = read(model.experimental?.modes?.fast?.cost);
  if (priority) pricing.priority = priority;
  return pricing;
}

/**
 * Merge both public price lists into one index covering every priced model.
 * When several sellers list a model, the order is: LiteLLM's own unprefixed
 * entry, the model's maker, OpenCode, then the median reseller. The lists
 * shuffle their sellers, so nothing here may depend on their order.
 */
export function buildPricingIndex(sources: PricingSources): PricingIndex {
  const offers = new Map<string, { rank: number; prices: ModelPricing[] }>();
  const add = (id: string, rankOf: (key: string) => number, pricing: ModelPricing | null) => {
    const key = modelKey(id);
    if (!pricing || !key) return;
    const rank = rankOf(key);
    const best = offers.get(key);
    if (!best || rank < best.rank) offers.set(key, { rank, prices: [pricing] });
    else if (rank === best.rank) best.prices.push(pricing);
  };

  for (const [id, entry] of Object.entries(sources.liteLLM ?? {})) {
    if (!entry || typeof entry !== 'object' || id === 'sample_spec') continue;
    const provider = id.includes('/') ? id.slice(0, id.indexOf('/')).toLowerCase() : '';
    add(id, (key) => (key === id.toLowerCase() ? 0 : isMaker(provider, key) ? 2 : 4), fromLiteLLM(entry));
  }
  for (const [provider, { models } = {}] of Object.entries(sources.modelsDev ?? {})) {
    const other = provider === 'opencode' || provider === 'opencode-go' ? 3 : 4;
    for (const [id, model] of Object.entries(models ?? {})) {
      add(id, (key) => (isMaker(provider, key) ? 1 : other), fromModelsDev(model));
    }
  }

  const index: PricingIndex = {};
  for (const [key, { prices }] of offers) index[key] = medianPrice(prices);
  return index;
}

function medianPrice(prices: ModelPricing[]): ModelPricing {
  if (prices.length === 1) return prices[0]!;
  const sorted = prices
    .map((pricing) => ({ pricing, sum: pricing.input + pricing.output, text: JSON.stringify(pricing) }))
    .sort((a, b) => a.sum - b.sum || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
  return sorted[Math.floor(sorted.length / 2)]!.pricing;
}

const FAMILY_VENDORS = /^(?:claude|gpt|glm|gemini|grok|kimi|minimax|deepseek)/;
const familyCache = new WeakMap<PricingIndex, Map<string, Array<{ version: number[]; key: string }>>>();

function familyOf(key: string): { family: string; version: number[] } | null {
  if (!FAMILY_VENDORS.test(key) || /\d+b\b/.test(key)) return null;
  const version = (key.match(/\d+/g) ?? []).map(Number);
  if (version.length === 0) return null;
  return { family: key.replace(/\d+/g, '').replace(/[^a-z]+/g, '-').replace(/-$/, ''), version };
}

function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** A model newer than the price list: use the closest listed version of the same line. */
function closestRelative(key: string, index: PricingIndex): ModelPricing | null {
  const wanted = familyOf(key);
  if (!wanted) return null;
  let families = familyCache.get(index);
  if (!families) {
    families = new Map();
    for (const listed of Object.keys(index)) {
      const info = familyOf(withoutDate(listed));
      if (!info) continue;
      const members = families.get(info.family) ?? [];
      members.push({ version: info.version, key: listed });
      families.set(info.family, members);
    }
    for (const members of families.values()) members.sort((a, b) => compareVersions(a.version, b.version));
    familyCache.set(index, families);
  }
  const members = families.get(wanted.family);
  if (!members) return null;
  const older = members.filter((member) => compareVersions(member.version, wanted.version) <= 0).at(-1);
  return index[(older ?? members[0]!).key] ?? null;
}

const FREE: ModelPricing = { input: 0, output: 0, cachedInput: 0, cachedWrite: 0 };
const VARIANT_SUFFIX = /-(?:thinking|preview|exp|experimental|minimal|low|medium|high|xhigh|max)$/;

export function resolvePricing(model: string, index: PricingIndex): ModelPricing | null {
  let key = modelKey(model ?? '');
  if (!key) return null;
  const own = (id: string) => (Object.hasOwn(index, id) ? index[id]! : null);
  if (own(key)) return own(key);
  if (/[-:]free$/.test(key)) return FREE;

  key = withoutDate(key);
  if (own(key)) return own(key);

  if (key.endsWith('-fast')) {
    const base = resolvePricing(key.slice(0, -5), index);
    return base?.priority ?? base;
  }
  for (let base = key; VARIANT_SUFFIX.test(base);) {
    base = base.replace(VARIANT_SUFFIX, '');
    if (own(base)) return own(base);
  }
  return closestRelative(key, index);
}

export function costOf(pricing: ModelPricing, tokens: TokenCounts): number {
  const input = nonNegativeNumber(tokens.input);
  const output = nonNegativeNumber(tokens.output);
  const cached = nonNegativeNumber(tokens.cached);
  const written = nonNegativeNumber(tokens.written);
  const written1h = Math.min(written, nonNegativeNumber(tokens.written1h));
  const prices: PriceSet = pricing.above && input + cached + written > pricing.above.tokens ? pricing.above : pricing;
  return input * prices.input
    + output * prices.output
    + cached * prices.cachedInput
    + (written - written1h) * prices.cachedWrite
    + written1h * (prices.cachedWrite1h ?? prices.cachedWrite);
}
