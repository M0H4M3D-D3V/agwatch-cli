import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { AgentConfig } from '../../config/agents.js';
import { resolveAgentPaths } from '../../config/agents.js';

const CLAUDE_DIR = path.join(os.homedir(), '.claude', 'projects');

export function findClaudeProjectDirs(): string[] {
  if (!fs.existsSync(CLAUDE_DIR)) return [];
  try {
    return fs.readdirSync(CLAUDE_DIR)
      .filter(name => {
        const full = path.join(CLAUDE_DIR, name);
        return fs.statSync(full).isDirectory();
      })
      .map(name => path.join(CLAUDE_DIR, name));
  } catch (err) {
    if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'EACCES') {
      process.stderr.write(`Warning: Permission denied reading ${CLAUDE_DIR}: ${err.message}\n`);
    }
    return [];
  }
}

const MAX_DEPTH = 6;

/** Includes subagent logs, which sit below the session: <project>/<session>/subagents/*.jsonl */
function collectJsonlFiles(dir: string, files: Set<string>, depth = 0): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'EACCES') {
      process.stderr.write(`Warning: Permission denied reading ${dir}: ${err.message}\n`);
    }
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry);
    try {
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        if (depth < MAX_DEPTH) collectJsonlFiles(full, files, depth + 1);
      } else if (entry.endsWith('.jsonl') && stat.isFile()) {
        files.add(path.resolve(full));
      }
    } catch { /* removed while reading, or a dangling link */ }
  }
}

export function resolveClaudePaths(agentConfig?: AgentConfig): string[] {
  const files = new Set<string>();
  const roots = agentConfig ? resolveAgentPaths(agentConfig) : findClaudeProjectDirs();
  for (const root of roots) {
    try {
      if (!fs.statSync(root).isFile()) collectJsonlFiles(root, files);
      else if (root.endsWith('.jsonl')) files.add(path.resolve(root));
    } catch { /* removed while reading */ }
  }
  return [...files];
}

export function projectDirToName(dirName: string): string {
  const cleaned = dirName
    .replace(/^[A-Za-z]--/, m => m[0].toUpperCase() + ':/')
    .replace(/^--/, '/')
    .replace(/--/g, '/');
  const parts = cleaned.split(/[/\\]/);
  return parts[parts.length - 1] || dirName;
}
