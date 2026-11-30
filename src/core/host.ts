import { loadGenerated, registerAuthoring } from './capabilities/authoring';
import { registerCore } from './capabilities/core';
import { fromBase64 } from './bytes';
import type { Event } from './kernel/events';
import type { Provider, RouterConfig } from './kernel/models';
import { type Runtime, createRuntime } from './kernel/runtime';
import { surfaceMessages, surfaceStyles } from './kernel/surfaces';
import { randomId } from './kernel/util';
import type { SensorFrame, SensorKind } from './kernel/world';
import type { Platform } from './platform';
import { openaiProvider } from './providers/openai';
import { Session } from './session';

/**
 * The client protocol: how an interface talks to a runtime. The same messages
 * travel over a WebSocket to a runtime on a server, over `postMessage` to a
 * runtime in a Web Worker, or over a native bridge on a phone. A transport only
 * moves JSON-compatible objects; it adds nothing and decides nothing.
 */
export interface Transport {
  send(msg: ServerMessage): void;
  onMessage(fn: (msg: unknown) => void): void;
  onClose(fn: () => void): void;
}

/** Runtime → interface. */
export type ServerMessage =
  | {
      type: 'hello';
      protocol: 1;
      platform: string;
      voice: boolean;
      needsKey: boolean;
      surfaces: Array<{ id: string; title: string; messages: unknown[]; styles: unknown }>;
      events: Event[];
      approvals: unknown[];
    }
  | { type: 'event'; event: Event }
  | { type: 'sensor.request'; requestId: string; sensor: SensorKind }
  | { type: 'provider_key.result'; ok: boolean; message?: string };

/** Interface → runtime, as documented in docs/protocol.md. */
export type ClientMessage =
  | { type: 'utterance'; text: string }
  | { type: 'audio'; data: string; mime: string }
  | { type: 'action'; name: string; context?: Record<string, unknown> }
  | { type: 'data'; surfaceId: string; value: Record<string, unknown> }
  | { type: 'approval'; planId: string; nodeId: string; allow: boolean; remember?: boolean }
  | { type: 'stop'; planId?: string }
  | { type: 'voice'; on: boolean }
  | { type: 'sensor.frame'; requestId: string; data?: string; mime?: string; error?: string }
  | { type: 'provider_key'; provider: 'openai'; key: string };

export const PROTOCOL_VERSION = 1;

/** Events the interface has no use for, or that are too large to send. */
const PRIVATE = new Set(['planner.done', 'surface.edited']);

/** Image types a sensor reading may arrive as. */
const SENSOR_TYPES = /^image\/(png|jpeg|webp)$/;

const BLOB_PATH = /^\/blob\/([0-9a-f]{64})$/;

export interface TranceOptions {
  platform: Platform;
  /** Which model does which job. */
  models: RouterConfig;
  /** Model providers. Defaults to one OpenAI-compatible provider configured by `openai`. */
  providers?: Provider[];
  /**
   * Add a host's own capabilities, providers' extras or event listeners before
   * the runtime starts. Runs after the built-in capabilities are registered and
   * before generated ones are loaded, so generated code can never shadow them.
   */
  extend?: (rt: Runtime) => void;
  openai?: {
    /** Used when no key has been entered through the interface. */
    apiKey?: () => string | undefined;
    /** Any OpenAI-compatible endpoint. */
    baseUrl?: string;
  };
}

export interface ConnectOptions {
  /**
   * How the interface can load a stored blob. Defaults to `/blob/<hash>`,
   * served by the platform's web server. A platform without one (a runtime in
   * a worker) returns a `data:` URL.
   */
  blobUrl?: (hash: string, mime: string) => string;
}

export interface Trance {
  rt: Runtime;
  session: Session;
  /** Serve one interface over a transport. Returns a function that disconnects it. */
  connect(transport: Transport, opts?: ConnectOptions): () => void;
  /** Resume interrupted plans and start triggers. Call once, after the platform is ready. */
  start(): void;
  close(): void;
}

