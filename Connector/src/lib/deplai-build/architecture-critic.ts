import { validateArtifact } from './artifacts';
import type { ArtifactBundle } from './artifact-schemas';
import { designArchitecture, type ArchitectureArtifact, type RuntimeArtifact } from './architect';
import type { ProductArtifact } from './product-analyst';

export type CriticVerdict = 'APPROVE' | 'APPROVE_WITH_CHANGES' | 'REJECT';
export type CriticFinding = { severity: 'low' | 'medium' | 'high'; decision: string; evidence: string; correction: string };
export type CriticInput = {
  product: ProductArtifact;
  repository?: ArtifactBundle['repository.yaml'] | null;
  architecture: ArchitectureArtifact;
  runtime: RuntimeArtifact;
  previewCapabilities: string[];
  policy: 'FREE_GREENFIELD' | 'PRESERVE_EXISTING';
  migrationApproved?: boolean;
};

export function reviewArchitecture(input: CriticInput): { verdict: CriticVerdict; findings: CriticFinding[] } {
  const productText = JSON.stringify(input.product).toLowerCase();
  const findings: CriticFinding[] = [];
  const queue = input.architecture.components.queue;
  const database = input.architecture.components.database;
  const cache = input.architecture.components.cache;
  const workers = input.architecture.components.workers;
  const storage = input.architecture.components.storage;
  if (queue.selected && /kafka/i.test(queue.technology ?? '') && !/multi-consumer|consumer group|high-volume event|event platform/.test(productText)) findings.push({ severity: 'high', decision: 'queue', evidence: 'Kafka is selected without independent consumer groups or high event volume.', correction: 'Remove Kafka and keep a request handler or a single worker.' });
  if (/csv|report/.test(productText) && /async|background|large|expensive|generat/.test(productText) && (!queue.selected || !workers.selected || !storage.selected)) findings.push({ severity: 'high', decision: 'workers', evidence: 'Large report generation has no queue, worker, and file storage.', correction: 'Add one queue, one worker, and object storage.' });
  if (/microservice/i.test(input.architecture.style) || input.runtime.services.length >= 8) findings.push({ severity: 'high', decision: 'style', evidence: `${input.runtime.services.length} services are proposed for a small product.`, correction: 'Use one full-stack application.' });
  if (database.selected && /mongo/i.test(database.technology ?? '') && /accounting|ledger|invoice/.test(productText) && !/document model is required/i.test(database.reason)) findings.push({ severity: 'high', decision: 'database', evidence: 'MongoDB is selected for relational accounting data without a document-model reason.', correction: 'Use PostgreSQL for accounts, entries, and balances.' });
  if (cache.selected && !/cache|session|rate limit/.test(productText)) findings.push({ severity: 'medium', decision: 'cache', evidence: 'A cache is selected although the product does not require one.', correction: 'Leave cache unselected.' });
  if (input.policy === 'PRESERVE_EXISTING' && input.migrationApproved !== true) {
    const repo = JSON.stringify(input.repository ?? {}).toLowerCase();
    const frontend = input.architecture.components.frontend.technology?.toLowerCase() ?? '';
    if (/vue/.test(repo) && frontend && !frontend.includes('vue')) findings.push({ severity: 'high', decision: 'frontend', evidence: 'Imported Vue is replaced without approval.', correction: 'Keep Vue until the user approves a migration.' });
  }
  const capabilities = new Set(input.previewCapabilities);
  if (queue.selected && /kafka/i.test(queue.technology ?? '') && !capabilities.has('kafka')) findings.push({ severity: 'high', decision: 'queue', evidence: 'Kafka is not in the supported preview capabilities.', correction: 'Choose a preview-supported queue or do not require Kafka.' });
  const high = findings.some(finding => finding.severity === 'high');
  return { verdict: high ? 'REJECT' : findings.length ? 'APPROVE_WITH_CHANGES' : 'APPROVE', findings };
}

export function applyCriticCorrections(input: CriticInput): { architecture: ArchitectureArtifact; runtime: RuntimeArtifact } {
  const review = reviewArchitecture(input);
  if (review.verdict === 'APPROVE') return { architecture: input.architecture, runtime: input.runtime };
  const product = input.product;
  const blocked = review.findings.some(finding => finding.decision === 'frontend');
  if (blocked) return designArchitecture({ product, repository: input.repository, policy: 'PRESERVE_EXISTING', previewCapabilities: input.previewCapabilities });
  const text = JSON.stringify(product).toLowerCase();
  if (/csv|report/.test(text)) return designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: input.previewCapabilities });
  if (/multi-consumer|consumer group|high-volume event/.test(text)) return designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: input.previewCapabilities });
  const simple = designArchitecture({ product: { ...product, purpose: /yoga|contact form|marketing/.test(text) ? product.purpose : `records ${product.purpose}` }, policy: 'FREE_GREENFIELD', previewCapabilities: input.previewCapabilities });
  return { architecture: simple.architecture, runtime: simple.runtime };
}

export function critiqueUntilStable(input: CriticInput, maxIterations = 2) {
  if (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 3) throw new Error('Critic iteration limit is out of range');
  let current = input;
  const rounds: Array<{ verdict: CriticVerdict; findings: CriticFinding[] }> = [];
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    const review = reviewArchitecture(current);
    rounds.push(review);
    if (review.verdict === 'APPROVE') return { rounds, architecture: current.architecture, runtime: current.runtime };
    const revised = applyCriticCorrections(current);
    current = { ...current, architecture: revised.architecture, runtime: revised.runtime };
  }
  const review = reviewArchitecture(current);
  rounds.push(review);
  return { rounds, architecture: current.architecture, runtime: current.runtime };
}

export function parseProposal(architecture: unknown, runtime: unknown) {
  return { architecture: validateArtifact('architecture.yaml', architecture), runtime: validateArtifact('runtime.yaml', runtime) };
}
