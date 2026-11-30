import Database from 'better-sqlite3';

export type DB = Database.Database;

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
];

export function openStore(path: string): DB {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
  return db;
}

export function now(): number {
  return performance.timeOrigin + performance.now();
}
