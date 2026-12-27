// Refreshes data/pricing.json, the price list shipped with the package.
// Run before a release: npm run update-prices
import fs from 'node:fs';
import { downloadPricing, PRICING_SCHEMA_VERSION } from '../dist/services/pricing-fetcher.js';

const file = new URL('../data/pricing.json', import.meta.url);
const pricing = await downloadPricing({ requireAll: true });
const before = fs.existsSync(file) ? Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).pricing) : [];
// Drop floating point noise: 1.0000000000000001e-7 -> 1e-7
const tidy = (key, value) => (typeof value === 'number' ? Number(value.toPrecision(12)) : value);
const entries = Object.keys(pricing).sort().map((key) => `${JSON.stringify(key)}:${JSON.stringify(pricing[key], tidy)}`);

fs.mkdirSync(new URL('.', file), { recursive: true });
fs.writeFileSync(file, `{"schemaVersion":${PRICING_SCHEMA_VERSION},"ts":${Date.now()},"pricing":{\n${entries.join(',\n')}\n}}\n`);
console.log(`${entries.length} models (${entries.length - before.length >= 0 ? '+' : ''}${entries.length - before.length})`);
