import type { EventLog } from './events';
import type { Manifest } from './registry';
import { type DB, now } from './store';

export type Decision = 'allow' | 'ask' | 'deny';

export interface Verdict {
  decision: Decision;
  /** Effects that need the user's approval before this run. */
  asked: string[];
  denied: string[];
}

/** Effects a built-in capability may use without asking. Sensors, files and network are not here. */
const BUILTIN_DEFAULT_ALLOW = ['store.', 'ui.', 'model:', 'registry.read'];

/**
 * All that generated code may do without asking: use its own private storage,
 * change what is on screen, and read the list of capabilities. Each still has
 * to be declared by the capability; the network always asks.
 */
const GENERATED_DEFAULT_ALLOW = ['store.own', 'ui.write', 'registry.read'];

const RANK: Record<Decision, number> = { allow: 0, ask: 1, deny: 2 };

/**
 * The only place that decides whether an operation may run. Models and
 * capabilities declare what they want; nothing they say can widen a grant.
 */
export class Policy {
  constructor(
    private db: DB,
    private log: EventLog,
  ) {}

  /**
   * Record the user's decision for an effect.
   * `subject` is a capability name, or `*` for every built-in capability.
   * `effect` may end in `*` to cover a prefix, e.g. `network:*`.
   */
  grant(subject: string, effect: string, decision: Decision): void {
    this.db
      .prepare(
        `INSERT INTO grants (subject, effect, decision, granted_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(subject, effect) DO UPDATE SET decision = excluded.decision, granted_at = excluded.granted_at`,
      )
      .run(subject, effect, decision, now());
    this.log.append({ type: 'policy.granted', actor: 'user', data: { subject, effect, decision } });
  }

  revoke(subject: string, effect: string): void {
    this.db.prepare(`DELETE FROM grants WHERE subject = ? AND effect = ?`).run(subject, effect);
    this.log.append({ type: 'policy.revoked', actor: 'user', data: { subject, effect } });
  }

  decide(manifest: Manifest): Verdict {
    const verdict: Verdict = { decision: 'allow', asked: [], denied: [] };
    for (const effect of manifest.effects) {
      const d = this.decideEffect(manifest, effect);
      if (d === 'ask') verdict.asked.push(effect);
      if (d === 'deny') verdict.denied.push(effect);
      if (RANK[d] > RANK[verdict.decision]) verdict.decision = d;
    }
    if (manifest.irreversible && verdict.decision === 'allow') {
      verdict.decision = 'ask';
      verdict.asked.push('irreversible');
    }
    return verdict;
  }

  private decideEffect(manifest: Manifest, effect: string): Decision {
    // A grant made to this capability by name always applies.
    const own = this.lookup(manifest.name, effect);
    if (own) return own;
    // Blanket grants cover built-ins only: approving the camera for the
    // runtime's own capture must not hand the camera to generated code.
    if (manifest.tier === 'builtin') {
      const blanket = this.lookup('*', effect);
      if (blanket) return blanket;
      if (BUILTIN_DEFAULT_ALLOW.some((p) => effect.startsWith(p))) return 'allow';
    }
    if (manifest.tier === 'generated' && GENERATED_DEFAULT_ALLOW.includes(effect)) return 'allow';
    return 'ask';
  }

  /** Exact match first, then the longest matching `prefix*` grant. */
  private lookup(subject: string, effect: string): Decision | undefined {
    const rows = this.db.prepare(`SELECT effect, decision FROM grants WHERE subject = ?`).all(subject) as Array<{
      effect: string;
      decision: Decision;
    }>;
    let best: { len: number; decision: Decision } | undefined;
    for (const r of rows) {
      if (r.effect === effect) return r.decision;
      if (r.effect.endsWith('*') && effect.startsWith(r.effect.slice(0, -1))) {
        if (!best || r.effect.length > best.len) best = { len: r.effect.length, decision: r.decision };
      }
    }
    return best?.decision;
  }
}
