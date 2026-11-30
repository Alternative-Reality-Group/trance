import type { AudioInput, SpeakInput } from './kernel/models';
import type { Runtime } from './kernel/runtime';
import type { PlanRun } from './kernel/scheduler';
import { plan as makePlan } from './planner';

const STOP = /^\s*(stop|cancel|never ?mind|hold on|wait)\b[\s.!]*$/i;

/** A step still running after this long gets its label spoken. */
const NARRATE_AFTER_MS = 2500;

/** How many times the runtime may go back to the planner by itself for one request. */
const MAX_FOLLOW_UPS = 4;

/**
 * The conversation loop: takes what the user says or presses, turns it into
 * plans, and keeps the user informed while they run. It holds no state of its
 * own; everything it knows comes from the runtime's store.
 */
export class Session {
  /** When on, replies and long-running steps are spoken as well as shown. */
  voice = false;
  private live = new Map<string, PlanRun>();
  private planning = new Set<AbortController>();

  constructor(private rt: Runtime) {
    rt.log.subscribe((e) => {
      if (e.type === 'reply' && this.voice) void this.speak(e.data.text);
      if (e.type === 'node.started' && this.voice && e.data.label && e.data.cap !== 'speech.say') {
        const { planId, nodeId } = e;
        setTimeout(() => {
          if (this.live.get(planId!)?.status(nodeId!) === 'running') void this.speak(e.data.label);
        }, NARRATE_AFTER_MS);
      }
    });
  }

  /** Speech arrives as audio; everything after transcription is the same as typing. */
  async audio(data: Uint8Array, mime: string): Promise<void> {
    const heard = this.rt.log.append({ type: 'listening.transcribing', data: { bytes: data.length } });
    try {
      const input: AudioInput = { audio: data, mime };
      const res = await this.rt.models.call('transcribe', { input });
      const text = String(res.output).trim();
      if (!text) {
        this.rt.log.append({ type: 'listening.nothing_heard', causedBy: heard.id });
        return;
      }
      await this.utterance(text, 'voice');
    } catch (e) {
      this.rt.log.append({ type: 'error', causedBy: heard.id, data: { message: (e as Error).message } });
    }
  }

  /**
   * `chain` is set on the runtime's own follow-ups: how many have been made
   * for this request, and what the user originally asked.
   */
  async utterance(
    text: string,
    source: 'text' | 'voice' = 'text',
    chain: { depth: number; origin: string } = { depth: 0, origin: text },
  ): Promise<void> {
    const said = this.rt.log.append({ type: 'utterance', actor: 'user', data: { text, source } });

    // Stopping must not wait for a model.
    if (STOP.test(text)) {
      this.stopAll('the user said stop');
      return;
    }

    const controller = new AbortController();
    this.planning.add(controller);
    this.rt.log.append({ type: 'planner.started', causedBy: said.id, data: { text } });
    try {
      const out = await makePlan(this.rt, text, (o) => this.rt.scheduler.validate(o.nodes), controller.signal);
      this.rt.log.append({
        type: 'planner.done',
        actor: 'model',
        causedBy: said.id,
        data: { reply: out.reply, cancel: out.cancel, nodes: out.nodes },
      });
      for (const id of out.cancel) this.live.get(id)?.cancel('superseded by a new request');
      if (out.reply) this.rt.log.append({ type: 'reply', actor: 'model', causedBy: said.id, data: { text: out.reply } });
      if (out.nodes.length) this.track(this.rt.scheduler.run({ intent: text, nodes: out.nodes }), text, true, chain);
    } catch (e) {
      if (controller.signal.aborted) return;
      this.rt.log.append({ type: 'error', causedBy: said.id, data: { message: (e as Error).message } });
      this.rt.log.append({
        type: 'reply',
        actor: 'runtime',
        causedBy: said.id,
        data: { text: 'I could not work out a valid way to do that.' },
      });
    } finally {
      this.planning.delete(controller);
    }
  }

  /**
   * A control on a surface was used. Its action names a capability, which runs
   * as a one-step plan: same policy gate, same log, no model involved.
   */
  action(name: string, context: Record<string, unknown>): void {
    try {
      // Pressing a control is not a request worth narrating: it shows up only if it fails or needs approval.
      const intent = `Interface action: ${name}`;
      const run = this.rt.scheduler.run({ intent, nodes: [{ id: 'action', cap: name, in: context }] }, 'concurrent', {
        background: true,
      });
      this.track(run, intent, false);
    } catch (e) {
      this.rt.log.append({ type: 'error', data: { message: (e as Error).message } });
    }
  }

  stopAll(reason: string): void {
    for (const c of this.planning) c.abort();
    for (const run of this.live.values()) run.cancel(reason);
  }

  stop(planId: string): void {
    this.live.get(planId)?.cancel('stopped by the user');
  }

  /** Continue plans that were interrupted by a restart. */
  resume(): void {
    for (const run of this.rt.scheduler.recover()) this.track(run, run.intent, false);
  }

  private track(
    run: PlanRun,
    intent: string,
    repair: boolean,
    chain: { depth: number; origin: string } = { depth: 0, origin: intent },
  ): void {
    this.live.set(run.id, run);
    void run.done.then((result) => {
      this.live.delete(run.id);
      const next = { depth: chain.depth + 1, origin: chain.origin };
      // A new capability was just built: go back and do what was actually asked.
      const built = Object.values(result.outputs).filter((o: any) => o?.created === true) as Array<{ name: string }>;
      if (result.status === 'done' && built.length && repair && chain.depth < MAX_FOLLOW_UPS) {
        void this.utterance(
          `(automatic follow-up) The capability ${built.map((b) => `"${b.name}"`).join(' and ')} now exists. Carry out the original request with it: ${JSON.stringify(chain.origin)}`,
          'text',
          next,
        );
        return;
      }
      if (result.status !== 'failed') return;
      const problems = Object.entries(result.errors)
        .map(([id, error]) => `step "${id}" failed: ${error}`)
        .join('; ');
      if (repair && chain.depth < MAX_FOLLOW_UPS && !/declined by the user|not permitted/.test(problems)) {
        // One automatic attempt to route around the failure.
        void this.utterance(
          `(automatic follow-up) The plan for ${JSON.stringify(chain.origin)} did not finish: ${problems}. Finished steps kept their results. Fix what is left, or explain briefly if it cannot be done. Do not repeat steps that succeeded.`,
          'text',
          next,
        );
      } else {
        this.rt.log.append({ type: 'reply', actor: 'runtime', data: { text: `That did not work: ${problems}` } });
      }
    });
  }

  private async speak(text: string): Promise<void> {
    try {
      const input: SpeakInput = { text };
      const res = await this.rt.models.call('speak', { input });
      const { audio, mime } = res.output as { audio: Uint8Array; mime: string };
      this.rt.log.append({ type: 'speech.ready', data: { text, audio: this.rt.blobs.put(audio, mime) } });
    } catch (e) {
      this.rt.log.append({ type: 'error', data: { message: `speech failed: ${(e as Error).message}` } });
    }
  }
}
