import { describe, expect, it } from 'vitest';
import { registerCore } from '../src/core/capabilities/core';
import { mockProvider } from '../src/core/kernel/models';
import type { TextInput } from '../src/core/kernel/models';
import { SurfaceError } from '../src/core/kernel/surfaces';
import { sleep } from '../src/core/kernel/util';
import { Session } from '../src/core/session';
import { boot, tempDb } from './helpers';

const notepad = {
  surfaceId: 'pad',
  title: 'Pad',
  components: [
    { id: 'root', component: 'Column', children: ['heading', 'field'] },
    { id: 'heading', component: 'Text', text: 'First', variant: 'h3' },
    { id: 'field', component: 'TextField', label: 'Note', value: { path: '/note' } },
  ],
  data: { note: '' },
};

/** A runtime whose models are scripted: `plans` are returned in order by the planning roles. */
function scripted(plans: unknown[], dbPath = tempDb()) {
  const calls: Array<{ role: string; prompt: string }> = [];
  const provider = mockProvider('mock', (_model, role, req) => {
    const input = req.input as TextInput;
    calls.push({ role, prompt: input.prompt ?? '' });
    if (role === 'vision') return JSON.stringify({ answer: '3', confidence: 0.8 });
    if (role === 'speak') return { audio: Buffer.from('fake-audio'), mime: 'audio/mpeg' };
    if (role === 'transcribe') return '  show me a pad ';
    const next = plans.shift();
    return typeof next === 'string' ? next : JSON.stringify(next ?? { reply: 'Nothing to do.', nodes: [] });
  });
  const route = [{ provider: 'mock', model: 'm' }];
  const rt = boot(dbPath, {
    providers: [provider],
    models: { routes: { planner: route, author: route, vision: route, speak: route, transcribe: route } },
  });
  registerCore(rt);
  return { rt, session: new Session(rt), calls };
}

const settle = () => sleep(30);

describe('surfaces', () => {
  it('are created, patched one component at a time, and survive a restart', () => {
    const a = boot();
    a.surfaces.show(notepad);
    a.surfaces.show({ surfaceId: 'pad', components: [{ id: 'heading', component: 'Text', text: 'Second' }] });
    a.surfaces.saveUserData('pad', { note: 'typed by the user' });

    const patch = a.log.query({ type: 'surface.updated' })[0]!.data.messages;
    expect(patch).toHaveLength(1);
    expect(patch[0].updateComponents.components).toEqual([{ id: 'heading', component: 'Text', text: 'Second' }]);
    a.close();

    const b = boot(a.dbPath);
    const pad = b.surfaces.get('pad')!;
    expect(pad.components.map((c) => c.id)).toEqual(['root', 'heading', 'field']);
    expect(pad.components[1]!.text).toBe('Second');
    expect(pad.data).toEqual({ note: 'typed by the user' });
  });

  it('refuse anything that would not render, and keep the previous version', () => {
    const rt = boot();
    registerCore(rt);
    rt.surfaces.show(notepad);
    const bad = [
      [{ id: 'x', component: 'Carousel' }],
      [{ id: 'root', component: 'Column', children: ['ghost'] }],
      [{ id: 'b', component: 'Button', variant: 'primary' }],
      [
        { id: 'b', component: 'Button', child: 'heading', action: { event: { name: 'not.a_capability', context: {} } } },
      ],
    ];
    for (const components of bad) {
      expect(() => rt.surfaces.show({ surfaceId: 'pad', components: components as any })).toThrow(SurfaceError);
    }
    expect(() => rt.surfaces.show({ surfaceId: 'empty', components: [] })).toThrow(/root/);
    expect(rt.surfaces.get('pad')!.components).toHaveLength(3);
  });

  it('update live when one value changes', () => {
    const rt = boot();
    rt.surfaces.show(notepad);
    rt.surfaces.setData('pad', '/note', 'hello');
    expect(rt.surfaces.get('pad')!.data.note).toBe('hello');
    expect(rt.log.query({ type: 'surface.updated' }).at(-1)!.data.messages[0].updateDataModel).toEqual({
      surfaceId: 'pad',
      path: '/note',
      value: 'hello',
    });
  });
});

