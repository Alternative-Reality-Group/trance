/**
 * The runtime keeps everything in SQLite, through this small synchronous
 * interface. Every platform has a SQLite that fits it: `node:sqlite` in Node,
 * `bun:sqlite`, SQLite compiled to WebAssembly in browsers and workers,
 * op-sqlite or expo-sqlite on phones, D1-style bindings on servers. An adapter
 * is a few dozen lines; see src/platforms for two of them.
 */
export type SqlValue = string | number | bigint | null | Uint8Array;

export interface SqlStatement {
  run(...params: SqlValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: SqlValue[]): any;
  all(...params: SqlValue[]): any[];
}

export interface SqlDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  close(): void;
}

/** The database as the kernel uses it: the platform's SQLite plus transactions and a statement cache. */
export interface DB extends SqlDatabase {
  /** Wrap `fn` so that it runs in one transaction. Nested calls become savepoints. */
  transaction<T>(fn: () => T): () => T;
}

/** Each entry runs once, in order. Append only; never edit a shipped migration. */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE events (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    ts        REAL NOT NULL,
    type      TEXT NOT NULL,
    actor     TEXT NOT NULL,
    plan_id   TEXT,
    node_id   TEXT,
    caused_by INTEGER REFERENCES events(id),
    data      TEXT NOT NULL
  );
  CREATE INDEX events_plan ON events(plan_id, id);
  CREATE INDEX events_type ON events(type, id);

  CREATE TABLE capabilities (
    name          TEXT PRIMARY KEY,
    version       INTEGER NOT NULL,
    tier          TEXT NOT NULL,
    manifest      TEXT NOT NULL,
    source        TEXT,
    registered_at REAL NOT NULL
  );

  CREATE TABLE grants (
    subject    TEXT NOT NULL,
    effect     TEXT NOT NULL,
    decision   TEXT NOT NULL,
    granted_at REAL NOT NULL,
    PRIMARY KEY (subject, effect)
  );

  CREATE TABLE plans (
    id          TEXT PRIMARY KEY,
    intent      TEXT NOT NULL,
    mode        TEXT NOT NULL,
    status      TEXT NOT NULL,
    created_at  REAL NOT NULL,
    finished_at REAL
  );

  CREATE TABLE plan_nodes (
    plan_id     TEXT NOT NULL REFERENCES plans(id),
    id          TEXT NOT NULL,
    seq         INTEGER NOT NULL,
    spec        TEXT NOT NULL,
    status      TEXT NOT NULL,
    output      TEXT,
    error       TEXT,
    started_at  REAL,
    finished_at REAL,
    PRIMARY KEY (plan_id, id)
  );
  `,
  `
  CREATE TABLE surfaces (
    id         TEXT PRIMARY KEY,
    title      TEXT NOT NULL,
    components TEXT NOT NULL,
    data       TEXT NOT NULL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
  );

  CREATE TABLE blobs (
    hash       TEXT PRIMARY KEY,
    mime       TEXT NOT NULL,
    size       INTEGER NOT NULL,
    created_at REAL NOT NULL
  );

  -- The world model. 'observed' came straight from a sensor or file,
  -- 'inferred' is a model's reading of an observation, 'asserted' is
  -- something the user said. Inferences are never promoted to facts.
  CREATE TABLE facts (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    kind         TEXT NOT NULL CHECK (kind IN ('observed', 'inferred', 'asserted')),
    statement    TEXT NOT NULL,
    confidence   REAL,
    source_event INTEGER,
    created_at   REAL NOT NULL,
    expires_at   REAL
  );
  `,
  `
  -- Private storage for capabilities created at run time. Each sees only its own rows.
  CREATE TABLE capability_store (
    cap   TEXT NOT NULL,
    key   TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (cap, key)
  );
  `,
  `
  -- How a surface's panel is styled (colours and the like), as JSON.
  ALTER TABLE surfaces ADD COLUMN style TEXT NOT NULL DEFAULT '{}';

  -- Steps the environment reruns by itself: when named events happen, on a timer, or both.
  CREATE TABLE triggers (
    id         TEXT PRIMARY KEY,
    spec       TEXT NOT NULL,
    enabled    INTEGER NOT NULL DEFAULT 1,
    created_at REAL NOT NULL
  );
  `,
  `
  -- Blob contents live in the database itself, so a runtime needs no file system.
  ALTER TABLE blobs ADD COLUMN data BLOB;

  -- Credentials for model providers and the like, on platforms that have no better place for them.
  CREATE TABLE secrets (
    name  TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
];

/** Bring a platform's SQLite up to the current schema and give it to the kernel. */
export function openStore(sql: SqlDatabase): DB {
  const cache = new Map<string, SqlStatement>();
  let depth = 0;
  const db: DB = {
    exec: (text) => sql.exec(text),
    prepare(text) {
      let stmt = cache.get(text);
      if (!stmt) cache.set(text, (stmt = sql.prepare(text)));
      return stmt;
    },
    close: () => (cache.clear(), sql.close()),
    transaction: (fn) => () => {
      const name = `sp${depth}`;
      sql.exec(depth === 0 ? 'BEGIN' : `SAVEPOINT ${name}`);
      depth++;
      try {
        const result = fn();
        depth--;
        sql.exec(depth === 0 ? 'COMMIT' : `RELEASE ${name}`);
        return result;
      } catch (e) {
        depth--;
        sql.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`);
        throw e;
      }
    },
  };
  db.exec('PRAGMA foreign_keys = ON');
  const current = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    })();
  }
  return db;
}

export { now } from './util';
