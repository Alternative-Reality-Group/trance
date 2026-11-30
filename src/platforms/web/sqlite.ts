import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import type { SqlDatabase, SqlValue } from '../../core/kernel/store';

export interface WebSqlite {
  sql: SqlDatabase;
  /** False when the browser has no origin-private file system, so nothing survives a reload. */
  persistent: boolean;
}

/**
 * SQLite compiled to WebAssembly, stored in the browser's origin-private file
 * system through the "SAH pool" VFS: synchronous, durable, and it needs no
 * special response headers. It only runs in a worker, which is where the
 * runtime runs anyway.
 */
export async function webSqlite(file = '/trance.db'): Promise<WebSqlite> {
  const sqlite3 = await sqlite3InitModule();
  let db: any;
  let persistent = false;
  const hasOpfs = typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory;
  if (hasOpfs) {
    try {
      const pool = await sqlite3.installOpfsSAHPoolVfs({ name: 'trance' });
      db = new pool.OpfsSAHPoolDb(file);
      persistent = true;
    } catch (e) {
      // The pool holds its files exclusively, so a second tab cannot open them.
      throw new Error(`Trance could not open its storage. Is it already open in another tab? (${(e as Error).message})`);
    }
  } else {
    db = new sqlite3.oo1.DB(':memory:');
  }
  const capi = sqlite3.capi;
  return {
    persistent,
    sql: {
      exec: (text) => void db.exec(text),
      prepare(text) {
        const stmt = db.prepare(text);
        const start = (params: SqlValue[]) => {
          stmt.reset(true);
          if (params.length) stmt.bind(params);
        };
        return {
          run(...params) {
            start(params);
            try {
              while (stmt.step()) {
                // Statements run for their effect; any rows are discarded.
              }
            } finally {
              stmt.reset();
            }
            return { changes: db.changes(), lastInsertRowid: Number(capi.sqlite3_last_insert_rowid(db.pointer)) };
          },
          get(...params) {
            start(params);
            try {
              return stmt.step() ? stmt.get({}) : undefined;
            } finally {
              stmt.reset();
            }
          },
          all(...params) {
            start(params);
            const rows: unknown[] = [];
            try {
              while (stmt.step()) rows.push(stmt.get({}));
            } finally {
              stmt.reset();
            }
            return rows;
          },
        };
      },
      close: () => db.close(),
    },
  };
}
