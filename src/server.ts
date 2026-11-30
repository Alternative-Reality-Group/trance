import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { type IncomingMessage, type Server, createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type WebSocket, WebSocketServer } from 'ws';
import { loadGenerated, registerAuthoring } from './capabilities/authoring';
import { registerCore } from './capabilities/core';
import type { Event } from './kernel/events';
import type { Provider, RouterConfig } from './kernel/models';
import { type Runtime, createRuntime } from './kernel/runtime';
import { surfaceMessages, surfaceStyles } from './kernel/surfaces';
import type { SensorFrame, SensorKind } from './kernel/world';
import { openaiProvider } from './providers/openai';
import { Session } from './session';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};

/** Events the interface has no use for, or that are too large to send. */
const PRIVATE = new Set(['planner.done', 'surface.edited']);

/**
 * The interface loads nothing from anywhere else. Surfaces are written by
 * models and by generated code, so an image or a stylesheet pointing at
 * another host would be a way to send data out that bypasses the policy gate.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

/** Media types a stored blob may be served as. Anything else is sent as an opaque download. */
const BLOB_TYPES = /^(image\/(png|jpeg|gif|webp|avif)|audio\/(mpeg|mp4|ogg|webm|wav|x-wav)|video\/(mp4|webm))$/;

/** Host names under which the machine running the runtime reaches itself. */
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** The host name in a Host header, without the port. */
function hostName(header: string | undefined): string {
  if (!header) return '';
  const h = header.toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0]!;
}

export interface ServerOptions {
  dbPath?: string;
  port?: number;
  /** Address to listen on. Use 0.0.0.0 to accept connections from other devices. */
  host?: string;
  /** Secret that other devices must present. Generated when not given. */
  accessKey?: string;
  /** Require the access key even from this machine, e.g. behind a reverse proxy. Defaults to REQUIRE_KEY. */
  requireKey?: boolean;
  providers?: Provider[];
  models?: RouterConfig;
  webDir?: string;
}

export interface Running {
  /** Path and query that signs another device in, e.g. `/?key=...`. */
  accessPath: string;
  rt: Runtime;
  session: Session;
  server: Server;
  port: number;
  close(): Promise<void>;
}

