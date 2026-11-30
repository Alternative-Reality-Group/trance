import { type Platform, type SecretStore, databaseSecrets } from '../platform';
import { EventLog } from './events';
import { ModelRouter, type Provider, type RouterConfig } from './models';
import { Policy } from './policy';
import type { Egress } from './net';
import { Registry } from './registry';
import { type SandboxRunner, quickjsRunner } from './sandbox';
import { Scheduler } from './scheduler';
import { type DB, openStore } from './store';
import { Surfaces } from './surfaces';
import { Triggers } from './triggers';
import { Blobs, Facts, Sensors } from './world';

/** What built-in capabilities can reach. Generated capabilities never see this. */
export interface Services {
  db: DB;
  log: EventLog;
  models: ModelRouter;
  surfaces: Surfaces;
  blobs: Blobs;
  facts: Facts;
  sensors: Sensors;
}

export interface RuntimeOptions {
  /** What the runtime needs from the device it runs on. */
  platform: Platform;
  providers?: Provider[];
  models?: RouterConfig;
  /** Concurrency limit per resource pool named in capability manifests. */
  limits?: Record<string, number>;
}

export interface Runtime extends Services {
  platform: Platform;
  secrets: SecretStore;
  /** How generated code's network requests leave this device. Undefined means the standard fetch. */
  egress?: Egress;
  /** The engine that runs generated code on this platform. */
  sandbox: SandboxRunner;
  registry: Registry<Services>;
  policy: Policy;
  scheduler: Scheduler<Services>;
  triggers: Triggers;
  /** Start acting on stored triggers. Servers call this; tests call it when they need it. */
  startTriggers(): void;
  close(): void;
}

export function createRuntime(opts: RuntimeOptions): Runtime {
  const { platform } = opts;
  const db = openStore(platform.sql);
  const log = new EventLog(db);
  const registry = new Registry<Services>(db, log);
  const policy = new Policy(db, log);
  const models = new ModelRouter(log, opts.providers ?? [], opts.models ?? { routes: {} });
  const services: Services = {
    db,
    log,
    models,
    surfaces: new Surfaces(db, log, (name) => registry.get(name) !== undefined),
    blobs: new Blobs(db),
    facts: new Facts(db, log),
    sensors: new Sensors(),
  };
  const scheduler = new Scheduler<Services>(db, log, registry, policy, { services, limits: opts.limits });
  const triggers = new Triggers(db, log);
  // A deleted capability takes its triggers with it.
  log.subscribe((e) => {
    if (e.type === 'capability.removed') triggers.removeFor(e.data.name);
  });
  const startTriggers = () =>
    triggers.start(async (spec) => {
      if (!registry.get(spec.cap)) throw new Error(`capability "${spec.cap}" no longer exists`);
      const run = scheduler.run(
        { intent: `Automatic: ${spec.label ?? spec.cap}`, nodes: [{ id: 'run', cap: spec.cap, in: spec.input, label: spec.label }] },
        'concurrent',
        { background: true },
      );
      const result = await run.done;
      if (result.status === 'failed') throw new Error(Object.values(result.errors).join('; '));
    });
  log.append({ type: 'runtime.started', data: { platform: platform.name } });
  return {
    ...services,
    platform,
    secrets: (platform.secrets ?? databaseSecrets)(db),
    egress: platform.egress,
    sandbox: platform.sandbox ?? quickjsRunner,
    registry,
    policy,
    scheduler,
    triggers,
    startTriggers,
    close: () => (triggers.stop(), db.close()),
  };
}
