import type { UsageEvent } from '../../domain/types.js';
import type { ParsedClaudeEntry } from './reader.js';
import { displayModel } from '../../services/model-pricing.js';
import { estimateCost } from '../../services/pricing-fetcher.js';
import { nonNegativeNumber } from '../../utils/numbers.js';

function normalizeToolName(name: string): string {
  const lower = name.toLowerCase().trim();
  if (lower === 'bash') return 'Bash';
  if (lower === 'read' || lower === 'fileread') return 'Read';
  if (lower === 'write' || lower === 'filewrite') return 'Write';
  if (lower === 'edit' || lower === 'fileedit') return 'Edit';
  if (lower === 'glob') return 'Glob';
  if (lower === 'grep') return 'Grep';
  if (lower === 'webfetch' || lower === 'web_fetch') return 'WebFetch';
  if (lower === 'websearch' || lower === 'web_search') return 'WebSearch';
  if (lower === 'agent') return 'Agent';
  if (lower.startsWith('mcp__')) return name;
  return name || 'unknown';
}

export function mapClaudeEntries(entries: ParsedClaudeEntry[], agentId = 'claude'): UsageEvent[] {
  return entries.map((entry) => {
    const tools = entry.toolCalls.map((call) => call.name);
    const toolNames = tools.map(normalizeToolName);
    const shellCommands = entry.toolCalls.flatMap((call) => call.command ?? []);
    const inputTokens = nonNegativeNumber(entry.inputTokens);
    const outputTokens = nonNegativeNumber(entry.outputTokens);
    const cachedTokens = nonNegativeNumber(entry.cachedTokens);
    const writtenTokens = nonNegativeNumber(entry.writtenTokens);
    const mcpServers = tools
      .filter((tool) => tool.startsWith('mcp__'))
      .map((tool) => tool.slice(5).split('__')[0] ?? tool);

    return {
      agentId,
      ts: entry.timestamp,
      sessionId: entry.sessionId,
      project: entry.project,
      activity: 'General',
      provider: 'anthropic',
      model: displayModel(entry.model),
      inputTokens,
      outputTokens,
      cachedTokens,
      writtenTokens,
      costUsd: estimateCost(entry.model, {
        input: inputTokens, output: outputTokens, cached: cachedTokens, written: writtenTokens, written1h: entry.writtenTokens1h,
      }),
      callCount: 1,
      toolNames: toolNames.length > 0 ? toolNames : undefined,
      toolName: toolNames[0],
      shellCommands: shellCommands.length > 0 ? shellCommands : undefined,
      shellCommand: shellCommands[0],
      mcpServers: mcpServers.length > 0 ? mcpServers : undefined,
      mcpServer: mcpServers[0],
    };
  });
}
