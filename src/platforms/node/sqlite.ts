import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import type { SqlDatabase } from '../../core/kernel/store';

// node:sqlite works and is stable in use, but Node still labels it experimental
// and prints a warning on first use. Keep that one warning out of the console.
const emit = process.emitWarning;
process.emitWarning = ((warning: string | Error, ...rest: any[]) => {
  const text = typeof warning === 'string' ? warning : warning.message;
  if (/SQLite is an experimental feature/.test(text)) return;
  return (emit as any).call(process, warning, ...rest);
}) as typeof process.emitWarning;

// Loaded after the filter above is in place: a static import would load it, and warn, first.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: typeof DatabaseSyncType };

/** SQLite through Node's built-in module: no native add-on to compile or download. */
export function nodeSqlite(path: string): SqlDatabase {
  const db = new DatabaseSync(path);
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  return {
    exec: (sql) => db.exec(sql),
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        run: (...params) => stmt.run(...(params as any[])) as { changes: number; lastInsertRowid: number },
        get: (...params) => stmt.get(...(params as any[])),
        all: (...params) => stmt.all(...(params as any[])),
      };
    },
    close: () => db.close(),
  };
}
