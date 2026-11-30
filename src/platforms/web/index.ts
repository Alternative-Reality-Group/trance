import type { Platform } from '../../core/platform';
import { webSqlite } from './sqlite';

export { webSqlite } from './sqlite';

/**
 * The web platform: the whole runtime inside the browser, in a Web Worker, with
 * no server. Storage is SQLite in the origin-private file system; network
 * requests and model calls use the browser's `fetch`; generated code runs in
 * QuickJS compiled to WebAssembly. Secrets are kept in the runtime's database,
 * which only this origin can read.
 */
export async function webPlatform(opts: { file?: string } = {}): Promise<Platform> {
  const { sql, persistent } = await webSqlite(opts.file);
  return { name: persistent ? 'web' : 'web (not saved: this browser has no private file system)', sql };
}
