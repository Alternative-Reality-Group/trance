import { fromBase64, toBase64 } from '../../core/bytes';
import { type Trance, type Transport, createTrance } from '../../core/host';
import type { RouterConfig } from '../../core/kernel/models';
import type { Egress } from '../../core/kernel/net';
import { type SandboxRequest, type SandboxRunner, sandboxSource } from '../../core/kernel/sandbox';
import type { SqlDatabase, SqlValue } from '../../core/kernel/store';
import type { Platform } from '../../core/platform';
import type { NativeHost } from './contract';
import { nativeCall } from './prelude';

const g = globalThis as any;
const native = (): NativeHost => g.__trance_native;

// ---- SQL ----------------------------------------------------------------------

const encode = (v: SqlValue): unknown =>
  v instanceof Uint8Array ? { $b64: toBase64(v) } : typeof v === 'bigint' ? Number(v) : v;
const decode = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(decode);
  if (v && typeof v === 'object') {
    if (typeof (v as any).$b64 === 'string' && Object.keys(v).length === 1) return fromBase64((v as any).$b64);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x)]));
  }
  return v;
};

/** The app's SQLite, through `NativeHost.sql`. */
export function nativeSql(): SqlDatabase {
  const call = (mode: 'run' | 'get' | 'all', sql: string, params: SqlValue[]) =>
    decode(JSON.parse(native().sql(mode, sql, JSON.stringify(params.map(encode)))));
  return {
    exec: (sql) => void native().sql('exec', sql, '[]'),
    prepare: (sql) => ({
      run: (...p) => call('run', sql, p) as { changes: number; lastInsertRowid: number },
      get: (...p) => (call('get', sql, p) as any) ?? undefined,
      all: (...p) => call('all', sql, p) as any[],
    }),
    close() {},
  };
}

// ---- network egress for generated code ---------------------------------------

export const nativeEgress: Egress = (req) =>
  nativeCall(
    (id) =>
      native().egress(
        JSON.stringify({
          url: req.url.href,
          host: req.url.hostname,
          method: req.method,
          headers: req.headers,
          body: req.body,
          maxBytes: req.maxBytes,
        }),
        id,
      ),
    req.signal,
  );

// ---- sandbox ------------------------------------------------------------------

const sandboxes = new Map<number, SandboxRequest>();
let nextToken = 1;

/** Called synchronously by the native sandbox for `host.*` calls and storage. */
g.__trance_sandbox_call = (token: number, op: string, a: string, b: string): string => {
  const req = sandboxes.get(token);
  if (!req) return JSON.stringify({ error: 'that sandbox call has ended' });
  if (op === 'storeGet') return JSON.stringify(req.store?.get(a) ?? null);
  if (op === 'storeSet') return (req.store?.set(a, JSON.parse(b)), '');
  if (op === 'call') {
    try {
      const fn = req.calls && Object.hasOwn(req.calls, a) ? req.calls[a] : undefined;
      if (!fn) throw new Error(`host.${a} is not available`);
      return JSON.stringify({ value: fn(...(JSON.parse(b) as unknown[])) ?? null });
    } catch (e) {
      return JSON.stringify({ error: String((e as Error).message ?? e) });
    }
  }
  return JSON.stringify({ error: `unknown sandbox operation ${op}` });
};

/** Called by the native sandbox for `host.fetch`; answers with `sandboxFetchDone`. */
g.__trance_sandbox_fetch = (token: number, url: string, initJson: string, fetchId: number): void => {
  const req = sandboxes.get(token);
  const done = (result: object) => native().sandboxFetchDone(fetchId, JSON.stringify(result));
  if (!req?.fetch) return done({ error: 'this capability has no network access' });
  req.fetch(url, JSON.parse(initJson)).then(
    (res) => done({ value: JSON.stringify(res) }),
    (e) => done({ error: String((e as Error).message ?? e) }),
  );
};

/** Generated code runs in a separate native engine context; see `NativeHost.sandboxRun`. */
export const nativeSandbox: SandboxRunner = async (req) => {
  const token = nextToken++;
  sandboxes.set(token, req);
  try {
    const res = await nativeCall(
      (id) =>
        native().sandboxRun(
          JSON.stringify({
            token,
            source: sandboxSource(req),
            inputJson: JSON.stringify(req.input ?? null),
            outputJson: JSON.stringify(req.expression?.output ?? null),
            callNames: JSON.stringify(Object.keys(req.calls ?? {})),
            fetch: !!req.fetch,
            store: !!req.store,
            timeoutMs: req.timeoutMs,
          }),
          id,
        ),
      req.signal,
    );
    return { output: JSON.parse(res.output), logs: Array.isArray(res.logs) ? res.logs.map(String).slice(0, 50) : [] };
  } finally {
    sandboxes.delete(token);
  }
};

// ---- starting the runtime -----------------------------------------------------

export interface NativeConfig {
  /** Shown in the interface, e.g. "ios" or "android". */
  platform: string;
  /** Which model does which job; defaults to the bundled config/models.json. */
  models: RouterConfig;
  /** An OpenAI-compatible endpoint. */
  openaiBaseUrl?: string;
}

/**
 * Start a runtime on the native host and connect the app's interface to it.
 * The interface receives protocol messages through `NativeHost.send` and sends
 * them with `__trance_receive(json)`.
 */
export function startNative(config: NativeConfig): Trance {
  const platform: Platform = {
    name: config.platform,
    sql: nativeSql(),
    egress: nativeEgress,
    secrets: () => ({
      get: (name) => native().secretGet(name) ?? undefined,
      set: (name, value) => native().secretSet(name, value),
    }),
    sandbox: nativeSandbox,
  };
  const trance = createTrance({ platform, models: config.models, openai: { baseUrl: config.openaiBaseUrl } });
  let deliver: (msg: unknown) => void = () => {};
  g.__trance_receive = (json: string) => {
    try {
      deliver(JSON.parse(json));
    } catch (e) {
      console.error('a message from the interface could not be handled', e);
    }
  };
  const transport: Transport = {
    send: (msg) => native().send(JSON.stringify(msg)),
    onMessage: (fn) => void (deliver = fn),
    onClose() {},
  };
  trance.start();
  trance.connect(transport, {
    // There is no web server, so blobs travel inline.
    blobUrl: (hash, mime) => `data:${mime};base64,${toBase64(trance.rt.blobs.get(hash)!.data)}`,
  });
  return trance;
}
