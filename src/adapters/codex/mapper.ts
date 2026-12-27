import type { UsageEvent } from '../../domain/types.js';
import type { ParsedCodexEntry } from './reader.js';
import { displayModel } from '../../services/model-pricing.js';
import { estimateCost } from '../../services/pricing-fetcher.js';
import { nonNegativeNumber } from '../../utils/numbers.js';

export function mapCodexEntries(entries: ParsedCodexEntry[], agentId = 'codex'): UsageEvent[] {
  return entries.map((entry) => {
    const inputTokens = nonNegativeNumber(entry.inputTokens);
    const outputTokens = nonNegativeNumber(entry.outputTokens);
    const cachedTokens = nonNegativeNumber(entry.cachedTokens);
    const writtenTokens = nonNegativeNumber(entry.writtenTokens);
    const mcpServers = entry.tools
      .filter((tool) => tool.startsWith('mcp__'))
      .map((tool) => tool.slice(5).split('__')[0] ?? tool);

    return {
      agentId,
      ts: entry.timestamp,
      sessionId: entry.sessionId,
      project: entry.project,
      activity: 'General',
      provider: 'openai',
      model: displayModel(entry.model),
      inputTokens,
      outputTokens,
      cachedTokens,
      writtenTokens,
      costUsd: estimateCost(entry.model, {
        input: inputTokens, output: outputTokens, cached: cachedTokens, written: writtenTokens,
      }),
      callCount: 1,
      toolNames: entry.tools.length > 0 ? entry.tools : undefined,
      toolName: entry.tools[0],
      shellCommands: entry.bashCommands.length > 0 ? entry.bashCommands : undefined,
      shellCommand: entry.bashCommands[0] ?? entry.bashCommand,
      mcpServers: mcpServers.length > 0 ? mcpServers : undefined,
      mcpServer: mcpServers[0],
    };
  });
}
