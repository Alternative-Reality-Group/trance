import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { type LookupFunction, isIP } from 'node:net';
import { type QuickJSContext, newQuickJSWASMModule, shouldInterruptAfterDeadline } from 'quickjs-emscripten';

/**
 * What generated code is allowed to reach. Anything not listed here does not
 * exist inside the sandbox: no files, no environment, no network, no timers,
 * no access to the runtime or to other capabilities.
 */
export interface Grants {
  /** Exact host names the code may call over HTTPS. */
  hosts?: string[];
  /** Private key-value storage belonging to this capability alone. */
  store?: { get(key: string): unknown; set(key: string, value: unknown): void };
  /**
   * Synchronous runtime operations, by dotted name such as `ui.show`. Each
   * appears inside the sandbox as `host.ui.show(...)`. Arguments and results
   * cross the boundary as JSON, so nothing but data is shared.
   */
  calls?: Record<string, (...args: any[]) => unknown>;
}

export interface SandboxOptions {
  grants?: Grants;
  /** Wall-clock limit for the whole call, including waiting on the network. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SandboxResult {
  output: unknown;
  logs: string[];
}

const MEMORY_BYTES = 64 * 1024 * 1024;
const STACK_BYTES = 512 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_FETCHES = 8;

/** Addresses that are not on the public internet, so a capability may never reach them. */
export function isPrivateAddress(ip: string): boolean {
  if (ip.includes(':')) {
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
    return (
      v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || /^fe[89ab]/.test(v) ||
      v.startsWith('ff') || v.startsWith('64:ff9b:') || v.startsWith('100::') || v.startsWith('2001:db8') ||
      v.startsWith('2001:0db8') || v.startsWith('2002:')
    );
  }
  const [a = 0, b = 0, c = 0] = ip.split('.').map(Number);
  return (
    a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

/**
 * Resolve a name for an outgoing connection and refuse it if any address is
 * private. Checking here, as the socket connects, rather than in advance means
 * a name cannot resolve to a public address for the check and a private one
 * for the connection.
 */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }).then(
    (addresses) => {
      if (!addresses.length) return callback(new Error(`${hostname} did not resolve`), '', 0);
      if (addresses.some((a) => isPrivateAddress(a.address))) {
        return callback(new Error(`${hostname} is not a public address`), '', 0);
      }
      if (options.all) return (callback as any)(null, addresses);
      callback(null, addresses[0]!.address, addresses[0]!.family);
    },
    (err) => callback(err, '', 0),
  );
};

/**
 * The only way out of the sandbox to the network: HTTPS, to a host the
 * capability declared, never to a private or internal address, with no
 * credentials, a size cap and a time limit. Redirects are not followed.
 */
export async function guardedFetch(
  hosts: string[],
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  signal?: AbortSignal,
): Promise<{ status: number; ok: boolean; text: string; location?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`"${url}" is not a valid address`);
  }
  if (parsed.protocol !== 'https:') throw new Error('only https addresses are allowed');
  if (parsed.username || parsed.password) throw new Error('addresses with credentials are not allowed');
  if (parsed.port && parsed.port !== '443') throw new Error('only the standard https port is allowed');
  const host = parsed.hostname.toLowerCase();
  if (!hosts.includes(host)) throw new Error(`this capability has not declared access to ${host}`);
  if (isIP(host) || host.startsWith('[')) throw new Error('numeric addresses are not allowed');
  if (host === 'localhost' || host.endsWith('.localhost')) throw new Error(`${host} is not a public address`);
  const method = (init.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST') throw new Error('only GET and POST are allowed');
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(init.headers ?? {})) {
    if (/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(k) && !/^(cookie|authorization|proxy-|host$|connection$|transfer-encoding$|content-length$)/i.test(k)) {
      headers[k] = String(v).replace(/[\r\n]/g, ' ');
    }
  }
  const body = method === 'POST' && init.body !== undefined ? Buffer.from(String(init.body)) : undefined;
  if (body) headers['content-length'] = String(body.length);
  const abort = AbortSignal.any([AbortSignal.timeout(FETCH_TIMEOUT_MS), ...(signal ? [signal] : [])]);

  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      parsed,
      { method, headers, lookup: publicLookup, signal: abort, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            res.destroy();
            reject(new Error('the response was larger than 1 MB'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const location = res.headers.location;
          resolve({
            status,
            ok: status >= 200 && status < 300,
            text: Buffer.concat(chunks).toString('utf8'),
            ...(location ? { location: String(location) } : {}),
          });
        });
      },
    );
    req.on('error', (e) => reject(abort.aborted && !signal?.aborted ? new Error('the request timed out') : e));
    req.end(body);
  });
}

/** Defined inside the sandbox before the capability's own code. */
const PRELUDE = `
const console = { log: (...a) => __log(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')) };
const host = {};
if (typeof __fetch === 'function') {
  host.fetch = async (url, init) => {
    const r = JSON.parse(await __fetch(String(url), JSON.stringify(init ?? {})));
    try { r.json = JSON.parse(r.text); } catch { r.json = null; }
    return r;
  };
}
if (typeof __call === 'function') {
  for (const full of JSON.parse(__callNames)) {
    const [ns, fn] = full.split('.');
    host[ns] = host[ns] || {};
    host[ns][fn] = (...args) => {
      const r = JSON.parse(__call(full, JSON.stringify(args)));
      if ('error' in r) throw new Error(r.error);
      return r.value;
    };
  }
}
if (typeof __storeGet === 'function') {
  host.store = {
    get: (key) => JSON.parse(__storeGet(String(key))),
    set: (key, value) => { __storeSet(String(key), JSON.stringify(value ?? null)); },
  };
}
`;

