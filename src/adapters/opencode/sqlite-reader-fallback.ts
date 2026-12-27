import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import initSqlJs from 'sql.js';
import type { TimeRangeFilter, RawSession, RawMessage, RawPart } from '../../domain/types.js';
import { findOpenCodeDbPath } from './paths.js';
import { nonNegativeNumber } from '../../utils/numbers.js';

type Row = Record<string, unknown>;
type SqliteHandle = {
  query(sql: string, params?: Array<string | number>): Iterable<Row>;
  close(): void;
};

const ID_CHUNK = 5_000;

/**
 * Node's built-in SQLite reads pages from disk, so database size does not matter.
 * `immutable` takes no locks and creates no side files next to OpenCode's database.
 */
async function openNative(file: string): Promise<SqliteHandle | null> {
  const emitWarning = process.emitWarning;
  try {
    // Node 22 prints an "experimental" warning on import, which would break the dashboard layout.
    process.emitWarning = () => {};
    const { DatabaseSync } = await import('node:sqlite');
    const url = pathToFileURL(file);
    url.search = '?mode=ro&immutable=1';
    const db = new DatabaseSync(url, { readOnly: true });
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    return {
      query: (sql, params = []) => db.prepare(sql).iterate(...params) as Iterable<Row>,
      close: () => db.close(),
    };
  } catch {
    return null; // older Node 22 without node:sqlite or file URLs
  } finally {
    process.emitWarning = emitWarning;
  }
}

/** Loads the whole file into memory, which only works below 2 GiB. */
async function openInMemory(file: string): Promise<SqliteHandle> {
  const size = fs.statSync(file).size;
  if (size >= 2 ** 31) {
    throw new Error(`${file} is larger than 2 GiB; Node.js 22.15 or newer is needed to read it`);
  }
  const SQL = await initSqlJs();
  const db = new SQL.Database(fs.readFileSync(file));
  return {
    *query(sql, params = []) {
      const stmt = db.prepare(sql);
      try {
        stmt.bind(params);
        while (stmt.step()) yield stmt.getAsObject();
      } finally {
        stmt.free();
      }
    },
    close: () => db.close(),
  };
}

export class SqliteReaderFallback {
  private db: SqliteHandle | null = null;

  async open(dbPath?: string): Promise<boolean> {
    const resolvedPath = dbPath ?? findOpenCodeDbPath();
    if (!resolvedPath || !fs.existsSync(resolvedPath)) return false;

    try {
      this.db = await openNative(resolvedPath) ?? await openInMemory(resolvedPath);
      return true;
    } catch (err) {
      process.stderr.write(`Warning: OpenCode database could not be read: ${err instanceof Error ? err.message : err}\n`);
      return false;
    }
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  getSessions(): RawSession[] {
    if (!this.db) return [];
    try {
      const rows = this.db.query(`
        SELECT s.id, s.time_created, s.project_id, s.directory, s.title,
               p.name as project_name
        FROM session s
        LEFT JOIN project p ON s.project_id = p.id
        ORDER BY s.time_created DESC
      `);

      const sessions: RawSession[] = [];
      for (const row of rows) {
        sessions.push({
          id: String(row.id ?? ''),
          createdAt: new Date(Number(row.time_created)).toISOString(),
          project: String(row.project_name ?? row.directory ?? 'unknown'),
          metadata: {
            directory: row.directory,
            title: row.title,
            project_id: row.project_id,
          },
        });
      }
      return sessions;
    } catch {
      return [];
    }
  }

  getMessages(sessionIds: string[], range: TimeRangeFilter): RawMessage[] {
    if (!this.db || sessionIds.length === 0) return [];
    try {
      const fromMs = range.from.getTime();
      const toMs = range.to.getTime();
      const wanted = new Set(sessionIds);
      const rows = this.db.query(`
        SELECT id, session_id, time_created, data
        FROM message
        WHERE time_created >= ? AND time_created <= ?
        ORDER BY time_created ASC
      `, [fromMs, toMs]);

      const messages: RawMessage[] = [];

      for (const row of rows) {
        if (!wanted.has(String(row.session_id))) continue;
        try {
          const d = JSON.parse(row.data as string);

          if (d.role === 'assistant') {
            const tokens = d.tokens ?? {};
            const cache = tokens.cache ?? {};

            messages.push({
              id: String(row.id),
              sessionId: String(row.session_id),
              role: 'assistant',
              model: d.modelID ?? 'unknown',
              provider: d.providerID ?? 'unknown',
              inputTokens: nonNegativeNumber(tokens.input),
              // OpenCode keeps reasoning apart from output; providers bill it as output.
              outputTokens: nonNegativeNumber(tokens.output) + nonNegativeNumber(tokens.reasoning),
              cachedTokens: nonNegativeNumber(cache.read),
              writtenTokens: nonNegativeNumber(cache.write),
              costUsd: nonNegativeNumber(d.cost),
              createdAt: new Date(Number(row.time_created)).toISOString(),
              metadata: {
                agent: d.agent,
                mode: d.mode,
                reasoning: tokens.reasoning ?? 0,
                totalTokens: tokens.total ?? 0,
                cacheRead: cache.read ?? 0,
                cacheWrite: cache.write ?? 0,
              },
            });
          } else if (d.role === 'user') {
            const model = d.model ?? {};
            messages.push({
              id: String(row.id),
              sessionId: String(row.session_id),
              role: 'user',
              model: model.modelID ?? 'unknown',
              provider: model.providerID ?? 'unknown',
              inputTokens: 0,
              outputTokens: 0,
              cachedTokens: 0,
              writtenTokens: 0,
              costUsd: 0,
              createdAt: new Date(Number(row.time_created)).toISOString(),
              metadata: {
                agent: d.agent,
              },
            });
          }
        } catch {
          continue;
        }
      }
      return messages;
    } catch {
      return [];
    }
  }

  /** Tool calls of the given messages. */
  getParts(messageIds: string[]): RawPart[] {
    if (!this.db) return [];
    const parts: RawPart[] = [];
    try {
      for (let start = 0; start < messageIds.length; start += ID_CHUNK) {
        const ids = messageIds.slice(start, start + ID_CHUNK);
        const rows = this.db.query(`
          SELECT id, message_id,
                 json_extract(data, '$.tool') AS tool,
                 json_extract(data, '$.state.input.command') AS command
          FROM part
          WHERE message_id IN (${ids.map(() => '?').join(',')})
            AND json_valid(data) AND json_extract(data, '$.type') = 'tool'
        `, ids);
        for (const row of rows) {
          parts.push({
            id: String(row.id),
            messageId: String(row.message_id),
            type: 'tool-call',
            name: String(row.tool ?? 'unknown'),
            text: typeof row.command === 'string' ? row.command : '',
          });
        }
      }
      return parts;
    } catch {
      return parts;
    }
  }
}
