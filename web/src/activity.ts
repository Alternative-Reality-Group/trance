/** The activity rail is a pure function of the runtime's event stream. */

export interface Ev {
  id: number;
  ts: number;
  type: string;
  actor: string;
  planId: string | null;
  nodeId: string | null;
  data: any;
}

export interface StepView {
  cap: string;
  label?: string;
  status: string;
  progress?: string;
  error?: string;
  ms?: number;
  effects?: string[];
}

export interface PlanView {
  id: string;
  /** The environment's own automatic upkeep: shown only when it needs the user. */
  background?: boolean;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  order: string[];
  nodes: Record<string, StepView>;
}

export type Item =
  | { kind: 'said' | 'reply' | 'error'; key: number; text: string }
  | { kind: 'plan'; key: number; planId: string };

export interface Activity {
  items: Item[];
  plans: Record<string, PlanView>;
  /** What is happening before a plan exists, in words. Null when idle. */
  thinking: string | null;
  planning: number;
}

export const initialActivity: Activity = { items: [], plans: {}, thinking: null, planning: 0 };

type Msg =
  | { type: 'event'; event: Ev }
  | { type: 'reset'; events: Ev[]; approvals: Array<{ planId: string; nodeId: string; effects: string[] }> };

const NODE_STATUS: Record<string, string> = {
  'node.added': 'pending',
  'node.requeued': 'pending',
  'approval.requested': 'awaiting_approval',
  'node.started': 'running',
  'node.done': 'done',
  'node.failed': 'failed',
  'node.skipped': 'skipped',
  'node.cancelled': 'cancelled',
};

function apply(state: Activity, e: Ev): Activity {
  const s = { ...state };
  switch (e.type) {
    case 'utterance':
      // Automatic follow-ups are the runtime talking to its planner, not the user.
      if (!String(e.data.text).startsWith('(automatic follow-up)')) {
        s.items = [...s.items, { kind: 'said', key: e.id, text: e.data.text }];
      }
      return s;
    case 'reply':
      s.items = [...s.items, { kind: 'reply', key: e.id, text: e.data.text }];
      return s;
    case 'error':
      s.items = [...s.items, { kind: 'error', key: e.id, text: e.data.message }];
      s.thinking = null;
      return s;
    case 'listening.transcribing':
      s.thinking = 'Working out what you said';
      return s;
    case 'listening.nothing_heard':
      s.items = [...s.items, { kind: 'error', key: e.id, text: 'I did not catch any words in that. Try again a little closer to the microphone.' }];
      s.thinking = null;
      return s;
    case 'planner.started':
      s.planning = state.planning + 1;
      s.thinking = 'Deciding how to do that';
      return s;
    case 'planner.rejected':
      s.thinking = 'First plan did not check out; trying another';
      return s;
    case 'model.call':
      if (state.planning > 0 && e.data.role === 'planner' && e.data.ok) {
        s.planning = state.planning - 1;
        if (s.planning === 0) s.thinking = null;
      }
      if (!e.data.ok && state.planning > 0) s.thinking = 'That model did not answer; trying another';
      return s;
  }
  if (!e.planId) return s;

  if (e.type === 'plan.opened' || e.type === 'plan.recovered') {
    if (!s.plans[e.planId]) {
      const background = !!e.data?.background;
      s.plans = { ...s.plans, [e.planId]: { id: e.planId, status: 'running', order: [], nodes: {}, background } };
      if (!background) s.items = [...s.items, { kind: 'plan', key: e.id, planId: e.planId }];
    }
    if (!e.data?.background) s.thinking = null;
    return s;
  }
  const plan = s.plans[e.planId];
  if (!plan) return s;
  const next: PlanView = { ...plan, nodes: { ...plan.nodes } };
  if (e.type === 'plan.done' || e.type === 'plan.failed' || e.type === 'plan.cancelled') {
    next.status = e.type.slice(5) as PlanView['status'];
  } else if (e.nodeId) {
    const prev = next.nodes[e.nodeId] ?? { cap: e.data.cap ?? '', status: 'pending' };
    const node: StepView = { ...prev };
    if (e.type === 'node.added') {
      node.cap = e.data.cap;
      node.label = e.data.label;
      if (!next.order.includes(e.nodeId)) next.order = [...next.order, e.nodeId];
    }
    if (NODE_STATUS[e.type]) node.status = NODE_STATUS[e.type]!;
    if (e.type === 'approval.requested') node.effects = e.data.effects;
    if (e.type === 'node.progress') node.progress = e.data.message;
    if (e.type === 'node.done') node.ms = e.data.ms;
    if (e.type === 'node.failed') node.error = e.data.error;
    next.nodes[e.nodeId] = node;
  }
  s.plans = { ...s.plans, [e.planId]: next };
  // Automatic runs stay out of sight until one needs approval or fails.
  if (next.background && (e.type === 'approval.requested' || e.type === 'node.failed')) {
    if (!s.items.some((i) => i.kind === 'plan' && i.planId === e.planId)) {
      s.items = [...s.items, { kind: 'plan', key: e.id, planId: e.planId }];
    }
  }
  // Finished automatic runs are not worth keeping in memory.
  if (next.background && next.status !== 'running' && !s.items.some((i) => i.kind === 'plan' && i.planId === e.planId)) {
    const { [e.planId]: _gone, ...rest } = s.plans;
    s.plans = rest;
  }
  return s;
}

export function reduce(state: Activity, msg: Msg): Activity {
  if (msg.type === 'event') return apply(state, msg.event);
  let s = initialActivity;
  for (const e of msg.events) s = apply(s, e);
  // Whatever was mid-flight when the page loaded is not this page's to wait on.
  return { ...s, thinking: null, planning: 0 };
}
