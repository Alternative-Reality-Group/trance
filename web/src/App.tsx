import { A2uiSurface } from '@a2ui/react/v0_9';
import { MessageProcessor } from '@a2ui/web_core/v0_9';
import { basicCatalog } from '@a2ui/web_core/v0_9/basic_catalog';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { type Activity, type Ev, initialActivity, reduce } from './activity';
import { type Connection, MODE, connect as openConnection } from './connection';
import { captureFrame, useCamera, useMicrophone, useSpeechQueue } from './media';

type Send = (msg: unknown) => void;
type Style = Record<string, string>;
type SurfaceStyles = { panel: Style; components: Record<string, Style> };

/** One connection to the runtime. The page holds no state the runtime does not also hold. */
function useRuntime() {
  const [activity, dispatch] = useReducer(reduce, initialActivity);
  const [connected, setConnected] = useState(false);
  const [processor, setProcessor] = useState<MessageProcessor | null>(null);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [styles, setStyles] = useState<Record<string, SurfaceStyles>>({});
  const [voice, setVoice] = useState(false);
  const [keySetup, setKeySetup] = useState<{ needed: boolean; message?: string; checking?: boolean }>({ needed: false });
  const [fatal, setFatal] = useState<string | null>(null);
  const connRef = useRef<Connection | null>(null);
  const handlers = useRef<{ onSensor?: (m: any) => void; onSpeech?: (e: Ev) => void }>({});
  const send: Send = useCallback((msg) => connRef.current?.send(msg), []);

  useEffect(() => {
    let closed = false;
    let retry: ReturnType<typeof setTimeout>;
    let current: MessageProcessor | null = null;
    // What the runtime last told us each surface's data is, to tell the user's edits from its own.
    const fromServer = new Map<string, string>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();

    const watch = (p: MessageProcessor) => {
      const attach = (surface: any) => {
        surface.dataModel.subscribe('/', (value: unknown) => {
          const json = JSON.stringify(value ?? {});
          if (json === fromServer.get(surface.id)) return;
          clearTimeout(timers.get(surface.id));
          timers.set(
            surface.id,
            setTimeout(() => {
              fromServer.set(surface.id, json);
              send({ type: 'data', surfaceId: surface.id, value: JSON.parse(json) });
            }, 400),
          );
        });
      };
      p.onSurfaceCreated(attach);
    };

    const apply = (p: MessageProcessor, messages: any[]) => {
      p.processMessages(messages);
      for (const m of messages) {
        const id = (m.updateDataModel ?? m.createSurface)?.surfaceId;
        const s = id && p.getSurface(id);
        if (s) fromServer.set(id, JSON.stringify(s.dataModel.get('/') ?? {}));
      }
    };

    const onMessage = (msg: any) => {
      if (msg.type === 'hello') {
        current?.dispose();
        const p = new MessageProcessor([basicCatalog], (a) =>
          send({ type: 'action', name: a.name, context: a.context, surfaceId: a.surfaceId }),
        );
        watch(p);
        current = p;
        const t: Record<string, string> = {};
        const st: Record<string, SurfaceStyles> = {};
        for (const s of msg.surfaces) {
          t[s.id] = s.title;
          if (s.styles) st[s.id] = s.styles;
          apply(p, s.messages);
        }
        setTitles(t);
        setStyles(st);
        setProcessor(p);
        setVoice(msg.voice);
        setKeySetup({ needed: !!msg.needsKey });
        dispatch({ type: 'reset', events: msg.events, approvals: msg.approvals });
      } else if (msg.type === 'event') {
        const e: Ev = msg.event;
        if (e.type.startsWith('surface.') && current && e.data.messages) {
          apply(current, e.data.messages);
          setTitles((t) => {
            const next = { ...t };
            if (e.type === 'surface.removed') delete next[e.data.surfaceId];
            else next[e.data.surfaceId] = e.data.title;
            return next;
          });
          if (e.type === 'surface.removed' || e.data.styles) {
            setStyles((st) => {
              const next = { ...st };
              if (e.type === 'surface.removed') delete next[e.data.surfaceId];
              else next[e.data.surfaceId] = e.data.styles;
              return next;
            });
          }
        }
        if (e.type === 'speech.ready') handlers.current.onSpeech?.(e);
        if (e.type === 'voice.changed') setVoice(e.data.on);
        dispatch({ type: 'event', event: e });
      } else if (msg.type === 'provider_key.result') {
        setKeySetup(msg.ok ? { needed: false } : { needed: true, message: msg.message });
      } else if (msg.type === 'sensor.request') {
        handlers.current.onSensor?.(msg);
      }
    };
    const connect = () => {
      connRef.current = openConnection({
        onOpen: () => setConnected(true),
        onMessage,
        onClose: (why) => {
          setConnected(false);
          if (why) return setFatal(why);
          if (!closed) retry = setTimeout(connect, 1000);
        },
      });
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      connRef.current?.close();
    };
  }, [send]);

  return { activity, connected, fatal, processor, titles, styles, voice, send, handlers, keySetup, setKeySetup };
}

