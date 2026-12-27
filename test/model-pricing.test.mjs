import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildPricingIndex, costOf, displayModel, resolvePricing } from '../dist/services/model-pricing.js';

const M = 1_000_000;
const perM = (pricing) => pricing && [pricing.input, pricing.output].map((price) => Math.round(price * M * 1000) / 1000);
const bundled = JSON.parse(fs.readFileSync(new URL('../data/pricing.json', import.meta.url), 'utf8'));

const index = buildPricingIndex({
  liteLLM: {
    'claude-opus-9-1': {
      input_cost_per_token: 4 / M, output_cost_per_token: 20 / M, cache_read_input_token_cost: 0.2 / M,
      cache_creation_input_token_cost: 5 / M, cache_creation_input_token_cost_above_1hr: 8 / M,
    },
    'gpt-9': {
      input_cost_per_token: 5 / M, output_cost_per_token: 30 / M,
      input_cost_per_token_above_272k_tokens: 10 / M, output_cost_per_token_above_272k_tokens: 45 / M,
      input_cost_per_token_priority: 12 / M, output_cost_per_token_priority: 70 / M,
    },
    'reseller/glm-9': { input_cost_per_token: 99 / M, output_cost_per_token: 99 / M },
    'reseller/only-here': { input_cost_per_token: 1 / M, output_cost_per_token: 2 / M },
    'image-model': { output_cost_per_image: 1 },
  },
  modelsDev: {
    zai: { models: { 'glm-9': { cost: { input: 1.4, output: 4.4 } } } },
    anthropic: { models: { 'claude-opus-9-1': { cost: { input: 77, output: 77 } } } },
  },
});

test('both price lists are merged and the maker of a model beats resellers', () => {
  assert.deepEqual(perM(resolvePricing('glm-9', index)), [1.4, 4.4]);
  assert.deepEqual(perM(resolvePricing('only-here', index)), [1, 2]);
  assert.deepEqual(perM(resolvePricing('claude-opus-9-1', index)), [4, 20]);
  assert.equal(index['image-model'], undefined);
});

test('the order of sellers in a list never changes a price', () => {
  const offer = (input) => ({ models: { 'glm-9': { cost: { input, output: input } }, 'odd-model': { cost: { input, output: input } } } });
  const sellers = { cheap: offer(1), zai: offer(5), fair: offer(2), alibaba: offer(3), pricey: offer(90) };
  const reversed = Object.fromEntries(Object.entries(sellers).reverse());
  const forward = buildPricingIndex({ modelsDev: sellers });
  assert.deepEqual(perM(forward['glm-9']), [5, 5]);
  assert.deepEqual(perM(forward['odd-model']), [3, 3]);
  assert.deepEqual(buildPricingIndex({ modelsDev: reversed }), forward);
});

test('model ids are matched through dates, provider paths, regions, and variants', () => {
  for (const id of [
    'claude-opus-9-1-20260101', 'anthropic/claude-opus-9.1', 'us.anthropic.claude-opus-9-1-20260101-v1:0',
    'claude-opus-9-1@20260101', 'claude-opus-9-1[1m]', 'claude-opus-9-1-thinking',
  ]) assert.deepEqual(perM(resolvePricing(id, index)), [4, 20], id);
  assert.deepEqual(perM(resolvePricing('gpt-9-fast', index)), [12, 70]);
  assert.deepEqual(perM(resolvePricing('something-free', index)), [0, 0]);
  assert.equal(resolvePricing('never-heard-of-it', index), null);
  assert.equal(resolvePricing('', index), null);
  assert.equal(resolvePricing('constructor', index), null);
});

test('a model newer than the list uses the closest version of the same line', () => {
  assert.deepEqual(perM(resolvePricing('claude-opus-9-7', index)), [4, 20]);
  assert.equal(resolvePricing('claude-sonnet-9-7', index), null);
});

test('cost covers cache writes, one-hour cache writes, and long-prompt rates', () => {
  const opus = resolvePricing('claude-opus-9-1', index);
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
  near(costOf(opus, { input: M, output: M, cached: M, written: M }), 4 + 20 + 0.2 + 5);
  near(costOf(opus, { input: 0, output: 0, cached: 0, written: M, written1h: M }), 8);
  const gpt = resolvePricing('gpt-9', index);
  near(costOf(gpt, { input: 272_000, output: 1000, cached: 0, written: 0 }), 0.272 * 5 + 0.03);
  near(costOf(gpt, { input: 200_000, output: 1000, cached: 100_000, written: 0 }), 0.2 * 10 + 0.1 * 1 + 0.045);
});

test('reports show the real model instead of an older family name', () => {
  assert.equal(displayModel('claude-opus-5-6-20261101'), 'anthropic/claude-opus-5-6');
  assert.equal(displayModel('gpt-6.3-astra'), 'openai/gpt-6.3-astra');
  assert.equal(displayModel('glm-5.1'), 'glm-5.1');
  assert.equal(displayModel(''), 'unknown');
});

test('the shipped price list covers current models of every supported agent', () => {
  assert.ok(Object.keys(bundled.pricing).length > 3000);
  const expected = {
    'claude-opus-5-6': [4, 20], 'claude-opus-5-5': [4, 20], 'claude-opus-4-8': [5, 25], 'claude-fable-5-2': [8, 40],
    'claude-sonnet-5-6': [2, 10], 'claude-haiku-5-5': [0.1, 0.5], 'gpt-6.3-astra': [8, 40], 'gpt-6.2-sol': [2, 10],
    'gpt-5.6-sol': [5, 30], 'gpt-5.6-terra': [2, 12], 'gpt-5.6-luna': [0.2, 1.2], 'gpt-5.3-codex': [1.75, 14],
    'glm-5.1': [1.4, 4.4], 'kimi-k2.6': [0.95, 4], 'minimax-m2.7': [0.3, 1.2],
  };
  for (const [model, price] of Object.entries(expected)) assert.deepEqual(perM(resolvePricing(model, bundled.pricing)), price, model);
});

test('without a network connection the shipped price list is used', (t) => {
  const xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'agwatch-offline-'));
  t.after(() => fs.rmSync(xdg, { recursive: true, force: true }));
  const url = new URL('../dist/services/pricing-fetcher.js', import.meta.url).href;
  const script = `globalThis.fetch = async () => { throw new Error('offline'); };
    const p = await import(${JSON.stringify(url)}); await p.fetchPricing();
    process.stdout.write(JSON.stringify([p.getModelPricing('claude-opus-5-6').input, p.getPricingTimestamp()]));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, XDG_CONFIG_HOME: xdg } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [4 / M, bundled.ts]);
  assert.equal(fs.existsSync(path.join(xdg, 'agwatch', 'pricing-cache.json')), false);
});
