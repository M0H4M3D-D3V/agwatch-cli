import type { RawSession, RawMessage, RawPart, UsageEvent } from '../../domain/types.js';
import { displayModel } from '../../services/model-pricing.js';
import { estimateCost, fetchPricing } from '../../services/pricing-fetcher.js';
import { nonNegativeNumber } from '../../utils/numbers.js';

export async function initPricing(): Promise<void> {
  try {
    await fetchPricing();
  } catch {}
}

export function mapToUsageEvents(
  sessions: RawSession[],
  messages: RawMessage[],
  parts: RawPart[],
  agentId = 'opencode',
): UsageEvent[] {
  const sessionMap = new Map(sessions.map((s) => [s.id, s]));
  const messageParts = new Map<string, RawPart[]>();
  for (const part of parts) {
    const existing = messageParts.get(part.messageId) ?? [];
    existing.push(part);
    messageParts.set(part.messageId, existing);
  }

  const events: UsageEvent[] = [];

  for (const msg of messages) {
    if (msg.role !== 'assistant') continue;

    const session = sessionMap.get(msg.sessionId);
    if (!session) continue;

    const msgParts = messageParts.get(msg.id) ?? [];

    const toolNames: string[] = [];
    const shellCommands: string[] = [];
    const mcpServers: string[] = [];

    for (const part of msgParts) {
      if (part.type === 'tool-call' && part.name) {
        toolNames.push(normalizeToolName(part.name));

        if (part.name === 'bash' && part.text) {
          const command = extractShellCommand(part.text);
          if (command) shellCommands.push(command);
        }

        if (part.name.startsWith('mcp__') || part.name.includes('mcp')) {
          mcpServers.push(normalizeMcpServer(part.name));
        }
      }
    }

    const model = msg.model ?? '';
    const inputTokens = nonNegativeNumber(msg.inputTokens);
    const outputTokens = nonNegativeNumber(msg.outputTokens);
    const cachedTokens = nonNegativeNumber(msg.cachedTokens);
    const writtenTokens = nonNegativeNumber(msg.writtenTokens);
    const storedCost = nonNegativeNumber(msg.costUsd);

    events.push({
      agentId,
      ts: msg.createdAt || session.createdAt,
      sessionId: msg.sessionId,
      project: normalizeProject(session.project),
      activity: 'General',
      provider: normalizeProvider(msg.provider ?? ''),
      model: displayModel(model),
      inputTokens,
      outputTokens,
      cachedTokens,
      writtenTokens,
      costUsd: storedCost > 0 ? storedCost : estimateCost(model, {
        input: inputTokens, output: outputTokens, cached: cachedTokens, written: writtenTokens,
      }),
      callCount: 1,
      toolNames: toolNames.length > 0 ? toolNames : undefined,
      toolName: toolNames[0],
      shellCommands: shellCommands.length > 0 ? shellCommands : undefined,
      shellCommand: shellCommands[0],
      mcpServers: mcpServers.length > 0 ? mcpServers : undefined,
      mcpServer: mcpServers[0],
    });
  }

  return events;
}

function normalizeProject(project?: string): string {
  if (!project || project === 'undefined' || project === 'null') return 'unknown';
  const cleaned = project.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = cleaned.split('/');
  return parts[parts.length - 1] || 'unknown';
}

function normalizeProvider(provider: string): string {
  const lower = (provider ?? '').toLowerCase();
  if (lower.includes('openai')) return 'openai';
  if (lower.includes('anthropic')) return 'anthropic';
  if (lower.includes('google') || lower.includes('gemini')) return 'google';
  if (lower.includes('xai') || lower.includes('x-ai')) return 'xai';
  if (lower.includes('zai')) return 'zai';
  return provider || 'unknown';
}

function normalizeToolName(name: string): string {
  const lower = name.toLowerCase().trim();
  if (lower === 'bash' || lower === 'shell' || lower === 'exec') return 'Bash';
  if (lower === 'read' || lower === 'fileread' || lower === 'file_read') return 'Read';
  if (lower === 'write' || lower === 'filewrite' || lower === 'file_write') return 'Write';
  if (lower === 'edit' || lower === 'fileedit' || lower === 'file_edit') return 'Edit';
  if (lower === 'grep') return 'Grep';
  if (lower === 'glob') return 'Glob';
  if (lower === 'search') return 'Search';
  if (lower === 'list') return 'List';
  if (lower === 'todowrite' || lower === 'todo_write') return 'TodoWrite';
  if (lower === 'task') return 'Task';
  if (lower === 'webfetch' || lower === 'web_fetch') return 'WebFetch';
  if (lower === 'skill') return 'Skill';
  if (lower.startsWith('mcp__')) return name;
  return name || 'unknown';
}

function extractShellCommand(text: string): string {
  const firstLine = text.split('\n')[0]?.trim() ?? '';
  const tokens = firstLine.split(/\s+/);
  const cmd = tokens[0] ?? '';
  if (!cmd) return '';
  const base = cmd.replace(/\\/g, '/').split('/').pop() ?? cmd;
  return base;
}

function normalizeMcpServer(name: string): string {
  if (name.startsWith('mcp__')) {
    const parts = name.slice(5).split('__');
    return parts[0] ?? name;
  }
  return name;
}
