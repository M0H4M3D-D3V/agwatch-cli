import type { ProviderUsageData } from './types.js';
import type { ProviderSession } from './session.js';
import { httpRequest } from './http-client.js';
import { ProviderScrapeError, toProviderScrapeError } from './errors.js';
import { CHROME_UA } from './constants.js';
import type { ProviderUsageLimit } from './types.js';
import { clampPct, formatDateShort } from './format-utils.js';
import { extractUsageLimits, legacyFieldsFromLimits } from './usage-limits.js';

type GoUsageWindow = {
  status?: string;
  resetInSec?: number;
  usagePercent?: number;
};

type GoSubscriptionData = {
  rollingUsage?: GoUsageWindow;
  weeklyUsage?: GoUsageWindow;
  monthlyUsage?: GoUsageWindow;
  [key: string]: GoUsageWindow | undefined;
};

type ConsoleMeter = {
  usedMicroCents?: string | number;
  limitMicroCents?: string | number;
  resetsAt?: string | null;
};

const CONSOLE_API = 'https://opencode.ai/console/api';
const CONSOLE_METERS: Array<[string, string]> = [
  ['fiveHour', 'Rolling usage'],
  ['week', 'Weekly'],
  ['month', 'Monthly'],
];

/**
 * OpenCode moved the Go page to its new console in September 2026. Workspaces
 * that have not moved yet still serve the old page, so it stays as a fallback.
 */
