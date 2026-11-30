import variant from '@jitl/quickjs-singlefile-mjs-release-sync';
import {
  type QuickJSContext,
  type QuickJSWASMModule,
  newQuickJSWASMModuleFromVariant,
  shouldInterruptAfterDeadline,
} from 'quickjs-emscripten-core';
import { type Egress, type FetchInit, type FetchResult, guardedFetch } from './net';
import { anySignal } from './util';

export { guardedFetch, isPrivateAddress } from './net';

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
  /** How requests leave this platform. Defaults to the standard `fetch`. */
  egress?: Egress;
  /** The engine that runs the code. Defaults to QuickJS compiled to WebAssembly. */
  runner?: SandboxRunner;
}

export interface SandboxResult {
  output: unknown;
  logs: string[];
}

/**
 * What a sandbox engine is given. Every grant is already reduced to plain
 * functions, with the runtime's policy applied, so an engine only has to
 * expose them to the code and enforce isolation and limits.
 */
export interface SandboxRequest {
  code: string;
  input: unknown;
  /** Present when the code may use the network; already restricted to its declared hosts. */
  fetch?: (url: string, init: FetchInit) => Promise<FetchResult>;
  store?: Grants['store'];
  calls?: Grants['calls'];
  timeoutMs: number;
  signal: AbortSignal;
  /** Instead of running `code`, evaluate this expression with `input` and `output` in scope. */
  expression?: { source: string; output: unknown };
}

/**
 * A JavaScript engine that runs untrusted code in isolation: no access to its
 * host beyond the functions in the request, a memory and a time limit, and a
 * fresh state for every call. QuickJS in WebAssembly is the default and runs
 * wherever WebAssembly does; a platform without WebAssembly supplies another.
 */
export type SandboxRunner = (req: SandboxRequest) => Promise<SandboxResult>;

const MEMORY_BYTES = 64 * 1024 * 1024;
const STACK_BYTES = 512 * 1024;
const MAX_FETCHES = 8;

/**
 * Run generated code in the sandbox. `code` must define `run(input, host)`;
 * `expression`, if given, is evaluated instead with `input` and `output` in
 * scope (used to check a test result).
 */
export async function runSandboxed(
  code: string,
  input: unknown,
  opts: SandboxOptions & { expression?: { source: string; output: unknown } } = {},
): Promise<SandboxResult> {
  const grants = opts.grants ?? {};
  // Requests still out when the code returns are cancelled.
  const ending = new AbortController();
  const signal = anySignal([ending.signal, opts.signal]);
  let fetches = 0;
  const hosts = grants.hosts ?? [];
  try {
    return await (opts.runner ?? quickjsRunner)({
      code,
      input,
      fetch: hosts.length
        ? (url, init) =>
            ++fetches > MAX_FETCHES
              ? Promise.reject(new Error(`more than ${MAX_FETCHES} requests in one call`))
              : guardedFetch(hosts, url, init, { egress: opts.egress, signal })
        : undefined,
      store: grants.store,
      calls: grants.calls && Object.keys(grants.calls).length ? grants.calls : undefined,
      timeoutMs: opts.timeoutMs ?? 15_000,
      signal: opts.signal ?? new AbortController().signal,
      expression: opts.expression,
    });
  } finally {
    ending.abort();
  }
}

let engine: Promise<QuickJSWASMModule> | undefined;
/** The QuickJS WebAssembly module, embedded in the JavaScript so there is no file to locate on any platform. */
const quickjs = () => (engine ??= newQuickJSWASMModuleFromVariant(variant));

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
 * The script every engine evaluates: the host-object prelude, then either the
 * capability's code and a call to its `run`, or a test expression. It evaluates
 * to a promise of the result as a JSON string. Engines must define, as globals,
 * `__log(message)`, `__inputJson` and, when granted, `__fetch(url, initJson)`
 * returning a promise of a JSON string, `__call(name, argsJson)` returning a JSON
 * string `{value}` or `{error}`, `__callNames` (a JSON array), `__storeGet(key)`,
 * `__storeSet(key, valueJson)`, and `__outputJson` for expressions.
 */
export function sandboxSource(req: Pick<SandboxRequest, 'code' | 'expression'>): string {
  const body = req.expression
    ? `const input = JSON.parse(__inputJson); const output = JSON.parse(__outputJson);
       return JSON.stringify(Boolean(${req.expression.source}));`
    : `${req.code}
       if (typeof run !== 'function') throw new Error('the code does not define a function named run');
       const __out = await run(JSON.parse(__inputJson), host);
       return JSON.stringify(__out === undefined ? null : __out);`;
  return `${PRELUDE}\n(async () => {\n${body}\n})()`;
}

/** The default engine: QuickJS compiled to WebAssembly, with a fresh runtime for every call. */
export const quickjsRunner: SandboxRunner = async (req) => {
  // A separate runtime per call: nothing one capability does to its runtime,
  // including exhausting its memory, can affect any other call.
  const QuickJS = await quickjs();
  const { timeoutMs } = req;
  const deadline = Date.now() + timeoutMs;
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(MEMORY_BYTES);
  runtime.setMaxStackSize(STACK_BYTES);
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
  const vm = runtime.newContext();
  const logs: string[] = [];
  let alive = true;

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
    if (req.fetch) {
      const fetchFn = req.fetch;
      define('__fetch', (urlHandle, initHandle) => {
        const url = vm.getString(urlHandle);
        const init = JSON.parse(vm.getString(initHandle));
        const deferred = vm.newPromise();
        const work = fetchFn(url, init);
        void work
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
            if (alive) runtime.executePendingJobs();
          });
        return deferred.handle;
      });
    }
    if (req.store) {
      const store = req.store;
      define('__storeGet', (key) => vm.newString(JSON.stringify(store.get(vm.getString(key)) ?? null)));
      define('__storeSet', (key, value) => void store.set(vm.getString(key), JSON.parse(vm.getString(value))));
    }
    if (req.calls) {
      const calls = req.calls;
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
    setString('__inputJson', JSON.stringify(req.input ?? null));

    if (req.expression) setString('__outputJson', JSON.stringify(req.expression.output ?? null));

    const evaluated = vm.evalCode(sandboxSource(req), 'capability.js');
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
        req.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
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
    // Code may return while requests it started are still out. From here on
    // their results are ignored (every callback checks `alive`), and the
    // caller cancels them.
    alive = false;
    try {
      vm.dispose();
      runtime.dispose();
    } catch {
      // Abandoned mid-flight (timeout or stop): the engine may still hold
      // references. It is unreachable from here on and is left to be collected.
    }
  }
};

function describeError(err: any): string {
  if (err && typeof err === 'object') {
    if (err.message === 'interrupted') return 'ran too long and was stopped';
    return `${err.name && err.name !== 'Error' ? `${err.name}: ` : ''}${err.message ?? JSON.stringify(err)}`;
  }
  return String(err);
}