const cssName = (key: string) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/**
 * Apply component styles. A2UI has no styling of its own, so each rendered
 * component is found by the node its element carries, and the style goes on
 * the element it draws. Redone whenever the surface's DOM changes.
 */
function SurfaceBody({ surface, styles }: { surface: any; styles: Record<string, Style> }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const applyAll = () => {
      for (const el of root.querySelectorAll('*')) {
        const id = (el as any).node?.componentId as string | undefined;
        if (!id) continue;
        const target = (el.firstElementChild ?? el) as HTMLElement;
        const want = styles[id] ?? {};
        const json = JSON.stringify(want);
        if (target.dataset.style === json) continue;
        for (const key of Object.keys(JSON.parse(target.dataset.style ?? '{}'))) target.style.removeProperty(cssName(key));
        for (const [key, value] of Object.entries(want)) target.style.setProperty(cssName(key), value);
        if (Object.keys(want).length) target.dataset.style = json;
        else delete target.dataset.style;
      }
    };
    applyAll();
    const observer = new MutationObserver(applyAll);
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [styles]);
  return (
    <div className="surface-body" ref={ref}>
      <A2uiSurface surface={surface} />
    </div>
  );
}

function Surfaces({
  processor,
  titles,
  styles,
}: {
  processor: MessageProcessor | null;
  titles: Record<string, string>;
  styles: Record<string, SurfaceStyles>;
}) {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!processor) return;
    const a = processor.onSurfaceCreated(bump);
    const b = processor.onSurfaceDeleted(bump);
    return () => (a.unsubscribe(), b.unsubscribe());
  }, [processor]);
  const surfaces = processor ? [...processor.getSurfaces().values()] : [];
  if (surfaces.length === 0) {
    return (
      <div className="empty">
        <h1>Nothing here yet</h1>
        <p>Say or type what you want. What you ask for appears here and stays until you remove it.</p>
      </div>
    );
  }
  return (
    <div className="surfaces">
      {surfaces.map((s) => (
        <section
          className="surface"
          key={s.id}
          data-surface={s.id}
          style={styles[s.id]?.panel}
        >
          <header>{titles[s.id] ?? s.id}</header>
          <SurfaceBody surface={s} styles={styles[s.id]?.components ?? EMPTY} />
        </section>
      ))}
    </div>
  );
}

const EMPTY: Record<string, Style> = {};

const STATUS_TEXT: Record<string, string> = {
  pending: 'Waiting',
  awaiting_approval: 'Needs your approval',
  running: 'Working',
  done: 'Done',
  failed: 'Failed',
  skipped: 'Skipped',
  cancelled: 'Stopped',
};

const EFFECT_TEXT: Record<string, string> = {
  'sensor.camera': 'use your camera for one photo',
  'sensor.microphone': 'use your microphone',
  'sensor.screen': 'capture your screen',
  irreversible: 'do something that cannot be undone',
};

const describeEffect = (e: string) =>
  EFFECT_TEXT[e] ?? (e.startsWith('network:') ? `connect to ${e.slice(8)}` : e);

