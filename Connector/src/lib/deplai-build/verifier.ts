import type { ArchitectureArtifact, RuntimeArtifact } from './architect';
import type { ProductArtifact } from './product-analyst';
import type { SecurityFinding } from './security-review';
import type { TestResult } from './test-engineer';

export type VerificationVerdict = 'READY' | 'NOT_READY' | 'BLOCKED_BY_USER' | 'INVALID_REVISION';
export type CriterionResult = { id: string; status: 'PASS' | 'FAIL' };

export function verifyRelease(input: { request: string; product: ProductArtifact; architecture: ArchitectureArtifact; runtime: RuntimeArtifact; previewRevision: string; verificationRevision: string; tests: TestResult[]; security: SecurityFinding[]; browserFailures: string[]; visualFailures: string[]; source: string; userBlocked?: boolean; reasoning?: unknown; selfEvaluation?: unknown }) {
  if ('reasoning' in input && input.reasoning !== undefined || 'selfEvaluation' in input && input.selfEvaluation !== undefined) throw new Error('Verifier does not accept builder reasoning or self-evaluation');
  if (!/^[a-f0-9]{40}$/.test(input.previewRevision) || input.previewRevision !== input.verificationRevision) return { verdict: 'INVALID_REVISION' as const, criteria: [] as CriterionResult[], drift: [] as string[] };
  if (input.userBlocked) return { verdict: 'BLOCKED_BY_USER' as const, criteria: [] as CriterionResult[], drift: [] as string[] };
  const drift = architecturalDrift(input.architecture, input.runtime, input.source);
  const failedTests = new Set(input.tests.filter(result => result.status !== 'passed' && result.acceptanceId).map(result => result.acceptanceId));
  const criteria = input.product.acceptance_criteria.map(criterion => ({ id: criterion.id, status: failedTests.has(criterion.id) || input.browserFailures.includes(criterion.id) || input.visualFailures.includes(criterion.id) || drift.length ? 'FAIL' as const : 'PASS' as const }));
  const blockingSecurity = input.security.some(finding => finding.severity === 'critical' || finding.severity === 'high');
  const verdict: VerificationVerdict = criteria.every(item => item.status === 'PASS') && !blockingSecurity && !drift.length ? 'READY' : 'NOT_READY';
  return { verdict, criteria, drift };
}

function architecturalDrift(architecture: ArchitectureArtifact, runtime: RuntimeArtifact, source: string) {
  const drift: string[] = [];
  if ((architecture.components.queue.selected || architecture.components.workers.selected) && /sendEmail\(/.test(source) && !/enqueue|queue\.add|publish\(/.test(source)) drift.push('Architecture requires asynchronous work, but the source performs it in the request.');
  if (architecture.components.workers.selected && !runtime.services.some(service => service.type === 'worker')) drift.push('Architecture selects a worker, but runtime.yaml has no worker service.');
  return drift;
}
