import { fromBase64, toBase64 } from '../../core/bytes';
import type { NativeHost } from './contract';

/**
 * The web APIs the core uses, for engines that do not have them (a bare
 * JavaScriptCore context, GraalJS, Hermes). Each is installed only if missing,
 * and each is the smallest version that does what the core needs: these are
 * not general-purpose polyfills.
 */

const g = globalThis as any;
const native = (): NativeHost => g.__trance_native;

// ---- callbacks from native code -------------------------------------------

type Pending = { resolve: (json: string) => void; reject: (e: Error) => void };
const pending = new Map<number, Pending>();
let nextId = 1;

/** Start a native call that finishes with `__trance_callback(id, json)`. */
export function nativeCall(start: (id: number) => void, signal?: AbortSignal): Promise<any> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const onAbort = () => {
      if (!pending.delete(id)) return;
      native().cancel(id);
      reject(abortError(signal!));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    pending.set(id, {
      resolve: (json) => {
        signal?.removeEventListener('abort', onAbort);
        let value: any;
        try {
          value = JSON.parse(json);
        } catch {
          return reject(new Error('the native host sent a reply that is not JSON'));
        }
        if (value && typeof value === 'object' && typeof value.error === 'string') reject(new Error(value.error));
        else resolve(value);
      },
      reject,
    });
    try {
      start(id);
    } catch (e) {
      pending.delete(id);
      reject(e as Error);
    }
  });
}

g.__trance_callback = (id: number, json: string) => {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  p.resolve(json);
};

function abortError(signal: AbortSignal): Error {
  const reason = (signal as any).reason;
  if (reason instanceof Error) return reason;
  const e = new Error('the operation was aborted');
  e.name = 'AbortError';
  return e;
}

// ---- console ----------------------------------------------------------------

if (!g.console) {
  const line = (level: string) => (...args: unknown[]) =>
    native().log(level, args.map((a) => (typeof a === 'string' ? a : safeJson(a))).join(' '));
  g.console = { log: line('log'), info: line('info'), warn: line('warn'), error: line('error'), debug: line('debug') };
}
function safeJson(v: unknown): string {
  try {
    return v instanceof Error ? `${v.name}: ${v.message}` : JSON.stringify(v);
  } catch {
    return String(v);
  }
}

// ---- timers -----------------------------------------------------------------

if (typeof g.setTimeout !== 'function') {
  const timers = new Map<number, { fn: (...a: unknown[]) => void; args: unknown[]; every?: number }>();
  let next = 1;
  const add = (fn: any, ms: any, args: unknown[], every?: number) => {
    const id = next++;
    timers.set(id, { fn, args, every });
    native().setTimer(id, Math.max(0, Number(ms) || 0));
    return id;
  };
  g.setTimeout = (fn: any, ms?: number, ...args: unknown[]) => add(fn, ms, args);
  g.setInterval = (fn: any, ms?: number, ...args: unknown[]) => add(fn, ms, args, Math.max(1, Number(ms) || 0));
  g.clearTimeout = g.clearInterval = (id: number) => {
    if (timers.delete(id)) native().clearTimer(id);
  };
  g.__trance_timer = (id: number) => {
    const t = timers.get(id);
    if (!t) return;
    if (t.every !== undefined) native().setTimer(id, t.every);
    else timers.delete(id);
    t.fn(...t.args);
  };
}
g.queueMicrotask ??= (fn: () => void) => void Promise.resolve().then(fn);

// ---- crypto -----------------------------------------------------------------

g.crypto ??= {};
g.crypto.getRandomValues ??= <T extends ArrayBufferView>(array: T): T => {
  const bytes = fromBase64(native().randomBytes(array.byteLength));
  new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(bytes);
  return array;
};

// ---- text -------------------------------------------------------------------

if (typeof g.TextEncoder !== 'function') {
  g.TextEncoder = class {
    readonly encoding = 'utf-8';
    encode(text = ''): Uint8Array {
      const out: number[] = [];
      for (const ch of text) {
        let c = ch.codePointAt(0)!;
        if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd; // lone surrogate
        if (c < 0x80) out.push(c);
        else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
        else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      }
      return new Uint8Array(out);
    }
  };
}