/**
 * Run generated code in an isolated JavaScript engine compiled to WebAssembly.
 * `code` must define `run(input, host)`; `expression`, if given, is evaluated
 * instead with `input` and `output` in scope (used to check a test result).
 */
export async function runSandboxed(
  code: string,
  input: unknown,
  opts: SandboxOptions & { expression?: { source: string; output: unknown } } = {},
): Promise<SandboxResult> {
  // A separate engine instance per call: nothing one capability does to its
  // engine, including crashing it, can affect any other call.
  const QuickJS = await newQuickJSWASMModule();
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(MEMORY_BYTES);
  runtime.setMaxStackSize(STACK_BYTES);
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
  const vm = runtime.newContext();
  const logs: string[] = [];
  let alive = true;
  let fetches = 0;
  const inFlight = new Set<Promise<unknown>>();
  const ending = new AbortController();
  const signal = AbortSignal.any([ending.signal, ...(opts.signal ? [opts.signal] : [])]);

  const define = (name: string, fn: Parameters<QuickJSContext['newFunction']>[1]) => {
    const handle = vm.newFunction(name, fn);
    vm.setProp(vm.global, name, handle);
    handle.dispose();
  };
  const setString = (name: string, value: string) => {
    const handle = vm.newString(value);
    vm.setProp(vm.global, name, handle);
    handle.dispose();
  };

  try {
    define('__log', (msg) => {
      if (logs.length < 50) logs.push(vm.getString(msg).slice(0, 500));
    });
    const grants = opts.grants ?? {};
    if (grants.hosts?.length) {
      define('__fetch', (urlHandle, initHandle) => {
        const url = vm.getString(urlHandle);
        const init = JSON.parse(vm.getString(initHandle));
        const deferred = vm.newPromise();
        const work =
          ++fetches > MAX_FETCHES
            ? Promise.reject(new Error(`more than ${MAX_FETCHES} requests in one call`))
            : guardedFetch(grants.hosts!, url, init, signal);
        const tracked = work
          .then(
            (res) => {
              if (!alive) return;
              const h = vm.newString(JSON.stringify(res));
              deferred.resolve(h);
              h.dispose();
            },
            (err) => {
              if (!alive) return;
              const h = vm.newError(String((err as Error).message ?? err));
              deferred.reject(h);
              h.dispose();
            },
          )
          .finally(() => {
            inFlight.delete(tracked);
            if (alive) runtime.executePendingJobs();
          });
        inFlight.add(tracked);
        return deferred.handle;
      });
    }
    if (grants.store) {
      const store = grants.store;
      define('__storeGet', (key) => vm.newString(JSON.stringify(store.get(vm.getString(key)) ?? null)));
      define('__storeSet', (key, value) => void store.set(vm.getString(key), JSON.parse(vm.getString(value))));
    }
    if (grants.calls && Object.keys(grants.calls).length) {
      const calls = grants.calls;
      define('__call', (nameHandle, argsHandle) => {
        const name = vm.getString(nameHandle);
        let reply: { value: unknown } | { error: string };
        try {
          const fn = Object.hasOwn(calls, name) ? calls[name] : undefined;
          if (!fn) throw new Error(`host.${name} is not available`);
          reply = { value: fn(...(JSON.parse(vm.getString(argsHandle)) as unknown[])) ?? null };
        } catch (e) {
          reply = { error: String((e as Error).message ?? e) };
        }
        return vm.newString(JSON.stringify(reply));
      });
      setString('__callNames', JSON.stringify(Object.keys(calls)));
    }
    setString('__inputJson', JSON.stringify(input ?? null));

    const body = opts.expression
      ? `const input = JSON.parse(__inputJson); const output = JSON.parse(__outputJson);
         return JSON.stringify(Boolean(${opts.expression.source}));`
      : `${code}
         if (typeof run !== 'function') throw new Error('the code does not define a function named run');
         const __out = await run(JSON.parse(__inputJson), host);
         return JSON.stringify(__out === undefined ? null : __out);`;
    if (opts.expression) setString('__outputJson', JSON.stringify(opts.expression.output ?? null));

    const evaluated = vm.evalCode(`${PRELUDE}\n(async () => {\n${body}\n})()`, 'capability.js');
    if (evaluated.error) {
      const err = vm.dump(evaluated.error);
      evaluated.error.dispose();
      throw new Error(describeError(err));
    }
    const promise = evaluated.value;
    const settled = vm.resolvePromise(promise);
    runtime.executePendingJobs();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      settled,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`took longer than ${Math.round(timeoutMs / 1000)} seconds`)), timeoutMs);
        opts.signal?.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
      }),
    ]).finally(() => clearTimeout(timer));
    promise.dispose();
    if (outcome.error) {
      const err = vm.dump(outcome.error);
      outcome.error.dispose();
      throw new Error(describeError(err));
    }
    const json = vm.getString(outcome.value);
    outcome.value.dispose();
    return { output: JSON.parse(json), logs };
  } finally {
    // Code may return while requests it started are still out. Cancel them and
    // let them land before the engine is torn down.
    ending.abort();
    await Promise.race([Promise.allSettled([...inFlight]), new Promise((r) => setTimeout(r, 1000))]);
    alive = false;
    try {
      vm.dispose();
      runtime.dispose();
    } catch {
      // Abandoned mid-flight (timeout or stop): the engine may still hold
      // references. It is unreachable from here on and is left to be collected.
    }
  }
}

function describeError(err: any): string {
  if (err && typeof err === 'object') {
    if (err.message === 'interrupted') return 'ran too long and was stopped';
    return `${err.name && err.name !== 'Error' ? `${err.name}: ` : ''}${err.message ?? JSON.stringify(err)}`;
  }
  return String(err);
}
