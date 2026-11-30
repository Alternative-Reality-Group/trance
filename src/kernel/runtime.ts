import { dirname, join } from 'node:path';
import { EventLog } from './events';
import { ModelRouter, type Provider, type RouterConfig } from './models';
import { Policy } from './policy';
import { Registry } from './registry';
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
  /** SQLite file. Everything the environment remembers lives here or beside it. */
  dbPath: string;
  providers?: Provider[];
  models?: RouterConfig;
  /** Concurrency limit per resource pool named in capability manifests. */
  limits?: Record<string, number>;
}

export interface Runtime extends Services {
  registry: Registry<Services>;
  policy: Policy;
  scheduler: Scheduler<Services>;
  triggers: Triggers;
  /** Start acting on stored triggers. Servers call this; tests call it when they need it. */
  startTriggers(): void;
  close(): void;
}

export function createRuntime(opts: RuntimeOptions): Runtime {
  const db = openStore(opts.dbPath);
  const log = new EventLog(db);
  const registry = new Registry<Services>(db, log);
  const policy = new Policy(db, log);
  const models = new ModelRouter(log, opts.providers ?? [], opts.models ?? { routes: {} });
  const services: Services = {
    db,
    log,
    models,
    surfaces: new Surfaces(db, log, (name) => registry.get(name) !== undefined),
    blobs: new Blobs(db, join(dirname(opts.dbPath), 'blobs')),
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
  log.append({ type: 'runtime.started' });
  return {
    ...services,
    registry,
    policy,
    scheduler,
    triggers,
    startTriggers,
    close: () => (triggers.stop(), db.close()),
  };
}