if (typeof g.TextDecoder !== 'function') {
  g.TextDecoder = class {
    readonly encoding = 'utf-8';
    private rest: number[] = [];
    decode(input?: ArrayBuffer | ArrayBufferView, opts: { stream?: boolean } = {}): string {
      const view = input === undefined ? new Uint8Array(0) : input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      const bytes = this.rest.length ? [...this.rest, ...view] : view;
      this.rest = [];
      let out = '';
      let i = 0;
      while (i < bytes.length) {
        const b = bytes[i]!;
        const need = b < 0x80 ? 0 : b >= 0xf8 ? -1 : b >= 0xf0 ? 3 : b >= 0xe0 ? 2 : b >= 0xc0 ? 1 : -1;
        if (need < 0) {
          out += '\ufffd';
          i++;
          continue;
        }
        if (i + need >= bytes.length) {
          // A character split across chunks: keep its first bytes for the next call.
          if (opts.stream) this.rest = Array.from(bytes.slice(i) as ArrayLike<number>);
          else out += '\ufffd';
          break;
        }
        let c = need === 0 ? b : b & (0x3f >> need);
        let valid = true;
        for (let k = 1; k <= need; k++) {
          const next = bytes[i + k]!;
          if ((next & 0xc0) !== 0x80) valid = false;
          c = (c << 6) | (next & 63);
        }
        if (!valid) {
          out += '\ufffd';
          i++;
          continue;
        }
        out += String.fromCodePoint(c);
        i += need + 1;
      }
      return out;
    }
  };
}

// ---- abort ------------------------------------------------------------------

if (typeof g.AbortController !== 'function') {
  class Signal {
    aborted = false;
    reason: unknown = undefined;
    onabort: ((e: unknown) => void) | null = null;
    private listeners: Array<{ fn: (e: unknown) => void; once: boolean }> = [];
    addEventListener(type: string, fn: (e: unknown) => void, opts?: { once?: boolean }) {
      if (type === 'abort') this.listeners.push({ fn, once: !!opts?.once });
    }
    removeEventListener(type: string, fn: (e: unknown) => void) {
      if (type === 'abort') this.listeners = this.listeners.filter((l) => l.fn !== fn);
    }
    throwIfAborted() {
      if (this.aborted) throw this.reason;
    }
    /** @internal */
    fire(reason: unknown) {
      if (this.aborted) return;
      this.aborted = true;
      this.reason = reason ?? Object.assign(new Error('the operation was aborted'), { name: 'AbortError' });
      const event = { type: 'abort', target: this };
      this.onabort?.(event);
      for (const l of [...this.listeners]) {
        if (l.once) this.removeEventListener('abort', l.fn);
        l.fn(event);
      }
    }
  }
  g.AbortSignal = Signal;
  g.AbortController = class {
    readonly signal = new Signal();
    abort(reason?: unknown) {
      this.signal.fire(reason);
    }
  };
}

// ---- URL --------------------------------------------------------------------

