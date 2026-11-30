import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import { join } from 'node:path';
import vm from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nodeEgress, nodeSqlite } from '../src/platforms/node';
import type { NativeHost } from '../src/platforms/native/contract';

/**
 * The native bundle in a bare JavaScript context: only the language's own
 * built-ins, as in a fresh JavaScriptCore or GraalJS context. Everything else
 * comes from a native host, played here by Node. This host doubles as the
 * reference for the Swift and Kotlin hosts: each `NativeHost` function below
 * is what they implement.
 */

const BUNDLE = join(import.meta.dirname, '..', 'native', 'bundle', 'trance-native.js');

/** A model provider that speaks just enough of the Responses API. */
function modelServer(): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      const system: string = body.instructions ?? '';
      const prompt: string = body.input?.[0]?.content?.[0]?.text ?? '';
      let reply: unknown;
      if (system.startsWith('You write a new capability')) {
        reply = {
          description: 'Count calls and add up numbers. `sum` is the total, `calls` how many times it has run.',
          input: { type: 'object', properties: { numbers: { type: 'array', items: { type: 'number' } } }, required: ['numbers'], additionalProperties: false },
          output: { type: 'object', properties: { sum: { type: 'number' }, calls: { type: 'number' } }, required: ['sum', 'calls'], additionalProperties: false },
          hosts: [],
          store: true,
          ui: true,
          idempotent: false,
          code: `async function run(input, host) {
            const calls = (host.store.get('calls') ?? 0) + 1;
            host.store.set('calls', calls);
            const sum = input.numbers.reduce((a, b) => a + b, 0);
            host.ui.show({ surfaceId: 'sum', components: [{ id: 'root', component: 'Text', text: 'Sum: ' + sum }] });
            console.log('summed', input.numbers.length);
            return { sum, calls };
          }`,
          tests: [
            { name: 'adds', input: { numbers: [1, 2, 3] }, expect: { sum: 6 } },
            { name: 'empty', input: { numbers: [] }, check: 'output.sum === 0 && output.calls >= 1' },
          ],
        };
      } else if (prompt.includes('(automatic follow-up)')) {
        reply = { reply: 'Adding.', nodes: [{ id: 'a', cap: 'numbers.sum', in: { numbers: [20, 22] } }] };
      } else if (prompt.includes('add up')) {
        reply = { reply: 'Building it.', nodes: [{ id: 'c', cap: 'capability.create', in: { name: 'numbers.sum', purpose: 'add numbers' } }] };
      } else {
        reply = {
          reply: 'A counter.',
          nodes: [
            {
              id: 's',
              cap: 'surface.show',
              in: {
                surfaceId: 'counter',
                data: { count: 0 },
                components: [
                  { id: 'root', component: 'Column', children: ['t'] },
                  { id: 't', component: 'Text', text: { path: '/count' } },
                ],
              },
            },
          ],
        };
      }
      const events = [
        { type: 'response.output_text.delta', delta: JSON.stringify(reply) },
        { type: 'response.completed', response: { usage: {} } },
      ];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''));
    });
  });
  return new Promise((ready) => server.listen(0, '127.0.0.1', () => ready({ url: `http://127.0.0.1:${(server.address() as any).port}/v1`, server })));
}