/** Put together a runtime, its capabilities and its conversation loop on the given platform. */
export function createTrance(opts: TranceOptions): Trance {
  const baseUrl = (opts.openai?.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  // Filled in once the runtime exists; the provider looks the key up on every call.
  let rtRef: Runtime | undefined;
  const openaiKey = () => rtRef?.secrets.get('openai') ?? opts.openai?.apiKey?.();
  const rt = createRuntime({
    platform: opts.platform,
    providers: opts.providers ?? [openaiProvider({ apiKey: openaiKey, baseUrl })],
    models: opts.models,
  });
  rtRef = rt;
  registerCore(rt);
  registerAuthoring(rt);
  opts.extend?.(rt);
  loadGenerated(rt);
  const session = new Session(rt);
  const needsKey = () => !opts.providers && !openaiKey();

  const clients = new Set<Transport>();
  const send = (t: Transport, msg: ServerMessage) => {
    try {
      t.send(msg);
    } catch {
      // A transport that has gone away is removed when it reports closing.
    }
  };

  // A capability that needs a sensor reading asks the most recently connected interface for exactly one.
  const waiting = new Map<string, { resolve: (f: SensorFrame) => void; reject: (e: Error) => void }>();
  rt.sensors.attach((kind, signal) => {
    const t = [...clients].at(-1);
    if (!t) return Promise.reject(new Error(`no interface is connected to provide the ${kind}`));
    const requestId = randomId();
    return new Promise<SensorFrame>((resolve, reject) => {
      waiting.set(requestId, { resolve, reject });
      signal.addEventListener('abort', () => (waiting.delete(requestId), reject(new Error('stopped'))), { once: true });
      send(t, { type: 'sensor.request', requestId, sensor: kind });
    }).finally(() => waiting.delete(requestId));
  });

  function connect(transport: Transport, copts: ConnectOptions = {}): () => void {
    const blobUrl = copts.blobUrl;
    // Rewrite /blob/<hash> references for interfaces that load blobs another way.
    const resolve = <T>(value: T): T => {
      if (!blobUrl) return value;
      const walk = (v: unknown): unknown => {
        if (typeof v === 'string') {
          const m = BLOB_PATH.exec(v);
          const stored = m ? rt.blobs.get(m[1]!) : undefined;
          return stored ? blobUrl(m![1]!, stored.mime) : v;
        }
        if (Array.isArray(v)) return v.map(walk);
        if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
        return v;
      };
      return walk(value) as T;
    };
    const outgoing = (e: Event): Event => {
      if (e.type === 'speech.ready') {
        const { blob, mime } = e.data.audio;
        return { ...e, data: { ...e.data, audio: { ...e.data.audio, url: blobUrl ? blobUrl(blob, mime) : `/blob/${blob}` } } };
      }
      return e.type.startsWith('surface.') ? resolve(e) : e;
    };

    clients.add(transport);
    const unsubscribe = rt.log.subscribe((e) => {
      if (!PRIVATE.has(e.type)) send(transport, { type: 'event', event: outgoing(e) });
    });
    let open = true;
    const disconnect = () => {
      if (!open) return;
      open = false;
      clients.delete(transport);
      unsubscribe();
    };
    transport.onClose(disconnect);

    // Everything the interface needs to redraw itself comes from the store.
    send(transport, {
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      platform: opts.platform.name,
      voice: session.voice,
      needsKey: needsKey(),
      surfaces: rt.surfaces
        .list()
        .map((s) => ({ id: s.id, title: s.title, messages: resolve(surfaceMessages(s)), styles: surfaceStyles(s) })),
      events: rt.log
        .query()
        .filter((e) => !PRIVATE.has(e.type) && !e.type.startsWith('surface.') && e.type !== 'speech.ready')
        .slice(-400),
      approvals: rt.scheduler.pendingApprovals(),
    });

    transport.onMessage((raw) => {
      if (!open || !raw || typeof raw !== 'object') return;
      const msg = raw as Record<string, any>;
      try {
        switch (msg.type) {
          case 'utterance':
            if (typeof msg.text === 'string' && msg.text.trim()) void session.utterance(msg.text.trim());
            break;
          case 'audio':
            void session.audio(fromBase64(String(msg.data)), String(msg.mime));
            break;
          case 'action':
            session.action(String(msg.name), msg.context && typeof msg.context === 'object' ? msg.context : {});
            break;
          case 'data':
            if (msg.value && typeof msg.value === 'object' && !Array.isArray(msg.value)) {
              rt.surfaces.saveUserData(String(msg.surfaceId), msg.value);
            }
            break;
          case 'provider_key':
            setProviderKey(transport, msg.provider, String(msg.key ?? '').trim());
            break;
          case 'approval':
            rt.scheduler.resolveApproval(String(msg.planId), String(msg.nodeId), !!msg.allow, { remember: !!msg.remember });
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
            else if (!SENSOR_TYPES.test(String(msg.mime))) w.reject(new Error('the interface sent an unsupported image type'));
            else w.resolve({ data: fromBase64(String(msg.data)), mime: String(msg.mime) });
            break;
          }
        }
      } catch (e) {
        rt.log.append({ type: 'error', data: { message: (e as Error).message } });
      }
    });
    return disconnect;
  }

  /** Check a key with the provider before keeping it. The key is never logged or sent back. */
  function setProviderKey(t: Transport, provider: unknown, key: string): void {
    if (provider !== 'openai' || !/^[\w-]{20,300}$/.test(key)) {
      return send(t, { type: 'provider_key.result', ok: false, message: 'That does not look like an API key.' });
    }
    void fetch(`${baseUrl}/models`, { headers: { Authorization: `Bearer ${key}` } })
      .then((res) => {
        if (!res.ok) return send(t, { type: 'provider_key.result', ok: false, message: 'The provider did not accept that key.' });
        rt.secrets.set('openai', key);
        rt.log.append({ type: 'provider.key_set', actor: 'user', data: { provider: 'openai' } });
        send(t, { type: 'provider_key.result', ok: true });
      })
      .catch(() => send(t, { type: 'provider_key.result', ok: false, message: 'The provider could not be reached to check the key.' }));
  }

  let started = false;
  return {
    rt,
    session,
    connect,
    start() {
      if (started) return;
      started = true;
      session.resume();
      rt.startTriggers();
    },
    close() {
      for (const w of waiting.values()) w.reject(new Error('the runtime is closing'));
      clients.clear();
      rt.close();
    },
  };
}
