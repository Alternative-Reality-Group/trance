import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Platform, SecretStore } from '../../core/platform';
import { nodeEgress } from './egress';
import { nodeSqlite } from './sqlite';

export { nodeEgress } from './egress';
export { nodeSqlite } from './sqlite';

/** Secrets in a JSON file that only the user running Trance can read. */
export function fileSecrets(path: string): SecretStore {
  const read = (): Record<string, string> => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {});
  return {
    get: (name) => read()[name],
    set: (name, value) => writeFileSync(path, JSON.stringify({ ...read(), [name]: value }), { mode: 0o600 }),
  };
}

/** The Node platform: servers, desktop shells such as Electron, and command-line use. */
export function nodePlatform(opts: { dbPath: string }): Platform {
  if (opts.dbPath !== ':memory:') {
    mkdirSync(dirname(opts.dbPath), { recursive: true });
    if (!existsSync(opts.dbPath)) writeFileSync(opts.dbPath, '', { mode: 0o600 });
    try {
      chmodSync(opts.dbPath, 0o600);
    } catch {
      // Not every file system has permissions.
    }
  }
  return {
    name: 'node',
    sql: nodeSqlite(opts.dbPath),
    egress: nodeEgress,
    secrets: () => fileSecrets(join(dirname(opts.dbPath), 'secrets.json')),
  };
}