if (typeof g.URL !== 'function') {
  const DEFAULT_PORT: Record<string, string> = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443' };
  const ABSOLUTE = /^([a-z][a-z0-9+.-]*:)\/\/(?:([^:@/?#]*)(?::([^@/?#]*))?@)?(\[[0-9a-f:.]+\]|[^:/?#[\]@]+)(?::(\d{1,5}))?([^?#]*)(\?[^#]*)?(#.*)?$/i;
  /**
   * Absolute addresses with an authority (http, https, ws, wss), identifiers
   * without one (urn:), and references relative to a base. ASCII only; anything
   * unusual is refused rather than guessed at. Native egress parses network
   * addresses again with its own parser and checks the host matches.
   */
  g.URL = class URL {
    protocol: string;
    username: string;
    password: string;
    hostname: string;
    port: string;
    pathname: string;
    search: string;
    hash: string;
    /** Set for addresses without an authority, such as `urn:` identifiers: everything after the scheme. */
    private opaque: string | undefined;
    constructor(input: string | { href: string }, base?: string | { href: string }) {
      let text = String(typeof input === 'object' ? input.href : input).trim();
      if (base !== undefined && !/^[a-z][a-z0-9+.-]*:/i.test(text)) {
        const b = new URL(base);
        const noHash = b.href.replace(/#.*$/, '');
        if (text === '' || text.startsWith('#')) text = noHash + text;
        else if (text.startsWith('?')) text = noHash.replace(/\?.*$/, '') + text;
        else if (b.opaque !== undefined) throw new TypeError(`Invalid URL: ${text}`);
        else if (text.startsWith('//')) text = `${b.protocol}${text}`;
        else if (text.startsWith('/')) text = `${b.protocol}//${b.host}${text}`;
        else text = `${b.protocol}//${b.host}${b.pathname.replace(/[^/]*$/, '')}${text}`;
      }
      if (/[\s\\\u0000-\u001f\u007f-\uffff]/.test(text)) throw new TypeError(`Invalid URL: ${text}`);
      const opaque = /^([a-z][a-z0-9+.-]*:)(?!\/\/)([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(text);
      if (opaque) {
        this.protocol = opaque[1]!.toLowerCase();
        this.opaque = opaque[2]!;
        this.username = this.password = this.hostname = this.port = '';
        this.pathname = opaque[2]!;
        this.search = opaque[3] && opaque[3] !== '?' ? opaque[3] : '';
        this.hash = opaque[4] && opaque[4] !== '#' ? opaque[4] : '';
        return;
      }
      const m = ABSOLUTE.exec(text);
      if (!m) throw new TypeError(`Invalid URL: ${text}`);
      this.protocol = m[1]!.toLowerCase();
      this.username = m[2] ?? '';
      this.password = m[3] ?? '';
      this.hostname = m[4]!.toLowerCase();
      const port = m[5] ?? '';
      if (port && Number(port) > 65535) throw new TypeError(`Invalid URL: ${text}`);
      this.port = port === DEFAULT_PORT[this.protocol] ? '' : port.replace(/^0+(?=\d)/, '');
      this.pathname = m[6] || '/';
      this.search = m[7] && m[7] !== '?' ? m[7] : '';
      this.hash = m[8] && m[8] !== '#' ? m[8] : '';
    }
    get host() {
      return this.port ? `${this.hostname}:${this.port}` : this.hostname;
    }
    get origin() {
      return this.opaque !== undefined ? 'null' : `${this.protocol}//${this.host}`;
    }
    get href() {
      if (this.opaque !== undefined) return `${this.protocol}${this.opaque}${this.search}${this.hash}`;
      const auth = this.username || this.password ? `${this.username}${this.password ? `:${this.password}` : ''}@` : '';
      return `${this.protocol}//${auth}${this.host}${this.pathname}${this.search}${this.hash}`;
    }
    toString() {
      return this.href;
    }
    toJSON() {
      return this.href;
    }
  };
}

// ---- fetch ------------------------------------------------------------------

class SimpleHeaders {
  private map = new Map<string, string>();
  constructor(init?: Record<string, string> | Array<[string, string]> | SimpleHeaders) {
    if (init instanceof SimpleHeaders) init.forEach((v, k) => this.set(k, v));
    else if (Array.isArray(init)) for (const [k, v] of init) this.set(k, v);
    else if (init) for (const [k, v] of Object.entries(init)) this.set(k, v);
  }
  get(name: string) {
    return this.map.get(name.toLowerCase()) ?? null;
  }
  set(name: string, value: string) {
    this.map.set(name.toLowerCase(), String(value));
  }
  has(name: string) {
    return this.map.has(name.toLowerCase());
  }
  forEach(fn: (value: string, name: string) => void) {
    this.map.forEach(fn);
  }
  toObject(): Record<string, string> {
    return Object.fromEntries(this.map);
  }
}

if (typeof g.fetch !== 'function') {
  g.Headers ??= SimpleHeaders;
  g.fetch = async (input: string | { href: string } | { url: string }, init: any = {}) => {
    const url = typeof input === 'string' ? input : 'href' in input ? input.href : input.url;
    const body = init.body;
    let bodyB64: string | undefined;
    if (typeof body === 'string') bodyB64 = toBase64(new g.TextEncoder().encode(body));
    else if (body instanceof Uint8Array) bodyB64 = toBase64(body);
    else if (body !== undefined && body !== null) throw new Error('this engine can only send text or bytes as a request body');
    const headers = new SimpleHeaders(init.headers).toObject();
    const res = await nativeCall(
      (id) => native().http(JSON.stringify({ url: String(url), method: String(init.method ?? 'GET').toUpperCase(), headers, bodyB64 }), id),
      init.signal,
    );
    const bytes = fromBase64(res.bodyB64 ?? '');
    const status = Number(res.status);
    let used = false;
    const take = () => {
      if (used) throw new TypeError('the body has already been read');
      used = true;
      return bytes;
    };
    return {
      status,
      ok: status >= 200 && status < 300,
      statusText: '',
      url: String(url),
      headers: new SimpleHeaders(res.headers ?? {}),
      text: async () => new g.TextDecoder().decode(take()),
      json: async () => JSON.parse(new g.TextDecoder().decode(take())),
      arrayBuffer: async () => take().slice().buffer,
      // The native side delivers whole bodies, so a stream has one chunk.
      body: {
        getReader() {
          let done = false;
          return {
            read: async () => (done ? { done: true, value: undefined } : ((done = true), { done: false, value: take() })),
            cancel: async () => void (done = true),
            releaseLock() {},
          };
        },
      },
    };
  };
}
