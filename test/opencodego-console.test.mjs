import assert from 'node:assert/strict';
import test from 'node:test';

import { fetchOpenCodeGoUsageApi, parseOpenCodeGoConsoleStatus } from '../dist/providers/opencodego-api.js';

const session = { providerId: 'opencodego', cookieHeader: '__Host-console_session=x', cookiesByName: {} };
const status = { access: { meters: {
  fiveHour: { limitMicroCents: '1200000000', usedMicroCents: '300000000', resetsAt: '2026-12-26T15:00:00.000Z' },
  week: { limitMicroCents: '3000000000', usedMicroCents: '3000000000', resetsAt: null },
  month: { limitMicroCents: '6000000000', usedMicroCents: '600000000', resetsAt: '2027-01-01T00:00:00.000Z' },
} } };
const json = (body, code = 200) => new Response(JSON.stringify(body), { status: code });

function serve(t, routes) {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const seen = [];
  globalThis.fetch = async (url, init) => {
    const { pathname } = new URL(url);
    seen.push([pathname, init.headers['x-org-id']]);
    const route = Object.keys(routes).find((prefix) => pathname.startsWith(prefix));
    return route ? routes[route](init) : new Response('', { status: 404 });
  };
  return seen;
}

test('OpenCode Go reads the console and skips workspaces without a subscription', async (t) => {
  const seen = serve(t, {
    '/console/api/orgs': () => json([{ id: 'wrk_none' }, { id: 'wrk_go' }]),
    '/console/api/go/status': (init) => json(init.headers['x-org-id'] === 'wrk_go' ? status : { access: null }),
  });
  const usage = await fetchOpenCodeGoUsageApi(session, 1000);
  assert.deepEqual(usage.limits.map((limit) => [limit.label, limit.usedPercent]), [['Rolling usage', 25], ['Weekly', 100], ['Monthly', 10]]);
  assert.deepEqual([usage.sessionUsedPct, usage.weeklyUsedPct, usage.monthlyUsedPct], [25, 100, 10]);
  assert.equal(usage.limits[1].resetDate, '--');
  assert.deepEqual(seen.map(([, org]) => org), [undefined, 'wrk_none', 'wrk_go']);
});

test('OpenCode Go still reads workspaces on the old page', async (t) => {
  serve(t, {
    '/console/api/orgs': () => json({}, 404),
    '/auth': () => new Response('', { status: 302, headers: { location: '/workspace/wrk_old' } }),
    '/workspace/wrk_old/go': () => new Response(`workspace rollingUsage:$R[1]={usagePercent:34,resetInSec:3600}${' '.repeat(100)}`),
  });
  assert.equal((await fetchOpenCodeGoUsageApi(session, 1000)).limits[0].usedPercent, 34);
});

test('only a rejected console session counts as signed out', async (t) => {
  const login = { '/auth': () => new Response('', { status: 401 }) };
  serve(t, { ...login, '/console/api/orgs': () => json({}, 503) });
  await assert.rejects(fetchOpenCodeGoUsageApi(session, 1000), { code: 'network_error' });
  serve(t, { ...login, '/console/api/orgs': () => json({ _tag: 'Unauthorized' }, 401) });
  await assert.rejects(fetchOpenCodeGoUsageApi(session, 1000), { code: 'unauthorized' });
  serve(t, { ...login, '/console/api/orgs': () => json([{ id: 'wrk_a' }]), '/console/api/go/status': () => json(null) });
  await assert.rejects(fetchOpenCodeGoUsageApi(session, 1000), { code: 'not_configured' });
});

test('unknown console replies are reported instead of shown as zero', () => {
  assert.throws(() => parseOpenCodeGoConsoleStatus({}), { code: 'payload_invalid' });
  assert.throws(() => parseOpenCodeGoConsoleStatus({ access: { meters: {} } }), { code: 'payload_invalid' });
});
