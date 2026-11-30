// The prelude must run before anything else touches TextEncoder, URL, timers or crypto.
import './prelude';
import models from '../../../config/models.json';
import type { RouterConfig } from '../../core/kernel/models';
import { type NativeConfig, startNative } from './bridge';

/**
 * Entry point of native/bundle/trance-native.js. A native app evaluates the
 * bundle in its engine after installing `__trance_native`, then calls
 * `Trance.start(configJson)`.
 */
(globalThis as any).Trance = {
  version: 1,
  start(configJson = '{}') {
    const config = JSON.parse(configJson) as Partial<NativeConfig>;
    startNative({
      platform: config.platform ?? 'native',
      models: config.models ?? (models as RouterConfig),
      openaiBaseUrl: config.openaiBaseUrl,
    });
  },
};
