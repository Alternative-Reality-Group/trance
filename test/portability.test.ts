import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fromBase64, sha256Hex, toBase64 } from '../src/core/bytes';
import { type ServerMessage, type Transport, createTrance } from '../src/core/host';
import { type TextInput, mockProvider } from '../src/core/kernel/models';
import { compileSchema } from '../src/core/kernel/schema';
import { randomId, sleep } from '../src/core/kernel/util';
import type { Platform } from '../src/core/platform';
import { nodeEgress, nodeSqlite } from '../src/platforms/node';

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

/** Packages the core may import: all of them run on every JavaScript platform. */
const PORTABLE_PACKAGES = ['@a2ui/web_core', '@cfworker/json-schema', 'quickjs-emscripten-core', '@jitl/quickjs-singlefile-mjs-release-sync'];

describe('the core is portable', () => {
  it('uses no Node APIs, no Node globals and only portable packages', () => {
    const problems: string[] = [];
    for (const file of files(join(import.meta.dirname, '..', 'src', 'core'))) {
      const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      for (const [, spec] of code.matchAll(/from\s+'([^']+)'/g)) {
        if (spec!.startsWith('.')) continue;
        if (!PORTABLE_PACKAGES.some((p) => spec === p || spec!.startsWith(`${p}/`))) problems.push(`${file}: imports ${spec}`);
      }
      for (const [name, pattern] of [
        ['process', /\bprocess\./],
        ['Buffer', /\bBuffer\b/],
        ['__dirname', /\b__dirname\b/],
        ['require', /\brequire\(/],
        ['structuredClone', /\bstructuredClone\b/],
        ['AbortSignal.any', /AbortSignal\.any\b/],
        ['AbortSignal.timeout', /AbortSignal\.timeout\b/],
      ] as const) {
        if (pattern.test(code)) problems.push(`${file}: uses ${name}`);
      }
      if (/\.\.\/platforms\//.test(code)) problems.push(`${file}: imports a platform`);
    }
    expect(problems).toEqual([]);
  });

  it('hashes and encodes exactly as Node does', () => {
    for (const size of [0, 1, 2, 3, 55, 56, 63, 64, 65, 1000, 100_000]) {
      const data = randomBytes(size);
      expect(sha256Hex(data), `sha256 of ${size} bytes`).toBe(createHash('sha256').update(data).digest('hex'));
      expect(toBase64(data)).toBe(data.toString('base64'));
      expect(Buffer.from(fromBase64(data.toString('base64'))).equals(data)).toBe(true);
    }
    expect(() => fromBase64('not*base64')).toThrow();
  });

  it('makes version 4 ids', () => {
    const ids = new Set(Array.from({ length: 200 }, randomId));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('checks schemas without generating code', () => {
    expect(() => compileSchema({ type: 'nonsense' })).toThrow();
    expect(() => compileSchema({ type: 'object', required: 'a' })).toThrow();
    const s = compileSchema({ type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false });
    expect(s.check({ n: 1 })).toBeNull();
    expect(s.check({})).toMatch(/n/);
    expect(s.check({ n: 'x' })).toMatch(/value\.n/);
    expect(s.check({ n: 1, extra: true })).toBeTruthy();
  });
});

describe('the Node platform', () => {
  it('refuses connections to private addresses as they are made', async () => {
    const req = {
      url: new URL('https://localhost/'),
      method: 'GET' as const,
      headers: {},
      signal: new AbortController().signal,
      maxBytes: 1024,
    };
    await expect(nodeEgress(req)).rejects.toThrow(/not a public address/);
  });
});

/** A platform with only what is required: a database. Everything else takes the portable defaults. */
function minimalPlatform(): Platform {
  return { name: 'minimal', sql: nodeSqlite(':memory:') };
}

/** Two ends of an in-process transport, as a worker or native bridge would provide. */
function pipe() {
  const toClient: ServerMessage[] = [];
  let deliver: (msg: unknown) => void = () => {};
  let closed: () => void = () => {};
  const transport: Transport = {
    send: (msg) => void toClient.push(JSON.parse(JSON.stringify(msg))),
    onMessage: (fn) => void (deliver = fn),
    onClose: (fn) => void (closed = fn),
  };
  return { transport, toClient, send: (msg: unknown) => deliver(msg), close: () => closed() };
}

describe('the client protocol', () => {
  it('runs the whole runtime over any transport, on a minimal platform', async () => {
    const provider = mockProvider('mock', (_m, _role, req) => {
      const input = req.input as TextInput;
      if (!input.prompt.includes('counter')) return JSON.stringify({ reply: 'Hello.', nodes: [] });
      return JSON.stringify({
        reply: 'Here is a counter.',
        nodes: [
          {
            id: 's',
            cap: 'surface.show',
            in: {
              surfaceId: 'counter',
              data: { count: 0 },
              components: [
                { id: 'root', component: 'Column', children: ['t', 'b'] },
                { id: 't', component: 'Text', text: { path: '/count' } },
                { id: 'bt', component: 'Text', text: '+1' },
                { id: 'b', component: 'Button', child: 'bt', action: { event: { name: 'surface.add_to_number', context: { surfaceId: 'counter', path: '/count' } } } },
              ],
            },
          },
        ],
      });
    });
    const trance = createTrance({
      platform: minimalPlatform(),
      providers: [provider],
      models: { routes: { planner: [{ provider: 'mock', model: 'm' }] } },
    });
    trance.start();
    const client = pipe();
    trance.connect(client.transport);
    const hello = client.toClient[0]!;
    expect(hello).toMatchObject({ type: 'hello', protocol: 1, platform: 'minimal', needsKey: false, surfaces: [] });

    client.send({ type: 'utterance', text: 'make a counter' });
    await sleep(100);
    const events = client.toClient.filter((m) => m.type === 'event').map((m) => (m as any).event);
    expect(events.some((e) => e.type === 'reply' && e.data.text === 'Here is a counter.')).toBe(true);
    expect(events.some((e) => e.type === 'surface.created' && e.data.surfaceId === 'counter')).toBe(true);

    // A press runs the capability with no model involved.
    client.send({ type: 'action', name: 'surface.add_to_number', context: { surfaceId: 'counter', path: '/count' } });
    await sleep(50);
    expect(trance.rt.surfaces.get('counter')!.data.count).toBe(1);

    // A second interface sees the same state; a closed one hears nothing more.
    client.close();
    const before = client.toClient.length;
    const second = pipe();
    trance.connect(second.transport);
    expect((second.toClient[0] as any).surfaces.map((s: any) => s.id)).toEqual(['counter']);
    second.send({ type: 'utterance', text: 'hi' });
    await sleep(50);
    expect(client.toClient.length).toBe(before);
    trance.close();
  });

  it('gives interfaces without a web server blobs as data URLs, and asks them for sensor readings', async () => {
    const trance = createTrance({ platform: minimalPlatform(), providers: [], models: { routes: {} } });
    const image = trance.rt.blobs.put(new Uint8Array([137, 80, 78, 71]), 'image/png');
    trance.rt.surfaces.show({
      surfaceId: 'pic',
      components: [{ id: 'root', component: 'Image', url: `/blob/${image.blob}` }],
    });
    const client = pipe();
    trance.connect(client.transport, { blobUrl: (hash, mime) => `data:${mime};base64,${toBase64(trance.rt.blobs.get(hash)!.data)}` });
    expect(JSON.stringify(client.toClient[0])).toContain('data:image/png;base64,iVBORw==');

    const reading = trance.rt.sensors.capture('camera', new AbortController().signal);
    await sleep(10);
    const request = client.toClient.find((m) => m.type === 'sensor.request') as any;
    expect(request.sensor).toBe('camera');
    client.send({ type: 'sensor.frame', requestId: request.requestId, data: toBase64(new Uint8Array([1, 2, 3])), mime: 'image/jpeg' });
    expect([...(await reading).data]).toEqual([1, 2, 3]);

    // Only image types are accepted from an interface.
    const second = trance.rt.sensors.capture('camera', new AbortController().signal);
    await sleep(10);
    const r2 = client.toClient.filter((m) => m.type === 'sensor.request').at(-1) as any;
    client.send({ type: 'sensor.frame', requestId: r2.requestId, data: 'PGh0bWw+', mime: 'text/html' });
    await expect(second).rejects.toThrow(/unsupported image type/);
    trance.close();
  });
});
