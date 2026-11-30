import type { Egress } from './kernel/net';
import type { SandboxRunner } from './kernel/sandbox';
import type { DB, SqlDatabase } from './kernel/store';

/**
 * Everything the runtime needs from the platform it runs on. The core uses
 * only web-standard JavaScript (`fetch`, `TextEncoder`, `crypto.getRandomValues`,
 * timers, WebAssembly for the default sandbox) and gets everything else from
 * here. A port of Trance to a new client is one object of this shape.
 *
 * Reference implementations: `src/platforms/node` (servers, desktop apps,
 * command-line use) and `src/platforms/web` (browsers, in a Web Worker).
 */
export interface Platform {
  /** Short name for logs and diagnostics, e.g. "node" or "web". */
  name: string;

  /** Where everything the runtime remembers is kept. Required. */
  sql: SqlDatabase;

  /**
   * How generated code's network requests leave this device, after the
   * runtime's checks. Defaults to the standard `fetch`. Servers should supply
   * one that refuses private addresses as the connection is made.
   */
  egress?: Egress;

  /**
   * Where credentials such as a model provider's key are kept. Defaults to a
   * table in the runtime's own database. Use the platform's keychain where it has one.
   */
  secrets?: (db: DB) => SecretStore;

  /**
   * The engine that runs generated code. Defaults to QuickJS compiled to
   * WebAssembly, which works wherever WebAssembly does. Platforms without
   * WebAssembly (some phone JavaScript engines) supply a native engine here.
   */
  sandbox?: SandboxRunner;
}

export interface SecretStore {
  get(name: string): string | undefined;
  set(name: string, value: string): void;
}

/** Secrets in the runtime's database: the default when a platform has no keychain. */
export function databaseSecrets(db: DB): SecretStore {
  return {
    get: (name) => (db.prepare(`SELECT value FROM secrets WHERE name = ?`).get(name) as { value: string } | undefined)?.value,
    set: (name, value) =>
      void db
        .prepare(`INSERT INTO secrets (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value`)
        .run(name, value),
  };
}
