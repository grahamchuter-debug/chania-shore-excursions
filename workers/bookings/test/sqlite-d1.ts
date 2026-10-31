/**
 * Test-only D1 stand-in backed by Node's built-in SQLite, with every migration applied.
 * Runs the Worker's real SQL (conditional inserts, RETURNING, ON CONFLICT) rather than a fake.
 */
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

type SqliteStatement = {
  run: (...params: unknown[]) => { changes: number | bigint; lastInsertRowid: number | bigint };
  get: (...params: unknown[]) => Record<string, unknown> | undefined;
  all: (...params: unknown[]) => Record<string, unknown>[];
};
type SqliteDatabase = { exec: (sql: string) => void; prepare: (sql: string) => SqliteStatement };

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (file: string) => SqliteDatabase };

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");

function normalise(value: unknown): unknown {
  if (value === undefined) throw new Error("D1_TYPE_ERROR: undefined is not a supported bind value");
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

class Statement {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly sql: string,
    private readonly params: unknown[] = [],
  ) {}

  bind(...params: unknown[]): Statement {
    return new Statement(this.db, this.sql, params.map(normalise));
  }

  private returnsRows(): boolean {
    return /^\s*(SELECT|WITH)\b/i.test(this.sql) || /\bRETURNING\b/i.test(this.sql);
  }

  async first<T>(column?: string): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.params);
    if (!row) return null;
    return (column ? row[column] : { ...row }) as T;
  }

  async all<T>(): Promise<{ results: T[]; success: true; meta: { changes: number } }> {
    if (this.returnsRows()) {
      const rows = this.db.prepare(this.sql).all(...this.params).map((r) => ({ ...r }));
      return { results: rows as T[], success: true, meta: { changes: rows.length } };
    }
    const info = this.db.prepare(this.sql).run(...this.params);
    return { results: [], success: true, meta: { changes: Number(info.changes) } };
  }

  async run<T>(): Promise<{ results: T[]; success: true; meta: { changes: number; last_row_id: number } }> {
    if (/\bRETURNING\b/i.test(this.sql)) {
      const rows = this.db.prepare(this.sql).all(...this.params).map((r) => ({ ...r }));
      return { results: rows as T[], success: true, meta: { changes: rows.length, last_row_id: 0 } };
    }
    const info = this.db.prepare(this.sql).run(...this.params);
    return { results: [], success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }

  async raw<T>(): Promise<T[]> {
    return this.db.prepare(this.sql).all(...this.params).map((r) => Object.values(r)) as T[];
  }
}

export type SqliteD1 = D1Database & { sqlite: SqliteDatabase; query: <T>(sql: string, ...params: unknown[]) => T[] };

/** `beforeMigration` runs SQL against the schema as it was just before the named migration file. */
export function createSqliteD1(beforeMigration: Record<string, (db: SqliteDatabase) => void> = {}): SqliteD1 {
  const db = new DatabaseSync(":memory:");
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
    beforeMigration[file]?.(db);
    db.exec(readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
  }
  // D1 runs each batch as one transaction, one at a time; chain them so concurrent callers queue too.
  let queue: Promise<unknown> = Promise.resolve();
  const runBatch = async (statements: Statement[]) => {
    db.exec("BEGIN");
    try {
      const results = [];
      for (const s of statements) results.push(await s.run());
      db.exec("COMMIT");
      return results;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };
  const d1 = {
    sqlite: db,
    prepare: (sql: string) => new Statement(db, sql),
    batch: (statements: Statement[]) => {
      const next = queue.then(() => runBatch(statements));
      queue = next.catch(() => undefined);
      return next;
    },
    exec: async (sql: string) => {
      db.exec(sql);
      return { count: 0, duration: 0 };
    },
    query: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params.map(normalise)) as T[],
  };
  return d1 as unknown as SqliteD1;
}
