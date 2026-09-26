import type { ArchitectureArtifact } from './architect';
import type { BuildTask } from './task-graph';

export const GRAPH_STATES = ['BLOCKED', 'READY', 'RUNNING', 'VERIFYING', 'PASSED', 'FAILED', 'CANCELLED'] as const;
export type GraphState = typeof GRAPH_STATES[number];
export type ActivityEvent = { role: string; title: string; status: GraphState; tool: string | null; files: string[]; tests: string[]; error: string | null; verified: boolean };
export type BuildControl = 'pause_build' | 'resume_build' | 'cancel_task' | 'retry_task' | 'request_change' | 'stop_preview' | 'start_preview';

const hidden = /reasoning|chain[-_ ]?of[-_ ]?thought|hidden_transcript/i;

export function presentActivity(events: Array<Record<string, unknown>>): ActivityEvent[] {
  return events.map(event => {
    if (Object.keys(event).some(key => hidden.test(key))) throw new Error('Workspace activity cannot include model reasoning');
    const status = GRAPH_STATES.includes(event.status as GraphState) ? event.status as GraphState : 'BLOCKED';
    return {
      role: text(event.role), title: text(event.title), status, tool: event.tool ? text(event.tool) : null,
      files: list(event.files), tests: list(event.tests), error: event.error ? text(event.error) : null, verified: event.verified === true,
    };
  });
}

export function graphStates(tasks: BuildTask[], observed: Record<string, GraphState> = {}): Array<{ id: string; title: string; status: GraphState }> {
  const passed = new Set(Object.entries(observed).filter(([, status]) => status === 'PASSED').map(([id]) => id));
  return tasks.map(task => {
    const explicit = observed[task.id];
    if (explicit) return { id: task.id, title: task.title, status: explicit };
    const ready = task.dependencies.every(id => passed.has(id));
    return { id: task.id, title: task.title, status: ready ? 'READY' : 'BLOCKED' };
  });
}

export function architectureDiagram(architecture: ArchitectureArtifact): { line: string; reasons: Array<{ component: string; technology: string | null; reason: string }> } {
  const selected = Object.entries(architecture.components).filter(([, decision]) => decision.selected);
  const names = selected.map(([name, decision]) => decision.technology ?? name);
  const line = names.length ? names.join(' -> ') : 'No selected components';
  return { line, reasons: selected.map(([component, decision]) => ({ component, technology: decision.technology, reason: decision.reason })) };
}

export function greenfieldStages(buildState: string): Array<{ id: string; reached: boolean }> {
  const order = ['requirements', 'architecture', 'design', 'build', 'preview', 'verify'];
  const index = ['DRAFT', 'ANALYZING', 'PLANNING', 'BUILDING', 'PREVIEW_STARTING', 'PREVIEW_READY', 'VERIFYING', 'READY_TO_DEPLOY'].indexOf(buildState);
  const reached = index < 0 ? 0 : index <= 1 ? 1 : index === 2 ? 2 : index === 3 ? 4 : index <= 5 ? 5 : 6;
  return order.map((id, position) => ({ id, reached: position < reached }));
}

export function applyBuildControl(status: GraphState, control: BuildControl): GraphState {
  if (control === 'pause_build' && status === 'RUNNING') return 'BLOCKED';
  if (control === 'resume_build' && status === 'BLOCKED') return 'READY';
  if (control === 'cancel_task' && status !== 'PASSED') return 'CANCELLED';
  if (control === 'retry_task' && status === 'FAILED') return 'READY';
  if (control === 'request_change' && (status === 'PASSED' || status === 'FAILED')) return 'READY';
  if (control === 'stop_preview' || control === 'start_preview') return status;
  throw new Error('That build control does not apply to this task');
}

function text(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 300 || hidden.test(value)) throw new Error('Invalid workspace activity field');
  return value;
}
function list(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.filter(item => typeof item === 'string').slice(0, 20);
}