/** The reference native host. */
function bootNative() {
  const context = vm.createContext({});
  const js = (fn: string, ...args: unknown[]) => (context as any)[fn](...args);
  const db = nodeSqlite(':memory:');
  const statements = new Map<string, ReturnType<typeof db.prepare>>();
  const decode = (v: any): any => (v && typeof v === 'object' && typeof v.$b64 === 'string' ? Buffer.from(v.$b64, 'base64') : v);
  const encode = (v: any): any => (v instanceof Uint8Array ? { $b64: Buffer.from(v).toString('base64') } : v);
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  const cancelled = new Set<number>();
  const sent: any[] = [];
  const logs: string[] = [];
  const secrets = new Map<string, string>([['openai', 'sk-test']]);
  const done = (id: number, value: unknown) => setImmediate(() => !cancelled.has(id) && js('__trance_callback', id, JSON.stringify(value)));
  const sandboxFetches = new Map<number, (json: string) => void>();
  let nextFetch = 1;

  const host: NativeHost = {
    log: (level, message) => void logs.push(`${level}: ${message}`),
    randomBytes: (n) => randomBytes(n).toString('base64'),
    setTimer: (id, ms) => void timers.set(id, setTimeout(() => (timers.delete(id), js('__trance_timer', id)), ms)),
    clearTimer: (id) => (clearTimeout(timers.get(id)), void timers.delete(id)),
    sql(mode, sql, paramsJson) {
      if (mode === 'exec') return (db.exec(sql), '');
      let stmt = statements.get(sql);
      if (!stmt) statements.set(sql, (stmt = db.prepare(sql)));
      const params = (JSON.parse(paramsJson) as unknown[]).map(decode);
      const row = (r: any) => (r ? Object.fromEntries(Object.entries(r).map(([k, v]) => [k, encode(v)])) : null);
      if (mode === 'run') {
        const r = stmt.run(...(params as any));
        return JSON.stringify({ changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) });
      }
      if (mode === 'get') return JSON.stringify(row(stmt.get(...(params as any))));
      return JSON.stringify(stmt.all(...(params as any)).map(row));
    },
    http(requestJson, id) {
      const req = JSON.parse(requestJson);
      fetch(req.url, { method: req.method, headers: req.headers, body: req.bodyB64 ? Buffer.from(req.bodyB64, 'base64') : undefined })
        .then(async (res) => done(id, { status: res.status, headers: Object.fromEntries(res.headers), bodyB64: Buffer.from(await res.arrayBuffer()).toString('base64') }))
        .catch((e) => done(id, { error: e.message }));
    },
    egress(requestJson, id) {
      const req = JSON.parse(requestJson);
      const url = new URL(req.url);
      if (url.protocol !== 'https:' || url.hostname !== req.host) return done(id, { error: 'the address does not match the checked host' });
      nodeEgress({ url, method: req.method, headers: req.headers, body: req.body, maxBytes: req.maxBytes, signal: new AbortController().signal })
        .then((r) => done(id, r))
        .catch((e) => done(id, { error: e.message }));
    },
    cancel: (id) => void cancelled.add(id),
    secretGet: (name) => secrets.get(name) ?? null,
    secretSet: (name, value) => void secrets.set(name, value),
    sandboxRun(requestJson, id) {
      // A separate context per call, holding only what the contract lists.
      const req = JSON.parse(requestJson);
      const lines: string[] = [];
      const box: Record<string, unknown> = {
        __inputJson: req.inputJson,
        __outputJson: req.outputJson,
        __callNames: req.callNames,
        __log: (m: string) => void (lines.length < 50 && lines.push(String(m))),
      };
      if (req.callNames !== '[]') box.__call = (name: string, args: string) => js('__trance_sandbox_call', req.token, 'call', name, args);
      if (req.store) {
        box.__storeGet = (key: string) => js('__trance_sandbox_call', req.token, 'storeGet', key, '');
        box.__storeSet = (key: string, value: string) => js('__trance_sandbox_call', req.token, 'storeSet', key, value);
      }
      const sandbox = vm.createContext(box);
      if (req.fetch) {
        (sandbox as any).__fetch = (url: string, init: string) =>
          new (vm.runInContext('Promise', sandbox))((resolve: (v: string) => void, reject: (e: Error) => void) => {
            const fetchId = nextFetch++;
            sandboxFetches.set(fetchId, (json) => {
              const r = JSON.parse(json);
              if (r.error) reject(new (vm.runInContext('Error', sandbox))(r.error));
              else resolve(r.value);
            });
            js('__trance_sandbox_fetch', req.token, url, init, fetchId);
          });
      }
      Promise.resolve()
        .then(() => vm.runInContext(req.source, sandbox, { timeout: req.timeoutMs }))
        .then((output: string) => done(id, { output, logs: lines }))
        .catch((e: Error) => done(id, { error: e.message }));
    },
    sandboxFetchDone: (fetchId, json) => {
      sandboxFetches.get(fetchId)?.(json);
      sandboxFetches.delete(fetchId);
    },
    send: (json) => void sent.push(JSON.parse(json)),
  };

  (context as any).__trance_native = host;
  vm.runInContext(readFileSync(BUNDLE, 'utf8'), context, { filename: 'trance-native.js' });
  return {
    context,
    sent,
    logs,
    receive: (msg: object) => js('__trance_receive', JSON.stringify(msg)),
    stop: () => timers.forEach((t) => clearTimeout(t)),
  };
}

