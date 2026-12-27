import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeAdapter } from '../dist/adapters/claude/index.js';
import { CodexAdapter } from '../dist/adapters/codex/index.js';
import { SqliteReaderFallback } from '../dist/adapters/opencode/sqlite-reader-fallback.js';

globalThis.fetch = async () => { throw new Error('offline fixture'); };

const range = { from: new Date('2026-07-14T00:00:00.000Z'), to: new Date('2026-07-14T23:59:59.999Z'), label: 'fixture' };
const ts = '2026-07-14T12:00:00.000Z';
const lines = (...rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agwatch-count-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const claudeLine = (id, output, content = [], extra = {}) => ({
  type: 'assistant', timestamp: ts, sessionId: 's1', cwd: '/work/app', ...extra,
  message: {
    id, model: 'claude-opus-5-6', content,
    usage: {
      input_tokens: 10, output_tokens: output, cache_read_input_tokens: 100, cache_creation_input_tokens: 50,
      cache_creation: { ephemeral_1h_input_tokens: 50 },
    },
  },
});
const bash = (id, command) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });

test('Claude counts an API call once and keeps the tools of all its lines', async (t) => {
  const root = tempDir(t);
  const file = path.join(root, 'project', 's1.jsonl');
  write(file, lines(
    claudeLine('msg_1', 1, [{ type: 'text', text: 'hi' }]),
    claudeLine('msg_1', 7, [bash('t1', 'git status')]),
    claudeLine('msg_1', 7, [bash('t2', 'npm test')]),
    claudeLine('msg_2', 3),
  ));
  // A resumed session copies earlier lines into its own file.
  write(path.join(root, 'project', 's2.jsonl'), lines(claudeLine('msg_1', 7, [bash('t1', 'git status')], { sessionId: 's2' })));
  write(path.join(root, 'project', 's1', 'subagents', 'agent-1.jsonl'), lines(claudeLine('msg_3', 5)));

  const adapter = new ClaudeAdapter({ id: 'claude', label: 'C', enabled: true, source: 'claude', type: 'jsonl', paths: [root] });
  const events = await adapter.loadEvents(range);
  assert.equal(events.length, 3);
  const first = events.find((event) => event.toolNames);
  assert.equal(first.outputTokens, 7);
  assert.deepEqual(first.shellCommands.toSorted(), ['git', 'npm']);
  assert.equal(first.model, 'anthropic/claude-opus-5-6');
  const expected = (10 * 4 + 7 * 20 + 100 * 0.2 + 50 * 8) / 1e6;
  assert.ok(Math.abs(first.costUsd - expected) < 1e-12, String(first.costUsd));

  // Asking again picks up lines added since.
  fs.appendFileSync(file, lines(claudeLine('msg_4', 1)));
  assert.equal((await adapter.loadEvents(range)).length, 4);
  assert.equal((await adapter.loadEvents(range)).find((event) => event.toolNames).shellCommands.length, 2);
});

const usage = { input_tokens: 1000, cached_input_tokens: 900, cache_write_input_tokens: 0, output_tokens: 50, total_tokens: 1050 };
const tokenCount = (total) => ({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total }, last_token_usage: usage } } });
const record = { timestamp: ts, type: 'token_usage_record', payload: { model: 'gpt-6.3-astra', usage } };
const exec = (input) => ({ timestamp: ts, type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input } });
const context = { timestamp: ts, type: 'turn_context', payload: { cwd: '/work/app', model: 'gpt-6.3-astra' } };
const codex = (root) => new CodexAdapter({ id: 'codex', label: 'X', enabled: true, source: 'codex', type: 'jsonl', paths: [root] });

test('Codex counts each call once and does not bill cached input twice', async (t) => {
  const root = tempDir(t);
  write(path.join(root, 'a.jsonl'), lines(
    context, exec('await tools.exec_command({cmd:"git status --short"})'), record, tokenCount(1050),
    tokenCount(1050), record, tokenCount(2100),
  ));
  const events = await codex(root).loadEvents(range);
  assert.equal(events.length, 2);
  assert.deepEqual([events[0].inputTokens, events[0].cachedTokens, events[0].outputTokens], [100, 900, 50]);
  assert.deepEqual([events[0].toolNames, events[0].shellCommands, events[1].toolNames], [['Bash'], ['git'], undefined]);
  const expected = (100 * 8 + 900 * 0.4 + 50 * 40) / 1e6;
  assert.ok(Math.abs(events[0].costUsd - expected) < 1e-12, String(events[0].costUsd));
});

test('Codex logs that only have usage records are still counted', async (t) => {
  const root = tempDir(t);
  write(path.join(root, 'b.jsonl'), lines(context, exec('x'), record, exec('y'), record));
  const events = await codex(root).loadEvents(range);
  assert.deepEqual(events.map((event) => event.toolNames), [['Bash'], ['Bash']]);
});

test('OpenCode SQLite reads messages, reasoning tokens, and tool calls', async (t) => {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { return t.skip('no node:sqlite'); }
  const file = path.join(tempDir(t), 'open code #1.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE project(id, name); CREATE TABLE session(id, time_created, project_id, directory, title);
    CREATE TABLE message(id, session_id, time_created, data); CREATE TABLE part(id, message_id, session_id, data);
    INSERT INTO session VALUES ('s', 1, null, '/work/app', 't');`);
  const at = Date.parse(ts);
  const data = JSON.stringify({ role: 'assistant', modelID: 'gpt-5.6-sol', providerID: 'openai', tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 0 } } });
  db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('m', 's', at, data);
  db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('old', 's', at - 10 * 86400000, data);
  db.prepare('INSERT INTO part VALUES (?,?,?,?)').run('p', 'm', 's', JSON.stringify({ type: 'tool', tool: 'bash', state: { input: { command: 'npm test' } } }));
  db.prepare('INSERT INTO part VALUES (?,?,?,?)').run('q', 'm', 's', '{broken');
  db.close();

  const reader = new SqliteReaderFallback();
  assert.equal(await reader.open(file), true);
  const messages = reader.getMessages(reader.getSessions().map((session) => session.id), range);
  assert.deepEqual(messages.map((message) => [message.id, message.outputTokens]), [['m', 5]]);
  assert.deepEqual(reader.getParts(['m']).map((part) => [part.name, part.text]), [['bash', 'npm test']]);
  reader.close();
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});
