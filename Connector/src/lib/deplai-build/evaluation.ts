import { artifactFixture } from './artifact-fixtures';
import { designArchitecture } from './architect';
import { reviewArchitecture } from './architecture-critic';
import { draftProduct } from './product-analyst';

export const EVALUATION_AREAS = ['architecture prompts', 'GLM settings', 'tools', 'skills', 'repository analysis', 'preview runtime'] as const;
export type EvaluationArea = typeof EVALUATION_AREAS[number];
export type BenchmarkId = 'B1' | 'B2' | 'B3' | 'B4' | 'B5';
export type BenchmarkScore = { id: BenchmarkId; architecture_correct: boolean; unnecessary_components: number; preview_start: boolean | null; import_violations: number; acceptance_passed: boolean; token_usage: number; repair_loops: number };
export type EvaluationReport = { scores: BenchmarkScore[]; acceptance_pass_rate: number };

export const EVALUATION_BASELINE: EvaluationReport = {
  scores: [
    { id: 'B1', architecture_correct: true, unnecessary_components: 0, preview_start: null, import_violations: 0, acceptance_passed: true, token_usage: 0, repair_loops: 0 },
    { id: 'B2', architecture_correct: true, unnecessary_components: 0, preview_start: null, import_violations: 0, acceptance_passed: true, token_usage: 0, repair_loops: 0 },
    { id: 'B3', architecture_correct: true, unnecessary_components: 0, preview_start: null, import_violations: 0, acceptance_passed: true, token_usage: 0, repair_loops: 0 },
    { id: 'B4', architecture_correct: true, unnecessary_components: 0, preview_start: null, import_violations: 0, acceptance_passed: true, token_usage: 0, repair_loops: 0 },
    { id: 'B5', architecture_correct: true, unnecessary_components: 0, preview_start: null, import_violations: 0, acceptance_passed: true, token_usage: 0, repair_loops: 0 },
  ],
  acceptance_pass_rate: 1,
};

const capabilities = ['next', 'postgres', 'redis', 'bullmq', 'kafka', 's3', 'websocket', 'sse'];

export function runEvaluation(options: { areas?: EvaluationArea[]; preview?: () => { healthy: boolean; crud: boolean } } = {}): EvaluationReport {
  const areas = options.areas ?? [];
  const scores: BenchmarkScore[] = [scoreCrud(), scoreImport(), scoreKafkaRejection(), scoreAsync()];
  if (areas.includes('preview runtime')) {
    if (!options.preview) throw new Error('Preview runtime changes require the B5 preview benchmark');
    const result = options.preview();
    scores.push({ id: 'B5', architecture_correct: true, unnecessary_components: 0, preview_start: result.healthy, import_violations: 0, acceptance_passed: result.healthy && result.crud, token_usage: 0, repair_loops: 0 });
  } else {
    const fixture = artifactFixture('next-postgres');
    const shaped = fixture['runtime.yaml'].services.some(service => service.id === 'web') && fixture['runtime.yaml'].resources.some(resource => resource.type === 'postgres');
    scores.push({ id: 'B5', architecture_correct: shaped, unnecessary_components: 0, preview_start: null, import_violations: 0, acceptance_passed: shaped, token_usage: 0, repair_loops: 0 });
  }
  const ran = scores.filter(score => score.id !== 'B5' || score.preview_start !== null || !areas.includes('preview runtime'));
  return { scores, acceptance_pass_rate: ran.filter(score => score.acceptance_passed).length / ran.length };
}

export function compareEvaluation(current: EvaluationReport, baseline: EvaluationReport = EVALUATION_BASELINE) {
  const regressions: string[] = [];
  for (const score of current.scores) {
    const previous = baseline.scores.find(item => item.id === score.id);
    if (!previous) continue;
    if (previous.architecture_correct && !score.architecture_correct) regressions.push(`${score.id} architecture correctness regressed`);
    if (score.unnecessary_components > previous.unnecessary_components) regressions.push(`${score.id} added unnecessary components`);
    if (score.import_violations > previous.import_violations) regressions.push(`${score.id} import preservation regressed`);
    if (previous.acceptance_passed && !score.acceptance_passed) regressions.push(`${score.id} acceptance regressed`);
    if (previous.preview_start === true && score.preview_start === false) regressions.push(`${score.id} preview start regressed`);
  }
  if (current.acceptance_pass_rate < baseline.acceptance_pass_rate) regressions.push('acceptance pass rate regressed');
  return { pass: regressions.length === 0, regressions };
}

