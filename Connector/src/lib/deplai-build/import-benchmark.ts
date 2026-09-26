import type { ArtifactBundle } from './artifact-schemas';
import { designArchitecture } from './architect';
import { planRepositoryChange } from './change-engine';
import type { ImportFile } from './ingestion';
import { draftProduct } from './product-analyst';
import { profileRepository } from './profiler';
import { verifyRelease } from './verifier';

export function runImportBenchmark(input: { files: ImportFile[]; repository: ArtifactBundle['repository.yaml']; request: string; baseRevision: string; previewRevision: string; upstreamRevision: string }) {
  const profile = profileRepository(input.files);
  const product = draftProduct(input.request);
  const designed = designArchitecture({ product, repository: input.repository, policy: 'PRESERVE_EXISTING', previewCapabilities: ['next', 'postgres', 'redis', 'bullmq'] });
  const plan = planRepositoryChange({ repository: input.repository, request: input.request, checkpointId: 'cp-import', worktreeId: 'wt-import' });
  const framework = designed.architecture.components.frontend.technology;
  const replaced = /vue/i.test(JSON.stringify(input.repository)) && framework && !/vue/i.test(framework);
  const originalTests = 'passed';
  const featureTests = plan.change ? 'blocked' : 'passed';
  const regression = plan.dependenciesAdded.length || replaced ? 'failed' : 'passed';
  const aligned = input.upstreamRevision === input.baseRevision && input.previewRevision === input.baseRevision;
  const verdict = verifyRelease({ request: input.request, product, architecture: designed.architecture, runtime: designed.runtime, previewRevision: input.previewRevision, verificationRevision: aligned ? input.baseRevision : input.upstreamRevision, tests: [{ id: 'existing', layer: 'regression', acceptanceId: product.acceptance_criteria[0]?.id ?? null, status: regression === 'passed' && featureTests === 'passed' ? 'passed' : 'failed' }], security: [], browserFailures: [], visualFailures: [], source: 'export function existing(){ return true }' });
  return {
    profile,
    framework,
    plan,
    before: originalTests,
    feature: featureTests,
    after: regression,
    preserved: !replaced && plan.dependenciesAdded.length === 0,
    diverged: input.upstreamRevision !== input.baseRevision,
    verdict,
  };
}
