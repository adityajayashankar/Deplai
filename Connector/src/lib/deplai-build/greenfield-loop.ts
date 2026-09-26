import { designArchitecture } from './architect';
import { reviewArchitecture } from './architecture-critic';
import { designDatabase } from './database-architect';
import { designBackend } from './backend-engineer';
import { directDesign } from './design-director';
import { draftProduct } from './product-analyst';
import { implementSubsystems } from './subsystem-engineers';
import { buildTaskGraph } from './task-graph';
import { planTests } from './test-engineer';
import { reviewApplication } from './security-review';
import { verifyRelease } from './verifier';
import { graphStates } from './workspace-presentation';

// Deterministic planners stay here: product, architecture, design, schema, API contract, subsystems, tests, security, and the release verdict.
// Production file implementation for those specialist tasks goes through executeBuildTask. This loop does not load skills or call a model.
const capabilities = ['next', 'postgres', 'redis', 'bullmq', 'kafka', 's3', 'websocket'];
const revision = 'a'.repeat(40);

export function runGreenfield(request: string) {
  const product = draftProduct(request);
  const designed = designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  const critic = reviewArchitecture({ product, architecture: designed.architecture, runtime: designed.runtime, previewCapabilities: capabilities, policy: 'FREE_GREENFIELD' });
  const graph = buildTaskGraph(product, designed.architecture);
  const design = directDesign({ product, architecture: designed.architecture });
  const schema = designed.architecture.components.database.selected ? designDatabase({ product, architecture: designed.architecture }) : null;
  const backend = designed.architecture.components.backend.selected ? designBackend({ product, architecture: designed.architecture, schema }) : null;
  const subsystems = implementSubsystems({ product, architecture: designed.architecture, runtime: designed.runtime });
  const tests = planTests({ product, architecture: designed.architecture });
  const files = [...(backend?.files ?? []), ...subsystems.files].filter(file => file.path.endsWith('.ts'));
  const security = reviewApplication({ product, architecture: designed.architecture, files });
  const stages = graphStates(graph.tasks);
  return { request, product, architecture: designed.architecture, runtime: subsystems.runtime, critic, tasks: graph.tasks, design, schema, backend, tests, security, stages, protectedPaths: [] as string[], constraints: [] as string[] };
}

export function steer(state: ReturnType<typeof runGreenfield>, utterance: string) {
  const text = utterance.toLowerCase();
  const rerun: string[] = [];
  const unchanged = ['product', 'database', 'backend', 'frontend', 'tasks'];
  if (/postgres/.test(text) && state.architecture.components.database.technology === 'PostgreSQL') return { ...state, constraints: [...state.constraints, utterance], rerun, unchanged: ['architecture', ...unchanged] };
  if (/login flow/.test(text)) return { ...state, protectedPaths: [...state.protectedPaths, 'apps/auth'], constraints: [...state.constraints, utterance], rerun, unchanged };
  if (/too generic/.test(text)) {
    const design = directDesign({ product: state.product, architecture: state.architecture, redesignRequested: true });
    return { ...state, design, constraints: [...state.constraints, utterance], rerun: ['design'], unchanged: unchanged.filter(stage => stage !== 'frontend') };
  }
  if (/remove redis/.test(text) && !state.architecture.components.cache.selected && !state.runtime.resources.some(resource => resource.type === 'redis')) return { ...state, constraints: [...state.constraints, utterance], rerun, unchanged: ['architecture', ...unchanged] };
  if (/async report queue/.test(text)) return { ...state, constraints: [...state.constraints, utterance], rerun: [], unchanged, change: { code: 'ARCHITECTURE_CHANGE_REQUIRED' as const, evidence: 'An async report queue is not in the approved architecture.', options: ['Keep the current request flow', 'Approve a queue and worker'] } };
  return { ...state, constraints: [...state.constraints, utterance], rerun, unchanged };
}

export function reviewGreenfield(state: ReturnType<typeof runGreenfield>, evidence: { previewRevision: string; verificationRevision: string; testsPassed: boolean; source: string }) {
  const tests = state.tests.map(item => ({ id: item.id, layer: item.layer, acceptanceId: item.acceptanceId, status: evidence.testsPassed ? 'passed' as const : 'not_run' as const }));
  const verdict = verifyRelease({ request: state.request, product: state.product, architecture: state.architecture, runtime: state.runtime, previewRevision: evidence.previewRevision, verificationRevision: evidence.verificationRevision, tests, security: state.security.findings, browserFailures: [], visualFailures: [], source: evidence.source });
  return { stages: state.stages.map(stage => ({ id: stage.id, title: stage.title, status: evidence.testsPassed && verdict.verdict === 'READY' ? 'PASSED' as const : stage.status })), verdict };
}

export { revision };