describe('session', () => {
  it('turns a request into a plan and tells the user straight away', async () => {
    const { rt, session } = scripted([
      { reply: 'Putting up a pad.', nodes: [{ id: 'pad', cap: 'surface.show', in: notepad, label: 'Opening the pad' }] },
    ]);
    await session.utterance('show me a pad');
    await settle();
    expect(rt.surfaces.get('pad')).toBeDefined();
    const types = rt.log.query().map((e) => e.type);
    expect(types.indexOf('reply')).toBeLessThan(types.indexOf('plan.opened'));
    expect(rt.log.query({ type: 'node.added' })[0]!.data.label).toBe('Opening the pad');
  });

  it('runs a control’s action directly, with no model call', async () => {
    const { rt, session, calls } = scripted([]);
    rt.surfaces.show(notepad);
    session.action('surface.set_data', { surfaceId: 'pad', path: '/note', value: 'from a button' });
    await settle();
    expect(rt.surfaces.get('pad')!.data.note).toBe('from a button');
    expect(calls).toEqual([]);
    expect(rt.log.query({ type: 'plan.done' })).toHaveLength(1);
  });

  it('sends a rejected plan back with the reason, then escalates to the stronger model', async () => {
    const good = { reply: 'ok', nodes: [{ id: 'a', cap: 'text.format', in: { template: 'x' } }] };
    const { rt, session, calls } = scripted([
      { reply: '', nodes: [{ id: 'a', cap: 'imaginary.thing', in: {} }] },
      'not json at all',
      good,
    ]);
    await session.utterance('do something');
    await settle();
    expect(calls.map((c) => c.role)).toEqual(['planner', 'planner', 'author']);
    expect(calls[1]!.prompt).toMatch(/rejected by the runtime: .*no capability named "imaginary.thing"/);
    expect(rt.log.query({ type: 'planner.rejected' })).toHaveLength(2);
    expect(rt.log.query({ type: 'plan.done' })).toHaveLength(1);
  });

  it('stops everything on "stop" without consulting a model', async () => {
    const { rt, session, calls } = scripted([
      { reply: 'Looking.', nodes: [{ id: 'shot', cap: 'camera.capture', in: {}, label: 'Taking a photo' }] },
    ]);
    await session.utterance('look at me');
    await settle();
    expect(rt.scheduler.pendingApprovals()).toHaveLength(1);
    const before = calls.length;
    await session.utterance('Stop.');
    await settle();
    expect(calls.length).toBe(before);
    expect(rt.log.query({ type: 'plan.cancelled' })).toHaveLength(1);
    expect(rt.scheduler.pendingApprovals()).toEqual([]);
  });

  it('asks before using the camera, takes one frame, and records the reading as an inference', async () => {
    const { rt, session } = scripted([
      {
        reply: 'Let me look.',
        nodes: [
          { id: 'shot', cap: 'camera.capture', in: {} },
          { id: 'see', cap: 'vision.ask', in: { image: { $ref: 'shot.image' }, question: 'How many?' } },
          { id: 'say', cap: 'speech.say', in: { text: { $ref: 'see.answer' } } },
        ],
      },
    ]);
    let frames = 0;
    rt.sensors.attach(async () => (frames++, { data: Buffer.from('jpeg-bytes'), mime: 'image/jpeg' }));
    await session.utterance('how many?');
    await settle();
    expect(frames).toBe(0);
    const [ask] = rt.scheduler.pendingApprovals();
    expect(ask).toMatchObject({ cap: 'camera.capture', effects: ['sensor.camera'] });

    rt.scheduler.resolveApproval(ask!.planId, ask!.nodeId, true);
    await settle();
    expect(frames).toBe(1);
    expect(rt.log.query({ type: 'reply' }).at(-1)!.data.text).toBe('3');
    const facts = rt.facts.current();
    expect(facts.find((f) => f.kind === 'inferred')).toMatchObject({ confidence: 0.8 });
    expect(facts.find((f) => f.kind === 'inferred')!.expiresAt).not.toBeNull();
    expect(facts.some((f) => f.kind === 'observed')).toBe(true);
  });

  it('makes one automatic repair attempt when a step fails', async () => {
    const { rt, session, calls } = scripted([
      { reply: 'On it.', nodes: [{ id: 'bad', cap: 'surface.set_data', in: { surfaceId: 'nope', path: '/a', value: 1 } }] },
      { reply: 'There is no such surface.', nodes: [] },
    ]);
    await session.utterance('set a value');
    await sleep(60);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).toMatch(/did not finish: step \\?"bad\\?" failed: there is no surface/);
    expect(rt.log.query({ type: 'reply' }).at(-1)!.data.text).toBe('There is no such surface.');
  });

  it('speaks replies only when voice is on, and hears audio as an utterance', async () => {
    const { rt, session } = scripted([{ reply: 'Hello.', nodes: [] }, { reply: 'Hello again.', nodes: [] }]);
    await session.utterance('hi');
    await settle();
    expect(rt.log.query({ type: 'speech.ready' })).toHaveLength(0);

    session.voice = true;
    await session.audio(Buffer.from('audio'), 'audio/webm');
    await settle();
    const heard = rt.log.query({ type: 'utterance' }).at(-1)!;
    expect(heard.data).toEqual({ text: 'show me a pad', source: 'voice' });
    const spoken = rt.log.query({ type: 'speech.ready' });
    expect(spoken).toHaveLength(1);
    expect(Buffer.from(rt.blobs.get(spoken[0]!.data.audio.blob)!.data).toString()).toBe('fake-audio');
  });
});