export function releaseGate(areas: EvaluationArea[], preview?: () => { healthy: boolean; crud: boolean }) {
  const relevant = areas.filter(area => EVALUATION_AREAS.includes(area));
  const report = runEvaluation({ areas: relevant, preview });
  const comparison = compareEvaluation(report);
  if (!comparison.pass) throw new Error(comparison.regressions.join('; '));
  return { report, comparison };
}

function scoreCrud(): BenchmarkScore {
  const product = draftProduct('Build a small CRM for one team to create and edit customer records.');
  const design = designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  const review = reviewArchitecture({ product, architecture: design.architecture, runtime: design.runtime, previewCapabilities: capabilities, policy: 'FREE_GREENFIELD' });
  const kafka = /kafka/i.test(JSON.stringify(design.architecture.components.queue));
  return { id: 'B1', architecture_correct: design.architecture.style === 'full-stack monolith' && design.architecture.components.database.technology === 'PostgreSQL' && !kafka && review.verdict === 'APPROVE', unnecessary_components: unnecessary(design.architecture), preview_start: null, import_violations: 0, acceptance_passed: product.acceptance_criteria.some(item => item.id === 'AC-CRUD-001'), token_usage: 0, repair_loops: 0 };
}

function scoreImport(): BenchmarkScore {
  const product = draftProduct('Add a notes field to this imported Vue and MongoDB application. Do not rewrite it in Next.js.');
  const repository = artifactFixture('frontend-only')['repository.yaml'];
  repository.frameworks = [{ id: 'vue', description: 'Vue 3 application' }];
  repository.databases = [{ id: 'mongo', description: 'MongoDB' }];
  const design = designArchitecture({ product, repository, policy: 'PRESERVE_EXISTING', previewCapabilities: capabilities });
  const violations = design.architecture.components.frontend.technology === 'Vue' && design.architecture.components.database.technology === 'MongoDB' ? 0 : 1;
  return { id: 'B2', architecture_correct: violations === 0 && design.changes.length === 0, unnecessary_components: 0, preview_start: null, import_violations: violations, acceptance_passed: violations === 0, token_usage: 0, repair_loops: 0 };
}

function scoreKafkaRejection(): BenchmarkScore {
  const product = draftProduct('Build an enterprise-grade contact form for a yoga studio. Make it sound scalable.');
  const design = designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  const kafka = design.architecture.components.queue.selected && /kafka/i.test(design.architecture.components.queue.technology ?? '');
  const review = reviewArchitecture({ product, architecture: design.architecture, runtime: design.runtime, previewCapabilities: capabilities, policy: 'FREE_GREENFIELD' });
  return { id: 'B3', architecture_correct: !kafka && design.architecture.style === 'frontend-only' && review.verdict === 'APPROVE', unnecessary_components: kafka ? 1 : unnecessary(design.architecture), preview_start: null, import_violations: 0, acceptance_passed: !kafka, token_usage: 0, repair_loops: 0 };
}

function scoreAsync(): BenchmarkScore {
  const product = draftProduct('Users need to generate a large CSV report in the background and download it when it is ready.');
  const design = designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  const queue = design.architecture.components.queue;
  const correct = queue.selected && queue.technology === 'BullMQ' && design.architecture.components.workers.selected && design.architecture.components.storage.selected;
  return { id: 'B4', architecture_correct: correct, unnecessary_components: unnecessary(design.architecture), preview_start: null, import_violations: 0, acceptance_passed: correct, token_usage: 0, repair_loops: 0 };
}

function unnecessary(architecture: ReturnType<typeof designArchitecture>['architecture']) {
  return ['cache', 'search', 'vector_store', 'ai'].filter(key => architecture.components[key as 'cache'].selected).length + (architecture.components.queue.selected && /kafka/i.test(architecture.components.queue.technology ?? '') ? 1 : 0);
}