const settle = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('the native bundle', () => {
  let model: { url: string; server: Server };
  beforeAll(async () => (model = await modelServer()));
  afterAll(() => model.server.close());

  it('is up to date with the source', async () => {
    const { execFileSync } = await import('node:child_process');
    const before = readFileSync(BUNDLE, 'utf8');
    execFileSync(process.execPath, ['--import', 'tsx', join(import.meta.dirname, '..', 'scripts', 'build-native.ts')], { stdio: 'pipe' });
    expect(readFileSync(BUNDLE, 'utf8') === before, 'run npm run build:native and commit the result').toBe(true);
  }, 60_000);

  it('runs the whole runtime in a bare engine, through the native contract only', async () => {
    const n = bootNative();
    expect(vm.runInContext('typeof URL + typeof TextEncoder + typeof setTimeout', n.context)).toBe('functionfunctionfunction');
    vm.runInContext(
      `Trance.start(${JSON.stringify(JSON.stringify({ platform: 'test-native', openaiBaseUrl: model.url, models: { routes: { planner: [{ provider: 'openai', model: 'm' }], author: [{ provider: 'openai', model: 'm' }] } } }))})`,
      n.context,
    );
    expect(n.sent[0]).toMatchObject({ type: 'hello', protocol: 1, platform: 'test-native', needsKey: false });

    n.receive({ type: 'utterance', text: 'a counter please' });
    await settle(() => n.sent.some((m) => m.type === 'event' && m.event.type === 'surface.created'));
    n.receive({ type: 'action', name: 'surface.add_to_number', context: { surfaceId: 'counter', path: '/count' } });
    await settle(() => n.sent.some((m) => m.type === 'event' && m.event.type === 'surface.updated' && JSON.stringify(m.event.data).includes('"value":1')));

    // Authoring: the native sandbox runs the tests, with host.ui and private storage bridged back.
    n.receive({ type: 'utterance', text: 'add up 20 and 22' });
    await settle(() => n.sent.some((m) => m.type === 'event' && m.event.type === 'node.done' && m.event.data.cap === 'numbers.sum'), 15_000);
    const created = n.sent.find((m) => m.type === 'event' && m.event.type === 'surface.created' && m.event.data.surfaceId === 'sum');
    expect(JSON.stringify(created)).toContain('Sum: 42');
    const progress = n.sent.filter((m) => m.type === 'event' && m.event.type === 'node.progress').map((m) => m.event.data.message);
    expect(progress).toContain('summed 2');
    expect(n.sent.filter((m) => m.type === 'event' && m.event.type === 'error')).toEqual([]);
    n.stop();
  }, 30_000);

  it('has the native side re-check every egress request', async () => {
    const n = bootNative();
    const host = (n.context as any).__trance_native as NativeHost;
    const ask = (req: object) =>
      new Promise<any>((resolve) => {
        (n.context as any).__trance_callback = (_id: number, json: string) => resolve(JSON.parse(json));
        host.egress(JSON.stringify({ method: 'GET', headers: {}, maxBytes: 10, ...req }), 999);
      });
    expect((await ask({ url: 'https://localhost/', host: 'localhost' })).error).toMatch(/not a public address/);
    expect((await ask({ url: 'https://evil.example/', host: 'good.example' })).error).toMatch(/does not match/);
    expect((await ask({ url: 'http://good.example/', host: 'good.example' })).error).toMatch(/does not match/);
    n.stop();
  });
});
