import fs, { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { nonNegativeNumber } from '../../utils/numbers.js';

type ClaudeMessage = {
  type: string;
  timestamp?: string;
  sessionId?: string;
  cwd?: string;
  message?: {
    id?: string;
    role?: string;
    model?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_creation?: { ephemeral_1h_input_tokens?: number };
    };
    content?: Array<{
      type: string;
      id?: string;
      name?: string;
      input?: Record<string, unknown>;
    }>;
  };
};

export type ParsedClaudeEntry = {
  type: 'assistant';
  /** API message id. Claude Code repeats it on one line per content block. */
  messageId?: string;
  timestamp: string;
  sessionId: string;
  project: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  writtenTokens: number;
  writtenTokens1h: number;
  toolCalls: ClaudeToolCall[];
};

export type ClaudeToolCall = { id?: string; name: string; command?: string };

type CachedFile = { size: number; mtimeMs: number; entries: ParsedClaudeEntry[] };
// Watch mode and range changes re-read only the files that changed.
const fileCache = new Map<string, CachedFile>();

export async function parseJsonlFile(
  filePath: string,
  fromMs: number,
  toMs: number,
): Promise<ParsedClaudeEntry[]> {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return [];
  }
  // Session logs only grow, so nothing in this file is newer than its last write.
  if (stat.mtimeMs < fromMs) return [];

  let cached = fileCache.get(filePath);
  if (!cached || cached.size !== stat.size || cached.mtimeMs !== stat.mtimeMs) {
    cached = { size: stat.size, mtimeMs: stat.mtimeMs, entries: await readEntries(filePath) };
    fileCache.set(filePath, cached);
  }
  return cached.entries.filter((entry) => {
    const ms = Date.parse(entry.timestamp);
    return ms >= fromMs && ms <= toMs;
  });
}

/** Combine the repeated lines of each API call, also across resumed session files. */
export function mergeRepeatedCalls(entries: ParsedClaudeEntry[]): ParsedClaudeEntry[] {
  const merged: ParsedClaudeEntry[] = [];
  const byId = new Map<string, ParsedClaudeEntry>();
  for (const entry of entries) {
    const first = entry.messageId ? byId.get(entry.messageId) : undefined;
    if (!first) {
      const copy = { ...entry, toolCalls: [...entry.toolCalls] };
      merged.push(copy);
      if (entry.messageId) byId.set(entry.messageId, copy);
      continue;
    }
    // Usage is cumulative for the call: early lines can hold partial counts.
    first.inputTokens = Math.max(first.inputTokens, entry.inputTokens);
    first.outputTokens = Math.max(first.outputTokens, entry.outputTokens);
    first.cachedTokens = Math.max(first.cachedTokens, entry.cachedTokens);
    first.writtenTokens = Math.max(first.writtenTokens, entry.writtenTokens);
    first.writtenTokens1h = Math.max(first.writtenTokens1h, entry.writtenTokens1h);
    for (const call of entry.toolCalls) {
      if (!call.id || !first.toolCalls.some((known) => known.id === call.id)) first.toolCalls.push(call);
    }
  }
  return merged;
}

async function readEntries(filePath: string): Promise<ParsedClaudeEntry[]> {
  const results: ParsedClaudeEntry[] = [];
  let projectFromCwd = '';

  let rl: ReturnType<typeof createInterface>;
  try {
    rl = createInterface({
      input: createReadStream(filePath, 'utf8'),
      crlfDelay: Infinity,
    });
  } catch {
    return results;
  }

  for await (const line of rl) {
    // Most of a log is tool output. Parsing only the lines that matter keeps large histories fast.
    if (!line.includes('"assistant"') && (projectFromCwd || !line.includes('"cwd"'))) continue;
    let obj: ClaudeMessage;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (!projectFromCwd && obj.cwd) {
      projectFromCwd = extractProject(obj.cwd);
    }

    if (obj.type !== 'assistant' || !obj.message) continue;

    const model = obj.message.model ?? '';
    if (!model || model.startsWith('<')) continue;

    const ts = obj.timestamp;
    if (!ts) continue;
    const tsMs = new Date(ts).getTime();
    if (!Number.isFinite(tsMs)) continue;

    const usage = obj.message.usage ?? {};
    const content = Array.isArray(obj.message.content) ? obj.message.content : [];
    const toolCalls: ClaudeToolCall[] = [];

    for (const block of content) {
      if (block.type === 'tool_use' && block.name) {
        const command = block.name === 'Bash' && typeof block.input?.command === 'string'
          ? extractShellCommand(block.input.command)
          : '';
        toolCalls.push({ id: block.id, name: block.name, command: command || undefined });
      }
    }

    results.push({
      type: 'assistant',
      messageId: obj.message.id,
      timestamp: ts,
      sessionId: obj.sessionId ?? filePath,
      project: projectFromCwd || 'unknown',
      model,
      inputTokens: nonNegativeNumber(usage.input_tokens),
      outputTokens: nonNegativeNumber(usage.output_tokens),
      cachedTokens: nonNegativeNumber(usage.cache_read_input_tokens),
      writtenTokens: nonNegativeNumber(usage.cache_creation_input_tokens),
      writtenTokens1h: nonNegativeNumber(usage.cache_creation?.ephemeral_1h_input_tokens),
      toolCalls,
    });
  }

  return results;
}

function extractShellCommand(text: string): string {
  const firstLine = text.split('\n')[0]?.trim() ?? '';
  const tokens = firstLine.split(/\s+/);
  const cmd = tokens[0] ?? '';
  if (!cmd) return '';
  const base = cmd.replace(/\\/g, '/').split('/').pop() ?? cmd;
  return base;
}

function extractProject(cwd: string): string {
  const cleaned = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = cleaned.split('/');
  return parts[parts.length - 1] || 'unknown';
}