export async function startServer(opts: ServerOptions = {}): Promise<Running> {
  const dbPath = opts.dbPath ?? join(ROOT, 'data', 'env.db');
  mkdirSync(dirname(dbPath), { recursive: true });
  // A provider key entered through the interface is kept in a file only the
  // runtime's own user can read. It is never logged or sent back to a client.
  const secretsPath = join(dirname(dbPath), 'secrets.json');
  const secrets: Record<string, string> = existsSync(secretsPath) ? JSON.parse(readFileSync(secretsPath, 'utf8')) : {};
  const openaiKey = () => secrets.openai ?? process.env.OPENAI_API_KEY;
  const openaiBase = (process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  const needsKey = () => !opts.providers && !openaiKey();

  const rt = createRuntime({
    dbPath,
    providers: opts.providers ?? [openaiProvider({ apiKey: openaiKey, baseUrl: openaiBase })],
    models: opts.models ?? JSON.parse(readFileSync(process.env.TRANCE_MODELS ?? join(ROOT, 'config', 'models.json'), 'utf8')),
  });
  registerCore(rt);
  registerAuthoring(rt);
  loadGenerated(rt);
  const session = new Session(rt);
  const webDir = opts.webDir ?? join(ROOT, 'web', 'dist');

  // The environment holds a camera, a microphone and a paid model account, so
  // only the machine it runs on may use it without the access key. Anything
  // arriving from elsewhere, including through a tunnel or reverse proxy, must
  // have signed in with the key.
  const accessKey = opts.accessKey ?? process.env.ACCESS_KEY ?? randomBytes(18).toString('base64url');
  const sameKey = (given: string) => {
    const a = Buffer.from(given);
    const b = Buffer.from(accessKey);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const requireKey = opts.requireKey ?? !!process.env.REQUIRE_KEY;
  const isLocal = (req: IncomingMessage) => {
    // A runtime behind a reverse proxy sees every request arrive from the proxy, so every request can look local.
    if (requireKey) return false;
    const addr = req.socket.remoteAddress ?? '';
    const loopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
    const forwarded = ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'via'].some(
      (h) => req.headers[h] !== undefined,
    );
    // A page on another site can make the browser send requests here under a
    // name that resolves to this machine (DNS rebinding). Only a loopback name counts as local.
    return loopback && !forwarded && LOOPBACK_NAMES.has(hostName(req.headers.host));
  };
  const authorised = (req: IncomingMessage) => {
    if (isLocal(req)) return true;
    const cookie = /(?:^|;\s*)trance_key=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    if (cookie === undefined) return false;
    try {
      return sameKey(decodeURIComponent(cookie));
    } catch {
      return false;
    }
  };
  /**
   * Browsers let any web page open a WebSocket to any address, including this
   * one, and send cookies with it. Only the runtime's own interface may connect.
   */
  const sameOrigin = (req: IncomingMessage) => {
    const origin = req.headers.origin;
    // Clients that are not browsers send no Origin; they cannot be driven by a web page.
    if (origin === undefined) return true;
    try {
      return new URL(origin).host.toLowerCase() === String(req.headers.host ?? '').toLowerCase();
    } catch {
      return false;
    }
  };

  const server = createServer((req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return void res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return void res.writeHead(400).end();
    }
    const offered = url.searchParams.get('key');
    if (offered !== null && sameKey(offered)) {
      const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      res.writeHead(302, {
        'Set-Cookie': `trance_key=${encodeURIComponent(accessKey)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000${secure}`,
        Location: '/',
      });
      return void res.end();
    }
    if (!authorised(req)) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      return void res.end('This environment is private. Open it with the access link shown when it was started.');
    }
    if (url.pathname.startsWith('/blob/')) {
      const blob = rt.blobs.get(url.pathname.slice(6));
      if (!blob) return void res.writeHead(404).end();
      const safe = BLOB_TYPES.test(blob.mime);
      res.writeHead(200, {
        'Content-Type': safe ? blob.mime : 'application/octet-stream',
        ...(safe ? {} : { 'Content-Disposition': 'attachment' }),
        // Blobs are private: never kept by a shared cache. Their content never changes.
        'Cache-Control': 'private, max-age=31536000, immutable',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      });
      return void res.end(blob.data);
    }
    const rel = normalize(url.pathname === '/' ? '/index.html' : url.pathname);
    const file = join(webDir, rel);
    const isFile = (f: string) => {
      try {
        return statSync(f).isFile();
      } catch {
        return false;
      }
    };
    if (!file.startsWith(webDir + sep) || !isFile(file)) {
      return void res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found. Run "npm run build" first.');
    }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  });

  const clients = new Set<WebSocket>();
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: 32 * 1024 * 1024,
    verifyClient: ({ req }: { req: IncomingMessage }) => sameOrigin(req) && authorised(req),
  });
  const send = (ws: WebSocket, msg: unknown) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));
  const publish = (e: Event) => {
    if (PRIVATE.has(e.type)) return;
    for (const ws of clients) send(ws, { type: 'event', event: e });
  };
  rt.log.subscribe(publish);

  // A capability that needs a sensor reading asks the interface for exactly one.
  const waiting = new Map<string, { resolve: (f: SensorFrame) => void; reject: (e: Error) => void }>();
  rt.sensors.attach((kind: SensorKind, signal: AbortSignal) => {
    const ws = [...clients].at(-1);
    if (!ws) return Promise.reject(new Error(`no interface is connected to provide the ${kind}`));
    const requestId = randomUUID();
    return new Promise<SensorFrame>((resolveFrame, reject) => {
      waiting.set(requestId, { resolve: resolveFrame, reject });
      signal.addEventListener('abort', () => waiting.delete(requestId), { once: true });
      send(ws, { type: 'sensor.request', requestId, sensor: kind });
    }).finally(() => waiting.delete(requestId));
  });

  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
    // Everything the interface needs to redraw itself comes from the store.
    send(ws, {
      type: 'hello',
      voice: session.voice,
      needsKey: needsKey(),
      surfaces: rt.surfaces
        .list()
        .map((s) => ({ id: s.id, title: s.title, messages: surfaceMessages(s), styles: surfaceStyles(s) })),
      events: rt.log
        .query()
        .filter((e) => !PRIVATE.has(e.type) && !e.type.startsWith('surface.') && e.type !== 'speech.ready')
        .slice(-400),
      approvals: rt.scheduler.pendingApprovals(),
    });

    ws.on('message', (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      try {
        switch (msg.type) {
          case 'utterance':
            if (typeof msg.text === 'string' && msg.text.trim()) void session.utterance(msg.text.trim());
            break;
          case 'audio':
            void session.audio(Buffer.from(String(msg.data), 'base64'), String(msg.mime));
            break;
          case 'action':
            session.action(String(msg.name), msg.context ?? {});
            break;
          case 'data':
            if (msg.value && typeof msg.value === 'object' && !Array.isArray(msg.value)) {
              rt.surfaces.saveUserData(String(msg.surfaceId), msg.value);
            }
            break;
          case 'provider_key': {
            const key = String(msg.key ?? '').trim();
            if (msg.provider !== 'openai' || !/^[\w-]{20,300}$/.test(key)) {
              send(ws, { type: 'provider_key.result', ok: false, message: 'That does not look like an API key.' });
              break;
            }
            // Check the key before keeping it.
            void fetch(`${openaiBase}/models`, { headers: { Authorization: `Bearer ${key}` } })
              .then((res) => {
                if (!res.ok) {
                  return send(ws, { type: 'provider_key.result', ok: false, message: 'OpenAI did not accept that key.' });
                }
                secrets.openai = key;
                writeFileSync(secretsPath, JSON.stringify(secrets), { mode: 0o600 });
                rt.log.append({ type: 'provider.key_set', actor: 'user', data: { provider: 'openai' } });
                send(ws, { type: 'provider_key.result', ok: true });
              })
              .catch(() =>
                send(ws, { type: 'provider_key.result', ok: false, message: 'OpenAI could not be reached to check the key.' }),
              );
            break;
          }
          case 'approval':
            rt.scheduler.resolveApproval(String(msg.planId), String(msg.nodeId), !!msg.allow, {
              remember: !!msg.remember,
            });
            break;
          case 'stop':
            if (msg.planId) session.stop(String(msg.planId));
            else session.stopAll('stopped by the user');
            break;
          case 'voice':
            session.voice = !!msg.on;
            rt.log.append({ type: 'voice.changed', actor: 'user', data: { on: session.voice } });
            break;
          case 'sensor.frame': {
            const w = waiting.get(String(msg.requestId));
            if (!w) break;
            if (msg.error) w.reject(new Error(String(msg.error)));
            else if (!/^image\/(png|jpeg|webp)$/.test(String(msg.mime))) w.reject(new Error('the interface sent an unsupported image type'));
            else w.resolve({ data: Buffer.from(String(msg.data), 'base64'), mime: String(msg.mime) });
            break;
          }
        }
      } catch (e) {
        rt.log.append({ type: 'error', data: { message: (e as Error).message } });
      }
    });
  });

  await new Promise<void>((ready) => server.listen(opts.port ?? 4747, opts.host ?? process.env.HOST ?? '127.0.0.1', ready));
  const port = (server.address() as { port: number }).port;
  session.resume();
  rt.startTriggers();

  return {
    accessPath: `/?key=${accessKey}`,
    rt,
    session,
    server,
    port,
    close: () =>
      new Promise<void>((done) => {
        for (const ws of clients) ws.terminate();
        wss.close();
        server.close(() => (rt.close(), done()));
      }),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 4747);
  startServer({ port }).then((s) => {
    console.log(`Trance is running at http://localhost:${s.port}`);
    console.log(`From a phone or any other device, add this to its address: ${s.accessPath}`);
  });
}
