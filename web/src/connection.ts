/**
 * How the interface reaches its runtime. The messages are the same either way
 * (see docs/protocol.md); only the pipe differs.
 *
 *   remote  — a runtime on a server or another computer, over a WebSocket
 *   local   — a runtime inside this browser tab, in a Web Worker, with no server
 *
 * Chosen when the interface is built: `npm run build` for remote,
 * `npm run build:local` for local.
 */
export type RuntimeMode = 'remote' | 'local';
export const MODE: RuntimeMode = import.meta.env.VITE_TRANCE_RUNTIME === 'local' ? 'local' : 'remote';

export interface Connection {
  send(msg: unknown): void;
  close(): void;
}

export interface ConnectionEvents {
  onOpen(): void;
  onMessage(msg: any): void;
  /** `fatal` is set when trying again would not help. */
  onClose(fatal?: string): void;
}

function remote(events: ConnectionEvents): Connection {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => events.onOpen();
  ws.onclose = () => events.onClose();
  ws.onmessage = (raw) => events.onMessage(JSON.parse(raw.data));
  return { send: (msg) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg)), close: () => ws.close() };
}

function local(events: ConnectionEvents): Connection {
  const worker = new Worker(new URL('../../src/platforms/web/worker.ts', import.meta.url), { type: 'module', name: 'trance' });
  let open = false;
  worker.onmessage = (e) => {
    if (e.data?.type === 'fatal') return events.onClose(e.data.message);
    if (!open) (open = true), events.onOpen();
    events.onMessage(e.data);
  };
  worker.onerror = (e) => events.onClose(e.message || 'the runtime could not start');
  return { send: (msg) => worker.postMessage(msg), close: () => worker.terminate() };
}

export function connect(events: ConnectionEvents): Connection {
  return MODE === 'local' ? local(events) : remote(events);
}
