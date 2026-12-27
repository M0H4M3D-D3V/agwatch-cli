import type { TimeRangeFilter, UsageEvent } from '../../domain/types.js';
import { resolveClaudePaths } from './paths.js';
import { mergeRepeatedCalls, parseJsonlFile, type ParsedClaudeEntry } from './reader.js';
import { mapClaudeEntries } from './mapper.js';
import { initPricing } from '../opencode/mapper.js';
import type { AgentConfig } from '../../config/agents.js';

export class ClaudeAdapter {
  constructor(private readonly agentConfig?: AgentConfig) {}

  async loadEvents(range: TimeRangeFilter): Promise<UsageEvent[]> {
    await initPricing();

    const files = resolveClaudePaths(this.agentConfig);
    if (files.length === 0) return [];

    const fromMs = range.from.getTime();
    const toMs = range.to.getTime();

    const allEntries: ParsedClaudeEntry[] = [];
    for (const file of files) {
      for (const entry of await parseJsonlFile(file, fromMs, toMs)) allEntries.push(entry);
    }

    return mapClaudeEntries(mergeRepeatedCalls(allEntries), this.agentConfig?.id);
  }
}