describe('access from other devices', () => {
  it('lets the local machine in, and anyone else only with the access key', async () => {
    const { startServer } = await import('../src/platforms/node/server');
    const s = await startServer({ dbPath: tempDb(), port: 0, providers: [], models: { routes: {} }, accessKey: 'sesame' });
    const base = `http://127.0.0.1:${s.port}`;
    const remote = { 'x-forwarded-for': '203.0.113.9' };
    try {
      expect((await fetch(`${base}/blob/none`)).status).toBe(404);
      expect((await fetch(`${base}/blob/none`, { headers: remote })).status).toBe(401);
      expect((await fetch(`${base}/?key=wrong`, { headers: remote })).status).toBe(401);

      const signIn = await fetch(`${base}/?key=sesame`, { headers: remote, redirect: 'manual' });
      expect(signIn.status).toBe(302);
      const cookie = signIn.headers.get('set-cookie')!.split(';')[0]!;
      expect((await fetch(`${base}/blob/none`, { headers: { ...remote, cookie } })).status).toBe(404);

      const { WebSocket } = await import('ws');
      const open = (headers: Record<string, string>) =>
        new Promise<string>((done) => {
          const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws`, { headers });
          ws.on('open', () => (ws.close(), done('open')));
          ws.on('error', () => done('refused'));
        });
      expect(await open(remote)).toBe('refused');
      expect(await open({ ...remote, cookie })).toBe('open');
    } finally {
      await s.close();
    }
  });

  it('refuses web pages on other sites, including through DNS rebinding', async () => {
    const { startServer } = await import('../src/platforms/node/server');
    const s = await startServer({ dbPath: tempDb(), port: 0, providers: [], models: { routes: {} }, accessKey: 'sesame' });
    const base = `http://127.0.0.1:${s.port}`;
    try {
      const { WebSocket } = await import('ws');
      const open = (headers: Record<string, string>) =>
        new Promise<string>((done) => {
          const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws`, { headers });
          ws.on('open', () => (ws.close(), done('open')));
          ws.on('error', () => done('refused'));
        });
      // The runtime's own page, and clients that are not browsers.
      expect(await open({ origin: base })).toBe('open');
      expect(await open({})).toBe('open');
      // A page on another site, opened in a browser on this machine.
      expect(await open({ origin: 'https://evil.example' })).toBe('refused');
      expect(await open({ origin: 'null' })).toBe('refused');
      // A name that resolves to this machine is not a loopback name: the key is needed.
      expect(await open({ host: `rebind.example:${s.port}`, origin: `http://rebind.example:${s.port}` })).toBe('refused');
      const { request } = await import('node:http');
      const status = await new Promise<number>((done) =>
        request({ host: '127.0.0.1', port: s.port, path: '/blob/none', headers: { host: 'rebind.example' } }, (res) => {
          res.resume();
          done(res.statusCode ?? 0);
        }).end(),
      );
      expect(status).toBe(401);
    } finally {
      await s.close();
    }
  });

  it('can require the key from this machine too', async () => {
    const { startServer } = await import('../src/platforms/node/server');
    const s = await startServer({ dbPath: tempDb(), port: 0, providers: [], models: { routes: {} }, accessKey: 'sesame', requireKey: true });
    try {
      expect((await fetch(`http://127.0.0.1:${s.port}/blob/none`)).status).toBe(401);
    } finally {
      await s.close();
    }
  });

  it('sends security headers, refuses writes, and survives odd paths', async () => {
    const { startServer } = await import('../src/platforms/node/server');
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const webDir = mkdtempSync(join(tmpdir(), 'trance-web-'));
    writeFileSync(join(webDir, 'index.html'), '<!doctype html>');
    mkdirSync(join(webDir, 'assets'));
    const s = await startServer({ dbPath: tempDb(), port: 0, providers: [], models: { routes: {} }, webDir });
    const base = `http://127.0.0.1:${s.port}`;
    try {
      const page = await fetch(`${base}/`);
      expect(page.status).toBe(200);
      expect(page.headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(page.headers.get('x-content-type-options')).toBe('nosniff');
      expect((await fetch(`${base}/`, { method: 'POST' })).status).toBe(405);
      // A directory, and attempts to leave the web directory, are not found rather than a crash.
      expect((await fetch(`${base}/assets`)).status).toBe(404);
      expect((await fetch(`${base}/..%2F..%2Fetc%2Fpasswd`)).status).toBe(404);
      expect((await fetch(`${base}/`)).status).toBe(200);

      // A blob with a type that a browser would run is only ever offered as a download.
      const html = s.rt.blobs.put(Buffer.from('<script>alert(1)</script>'), 'text/html');
      const served = await fetch(`${base}/blob/${html.blob}`);
      expect(served.headers.get('content-type')).toBe('application/octet-stream');
      expect(served.headers.get('content-disposition')).toBe('attachment');
      expect(served.headers.get('cache-control')).toMatch(/^private/);
      const png = s.rt.blobs.put(Buffer.from('png'), 'image/png');
      expect((await fetch(`${base}/blob/${png.blob}`)).headers.get('content-type')).toBe('image/png');
    } finally {
      await s.close();
    }
  });
});
