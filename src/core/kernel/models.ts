import type { EventLog } from './events';
import { now } from './store';
import { Semaphore } from './util';

/**
 * A job a model is needed for. Capabilities ask for a role, never for a
 * provider or model name, so which model does what is configuration.
 *
 *   fast       — instant acknowledgements, routing, narration
 *   planner    — turning a request into a plan
 *   author     — writing a new capability or a prompt for another model
 *   vision     — answering a question about an image
 *   image      — generating or editing an image
 *   transcribe — speech to text
 *   speak      — text to speech
 */
export type Role = 'fast' | 'planner' | 'author' | 'vision' | 'image' | 'transcribe' | 'speak' | (string & {});

export interface ModelRequest {
  /** Provider-neutral payload; each role defines its own shape. */
  input: unknown;
  signal?: AbortSignal;
}

export interface ModelResult {
  output: unknown;
  usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number };
}

export interface Provider {
  name: string;
  call(model: string, role: Role, req: ModelRequest, options?: Record<string, unknown>): Promise<ModelResult>;
}

export interface Route {
  provider: string;
  model: string;
  /** Provider-specific settings for this role, e.g. reasoning effort or voice. */
  options?: Record<string, unknown>;
}

/** Payload for the text roles: fast, planner, author, vision. Output is a string. */
export interface TextInput {
  system?: string;
  prompt: string;
  images?: Array<{ data: Uint8Array; mime: string }>;
  /** Ask for a single JSON object as the reply. */
  json?: boolean;
}

/** Payload for `transcribe`. Output is the transcript string. */
export interface AudioInput {
  audio: Uint8Array;
  mime: string;
}

/** Payload for `speak`. Output is `{ audio: Uint8Array, mime: string }`. */
export interface SpeakInput {
  text: string;
}

export interface RouterConfig {
  /** For each role, the models to try, in order. Later entries are fallbacks. */
  routes: Record<string, Route[]>;
  /** Maximum simultaneous calls per provider, to stay inside rate limits. */
  limits?: Record<string, number>;
}

export class ModelRouter {
  private providers = new Map<string, Provider>();
  private pools = new Map<string, Semaphore>();

  constructor(
    private log: EventLog,
    providers: Provider[],
    private config: RouterConfig,
  ) {
    for (const p of providers) this.providers.set(p.name, p);
    for (const [name, limit] of Object.entries(config.limits ?? {})) this.pools.set(name, new Semaphore(limit));
  }

  /** Replace the role mapping while running. */
  setRoutes(routes: Record<string, Route[]>): void {
    this.config = { ...this.config, routes };
    this.log.append({ type: 'model.routes_changed', actor: 'user', data: { routes } });
  }

  async call(role: Role, req: ModelRequest, cause: { planId?: string; nodeId?: string } = {}): Promise<ModelResult> {
    const routes = this.config.routes[role];
    if (!routes?.length) throw new Error(`no model is configured for the "${role}" role`);
    let lastError: unknown;
    for (const [attempt, route] of routes.entries()) {
      const provider = this.providers.get(route.provider);
      if (!provider) {
        lastError = new Error(`provider "${route.provider}" is not available`);
        continue;
      }
      const queuedAt = now();
      const release = await (this.pools.get(route.provider)?.acquire(req.signal) ?? Promise.resolve(() => {}));
      const startedAt = now();
      const base = { role, provider: route.provider, model: route.model, attempt, queuedMs: startedAt - queuedAt };
      try {
        const result = await provider.call(route.model, role, req, route.options);
        this.log.append({
          type: 'model.call',
          ...cause,
          data: { ...base, ok: true, ms: now() - startedAt, usage: result.usage },
        });
        return result;
      } catch (e) {
        lastError = e;
        this.log.append({
          type: 'model.call',
          ...cause,
          data: { ...base, ok: false, ms: now() - startedAt, error: (e as Error).message },
        });
        if (req.signal?.aborted) throw e;
      } finally {
        release();
      }
    }
    throw lastError;
  }
}

/** A scripted provider for tests: deterministic, offline, with optional latency. */
export function mockProvider(
  name: string,
  respond: (model: string, role: Role, req: ModelRequest) => unknown | Promise<unknown>,
): Provider {
  return {
    name,
    async call(model, role, req) {
      return { output: await respond(model, role, req) };
    },
  };
}
