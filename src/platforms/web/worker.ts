/// <reference lib="webworker" />
import models from '../../../config/models.json';
import { toBase64 } from '../../core/bytes';
import { type Transport, createTrance } from '../../core/host';
import type { RouterConfig } from '../../core/kernel/models';
import { webPlatform } from './index';

/**
 * Entry point of a runtime that lives in a Web Worker. The page that started
 * the worker is its one interface; they exchange the same protocol messages a
 * WebSocket would carry, as structured-cloned objects.
 */
declare const self: DedicatedWorkerGlobalScope;

// Messages that arrive while storage and the engine are still starting are kept until the runtime is ready.
const early: unknown[] = [];
let deliver: ((msg: unknown) => void) | undefined;
self.onmessage = (e) => (deliver ? deliver(e.data) : early.push(e.data));

const transport: Transport = {
  send: (msg) => self.postMessage(msg),
  onMessage(fn) {
    deliver = fn;
    for (const msg of early.splice(0)) fn(msg);
  },
  // A dedicated worker ends with its page.
  onClose() {},
};

webPlatform()
  .then((platform) => {
    const trance = createTrance({
      platform,
      models: models as RouterConfig,
      openai: { baseUrl: import.meta.env?.VITE_OPENAI_BASE_URL },
    });
    trance.start();
    trance.connect(transport, {
      // There is no web server to serve /blob/ paths, so blobs travel inline.
      blobUrl: (hash, mime) => `data:${mime};base64,${toBase64(trance.rt.blobs.get(hash)!.data)}`,
    });
  })
  .catch((e) => self.postMessage({ type: 'fatal', message: (e as Error).message }));