/** The single most relevant line of activity, for screens too small to show the whole rail. */
function summarise(activity: Activity): { text: string; tone: 'idle' | 'busy' | 'ask' } {
  const all = Object.values(activity.plans).filter((p) => p.status === 'running');
  const plans = all.filter((p) => !p.background);
  for (const p of all) {
    const waiting = p.order.map((id) => p.nodes[id]!).find((n) => n.status === 'awaiting_approval');
    if (waiting) return { text: `Needs your approval: ${waiting.label ?? waiting.cap}`, tone: 'ask' };
  }
  if (activity.thinking) return { text: activity.thinking, tone: 'busy' };
  for (const p of plans) {
    const running = p.order.map((id) => p.nodes[id]!).find((n) => n.status === 'running');
    if (running) return { text: running.progress ?? running.label ?? running.cap, tone: 'busy' };
  }
  const last = activity.items.findLast((i) => i.kind === 'reply' || i.kind === 'error');
  return { text: last && last.kind !== 'plan' ? last.text : 'Nothing running', tone: 'idle' };
}

function Rail({ activity, send, open, onClose }: { activity: Activity; send: Send; open: boolean; onClose(): void }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Block body on purpose: scrollIntoView returns a promise in current browsers,
    // and an effect must not return one.
    end.current?.scrollIntoView({ block: 'end' });
  }, [activity.items.length, activity.thinking]);
  return (
    <aside className={`rail ${open ? 'open' : ''}`} aria-label="Activity">
      <div className="rail-head">
        <span>Activity</span>
        <button className="link" onClick={onClose}>Close</button>
      </div>
      <div className="rail-scroll">
        {activity.items.length === 0 && <p className="hint">What you say and what the environment does shows up here.</p>}
        {activity.items.map((item) => {
          if (item.kind !== 'plan') return <p className={item.kind} key={item.key}>{item.text}</p>;
          const plan = activity.plans[item.planId];
          if (!plan) return null;
          return (
            <div className={`plan plan-${plan.status}`} key={item.key} data-plan-status={plan.status}>
              <div className="plan-head">
                <span>{plan.status === 'running' ? 'Working on it' : plan.status === 'done' ? 'Finished' : plan.status === 'cancelled' ? 'Stopped' : 'Did not finish'}</span>
                {plan.status === 'running' && (
                  <button className="link" onClick={() => send({ type: 'stop', planId: plan.id })}>Stop</button>
                )}
              </div>
              <ol>
                {plan.order.map((id) => {
                  const n = plan.nodes[id]!;
                  return (
                    <li key={id} className={`step step-${n.status}`}>
                      <span className="dot" aria-hidden />
                      <div>
                        <div className="step-label">{n.label ?? n.cap}</div>
                        <div className="step-meta">
                          {n.error ?? (n.status === 'running' && n.progress ? n.progress : STATUS_TEXT[n.status])}
                          {n.ms != null && n.status === 'done' ? ` · ${n.ms < 1000 ? `${Math.round(n.ms)} ms` : `${(n.ms / 1000).toFixed(1)} s`}` : ''}
                        </div>
                        {n.status === 'awaiting_approval' && (
                          <div className="approval">
                            <p>Allow this step to {(n.effects ?? []).map(describeEffect).join(' and ')}?</p>
                            <button className="primary" onClick={() => send({ type: 'approval', planId: plan.id, nodeId: id, allow: true })}>Allow once</button>
                            <button onClick={() => send({ type: 'approval', planId: plan.id, nodeId: id, allow: true, remember: true })}>Always allow</button>
                            <button onClick={() => send({ type: 'approval', planId: plan.id, nodeId: id, allow: false })}>Don’t allow</button>
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            </div>
          );
        })}
        {activity.thinking && (
          <p className="thinking" data-thinking>
            <span className="pulse" aria-hidden /> {activity.thinking}
          </p>
        )}
        <div ref={end} />
      </div>
    </aside>
  );
}

export function App() {
  const { activity, connected, fatal, processor, titles, styles, voice, send, handlers, keySetup, setKeySetup } = useRuntime();
  const [providerKey, setProviderKey] = useState('');
  const [text, setText] = useState('');
  const [sheet, setSheet] = useState(false);
  const speech = useSpeechQueue();
  const camera = useCamera();
  const mic = useMicrophone({
    onStart: speech.stop, // talking over the environment interrupts it
    onAudio: (data, mime) => send({ type: 'audio', data, mime }),
  });

  handlers.current.onSpeech = (e) => speech.play(e.data.audio.url ?? `/blob/${e.data.audio.blob}`);
  handlers.current.onSensor = async (m) => {
    try {
      if (m.sensor !== 'camera') throw new Error(`the ${m.sensor} is not available in this interface`);
      const frame = await captureFrame(camera);
      send({ type: 'sensor.frame', requestId: m.requestId, ...frame });
    } catch (err) {
      send({ type: 'sensor.frame', requestId: m.requestId, error: (err as Error).message });
    }
  };

  const busy = useMemo(() => Object.values(activity.plans).some((p) => p.status === 'running' && !p.background), [activity.plans]);
  const now = useMemo(() => summarise(activity), [activity]);
  // An approval is the one thing that cannot wait behind a closed panel.
  useEffect(() => {
    if (now.tone === 'ask') setSheet(true);
  }, [now.tone]);
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    speech.unlock();
    if (!text.trim()) return;
    send({ type: 'utterance', text });
    setText('');
  };

  if (fatal) {
    return (
      <div className="setup">
        <h1>Trance could not start</h1>
        <p className="bad">{fatal}</p>
      </div>
    );
  }

  if (keySetup.needed) {
    return (
      <form
        className="setup"
        onSubmit={(e) => {
          e.preventDefault();
          setKeySetup({ needed: true, checking: true });
          send({ type: 'provider_key', provider: 'openai', key: providerKey });
          setProviderKey('');
        }}
      >
        <h1>One-time setup</h1>
        <p>
          Trance uses OpenAI-compatible models for understanding speech, planning and vision. Enter an API key to
          connect it.{' '}
          {MODE === 'local'
            ? 'The key is stored only in this browser, for this site, and is sent only to the model provider.'
            : 'The key is stored only on the computer running Trance and is never shown again.'}
        </p>
        <label htmlFor="provider-key">OpenAI API key</label>
        <input
          id="provider-key"
          type="password"
          autoComplete="off"
          value={providerKey}
          onChange={(e) => setProviderKey(e.target.value)}
          placeholder="sk-..."
        />
        {keySetup.message && <p className="bad">{keySetup.message}</p>}
        <button type="submit" className="primary" disabled={!providerKey.trim() || keySetup.checking}>
          {keySetup.checking ? 'Checking…' : 'Connect'}
        </button>
      </form>
    );
  }

  return (
    <div className="shell">
      <main>
        <Surfaces processor={processor} titles={titles} styles={styles} />
        <button type="button" className={`now now-${now.tone}`} onClick={() => setSheet(true)}>
          {now.tone !== 'idle' && <span className="pulse" aria-hidden />}
          <span className="now-text">{now.text}</span>
          <span className="now-more">Activity</span>
        </button>
        <form className="composer" onSubmit={submit}>
          <button
            type="button"
            className={`icon mic ${mic.state} ${mic.hearing ? 'hearing' : ''}`}
            onClick={() => (speech.unlock(), mic.toggle())}
            aria-pressed={mic.state === 'listening'}
            title={mic.state === 'listening' ? 'Stop listening' : 'Speak'}
          >
            {mic.state === 'listening' ? 'Tap to send' : 'Speak'}
          </button>
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={
              mic.state !== 'listening'
                ? 'Or type what you want'
                : mic.auto === false
                  ? 'Listening. Tap the button when you are done.'
                  : 'Listening. Pause or tap when you are done.'
            }
            aria-label="Request"
          />
          <button type="submit" className="primary" disabled={!text.trim()}>Send</button>
          {busy && <button type="button" onClick={() => send({ type: 'stop' })}>Stop all</button>}
        </form>
        <div className="status">
          <span className={connected ? 'ok' : 'bad'}>{connected ? 'Connected' : 'Reconnecting…'}</span>
          <label>
            <input type="checkbox" checked={voice} onChange={(e) => (speech.unlock(), send({ type: 'voice', on: e.target.checked }))} /> Spoken replies
          </label>
          <label>
            <input type="checkbox" checked={camera.on} onChange={(e) => (e.target.checked ? camera.start() : camera.stop())} /> Keep camera on
          </label>
          {mic.state === 'listening' && <span className="live">● Microphone on</span>}
          {camera.active && <span className="live">● Camera on</span>}
          {mic.error && <span className="bad">{mic.error}</span>}
          {camera.error && <span className="bad">{camera.error}</span>}
        </div>
        <video ref={camera.videoRef} className={`preview ${camera.active ? 'show' : ''}`} muted playsInline />
      </main>
      <Rail activity={activity} send={send} open={sheet} onClose={() => setSheet(false)} />
    </div>
  );
}