export async function fetchOpenCodeGoUsageApi(
  session: ProviderSession,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProviderUsageData> {
  let consoleError: ProviderScrapeError;
  try {
    return await fetchConsoleUsage(session, timeoutMs, signal);
  } catch (err) {
    signal?.throwIfAborted();
    consoleError = toProviderScrapeError(err);
  }
  try {
    return await fetchLegacyPageUsage(session, timeoutMs, signal);
  } catch {
    signal?.throwIfAborted();
    // The old page sends everybody to the login screen now, so its "unauthorized"
    // says nothing about the session. Only the console's answer counts.
    throw consoleError;
  }
}

async function consoleGet(path: string, session: ProviderSession, timeoutMs: number, signal?: AbortSignal, orgId?: string): Promise<unknown> {
  const res = await httpRequest({
    url: `${CONSOLE_API}${path}`,
    redirect: 'manual',
    timeoutMs,
    signal,
    headers: {
      'accept': 'application/json',
      'cookie': session.cookieHeader,
      'user-agent': CHROME_UA,
      ...(orgId ? { 'x-org-id': orgId } : {}),
    },
  });
  if (res.status === 401 || (res.status >= 300 && res.status < 400)) {
    throw new ProviderScrapeError('unauthorized', `OpenCode console session rejected (${res.status})`, false);
  }
  if (res.status === 404) throw new ProviderScrapeError('endpoint_not_found', 'OpenCode console endpoint not found', false);
  if (!res.ok) throw new ProviderScrapeError('network_error', `OpenCode console request failed (${res.status})`, true);
  if (res.json === undefined) throw new ProviderScrapeError('payload_invalid', 'OpenCode console returned no JSON', true);
  return res.json;
}

async function fetchConsoleUsage(session: ProviderSession, timeoutMs: number, signal?: AbortSignal): Promise<ProviderUsageData> {
  const orgs = await consoleGet('/orgs', session, timeoutMs, signal);
  const ids = (Array.isArray(orgs) ? orgs : [])
    .map((org: { id?: unknown } | null) => org?.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  if (ids.length === 0) throw new ProviderScrapeError('payload_invalid', 'OpenCode workspace id not found', true);

  let failure: ProviderScrapeError | undefined;
  for (const id of ids) {
    try {
      const usage = parseOpenCodeGoConsoleStatus(await consoleGet('/go/status', session, timeoutMs, signal, id));
      if (usage) return usage;
    } catch (err) {
      signal?.throwIfAborted();
      failure ??= toProviderScrapeError(err);
    }
  }
  throw failure ?? new ProviderScrapeError('not_configured', 'No active OpenCode Go subscription', false);
}

/** Returns null when the workspace has no Go subscription. */
export function parseOpenCodeGoConsoleStatus(payload: unknown): ProviderUsageData | null {
  const access = (payload as { access?: unknown } | null)?.access;
  if (payload === null || access === null) return null;
  const meters = (access as { meters?: Record<string, ConsoleMeter | null> } | undefined)?.meters;
  if (!meters) throw new ProviderScrapeError('payload_invalid', 'OpenCode Go status has no usage meters', true);

  const limits: ProviderUsageLimit[] = [];
  for (const [id, label] of CONSOLE_METERS) {
    const used = Number(meters[id]?.usedMicroCents);
    const limit = Number(meters[id]?.limitMicroCents);
    if (!Number.isFinite(used) || !(limit > 0)) continue;
    const resetAt = Date.parse(meters[id]?.resetsAt ?? '');
    limits.push({
      id,
      label,
      usedPercent: clampPct((used / limit) * 100),
      resetDate: Number.isFinite(resetAt) ? formatDateShort(new Date(resetAt)) : '--',
      ...(Number.isFinite(resetAt) ? { resetAt } : {}),
    });
  }
  if (limits.length === 0) throw new ProviderScrapeError('payload_invalid', 'OpenCode Go usage meters not recognised', true);
  return {
    providerId: 'opencodego',
    providerLabel: 'OpenCode Go',
    color: '#FF8C42',
    ...legacyFieldsFromLimits(limits),
    limits,
    scrapedAt: Date.now(),
  };
}

async function fetchLegacyPageUsage(
  session: ProviderSession,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProviderUsageData> {
  const workspaceId = await discoverWorkspaceId(session, timeoutMs, signal);

  const htmlRes = await httpRequest({
    url: `https://opencode.ai/workspace/${workspaceId}/go`,
    redirect: 'follow',
    timeoutMs,
    signal,
    headers: {
      'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'cookie': session.cookieHeader,
      'user-agent': CHROME_UA,
    },
  });

  if (htmlRes.status === 401 || htmlRes.status === 403) {
    throw new ProviderScrapeError(
      'unauthorized',
      `OpenCode Go page unauthorized (${htmlRes.status})`,
      false,
    );
  }
  if (htmlRes.status === 404) {
    throw new ProviderScrapeError(
      'endpoint_not_found',
      'OpenCode Go workspace page not found',
      false,
    );
  }
  if (!htmlRes.ok) {
    throw new ProviderScrapeError(
      'network_error',
      `OpenCode Go page request failed (${htmlRes.status})`,
      true,
    );
  }

  const html = htmlRes.rawText;
  if (!html || html.length < 100) {
    throw new ProviderScrapeError(
      'payload_invalid',
      'OpenCode Go page returned empty response',
      true,
    );
  }

  const loginCheck = html.toLowerCase();
  if (loginCheck.includes('/auth') && !loginCheck.includes('workspace')) {
    throw new ProviderScrapeError(
      'unauthorized',
      'OpenCode Go page redirected to auth',
      false,
    );
  }

  return parseOpenCodeGoUsageHtml(html);
}

export function parseOpenCodeGoUsageHtml(html: string): ProviderUsageData {
  const data = extractEmbeddedUsageData(html);
  const embedded = data ? mapUsageData(data) : undefined;
  const pageText = parseUsageFromPageText(html);
  const limits = mergeUsageLimits([...(embedded?.limits ?? []), ...(pageText.limits ?? [])]);
  if (limits.length === 0) {
    throw new ProviderScrapeError('payload_invalid', 'Could not parse OpenCode Go usage data', true);
  }
  return {
    providerId: 'opencodego',
    providerLabel: 'OpenCode Go',
    color: '#FF8C42',
    ...legacyFieldsFromLimits(limits),
    limits,
    scrapedAt: Date.now(),
  };
}

function mergeUsageLimits(limits: ProviderUsageLimit[]): ProviderUsageLimit[] {
  const merged: ProviderUsageLimit[] = [];
  for (const limit of limits) {
    const key = limit.label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
    const duplicate = merged.find((entry) =>
      entry.label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_') === key
      && entry.usedPercent === limit.usedPercent,
    );
    if (!duplicate) merged.push(limit);
    else if (duplicate.resetDate === '--' && limit.resetDate !== '--') {
      duplicate.resetDate = limit.resetDate;
      duplicate.resetAt = limit.resetAt;
    }
  }
  return merged;
}

async function discoverWorkspaceId(
  session: ProviderSession,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const res = await httpRequest({
    url: 'https://opencode.ai/auth',
    redirect: 'manual',
    timeoutMs,
    signal,
    headers: {
      'accept': 'text/html',
      'cookie': session.cookieHeader,
      'user-agent': CHROME_UA,
    },
  });

  if (res.status === 401 || res.status === 403) {
    throw new ProviderScrapeError(
      'unauthorized',
      `OpenCode Go auth unauthorized (${res.status})`,
      false,
    );
  }

  if (res.status >= 300 && res.status < 400) {
    const location = res.headers['location'] || '';
    const match = location.match(/\/workspace\/([^/?#]+)/);
    if (match?.[1]) return match[1];
  }

  if (res.status === 200 || (res.status >= 300 && res.status < 400)) {
    const fallbackRes = await httpRequest<{ id?: string }[]>({
      url: 'https://opencode.ai/api/workspaces',
      timeoutMs,
      signal,
      headers: {
        'accept': 'application/json',
        'cookie': session.cookieHeader,
        'user-agent': CHROME_UA,
      },
    });
    if (fallbackRes.status === 401 || fallbackRes.status === 403) {
      throw new ProviderScrapeError('unauthorized', `OpenCode Go workspaces unauthorized (${fallbackRes.status})`, false);
    }
    if (Array.isArray(fallbackRes.json) && fallbackRes.json.length > 0 && fallbackRes.json[0]?.id) {
      return fallbackRes.json[0].id;
    }
  }

  throw new ProviderScrapeError(
    'payload_invalid',
    'OpenCode Go workspace id not found',
    true,
  );
}

function extractEmbeddedUsageData(html: string): GoSubscriptionData | null {
  const result: GoSubscriptionData = {};
  const pattern = /["']?([A-Za-z][A-Za-z0-9_]*(?:Usage|Limit|Quota))["']?\s*:\s*\$R\[\d+\]\s*=\s*\{([^}]{0,1200})\}/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const usagePercent = match[2].match(/["']?usagePercent["']?\s*:\s*["']?([\d.]+)/)?.[1];
    if (!usagePercent) continue;
    const resetInSec = match[2].match(/["']?resetInSec["']?\s*:\s*["']?(\d+)/)?.[1];
    result[match[1]] = {
      status: 'ok',
      resetInSec: resetInSec ? Number.parseInt(resetInSec, 10) : undefined,
      usagePercent: Number.parseFloat(usagePercent),
    };
  }
  return Object.keys(result).length > 0 ? result : null;
}

function parseUsageFromPageText(html: string): ProviderUsageData {
  const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const limits: ProviderUsageLimit[] = [];
  const pattern = /([A-Za-z0-9][A-Za-z0-9 -]{1,50}(?:Usage|Limit))\s*([\d.]+)\s*%/gi;
  const matches = [...text.matchAll(pattern)].map((match) => {
    const rawLabel = match[1].trim();
    const withoutPreviousReset = rawLabel
      .replace(/^.*\bResets?\s+in\s+\d+(?:\.\d+)?\s*(?:seconds?|minutes?|hours?|days?|weeks?|months?)\s+/i, '');
    const label = withoutPreviousReset.replace(/^.*\b(?:subscription|dashboard|overview|plan)\s+/i, '').trim();
    const labelOffset = Math.max(0, rawLabel.lastIndexOf(label));
    return { match, label, start: (match.index ?? 0) + labelOffset };
  });
  for (let index = 0; index < matches.length; index++) {
    const { match, label } = matches[index];
    const nextIndex = matches[index + 1]?.start ?? text.length;
    const following = text.slice((match.index ?? 0) + match[0].length, nextIndex);
    const reset = following.match(/Resets? in\s*(\d+(?:\.\d+)?\s*(?:seconds?|minutes?|hours?|days?|weeks?|months?))/i)?.[1]?.trim() ?? '--';
    const id = label;
    const usedPercent = clampPct(Number.parseFloat(match[2]));
    const duplicate = limits.find((limit) =>
      limit.label.toLowerCase() === label.toLowerCase() && limit.usedPercent === usedPercent,
    );
    if (!duplicate) limits.push({ id, label, usedPercent, resetDate: reset });
    else if (duplicate.resetDate === '--' && reset !== '--') duplicate.resetDate = reset;
  }

  return {
    providerId: 'opencodego',
    providerLabel: 'OpenCode Go',
    color: '#FF8C42',
    ...legacyFieldsFromLimits(limits),
    limits,
    scrapedAt: Date.now(),
  };
}

function mapUsageData(data: GoSubscriptionData): ProviderUsageData {
  const limits = extractUsageLimits(data, {
    aliases: { rollingUsage: 'Rolling usage', weeklyUsage: 'Weekly', monthlyUsage: 'Monthly' },
  });

  return {
    providerId: 'opencodego',
    providerLabel: 'OpenCode Go',
    color: '#FF8C42',
    ...legacyFieldsFromLimits(limits),
    limits,
    scrapedAt: Date.now(),
  };
}
